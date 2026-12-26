/**
 * Installs the packed tarball in clean copies of pi and fails unless pi loads
 * the extension and gets an answer through it.
 *
 * npm runs this as the `postpack` script, once `npm pack` has written the
 * tarball. A failure here makes `npm pack` fail, so the release workflow's
 * build job stops before it uploads the tarball and nothing is published.
 *
 * pi skips a package whose entry file is missing without printing an error, so
 * the absence of an error proves nothing. The checks look for output that only
 * the running extension can produce. Each copy of pi must also report a tarball
 * without its entry file as not loaded.
 *
 * The copies of pi and their home, config and cache folders live in a temporary
 * folder that is removed at the end. A local npm registry serves the tarball
 * and a mock Actualyze server answers the prompt, both on free loopback ports.
 * pi starts from an empty environment, so it never sees the caller's settings,
 * logins or keys.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const NPM_REGISTRY = "https://registry.npmjs.org/";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const MODEL = "load-test-model";
const KEY = "load-test-key";
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 2 * 60_000;
const LOAD_ERROR = /Failed to load extension|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/u;

interface Dependencies {
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

interface Manifest extends Dependencies {
	name: string;
	version: string;
	peerDependencies: Record<string, string>;
	pi: { extensions: string[] };
}

/** The part of npm's document about a package that the registry reads. */
interface PackageDocument {
	versions?: Record<string, Dependencies & { dist: { tarball: string } }>;
}

interface Candidate {
	manifest: Manifest;
	tarball: Buffer;
}

interface Outcome {
	/** The exit code, or null for a command that a timeout or another signal ended. */
	status: number | null;
	output: string;
}

interface Check {
	name: string;
	passed: boolean;
	/** Whether the command ended by itself, so that a failed check says something about the package. */
	finished: boolean;
	/** Output of the command the check read, shown when the check fails. */
	output: string;
}

interface Report {
	/** Whether pi installed the package at the expected version. */
	installed: Check;
	/** What only a loaded, working extension can make pi print. */
	loaded: Check[];
	/** Whether pi stayed free of load and import errors. */
	noErrors: Check;
}

function integrity(bytes: Buffer): string {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Process groups started here and still running. */
const running = new Set<number>();

/** Stops a process started here together with everything it started. */
function stop(group: number): void {
	try {
		process.kill(-group, "SIGKILL");
	} catch {
		// The group has already ended.
	}
}

/** Runs a command in a process group of its own, so a timeout can stop all of it. */
function run(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<Outcome> {
	return new Promise((done, fail) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		const { pid } = child;
		let output = `$ ${[command, ...args].join(" ")}\n`;
		const collect = (chunk: string): void => {
			output += chunk;
		};
		child.stdout.setEncoding("utf8").on("data", collect);
		child.stderr.setEncoding("utf8").on("data", collect);
		child.on("error", fail);
		if (pid === undefined) return;
		running.add(pid);
		const timer = setTimeout(() => {
			output += "\n[stopped: no result in time]\n";
			stop(pid);
		}, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
		child.on("close", (status) => {
			clearTimeout(timer);
			running.delete(pid);
			done({ status, output: `${output}[exit ${status}]\n` });
		});
	});
}

async function mustRun(...parameters: Parameters<typeof run>): Promise<Outcome> {
	const outcome = await run(...parameters);
	if (outcome.status !== 0) throw new Error(`a setup command failed\n${outcome.output}`);
	return outcome;
}

interface LocalServer {
	origin: string;
	close(): void;
}

/** Serves `handler` on a free loopback port. */
async function serve(handler: RequestListener): Promise<LocalServer> {
	const server = createServer(handler);
	await new Promise<void>((done, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", done);
	});
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

/**
 * An npm registry that offers `candidate` and the packages it depends on, which
 * it reads from npm. It answers only paths it knows from the candidate's
 * manifest and from npm's documents about those dependencies, so a request
 * can't choose what is fetched. Peer dependencies are left out, because pi
 * provides them and installs packages with `--legacy-peer-deps`.
 */
function registryHandler({ manifest, tarball }: Candidate): RequestListener {
	const tarballPath = `/${manifest.name}/-/${manifest.name}-${manifest.version}.tgz`;
	/** The npm address behind each path. */
	const addresses = new Map<string, string>();
	const offer = (dependent: Dependencies): void => {
		const all = { ...dependent.dependencies, ...dependent.optionalDependencies };
		for (const [key, range] of Object.entries(all)) {
			// For an alias such as `"key": "npm:name@^1"`, npm asks for `name`. It
			// asks for `@scope/name` as `/@scope%2fname`.
			const name = /^npm:(@?[^@]+)/u.exec(range)?.[1] ?? key;
			addresses.set(`/${name.replaceAll("/", "%2f")}`, `${NPM_REGISTRY}${name}`);
		}
	};
	offer(manifest);
	return async (request, response) => {
		const path = request.url ?? "/";
		if (path === `/${manifest.name}`) {
			const dist = { tarball: `http://${request.headers.host}${tarballPath}`, integrity: integrity(tarball) };
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					name: manifest.name,
					"dist-tags": { latest: manifest.version },
					versions: { [manifest.version]: { ...manifest, dist } },
				}),
			);
			return;
		}
		if (path === tarballPath) {
			response.end(tarball);
			return;
		}
		const address = addresses.get(path);
		if (address === undefined) {
			response.writeHead(404).end();
			return;
		}
		try {
			const upstream = await fetch(address);
			const body = Buffer.from(await upstream.arrayBuffer());
			const type = upstream.headers.get("content-type") ?? "";
			if (type.includes("json")) {
				const { versions = {} } = JSON.parse(body.toString("utf8")) as PackageDocument;
				for (const version of Object.values(versions)) {
					offer(version);
					addresses.set(new URL(version.dist.tarball).pathname, version.dist.tarball);
				}
			}
			response.writeHead(upstream.status, { "content-type": type });
			response.end(body);
		} catch {
			response.writeHead(502).end();
		}
	};
}

