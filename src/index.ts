import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyModel, ApiKeyCredential } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir, parseArgs, readStoredCredential } from "@earendil-works/pi-coding-agent";
import {
	ACTUALYZE_OPENAI_BASE_URL_ENV,
	ACTUALYZE_PROVIDER_ID,
	ACTUALYZE_TARGET_ENV,
	ACTUALYZE_TARGET_FLAG,
	ACTUALYZE_URL_ENV,
	ACTUALYZE_URL_FLAG,
	STARTUP_CATALOG_BUDGET_MS,
} from "./constants.js";
import { createActualyzeProvider } from "./provider.js";

export { ACTUALYZE_PROVIDER_ID } from "./constants.js";
export {
	type ActualyzeProviderController,
	type ActualyzeProviderOptions,
	createActualyzeProvider,
	type PrimeCatalogOptions,
} from "./provider.js";

interface CommandLine {
	/** The `--actualyze-url` value, `true` when the flag has no value. */
	url: string | boolean | undefined;
	/** The `--actualyze-target` value, `true` when the flag has no value. */
	target: string | boolean | undefined;
	/**
	 * The model id that `--provider actualyze --model <id>` or
	 * `--model actualyze/<id>` names, when the command line names one.
	 */
	model: string | undefined;
	/** The `--api-key` value, when the command line names an Actualyze model. */
	apiKey: string | undefined;
}

function flagValue(value: unknown): string | boolean | undefined {
	return typeof value === "string" || typeof value === "boolean" ? value : undefined;
}

/**
 * The parts of pi's command line this extension reads, parsed with pi's own
 * parser so the interpretation is identical to pi's.
 */
function readCommandLine(): CommandLine {
	// Assumes pi's CLI owns process.argv. SDK hosts that pass flags through
	// extensionFlagValues are not seen here; they should use ACTUALYZE_URL
	// or createActualyzeProvider({ url }) instead.
	const parsed = parseArgs(process.argv.slice(2));
	const url = parsed.unknownFlags.get(ACTUALYZE_URL_FLAG);
	const target = parsed.unknownFlags.get(ACTUALYZE_TARGET_FLAG);
	const provider = parsed.provider?.toLowerCase();
	const prefix = `${ACTUALYZE_PROVIDER_ID}/`;
	let model: string | undefined;
	if (parsed.model !== undefined && provider === ACTUALYZE_PROVIDER_ID) {
		model = parsed.model;
	} else if (parsed.model?.toLowerCase().startsWith(prefix) && provider === undefined) {
		model = parsed.model.slice(prefix.length);
	}
	// pi selects no model for an empty or blank `--model`, as a launcher's
	// unset variable can give (resolveCliModel, resolveModelReference), so
	// this counts it as none too.
	if (model?.trim() === "") model = undefined;
	// pi gives an inline key to the provider of the model it selects. An
	// `actualyze/` prefix alone does not settle that provider, since another
	// provider can list a model whose id has that prefix, so only an explicit
	// `--provider actualyze` makes the key this provider's.
	return {
		url: flagValue(url),
		target: flagValue(target),
		model,
		apiKey: provider === ACTUALYZE_PROVIDER_ID && model !== undefined ? parsed.apiKey : undefined,
	};
}

/**
 * The Actualyze models pi's CLI has cached, read from the models store in its
 * agent dir. pi exports no reader for that store, so anything unreadable
 * counts as no cache, which costs only the fetch a cache would have saved.
 */
function cachedModels(): readonly AnyModel[] | undefined {
	try {
		const content = readFileSync(join(getAgentDir(), "models-store.json"), "utf8").replace(/^\uFEFF/u, "");
		const stored = JSON.parse(content) as Record<string, { models?: unknown } | undefined>;
		const models = stored[ACTUALYZE_PROVIDER_ID]?.models;
		if (!Array.isArray(models) || !models.every((model) => typeof model === "object" && model !== null)) {
			return undefined;
		}
		return models as AnyModel[];
	} catch {
		return undefined;
	}
}

interface StoredEntry {
	/** The credential, when its key is one pi uses as written. */
	credential: ApiKeyCredential | undefined;
	/** Whether the entry holds server settings, readable or not, whatever its key. */
	namesServer: boolean;
}

const SERVER_ENV_NAMES = [ACTUALYZE_TARGET_ENV, ACTUALYZE_URL_ENV, ACTUALYZE_OPENAI_BASE_URL_ENV];

/**
 * The Actualyze entry that pi's CLI has stored in auth.json in its agent dir,
 * read with pi's own reader, which leaves the key as written. When pi reads
 * it, a key that starts with `!` runs as a shell command and `$NAME` expands
 * from the environment. This extension does neither, so only a key that pi
 * uses as written counts as a credential. The entry's server settings count
 * either way, so that a key from the environment never goes to production
 * when the entry names another server or holds settings that cannot be read.
 */
function storedEntry(): StoredEntry {
	const stored: unknown = readStoredCredential(ACTUALYZE_PROVIDER_ID);
	if (typeof stored !== "object" || stored === null) return { credential: undefined, namesServer: false };
	const { type, key, env } = stored as Record<string, unknown>;
	if (env !== undefined && (typeof env !== "object" || env === null || Array.isArray(env))) {
		return { credential: undefined, namesServer: true };
	}
	const entries = env === undefined ? [] : Object.entries(env);
	// An env with a value that is not text, under any name, is one this
	// extension cannot read as pi does: no credential, and settings that
	// cannot be read, rather than a filtered env.
	if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) {
		return { credential: undefined, namesServer: true };
	}
	const namesServer = entries.some(([name, value]) => SERVER_ENV_NAMES.includes(name) && value !== "");
	if (type !== "api_key" || typeof key !== "string" || key.startsWith("!") || key.includes("$")) {
		return { credential: undefined, namesServer };
	}
	if (env === undefined) return { credential: { type, key }, namesServer };
	return { credential: { type, key, env: Object.fromEntries(entries) }, namesServer };
}

