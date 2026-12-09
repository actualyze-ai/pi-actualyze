import type {
	ApiKeyCredential,
	AuthContext,
	AuthInteraction,
	ImageApi,
	ImageModel,
	Model,
	ModelsPublication,
	RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { parseCatalog } from "../src/catalog.js";
import { ActualyzeConfigurationError } from "../src/endpoint.js";
import { createActualyzeProvider } from "../src/provider.js";
import { jsonResponse, modelEntry } from "./fixtures.js";

function authContext(values: Record<string, string | undefined>): AuthContext {
	return {
		env: async (name) => values[name],
		fileExists: async () => false,
	};
}

function keyInteraction(key: string) {
	return {
		signal: new AbortController().signal,
		prompt: vi.fn(async () => key),
		notify: vi.fn(),
	};
}

function requestedHost(call: Parameters<typeof fetch> | undefined): string | undefined {
	const input = call?.[0];
	if (input === undefined) return undefined;
	return new URL(input instanceof Request ? input.url : input).hostname;
}

/** Production, the endpoint a key goes to when nothing names a server. */
const appBaseUrl = "https://app.actualyze.ai/openai/v1";
/** Another server, named by a server address or a full base URL. */
const otherServer = "https://actualyze.example.com";
const otherBaseUrl = `${otherServer}/openai/v1`;

function credential(target = "app", key = "secret"): ApiKeyCredential {
	return { type: "api_key", key, env: { ACTUALYZE_TARGET: target } };
}

/** A saved login for the other server, in the shape login saves for a server address. */
function serverCredential(key = "secret"): ApiKeyCredential {
	return { type: "api_key", key, env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl } };
}

function refreshContext(
	overrides: Partial<RefreshModelsContext> & Pick<RefreshModelsContext, "publish">,
): RefreshModelsContext {
	return {
		credential: credential(),
		allowNetwork: true,
		signal: new AbortController().signal,
		...overrides,
	};
}

const catalogPayload = { data: [modelEntry("model-a"), modelEntry("model-b")] };