/** An Actualyze server with one model, which answers every prompt with `answer`. */
function actualyzeHandler(answer: string): RequestListener {
	const chunk = (choice: Record<string, unknown>): string =>
		`data: ${JSON.stringify({
			id: "completion-1",
			object: "chat.completion.chunk",
			created: 1,
			model: MODEL,
			choices: [{ index: 0, ...choice }],
		})}\n\n`;
	return (request, response) => {
		request.resume();
		request.on("end", () => {
			if (request.headers.authorization !== `Bearer ${KEY}`) {
				response.writeHead(401).end();
			} else if (request.method === "GET" && request.url === "/openai/v1/models") {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						data: [{ id: MODEL, object: "model", context_window: 128_000, max_output_tokens: 16_384 }],
					}),
				);
			} else if (request.method === "POST" && request.url === "/openai/v1/chat/completions") {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(chunk({ delta: { role: "assistant", content: answer }, finish_reason: null }));
				response.end(`${chunk({ delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`);
			} else {
				response.writeHead(404).end();
			}
		});
	};
}

/** The whole environment of a command. It inherits nothing and keeps all state under `home`. */
function isolatedEnvironment(home: string, bin: string): NodeJS.ProcessEnv {
	const folder = (path: string): string => {
		const absolute = join(home, path);
		mkdirSync(absolute, { recursive: true });
		return absolute;
	};
	return {
		HOME: folder("."),
		XDG_CONFIG_HOME: folder(".config"),
		XDG_DATA_HOME: folder(".local/share"),
		XDG_STATE_HOME: folder(".local/state"),
		XDG_CACHE_HOME: folder(".cache"),
		TMPDIR: folder("tmp"),
		PATH: `${bin}:/usr/bin:/bin`,
		LANG: "en_US.UTF-8",
		NO_COLOR: "1",
		PI_CODING_AGENT_DIR: folder(".pi/agent"),
		PI_SKIP_VERSION_CHECK: "1",
		PI_TELEMETRY: "0",
		npm_config_cache: folder(".npm"),
		npm_config_userconfig: join(home, "npmrc"),
		npm_config_globalconfig: join(home, "npmrc-global"),
		npm_config_prefix: folder("npm-global"),
		npm_config_audit: "false",
		npm_config_fund: "false",
		npm_config_update_notifier: "false",
	};
}

