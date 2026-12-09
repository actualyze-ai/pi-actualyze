import { fc, it } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { ACTUALYZE_COMPAT, ActualyzeCatalogError, parseCatalog } from "../src/catalog.js";
import {
	ACTUALYZE_PROVIDER_ID,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	MAX_MODEL_ID_LENGTH,
} from "../src/constants.js";

const baseUrl = "https://app.actualyze.ai/openai/v1";

/**
 * Code points a model id may not contain: C0 controls, DEL and C1 controls,
 * the Arabic letter mark, the left-to-right and right-to-left marks, the line
 * and paragraph separators, and the bidi embedding, override and isolate
 * controls.
 */
const UNSAFE_ID_CODE_POINTS: readonly (readonly [number, number])[] = [
	[0x00, 0x1f],
	[0x7f, 0x9f],
	[0x061c, 0x061c],
	[0x200e, 0x200f],
	[0x2028, 0x2029],
	[0x202a, 0x202e],
	[0x2066, 0x2069],
];

function isUnsafeIdCodePoint(codePoint: number): boolean {
	return UNSAFE_ID_CODE_POINTS.some(([low, high]) => codePoint >= low && codePoint <= high);
}

function isSurrogate(codePoint: number): boolean {
	return codePoint >= 0xd800 && codePoint <= 0xdfff;
}

/** The rejection parseCatalog throws for a payload; any other outcome fails the test. */
function rejectionOf(payload: unknown): ActualyzeCatalogError {
	try {
		parseCatalog(payload, baseUrl);
	} catch (error) {
		if (error instanceof ActualyzeCatalogError) return error;
		throw error;
	}
	throw new Error("parseCatalog accepted a payload it should reject");
}

function insertInto<T>(items: readonly T[], item: T, position: number): T[] {
	const index = position % (items.length + 1);
	return [...items.slice(0, index), item, ...items.slice(index)];
}

/** Inserts at a code point boundary, so a surrogate pair is never split. */
function insertCharacter(text: string, character: string, position: number): string {
	return insertInto(Array.from(text), character, position).join("");
}

function idOf(entry: unknown): unknown {
	return typeof entry === "object" && entry !== null && "id" in entry ? entry.id : undefined;
}

/** A value written into an entry, absent when `written` is undefined, and what the parser should read from it. */
interface Field<T> {
	readonly written?: { readonly value: unknown };
	readonly accepted?: T;
}

function field<T>(accepted: fc.Arbitrary<T>, rejected: fc.Arbitrary<unknown>): fc.Arbitrary<Field<T>> {
	return fc.oneof(
		fc.constant<Field<T>>({}),
		accepted.map((value): Field<T> => ({ written: { value }, accepted: value })),
		rejected.map((value): Field<T> => ({ written: { value } })),
	);
}

function withFields(entry: Record<string, unknown>, fields: Readonly<Record<string, Field<unknown>>>) {
	const result = { ...entry };
	for (const [key, { written }] of Object.entries(fields)) {
		if (written) result[key] = written.value;
	}
	return result;
}

const safeIdCharacter = fc
	.oneof(
		{ weight: 6, arbitrary: fc.integer({ min: 0x20, max: 0x7e }) },
		{ weight: 3, arbitrary: fc.integer({ min: 0xa0, max: 0xffff }) },
		{ weight: 1, arbitrary: fc.integer({ min: 0x10000, max: 0x10ffff }) },
	)
	.filter((codePoint) => !isSurrogate(codePoint) && !isUnsafeIdCodePoint(codePoint))
	.map((codePoint) => String.fromCodePoint(codePoint));

/** Safe characters that are one UTF-16 code unit each, so a string's length counts them. */
const bmpSafeIdCharacter = fc
	.oneof(fc.integer({ min: 0x20, max: 0x7e }), fc.integer({ min: 0xa0, max: 0xffff }))
	.filter((codePoint) => !isSurrogate(codePoint) && !isUnsafeIdCodePoint(codePoint))
	.map((codePoint) => String.fromCharCode(codePoint));

const safeModelId = fc
	.string({ unit: safeIdCharacter, minLength: 1, maxLength: 40 })
	.filter((id) => id !== "." && id !== "..");