describe("native Actualyze provider auth", () => {
	it("resolves stored fields before the selected server and ambient values", async () => {
		const { provider } = createActualyzeProvider({ url: () => otherServer });
		const resolve = provider.auth.apiKey?.resolve;
		expect(resolve).toBeDefined();
		const result = await resolve?.({
			ctx: authContext({
				ACTUALYZE_URL: otherServer,
				ACTUALYZE_API_KEY: "ambient-key",
			}),
			credential: credential("app", "stored-key"),
			signal: new AbortController().signal,
		});
		expect(result).toEqual({
			auth: {
				apiKey: "stored-key",
				baseUrl: appBaseUrl,
			},
			env: { ACTUALYZE_TARGET: "app" },
			source: "stored credential",
		});
	});

	it("supports complete ambient auth and declines incomplete or invalid ambient auth", async () => {
		const { provider } = createActualyzeProvider();
		const resolve = provider.auth.apiKey?.resolve;
		await expect(
			resolve?.({
				ctx: authContext({
					ACTUALYZE_URL: otherServer,
					ACTUALYZE_API_KEY: "ambient-key",
				}),
				signal: new AbortController().signal,
			}),
		).resolves.toMatchObject({
			auth: {
				apiKey: "ambient-key",
				baseUrl: otherBaseUrl,
			},
		});
		await expect(
			resolve?.({
				ctx: authContext({ ACTUALYZE_URL: otherServer }),
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
		await expect(
			resolve?.({
				ctx: authContext({
					ACTUALYZE_TARGET: "evil.example",
					ACTUALYZE_API_KEY: "ambient-key",
				}),
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
		await expect(
			resolve?.({
				ctx: authContext({
					ACTUALYZE_URL: otherServer,
					ACTUALYZE_API_KEY: "bad key",
				}),
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
	});

	it("surfaces stored-field corruption through resolve while check reports unconfigured", async () => {
		const { provider } = createActualyzeProvider();
		const corrupt: ApiKeyCredential = {
			type: "api_key",
			key: "ambient-key-still-valid",
			env: { ACTUALYZE_TARGET: "evil.example" },
		};
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({}),
				credential: corrupt,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/one ASCII DNS label/u);
		await expect(
			provider.auth.apiKey?.check?.({
				ctx: authContext({}),
				credential: corrupt,
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
	});

	it("throws for an invalid stored target even when the key is ambient", async () => {
		const { provider } = createActualyzeProvider();
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({ ACTUALYZE_API_KEY: "ambient-key" }),
				credential: {
					type: "api_key",
					env: { ACTUALYZE_TARGET: "evil.example" },
				},
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/one ASCII DNS label/u);
	});

	it("throws for an invalid stored key even when the target is ambient", async () => {
		const { provider } = createActualyzeProvider();
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({ ACTUALYZE_TARGET: "app" }),
				credential: { type: "api_key", key: "bad key" },
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/visible-ASCII/u);
	});

	it("validates login against /models and installs the catalog immediately", async () => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({
			fetch: network,
			target: () => "App",
		});
		const answers = ["login-secret"];
		const interaction: AuthInteraction = {
			signal: new AbortController().signal,
			prompt: vi.fn(async () => answers.shift() ?? ""),
			notify: vi.fn(),
		};

		await expect(
			controller.provider.auth.apiKey?.login?.(interaction as AuthInteraction & { signal: AbortSignal }),
		).resolves.toEqual(credential("app", "login-secret"));
		expect(controller.getModels().map((model) => model.id)).toEqual(["model-a", "model-b"]);
		expect(network).toHaveBeenCalledOnce();
		expect(new Headers(network.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer login-secret");
	});

	it("rejects surrounding whitespace in a selected target", async () => {
		const network = vi.fn<typeof fetch>();
		const controller = createActualyzeProvider({
			fetch: network,
			target: () => " app ",
		});
		const interaction = keyInteraction("secret");
		const login = controller.provider.auth.apiKey?.login?.(interaction);
		await expect(login).rejects.toBeInstanceOf(ActualyzeConfigurationError);
		await expect(login).rejects.toThrow(/one ASCII DNS label/u);
		// A bad selection fails before the user is asked for a key.
		expect(interaction.prompt).not.toHaveBeenCalled();
		expect(network).not.toHaveBeenCalled();
	});

	it("does not install or return a credential when login validation fails", async () => {
		const controller = createActualyzeProvider({
			fetch: async () => new Response(null, { status: 401 }),
		});
		const answers = ["bad-secret"];
		const interaction = {
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: vi.fn(),
		};
		await expect(controller.provider.auth.apiKey?.login?.(interaction)).rejects.toThrow(/HTTP 401/u);
		expect(controller.getModels()).toEqual([]);
	});
});

describe("Actualyze target selection", () => {
	describe("when resolving ambient auth", () => {
		// The flag replaces the variable outright, so an invalid variable under
		// a valid flag is never read.
		it.each([
			{ flag: "", env: "app" },
			{ flag: "App", env: "not a label" },
		])("selects app for flag $flag and ACTUALYZE_TARGET $env", async ({ flag, env }) => {
			const { provider } = createActualyzeProvider({ target: () => flag });
			const ctx = authContext({
				ACTUALYZE_TARGET: env,
				ACTUALYZE_API_KEY: "ambient-key",
			});
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toEqual({
				auth: { apiKey: "ambient-key", baseUrl: appBaseUrl },
				env: { ACTUALYZE_TARGET: "app" },
				source: "ACTUALYZE_API_KEY",
			});
			await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toEqual({
				type: "api_key",
				source: "ACTUALYZE_API_KEY",
			});
		});

		it.each([
			{ flag: undefined, env: undefined },
			{ flag: "", env: "" },
		])("sends an ACTUALYZE_API_KEY to production for flag $flag and ACTUALYZE_TARGET $env", async ({ flag, env }) => {
			const { provider } = createActualyzeProvider({ target: () => flag, url: () => flag });
			const ctx = authContext({
				ACTUALYZE_TARGET: env,
				ACTUALYZE_URL: env,
				ACTUALYZE_API_KEY: "ambient-key",
			});
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toEqual({
				auth: { apiKey: "ambient-key", baseUrl: appBaseUrl },
				env: { ACTUALYZE_TARGET: "app" },
				source: "ACTUALYZE_API_KEY",
			});
			await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toEqual({
				type: "api_key",
				source: "ACTUALYZE_API_KEY",
			});
		});

		it.each([
			{ flag: undefined, env: "-" },
			{ flag: "-", env: "app" },
		])("names no endpoint for flag $flag and ACTUALYZE_TARGET $env with nothing else", async ({ flag, env }) => {
			const { provider } = createActualyzeProvider({ target: () => flag });
			const ctx = authContext({
				ACTUALYZE_TARGET: env,
				ACTUALYZE_API_KEY: "ambient-key",
			});
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toBeUndefined();
			await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toBeUndefined();
		});

		it.each([undefined, "-"])(
			"selects ACTUALYZE_OPENAI_BASE_URL, normalized, when ACTUALYZE_TARGET is %j",
			async (target) => {
				const { provider } = createActualyzeProvider();
				await expect(
					provider.auth.apiKey?.resolve({
						ctx: authContext({
							ACTUALYZE_TARGET: target,
							ACTUALYZE_OPENAI_BASE_URL: "https://Actualyze.Example.com/openai/v1/",
							ACTUALYZE_API_KEY: "run-key",
						}),
						signal: new AbortController().signal,
					}),
				).resolves.toEqual({
					auth: { apiKey: "run-key", baseUrl: "https://actualyze.example.com/openai/v1" },
					env: { ACTUALYZE_OPENAI_BASE_URL: "https://actualyze.example.com/openai/v1" },
					source: "ACTUALYZE_API_KEY",
				});
			},
		);

		it("accepts a target that names the same endpoint as ACTUALYZE_OPENAI_BASE_URL", async () => {
			const { provider } = createActualyzeProvider();
			await expect(
				provider.auth.apiKey?.resolve({
					ctx: authContext({
						ACTUALYZE_TARGET: "app",
						ACTUALYZE_OPENAI_BASE_URL: "https://app.actualyze.ai/openai/v1/",
						ACTUALYZE_API_KEY: "run-key",
					}),
					signal: new AbortController().signal,
				}),
			).resolves.toMatchObject({
				auth: { baseUrl: "https://app.actualyze.ai/openai/v1" },
				env: { ACTUALYZE_TARGET: "app" },
			});
		});

		it.each([
			{ flag: undefined, env: "app", baseUrl: otherBaseUrl },
			{ flag: "app", env: undefined, baseUrl: otherBaseUrl },
			{ flag: undefined, env: "app", baseUrl: "http://actualyze.example.com/openai/v1" },
		])(
			"declines flag $flag and ACTUALYZE_TARGET $env with ACTUALYZE_OPENAI_BASE_URL $baseUrl",
			async ({ flag, env, baseUrl }) => {
				const { provider } = createActualyzeProvider({ target: () => flag });
				const ctx = authContext({
					ACTUALYZE_TARGET: env,
					ACTUALYZE_OPENAI_BASE_URL: baseUrl,
					ACTUALYZE_API_KEY: "run-key",
				});
				const signal = new AbortController().signal;
				await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toBeUndefined();
				await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toBeUndefined();
			},
		);

		it("keeps a stored base URL over the ambient endpoint and key", async () => {
			const { provider } = createActualyzeProvider({ url: () => "http://127.0.0.1:8080" });
			await expect(
				provider.auth.apiKey?.resolve({
					ctx: authContext({
						ACTUALYZE_TARGET: "app",
						ACTUALYZE_OPENAI_BASE_URL: "https://other.example/openai/v1",
						ACTUALYZE_API_KEY: "ambient-key",
					}),
					credential: serverCredential("stored-key"),
					signal: new AbortController().signal,
				}),
			).resolves.toEqual({
				auth: { apiKey: "stored-key", baseUrl: otherBaseUrl },
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
				source: "stored credential",
			});
		});

		it("reads a server address saved in a credential's ACTUALYZE_URL", async () => {
			const { provider } = createActualyzeProvider();
			await expect(
				provider.auth.apiKey?.resolve({
					ctx: authContext({ ACTUALYZE_API_KEY: "ambient-key" }),
					credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_URL: "Actualyze.Example.com" } },
					signal: new AbortController().signal,
				}),
			).resolves.toEqual({
				auth: { apiKey: "stored-key", baseUrl: otherBaseUrl },
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
				source: "stored credential",
			});
		});

		it.each<Record<string, string>>([
			{ ACTUALYZE_OPENAI_BASE_URL: "http://actualyze.example.com/openai/v1" },
			{ ACTUALYZE_TARGET: "app", ACTUALYZE_OPENAI_BASE_URL: "https://actualyze.example.com/openai/v1" },
		])("surfaces a stored endpoint %j through resolve while check reports unconfigured", async (env) => {
			const { provider } = createActualyzeProvider();
			const corrupt: ApiKeyCredential = { type: "api_key", key: "stored-key", env };
			const signal = new AbortController().signal;
			await expect(
				provider.auth.apiKey?.resolve({ ctx: authContext({}), credential: corrupt, signal }),
			).rejects.toBeInstanceOf(ActualyzeConfigurationError);
			await expect(
				provider.auth.apiKey?.check?.({ ctx: authContext({}), credential: corrupt, signal }),
			).resolves.toBeUndefined();
		});

		it.each<{ case: string; env: Record<string, string>; baseUrl: string; savedEnv: Record<string, string> }>([
			{ case: "nothing", env: {}, baseUrl: appBaseUrl, savedEnv: { ACTUALYZE_TARGET: "app" } },
			{
				case: "ACTUALYZE_URL",
				env: { ACTUALYZE_URL: otherServer },
				baseUrl: otherBaseUrl,
				savedEnv: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
			},
		])("sends a stored key that names no endpoint where $case names", async ({ env, baseUrl, savedEnv }) => {
			const { provider } = createActualyzeProvider();
			const ctx = authContext(env);
			const stored: ApiKeyCredential = { type: "api_key", key: "inline-key" };
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, credential: stored, signal })).resolves.toEqual({
				auth: { apiKey: "inline-key", baseUrl },
				env: savedEnv,
				source: "stored credential",
			});
		});

		describe("with a stored credential that names only the - target", () => {
			const stored: ApiKeyCredential = { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "-" } };

			it("names no endpoint when nothing ambient names one", async () => {
				const { provider } = createActualyzeProvider();
				const ctx = authContext({});
				const signal = new AbortController().signal;
				await expect(provider.auth.apiKey?.resolve({ ctx, credential: stored, signal })).resolves.toBeUndefined();
				await expect(provider.auth.apiKey?.check?.({ ctx, credential: stored, signal })).resolves.toBeUndefined();
			});

			it.each([
				{ case: "ACTUALYZE_URL", env: { ACTUALYZE_URL: otherServer }, flag: undefined },
				{ case: "the selected server", env: {}, flag: otherServer },
			])("sends its key to the server $case names", async ({ env, flag }) => {
				const { provider } = createActualyzeProvider({ url: () => flag });
				await expect(
					provider.auth.apiKey?.resolve({
						ctx: authContext(env),
						credential: stored,
						signal: new AbortController().signal,
					}),
				).resolves.toMatchObject({ auth: { apiKey: "stored-key", baseUrl: otherBaseUrl } });
			});
		});

		it.each<{ case: string; env: Record<string, string> }>([
			{ case: "an invalid ACTUALYZE_URL", env: { ACTUALYZE_URL: "http://actualyze.example.com" } },
			{
				case: "ACTUALYZE_URL and ACTUALYZE_TARGET naming different endpoints",
				env: { ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "app" },
			},
		])("reports a stored key that names no endpoint as unavailable under $case", async ({ env }) => {
			const { provider } = createActualyzeProvider();
			const ctx = authContext(env);
			const stored: ApiKeyCredential = { type: "api_key", key: "inline-key" };
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, credential: stored, signal })).resolves.toBeUndefined();
			await expect(provider.auth.apiKey?.check?.({ ctx, credential: stored, signal })).resolves.toBeUndefined();
		});

		it("reports an invalid selected target as unavailable even when ACTUALYZE_TARGET is valid", async () => {
			const { provider } = createActualyzeProvider({
				target: () => "evil.example",
			});
			const ctx = authContext({
				ACTUALYZE_TARGET: "app",
				ACTUALYZE_API_KEY: "ambient-key",
			});
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toBeUndefined();
			await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toBeUndefined();
		});

		it("reads the selected server on every resolution, not at construction", async () => {
			let flag: string | undefined;
			const { provider } = createActualyzeProvider({ url: () => flag });
			flag = otherServer;
			await expect(
				provider.auth.apiKey?.resolve({
					ctx: authContext({ ACTUALYZE_API_KEY: "ambient-key" }),
					signal: new AbortController().signal,
				}),
			).resolves.toMatchObject({ env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl } });
		});
	});

	describe("when a server address names the endpoint", () => {
		async function resolveWith(
			env: Record<string, string>,
			url?: string,
		): Promise<{ resolved: unknown; checked: unknown }> {
			const { provider } = createActualyzeProvider({ url: () => url });
			const ctx = authContext({ ACTUALYZE_API_KEY: "ambient-key", ...env });
			const signal = new AbortController().signal;
			return {
				resolved: await provider.auth.apiKey?.resolve({ ctx, signal }),
				checked: await provider.auth.apiKey?.check?.({ ctx, signal }),
			};
		}

		it("sends the key to the server ACTUALYZE_URL names, saved as its base URL", async () => {
			const { resolved, checked } = await resolveWith({ ACTUALYZE_URL: " Actualyze.Example.com:443 " });
			expect(resolved).toEqual({
				auth: { apiKey: "ambient-key", baseUrl: otherBaseUrl },
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
				source: "ACTUALYZE_API_KEY",
			});
			expect(checked).toEqual({ type: "api_key", source: "ACTUALYZE_API_KEY" });
		});

		it.each([
			{ case: "replaces a different ACTUALYZE_URL", env: { ACTUALYZE_URL: "http://127.0.0.1:8080" } },
			{ case: "replaces an invalid ACTUALYZE_URL", env: { ACTUALYZE_URL: "ftp://actualyze.example.com" } },
		])("uses the selected server when it $case", async ({ env }) => {
			const { resolved } = await resolveWith(env, otherServer);
			expect(resolved).toMatchObject({ auth: { baseUrl: otherBaseUrl } });
		});

		it("falls through an empty selected server to ACTUALYZE_URL", async () => {
			const { resolved } = await resolveWith({ ACTUALYZE_URL: "http://127.0.0.1:8080" }, "");
			expect(resolved).toMatchObject({ auth: { baseUrl: "http://127.0.0.1:8080/openai/v1" } });
		});

		it.each<{ case: string; env: Record<string, string>; url?: string; baseUrl: string }>([
			{
				case: "ACTUALYZE_URL and ACTUALYZE_TARGET",
				env: { ACTUALYZE_URL: "app.actualyze.ai", ACTUALYZE_TARGET: "app" },
				baseUrl: appBaseUrl,
			},
			{
				case: "ACTUALYZE_URL and ACTUALYZE_OPENAI_BASE_URL",
				env: { ACTUALYZE_URL: otherServer, ACTUALYZE_OPENAI_BASE_URL: `${otherBaseUrl}/` },
				baseUrl: otherBaseUrl,
			},
			{
				case: "the selected server and ACTUALYZE_OPENAI_BASE_URL",
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
				url: otherServer,
				baseUrl: otherBaseUrl,
			},
			{
				case: "ACTUALYZE_URL and the - target",
				env: { ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "-" },
				baseUrl: otherBaseUrl,
			},
		])("accepts $case naming the same endpoint", async ({ env, url, baseUrl }) => {
			const { resolved } = await resolveWith(env, url);
			expect(resolved).toMatchObject({ auth: { apiKey: "ambient-key", baseUrl } });
		});

		it.each<{ case: string; env: Record<string, string>; url?: string }>([
			{ case: "ACTUALYZE_URL and ACTUALYZE_TARGET", env: { ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "app" } },
			{
				case: "ACTUALYZE_URL and ACTUALYZE_OPENAI_BASE_URL",
				env: { ACTUALYZE_URL: "http://127.0.0.1:8080", ACTUALYZE_OPENAI_BASE_URL: "http://127.0.0.1:9090/openai/v1" },
			},
			{ case: "the selected server and ACTUALYZE_TARGET", env: { ACTUALYZE_TARGET: "app" }, url: otherServer },
			{
				case: "the selected server and ACTUALYZE_OPENAI_BASE_URL",
				env: { ACTUALYZE_OPENAI_BASE_URL: appBaseUrl },
				url: otherServer,
			},
		])("reports $case naming different endpoints as unavailable", async ({ env, url }) => {
			const { resolved, checked } = await resolveWith(env, url);
			expect(resolved).toBeUndefined();
			expect(checked).toBeUndefined();
		});

		it.each([
			"http://actualyze.example.com",
			"https://actualyze.example.com/openai/v1",
			"https://actualyze.example.com?",
		])("reports an invalid ACTUALYZE_URL %j as unavailable instead of choosing production", async (value) => {
			const { resolved, checked } = await resolveWith({ ACTUALYZE_URL: value });
			expect(resolved).toBeUndefined();
			expect(checked).toBeUndefined();
		});

		it("reports an invalid selected server as unavailable even when ACTUALYZE_URL is valid", async () => {
			const { resolved, checked } = await resolveWith(
				{ ACTUALYZE_URL: otherServer },
				"https://user@actualyze.example.com",
			);
			expect(resolved).toBeUndefined();
			expect(checked).toBeUndefined();
		});
	});

	describe("when logging in", () => {
		it("prompts once for the key against production when nothing is selected", async () => {
			vi.stubEnv("ACTUALYZE_TARGET", "");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			const interaction = keyInteraction("prod-key");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).resolves.toEqual(
				credential("app", "prod-key"),
			);
			expect(interaction.prompt).toHaveBeenCalledOnce();
			expect(interaction.prompt).toHaveBeenCalledWith({
				type: "secret",
				message: "Actualyze API key for app.actualyze.ai",
			});
			expect(requestedHost(network.mock.calls[0])).toBe("app.actualyze.ai");
		});

		it("logs in to the selected target over ACTUALYZE_TARGET and saves its label", async () => {
			vi.stubEnv("ACTUALYZE_TARGET", "not a label");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({
				fetch: network,
				target: () => "App",
			});
			const interaction = keyInteraction("flag-key");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).resolves.toEqual(
				credential("app", "flag-key"),
			);
			expect(interaction.prompt).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Actualyze API key for app.actualyze.ai",
				}),
			);
			expect(requestedHost(network.mock.calls[0])).toBe("app.actualyze.ai");
		});

		it("logs in to the selected server over ACTUALYZE_URL and saves its base URL", async () => {
			vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:8080");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({
				fetch: network,
				url: () => "Actualyze.Example.com",
			});
			const interaction = keyInteraction("flag-key");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).resolves.toEqual(
				serverCredential("flag-key"),
			);
			expect(interaction.prompt).toHaveBeenCalledWith({
				type: "secret",
				message: "Actualyze API key for actualyze.example.com",
			});
			expect(String(network.mock.calls[0]?.[0])).toBe(`${otherBaseUrl}/models`);
		});

		it("logs in to the server ACTUALYZE_URL names and saves its base URL", async () => {
			vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:8080");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			const interaction = keyInteraction("local-key");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).resolves.toEqual({
				type: "api_key",
				key: "local-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: "http://127.0.0.1:8080/openai/v1" },
			});
			expect(interaction.prompt).toHaveBeenCalledWith({
				type: "secret",
				message: "Actualyze API key for http://127.0.0.1:8080",
			});
			expect(String(network.mock.calls[0]?.[0])).toBe("http://127.0.0.1:8080/openai/v1/models");
		});

		it("rejects an invalid ACTUALYZE_TARGET before prompting", async () => {
			vi.stubEnv("ACTUALYZE_TARGET", "evil.example");
			const network = vi.fn<typeof fetch>();
			const controller = createActualyzeProvider({ fetch: network });
			const interaction = keyInteraction("secret");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).rejects.toBeInstanceOf(
				ActualyzeConfigurationError,
			);
			expect(interaction.prompt).not.toHaveBeenCalled();
			expect(network).not.toHaveBeenCalled();
		});

		it("logs in to ACTUALYZE_OPENAI_BASE_URL and stores it with the key", async () => {
			vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", "https://Actualyze.Example.com/openai/v1/");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			const interaction = keyInteraction("own-key");
			await expect(controller.provider.auth.apiKey?.login?.(interaction)).resolves.toEqual({
				type: "api_key",
				key: "own-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: "https://actualyze.example.com/openai/v1" },
			});
			expect(interaction.prompt).toHaveBeenCalledWith({
				type: "secret",
				message: "Actualyze API key for actualyze.example.com",
			});
			expect(requestedHost(network.mock.calls[0])).toBe("actualyze.example.com");
			expect(controller.getModels().map((model) => model.baseUrl)).toEqual([
				"https://actualyze.example.com/openai/v1",
				"https://actualyze.example.com/openai/v1",
			]);
		});

		it.each<{ env: Record<string, string>; url?: string; message: RegExp }>([
			{ env: { ACTUALYZE_TARGET: "-" }, message: /selects no endpoint/u },
			{ env: { ACTUALYZE_TARGET: "app", ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl }, message: /different endpoints/u },
			{ env: { ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "app" }, message: /different endpoints/u },
			{ env: { ACTUALYZE_TARGET: "app" }, url: otherServer, message: /different endpoints/u },
			{ env: { ACTUALYZE_URL: "http://actualyze.example.com" }, message: /must use https/u },
			{ env: { ACTUALYZE_URL: `${otherServer}/openai/v1` }, message: /only a scheme, host, and port/u },
		])("rejects $env with the selected server $url before prompting", async ({ env, url, message }) => {
			for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
			const network = vi.fn<typeof fetch>();
			const controller = createActualyzeProvider({ fetch: network, url: () => url });
			const interaction = keyInteraction("secret");
			const login = controller.provider.auth.apiKey?.login?.(interaction);
			await expect(login).rejects.toBeInstanceOf(ActualyzeConfigurationError);
			await expect(login).rejects.toThrow(message);
			expect(interaction.prompt).not.toHaveBeenCalled();
			expect(network).not.toHaveBeenCalled();
		});
	});

	describe("when refreshing models", () => {
		const publishAll = async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		};

		it("restores production's cached catalog without network for an ACTUALYZE_API_KEY-only environment", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			const [cached] = parseCatalog({ data: [modelEntry("prod-cached")] }, appBaseUrl);
			await controller.provider.refreshModels?.(
				refreshContext({
					credential: undefined,
					allowNetwork: false,
					stored: { models: [cached] },
					publish: publishAll,
				}),
			);
			expect(network).not.toHaveBeenCalled();
			expect(controller.getModels().map((model) => model.id)).toEqual(["prod-cached"]);
		});

		it("fetches from production with the ambient key for an ACTUALYZE_API_KEY-only environment", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await controller.provider.refreshModels?.(refreshContext({ credential: undefined, publish: publishAll }));
			expect(String(network.mock.calls[0]?.[0])).toBe(`${appBaseUrl}/models`);
			expect(new Headers(network.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer ambient-key");
		});

		it.each<Record<string, string>>([
			{ ACTUALYZE_TARGET: "-" },
			{ ACTUALYZE_URL: "http://actualyze.example.com" },
			{ ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "app" },
		])("sends nothing and installs nothing for the ambient key with %j", async (env) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
			for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			const [cached] = parseCatalog({ data: [modelEntry("prod-cached")] }, appBaseUrl);
			await controller.provider.refreshModels?.(
				refreshContext({ credential: undefined, stored: { models: [cached] }, publish: vi.fn(publishAll) }),
			);
			expect(network).not.toHaveBeenCalled();
			expect(controller.getModels()).toEqual([]);
		});

		it("fetches from ACTUALYZE_OPENAI_BASE_URL when no target is selected", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
			vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", "http://127.0.0.1:8080/openai/v1");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await controller.provider.refreshModels?.(refreshContext({ credential: undefined, publish: publishAll }));
			expect(String(network.mock.calls[0]?.[0])).toBe("http://127.0.0.1:8080/openai/v1/models");
			expect(new Headers(network.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer run-key");
			expect(controller.getModels().map((model) => model.baseUrl)).toEqual([
				"http://127.0.0.1:8080/openai/v1",
				"http://127.0.0.1:8080/openai/v1",
			]);
		});

		it("fetches from the selected server over ACTUALYZE_URL", async () => {
			vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:8080");
			vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({
				fetch: network,
				url: () => otherServer,
			});
			await controller.provider.refreshModels?.(refreshContext({ credential: undefined, publish: publishAll }));
			expect(requestedHost(network.mock.calls[0])).toBe("actualyze.example.com");
			expect(controller.getModels().map((model) => model.baseUrl)).toEqual([otherBaseUrl, otherBaseUrl]);
		});

		it("keeps a stored credential's target over the selected server", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({
				fetch: network,
				url: () => otherServer,
			});
			await controller.provider.refreshModels?.(
				refreshContext({
					credential: credential("app", "stored-key"),
					publish: publishAll,
				}),
			);
			expect(requestedHost(network.mock.calls[0])).toBe("app.actualyze.ai");
		});
	});
});

