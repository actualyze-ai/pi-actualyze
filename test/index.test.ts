import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiKeyCredential, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCatalog } from "../src/catalog.js";
import { DEFAULT_REQUEST_BUDGET_MS, STARTUP_CATALOG_BUDGET_MS } from "../src/constants.js";
import actualyzeExtension, { ACTUALYZE_PROVIDER_ID } from "../src/index.js";
import { jsonResponse, modelEntry } from "./fixtures.js";

const loopback = "http://127.0.0.1:8080/openai/v1";
const otherLoopback = "http://127.0.0.1:9090/openai/v1";
const otherServer = "https://actualyze.example.com";
const namedModel = ["--provider", "actualyze", "--model", "model-a", "-p", "hi"];

/** `URL authorization` for every request the extension sent. */
function sent(network: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
	return network.mock.calls.map(
		([input, init]) =>
			`${input instanceof Request ? input.url : String(input)} ${new Headers(init?.headers).get("authorization") ?? ""}`,
	);
}

/** A fetch that never answers and fails only when its request is aborted. */
function unanswered(): ReturnType<typeof vi.fn<typeof fetch>> {
	return vi.fn<typeof fetch>(
		(_input, init) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
	);
}

/** A fetch that answers with the catalog after `delayMs`, unless its request is aborted first. */
function answeredAfter(delayMs: number): ReturnType<typeof vi.fn<typeof fetch>> {
	return vi.fn<typeof fetch>(
		(_input, init) =>
			new Promise<Response>((resolve, reject) => {
				const timer = setTimeout(() => resolve(jsonResponse({ data: [modelEntry("model-a")] })), delayMs);
				const signal = init?.signal;
				signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						reject(signal.reason);
					},
					{ once: true },
				);
			}),
	);
}

