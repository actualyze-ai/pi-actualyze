import { fc, it } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { ACTUALYZE_API_PATH } from "../src/constants.js";
import {
	ActualyzeConfigurationError,
	actualyzeBaseUrl,
	actualyzeHost,
	isLoopbackHostname,
	normalizeBaseUrl,
	normalizeTarget,
	serverBaseUrl,
} from "../src/endpoint.js";

/** The hostnames, as URL serializes them, that plain HTTP may reach. */
const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

function expectRejected(run: () => unknown, message?: RegExp): void {
	expect(run).toThrow(ActualyzeConfigurationError);
	if (message) expect(run).toThrow(message);
}

/** The result, or undefined when the call rejects with ActualyzeConfigurationError. */
function outcomeOf(run: () => string): string | undefined {
	try {
		return run();
	} catch (error) {
		expect(error).toBeInstanceOf(ActualyzeConfigurationError);
		return undefined;
	}
}

/** A base URL a key may go to: HTTPS, or plain HTTP to loopback, without credentials, query or fragment. */
function expectKeySafe(baseUrl: string): void {
	const url = new URL(baseUrl);
	if (url.protocol !== "https:") {
		expect(url.protocol).toBe("http:");
		expect(LOOPBACK_HOSTNAMES).toContain(url.hostname);
	}
	expect(url.username).toBe("");
	expect(url.password).toBe("");
	expect(baseUrl).not.toMatch(/[?#]/u);
}

function insertAt(text: string, insertion: string, position: number): string {
	const index = position % (text.length + 1);
	return `${text.slice(0, index)}${insertion}${text.slice(index)}`;
}

function withPort(host: string, port: number | undefined): string {
	return port === undefined ? host : `${host}:${port}`;
}

/** The port as URL serializes it in an origin, which omits the scheme's default port. */
function originPort(port: number | undefined, defaultPort: number): string {
	return port === undefined || port === defaultPort ? "" : `:${port}`;
}

/** Strings of any code units, lone surrogates and control characters included. */
const anyString = fc.string({
	unit: fc
		.oneof(
			fc.integer({ min: 0, max: 0x7f }),
			fc.integer({ min: 0x80, max: 0x10ffff }),
			fc.integer({ min: 0xd800, max: 0xdfff }),
		)
		.map((codePoint) => String.fromCodePoint(codePoint)),
	maxLength: 40,
});

/** Whitespace that String.prototype.trim removes. */
const padding = fc.string({
	unit: fc.constantFrom(
		" ",
		"\t",
		"\n",
		"\r",
		"\v",
		"\f",
		"\u00a0",
		"\u1680",
		"\u2000",
		"\u2028",
		"\u2029",
		"\u3000",
		"\ufeff",
	),
	maxLength: 3,
});

const port = fc.option(fc.integer({ min: 0, max: 65535 }), { nil: undefined });

const ALPHANUMERICS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];
const alphanumeric = fc.constantFrom(...ALPHANUMERICS);
const labelInterior = fc.constantFrom(...ALPHANUMERICS, "-");

/**
 * One DNS label: 1 to 63 ASCII letters, digits and internal hyphens, in mixed
 * case. ACE labels (xn--) are included, valid punycode or not, because the
 * target check accepts any such label.
 */
const targetLabel = fc.oneof(
	alphanumeric,
	fc
		.tuple(alphanumeric, fc.array(labelInterior, { maxLength: 61, size: "max" }), alphanumeric)
		.map(([first, middle, last]) => `${first}${middle.join("")}${last}`),
	fc
		.tuple(fc.mixedCase(fc.constant("xn--")), fc.array(labelInterior, { maxLength: 58, size: "max" }), alphanumeric)
		.map(([prefix, middle, last]) => `${prefix}${middle.join("")}${last}`),
);

/**
 * Labels without the ACE prefix, for hosts a URL parser must read the same
 * way on every supported Node.js. Parsers differ on ACE labels with invalid
 * punycode such as xn--a, which Node.js 22 rejects and Node.js 24 accepts.
 */
const urlTargetLabel = targetLabel.filter((label) => !label.toLowerCase().startsWith("xn--"));

/** Characters outside ASCII, including ones whose case mappings are ASCII letters (K, ſ, İ, ı, ﬀ). */
const nonAsciiCharacter = fc.oneof(
	fc.constantFrom("\u212a", "\u017f", "\u0130", "\u0131", "\ufb00"),
	fc.integer({ min: 0x80, max: 0x10ffff }).map((codePoint) => String.fromCodePoint(codePoint)),
);

const invalidTarget = fc.oneof(
	fc.constant(""),
	targetLabel.map((label) => `-${label}`),
	targetLabel.map((label) => `${label}-`),
	fc
		.tuple(alphanumeric, fc.array(labelInterior, { minLength: 62, maxLength: 100 }), alphanumeric)
		.map(([first, middle, last]) => `${first}${middle.join("")}${last}`),
	fc
		.tuple(
			targetLabel,
			fc
				.integer({ min: 0, max: 0x7f })
				.map((code) => String.fromCharCode(code))
				.filter((character) => !/[A-Za-z0-9-]/u.test(character)),
			fc.nat(),
		)
		.map(([label, character, position]) => insertAt(label, character, position)),
	fc
		.tuple(targetLabel, nonAsciiCharacter, fc.nat())
		.map(([label, character, position]) => insertAt(label, character, position)),
);

const domainHost = fc.mixedCase(fc.domain());

function formatIpv4Part(value: number, radix: 8 | 10 | 16, upper: boolean): string {
	if (radix === 16) return upper ? `0X${value.toString(16).toUpperCase()}` : `0x${value.toString(16)}`;
	if (radix === 8) return `0${value.toString(8)}`;
	return value.toString(10);
}

/**
 * An IPv4 address written in one of the forms the URL parser accepts: one to
 * four parts, each decimal, octal or hex, the last holding the remaining bytes.
 */
function ipv4Spelling(address: fc.Arbitrary<number>): fc.Arbitrary<string> {
	return fc
		.record({
			address,
			parts: fc.integer({ min: 1, max: 4 }),
			radixes: fc.array(fc.constantFrom<8 | 10 | 16>(8, 10, 16), { minLength: 4, maxLength: 4 }),
			upper: fc.boolean(),
		})
		.map(({ address, parts, radixes, upper }) => {
			const bytes = [address >>> 24, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff];
			const last = bytes.slice(parts - 1).reduce((value, byte) => value * 256 + byte, 0);
			return [...bytes.slice(0, parts - 1), last]
				.map((value, index) => formatIpv4Part(value, radixes[index] ?? 10, upper))
				.join(".");
		});
}

function longestZeroRun(groups: readonly number[]): { start: number; end: number } | undefined {
	let longest: { start: number; end: number } | undefined;
	let start = -1;
	for (let index = 0; index <= groups.length; index++) {
		if (index < groups.length && groups[index] === 0) {
			if (start < 0) start = index;
			continue;
		}
		if (start >= 0 && (!longest || index - start > longest.end - longest.start)) longest = { start, end: index };
		start = -1;
	}
	return longest;
}

/** An IPv6 address in brackets, with optional leading zeros, upper case and `::` compression. */
function ipv6Spelling(groups: fc.Arbitrary<readonly number[]>): fc.Arbitrary<string> {
	return fc
		.record({
			groups,
			padding: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 8, maxLength: 8 }),
			upper: fc.boolean(),
			compress: fc.boolean(),
		})
		.map(({ groups, padding, upper, compress }) => {
			const written = groups.map((group, index) => {
				const digits = group.toString(16);
				const padded = digits.padStart(Math.min(4, digits.length + (padding[index] ?? 0)), "0");
				return upper ? padded.toUpperCase() : padded;
			});
			const run = compress ? longestZeroRun(groups) : undefined;
			if (!run) return `[${written.join(":")}]`;
			return `[${written.slice(0, run.start).join(":")}::${written.slice(run.end).join(":")}]`;
		});
}

