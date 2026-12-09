import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCatalog } from "../src/catalog.js";
import { createActualyzeProvider } from "../src/provider.js";
import { jsonResponse, modelEntry } from "./fixtures.js";

async function runtime(
	credentials: InMemoryCredentialStore,
	modelsStore: InMemoryModelsStore,
	fetch: typeof globalThis.fetch,
	modelsPath: string | null = null,
): Promise<{
	controller: ReturnType<typeof createActualyzeProvider>;
	models: ModelRuntime;
}> {
	const controller = createActualyzeProvider({ fetch });
	const models = await ModelRuntime.create({
		credentials,
		modelsStore,
		modelsPath,
		refreshOnCreate: false,
	});
	models.registerNativeProvider(controller.provider);
	return { controller, models };
}

const appBaseUrl = "https://app.actualyze.ai/openai/v1";
const otherServer = "https://actualyze.example.com";

/** Login to production, or to `server` when given. */
function loginInteraction(key: string, server?: string) {
	// Login does not prompt for a server; select it through ACTUALYZE_URL.
	vi.stubEnv("ACTUALYZE_URL", server ?? "");
	const answers = [key];
	return {
		signal: new AbortController().signal,
		prompt: vi.fn(async () => answers.shift() ?? ""),
		notify: vi.fn(),
	};
}

function completionResponse(): Response {
	const chunks = [
		{ delta: { role: "assistant", content: "OK" }, finish_reason: null },
		{ delta: {}, finish_reason: "stop" },
	].map((choice) => ({
		id: "completion-1",
		object: "chat.completion.chunk",
		created: 1,
		model: "underlying-model",
		choices: [{ index: 0, ...choice }],
	}));
	const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
	});
}

function limits(model: { id: string; contextWindow?: number; maxTokens?: number }) {
	return {
		id: model.id,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

const context = {
	messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }],
};