/** Strings of any code units, lone surrogates, controls and bidi characters included. */
const anyCodeUnitString = fc.string({
	unit: fc
		.oneof(
			fc.integer({ min: 0, max: 0x7f }),
			fc.integer({ min: 0x80, max: 0x9f }),
			fc.integer({ min: 0x2000, max: 0x206f }),
			fc.integer({ min: 0xd800, max: 0xdfff }),
			fc.integer({ min: 0, max: 0x10ffff }),
		)
		.map((codePoint) => String.fromCodePoint(codePoint)),
	minLength: 1,
	maxLength: 12,
});

const positiveSafeInteger = fc.oneof(
	fc.integer({ min: 1, max: 1_000_000 }),
	fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
);
const notPositiveSafeInteger = fc.oneof(
	fc.constantFrom(0, -0, Number.MAX_SAFE_INTEGER + 1, 2 ** 64, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
	fc.constant(Number.NaN),
	fc.integer({ min: -Number.MAX_SAFE_INTEGER, max: -1 }),
	fc.double({ noInteger: true }),
	fc.integer({ min: 1, max: 1_000_000 }).map(String),
	fc.constantFrom<unknown>(null, true, false, [], {}),
);
const limitField = field(positiveSafeInteger, notPositiveSafeInteger);

const rate = fc.oneof(fc.constant(0), fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }));
const notRate = fc.oneof(
	fc.double({ max: -Number.MIN_VALUE, noNaN: true }),
	fc.constantFrom(Number.POSITIVE_INFINITY, Number.NaN),
	rate.map(String),
	fc.constantFrom<unknown>(null, true, [], {}),
);
const rateField = field(rate, notRate);

/** Values that are not plain objects: what the parser must treat as an absent object. */
const nonObject = fc.oneof(
	fc.constantFrom<unknown>(null, true, false, 0, 3, "thinking", "image"),
	fc.array(fc.jsonValue({ maxDepth: 1 }), { maxLength: 3 }),
);

const costCase = fc.oneof(
	fc.record({ input: rateField, output: rateField, cacheRead: rateField, cacheWrite: rateField }).map((rates) => ({
		cost: withFields(
			{},
			{ input: rates.input, output: rates.output, cache_read: rates.cacheRead, cache_write: rates.cacheWrite },
		),
		rates,
	})),
	nonObject.map((cost) => ({ cost, rates: undefined })),
);

/** A thinking flag counts only when it is the boolean true. */
const flagField = field(
	fc.constant(true),
	fc.oneof(
		fc.constantFrom<unknown>(false, 1, "true", [true], { enabled: true }, null),
		fc.jsonValue({ maxDepth: 1 }).filter((value) => value !== true),
	),
);

const capabilitiesCase = fc.oneof(
	fc.record({ thinking: flagField, thinkingAdaptive: flagField, toolUse: fc.boolean() }).map((flags) => ({
		capabilities: withFields(
			{ tool_use: flags.toolUse },
			{ thinking: flags.thinking, thinking_adaptive: flags.thinkingAdaptive },
		),
		reasoning: flags.thinking.accepted === true || flags.thinkingAdaptive.accepted === true,
	})),
	fc.oneof(nonObject, fc.constant([{ thinking: true }])).map((capabilities) => ({ capabilities, reasoning: false })),
);

/** Input modalities that do not name image input, near misses included. */
const notImage = fc.oneof(
	fc.constantFrom<unknown>("text", "pdf", "audio", "Image", "IMAGE", " image", "image ", "images", "image/png"),
	fc.constant(["image"]),
	fc.jsonValue({ maxDepth: 1 }).filter((value) => value !== "image"),
);

const modalitiesCase = fc.oneof(
	fc
		.record({ others: fc.array(notImage, { maxLength: 5 }), image: fc.boolean(), position: fc.nat() })
		.map(({ others, image, position }) => ({
			modalities: { input: image ? insertInto(others, "image", position) : others, output: ["text"] },
			image,
		})),
	fc
		.oneof(nonObject, fc.constantFrom<unknown>({ input: "image" }, { input: { image: true } }, { input: null }))
		.map((modalities) => ({ modalities, image: false })),
);

/** Optional entry fields of any shape, none of which may cause a rejection. */
const entryMetadata = fc.record(
	{
		object: fc.constant("model"),
		owned_by: fc.jsonValue({ maxDepth: 1 }),
		context_window: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
		max_model_len: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
		max_output_tokens: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
		capabilities: capabilitiesCase.map(({ capabilities }) => capabilities),
		modalities: modalitiesCase.map(({ modalities }) => modalities),
		cost: costCase.map(({ cost }) => cost),
	},
	{ requiredKeys: [] },
);