describe("priming the catalog from the environment", () => {
	it("fetches from production when the environment names a key but no endpoint", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(controller.primeCatalog()).resolves.toBe(true);
		expect(String(network.mock.calls[0]?.[0])).toBe(`${appBaseUrl}/models`);
		expect(controller.getModels().map((model) => model.baseUrl)).toEqual([appBaseUrl, appBaseUrl]);
	});

	it.each([
		{ case: "ACTUALYZE_URL", env: { ACTUALYZE_URL: otherServer }, url: undefined },
		{ case: "the selected server", env: { ACTUALYZE_URL: "http://127.0.0.1:8080" }, url: otherServer },
	])("fetches from the server $case names", async ({ env, url }) => {
		vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, url: () => url });
		await expect(controller.primeCatalog()).resolves.toBe(true);
		expect(String(network.mock.calls[0]?.[0])).toBe(`${otherBaseUrl}/models`);
	});

	it.each<Record<string, string>>([
		{ ACTUALYZE_TARGET: "-" },
		{ ACTUALYZE_URL: "http://actualyze.example.com" },
		{ ACTUALYZE_URL: otherServer, ACTUALYZE_OPENAI_BASE_URL: appBaseUrl },
	])("sends nothing when the environment names a key with %j", async (env) => {
		vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(false);
		expect(network).not.toHaveBeenCalled();
		expect(controller.getModels()).toEqual([]);
	});

	describe("with pi's cached catalog", () => {
		const loopback = "http://127.0.0.1:8080/openai/v1";
		const [cachedA, cachedB] = parseCatalog({ data: [modelEntry("model-a"), modelEntry("model-b")] }, loopback);
		const [foreignA] = parseCatalog({ data: [modelEntry("model-a")] }, "https://app.actualyze.ai/openai/v1");

		it.each([
			{ case: "lists the model for the endpoint", cached: [cachedA, cachedB], modelId: "model-a", fetched: false },
			{ case: "lacks the model", cached: [cachedB], modelId: "model-a", fetched: true },
			{ case: "mixes in another endpoint's entry", cached: [foreignA, cachedB], modelId: "model-b", fetched: true },
			{ case: "is empty", cached: [], modelId: "model-a", fetched: true },
			{
				case: "holds the endpoint's catalog and no model is named",
				cached: [cachedB],
				modelId: undefined,
				fetched: false,
			},
			{
				case: "mixes in another endpoint's entry and no model is named",
				cached: [foreignA, cachedB],
				modelId: undefined,
				fetched: true,
			},
			{ case: "is empty and no model is named", cached: [], modelId: undefined, fetched: true },
		])("fetches $fetched when the cache $case", async ({ cached, modelId, fetched }) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
			vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ modelId, cached })).resolves.toBe(fetched);
			expect(network).toHaveBeenCalledTimes(fetched ? 1 : 0);
		});
	});

	it("installs the catalog and persists it on the next cache-only refresh for the same key and endpoint", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
		vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", "http://127.0.0.1:8080/openai/v1");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(controller.primeCatalog()).resolves.toBe(true);
		expect(String(network.mock.calls[0]?.[0])).toBe("http://127.0.0.1:8080/openai/v1/models");
		expect(controller.getModels().map((model) => model.id)).toEqual(["model-a", "model-b"]);

		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(refreshContext({ credential: undefined, allowNetwork: false, publish }));
		expect(publish.mock.calls[0]?.[0].persist?.models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
		expect(network).toHaveBeenCalledOnce();
	});
});

