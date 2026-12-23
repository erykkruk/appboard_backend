import { getCapabilities } from "@/config/capabilities";
import type { StorePlatform } from "@/modules/ai/ai.prompts";

/**
 * Answers are read by a model that pays for every character. The helpers here
 * cut a REST answer down to what the next step needs; a tool that cuts says how
 * to get the rest.
 */

/**
 * Characters a person does not see and a model does: control characters, line
 * breaks JSON leaves alone, text direction marks, characters without a width,
 * invisible tags and variants. Joiners stay, emoji and some languages need them.
 */
const HIDDEN =
	/[\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff]|[\ufe00-\ufe0e]|\udb40[\udc00-\uddef]/g;

/** JSON in which every character of a stranger's text can be seen. */
export function toJson(value: unknown): string {
	return JSON.stringify(value ?? null).replace(HIDDEN, (hidden) =>
		Array.from(
			{ length: hidden.length },
			(_, i) => `\\u${hidden.charCodeAt(i).toString(16).padStart(4, "0")}`,
		).join(""),
	);
}

/** A long text shortened to `max`, with its full length so nothing looks lost. */
export function cut(text: string, max: number): string;
export function cut(
	text: string | null | undefined,
	max: number,
): string | null;
export function cut(
	text: string | null | undefined,
	max: number,
): string | null {
	if (text === null || text === undefined) return null;
	if (text.length <= max) return text;
	return `${text.slice(0, max).trimEnd()}... [${text.length} characters]`;
}

type Empty = null | undefined | "" | readonly never[];

/** The row without its empty fields. A missing field means "nothing there". */
export function compact<T extends object>(
	row: T,
): { [K in keyof T]?: Exclude<T[K], Empty> } {
	return Object.fromEntries(
		Object.entries(row).filter(
			([, value]) =>
				value !== null &&
				value !== undefined &&
				value !== "" &&
				!(Array.isArray(value) && value.length === 0),
		),
	) as { [K in keyof T]?: Exclude<T[K], Empty> };
}

/** At most `max` points of a series: the first, the last and evenly between. */
export function thin<T>(points: T[], max: number): T[] {
	if (points.length <= max) return points;
	return Array.from(
		{ length: max },
		(_, i) => points[Math.round((i * (points.length - 1)) / (max - 1))],
	);
}

/** Characters of unchanged text kept around a change, to recognise the place. */
const CHANGE_CONTEXT = 60;

/**
 * The part of a long text that differs between its old and its new version. A
 * description is up to 4,000 characters and usually one paragraph changes.
 */
export function changedPart(
	oldText: string | null,
	newText: string | null,
	max: number,
): { new: string | null; old: string | null; shortened: boolean } {
	const before = oldText ?? "";
	const after = newText ?? "";
	if (before.length <= max && after.length <= max) {
		return { new: newText, old: oldText, shortened: false };
	}
	let start = 0;
	while (
		start < before.length &&
		start < after.length &&
		before[start] === after[start]
	) {
		start++;
	}
	let end = 0;
	while (
		end < before.length - start &&
		end < after.length - start &&
		before[before.length - 1 - end] === after[after.length - 1 - end]
	) {
		end++;
	}
	const from = Math.max(0, start - CHANGE_CONTEXT);
	const part = (text: string) => {
		const to = Math.min(text.length, text.length - end + CHANGE_CONTEXT);
		const stop = Math.min(to, from + max);
		return `${from > 0 ? "..." : ""}${text.slice(from, stop)}${stop < text.length ? "..." : ""} [${text.length} characters in all]`;
	};
	return {
		new: newText === null ? null : part(after),
		old: oldText === null ? null : part(before),
		shortened: true,
	};
}

/** The listing texts of AppBoard under the names the stores' limits use. */
const LIMIT_NAMES: Record<StorePlatform, Record<string, string>> = {
	android: {
		fullDesc: "fullDescription",
		shortDesc: "shortDescription",
		title: "title",
	},
	ios: {
		fullDesc: "description",
		keywords: "keywords",
		promoText: "promotionalText",
		shortDesc: "subtitle",
		title: "title",
		whatsNew: "whatsNew",
	},
};

/** Longest text a store takes, per listing field of AppBoard. */
export function listingLimits(platform: string): Record<string, number> {
	const store: StorePlatform = platform === "ios" ? "ios" : "android";
	const { maxLengths } = getCapabilities(store).listings;
	return Object.fromEntries(
		Object.entries(LIMIT_NAMES[store]).map(([field, name]) => [
			field,
			maxLengths[name],
		]),
	);
}

/** Listing texts AppBoard has a column for but the store has no place for. */
const NOT_IN_STORE: Record<string, readonly string[]> = {
	app_store: ["videoUrl"],
	google_play: [
		"keywords",
		"marketingUrl",
		"privacyUrl",
		"promoText",
		"supportUrl",
		"whatsNew",
	],
};

/** The fields among `fields` that a publish to this store never sends. */
export function fieldsNotInStore(storeType: string, fields: string[]) {
	const missing = NOT_IN_STORE[storeType] ?? [];
	return fields.filter((field) => missing.includes(field));
}

/** Every text of `texts` that is longer than its store takes. */
export function tooLongFields(
	platform: string,
	texts: Record<string, unknown>,
): { field: string; length: number; limit: number }[] {
	const limits = listingLimits(platform);
	return Object.entries(texts).flatMap(([field, text]) => {
		const limit = limits[field];
		return typeof text === "string" && limit && text.length > limit
			? [{ field, length: text.length, limit }]
			: [];
	});
}