describe("pi Models lifecycle integration", () => {
	it("logs in from empty stores, exposes the exact catalog, and restores it after restart", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async () =>
			jsonResponse({
				data: [modelEntry("catalog-a"), modelEntry("catalog-b")],
			}),
		);
		const first = await runtime(credentials, modelsStore, network);

		await first.models.login("actualyze", "api_key", loginInteraction("first-key"));
		expect(first.models.getModels("actualyze").map((model) => model.id)).toEqual(["catalog-a", "catalog-b"]);
		expect((await first.models.getAvailable("actualyze")).map((model) => model.id)).toEqual(["catalog-a", "catalog-b"]);
		await first.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		expect((await modelsStore.read("actualyze"))?.models.map((model) => model.id)).toEqual(["catalog-a", "catalog-b"]);

		const restarted = await runtime(credentials, modelsStore, async () => {
			throw new Error("cache-only restart must not use the network");
		});
		const result = await restarted.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		expect(result.errors.size).toBe(0);
		expect(restarted.models.getModels("actualyze").map((model) => model.id)).toEqual(["catalog-a", "catalog-b"]);
		expect((await restarted.models.getAvailable("actualyze")).map((model) => model.id)).toEqual([
			"catalog-a",
			"catalog-b",
		]);
	});

	it("makes cached models unavailable on logout and installs a re-login target catalog", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async (input) => {
			const hostname = new URL(input instanceof Request ? input.url : input).hostname;
			return jsonResponse({
				data: [modelEntry(hostname === "actualyze.example.com" ? "second-model" : "first-model")],
			});
		});
		const instance = await runtime(credentials, modelsStore, network);
		await instance.models.login("actualyze", "api_key", loginInteraction("first-key"));
		await instance.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		expect((await instance.models.getAvailable("actualyze")).map((model) => model.id)).toEqual(["first-model"]);

		await instance.models.logout("actualyze");
		expect(await instance.models.getAvailable("actualyze")).toEqual([]);

		await instance.models.login("actualyze", "api_key", loginInteraction("second-key", otherServer));
		expect(instance.models.getModels("actualyze").map((model) => model.id)).toEqual(["second-model"]);
		await instance.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		expect((await modelsStore.read("actualyze"))?.models.map((model) => model.id)).toEqual(["second-model"]);
	});

	it("refuses a cross-target stream when the request env names another target", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname.endsWith("/chat/completions")) {
				throw new Error("cross-target inference must be refused before dispatch");
			}
			return jsonResponse({ data: [modelEntry("shared-model-id")] });
		});
		const instance = await runtime(credentials, modelsStore, network);
		await instance.models.login("actualyze", "api_key", loginInteraction("other-key", otherServer));
		const [model] = instance.models.getModels("actualyze");
		expect(model?.baseUrl).toBe(`${otherServer}/openai/v1`);

		// pi lays the request env over the stored credential's, so this env
		// replaces the saved base URL with production's while the model keeps
		// the other server's baseUrl: this exercises the direct
		// baseUrl-mismatch guard. (The next test covers pi's auth rewrite and
		// the catalog-provenance guard.)
		const result = await instance.models
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
				{ env: { ACTUALYZE_OPENAI_BASE_URL: appBaseUrl } },
			)
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/another target/u);
		expect(network).toHaveBeenCalledOnce();

		const accepted = network.mock.calls.every(
			(call) =>
				new URL(call[0] instanceof Request ? call[0].url : String(call[0])).hostname === "actualyze.example.com",
		);
		expect(accepted).toBe(true);
	});

	it("refuses a retained foreign-catalog model id after a target switch rewrites its baseUrl", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname.endsWith("/chat/completions")) {
				throw new Error("cross-target inference must be refused before dispatch");
			}
			return jsonResponse({
				data: [modelEntry(url.hostname === "actualyze.example.com" ? "b-only-model" : "a-only-model")],
			});
		});
		const instance = await runtime(credentials, modelsStore, network);
		await instance.models.login("actualyze", "api_key", loginInteraction("app-key"));
		const [retainedA] = instance.models.getModels("actualyze");
		expect(retainedA?.id).toBe("a-only-model");
		expect(retainedA?.baseUrl).toBe(appBaseUrl);

		// Switch the stored credential to another server and install its
		// catalog, which does not contain the retained production-only id.
		await credentials.modify("actualyze", async () => ({
			type: "api_key",
			key: "other-key",
			env: { ACTUALYZE_OPENAI_BASE_URL: `${otherServer}/openai/v1` },
		}));
		await instance.models.refresh({ force: true, providers: ["actualyze"] });
		expect(instance.models.getModels("actualyze").map((model) => model.id)).toEqual(["b-only-model"]);

		// prepareRequest re-resolves auth (now the other server) and rewrites the
		// retained model's baseUrl to it, so both baseUrl comparisons pass; only
		// the catalog-provenance check can refuse the production-only id.
		const result = await instance.models
			.streamSimple(retainedA, {
				messages: [{ role: "user", content: "Hello", timestamp: 1 }],
			})
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/not in the discovered catalog/u);
		const inferenceCalls = network.mock.calls.filter((call) =>
			new URL(call[0] instanceof Request ? call[0].url : String(call[0])).pathname.endsWith("/chat/completions"),
		);
		expect(inferenceCalls).toEqual([]);
	});

	// pi's CLI loads the extension, which primes the catalog with the stored
	// credential, and registers the provider, which runs pi's cache-only
	// startup refresh with that same credential.
	it("lists a catalog primed with the stored credential and persists it on the cache-only startup refresh", async () => {
		const stored = {
			type: "api_key",
			key: "stored-key",
			env: { ACTUALYZE_TARGET: "app" },
		} as const;
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("actualyze", async () => stored);
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("primed")] }));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(controller.primeCatalog({ credential: stored })).resolves.toBe(true);

		const models = await ModelRuntime.create({ credentials, modelsStore, modelsPath: null, refreshOnCreate: false });
		models.registerNativeProvider(controller.provider);
		const result = await models.refresh({ allowNetwork: false, providers: ["actualyze"] });
		expect(result.errors.size).toBe(0);
		expect((await models.getAvailable("actualyze")).map((model) => model.id)).toEqual(["primed"]);
		expect((await modelsStore.read("actualyze"))?.models).toMatchObject([
			{ id: "primed", baseUrl: "https://app.actualyze.ai/openai/v1" },
		]);
		expect(network).toHaveBeenCalledOnce();
	});

	it("retains the last valid generation when refresh fails after same-target key rotation", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		let rejectRefresh = false;
		const network = vi.fn<typeof fetch>(async () =>
			rejectRefresh
				? new Response(JSON.stringify({ error: { message: "rotated key rejected" } }), {
						status: 401,
						headers: { "content-type": "application/json" },
					})
				: jsonResponse({ data: [modelEntry("last-valid")] }),
		);
		const instance = await runtime(credentials, modelsStore, network);
		await instance.models.login("actualyze", "api_key", loginInteraction("old-key"));
		await instance.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		await credentials.modify("actualyze", async () => ({
			type: "api_key",
			key: "rotated-key",
			env: { ACTUALYZE_TARGET: "app" },
		}));
		rejectRefresh = true;

		const refresh = await instance.models.refresh({
			force: true,
			providers: ["actualyze"],
		});
		expect(refresh.errors.get("actualyze")?.message).toMatch(/HTTP 401/u);
		expect(instance.models.getModels("actualyze").map((model) => model.id)).toEqual(["last-valid"]);
		expect((await modelsStore.read("actualyze"))?.models.map((model) => model.id)).toEqual(["last-valid"]);
	});
});