describe("priming the catalog from pi's stored credential", () => {
	const loopback = "http://127.0.0.1:8080/openai/v1";

	function sent(network: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
		return network.mock.calls.map(
			([input, init]) => `${String(input)} ${new Headers(init?.headers).get("authorization") ?? ""}`,
		);
	}

	const ambientBaseUrl = otherBaseUrl;

	/**
	 * A provider whose environment and selected server together name a usable
	 * key and endpoint of their own. They never fill in a field the credential
	 * lacks; a named model's run may only use them as a whole instead of it.
	 */
	function ambientConfiguration(): ReturnType<typeof createActualyzeProvider> & {
		network: ReturnType<typeof vi.fn<typeof fetch>>;
	} {
		vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
		vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", ambientBaseUrl);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		return { ...createActualyzeProvider({ fetch: network, url: () => otherServer }), network };
	}

	const complete: Array<{ form: string; env: Record<string, string>; baseUrl: string }> = [
		{
			form: "a target label",
			env: { ACTUALYZE_TARGET: "app" },
			baseUrl: appBaseUrl,
		},
		{
			form: "a server address",
			env: { ACTUALYZE_URL: "http://127.0.0.1:8080" },
			baseUrl: loopback,
		},
		{
			form: "a base URL with the - target",
			env: { ACTUALYZE_TARGET: "-", ACTUALYZE_OPENAI_BASE_URL: loopback },
			baseUrl: loopback,
		},
		{ form: "a base URL", env: { ACTUALYZE_OPENAI_BASE_URL: loopback }, baseUrl: loopback },
	];

	it.each<{ form: string; env: Record<string, string>; baseUrl: string; modelId: string | undefined }>(
		complete.flatMap((row) => [
			{ ...row, modelId: undefined },
			{ ...row, modelId: "model-a" },
		]),
	)(
		"fetches with the credential's key from the endpoint $form names, with modelId $modelId",
		async ({ env, baseUrl, modelId }) => {
			const { primeCatalog, getModels, network } = ambientConfiguration();
			await expect(primeCatalog({ credential: { type: "api_key", key: "stored-key", env }, modelId })).resolves.toBe(
				true,
			);
			expect(sent(network)).toEqual([`${baseUrl}/models Bearer stored-key`]);
			expect(getModels().map((model) => model.baseUrl)).toEqual([baseUrl, baseUrl]);
		},
	);

	/** Credentials that do not name both a usable key and a usable endpoint of their own. */
	const incomplete: Array<{ case: string; credential: ApiKeyCredential }> = [
		{ case: "names no endpoint", credential: { type: "api_key", key: "stored-key" } },
		{
			case: "names only the - target",
			credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "-" } },
		},
		{
			case: "names an invalid target",
			credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "not a label" } },
		},
		{
			case: "names plain HTTP off loopback",
			credential: {
				type: "api_key",
				key: "stored-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: "http://example.com/openai/v1" },
			},
		},
		{
			case: "names two different endpoints",
			credential: {
				type: "api_key",
				key: "stored-key",
				env: { ACTUALYZE_TARGET: "app", ACTUALYZE_OPENAI_BASE_URL: loopback },
			},
		},
		{
			case: "names an invalid server address",
			credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_URL: "https://actualyze.example.com/x" } },
		},
		{ case: "has an empty key", credential: { type: "api_key", key: "", env: { ACTUALYZE_TARGET: "app" } } },
		{
			case: "has a key that is not one visible-ASCII token",
			credential: { type: "api_key", key: "stored key", env: { ACTUALYZE_TARGET: "app" } },
		},
	];

	it.each(incomplete)(
		"sends nothing without a named model when the credential $case, whatever the environment and the selected target name",
		async ({ credential: stored }) => {
			const { primeCatalog, getModels, network } = ambientConfiguration();
			await expect(primeCatalog({ credential: stored })).resolves.toBe(false);
			expect(network).not.toHaveBeenCalled();
			expect(getModels()).toEqual([]);
		},
	);

	it.each(incomplete)(
		"fetches with the environment's key from the environment's endpoint for a named model when the credential $case",
		async ({ credential: stored }) => {
			const { primeCatalog, getModels, network } = ambientConfiguration();
			await expect(primeCatalog({ credential: stored, modelId: "model-a" })).resolves.toBe(true);
			expect(sent(network)).toEqual([`${ambientBaseUrl}/models Bearer env-key`]);
			expect(getModels().map((model) => model.baseUrl)).toEqual([ambientBaseUrl, ambientBaseUrl]);
		},
	);

	// The credential holds a usable key, so these show that it never fills in
	// the key an environment-named endpoint lacks.
	it.each([
		{ case: "an endpoint but no key", env: { ACTUALYZE_OPENAI_BASE_URL: ambientBaseUrl }, url: undefined },
		{ case: "a selected server but no key", env: {}, url: otherServer },
		{ case: "nothing", env: {}, url: undefined },
	])(
		"sends nothing for a named model when the credential names no endpoint and the environment names $case",
		async ({ env, url }) => {
			for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, url: () => url });
			await expect(
				controller.primeCatalog({ credential: { type: "api_key", key: "stored-key" }, modelId: "model-a" }),
			).resolves.toBe(false);
			expect(network).not.toHaveBeenCalled();
			expect(controller.getModels()).toEqual([]);
		},
	);

	// The default endpoint never applies to the credential's own key here:
	// only the environment's key goes to it.
	it("fetches with the environment's key from production for a named model when the credential names no endpoint and the environment names only a key", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(
			controller.primeCatalog({ credential: { type: "api_key", key: "stored-key" }, modelId: "model-a" }),
		).resolves.toBe(true);
		expect(sent(network)).toEqual([`${appBaseUrl}/models Bearer env-key`]);
	});

	it("sends nothing without a named model when the credential names no endpoint and the environment names nothing", async () => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		await expect(controller.primeCatalog({ credential: { type: "api_key", key: "stored-key" } })).resolves.toBe(false);
		expect(network).not.toHaveBeenCalled();
	});

	describe("when the stored entry holds server settings", () => {
		it.each<{ case: string; options: { credential?: ApiKeyCredential; storedNamesServer?: boolean } }>([
			{ case: "storedNamesServer is true and there is no credential", options: { storedNamesServer: true } },
			{
				case: "the credential's unusable key comes with a valid server",
				options: { credential: { type: "api_key", key: "bad key", env: { ACTUALYZE_TARGET: "app" } } },
			},
			{
				case: "the credential names contradictory servers",
				options: {
					credential: {
						type: "api_key",
						key: "stored-key",
						env: { ACTUALYZE_TARGET: "app", ACTUALYZE_OPENAI_BASE_URL: loopback },
					},
				},
			},
		])("sends nothing for a named model with only ACTUALYZE_API_KEY when $case", async ({ options }) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ ...options, modelId: "model-a" })).resolves.toBe(false);
			expect(network).not.toHaveBeenCalled();
		});

		it("still fetches with the environment's key from an ambient server when storedNamesServer is true", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			vi.stubEnv("ACTUALYZE_URL", otherServer);
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ storedNamesServer: true, modelId: "model-a" })).resolves.toBe(true);
			expect(sent(network)).toEqual([`${otherBaseUrl}/models Bearer env-key`]);
		});

		it("fetches with the environment's key from production when storedNamesServer is false", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ storedNamesServer: false, modelId: "model-a" })).resolves.toBe(true);
			expect(sent(network)).toEqual([`${appBaseUrl}/models Bearer env-key`]);
		});
	});

	describe("when the credential names only the - target", () => {
		const dash: ApiKeyCredential = { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "-" } };

		it("sends nothing for a named model when the environment names only a key", async () => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ credential: dash, modelId: "model-a" })).resolves.toBe(false);
			expect(network).not.toHaveBeenCalled();
		});

		it.each([
			{ case: "ACTUALYZE_URL", env: { ACTUALYZE_URL: otherServer }, url: undefined },
			{ case: "the selected server", env: {}, url: otherServer },
		])("fetches with the environment's key from the server $case names for a named model", async ({ env, url }) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, url: () => url });
			await expect(controller.primeCatalog({ credential: dash, modelId: "model-a" })).resolves.toBe(true);
			expect(sent(network)).toEqual([`${otherBaseUrl}/models Bearer env-key`]);
		});
	});

	describe("with pi's cached catalog", () => {
		const stored: ApiKeyCredential = {
			type: "api_key",
			key: "stored-key",
			env: { ACTUALYZE_OPENAI_BASE_URL: loopback },
		};
		const [cachedA, cachedB] = parseCatalog({ data: [modelEntry("model-a"), modelEntry("model-b")] }, loopback);
		// The environment names this endpoint, so with a credential that names
		// its own, only the credential's endpoint decides whether the cache is
		// restorable.
		const [ambientA] = parseCatalog({ data: [modelEntry("model-a")] }, appBaseUrl);

		it.each([
			{
				case: "holds the credential endpoint's catalog",
				cached: [cachedA, cachedB],
				modelId: undefined,
				fetched: false,
			},
			{ case: "holds only the environment endpoint's catalog", cached: [ambientA], modelId: undefined, fetched: true },
			{ case: "mixes in another endpoint's entry", cached: [ambientA, cachedB], modelId: undefined, fetched: true },
			{ case: "is empty", cached: [], modelId: undefined, fetched: true },
			{ case: "lists the named model", cached: [cachedA, cachedB], modelId: "model-a", fetched: false },
			{ case: "lacks the named model", cached: [cachedB], modelId: "model-a", fetched: true },
		])("fetches $fetched when the cache $case", async ({ cached, modelId, fetched }) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			vi.stubEnv("ACTUALYZE_TARGET", "app");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await expect(controller.primeCatalog({ credential: stored, modelId, cached })).resolves.toBe(fetched);
			expect(sent(network)).toEqual(fetched ? [`${loopback}/models Bearer stored-key`] : []);
		});

		it.each([
			{ case: "lists the named model for the environment's endpoint", cached: [ambientA], fetched: false },
			{ case: "lists the named model only for another endpoint", cached: [cachedA], fetched: true },
		])(
			"fetches $fetched for a named model when the credential names no endpoint and the cache $case",
			async ({ cached, fetched }) => {
				vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
				vi.stubEnv("ACTUALYZE_TARGET", "app");
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
				const controller = createActualyzeProvider({ fetch: network });
				await expect(
					controller.primeCatalog({ credential: { type: "api_key", key: "stored-key" }, modelId: "model-a", cached }),
				).resolves.toBe(fetched);
				expect(sent(network)).toEqual(fetched ? [`${appBaseUrl}/models Bearer env-key`] : []);
			},
		);
	});
});