const LOOPBACK_IPV4 = 0x7f000001;
const LOOPBACK_IPV6 = [0, 0, 0, 0, 0, 0, 0, 1];

/** Ways to write localhost, 127.0.0.1 and [::1], each with the hostname URL serializes it as. */
const loopbackHost = fc.oneof(
	fc.mixedCase(fc.constant("localhost")).map((host) => ({ host, canonical: "localhost" })),
	ipv4Spelling(fc.constant(LOOPBACK_IPV4)).map((host) => ({ host, canonical: "127.0.0.1" })),
	ipv6Spelling(fc.constant(LOOPBACK_IPV6)).map((host) => ({ host, canonical: "[::1]" })),
);

const nonLoopbackHost = fc.oneof(
	domainHost,
	ipv4Spelling(
		fc
			.oneof(fc.integer({ min: 0, max: 0xffffffff }), fc.integer({ min: 0x7f000000, max: 0x7fffffff }))
			.filter((address) => address !== LOOPBACK_IPV4),
	),
	ipv6Spelling(
		fc
			.oneof(
				// ::ffff:127.0.0.1 maps the IPv4 loopback address but is not [::1].
				fc.constant([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]),
				fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff })), { minLength: 8, maxLength: 8 }),
			)
			.filter((groups) => groups.some((group, index) => group !== LOOPBACK_IPV6[index])),
	),
	// Names that start or end like a loopback name without being one.
	fc.mixedCase(fc.constant("localhost.")),
	fc.domain().map((domain) => `localhost.${domain}`),
	fc.domain().map((domain) => `127.0.0.1.${domain}`),
	urlTargetLabel.map((label) => `${label}.localhost`),
);

