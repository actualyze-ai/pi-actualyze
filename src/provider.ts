import {
	type AnyModel,
	type ApiKeyCredential,
	type AuthContext,
	type AuthResult,
	isModelType,
	type Model,
	type Provider,
	type ProviderHeaders,
	type RefreshModelsContext,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { ActualyzeClient, type ActualyzeClientOptions } from "./client.js";
import {
	ACTUALYZE_API_KEY_ENV,
	ACTUALYZE_DEFAULT_TARGET,
	ACTUALYZE_NO_TARGET,
	ACTUALYZE_OPENAI_BASE_URL_ENV,
	ACTUALYZE_PROVIDER_ID,
	ACTUALYZE_PROVIDER_NAME,
	ACTUALYZE_REQUEST_METADATA_HEADER,
	ACTUALYZE_TARGET_ENV,
	ACTUALYZE_URL_ENV,
} from "./constants.js";
import {
	ActualyzeConfigurationError,
	actualyzeBaseUrl,
	endpointLabel,
	normalizeBaseUrl,
	normalizeTarget,
	serverBaseUrl,
	validateApiKey,
} from "./endpoint.js";
import { createGuardedFetch } from "./transport.js";

/**
 * Where a key may be sent: the base URL, and the provider env that names it.
 * pi stores the env with a login credential and hands the resolved env back
 * to `stream()`, so it holds exactly one of `ACTUALYZE_TARGET` and
 * `ACTUALYZE_OPENAI_BASE_URL`, the names pi-actualyze 3.x reads too.
 */
interface Endpoint {
	baseUrl: string;
	env: Record<string, string>;
}

interface ResolvedConfiguration extends Endpoint {
	apiKey: string;
	source: string;
}

/** The values that can name a server: a target label, a server address, and a full base URL. */
interface ServerNames {
	target: string | undefined;
	url: string | undefined;
	baseUrl: string | undefined;
}

/**
 * The selection made outside the environment, such as the CLI flags. `true`
 * stands for a flag given without a value, which names no server and must
 * not leave the choice to the default.
 */
interface Selection {
	target: string | boolean | undefined;
	url: string | boolean | undefined;
}

/** The environment values that apply where no stored credential field does. */
interface AmbientValues extends ServerNames {
	apiKey: string | undefined;
}

interface PendingCatalog {
	configuration: ResolvedConfiguration;
	models: readonly Model<"openai-completions">[];
}

export interface ActualyzeProviderOptions extends ActualyzeClientOptions {
	/**
	 * Explicit server selection, such as the `--actualyze-url` CLI flag: an
	 * `https://host[:port]` address or a bare host. Read lazily on every
	 * resolution because pi parses extension flags after the extension
	 * factory runs. Takes precedence over `ACTUALYZE_URL`; a stored
	 * credential's endpoint still wins over both. `true`, which pi's flags
	 * hold for a flag given without a value, makes the provider unavailable.
	 */
	url?: () => string | boolean | undefined;
	/**
	 * Explicit target label, such as the `--actualyze-target` CLI flag, read
	 * the same way. Takes precedence over `ACTUALYZE_TARGET`.
	 */
	target?: () => string | boolean | undefined;
	/**
	 * A key the command line gives this provider, such as pi's `--api-key`
	 * with `--provider actualyze`. pi uses such a key in place of any stored
	 * credential once it applies it, after its startup refresh. Until a
	 * refresh receives that key from pi, bare and without a server setting,
	 * the catalog fetch at load and each refresh use it in place of the
	 * credential pi passes, with the endpoint the selection and the
	 * environment name. After that, pi's credential decides, so a logout that
	 * drops the key drops it here too. If pi never applies the key, for
	 * example because the provider has no models, the key keeps standing in
	 * for pi's credential, and goes only to the server named for it.
	 */
	apiKey?: () => string | undefined;
	/**
	 * Called with `true` when pi drops the command-line key after applying it,
	 * as `/logout` does, and with `false` whenever pi passes it to this
	 * provider again. Only a provider that holds the key can report `false`,
	 * so a host that leaves a dropped key out of a later provider keeps it
	 * dropped from then on. pi's `/reload` loads the provider again in the
	 * same session, where a dropped key must stay out.
	 */
	onApiKeyDropped?: (dropped: boolean) => void;
}

export interface PrimeCatalogOptions {
	/** The model id the command line names. */
	modelId?: string;
	/** The models pi has cached for this provider. */
	cached?: readonly AnyModel[];
	/**
	 * pi's stored credential for this provider, with its key as pi resolves
	 * it. Its key goes only to the endpoint it names itself.
	 */
	credential?: ApiKeyCredential;
	/**
	 * Whether pi's stored entry for this provider holds server settings,
	 * readable or not, even when its key cannot be used here and `credential`
	 * is absent. The environment's key then never falls back to production.
	 * Without it, `credential`'s own env decides.
	 */
	storedNamesServer?: boolean;
	signal?: AbortSignal;
}

export interface ActualyzeProviderController {
	provider: Provider<"openai-completions">;
	getModels(): readonly Model<"openai-completions">[];
	/**
	 * Fetch the catalog before pi's startup refresh, install it, and stage it
	 * so the next refresh that resolves the same key and endpoint persists it,
	 * as login does. A command-line key (the `apiKey` option) goes to the
	 * endpoint the selection and the environment name. Otherwise the key and
	 * the endpoint come from `credential` when it names both, else from the
	 * environment alone, which with a `credential` happens only when `modelId`
	 * is given. Resolves false without a request when that source names no
	 * key or no endpoint, or when `cached` is a non-empty catalog pi will
	 * restore for that endpoint and, if `modelId` is given, it lists that
	 * model.
	 */
	primeCatalog(options?: PrimeCatalogOptions): Promise<boolean>;
}

function credentialValue(credential: ApiKeyCredential | undefined, name: string): string | undefined {
	const value = credential?.env?.[name];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function targetEndpoint(target: string): Endpoint {
	const label = normalizeTarget(target);
	return { baseUrl: actualyzeBaseUrl(label), env: { [ACTUALYZE_TARGET_ENV]: label } };
}

function baseUrlEndpoint(baseUrl: string): Endpoint {
	return { baseUrl, env: { [ACTUALYZE_OPENAI_BASE_URL_ENV]: baseUrl } };
}

/**
 * The endpoint the given names agree on. A target label names
 * `https://<label>.actualyze.ai/openai/v1`, a server address names its
 * `/openai/v1`, and a base URL names itself; `-` and empty values name
 * nothing. Every value that names an endpoint must name the same one: a
 * launcher sets the server its key belongs to, and another value naming a
 * different server would send that key there. Throws
 * ActualyzeConfigurationError for an invalid value or a disagreement.
 */
function endpointFrom({ target, url, baseUrl }: ServerNames): Endpoint | undefined {
	const named: Endpoint[] = [];
	if (target && target !== ACTUALYZE_NO_TARGET) named.push(targetEndpoint(target));
	if (url) named.push(baseUrlEndpoint(serverBaseUrl(url)));
	if (baseUrl) named.push(baseUrlEndpoint(normalizeBaseUrl(baseUrl)));
	const [first] = named;
	if (first && named.some((endpoint) => endpoint.baseUrl !== first.baseUrl)) {
		throw new ActualyzeConfigurationError(
			`${ACTUALYZE_URL_ENV}, ${ACTUALYZE_TARGET_ENV}, and ${ACTUALYZE_OPENAI_BASE_URL_ENV} (or their flags) name different endpoints`,
		);
	}
	return first;
}

/** Production, the endpoint for a key when nothing names a server. */
function defaultEndpoint(): Endpoint {
	return targetEndpoint(ACTUALYZE_DEFAULT_TARGET);
}

/**
 * The endpoint the selection (the CLI flags) and the environment name, each
 * flag replacing its own variable, else production when `allowDefault`. A
 * `-` target with nothing else names no endpoint and keeps the default from
 * applying, so it returns undefined. Throws ActualyzeConfigurationError for
 * an invalid value, a flag given without a value, or a disagreement.
 */
function ambientEndpoint(selection: Selection, ambient: ServerNames, allowDefault = true): Endpoint | undefined {
	if (typeof selection.url === "boolean" || typeof selection.target === "boolean") {
		throw new ActualyzeConfigurationError("An Actualyze server flag was given without a value");
	}
	// Empty values count as unset, so `ACTUALYZE_URL=` falls through.
	const names: ServerNames = {
		target: selection.target || ambient.target,
		url: selection.url || ambient.url,
		baseUrl: ambient.baseUrl,
	};
	const endpoint = endpointFrom(names);
	if (endpoint || !allowDefault || names.target === ACTUALYZE_NO_TARGET) return endpoint;
	return defaultEndpoint();
}

/** Whether a provider env holds any server setting, `-` included. */
function namesServer(env: Record<string, string> | undefined): boolean {
	return [ACTUALYZE_TARGET_ENV, ACTUALYZE_URL_ENV, ACTUALYZE_OPENAI_BASE_URL_ENV].some(
		(name) => (env?.[name] ?? "") !== "",
	);
}

function storedNames(credential: ApiKeyCredential | undefined): ServerNames {
	return {
		target: credentialValue(credential, ACTUALYZE_TARGET_ENV),
		url: credentialValue(credential, ACTUALYZE_URL_ENV),
		baseUrl: credentialValue(credential, ACTUALYZE_OPENAI_BASE_URL_ENV),
	};
}

/**
 * Field-by-field precedence: a stored key wins over `ACTUALYZE_API_KEY`, and a
 * stored endpoint wins over the ambient one (see ambientEndpoint), which is
 * production when nothing names a server and `allowDefault` holds. With
 * `ambient` undefined only the credential's own key and endpoint count, and
 * nothing defaults. Corruption in a stored field throws; invalid or
 * contradictory ambient values make authentication unavailable rather than
 * fall back to production.
 */
function configurationFrom(
	credential: ApiKeyCredential | undefined,
	selection: Selection,
	ambient: AmbientValues | undefined,
	allowDefault = true,
): ResolvedConfiguration | undefined {
	const storedKey = credential?.key;
	const rawKey = storedKey ?? ambient?.apiKey;
	if (!rawKey) return undefined;
	const names = storedNames(credential);
	const stored = endpointFrom(names);
	let endpoint = stored;
	if (!endpoint && ambient) {
		try {
			// A saved `-` target keeps its key from the default, as an ambient one does.
			endpoint = ambientEndpoint(selection, ambient, allowDefault && names.target !== ACTUALYZE_NO_TARGET);
		} catch (error) {
			if (error instanceof ActualyzeConfigurationError) return undefined;
			throw error;
		}
	}
	if (!endpoint) return undefined;
	let apiKey: string;
	try {
		apiKey = validateApiKey(rawKey);
	} catch (error) {
		if (storedKey) throw error;
		return undefined;
	}
	return {
		...endpoint,
		apiKey,
		source: stored || storedKey ? "stored credential" : ACTUALYZE_API_KEY_ENV,
	};
}

async function contextAmbient(ctx: AuthContext): Promise<AmbientValues> {
	return {
		target: await ctx.env(ACTUALYZE_TARGET_ENV),
		url: await ctx.env(ACTUALYZE_URL_ENV),
		baseUrl: await ctx.env(ACTUALYZE_OPENAI_BASE_URL_ENV),
		apiKey: await ctx.env(ACTUALYZE_API_KEY_ENV),
	};
}

function processAmbient(): AmbientValues {
	return {
		target: process.env[ACTUALYZE_TARGET_ENV],
		url: process.env[ACTUALYZE_URL_ENV],
		baseUrl: process.env[ACTUALYZE_OPENAI_BASE_URL_ENV],
		apiKey: process.env[ACTUALYZE_API_KEY_ENV],
	};
}

function isRestorableModel(model: AnyModel, baseUrl: string): model is Model<"openai-completions"> {
	return (
		isModelType(model, "chat") &&
		model.provider === ACTUALYZE_PROVIDER_ID &&
		model.api === "openai-completions" &&
		model.baseUrl === baseUrl
	);
}

/**
 * The configuration a stored credential names by itself: its own key and its
 * own endpoint, with no ambient value filling a missing field. Undefined when
 * it lacks either or holds an invalid one.
 */
function storedConfiguration(credential: ApiKeyCredential): ResolvedConfiguration | undefined {
	try {
		return configurationFrom(credential, { target: undefined, url: undefined }, undefined);
	} catch {
		return undefined;
	}
}

function refreshConfiguration(
	credential: ApiKeyCredential | undefined,
	selection: Selection,
	allowDefault = true,
): ResolvedConfiguration | undefined {
	// refreshModels has no AuthContext, so ambient values come from
	// process.env (login reads process.env directly for the same reason).
	// Validation here is non-throwing: corrupt stored fields still surface via
	// resolve() throwing in pi's phase-2 network refresh, so the
	// lastResolvedConfiguration fallback in the caller only affects
	// cache-only restore.
	try {
		return configurationFrom(credential, selection, processAmbient(), allowDefault);
	} catch {
		return undefined;
	}
}

/**
 * Login's endpoint: the one the flags and the environment name, else
 * production. The key prompt names the host, so the member sees which server
 * the key is for. A `-` target with nothing else selects no endpoint, and
 * login refuses it rather than choose production.
 */
function loginEndpoint(selection: Selection): Endpoint {
	const endpoint = ambientEndpoint(selection, processAmbient());
	if (endpoint) return endpoint;
	throw new ActualyzeConfigurationError(
		`The Actualyze target "-" selects no endpoint; set ${ACTUALYZE_URL_ENV} to log in`,
	);
}

/**
 * Actualyze accepts request-metadata values of up to 256 characters drawn from
 * letters, digits, spaces and `-:_@$#=/+,.`, and rejects the whole request when
 * the header breaks these rules.
 */
const REQUEST_METADATA_VALUE = /^[-a-zA-Z0-9 :_@$#=/+,.]{1,256}$/u;

function hasHeader(headers: ProviderHeaders | Record<string, string> | undefined, name: string): boolean {
	const wanted = name.toLowerCase();
	return headers !== undefined && Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

/**
 * Names pi as the calling agent and the pi session as the run, so Actualyze
 * groups a session's requests together. A header the user configured on the
 * model or the request is kept as is. A session id Actualyze would reject is
 * left out rather than failing the request.
 */
function withRequestMetadata(
	model: Model<"openai-completions">,
	streamOptions: StreamOptions | undefined,
): ProviderHeaders | undefined {
	const headers = streamOptions?.headers;
	if (
		hasHeader(model.headers, ACTUALYZE_REQUEST_METADATA_HEADER) ||
		hasHeader(headers, ACTUALYZE_REQUEST_METADATA_HEADER)
	) {
		return headers;
	}
	const metadata: Record<string, string> = { agent: "pi" };
	const sessionId = streamOptions?.sessionId;
	if (sessionId !== undefined && REQUEST_METADATA_VALUE.test(sessionId)) metadata.run_id = sessionId;
	return {
		...headers,
		[ACTUALYZE_REQUEST_METADATA_HEADER]: JSON.stringify(metadata),
	};
}

function streamBaseUrl(env: Record<string, string> | undefined): string {
	const endpoint = endpointFrom({
		target: env?.[ACTUALYZE_TARGET_ENV],
		url: env?.[ACTUALYZE_URL_ENV],
		baseUrl: env?.[ACTUALYZE_OPENAI_BASE_URL_ENV],
	});
	if (!endpoint) throw new Error("Actualyze request is missing its resolved endpoint configuration");
	return endpoint.baseUrl;
}

export function createActualyzeProvider(options: ActualyzeProviderOptions = {}): ActualyzeProviderController {
	let models: readonly Model<"openai-completions">[] = [];
	let lastResolvedConfiguration: ResolvedConfiguration | undefined;
	let pendingCatalog: PendingCatalog | undefined;
	const streams = openAICompletionsApi();
	const underlyingFetch = options.fetch ?? globalThis.fetch;
	const selected = (): Selection => ({ target: options.target?.(), url: options.url?.() });
	// pi's runtime override: a command-line key with no endpoint of its own.
	// It stands in for pi's credential only until pi hands it to a refresh
	// itself; from then on pi's credential decides, so a `/logout` that drops
	// the key drops it here too.
	let commandLineApplied = false;
	const commandLineKey = (): string | undefined => options.apiKey?.() || undefined;
	const commandLineCredential = (): ApiKeyCredential | undefined => {
		const key = commandLineApplied ? undefined : commandLineKey();
		return key ? { type: "api_key", key } : undefined;
	};

	const installCatalog = (catalog: readonly Model<"openai-completions">[]): void => {
		models = catalog;
	};

	const assertModelOnActiveTarget = (model: Model<"openai-completions">, activeBaseUrl: string): void => {
		const catalogEntry = models.find((entry) => entry.id === model.id);
		if (model.baseUrl !== activeBaseUrl || (catalogEntry && catalogEntry.baseUrl !== activeBaseUrl)) {
			throw new Error("Refusing Actualyze request for a model from another target");
		}
		if (models.length > 0 && !catalogEntry) {
			// The id came from the catalog, so validateModelId has already
			// rejected control and bidi characters and bounded its length;
			// JSON.stringify escapes the rest for the error message.
			throw new Error(
				`Refusing Actualyze request for ${JSON.stringify(model.id)}: it is not in the discovered catalog for the active target`,
			);
		}
	};

	const provider: Provider<"openai-completions"> = {
		id: ACTUALYZE_PROVIDER_ID,
		name: ACTUALYZE_PROVIDER_NAME,
		auth: {
			apiKey: {
				name: "Actualyze API key",
				login: async (interaction): Promise<ApiKeyCredential> => {
					// Login does not prompt for an endpoint. Resolve it first so an
					// invalid selection fails before the key prompt.
					const endpoint = loginEndpoint(selected());
					const enteredKey = await interaction.prompt({
						type: "secret",
						message: `Actualyze API key for ${endpointLabel(endpoint.baseUrl)}`,
					});
					const apiKey = validateApiKey(enteredKey);
					const catalog = await new ActualyzeClient(endpoint.baseUrl, apiKey, options).list(interaction.signal);
					const configuration = { ...endpoint, apiKey, source: "stored credential" };
					installCatalog(catalog);
					lastResolvedConfiguration = configuration;
					pendingCatalog = { configuration, models: catalog };
					return {
						type: "api_key",
						key: apiKey,
						env: endpoint.env,
					};
				},
				check: async ({ ctx, credential }) => {
					let configuration: ResolvedConfiguration | undefined;
					try {
						configuration = configurationFrom(credential, selected(), await contextAmbient(ctx));
					} catch (error) {
						if (error instanceof ActualyzeConfigurationError) return undefined;
						throw error;
					}
					if (!configuration) return undefined;
					lastResolvedConfiguration = configuration;
					return { type: "api_key", source: configuration.source };
				},
				resolve: async ({ ctx, credential }): Promise<AuthResult | undefined> => {
					const configuration = configurationFrom(credential, selected(), await contextAmbient(ctx));
					if (!configuration) return undefined;
					lastResolvedConfiguration = configuration;
					return {
						auth: {
							apiKey: configuration.apiKey,
							baseUrl: configuration.baseUrl,
						},
						env: configuration.env,
						source: configuration.source,
					};
				},
			},
		},
		getModels: () => models,
		refreshModels: async (context: RefreshModelsContext): Promise<void> => {
			// pi's startup refresh still passes the stored credential, since it
			// applies a command-line key only afterwards; that key wins until then.
			const passed = context.credential?.type === "api_key" ? context.credential : undefined;
			const key = commandLineKey();
			// Only pi's cache-only phase passes its credential as pi holds it.
			// Its network phase passes the key with the endpoint env resolve()
			// returned, so it says nothing about a handoff or a drop.
			if (key !== undefined && !context.allowNetwork) {
				// pi's override is the bare key with no env. A saved login that
				// happens to hold the same key carries its own server and is not
				// it. Once pi has applied the key, any other credential means pi
				// dropped it, which only `/logout` does while pi holds an override.
				if (passed !== undefined && passed.key === key && !namesServer(passed.env)) {
					commandLineApplied = true;
					options.onApiKeyDropped?.(false);
				} else if (commandLineApplied) {
					options.onApiKeyDropped?.(true);
				}
			}
			const credential = commandLineApplied ? passed : (commandLineCredential() ?? passed);
			// The last resolved configuration only restores a cached catalog. A
			// refresh that resolves nothing now, such as after a logout, must
			// not send that configuration's key anywhere.
			const current = refreshConfiguration(credential, selected());
			const configuration = current ?? lastResolvedConfiguration;
			if (!configuration) return;

			if (
				pendingCatalog &&
				pendingCatalog.configuration.baseUrl === configuration.baseUrl &&
				pendingCatalog.configuration.apiKey === configuration.apiKey
			) {
				const pending = pendingCatalog;
				const published = await context.publish({
					persist: { models: pending.models, checkedAt: Date.now() },
					update: () => installCatalog(pending.models),
				});
				if (published) pendingCatalog = undefined;
				return;
			}

			// Only the matching branch above consumes a pending catalog. A
			// refresh holding an older credential can still be in flight when
			// login completes, and pi does not supersede it until the post-login
			// sync, so a successful mismatched publish may be that stale refresh.
			// Keeping the pending catalog lets the post-login refresh republish
			// it. If auth later returns to the pending configuration without a
			// new login, the staged catalog is republished once before the next
			// network refresh replaces it.

			if (context.stored) {
				const restored = context.stored.models.filter((model) => isRestorableModel(model, configuration.baseUrl));
				if (restored.length === context.stored.models.length) {
					if (!(await context.publish({ update: () => installCatalog(restored) }))) return;
				} else if (
					!(await context.publish({
						persist: null,
						update: () => {
							if (!models.every((model) => isRestorableModel(model, configuration.baseUrl))) installCatalog([]);
						},
					}))
				) {
					return;
				}
			} else if (models.length > 0 && !models.every((model) => isRestorableModel(model, configuration.baseUrl))) {
				// No stored generation, but the in-memory catalog belongs to another
				// target: clear it so the picker does not show unusable models under
				// the new auth (persist: null on an absent generation is a no-op
				// delete).
				if (
					!(await context.publish({
						persist: null,
						update: () => {
							if (!models.every((model) => isRestorableModel(model, configuration.baseUrl))) installCatalog([]);
						},
					}))
				) {
					return;
				}
			}

			if (!current || !context.allowNetwork || context.signal.aborted) return;
			const catalog = await new ActualyzeClient(configuration.baseUrl, configuration.apiKey, options).list(
				context.signal,
			);
			if (context.signal.aborted) return;
			await context.publish({
				persist: { models: catalog, checkedAt: Date.now() },
				update: () => installCatalog(catalog),
			});
		},
		stream: (model, context, streamOptions) => {
			const activeBaseUrl = streamBaseUrl(streamOptions?.env);
			assertModelOnActiveTarget(model, activeBaseUrl);
			return streams.stream(model, context, {
				...streamOptions,
				headers: withRequestMetadata(model, streamOptions),
				fetch: createGuardedFetch(activeBaseUrl, underlyingFetch),
			});
		},
		streamSimple: (model, context, streamOptions) => {
			const activeBaseUrl = streamBaseUrl(streamOptions?.env);
			assertModelOnActiveTarget(model, activeBaseUrl);
			return streams.streamSimple(model, context, {
				...streamOptions,
				headers: withRequestMetadata(model, streamOptions),
				fetch: createGuardedFetch(activeBaseUrl, underlyingFetch),
			});
		},
	};

	const primeCatalog = async ({
		modelId,
		cached,
		credential,
		storedNamesServer,
		signal,
	}: PrimeCatalogOptions = {}): Promise<boolean> => {
		// Called before pi resolves auth. A command-line key replaces the
		// stored credential, as in every refresh. Otherwise a stored
		// credential's fields win over the environment's in every later
		// refresh, so with both a key and an endpoint of its own it names the
		// configuration pi's startup refresh resolves. Its key must not reach
		// an endpoint that only the environment, a flag or the default chose,
		// so without one of them a run that names a model fetches with the
		// environment's own key and endpoint, as it would with no stored
		// credential, and any other run fetches nothing. When the stored entry
		// holds server settings of any kind, that fetch gets no default, since
		// resolve() would not send the environment's key there either.
		const commandLine = commandLineCredential();
		let configuration: ResolvedConfiguration | undefined;
		if (commandLine) {
			configuration = refreshConfiguration(commandLine, selected());
		} else {
			const stored = credential ? storedConfiguration(credential) : undefined;
			const useEnvironment = credential === undefined || modelId !== undefined;
			const allowDefault = !(storedNamesServer ?? namesServer(credential?.env));
			configuration =
				stored ?? (useEnvironment ? refreshConfiguration(undefined, selected(), allowDefault) : undefined);
		}
		if (!configuration) return false;
		// pi's startup refresh restores a cached catalog only when every entry
		// belongs to this endpoint (see refreshModels), and then it resolves
		// the model from the cache without this fetch. An empty cached catalog
		// gives pi no model to choose, so it counts as none.
		if (
			cached !== undefined &&
			cached.length > 0 &&
			cached.every((model) => isRestorableModel(model, configuration.baseUrl)) &&
			(modelId === undefined || cached.some((model) => model.id === modelId))
		) {
			return false;
		}
		const catalog = await new ActualyzeClient(configuration.baseUrl, configuration.apiKey, options).list(signal);
		installCatalog(catalog);
		pendingCatalog = { configuration, models: catalog };
		return true;
	};

	return { provider, getModels: () => models, primeCatalog };
}