describe("dynamic Actualyze catalog lifecycle", () => {
	it("restores only a complete target-matching catalog", async () => {
		const controller = createActualyzeProvider();
		const matching = {
			...modelEntry("cached"),
		};
		const [cachedModel] = parseCatalog({ data: [matching] }, appBaseUrl);
		const publications: ModelsPublication[] = [];
		await controller.provider.refreshModels?.(
			refreshContext({
				allowNetwork: false,
				stored: { models: [cachedModel] },
				publish: async (publication) => {
					publications.push(publication);
					publication.update?.();
					return true;
				},
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["cached"]);
		expect(publications[0]?.persist).toBeUndefined();
	});

	it("deletes a mismatched-target cache without installing it", async () => {
		const controller = createActualyzeProvider();
		const stale = {
			id: "stale",
			name: "stale",
			api: "openai-completions",
			provider: "actualyze",
			baseUrl: otherBaseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		} satisfies Model<"openai-completions">;
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				allowNetwork: false,
				stored: { models: [stale] },
				publish,
			}),
		);
		expect(controller.getModels()).toEqual([]);
		expect(publish).toHaveBeenCalledWith(expect.objectContaining({ persist: null }));
	});

	it("deletes a same-target cache that holds a non-chat model entry", async () => {
		const controller = createActualyzeProvider();
		const [chat] = parseCatalog({ data: [modelEntry("chat")] }, appBaseUrl);
		// The image API is an open string, so only the model type tells this
		// entry apart from a restorable chat model.
		const image = {
			type: "image",
			id: "image",
			name: "image",
			api: "openai-completions",
			provider: "actualyze",
			baseUrl: appBaseUrl,
			input: ["text"],
			output: ["image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} satisfies ImageModel<ImageApi>;
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				allowNetwork: false,
				stored: { models: [chat, image] },
				publish,
			}),
		);
		expect(controller.getModels()).toEqual([]);
		expect(publish).toHaveBeenCalledWith(expect.objectContaining({ persist: null }));
	});

	it("restores a persisted matching-server catalog for ambient-env-only credentials without network", async () => {
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
		const controller = createActualyzeProvider({
			fetch: async () => {
				throw new Error("cache-only refresh must not use the network");
			},
		});
		const [cached] = parseCatalog({ data: [modelEntry("ambient-cached")] }, otherBaseUrl);
		const publications: ModelsPublication[] = [];
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: undefined,
				allowNetwork: false,
				stored: { models: [cached] },
				publish: async (publication) => {
					publications.push(publication);
					publication.update?.();
					return true;
				},
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["ambient-cached"]);
		expect(publications[0]?.persist).toBeUndefined();
	});

	it("restores the matching cache for a stored endpoint with an ambient key", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
		const controller = createActualyzeProvider({
			fetch: async () => {
				throw new Error("cache-only refresh must not use the network");
			},
		});
		const [cached] = parseCatalog({ data: [modelEntry("stored-target-model")] }, otherBaseUrl);
		const publications: ModelsPublication[] = [];
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: { type: "api_key", env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl } },
				allowNetwork: false,
				stored: { models: [cached] },
				publish: async (publication) => {
					publications.push(publication);
					publication.update?.();
					return true;
				},
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["stored-target-model"]);
		expect(publications[0]?.persist).toBeUndefined();
	});

	describe("after a logout, when nothing resolves but resolve() saw a stored login", () => {
		async function loggedOut(): Promise<{
			controller: ReturnType<typeof createActualyzeProvider>;
			network: ReturnType<typeof vi.fn<typeof fetch>>;
		}> {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network });
			await controller.provider.auth.apiKey?.resolve({
				ctx: authContext({}),
				credential: serverCredential("stored-key"),
				signal: new AbortController().signal,
			});
			return { controller, network };
		}

		it("sends nothing on a network refresh", async () => {
			const { controller, network } = await loggedOut();
			const publish = vi.fn(async (publication: ModelsPublication) => {
				publication.update?.();
				return true;
			});
			await controller.provider.refreshModels?.(refreshContext({ credential: undefined, allowNetwork: true, publish }));
			expect(network).not.toHaveBeenCalled();
			expect(publish).not.toHaveBeenCalled();
			expect(controller.getModels()).toEqual([]);
		});

		it("still restores a cached catalog for the last resolved endpoint without a request", async () => {
			const { controller, network } = await loggedOut();
			const cached = parseCatalog(catalogPayload, otherBaseUrl);
			const publications: ModelsPublication[] = [];
			await controller.provider.refreshModels?.(
				refreshContext({
					credential: undefined,
					allowNetwork: true,
					stored: { models: cached },
					publish: async (publication) => {
						publications.push(publication);
						publication.update?.();
						return true;
					},
				}),
			);
			expect(network).not.toHaveBeenCalled();
			expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([
				`model-a ${otherBaseUrl}`,
				`model-b ${otherBaseUrl}`,
			]);
			expect(publications.map((publication) => publication.persist)).toEqual([undefined]);
		});

		it("deletes a cached catalog for another endpoint without a request", async () => {
			const { controller, network } = await loggedOut();
			const publish = vi.fn(async (publication: ModelsPublication) => {
				publication.update?.();
				return true;
			});
			await controller.provider.refreshModels?.(
				refreshContext({
					credential: undefined,
					allowNetwork: true,
					stored: { models: parseCatalog(catalogPayload, appBaseUrl) },
					publish,
				}),
			);
			expect(network).not.toHaveBeenCalled();
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ persist: null }));
			expect(controller.getModels()).toEqual([]);
		});
	});

	it("prefers live ambient env over a stale last resolution after credential removal", async () => {
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			return jsonResponse({
				data: [modelEntry(url.hostname === "actualyze.example.com" ? "b-model" : "a-model")],
			});
		});
		const controller = createActualyzeProvider({ fetch: network });
		// Resolving a stored production credential seeds lastResolvedConfiguration at production.
		await controller.provider.auth.apiKey?.resolve({
			ctx: authContext({}),
			credential: credential("app", "a-key"),
			signal: new AbortController().signal,
		});
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(refreshContext({ credential: credential("app", "a-key"), publish }));
		expect(controller.getModels().map((model) => model.id)).toEqual(["a-model"]);

		// Credential removed; ambient env now points at the other server. The
		// stale production resolution must not win: the other server's baseUrl
		// governs the restore filter and refresh.
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		vi.stubEnv("ACTUALYZE_API_KEY", "b-key");
		const [staleA] = parseCatalog({ data: [modelEntry("a-model")] }, appBaseUrl);
		const publications: ModelsPublication[] = [];
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: undefined,
				stored: { models: [staleA] },
				publish: async (publication) => {
					publications.push(publication);
					publication.update?.();
					return true;
				},
			}),
		);
		expect(publications[0]?.persist).toBeNull();
		expect(controller.getModels().map((model) => model.id)).toEqual(["b-model"]);
		expect(publications.at(-1)?.persist?.models.map((model) => model.id)).toEqual(["b-model"]);
		expect(publications.at(-1)?.persist?.models.every((model) => model.baseUrl === otherBaseUrl)).toBe(true);
	});

	it("does not restore a mismatched-server cache for ambient-env-only credentials", async () => {
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
		const controller = createActualyzeProvider({
			fetch: async () => {
				throw new Error("cache-only refresh must not use the network");
			},
		});
		const [foreign] = parseCatalog({ data: [modelEntry("foreign")] }, appBaseUrl);
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: undefined,
				allowNetwork: false,
				stored: { models: [foreign] },
				publish,
			}),
		);
		expect(controller.getModels()).toEqual([]);
		expect(publish).toHaveBeenCalledWith(expect.objectContaining({ persist: null }));
	});

	it("persists a fresh same-target login catalog instead of restoring the old key's cache", async () => {
		const controller = createActualyzeProvider({
			fetch: async () => jsonResponse({ data: [modelEntry("fresh-entitlement")] }),
		});
		vi.stubEnv("ACTUALYZE_TARGET", "app");
		const answers = ["rotated-key"];
		await controller.provider.auth.apiKey?.login?.({
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: vi.fn(),
		});
		const [oldCachedModel] = parseCatalog({ data: [modelEntry("old-entitlement")] }, appBaseUrl);
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: credential("app", "rotated-key"),
				allowNetwork: false,
				stored: { models: [oldCachedModel] },
				publish,
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["fresh-entitlement"]);
		expect(publish.mock.calls[0]?.[0].persist?.models.map((model) => model.id)).toEqual(["fresh-entitlement"]);
	});

	it("preserves the login catalog when a superseded stale refresh's publishes fail", async () => {
		const controller = createActualyzeProvider({
			fetch: async () => jsonResponse({ data: [modelEntry("fresh-login-model")] }),
		});
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		const answers = ["new-key"];
		await controller.provider.auth.apiKey?.login?.({
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: vi.fn(),
		});
		// pi's post-login refresh supersedes the stale in-flight refresh, so its
		// publishes return false; the pending login catalog must survive them.
		const [oldCachedModel] = parseCatalog({ data: [modelEntry("old-model")] }, appBaseUrl);
		const superseded = vi.fn(async (_publication: ModelsPublication) => false);
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: credential("app", "old-key"),
				stored: { models: [oldCachedModel] },
				publish: superseded,
			}),
		);
		expect(superseded).toHaveBeenCalled();
		expect(controller.getModels().map((model) => model.id)).toEqual(["fresh-login-model"]);

		// The follow-up refresh carrying the new credential still publishes the
		// pending login catalog.
		const matching = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("new-key"),
				allowNetwork: false,
				publish: matching,
			}),
		);
		expect(matching).toHaveBeenCalledOnce();
		expect(matching.mock.calls[0]?.[0].persist?.models.map((model) => model.id)).toEqual(["fresh-login-model"]);
	});

	it("preserves the pending login catalog across a successful mismatched refresh", async () => {
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			return jsonResponse({
				data: [modelEntry(url.hostname === "app.actualyze.ai" ? "old-model" : "fresh-login-model")],
			});
		});
		const controller = createActualyzeProvider({ fetch: network });
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		const answers = ["new-key"];
		await controller.provider.auth.apiKey?.login?.({
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: vi.fn(),
		});
		// A mismatched refresh publishes the old target's catalog (restore and
		// network both run) but never consumes the pending login catalog: a
		// successful publish could equally be a stale refresh racing the login.
		const [oldCachedModel] = parseCatalog({ data: [modelEntry("old-model")] }, appBaseUrl);
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: credential("app", "old-key"),
				stored: { models: [oldCachedModel] },
				publish,
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["old-model"]);
		const refreshInput = network.mock.calls.at(-1)?.[0];
		const refreshedHost = new URL(refreshInput instanceof Request ? refreshInput.url : String(refreshInput)).hostname;
		expect(refreshedHost).toBe("app.actualyze.ai");

		// Pending survived: a later refresh matching the login credential
		// republishes the login catalog from memory without a network fetch.
		const later = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		network.mockClear();
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("new-key"),
				publish: later,
			}),
		);
		expect(network).not.toHaveBeenCalled();
		expect(later.mock.calls[0]?.[0].persist?.models.map((model) => model.id)).toEqual(["fresh-login-model"]);
		expect(controller.getModels().map((model) => model.id)).toEqual(["fresh-login-model"]);
	});

	it("recovers the login catalog when a stale refresh's publish lands before supersession", async () => {
		// Models pi's real ordering: pi does not supersede an in-flight refresh at
		// provider-login time, so a stale old-credential refresh's network publish
		// can still succeed AFTER login completes. The pending login catalog must
		// survive that publish so the post-login sync refresh can restore it.
		let releaseOldFetch: (() => void) | undefined;
		const oldFetchGate = new Promise<void>((resolve) => {
			releaseOldFetch = resolve;
		});
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.hostname === "app.actualyze.ai") {
				await oldFetchGate;
				return jsonResponse({ data: [modelEntry("old-model")] });
			}
			return jsonResponse({ data: [modelEntry("fresh-login-model")] });
		});
		const controller = createActualyzeProvider({ fetch: network });

		// Stale refresh starts with the old credential; its network fetch stalls.
		let persisted: ModelsPublication["persist"];
		const publish = vi.fn(async (publication: ModelsPublication) => {
			if (publication.persist !== undefined) persisted = publication.persist;
			publication.update?.();
			return true;
		});
		const staleRefresh = controller.provider.refreshModels?.(
			refreshContext({
				credential: credential("app", "old-key"),
				publish,
			}),
		);

		// Login completes while the stale refresh is in flight.
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		const answers = ["new-key"];
		await controller.provider.auth.apiKey?.login?.({
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: vi.fn(),
		});
		expect(controller.getModels().map((model) => model.id)).toEqual(["fresh-login-model"]);

		// The stale fetch resolves and its publish succeeds (generation still
		// current at publish time, so no supersession happened).
		releaseOldFetch?.();
		await staleRefresh;
		expect(controller.getModels().map((model) => model.id)).toEqual(["old-model"]);

		// Post-login sync refresh: cache-only, new credential, stored = whatever
		// the stale refresh persisted. It must restore the LOGIN catalog.
		const syncPublish = vi.fn(async (publication: ModelsPublication) => {
			if (publication.persist !== undefined) persisted = publication.persist;
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("new-key"),
				allowNetwork: false,
				stored: persisted ? { models: persisted.models } : undefined,
				publish: syncPublish,
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["fresh-login-model"]);
		expect(persisted?.models.map((model) => model.id)).toEqual(["fresh-login-model"]);
	});

	it("clears a foreign in-memory catalog on a cache-only mismatched refresh without a stored generation", async () => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("a-model")] }));
		const controller = createActualyzeProvider({ fetch: network });
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		// Install production's catalog.
		await controller.provider.refreshModels?.(refreshContext({ credential: credential("app", "a-key"), publish }));
		expect(controller.getModels().map((model) => model.id)).toEqual(["a-model"]);

		// Cache-only refresh under the other server with no stored generation:
		// the in-memory production catalog must not stay visible under its auth.
		const cleanup = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("b-key"),
				allowNetwork: false,
				publish: cleanup,
			}),
		);
		expect(cleanup).toHaveBeenCalledOnce();
		expect(cleanup.mock.calls[0]?.[0].persist).toBeNull();
		expect(controller.getModels()).toEqual([]);
	});

	it("clears an installed old-target catalog when external configuration changes", async () => {
		const controller = createActualyzeProvider({
			fetch: async () => jsonResponse({ data: [modelEntry("old-model")] }),
		});
		const publish = async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		};
		await controller.provider.refreshModels?.(refreshContext({ credential: credential("app", "old-key"), publish }));
		const [storedOld] = parseCatalog({ data: [modelEntry("old-model")] }, appBaseUrl);
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("new-key"),
				allowNetwork: false,
				stored: { models: [storedOld] },
				publish,
			}),
		);
		expect(controller.getModels()).toEqual([]);
	});

	it("clears an old target and publishes the new target's network generation", async () => {
		const network = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(input instanceof Request ? input.url : input);
			return jsonResponse({
				data: [modelEntry(url.hostname === "actualyze.example.com" ? "new-model" : "old-model")],
			});
		});
		const controller = createActualyzeProvider({ fetch: network });
		const publications: ModelsPublication[] = [];
		const publish = async (publication: ModelsPublication) => {
			publications.push(publication);
			publication.update?.();
			return true;
		};
		await controller.provider.refreshModels?.(refreshContext({ credential: credential("app", "old-key"), publish }));
		const [storedOld] = parseCatalog({ data: [modelEntry("old-model")] }, appBaseUrl);
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("new-key"),
				stored: { models: [storedOld] },
				publish,
			}),
		);
		expect(controller.getModels().map((model) => model.id)).toEqual(["new-model"]);
		expect(publications.at(-1)?.persist?.models.map((model) => model.id)).toEqual(["new-model"]);
		expect(network).toHaveBeenCalledTimes(2);
	});

	it("atomically publishes a complete network generation", async () => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network });
		const publish = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});
		await controller.provider.refreshModels?.(refreshContext({ publish }));
		expect(controller.getModels().map((model) => model.id)).toEqual(["model-a", "model-b"]);
		expect(publish.mock.calls[0]?.[0].persist?.models).toHaveLength(2);
	});

	it("replaces a restored zero-cost generation with the listed costs on the next network refresh", async () => {
		const network = vi.fn<typeof fetch>(async () =>
			jsonResponse({
				data: [
					modelEntry("priced", {
						cost: { input: 3, output: 15, cache_read: 0.3 },
					}),
				],
			}),
		);
		const controller = createActualyzeProvider({ fetch: network });
		// The stored generation holds the zero unknown-price sentinel for every rate.
		const [zeroCost] = parseCatalog({ data: [modelEntry("priced")] }, appBaseUrl);
		const stored = { models: [zeroCost] };
		const publications: ModelsPublication[] = [];
		const publish = async (publication: ModelsPublication) => {
			publications.push(publication);
			publication.update?.();
			return true;
		};

		await controller.provider.refreshModels?.(refreshContext({ allowNetwork: false, stored, publish }));
		expect(controller.getModels()[0]?.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
		expect(publications.at(-1)?.persist).toBeUndefined();
		expect(network).not.toHaveBeenCalled();

		await controller.provider.refreshModels?.(refreshContext({ stored, publish }));
		const listed = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
		expect(controller.getModels()[0]?.cost).toEqual(listed);
		expect(publications.at(-1)?.persist?.models).toEqual([expect.objectContaining({ id: "priced", cost: listed })]);
	});

	it("retains the previous generation when a refresh is invalid", async () => {
		const responses = [
			jsonResponse(catalogPayload),
			jsonResponse({
				data: [modelEntry("duplicate"), modelEntry("duplicate")],
			}),
		];
		const controller = createActualyzeProvider({
			fetch: async () => responses.shift() ?? jsonResponse({ data: [] }),
		});
		const publish = async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		};
		await controller.provider.refreshModels?.(refreshContext({ publish }));
		await expect(controller.provider.refreshModels?.(refreshContext({ publish }))).rejects.toThrow(/duplicate/u);
		expect(controller.getModels().map((model) => model.id)).toEqual(["model-a", "model-b"]);
	});
});