const validEntry = fc.tuple(safeModelId, entryMetadata).map(([id, metadata]) => ({ ...metadata, id }));

/**
 * Prefix of the secret-shaped ids the bad entries carry. No error message may
 * contain it, which rules out repeating such an id or any part of it that
 * includes the prefix.
 */
const SECRET_PREFIX = "sk-";
const secretSuffix = fc.string({ unit: safeIdCharacter, minLength: 8, maxLength: 24 });
const unsafeIdCharacter = fc
	.oneof(...UNSAFE_ID_CODE_POINTS.map(([min, max]) => fc.integer({ min, max })))
	.map((codePoint) => String.fromCodePoint(codePoint));
const loneSurrogate = fc.integer({ min: 0xd800, max: 0xdfff }).map((codeUnit) => String.fromCharCode(codeUnit));

type BadEntry =
	| { readonly kind: "entry"; readonly entry: unknown; readonly secret: boolean }
	| { readonly kind: "duplicate"; readonly entry: Record<string, unknown>; readonly gap: number };

const badEntry: fc.Arbitrary<BadEntry> = fc.oneof(
	nonObject.map((entry) => ({ kind: "entry", entry, secret: false }) as const),
	fc
		.tuple(
			secretSuffix,
			entryMetadata,
			fc.oneof(
				fc.constantFrom<unknown>("Model", "MODEL", "models", " model", "model ", null),
				fc.jsonValue({ maxDepth: 1 }).filter((value) => value !== "model"),
			),
		)
		.map(
			([suffix, metadata, object]) =>
				({ kind: "entry", entry: { ...metadata, id: `${SECRET_PREFIX}${suffix}`, object }, secret: true }) as const,
		),
	entryMetadata.map((entry) => ({ kind: "entry", entry, secret: false }) as const),
	fc
		.tuple(
			entryMetadata,
			fc.oneof(
				fc.constantFrom<unknown>("", ".", ".."),
				fc.jsonValue().filter((id) => typeof id !== "string"),
			),
		)
		.map(([metadata, id]) => ({ kind: "entry", entry: { ...metadata, id }, secret: false }) as const),
	fc
		.tuple(
			fc.integer({ min: MAX_MODEL_ID_LENGTH + 1, max: MAX_MODEL_ID_LENGTH + 64 }),
			fc.array(bmpSafeIdCharacter, { minLength: 1, maxLength: 8 }),
		)
		.map(([length, pattern]) => {
			const id = `${SECRET_PREFIX}${pattern.join("").repeat(length)}`.slice(0, length);
			return { kind: "entry", entry: { id }, secret: true } as const;
		}),
	fc.tuple(secretSuffix, fc.oneof(unsafeIdCharacter, loneSurrogate), fc.nat()).map(([suffix, character, position]) => {
		const id = `${SECRET_PREFIX}${insertCharacter(suffix, character, position)}`;
		return { kind: "entry", entry: { id }, secret: true } as const;
	}),
	fc
		.tuple(secretSuffix, entryMetadata, fc.nat())
		.map(
			([suffix, metadata, gap]) =>
				({ kind: "duplicate", entry: { ...metadata, id: `${SECRET_PREFIX}${suffix}` }, gap }) as const,
		),
);

/** The entries with the bad one inserted, and the index of the first entry the parser must refuse. */
function withBadEntry(
	valid: readonly Record<string, unknown>[],
	position: number,
	bad: BadEntry,
): { data: unknown[]; refusedIndex: number } {
	const first = position % (valid.length + 1);
	const data: unknown[] = insertInto(valid, bad.entry, first);
	if (bad.kind === "entry") return { data, refusedIndex: first };
	// The duplicate goes anywhere after the first copy; the second copy is the refused one.
	const second = first + 1 + (bad.gap % (data.length - first));
	data.splice(second, 0, bad.entry);
	return { data, refusedIndex: second };
}