/** Schemes other than http and https, in mixed case. */
const otherScheme = fc.mixedCase(
	fc.oneof(
		fc.constantFrom("ftp", "ws", "wss", "file", "httpss", "shttp", "http+unix", "javascript", "data"),
		fc.stringMatching(/^[a-z][a-z0-9+.-]{0,8}$/u).filter((scheme) => scheme !== "http" && scheme !== "https"),
	),
);

/**
 * Inputs shaped like server addresses and base URLs, valid or not, weighted so
 * that both functions accept a fair share and their results get checked.
 */
const urlLikeInput = fc.oneof(
	{ weight: 1, arbitrary: anyString },
	{
		weight: 4,
		arbitrary: fc
			.tuple(
				fc.oneof({ weight: 3, arbitrary: fc.constant("") }, { weight: 1, arbitrary: padding }),
				fc.oneof(
					{ weight: 3, arbitrary: fc.constantFrom("", "https://", "HTTPS://", "http://", "Http://") },
					{ weight: 1, arbitrary: fc.constantFrom("ftp://", "file://", "https:", "https:/", "//") },
				),
				fc.oneof(
					{ weight: 3, arbitrary: domainHost },
					{ weight: 3, arbitrary: loopbackHost.map(({ host }) => host) },
					{ weight: 2, arbitrary: nonLoopbackHost },
					{ weight: 1, arbitrary: fc.constantFrom("", "user@example.com", "user:pass@localhost", "[::1") },
				),
				port,
				fc.oneof(
					{ weight: 3, arbitrary: fc.constantFrom("", "/", `${ACTUALYZE_API_PATH}/`) },
					{ weight: 2, arbitrary: fc.webPath() },
					{ weight: 1, arbitrary: fc.constantFrom("?", "#", "/?", "/#", "//", "/.") },
					{ weight: 1, arbitrary: fc.webQueryParameters().map((query) => `?${query}`) },
					{ weight: 1, arbitrary: fc.webFragments().map((fragment) => `#${fragment}`) },
				),
				fc.oneof({ weight: 3, arbitrary: fc.constant("") }, { weight: 1, arbitrary: padding }),
			)
			.map(
				([leading, scheme, host, port, tail, trailing]) =>
					`${leading}${scheme}${withPort(host, port)}${tail}${trailing}`,
			),
	},
	{
		weight: 1,
		arbitrary: fc.webUrl({
			validSchemes: ["http", "https", "ftp"],
			withQueryParameters: true,
			withFragments: true,
			authoritySettings: { withIPv4: true, withIPv4Extended: true, withIPv6: true, withPort: true, withUserInfo: true },
		}),
	},
);

const trailingSlashes = fc.string({ unit: fc.constant("/"), maxLength: 3 });

/** Base URLs normalizeBaseUrl accepts: HTTPS to any host, or plain HTTP to loopback, with any path. */
const acceptedBaseUrl = fc.oneof(
	fc
		.tuple(
			fc.mixedCase(fc.constant("https")),
			fc.webAuthority({ withIPv4: true, withIPv6: true, withPort: true }),
			fc.webPath(),
			trailingSlashes,
		)
		.map(([scheme, authority, path, slashes]) => `${scheme}://${authority}${path}${slashes}`),
	fc
		.tuple(loopbackHost, port, fc.webPath(), trailingSlashes)
		.map(([{ host }, port, path, slashes]) => `http://${withPort(host, port)}${path}${slashes}`),
);