/** `URL authorization` for every request sent. */
function sentRequests(network: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
	return network.mock.calls.map(
		([input, init]) => `${String(input)} ${new Headers(init?.headers).get("authorization") ?? ""}`,
	);
}

describe("a command-line key", () => {
	const commandLineKey = () => "cli-key";

	it("sends the key to production when nothing names a server", async () => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(true);
		expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
		expect(controller.getModels().map((model) => model.baseUrl)).toEqual([appBaseUrl, appBaseUrl]);
	});

	it.each<{ case: string; env: Record<string, string>; url?: string; baseUrl: string }>([
		{ case: "ACTUALYZE_URL", env: { ACTUALYZE_URL: otherServer }, baseUrl: otherBaseUrl },
		{ case: "the selected server", env: {}, url: "http://127.0.0.1:8080", baseUrl: "http://127.0.0.1:8080/openai/v1" },
		{ case: "ACTUALYZE_OPENAI_BASE_URL", env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl }, baseUrl: otherBaseUrl },
	])("sends the key to the server $case names", async ({ env, url, baseUrl }) => {
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, url: () => url, apiKey: commandLineKey });
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(true);
		expect(sentRequests(network)).toEqual([`${baseUrl}/models Bearer cli-key`]);
	});

	it.each([undefined, ""])("primes with the environment's key when the command-line key is %j", async (key) => {
		vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, apiKey: () => key });
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(true);
		expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer env-key`]);
	});

	// pi resolves a command-line key as a credential of its own with no
	// endpoint, so neither the saved key nor the saved endpoint applies.
	it.each<{ case: string; credential: ApiKeyCredential }>([
		{ case: "another server", credential: serverCredential("stored-key") },
		{ case: "only the - target", credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "-" } } },
	])(
		"uses the key in place of ACTUALYZE_API_KEY and a saved credential naming $case, sending it to production",
		async ({ credential: stored }) => {
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			await expect(
				controller.primeCatalog({ credential: stored, storedNamesServer: true, modelId: "model-a" }),
			).resolves.toBe(true);
			expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
		},
	);

	it("uses the key in place of the stored credential that a network refresh receives", async () => {
		vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: serverCredential("stored-key"),
				publish: async (publication) => {
					publication.update?.();
					return true;
				},
			}),
		);
		expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
		expect(controller.getModels().map((model) => model.baseUrl)).toEqual([appBaseUrl, appBaseUrl]);
	});

	it("leaves check and resolve to the credential pi passes", async () => {
		const { provider } = createActualyzeProvider({ apiKey: commandLineKey });
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({}),
				credential: serverCredential("stored-key"),
				signal: new AbortController().signal,
			}),
		).resolves.toMatchObject({ auth: { apiKey: "stored-key", baseUrl: otherBaseUrl } });
		// pi passes the command-line key itself once it applies it.
		await expect(
			provider.auth.apiKey?.check?.({ ctx: authContext({}), signal: new AbortController().signal }),
		).resolves.toBeUndefined();
	});

	describe("once pi applies it", () => {
		function refreshWith(
			controller: ReturnType<typeof createActualyzeProvider>,
			credential: ApiKeyCredential | undefined,
			allowNetwork = true,
		): Promise<void> | undefined {
			return controller.provider.refreshModels?.(
				refreshContext({
					credential,
					allowNetwork,
					publish: async (publication) => {
						publication.update?.();
						return true;
					},
				}),
			);
		}

		// pi refreshes in two phases. The cache-only phase passes the
		// credential as pi holds it: the bare override once pi applies the
		// key, nothing after /logout. The network phase passes the key with
		// the endpoint env that resolve() returned.
		const bareKey: ApiKeyCredential = { type: "api_key", key: "cli-key" };
		const resolvedKey: ApiKeyCredential = { type: "api_key", key: "cli-key", env: { ACTUALYZE_TARGET: "app" } };

		/** pi's two-phase refresh: cache-only with `held`, then network with `resolved`. */
		async function piRefresh(
			controller: ReturnType<typeof createActualyzeProvider>,
			held: ApiKeyCredential | undefined,
			resolved: ApiKeyCredential | undefined = held,
		): Promise<void> {
			await refreshWith(controller, held, false);
			await refreshWith(controller, resolved, true);
		}

		/** Startup refreshes with the stored login, then pi applies the command-line key. */
		async function applied(network: ReturnType<typeof vi.fn<typeof fetch>>) {
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			await piRefresh(controller, serverCredential("stored-key"));
			await piRefresh(controller, bareKey, resolvedKey);
			expect(sentRequests(network)).toEqual([
				`${appBaseUrl}/models Bearer cli-key`,
				`${appBaseUrl}/models Bearer cli-key`,
			]);
			network.mockClear();
			return controller;
		}

		it("sends the environment's key after a logout, though the getter still returns the command-line key", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = await applied(network);
			vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
			await piRefresh(controller, undefined);
			expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer env-key`]);
		});

		it("sends nothing after a logout with no environment key", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = await applied(network);
			await piRefresh(controller, undefined);
			expect(network).not.toHaveBeenCalled();
		});

		it("keeps the command-line key when only network refreshes follow its handoff", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = await applied(network);
			await refreshWith(controller, resolvedKey, true);
			expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
		});

		// pi resolves auth with the applied key before it sends a request, so
		// the provider has seen that key in resolve() too by the time of logout.
		it("sends nothing after a logout with no environment key when pi had resolved the command-line key", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = await applied(network);
			await controller.provider.auth.apiKey?.resolve({
				ctx: authContext({}),
				credential: { type: "api_key", key: "cli-key" },
				signal: new AbortController().signal,
			});
			await piRefresh(controller, undefined);
			expect(sentRequests(network)).toEqual([]);
		});

		it("uses a stored credential pi passes later instead of the command-line key", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = await applied(network);
			await piRefresh(controller, serverCredential("stored-key"));
			expect(sentRequests(network)).toEqual([`${otherBaseUrl}/models Bearer stored-key`]);
		});

		it("keeps a catalog from a later login to another server", async () => {
			const network = vi.fn<typeof fetch>(async (input) =>
				jsonResponse({ data: [modelEntry(requestedHost([input]) === "actualyze.example.com" ? "other" : "app")] }),
			);
			const controller = await applied(network);
			await piRefresh(controller, undefined);
			vi.stubEnv("ACTUALYZE_URL", otherServer);
			await expect(controller.provider.auth.apiKey?.login?.(keyInteraction("new-key"))).resolves.toEqual(
				serverCredential("new-key"),
			);
			expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([`other ${otherBaseUrl}`]);
			network.mockClear();

			await refreshWith(controller, serverCredential("new-key"), false);
			await refreshWith(controller, serverCredential("new-key"));
			expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([`other ${otherBaseUrl}`]);
			expect(sentRequests(network)).toEqual([`${otherBaseUrl}/models Bearer new-key`]);
		});

		describe("onApiKeyDropped", () => {
			const sameKeyLogin: ApiKeyCredential = {
				type: "api_key",
				key: "cli-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
			};

			function reporting(apiKey: () => string | undefined = commandLineKey) {
				const calls: boolean[] = [];
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
				const controller = createActualyzeProvider({
					fetch: network,
					apiKey,
					onApiKeyDropped: (dropped) => calls.push(dropped),
				});
				return { controller, calls };
			}

			it("is never called before pi hands over the bare key", async () => {
				const { controller, calls } = reporting();
				await piRefresh(controller, serverCredential("stored-key"));
				await piRefresh(controller, sameKeyLogin);
				await piRefresh(controller, undefined);
				expect(calls).toEqual([]);
			});

			it("reports false on a cache-only handoff and true on the next cache-only refresh without the bare key", async () => {
				const { controller, calls } = reporting();
				await piRefresh(controller, serverCredential("stored-key"));
				await refreshWith(controller, bareKey, false);
				expect(calls).toEqual([false]);
				await refreshWith(controller, undefined, false);
				expect(calls).toEqual([false, true]);
			});

			it.each<{ case: string; credential: ApiKeyCredential | undefined }>([
				{ case: "the resolved key with its default server env", credential: resolvedKey },
				{ case: "the same key with another server env", credential: sameKeyLogin },
				{ case: "another stored login", credential: serverCredential("stored-key") },
				{ case: "no credential", credential: undefined },
				{ case: "the bare key", credential: bareKey },
			])(
				"is not called for a network refresh with $case, before or after the handoff",
				async ({ credential: next }) => {
					const { controller, calls } = reporting();
					await refreshWith(controller, next, true);
					expect(calls).toEqual([]);
					await refreshWith(controller, bareKey, false);
					await refreshWith(controller, next, true);
					expect(calls).toEqual([false]);
				},
			);

			it.each<{ case: string; credential: ApiKeyCredential }>([
				{ case: "another stored login", credential: serverCredential("stored-key") },
				{ case: "a stored login that holds the same key with its own server", credential: sameKeyLogin },
			])(
				"reports true for $case in a cache-only refresh after the handoff, and false again for the bare key",
				async ({ credential: next }) => {
					const { controller, calls } = reporting();
					await refreshWith(controller, bareKey, false);
					await refreshWith(controller, next, false);
					await refreshWith(controller, bareKey, false);
					expect(calls).toEqual([false, true, false]);
				},
			);

			it.each([undefined, ""])("is never called when the command-line key is %j", async (key) => {
				const { controller, calls } = reporting(() => key);
				await refreshWith(controller, bareKey, false);
				await refreshWith(controller, undefined, false);
				expect(calls).toEqual([]);
			});
		});

		// A network-phase credential carries the key with a server env, so it
		// does not hand the key over even when the key matches.
		it("does not latch on a network refresh with the same key and a server env", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			await refreshWith(controller, {
				type: "api_key",
				key: "cli-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
			});
			await refreshWith(controller, serverCredential("stored-key"));
			expect(sentRequests(network)).toEqual([
				`${appBaseUrl}/models Bearer cli-key`,
				`${appBaseUrl}/models Bearer cli-key`,
			]);
		});

		it("does not latch on a network refresh with the bare key", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			await refreshWith(controller, bareKey, true);
			network.mockClear();
			await refreshWith(controller, serverCredential("stored-key"), true);
			expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
		});

		// pi's override is the bare key; a saved login that holds the same key
		// carries its own server and is not that override.
		describe("when the stored login holds the same key with its own server", () => {
			const sameKeyLogin: ApiKeyCredential = {
				type: "api_key",
				key: "cli-key",
				env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
			};

			it("keeps the primed catalog and the command-line key's server across the startup refresh", async () => {
				const network = vi.fn<typeof fetch>(async (input) =>
					jsonResponse({ data: [modelEntry(requestedHost([input]) === "app.actualyze.ai" ? "primed" : "other")] }),
				);
				const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
				await expect(controller.primeCatalog({ credential: sameKeyLogin, modelId: "primed" })).resolves.toBe(true);
				const publications: ModelsPublication[] = [];
				await controller.provider.refreshModels?.(
					refreshContext({
						credential: sameKeyLogin,
						allowNetwork: false,
						stored: { models: parseCatalog({ data: [modelEntry("other")] }, otherBaseUrl) },
						publish: async (publication) => {
							publications.push(publication);
							publication.update?.();
							return true;
						},
					}),
				);
				expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([`primed ${appBaseUrl}`]);
				expect(publications.at(-1)?.persist?.models.map((model) => model.baseUrl)).toEqual([appBaseUrl]);

				// Not latched: the next network refresh with that login still goes to the command-line key's server.
				network.mockClear();
				await refreshWith(controller, sameKeyLogin);
				expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
				expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([`primed ${appBaseUrl}`]);
			});

			it("uses the ambient server for the command-line key across that refresh", async () => {
				vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:8080");
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
				const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
				await refreshWith(controller, sameKeyLogin);
				await refreshWith(controller, sameKeyLogin);
				expect(sentRequests(network)).toEqual([
					"http://127.0.0.1:8080/openai/v1/models Bearer cli-key",
					"http://127.0.0.1:8080/openai/v1/models Bearer cli-key",
				]);
			});

			it("latches on a later bare key, after which the stored login's own server applies", async () => {
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
				const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
				await piRefresh(controller, sameKeyLogin);
				await refreshWith(controller, bareKey, false);
				network.mockClear();
				await refreshWith(controller, sameKeyLogin);
				expect(sentRequests(network)).toEqual([`${otherBaseUrl}/models Bearer cli-key`]);
			});
		});

		it.each<{ case: string; env: Record<string, string> }>([
			{ case: "an empty env", env: {} },
			{ case: "empty server settings", env: { ACTUALYZE_TARGET: "", ACTUALYZE_URL: "" } },
		])("latches on the key with $case", async ({ env }) => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			await refreshWith(controller, { type: "api_key", key: "cli-key", env }, false);
			network.mockClear();
			await refreshWith(controller, serverCredential("stored-key"));
			expect(sentRequests(network)).toEqual([`${otherBaseUrl}/models Bearer stored-key`]);
		});
	});

	describe("across pi's startup refresh", () => {
		const publishAll = vi.fn(async (publication: ModelsPublication) => {
			publication.update?.();
			return true;
		});

		it.each([
			{ case: "production", url: undefined, baseUrl: appBaseUrl },
			{ case: "the selected server", url: otherServer, baseUrl: otherBaseUrl },
		])(
			"restores a cached catalog for $case that lists the named model, with no stored or environment key",
			async ({ url, baseUrl }) => {
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
				const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey, url: () => url });
				const cached = parseCatalog(catalogPayload, baseUrl);
				await expect(controller.primeCatalog({ modelId: "model-a", cached })).resolves.toBe(false);
				await controller.provider.refreshModels?.(
					refreshContext({
						credential: undefined,
						allowNetwork: false,
						stored: { models: cached },
						publish: publishAll,
					}),
				);
				expect(network).not.toHaveBeenCalled();
				expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([
					`model-a ${baseUrl}`,
					`model-b ${baseUrl}`,
				]);
			},
		);

		it("keeps and persists the primed catalog when the stored login names another server", async () => {
			const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("primed")] }));
			const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
			const stored = serverCredential("stored-key");
			await expect(controller.primeCatalog({ credential: stored, modelId: "primed" })).resolves.toBe(true);
			const [storedOther] = parseCatalog({ data: [modelEntry("other-model")] }, otherBaseUrl);
			const publications: ModelsPublication[] = [];
			await controller.provider.refreshModels?.(
				refreshContext({
					credential: stored,
					allowNetwork: false,
					stored: { models: [storedOther] },
					publish: async (publication) => {
						publications.push(publication);
						publication.update?.();
						return true;
					},
				}),
			);
			expect(sentRequests(network)).toEqual([`${appBaseUrl}/models Bearer cli-key`]);
			expect(controller.getModels().map((model) => `${model.id} ${model.baseUrl}`)).toEqual([`primed ${appBaseUrl}`]);
			expect(publications.at(-1)?.persist?.models.map((model) => `${model.id} ${model.baseUrl}`)).toEqual([
				`primed ${appBaseUrl}`,
			]);
		});
	});

	it.each<{ case: string; env: Record<string, string>; url?: string | boolean; target?: string | boolean }>([
		{ case: "an invalid ACTUALYZE_URL", env: { ACTUALYZE_URL: "http://actualyze.example.com" } },
		{
			case: "ACTUALYZE_URL and ACTUALYZE_TARGET disagreeing",
			env: { ACTUALYZE_URL: otherServer, ACTUALYZE_TARGET: "app" },
		},
		{ case: "ACTUALYZE_TARGET=-", env: { ACTUALYZE_TARGET: "-" } },
		{ case: "a server flag without a value", env: {}, url: true },
		{ case: "a target flag without a value", env: {}, target: true },
	])("sends nothing with $case", async ({ env, url, target }) => {
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({
			fetch: network,
			url: () => url,
			target: () => target,
			apiKey: commandLineKey,
		});
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(false);
		expect(network).not.toHaveBeenCalled();
	});

	it.each([
		{ case: "lists the named model for production", modelId: "model-a", fetched: false },
		{ case: "lacks the named model", modelId: "model-c", fetched: true },
	])("fetches $fetched when the cache $case", async ({ modelId, fetched }) => {
		const cached = parseCatalog(catalogPayload, appBaseUrl);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ fetch: network, apiKey: commandLineKey });
		await expect(controller.primeCatalog({ modelId, cached })).resolves.toBe(fetched);
		expect(network).toHaveBeenCalledTimes(fetched ? 1 : 0);
	});
});