describe("Actualyze catalog parsing over generated payloads", () => {
	// Mostly valid entries, so that whole catalogs are accepted often enough to
	// check the models they produce.
	const looseEntry = fc.record(
		{
			id: fc.oneof(
				{ weight: 12, arbitrary: safeModelId },
				{ weight: 2, arbitrary: anyCodeUnitString },
				{ weight: 1, arbitrary: fc.constantFrom("", ".", "..") },
				{ weight: 1, arbitrary: fc.jsonValue({ maxDepth: 1 }) },
			),
			object: fc.oneof(
				{ weight: 12, arbitrary: fc.constant("model") },
				{ weight: 1, arbitrary: fc.jsonValue({ maxDepth: 1 }) },
			),
			context_window: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
			max_model_len: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
			max_output_tokens: fc.oneof(positiveSafeInteger, notPositiveSafeInteger),
			capabilities: capabilitiesCase.map(({ capabilities }) => capabilities),
			modalities: modalitiesCase.map(({ modalities }) => modalities),
			cost: costCase.map(({ cost }) => cost),
		},
		{ requiredKeys: ["id"] },
	);
	const anyPayload = fc.oneof(
		{ weight: 1, arbitrary: fc.jsonValue({ maxDepth: 3 }) },
		{
			weight: 4,
			arbitrary: fc.record({
				data: fc.array(
					fc.oneof({ weight: 12, arbitrary: looseEntry }, { weight: 1, arbitrary: fc.jsonValue({ maxDepth: 2 }) }),
					{ maxLength: 6 },
				),
			}),
		},
	);

	it.prop([anyPayload])("either returns one well-formed model per entry or throws ActualyzeCatalogError", (payload) => {
		let models: ReturnType<typeof parseCatalog>;
		try {
			models = parseCatalog(payload, baseUrl);
		} catch (error) {
			expect(error).toBeInstanceOf(ActualyzeCatalogError);
			return;
		}
		if (typeof payload !== "object" || payload === null || !("data" in payload) || !Array.isArray(payload.data)) {
			throw new Error("parseCatalog accepted a payload without a data array");
		}
		const entries: unknown[] = payload.data;
		expect(models).toHaveLength(entries.length);
		expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
		models.forEach((model, index) => {
			expect(model.id).toBe(idOf(entries[index]));
			expect(model).toMatchObject({
				name: model.id,
				api: "openai-completions",
				provider: ACTUALYZE_PROVIDER_ID,
				baseUrl,
				compat: ACTUALYZE_COMPAT,
			});
			expect(model.id.length).toBeLessThanOrEqual(MAX_MODEL_ID_LENGTH);
			expect(["", ".", ".."]).not.toContain(model.id);
			expect(Array.from(model.id).filter((character) => isUnsafeIdCodePoint(character.codePointAt(0) ?? 0))).toEqual(
				[],
			);
			expect(() => encodeURIComponent(model.id)).not.toThrow();
			expect(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0).toBe(true);
			expect(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0).toBe(true);
			expect([["text"], ["text", "image"]]).toContainEqual(model.input);
			expect(typeof model.reasoning).toBe("boolean");
			for (const value of Object.values(model.cost)) expect(value).toBeGreaterThanOrEqual(0);
		});
	});

	it.prop([
		fc.oneof(
			nonObject,
			fc.dictionary(
				fc.string().filter((key) => key !== "data"),
				fc.jsonValue({ maxDepth: 1 }),
			),
			fc.record({ data: fc.jsonValue({ maxDepth: 2 }).filter((data) => !Array.isArray(data)) }),
		),
	])("rejects any payload that is not an object with a data array", (payload) => {
		expect(rejectionOf(payload).message).toMatch(/must be an object with a data array/u);
	});

	it.prop([fc.uniqueArray(validEntry, { selector: (entry) => entry.id, maxLength: 20 }), fc.webUrl()])(
		"accepts any catalog of distinct safe ids, whatever its metadata, in order and on the given base URL",
		(entries, endpoint) => {
			const models = parseCatalog({ data: entries }, endpoint);
			expect(models.map((model) => model.id)).toEqual(entries.map((entry) => entry.id));
			expect(models.map((model) => model.name)).toEqual(entries.map((entry) => entry.id));
			expect(models.every((model) => model.baseUrl === endpoint)).toBe(true);
		},
	);

	it.prop([
		fc.oneof(
			fc.integer({ min: MAX_MODEL_ID_LENGTH - 2, max: MAX_MODEL_ID_LENGTH }),
			fc.integer({ min: 3, max: MAX_MODEL_ID_LENGTH }),
		),
		fc.array(bmpSafeIdCharacter, { minLength: 1, maxLength: 8 }),
	])(`accepts a safe id of up to ${MAX_MODEL_ID_LENGTH} characters`, (length, pattern) => {
		const id = pattern.join("").repeat(length).slice(0, length);
		expect(parseCatalog({ data: [{ id }] }, baseUrl).map((model) => model.id)).toEqual([id]);
	});

	it.prop([
		fc.oneof(
			fc.integer({ min: MAX_MODEL_ID_LENGTH + 1, max: MAX_MODEL_ID_LENGTH + 3 }),
			fc.integer({ min: MAX_MODEL_ID_LENGTH + 1, max: 4 * MAX_MODEL_ID_LENGTH }),
		),
		fc.array(bmpSafeIdCharacter, { minLength: 1, maxLength: 8 }),
	])(`rejects an id longer than ${MAX_MODEL_ID_LENGTH} characters`, (length, pattern) => {
		const id = pattern.join("").repeat(length).slice(0, length);
		expect(rejectionOf({ data: [{ id }] }).message).toMatch(`exceeds ${MAX_MODEL_ID_LENGTH} characters`);
	});

	it.prop([
		safeModelId,
		fc.oneof({ weight: 3, arbitrary: unsafeIdCharacter }, { weight: 1, arbitrary: loneSurrogate }),
		fc.nat(),
	])(
		"rejects an id with a control or bidi character or a lone surrogate anywhere in it",
		(safeId, character, position) => {
			const id = insertCharacter(safeId, character, position);
			expect(rejectionOf({ data: [{ id }] }).message).toMatch(/control characters|cannot be URL-encoded/u);
		},
	);

	it.prop([
		fc.uniqueArray(
			validEntry.filter((entry) => !entry.id.startsWith(SECRET_PREFIX)),
			{ selector: (entry) => entry.id, maxLength: 8 },
		),
		fc.nat(),
		badEntry,
	])(
		"refuses the whole catalog at the first bad entry, wherever it is, without repeating its id",
		(entries, position, bad) => {
			const { data, refusedIndex } = withBadEntry(entries, position, bad);
			const { message } = rejectionOf({ data });
			expect(message).toMatch(new RegExp(`entry ${refusedIndex}(?!\\d)`, "u"));
			if (bad.kind === "duplicate" || bad.secret) expect(message).not.toContain(SECRET_PREFIX);
		},
	);
});