const COMMAND_LINE_KEY_STATE = Symbol.for("pi-actualyze.commandLineKey");

interface CommandLineKeyState {
	/** Whether pi dropped the command-line key after applying it, as `/logout` does. */
	dropped: boolean;
}

/**
 * The command-line key's state for this command line, shared by every load of
 * the extension in the process. pi's `/reload` loads the extension again,
 * possibly from a fresh copy of this module, under the same model runtime, so
 * a key that `/logout` dropped there must stay dropped. pi's `/new`, `/resume`
 * and `/fork` also load it again, but with a fresh runtime that applies the
 * key again once the model resolves, so they take the key as long as it was
 * not dropped. The state lives on `globalThis` for that reason.
 */
function commandLineKeyState(argv: readonly string[]): CommandLineKeyState {
	const store = globalThis as { [COMMAND_LINE_KEY_STATE]?: WeakMap<readonly string[], CommandLineKeyState> };
	store[COMMAND_LINE_KEY_STATE] ??= new WeakMap();
	const states = store[COMMAND_LINE_KEY_STATE];
	let state = states.get(argv);
	if (state === undefined) {
		state = { dropped: false };
		states.set(argv, state);
	}
	return state;
}

export default async function actualyzeExtension(pi: ExtensionAPI): Promise<void> {
	pi.registerFlag(ACTUALYZE_URL_FLAG, {
		description: "Actualyze server address, such as https://actualyze.example.com (default https://app.actualyze.ai)",
		type: "string",
	});
	pi.registerFlag(ACTUALYZE_TARGET_FLAG, {
		description: `Actualyze target label, such as app (--${ACTUALYZE_URL_FLAG} names any server)`,
		type: "string",
	});
	let commandLine: CommandLine | undefined;
	const argv = (): CommandLine => {
		commandLine ??= readCommandLine();
		return commandLine;
	};
	const flag = (
		name: string,
		fromArgv: (line: CommandLine) => string | boolean | undefined,
	): string | boolean | undefined => {
		let value: boolean | string | undefined;
		try {
			value = pi.getFlag(name);
		} catch {
			// getFlag throws once this extension runtime is stale (after
			// /reload). The old provider can stay registered, and check()
			// must never throw, so fall back to argv, which cannot change.
			value = undefined;
		}
		// `true` is a flag given without a value, which the provider refuses
		// rather than resolve production for it.
		if (typeof value === "string" || value === true) return value;
		// pi applies extension flag values only after its startup cache-only
		// model refresh, so getFlag() is still undefined during that refresh.
		// Without the argv value, `--actualyze-url` with an ambient
		// ACTUALYZE_API_KEY would resolve production at startup and restore
		// none of the selected server's cached catalog.
		return fromArgv(argv());
	};
	const keyState = commandLineKeyState(process.argv);
	const commandLineKey = keyState.dropped ? undefined : argv().apiKey;
	const controller = createActualyzeProvider({
		url: () => flag(ACTUALYZE_URL_FLAG, (line) => line.url),
		target: () => flag(ACTUALYZE_TARGET_FLAG, (line) => line.target),
		apiKey: () => commandLineKey,
		onApiKeyDropped: (dropped) => {
			keyState.dropped = dropped;
		},
	});
	// pi chooses the session's model from the models it holds after its
	// cache-only startup refresh, before any network refresh, and does not
	// choose again once the network refresh lands. With nothing cached, this
	// provider has no models then: a run that names this provider's model
	// exits with an unknown provider, and a plain start on a stored key opens
	// with another provider's model or none. The factory is the last extension
	// code pi awaits before that choice, so a run that names this provider's
	// model, or one where pi stores an Actualyze key, fetches the catalog here,
	// unless pi's cache already holds the endpoint's catalog, listing the
	// named model if there is one. A pattern pi matches fuzzily or with a
	// thinking suffix is not an exact id, so it still fetches. A key the
	// command line passes with `--api-key` reaches pi only after that choice,
	// so the provider takes it from argv (see the apiKey option above).
	// ModelRuntime treats any PI_OFFLINE value as offline.
	const model = argv().model;
	const { credential, namesServer } = storedEntry();
	if ((model !== undefined || credential !== undefined) && process.env.PI_OFFLINE === undefined) {
		try {
			await controller.primeCatalog({
				modelId: model,
				cached: cachedModels(),
				credential,
				storedNamesServer: namesServer,
				// Without a named model a failed fetch leaves pi where it would
				// have started anyway, so an endpoint that does not answer holds
				// up the start only briefly.
				signal: model === undefined ? AbortSignal.timeout(STARTUP_CATALOG_BUDGET_MS) : undefined,
			});
		} catch {
			// A failed fetch must not stop the extension from loading. The
			// catalog stays empty until pi's startup refresh restores a cached
			// one; without a cache, pi reports a named model's provider as
			// unknown and otherwise chooses among its other providers.
		}
	}
	pi.registerProvider(controller.provider);
}