describe("pi-actualyze extension entry", () => {
	it("exports the stable provider id", () => {
		expect(ACTUALYZE_PROVIDER_ID).toBe("actualyze");
	});

	it("registers the native Actualyze provider", async () => {
		const registerProvider = vi.fn();
		await actualyzeExtension({
			registerProvider,
			registerFlag: vi.fn(),
			getFlag: vi.fn(),
		} as unknown as ExtensionAPI);
		expect(registerProvider).toHaveBeenCalledOnce();
		expect(registerProvider.mock.calls[0]?.[0]).toMatchObject({
			id: "actualyze",
			name: "Actualyze",
		});
	});

	describe("--actualyze-url and --actualyze-target flags", () => {
		const originalArgv = process.argv;
		const otherBaseUrl = `${otherServer}/openai/v1`;

		afterEach(() => {
			process.argv = originalArgv;
		});

		/** Loads the extension with `argv` as pi's command line; flags read nothing until set. */
		async function load(argv: string[] = []): Promise<{
			registerFlag: ReturnType<typeof vi.fn>;
			provider: Provider;
			setFlag: (name: string, value: boolean | string | undefined) => void;
		}> {
			process.argv = [originalArgv[0] ?? "node", "pi", ...argv];
			const flags = new Map<string, boolean | string | undefined>();
			const registerProvider = vi.fn();
			const registerFlag = vi.fn();
			await actualyzeExtension({
				registerProvider,
				registerFlag,
				getFlag: (name: string) => flags.get(name),
			} as unknown as ExtensionAPI);
			return {
				registerFlag,
				provider: registerProvider.mock.calls[0]?.[0] as Provider,
				setFlag: (name, value) => {
					flags.set(name, value);
				},
			};
		}

		async function resolvedEnv(
			provider: Provider,
			env: Record<string, string> = {},
		): Promise<Record<string, string> | undefined> {
			const values: Record<string, string> = { ACTUALYZE_API_KEY: "ambient-key", ...env };
			const result = await provider.auth.apiKey?.resolve({
				ctx: {
					env: async (name) => values[name],
					fileExists: async () => false,
				},
				signal: new AbortController().signal,
			});
			return result?.env;
		}

		it.each(["actualyze-url", "actualyze-target"])("registers a string-valued --%s flag", async (name) => {
			const { registerFlag } = await load();
			expect(registerFlag).toHaveBeenCalledWith(name, expect.objectContaining({ type: "string" }));
		});

		it("applies a --actualyze-url value that pi sets after the extension loads", async () => {
			const { provider, setFlag } = await load();
			setFlag("actualyze-url", otherServer);
			await expect(resolvedEnv(provider)).resolves.toEqual({ ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl });
		});

		it("applies a --actualyze-target value that pi sets after the extension loads", async () => {
			const { provider, setFlag } = await load();
			setFlag("actualyze-target", "App");
			// The flag replaces an ACTUALYZE_TARGET that alone would make the provider unavailable.
			await expect(resolvedEnv(provider, { ACTUALYZE_TARGET: "not a label" })).resolves.toEqual({
				ACTUALYZE_TARGET: "app",
			});
		});

		it.each<{ flag: string; argv: string[]; env: Record<string, string>; expected: Record<string, string> }>([
			{
				flag: "actualyze-url",
				argv: ["--actualyze-url", otherServer],
				env: {},
				expected: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl },
			},
			{
				flag: "actualyze-target",
				argv: ["--actualyze-target", "app"],
				env: { ACTUALYZE_TARGET: "not a label" },
				expected: { ACTUALYZE_TARGET: "app" },
			},
		])("reads --$flag from the command line before pi applies flag values", async ({ argv, env, expected }) => {
			const { provider } = await load(argv);
			await expect(resolvedEnv(provider, env)).resolves.toEqual(expected);
		});

		it("prefers the --actualyze-url value pi applied over the command line", async () => {
			const { provider, setFlag } = await load(["--actualyze-url", "http://127.0.0.1:8080"]);
			setFlag("actualyze-url", otherServer);
			await expect(resolvedEnv(provider)).resolves.toEqual({ ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl });
		});

		it("keeps check() from throwing when getFlag throws on a stale runtime", async () => {
			const registerProvider = vi.fn();
			await actualyzeExtension({
				registerProvider,
				registerFlag: vi.fn(),
				getFlag: () => {
					throw new Error("This extension ctx is stale");
				},
			} as unknown as ExtensionAPI);
			const provider = registerProvider.mock.calls[0]?.[0] as Provider;
			const values: Record<string, string> = { ACTUALYZE_TARGET: "app", ACTUALYZE_API_KEY: "ambient-key" };
			await expect(
				provider.auth.apiKey?.check?.({
					ctx: {
						env: async (name) => values[name],
						fileExists: async () => false,
					},
					signal: new AbortController().signal,
				}),
			).resolves.toEqual({ type: "api_key", source: "ACTUALYZE_API_KEY" });
		});

		describe("when a flag is given without a value", () => {
			// pi's parser and getFlag() hold `true` for such a flag. The
			// environment here names a usable server, so only the flag keeps the
			// provider from resolving it or production.
			const env = { ACTUALYZE_URL: otherServer };
			const cases = [
				{ source: "getFlag()", flag: "actualyze-url", argv: [] as string[], set: true },
				{ source: "getFlag()", flag: "actualyze-target", argv: [] as string[], set: true },
				{
					source: "the command line",
					flag: "actualyze-url",
					argv: ["--model", "actualyze/x", "--actualyze-url"],
					set: false,
				},
				{
					source: "the command line",
					flag: "actualyze-target",
					argv: ["--actualyze-target", "--no-session"],
					set: false,
				},
			];

			it.each(cases)("reports the provider unavailable for --$flag from $source", async ({ flag, argv, set }) => {
				const { provider, setFlag } = await load(argv);
				if (set) setFlag(flag, true);
				await expect(resolvedEnv(provider, env)).resolves.toBeUndefined();
				const values: Record<string, string> = { ACTUALYZE_API_KEY: "ambient-key", ...env };
				await expect(
					provider.auth.apiKey?.check?.({
						ctx: { env: async (name) => values[name], fileExists: async () => false },
						signal: new AbortController().signal,
					}),
				).resolves.toBeUndefined();
			});

			it.each(cases)(
				"still resolves a saved login's own endpoint for --$flag from $source",
				async ({ flag, argv, set }) => {
					const { provider, setFlag } = await load(argv);
					if (set) setFlag(flag, true);
					const result = await provider.auth.apiKey?.resolve({
						ctx: { env: async () => undefined, fileExists: async () => false },
						credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_OPENAI_BASE_URL: otherBaseUrl } },
						signal: new AbortController().signal,
					});
					expect(result).toMatchObject({ auth: { apiKey: "stored-key", baseUrl: otherBaseUrl } });
				},
			);
		});
	});

	describe("catalog fetch at load", () => {
		const originalArgv = process.argv;
		let agentDir = "";

		// The factory reads pi's auth.json and models store from the agent
		// dir; each test starts with an empty one of its own.
		beforeEach(() => {
			agentDir = mkdtempSync(join(tmpdir(), "pi-actualyze-index-"));
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		});

		afterEach(() => {
			process.argv = originalArgv;
			vi.unstubAllGlobals();
			rmSync(agentDir, { recursive: true, force: true });
		});

		async function loadWith(
			args: string[],
			network: typeof fetch,
		): Promise<{ registerProvider: ReturnType<typeof vi.fn>; models: () => readonly unknown[] }> {
			process.argv = [originalArgv[0] ?? "node", "pi", ...args];
			vi.stubGlobal("fetch", network);
			const registerProvider = vi.fn();
			await actualyzeExtension({
				registerProvider,
				registerFlag: vi.fn(),
				getFlag: vi.fn(),
			} as unknown as ExtensionAPI);
			const provider = registerProvider.mock.calls[0]?.[0] as Provider;
			return { registerProvider, models: () => provider.getModels() };
		}

		/** Writes pi's auth.json with `entry` as the stored Actualyze credential. */
		function storeCredential(entry: Record<string, unknown>): void {
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ actualyze: entry }));
		}

		/** A stored API key whose env names the loopback endpoint, or, with `null`, carries no env. */
		function storedKey(
			env: Record<string, string> | null = { ACTUALYZE_OPENAI_BASE_URL: loopback },
		): Record<string, unknown> {
			return { type: "api_key", key: "stored-key", ...(env ? { env } : {}) };
		}

		describe("when the command line names an Actualyze model", () => {
			it.each([
				{ args: ["--provider", "actualyze", "--model", "model-a", "-p", "hi"] },
				{ args: ["--model", "Actualyze/model-a", "-p", "hi"] },
			])("fetches the catalog before registering the provider for $args", async ({ args }) => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { registerProvider, models } = await loadWith(args, network);
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toMatchObject([{ id: "model-a", baseUrl: loopback }]);
				expect(String(network.mock.calls[0]?.[0])).toBe(`${loopback}/models`);
			});

			it("fetches from production with an ACTUALYZE_API_KEY when nothing names a server", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { models } = await loadWith(namedModel, network);
				expect(sent(network)).toEqual(["https://app.actualyze.ai/openai/v1/models Bearer run-key"]);
				expect(models()).toMatchObject([{ id: "model-a", baseUrl: "https://app.actualyze.ai/openai/v1" }]);
			});

			// pi has not applied flag values when the extension loads, so the
			// server comes from the command line.
			it("fetches from the server --actualyze-url names over ACTUALYZE_URL", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_URL", otherServer);
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { models } = await loadWith([...namedModel, "--actualyze-url", "http://127.0.0.1:9090"], network);
				expect(sent(network)).toEqual([`${otherLoopback}/models Bearer run-key`]);
				expect(models()).toMatchObject([{ id: "model-a", baseUrl: otherLoopback }]);
			});

			it.each([
				{ case: "ACTUALYZE_TARGET is -", env: { ACTUALYZE_TARGET: "-" }, args: [] },
				{ case: "--actualyze-url is invalid", env: {}, args: ["--actualyze-url", "http://actualyze.example.com"] },
				{ case: "--actualyze-url ends the command line without a value", env: {}, args: ["--actualyze-url"] },
				{
					case: "--actualyze-target is followed by another option",
					env: {},
					args: ["--actualyze-target", "--no-session"],
				},
			])("sends nothing at load when $case", async ({ env, args }) => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { registerProvider, models } = await loadWith([...namedModel, ...args], network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			describe("with pi's --api-key", () => {
				const production = "https://app.actualyze.ai/openai/v1";

				// pi's /reload, /new, /resume and /fork load the extension again in
				// the same process, with the same process.argv array.
				describe("on a later load with the same command line", () => {
					const args = [...namedModel, "--api-key", "cli-key"];

					async function reload(network: typeof fetch): Promise<Provider> {
						vi.stubGlobal("fetch", network);
						const registerProvider = vi.fn();
						await actualyzeExtension({
							registerProvider,
							registerFlag: vi.fn(),
							getFlag: vi.fn(),
						} as unknown as ExtensionAPI);
						return registerProvider.mock.calls[0]?.[0] as Provider;
					}

					function refresh(
						provider: Provider,
						credential: ApiKeyCredential | undefined,
						allowNetwork = true,
					): Promise<void> | undefined {
						return provider.refreshModels?.({
							credential,
							allowNetwork,
							signal: new AbortController().signal,
							publish: async (publication) => {
								publication.update?.();
								return true;
							},
						});
					}

					// pi's cache-only phase passes the credential pi holds; its network
					// phase passes the key with the endpoint env resolve() returned.
					const bareKey: ApiKeyCredential = { type: "api_key", key: "cli-key" };
					const resolvedKey: ApiKeyCredential = {
						type: "api_key",
						key: "cli-key",
						env: { ACTUALYZE_TARGET: "app" },
					};

					const catalogNetwork = () => vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));

					/** First load; pi applies the key (setRuntimeApiKey), then /logout drops it. */
					async function loggedOut(): Promise<Provider> {
						const { registerProvider } = await loadWith(args, catalogNetwork());
						const provider = registerProvider.mock.calls[0]?.[0] as Provider;
						await refresh(provider, bareKey, false);
						await refresh(provider, resolvedKey, true);
						await refresh(provider, undefined, false);
						return provider;
					}

					// pi's /new, /resume and /fork start a fresh runtime that applies
					// the key again once the model resolves.
					it("primes with the key on a cache miss when pi has not applied it yet", async () => {
						await loadWith(args, catalogNetwork());
						const network = catalogNetwork();
						await reload(network);
						expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
					});

					it("primes with the key on a cache miss while pi holds it, after both refresh phases, as on /new", async () => {
						const { registerProvider } = await loadWith(args, catalogNetwork());
						const provider = registerProvider.mock.calls[0]?.[0] as Provider;
						await refresh(provider, bareKey, false);
						// The network phase carries the resolved env, which is not a drop.
						await refresh(provider, resolvedKey, true);
						const network = catalogNetwork();
						await reload(network);
						expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
					});

					describe("after pi applied the key and /logout dropped it", () => {
						it("sends nothing with the old key on a cache miss or in refreshes", async () => {
							await loggedOut();
							const network = catalogNetwork();
							const provider = await reload(network);
							await refresh(provider, undefined, false);
							await refresh(provider, undefined, true);
							expect(network).not.toHaveBeenCalled();
							await refresh(provider, {
								type: "api_key",
								key: "stored-key",
								env: { ACTUALYZE_OPENAI_BASE_URL: loopback },
							});
							expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
						});

						it("fetches with the environment's key, not the old command-line key", async () => {
							await loggedOut();
							vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
							const network = catalogNetwork();
							await reload(network);
							expect(sent(network)).toEqual([`${production}/models Bearer env-key`]);
						});

						it("takes the key again once a still-registered provider receives the bare key in a cache-only refresh", async () => {
							const old = await loggedOut();
							await refresh(old, bareKey, false);
							const network = catalogNetwork();
							await reload(network);
							expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
						});

						it("keeps the key dropped when a still-registered provider receives it only in a network refresh", async () => {
							const old = await loggedOut();
							await refresh(old, resolvedKey, true);
							await refresh(old, bareKey, true);
							const network = catalogNetwork();
							await reload(network);
							expect(network).not.toHaveBeenCalled();
						});
					});

					it("takes the key again from a new process.argv array with the same contents", async () => {
						await loggedOut();
						const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
						await loadWith(args, network);
						expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
					});
				});

				it("fetches from production with the command-line key on a cold start with --provider actualyze", async () => {
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					const { models } = await loadWith(
						["--provider", "actualyze", "--model", "model-a", "--api-key", "cli-key"],
						network,
					);
					expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
					expect(models()).toMatchObject([{ id: "model-a", baseUrl: production }]);
				});

				// pi treats an empty or blank --model as no model, so the key is not this provider's.
				it.each(["", "  "])("takes no key and names no model for --model %j", async (model) => {
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					const { registerProvider } = await loadWith(
						["--provider", "actualyze", "--model", model, "--api-key", "cli-key"],
						network,
					);
					expect(network).not.toHaveBeenCalled();
					const provider = registerProvider.mock.calls[0]?.[0] as Provider;
					await provider.refreshModels?.({
						credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_OPENAI_BASE_URL: loopback } },
						allowNetwork: true,
						signal: new AbortController().signal,
						publish: async (publication) => {
							publication.update?.();
							return true;
						},
					});
					expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
				});

				it("keeps using the command-line key in refreshes after load", async () => {
					storeCredential(storedKey());
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					const { registerProvider } = await loadWith([...namedModel, "--api-key", "cli-key"], network);
					const provider = registerProvider.mock.calls[0]?.[0] as Provider;
					const refresh = () =>
						provider.refreshModels?.({
							credential: { type: "api_key", key: "stored-key", env: { ACTUALYZE_OPENAI_BASE_URL: loopback } },
							allowNetwork: true,
							signal: new AbortController().signal,
							publish: async (publication) => {
								publication.update?.();
								return true;
							},
						});
					// The first refresh publishes the catalog fetched at load; the
					// next one fetches again.
					await refresh();
					await refresh();
					expect(sent(network)).toEqual([`${production}/models Bearer cli-key`, `${production}/models Bearer cli-key`]);
				});

				it("stops using the command-line key after pi applies it and then logs out", async () => {
					storeCredential(storedKey());
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					const { registerProvider } = await loadWith([...namedModel, "--api-key", "cli-key"], network);
					const provider = registerProvider.mock.calls[0]?.[0] as Provider;
					const refresh = (credential: ApiKeyCredential | undefined, allowNetwork: boolean) =>
						provider.refreshModels?.({
							credential,
							allowNetwork,
							signal: new AbortController().signal,
							publish: async (publication) => {
								publication.update?.();
								return true;
							},
						});
					// Startup refresh with the stored login, then pi's runtime override
					// (cache-only with the bare key, network with the resolved env).
					await refresh({ type: "api_key", key: "stored-key", env: { ACTUALYZE_OPENAI_BASE_URL: loopback } }, false);
					await refresh({ type: "api_key", key: "cli-key" }, false);
					await refresh({ type: "api_key", key: "cli-key", env: { ACTUALYZE_TARGET: "app" } }, true);
					network.mockClear();
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					// /logout's cache-only refresh, then a network refresh.
					await refresh(undefined, false);
					await refresh(undefined, true);
					expect(sent(network)).toEqual([`${production}/models Bearer env-key`]);
				});

				// Another provider can list a model whose id starts with
				// `actualyze/`, so pi's --api-key is not this provider's here.
				describe("with --model actualyze/<id> and no --provider", () => {
					const args = ["--model", "actualyze/model-a", "--api-key", "cli-key"];

					it("sends nothing with neither a stored nor an environment key", async () => {
						const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
						const { registerProvider } = await loadWith(args, network);
						expect(network).not.toHaveBeenCalled();
						expect(registerProvider).toHaveBeenCalledOnce();
					});

					it("fetches with the environment's key", async () => {
						vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
						const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
						await loadWith(args, network);
						expect(sent(network)).toEqual([`${production}/models Bearer env-key`]);
					});

					it("fetches with the stored key from the stored endpoint", async () => {
						storeCredential(storedKey());
						const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
						await loadWith(args, network);
						expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
					});
				});

				it("sends the command-line key, not the stored or environment key, to the server the flags name", async () => {
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					storeCredential(storedKey());
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					await loadWith([...namedModel, "--api-key", "cli-key", "--actualyze-url", "http://127.0.0.1:9090"], network);
					expect(sent(network)).toEqual([`${otherLoopback}/models Bearer cli-key`]);
				});

				it("sends the command-line key to production even when the stored login names another server", async () => {
					storeCredential(storedKey());
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					await loadWith([...namedModel, "--api-key", "cli-key"], network);
					expect(sent(network)).toEqual([`${production}/models Bearer cli-key`]);
				});

				it("sends nothing with the command-line key when --actualyze-url has no value", async () => {
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					await loadWith([...namedModel, "--api-key", "cli-key", "--actualyze-url"], network);
					expect(network).not.toHaveBeenCalled();
				});

				it("skips the fetch when pi's models store lists the named model for production", async () => {
					const cached = parseCatalog({ data: [modelEntry("model-a")] }, production);
					writeFileSync(join(agentDir, "models-store.json"), JSON.stringify({ actualyze: { models: cached } }));
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					await loadWith([...namedModel, "--api-key", "cli-key"], network);
					expect(network).not.toHaveBeenCalled();
				});

				// pi gives the key to the provider of the model the command line
				// names, so without an Actualyze model only the stored key is sent.
				it.each([
					{ case: "names no model", args: ["--no-session", "-p", "hi", "--api-key", "cli-key"] },
					{
						case: "names another provider's model",
						args: ["--provider", "other", "--model", "x", "--api-key", "cli-key"],
					},
				])("sends the stored key, not the command-line key, when the command line $case", async ({ args }) => {
					storeCredential(storedKey());
					const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
					await loadWith(args, network);
					expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
				});
			});

			it.each([
				{ args: ["--model", "model-a"], offline: undefined },
				{ args: ["--provider", "other", "--model", "actualyze/model-a"], offline: undefined },
				{ args: ["--provider", "actualyze", "--model", "model-a"], offline: "1" },
			])("sends nothing at load for $args with PI_OFFLINE $offline", async ({ args, offline }) => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
				if (offline) vi.stubEnv("PI_OFFLINE", offline);
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { registerProvider, models } = await loadWith(args, network);
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
				expect(network).not.toHaveBeenCalled();
			});

			it("skips the fetch when pi's models store lists the named model for the endpoint", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
				const cached = parseCatalog({ data: [modelEntry("model-a")] }, loopback);
				writeFileSync(join(agentDir, "models-store.json"), JSON.stringify({ actualyze: { models: cached } }));
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { registerProvider } = await loadWith(["--provider", "actualyze", "--model", "model-a"], network);
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(network).not.toHaveBeenCalled();
			});

			it("fetches when pi's models store cannot be read", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
				writeFileSync(join(agentDir, "models-store.json"), "{");
				const network = vi.fn<typeof fetch>(async () => jsonResponse({ data: [modelEntry("model-a")] }));
				const { models } = await loadWith(["--provider", "actualyze", "--model", "model-a"], network);
				expect(network).toHaveBeenCalledOnce();
				expect(models()).toMatchObject([{ id: "model-a" }]);
			});

			it("still registers the provider when the fetch fails", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "run-key");
				vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", loopback);
				const network = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
				const { registerProvider, models } = await loadWith(["--provider", "actualyze", "--model", "model-a"], network);
				expect(network).toHaveBeenCalledOnce();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			// pi's request budget, not the shorter startup bound, applies when
			// the run names the model it must find.
			it(
				"waits past the startup bound for a named model's catalog",
				async () => {
					storeCredential(storedKey());
					const network = answeredAfter(STARTUP_CATALOG_BUDGET_MS + 1_000);
					const { models } = await loadWith(namedModel, network);
					expect(network).toHaveBeenCalledOnce();
					expect(models()).toMatchObject([{ id: "model-a", baseUrl: loopback }]);
				},
				DEFAULT_REQUEST_BUDGET_MS + 10_000,
			);
		});

		describe("when pi stores an Actualyze key", () => {
			const catalog = { data: [modelEntry("model-a")] };

			it("fetches the catalog once from the stored endpoint with the stored key when nothing is cached", async () => {
				storeCredential(storedKey());
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider, models } = await loadWith(["--no-session", "-p", "hi"], network);
				expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toMatchObject([{ id: "model-a", baseUrl: loopback }]);
			});

			it.each([
				{
					case: "the environment names another key and endpoint",
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key", ACTUALYZE_OPENAI_BASE_URL: otherLoopback },
				},
				{
					case: "the run names a model and the environment names another key and endpoint",
					args: namedModel,
					env: { ACTUALYZE_API_KEY: "env-key", ACTUALYZE_OPENAI_BASE_URL: otherLoopback },
				},
				{
					case: "--actualyze-url names another server",
					args: ["--actualyze-url", otherServer],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
				{
					case: "the environment names only another key",
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
				{
					case: "the run names a model and --actualyze-url has no value",
					args: [...namedModel, "--actualyze-url"],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
			])("sends only the stored key, to the stored endpoint, when $case", async ({ args, env }) => {
				for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
				storeCredential(storedKey());
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				await loadWith(args, network);
				expect(sent(network)).toEqual([`${loopback}/models Bearer stored-key`]);
			});

			// Each environment here also names a key, so it names a complete
			// configuration of its own.
			it.each([
				{
					case: "ACTUALYZE_TARGET names a target",
					stored: null,
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key", ACTUALYZE_TARGET: "app" },
				},
				{
					case: "nothing names a server, so production is the default",
					stored: null,
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
				{
					case: "ACTUALYZE_URL names a server",
					stored: { ACTUALYZE_TARGET: "-" },
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key", ACTUALYZE_URL: otherServer },
				},
				{
					case: "ACTUALYZE_OPENAI_BASE_URL names an endpoint",
					stored: { ACTUALYZE_TARGET: "-" },
					args: [],
					env: { ACTUALYZE_API_KEY: "env-key", ACTUALYZE_OPENAI_BASE_URL: otherLoopback },
				},
				{
					case: "--actualyze-target names a target",
					stored: null,
					args: ["--actualyze-target", "app"],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
				{
					case: "--actualyze-url names a server",
					stored: null,
					args: ["--actualyze-url", otherServer],
					env: { ACTUALYZE_API_KEY: "env-key" },
				},
			])(
				"sends nothing on a start that names no model when the stored entry names no endpoint and $case",
				async ({ stored, args, env }) => {
					for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
					storeCredential(storedKey(stored));
					const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
					const { registerProvider, models } = await loadWith(args, network);
					expect(network).not.toHaveBeenCalled();
					expect(registerProvider).toHaveBeenCalledOnce();
					expect(models()).toEqual([]);
				},
			);

			it.each<{ case: string; stored: Record<string, string> | null }>([
				{ case: "names no endpoint", stored: null },
				{ case: "names only the - target", stored: { ACTUALYZE_TARGET: "-" } },
				{ case: "names an invalid target", stored: { ACTUALYZE_TARGET: "not a label" } },
				{
					case: "names plain HTTP off loopback",
					stored: { ACTUALYZE_OPENAI_BASE_URL: "http://example.com/openai/v1" },
				},
			])(
				"fetches with the environment's own key and endpoint for a named model when the stored entry $case",
				async ({ stored }) => {
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", otherLoopback);
					storeCredential(storedKey(stored));
					const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
					const { models } = await loadWith(namedModel, network);
					expect(sent(network)).toEqual([`${otherLoopback}/models Bearer env-key`]);
					expect(sent(network).some((request) => request.includes("stored-key"))).toBe(false);
					expect(models()).toMatchObject([{ id: "model-a", baseUrl: otherLoopback }]);
				},
			);

			it("sends nothing for a named model when the stored entry names only the - target and the environment only a key", async () => {
				vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
				storeCredential(storedKey({ ACTUALYZE_TARGET: "-" }));
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider } = await loadWith(namedModel, network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
			});

			// The stored key is usable, so these show that it never fills in the
			// key an environment-named endpoint lacks.
			it.each([
				{
					case: "ACTUALYZE_OPENAI_BASE_URL names an endpoint but no key does",
					args: namedModel,
					env: { ACTUALYZE_OPENAI_BASE_URL: otherLoopback },
				},
				{
					case: "--actualyze-url names a server but no key does",
					args: [...namedModel, "--actualyze-url", otherServer],
					env: {},
				},
				{ case: "nothing names a key", args: namedModel, env: {} },
			])("sends nothing for a named model when the stored entry names no endpoint and $case", async ({ args, env }) => {
				for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
				storeCredential(storedKey(null));
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider, models } = await loadWith(args, network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			it("skips the fetch when pi's models store holds the stored endpoint's catalog", async () => {
				storeCredential(storedKey());
				const cached = parseCatalog(catalog, loopback);
				writeFileSync(join(agentDir, "models-store.json"), JSON.stringify({ actualyze: { models: cached } }));
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider } = await loadWith(["--no-session", "-p", "hi"], network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
			});

			// pi runs a key that starts with `!` as a shell command and expands
			// `$NAME` from the environment. Each key is one visible-ASCII token,
			// as a usable key would be, so only its form keeps it from being
			// sent; STORED_KEY is set so that pi could expand the references.
			const ignored = [
				{ case: "a key pi runs as a command", entry: storedKeyWith("!stored-key-helper") },
				{ case: "a key that is an environment reference", entry: storedKeyWith("$STORED_KEY") },
				{ case: "a key that embeds an environment reference", entry: storedKeyWith("stored-$STORED_KEY") },
				{
					case: "an API key entry without a key",
					entry: { type: "api_key", env: { ACTUALYZE_OPENAI_BASE_URL: loopback } },
				},
				{
					case: "an OAuth entry",
					entry: { type: "oauth", access: "access-token", refresh: "refresh-token", expires: Date.now() + 3_600_000 },
				},
			];

			function storedKeyWith(key: string): Record<string, unknown> {
				return { ...storedKey(), key };
			}

			it.each(ignored)("sends nothing on a start that names no model for $case", async ({ entry }) => {
				vi.stubEnv("STORED_KEY", "stored-key");
				storeCredential(entry);
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider, models } = await loadWith(["--no-session", "-p", "hi"], network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			it.each(ignored)(
				"fetches with the environment's key from the environment's endpoint for a named model and $case",
				async ({ entry }) => {
					vi.stubEnv("STORED_KEY", "stored-key");
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", otherLoopback);
					storeCredential(entry);
					const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
					const { models } = await loadWith(namedModel, network);
					expect(sent(network)).toEqual([`${otherLoopback}/models Bearer env-key`]);
					expect(models()).toMatchObject([{ id: "model-a", baseUrl: otherLoopback }]);
				},
			);

			// Server settings in the stored entry, readable or not, keep the
			// environment's key from production even when the entry's key cannot
			// be used here.
			describe("when the stored entry holds server settings", () => {
				const withServerSettings: Array<{ case: string; entry: Record<string, unknown> }> = [
					{
						case: "an environment-reference key and the - target",
						entry: { type: "api_key", key: "$STORED_KEY", env: { ACTUALYZE_TARGET: "-" } },
					},
					{
						case: "a command key and the - target",
						entry: { type: "api_key", key: "!stored-key-helper", env: { ACTUALYZE_TARGET: "-" } },
					},
					{
						case: "an environment-reference key and an invalid base URL",
						entry: {
							type: "api_key",
							key: "$STORED_KEY",
							env: { ACTUALYZE_OPENAI_BASE_URL: "http://example.com/openai/v1" },
						},
					},
					{
						case: "a command key and a valid server",
						entry: { type: "api_key", key: "!stored-key-helper", env: { ACTUALYZE_URL: "http://127.0.0.1:8080" } },
					},
					{
						case: "an API key entry without a key and a valid base URL",
						entry: { type: "api_key", env: { ACTUALYZE_OPENAI_BASE_URL: loopback } },
					},
					{
						case: "a usable key and contradictory settings",
						entry: {
							type: "api_key",
							key: "stored-key",
							env: { ACTUALYZE_TARGET: "app", ACTUALYZE_OPENAI_BASE_URL: loopback },
						},
					},
					{
						case: "a usable key and a non-string setting",
						entry: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: 5 } },
					},
					{
						case: "a usable key and an env that is a string",
						entry: { type: "api_key", key: "stored-key", env: "app" },
					},
					{
						case: "a usable key and an env that is an array",
						entry: { type: "api_key", key: "stored-key", env: ["ACTUALYZE_TARGET"] },
					},
				];

				it.each(withServerSettings)(
					"sends nothing for a named model with only ACTUALYZE_API_KEY and $case",
					async ({ entry }) => {
						vi.stubEnv("STORED_KEY", "stored-key");
						vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
						storeCredential(entry);
						const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
						const { registerProvider, models } = await loadWith(namedModel, network);
						expect(network).not.toHaveBeenCalled();
						expect(registerProvider).toHaveBeenCalledOnce();
						expect(models()).toEqual([]);
					},
				);

				it.each(withServerSettings)(
					"fetches with the environment's key from ACTUALYZE_URL for a named model and $case",
					async ({ entry }) => {
						vi.stubEnv("STORED_KEY", "stored-key");
						vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
						vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:9090");
						storeCredential(entry);
						const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
						await loadWith(namedModel, network);
						expect(sent(network)).toEqual([`${otherLoopback}/models Bearer env-key`]);
					},
				);
			});

			// Apart from the non-string value, each entry would send its stored key
			// or let the environment's key default to production.
			describe("when the stored env holds a value that is not a string", () => {
				const entries = [
					{
						case: "on a server setting",
						entry: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "app", ACTUALYZE_URL: 5 } },
					},
					{
						case: "on an unrelated name",
						entry: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "app", OTHER: 5 } },
					},
					{
						case: "that is null on an unrelated name",
						entry: { type: "api_key", key: "stored-key", env: { ACTUALYZE_TARGET: "app", OTHER: null } },
					},
					// Without a server setting, only the unreadable value keeps the
					// environment's key from production.
					{
						case: "on an unrelated name and nothing else",
						entry: { type: "api_key", key: "stored-key", env: { OTHER: 5 } },
					},
					{
						case: "on an unrelated name beside an environment-reference key",
						entry: { type: "api_key", key: "$STORED_KEY", env: { OTHER: 5 } },
					},
				];

				it.each(entries)("sends nothing on a plain start or for a named model $case", async ({ entry }) => {
					vi.stubEnv("STORED_KEY", "stored-key");
					storeCredential(entry);
					const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
					await loadWith(["--no-session", "-p", "hi"], network);
					await loadWith(namedModel, network);
					expect(network).not.toHaveBeenCalled();
				});

				it.each(entries)(
					"sends the environment's key for a named model to no default but to ACTUALYZE_URL $case",
					async ({ entry }) => {
						vi.stubEnv("STORED_KEY", "stored-key");
						vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
						storeCredential(entry);
						const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
						await loadWith(namedModel, network);
						expect(network).not.toHaveBeenCalled();
						vi.stubEnv("ACTUALYZE_URL", "http://127.0.0.1:9090");
						await loadWith(namedModel, network);
						expect(sent(network)).toEqual([`${otherLoopback}/models Bearer env-key`]);
					},
				);
			});

			it.each<{ case: string; entry: Record<string, unknown> }>([
				{ case: "an environment-reference key and no env", entry: { type: "api_key", key: "$STORED_KEY" } },
				{
					case: "a command key and only unrelated variables",
					entry: { type: "api_key", key: "!stored-key-helper", env: { OTHER_SETTING: "x" } },
				},
				{
					case: "an environment-reference key and empty server settings",
					entry: { type: "api_key", key: "$STORED_KEY", env: { ACTUALYZE_TARGET: "", ACTUALYZE_URL: "" } },
				},
				{
					case: "an OAuth entry",
					entry: { type: "oauth", access: "access-token", refresh: "refresh-token", expires: Date.now() + 3_600_000 },
				},
			])(
				"fetches with the environment's key from production for a named model when the stored entry has $case",
				async ({ entry }) => {
					vi.stubEnv("STORED_KEY", "stored-key");
					vi.stubEnv("ACTUALYZE_API_KEY", "env-key");
					storeCredential(entry);
					const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
					await loadWith(namedModel, network);
					expect(sent(network)).toEqual(["https://app.actualyze.ai/openai/v1/models Bearer env-key"]);
				},
			);

			it.each(["1", "0"])("sends nothing with PI_OFFLINE=%s", async (offline) => {
				vi.stubEnv("PI_OFFLINE", offline);
				storeCredential(storedKey());
				const network = vi.fn<typeof fetch>(async () => jsonResponse(catalog));
				const { registerProvider, models } = await loadWith(["--no-session", "-p", "hi"], network);
				expect(network).not.toHaveBeenCalled();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			it("still registers the provider with no models when the stored endpoint refuses the connection", async () => {
				storeCredential(storedKey());
				const network = vi.fn<typeof fetch>(async () => {
					throw new TypeError("fetch failed");
				});
				const { registerProvider, models } = await loadWith(["--no-session", "-p", "hi"], network);
				expect(network).toHaveBeenCalledOnce();
				expect(registerProvider).toHaveBeenCalledOnce();
				expect(models()).toEqual([]);
			});

			// Timers never fire early, so without the startup bound the load
			// would last at least the full request budget.
			it(
				"gives up on a stored endpoint that never answers well within the request budget",
				async () => {
					storeCredential(storedKey());
					const network = unanswered();
					const started = performance.now();
					const { registerProvider, models } = await loadWith(["--no-session", "-p", "hi"], network);
					const elapsed = performance.now() - started;
					expect(network).toHaveBeenCalledOnce();
					expect(registerProvider).toHaveBeenCalledOnce();
					expect(models()).toEqual([]);
					expect(elapsed).toBeLessThan(DEFAULT_REQUEST_BUDGET_MS - 1_000);
				},
				DEFAULT_REQUEST_BUDGET_MS + 10_000,
			);
		});
	});
});