describe("Actualyze target labels over generated input", () => {
	it.prop([targetLabel])(
		"accepts every DNS label in any case and names https://<label>.actualyze.ai/openai/v1",
		(value) => {
			const label = value.toLowerCase();
			expect(normalizeTarget(value)).toBe(label);
			expect(normalizeTarget(label)).toBe(label);
			expect(actualyzeHost(value)).toBe(`${label}.actualyze.ai`);
			expect(actualyzeBaseUrl(value)).toBe(`https://${label}.actualyze.ai${ACTUALYZE_API_PATH}`);
		},
	);

	it.prop([invalidTarget])(
		"rejects every value that is not one ASCII DNS label, wherever a target is read",
		(value) => {
			expectRejected(() => normalizeTarget(value), /one ASCII DNS label/u);
			expectRejected(() => actualyzeHost(value), /one ASCII DNS label/u);
			expectRejected(() => actualyzeBaseUrl(value), /one ASCII DNS label/u);
		},
	);

	// Checked on the string, so ACE labels count too: a URL with nothing but
	// lowercase letters, digits and hyphens before .actualyze.ai cannot name
	// another host, whether or not the runtime's parser accepts the label.
	it.prop([fc.oneof(targetLabel, invalidTarget, anyString)])(
		"never names a host other than one label under actualyze.ai, whatever the input",
		(value) => {
			const baseUrl = outcomeOf(() => actualyzeBaseUrl(value));
			if (baseUrl === undefined) return;
			const suffix = `.actualyze.ai${ACTUALYZE_API_PATH}`;
			expect(baseUrl.endsWith(suffix)).toBe(true);
			expect(baseUrl.slice(0, -suffix.length)).toMatch(/^https:\/\/[a-z0-9-]+$/u);
		},
	);

	// Endpoint selection compares base URLs as strings, so every way of naming
	// the same server must produce the same one.
	it.prop([urlTargetLabel, fc.constantFrom("", "https://", "HTTPS://"), fc.constantFrom("", ":443"), fc.boolean()])(
		"names the same base URL as the matching server address and full base URL",
		(label, scheme, defaultPort, trailingSlash) => {
			const host = `${label}.ACTUALYZE.ai${defaultPort}`;
			const slash = trailingSlash ? "/" : "";
			const expected = actualyzeBaseUrl(label);
			expect(serverBaseUrl(`${scheme}${host}${slash}`)).toBe(expected);
			expect(normalizeBaseUrl(`https://${host}${ACTUALYZE_API_PATH}${slash}`)).toBe(expected);
		},
	);
});