describe("models.json modelOverrides for Actualyze models", () => {
	const override = { contextWindow: 1_000_000, maxTokens: 32_000 };
	const overridden = { id: "unlisted-limits", ...override };
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** Writes a models.json that overrides the given Actualyze model ids and returns its path. */
	function modelsJson(modelOverrides: Record<string, Record<string, number>>): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-actualyze-models-json-"));
		tempDirs.push(dir);
		const path = join(dir, "models.json");
		writeFileSync(path, JSON.stringify({ providers: { actualyze: { modelOverrides } } }));
		return path;
	}

	/**
	 * A listing entry without context_window or max_output_tokens, for which
	 * the catalog falls back to 128,000 and 16,384.
	 */
	function unlistedLimits(): Record<string, unknown> {
		return modelEntry("unlisted-limits", {
			context_window: undefined,
			max_output_tokens: undefined,
		});
	}

	it("applies an override's limits to the matching model after login", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const network = vi.fn<typeof fetch>(async () =>
			jsonResponse({ data: [unlistedLimits(), modelEntry("listed-limits")] }),
		);
		const instance = await runtime(credentials, modelsStore, network, modelsJson({ "unlisted-limits": override }));

		await instance.models.login("actualyze", "api_key", loginInteraction("app-key"));
		expect(await instance.models.checkAuth("actualyze")).toEqual({
			type: "api_key",
			source: "stored credential",
		});
		const expected = [overridden, { id: "listed-limits", contextWindow: 200_000, maxTokens: 64_000 }];
		expect(instance.models.getModels("actualyze").map(limits)).toEqual(expected);
		expect((await instance.models.getAvailable("actualyze")).map(limits)).toEqual(expected);
	});

	it("hands the overridden model to the provider's guarded stream and streamSimple", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		const requests: Array<{
			host: string;
			metadata: string | null;
			body: Record<string, unknown>;
		}> = [];
		const network = vi.fn<typeof fetch>(async (input, init) => {
			const request = input instanceof Request ? input : new Request(input, init);
			const url = new URL(request.url);
			if (!url.pathname.endsWith("/chat/completions")) return jsonResponse({ data: [unlistedLimits()] });
			requests.push({
				host: url.hostname,
				metadata: request.headers.get("x-actualyze-request-metadata"),
				body: (await request.clone().json()) as Record<string, unknown>,
			});
			return completionResponse();
		});
		const instance = await runtime(credentials, modelsStore, network, modelsJson({ "unlisted-limits": override }));
		await instance.models.login("actualyze", "api_key", loginInteraction("app-key"));
		const [model] = instance.models.getModels("actualyze");
		const streamSimple = vi.spyOn(instance.controller.provider, "streamSimple");
		const stream = vi.spyOn(instance.controller.provider, "stream");

		const simpleResult = await instance.models.streamSimple(model, context).result();
		const streamResult = await instance.models.stream(model, context).result();

		expect([simpleResult.stopReason, streamResult.stopReason]).toEqual(["stop", "stop"]);
		const expectedModel = expect.objectContaining({
			...overridden,
			baseUrl: appBaseUrl,
		});
		expect(streamSimple).toHaveBeenCalledWith(expectedModel, expect.anything(), expect.anything());
		expect(stream).toHaveBeenCalledWith(expectedModel, expect.anything(), expect.anything());
		// streamSimple sizes the output budget from the model's maxTokens.
		expect(requests[0]?.body.max_completion_tokens).toBe(32_000);
		// Only the provider's own request path adds the metadata header, so both
		// requests passed its target guard and guarded fetch.
		expect(
			requests.map(({ host, metadata }) => ({
				host,
				guarded: metadata !== null,
			})),
		).toEqual([
			{ host: "app.actualyze.ai", guarded: true },
			{ host: "app.actualyze.ai", guarded: true },
		]);
	});

	it("keeps applying the override after a refresh publishes a new catalog generation", async () => {
		const credentials = new InMemoryCredentialStore();
		const modelsStore = new InMemoryModelsStore();
		let generation = 1;
		const network = vi.fn<typeof fetch>(async () =>
			jsonResponse({
				data:
					generation === 1
						? [unlistedLimits()]
						: [
								modelEntry("unlisted-limits", {
									context_window: 400_000,
									max_output_tokens: 48_000,
								}),
								modelEntry("added-model"),
							],
			}),
		);
		const instance = await runtime(credentials, modelsStore, network, modelsJson({ "unlisted-limits": override }));
		await instance.models.login("actualyze", "api_key", loginInteraction("app-key"));

		generation = 2;
		const refresh = await instance.models.refresh({
			force: true,
			providers: ["actualyze"],
		});
		expect(refresh.errors.size).toBe(0);
		expect(instance.models.getModels("actualyze").map(limits)).toEqual([
			overridden,
			{ id: "added-model", contextWindow: 200_000, maxTokens: 64_000 },
		]);
		// pi applies the override when it reads the catalog; the persisted
		// generation keeps the listed values, so removing the override restores them.
		expect((await modelsStore.read("actualyze"))?.models.map(limits)).toEqual([
			{ id: "unlisted-limits", contextWindow: 400_000, maxTokens: 48_000 },
			{ id: "added-model", contextWindow: 200_000, maxTokens: 64_000 },
		]);
	});

	// The environment names only a key, so the catalog is production's.
	it("applies the override to a catalog restored at startup for an environment-only key", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
		const modelsStore = new InMemoryModelsStore();
		await modelsStore.write("actualyze", {
			models: parseCatalog({ data: [unlistedLimits()] }, appBaseUrl),
			checkedAt: 1,
		});
		const bodies: Record<string, unknown>[] = [];
		const network = vi.fn<typeof fetch>(async (input, init) => {
			const request = input instanceof Request ? input : new Request(input, init);
			if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
				throw new Error("cache-only startup must not list models");
			}
			bodies.push((await request.clone().json()) as Record<string, unknown>);
			return completionResponse();
		});
		const instance = await runtime(
			new InMemoryCredentialStore(),
			modelsStore,
			network,
			modelsJson({ "unlisted-limits": override }),
		);

		const restore = await instance.models.refresh({
			allowNetwork: false,
			providers: ["actualyze"],
		});
		expect(restore.errors.size).toBe(0);
		expect(await instance.models.checkAuth("actualyze")).toEqual({
			type: "api_key",
			source: "ACTUALYZE_API_KEY",
		});
		const [model] = await instance.models.getAvailable("actualyze");
		expect(limits(model)).toEqual(overridden);
		const result = await instance.models.streamSimple(model, context).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies.map((body) => body.max_completion_tokens)).toEqual([32_000]);
	});
});