describe("a server flag given without a value", () => {
	const flags: Array<{ flag: string; options: { url?: () => true; target?: () => true } }> = [
		{ flag: "url", options: { url: () => true } },
		{ flag: "target", options: { target: () => true } },
	];

	it.each(flags)(
		"reports the provider unavailable for $flag even when the environment names a server and a key",
		async ({ options }) => {
			const { provider } = createActualyzeProvider(options);
			const ctx = authContext({ ACTUALYZE_URL: otherServer, ACTUALYZE_API_KEY: "ambient-key" });
			const signal = new AbortController().signal;
			await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toBeUndefined();
			await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toBeUndefined();
		},
	);

	it.each(flags)("reports the provider unavailable for $flag when nothing else names a server", async ({ options }) => {
		const { provider } = createActualyzeProvider(options);
		const ctx = authContext({ ACTUALYZE_API_KEY: "ambient-key" });
		const signal = new AbortController().signal;
		await expect(provider.auth.apiKey?.resolve({ ctx, signal })).resolves.toBeUndefined();
		await expect(provider.auth.apiKey?.check?.({ ctx, signal })).resolves.toBeUndefined();
	});

	it.each(flags)("reports a saved key that names no endpoint unavailable for $flag", async ({ options }) => {
		const { provider } = createActualyzeProvider(options);
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({}),
				credential: { type: "api_key", key: "stored-key" },
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
	});

	it.each(flags)("still resolves a saved login's own endpoint for $flag", async ({ options }) => {
		const { provider } = createActualyzeProvider(options);
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext({ ACTUALYZE_API_KEY: "ambient-key" }),
				credential: serverCredential("stored-key"),
				signal: new AbortController().signal,
			}),
		).resolves.toMatchObject({ auth: { apiKey: "stored-key", baseUrl: otherBaseUrl }, source: "stored credential" });
	});

	it.each(flags)("refuses login for $flag before prompting", async ({ options }) => {
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		const network = vi.fn<typeof fetch>();
		const controller = createActualyzeProvider({ ...options, fetch: network });
		const interaction = keyInteraction("secret");
		await expect(controller.provider.auth.apiKey?.login?.(interaction)).rejects.toBeInstanceOf(
			ActualyzeConfigurationError,
		);
		expect(interaction.prompt).not.toHaveBeenCalled();
		expect(network).not.toHaveBeenCalled();
	});

	it.each(flags)("sends no refresh request for $flag with an ambient key", async ({ options }) => {
		vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ ...options, fetch: network });
		await controller.provider.refreshModels?.(
			refreshContext({
				credential: undefined,
				publish: async (publication) => {
					publication.update?.();
					return true;
				},
			}),
		);
		expect(network).not.toHaveBeenCalled();
		expect(controller.getModels()).toEqual([]);
	});

	it.each(flags)("sends nothing at load for $flag with ACTUALYZE_API_KEY and a named model", async ({ options }) => {
		vi.stubEnv("ACTUALYZE_API_KEY", "ambient-key");
		vi.stubEnv("ACTUALYZE_URL", otherServer);
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ ...options, fetch: network });
		await expect(controller.primeCatalog({ modelId: "model-a" })).resolves.toBe(false);
		await expect(
			controller.primeCatalog({ credential: { type: "api_key", key: "stored-key" }, modelId: "model-a" }),
		).resolves.toBe(false);
		expect(network).not.toHaveBeenCalled();
	});

	it.each(flags)("still fetches at load with a saved login's own key and endpoint for $flag", async ({ options }) => {
		const network = vi.fn<typeof fetch>(async () => jsonResponse(catalogPayload));
		const controller = createActualyzeProvider({ ...options, fetch: network });
		await expect(
			controller.primeCatalog({ credential: serverCredential("stored-key"), modelId: "model-a" }),
		).resolves.toBe(true);
		expect(sentRequests(network)).toEqual([`${otherBaseUrl}/models Bearer stored-key`]);
	});
});