describe("Actualyze server addresses and base URLs over generated input", () => {
	it.prop([urlLikeInput])(
		"either rejects with ActualyzeConfigurationError or returns a base URL a key may go to",
		(value) => {
			const server = outcomeOf(() => serverBaseUrl(value));
			if (server !== undefined) {
				expectKeySafe(server);
				expect(server).toBe(`${new URL(server).origin}${ACTUALYZE_API_PATH}`);
				expect(normalizeBaseUrl(server)).toBe(server);
			}
			const base = outcomeOf(() => normalizeBaseUrl(value));
			if (base !== undefined) {
				expectKeySafe(base);
				expect(base.endsWith("/")).toBe(false);
				expect(normalizeBaseUrl(base)).toBe(base);
			}
		},
	);

	it.prop([domainHost, port, fc.mixedCase(fc.constant("https://")), padding, padding, fc.boolean()])(
		"reads a bare host as https and agrees with the full URL forms",
		(host, port, scheme, leading, trailing, trailingSlash) => {
			const authority = withPort(host, port);
			const slash = trailingSlash ? "/" : "";
			const expected = `https://${host.toLowerCase()}${originPort(port, 443)}${ACTUALYZE_API_PATH}`;
			expect(serverBaseUrl(`${leading}${authority}${slash}${trailing}`)).toBe(expected);
			expect(serverBaseUrl(`${leading}${scheme}${authority}${slash}${trailing}`)).toBe(expected);
			expect(normalizeBaseUrl(`${scheme}${authority}${ACTUALYZE_API_PATH}${slash}`)).toBe(expected);
		},
	);

	it.prop([loopbackHost, port])(
		"accepts plain HTTP to any spelling of localhost, 127.0.0.1 or [::1] and returns its canonical form",
		({ host, canonical }, port) => {
			const expected = `http://${canonical}${originPort(port, 80)}${ACTUALYZE_API_PATH}`;
			expect(serverBaseUrl(`http://${withPort(host, port)}`)).toBe(expected);
			expect(normalizeBaseUrl(`http://${withPort(host, port)}${ACTUALYZE_API_PATH}`)).toBe(expected);
		},
	);

	it.prop([nonLoopbackHost, port])("rejects plain HTTP to every other host, which HTTPS reaches", (host, port) => {
		const authority = withPort(host, port);
		expectRejected(() => serverBaseUrl(`http://${authority}`), /must use https/u);
		expectRejected(() => normalizeBaseUrl(`http://${authority}${ACTUALYZE_API_PATH}`), /must use https/u);
		expect(serverBaseUrl(`https://${authority}`)).toMatch(/^https:\/\//u);
	});

	it.prop([
		otherScheme,
		fc.oneof(
			loopbackHost.map(({ host }) => host),
			nonLoopbackHost,
		),
		port,
	])("rejects every scheme other than http and https, even to loopback", (scheme, host, port) => {
		const authority = withPort(host, port);
		expectRejected(() => serverBaseUrl(`${scheme}://${authority}`));
		expectRejected(() => normalizeBaseUrl(`${scheme}://${authority}${ACTUALYZE_API_PATH}`));
	});

	const credential = fc.stringMatching(/^[A-Za-z0-9._~!$&'()*+,;=-]+$/u);

	it.prop([
		fc.oneof(
			credential,
			credential.map((password) => `:${password}`),
			fc.tuple(credential, credential).map(([user, password]) => `${user}:${password}`),
		),
		fc.oneof(
			fc.tuple(fc.constant("https"), domainHost),
			loopbackHost.map(({ host }) => ["http", host] as const),
		),
		port,
	])("rejects a user name or password in a server address or base URL", (userInfo, [scheme, host], port) => {
		const address = `${scheme}://${userInfo}@${withPort(host, port)}`;
		expectRejected(() => serverBaseUrl(address), /must not contain credentials/u);
		expectRejected(() => normalizeBaseUrl(`${address}${ACTUALYZE_API_PATH}`), /must not contain credentials/u);
	});

	const serverAddress = fc.oneof(
		fc
			.tuple(fc.constantFrom("", "https://"), domainHost, port)
			.map(([scheme, host, port]) => `${scheme}${withPort(host, port)}`),
		fc.tuple(loopbackHost, port).map(([{ host }, port]) => `http://${withPort(host, port)}`),
	);
	const pathSegments = fc.array(fc.stringMatching(/^[A-Za-z0-9_~-]+$/u), { minLength: 1, maxLength: 4 });

	it.prop([
		serverAddress,
		fc.oneof(
			fc
				.tuple(pathSegments, fc.boolean())
				.map(([segments, trailingSlash]) => `/${segments.join("/")}${trailingSlash ? "/" : ""}`),
			fc.string().map((query) => `?${query}`),
			fc.string().map((query) => `/?${query}`),
			fc.string().map((fragment) => `#${fragment}`),
			fc.string().map((fragment) => `/#${fragment}`),
		),
	])("rejects a server address with a path, query or fragment after the host", (address, suffix) => {
		// A bare host followed by text containing :// is read as a whole URL,
		// which then fails the parse or the scheme check instead.
		expectRejected(() => serverBaseUrl(`${address}${suffix}`));
	});

	const visibleText = fc
		.string({ minLength: 1 })
		.map((text) => text.trim())
		.filter((text) => text.length > 0);

	it.prop([
		acceptedBaseUrl,
		fc.oneof(
			// The query "#" would leave both the query and the fragment empty.
			visibleText
				.filter((query) => query !== "#")
				.map((query) => ({ before: "", after: `?${query}`, message: /query or fragment/u })),
			visibleText.map((fragment) => ({ before: "", after: `#${fragment}`, message: /query or fragment/u })),
			fc
				.tuple(padding, padding)
				.filter(([leading, trailing]) => `${leading}${trailing}`.length > 0)
				.map(([before, after]) => ({ before, after, message: /absolute https URL/u })),
		),
	])("rejects a base URL with a query, a fragment or surrounding whitespace", (baseUrl, { before, after, message }) => {
		expectRejected(() => normalizeBaseUrl(`${before}${baseUrl}${after}`), message);
	});

	it.prop([acceptedBaseUrl])("normalizes every accepted base URL to a fixed point", (value) => {
		const normalized = normalizeBaseUrl(value);
		expectKeySafe(normalized);
		expect(normalized.endsWith("/")).toBe(false);
		expect(normalizeBaseUrl(normalized)).toBe(normalized);
	});

	it.prop([
		fc.oneof(
			loopbackHost.map(({ host }) => ({ host, loopback: true })),
			nonLoopbackHost.map((host) => ({ host, loopback: false })),
		),
	])("treats a URL hostname as loopback exactly when it names this machine", ({ host, loopback }) => {
		expect(isLoopbackHostname(new URL(`http://${host}`).hostname)).toBe(loopback);
	});
});