/** Installs `candidate` in a new home folder with `pi install` and collects what pi shows about it. */
async function inspect(candidate: Candidate, piCli: string, home: string, bin: string): Promise<Report> {
	const { name, version } = candidate.manifest;
	const source = `npm:${name}@${version}`;
	const answer = `answer-${randomUUID()}`;
	const servers: LocalServer[] = [];
	try {
		const registry = await serve(registryHandler(candidate));
		servers.push(registry);
		const actualyze = await serve(actualyzeHandler(answer));
		servers.push(actualyze);
		const env = {
			...isolatedEnvironment(home, bin),
			npm_config_registry: `${registry.origin}/`,
			ACTUALYZE_URL: actualyze.origin,
			ACTUALYZE_API_KEY: KEY,
		};
		const cwd = join(home, "project");
		mkdirSync(cwd);
		const pi = (...args: string[]): Promise<Outcome> => run(process.execPath, [piCli, ...args], { cwd, env });

		const install = await pi("install", source);
		const list = await pi("list");
		const path = list.output
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.endsWith(`/node_modules/${name}`));
		let installedVersion: string | undefined;
		if (path !== undefined) {
			installedVersion = (JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as Manifest).version;
		}

		const help = await pi("--help");
		const prompt = await pi("--no-session", "--provider", "actualyze", "--model", MODEL, "-p", "Answer the load test.");
		const models = await pi("--list-models", MODEL);
		const outcomes = [install, list, help, prompt, models];
		const all = outcomes.map((outcome) => outcome.output).join("\n");
		const shows = (name: string, outcome: Outcome, found: boolean): Check => ({
			name,
			passed: outcome.status === 0 && found,
			finished: outcome.status !== null,
			output: outcome.output,
		});
		return {
			installed: {
				name: `pi list shows ${source} and that version is installed`,
				passed:
					install.status === 0 && list.status === 0 && list.output.includes(source) && installedVersion === version,
				finished: install.status !== null && list.status !== null,
				output: install.output + list.output,
			},
			loaded: [
				shows(
					"pi --help lists the flags the extension registers",
					help,
					help.output.includes("--actualyze-url") && help.output.includes("--actualyze-target"),
				),
				shows("pi -p gets the mock server's answer from an Actualyze model", prompt, prompt.output.includes(answer)),
				shows(
					"pi --list-models lists that model under actualyze",
					models,
					new RegExp(`^actualyze\\s+${MODEL}\\s`, "mu").test(models.output),
				),
			],
			noErrors: {
				name: "pi prints no load or import error",
				passed: !LOAD_ERROR.test(all),
				finished: outcomes.every((outcome) => outcome.status !== null),
				output: all,
			},
		};
	} finally {
		for (const server of servers) server.close();
	}
}

/**
 * The lowest pi version the peer dependency range accepts. Any other form of
 * range needs a decision about what the oldest supported version is.
 */
function oldestSupported(manifest: Manifest): string {
	const range = manifest.peerDependencies[PI_PACKAGE] ?? "";
	const version = /^>=(\d+\.\d+\.\d+)$/u.exec(range)?.[1];
	if (version === undefined) throw new Error(`cannot read the oldest pi version from the peer range "${range}"`);
	return version;
}

async function newestPublished(): Promise<string> {
	const response = await fetch(`${NPM_REGISTRY}${PI_PACKAGE}/latest`);
	if (!response.ok) throw new Error(`npm answered ${response.status} for the latest ${PI_PACKAGE}`);
	return ((await response.json()) as Manifest).version;
}

function report(check: Check): boolean {
	console.log(`  ${check.passed ? "ok  " : "FAIL"}  ${check.name}`);
	if (!check.passed) console.log(check.output.replace(/^/gmu, "        | "));
	return check.passed;
}