describe("Actualyze catalog metadata over generated entries", () => {
	it.prop([limitField, limitField, limitField])(
		"keeps an advertised positive safe-integer limit exactly and falls back otherwise",
		(contextWindow, maxModelLen, maxOutputTokens) => {
			const entry = withFields(
				{ id: "model" },
				{ context_window: contextWindow, max_model_len: maxModelLen, max_output_tokens: maxOutputTokens },
			);
			const [model] = parseCatalog({ data: [entry] }, baseUrl);
			expect(model?.contextWindow).toBe(contextWindow.accepted ?? maxModelLen.accepted ?? DEFAULT_CONTEXT_WINDOW);
			expect(model?.maxTokens).toBe(maxOutputTokens.accepted ?? DEFAULT_MAX_TOKENS);
		},
	);

	it.prop([costCase])(
		"keeps each valid listed rate, falls back to 0 for input and output, and estimates cache rates from input",
		({ cost, rates }) => {
			const [model] = parseCatalog({ data: [{ id: "model", cost }] }, baseUrl);
			const input = rates?.input.accepted ?? 0;
			expect(model?.cost).toEqual({
				input,
				output: rates?.output.accepted ?? 0,
				cacheRead: rates?.cacheRead.accepted ?? input,
				cacheWrite: expect.any(Number),
			});
			const listedCacheWrite = rates?.cacheWrite.accepted;
			const estimatedCacheWrite = input * 1.25;
			// An input rate above Number.MAX_VALUE / 1.25 overflows the estimate,
			// a case the parser's contract leaves open, so only a finite estimate
			// is checked. A listed rate is checked over its whole range.
			if (listedCacheWrite !== undefined) expect(model?.cost.cacheWrite).toBe(listedCacheWrite);
			else if (Number.isFinite(estimatedCacheWrite)) expect(model?.cost.cacheWrite).toBe(estimatedCacheWrite);
		},
	);

	it.prop([capabilitiesCase, modalitiesCase])(
		"enables reasoning only for a true thinking flag and image input only for an advertised image modality",
		({ capabilities, reasoning }, { modalities, image }) => {
			const [model] = parseCatalog({ data: [{ id: "model", capabilities, modalities }] }, baseUrl);
			expect(model?.reasoning).toBe(reasoning);
			expect(model?.input).toEqual(image ? ["text", "image"] : ["text"]);
		},
	);
});