async function loadTest(scratch: string, npmCli: string): Promise<boolean> {
	const packed = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")) as Manifest;
	const tarballPath = resolve(
		process.env.INIT_CWD ?? ".",
		process.env.npm_config_pack_destination ?? ".",
		`${packed.name}-${packed.version}.tgz`,
	);
	if (!existsSync(tarballPath)) {
		throw new Error(`npm left no tarball at ${tarballPath}. Only the release workflow publishes this package`);
	}
	const tarball = readFileSync(tarballPath);
	const digest = integrity(tarball);
	if (digest !== process.env.npm_package_integrity) {
		throw new Error(`${tarballPath} is not the tarball npm just packed`);
	}

	// pi runs `npm` from PATH to install packages, so PATH offers the Node.js
	// and npm that run this script and otherwise only system tools.
	const bin = join(scratch, "bin");
	mkdirSync(bin);
	symlinkSync(process.execPath, join(bin, "node"));
	writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${npmCli}" "$@"\n`, { mode: 0o755 });

	const setup = { cwd: scratch, env: isolatedEnvironment(join(scratch, "setup"), bin) };
	const good = join(scratch, "good");
	const broken = join(scratch, "broken");
	mkdirSync(good);
	await mustRun("tar", ["-xzf", tarballPath, "-C", good], setup);
	const manifest = JSON.parse(readFileSync(join(good, "package/package.json"), "utf8")) as Manifest;
	cpSync(good, broken, { recursive: true });
	for (const entry of manifest.pi.extensions) rmSync(join(broken, "package", entry), { force: true });
	await mustRun("tar", ["-czf", join(scratch, "broken.tgz"), "-C", broken, "package"], setup);

	console.log(`Load test of ${tarballPath}\n${digest}`);
	let passed = true;
	for (const version of new Set([oldestSupported(manifest), await newestPublished()])) {
		const folder = join(scratch, `pi-${version}`);
		mkdirSync(folder);
		writeFileSync(join(folder, "package.json"), '{ "private": true }\n');
		await mustRun(join(bin, "npm"), ["install", "--ignore-scripts", `${PI_PACKAGE}@${version}`], {
			...setup,
			cwd: folder,
			timeoutMs: INSTALL_TIMEOUT_MS,
		});
		const packageFolder = join(folder, "node_modules", PI_PACKAGE);
		const { bin: commands } = JSON.parse(readFileSync(join(packageFolder, "package.json"), "utf8")) as {
			bin: { pi: string };
		};
		const piCli = join(packageFolder, commands.pi);

		// The homes sit beside pi's folder. Inside it, Node.js would resolve a
		// dependency that the package fails to declare from pi's node_modules.
		console.log(`pi ${version} on Node.js ${process.versions.node}`);
		const working = await inspect({ manifest, tarball }, piCli, join(scratch, `home-${version}`), bin);
		for (const check of [working.installed, ...working.loaded, working.noErrors]) passed = report(check) && passed;

		// The broken package must install and every command must end by itself,
		// so that only the missing entry file can be why pi does not load it.
		const control = await inspect(
			{ manifest, tarball: readFileSync(join(scratch, "broken.tgz")) },
			piCli,
			join(scratch, `home-broken-${version}`),
			bin,
		);
		const finished = control.loaded.every((check) => check.finished);
		passed =
			report({
				name: `without ${manifest.pi.extensions.join(", ")} the package installs and is reported as not loaded`,
				passed: control.installed.passed && finished && control.loaded.every((check) => !check.passed),
				finished,
				output: [control.installed, ...control.loaded].map((check) => check.output).join("\n"),
			}) && passed;
	}

	if (integrity(readFileSync(tarballPath)) !== digest) throw new Error(`${tarballPath} changed during the test`);
	return passed;
}

async function main(): Promise<void> {
	// A dry run writes no tarball to install. The message proves that npm runs
	// this script, which test/package-integration.test.ts relies on.
	if (process.env.npm_config_dry_run === "true") {
		console.error("Load test skipped: a dry run writes no tarball.");
		return;
	}
	const npmCli = process.env.npm_execpath;
	if (process.env.npm_lifecycle_event !== "postpack" || npmCli === undefined) {
		throw new Error("run this test with `npm pack`");
	}
	if (process.platform === "win32") {
		throw new Error("this test needs macOS or Linux. `npm pack --ignore-scripts` packs without it");
	}

	const scratch = mkdtempSync(join(tmpdir(), "pi-actualyze-load-"));
	const cleanUp = (): void => {
		for (const group of running) stop(group);
		rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.once(signal, () => {
			cleanUp();
			process.exit(1);
		});
	}
	try {
		if (!(await loadTest(scratch, npmCli))) throw new Error("pi did not load the package as it should");
		console.log("Load test passed.");
	} finally {
		cleanUp();
	}
}

try {
	await main();
} catch (error) {
	console.error(`Load test failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}
