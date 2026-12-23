import { and, eq, inArray } from "drizzle-orm";
import { EDITABLE_VERSION_STATES } from "@/providers/app-store";
import { appVersions, listings, versionLocalizations } from "@/utils/db/schema";
import { changedText, sameText, untouchedFields } from "./draft-sync";
import type { Transaction } from "./text-changes";

/**
 * The App Store text of a language is kept twice: in `listings` and per version
 * in `version_localizations`. Both drafts are compared with their own store
 * row, so whatever one of them sends has to reach the store row of the other.
 */
const VERSION_FIELDS = {
	fullDesc: "description",
	keywords: "keywords",
	marketingUrl: "marketingUrl",
	promoText: "promotionalText",
	shortDesc: "subtitle",
	supportUrl: "supportUrl",
	title: "title",
	whatsNew: "whatsNew",
} as const;

type ListingField = keyof typeof VERSION_FIELDS;
type VersionField = (typeof VERSION_FIELDS)[ListingField];
type ListingRow = typeof listings.$inferSelect;
type ListingText = Partial<Record<ListingField, string>>;
type VersionRow = typeof versionLocalizations.$inferSelect;
/** Texts of a language in the version editor. */
export type VersionText = Partial<Record<VersionField, string>>;

const LISTING_KEYS = Object.keys(VERSION_FIELDS) as ListingField[];

/** Every text field of a version, named as in `version_localizations`. */
export const VERSION_LOC_FIELDS: readonly VersionField[] =
	Object.values(VERSION_FIELDS);

/** The same texts under the names `listings` uses. */
export function toListingText(text: VersionText): ListingText {
	const mapped: ListingText = {};
	for (const key of LISTING_KEYS) {
		const value = text[VERSION_FIELDS[key]];
		if (value !== undefined) mapped[key] = value;
	}
	return mapped;
}

/** And back, under the names a version uses. */
export function toVersionText(
	text: Partial<Record<ListingField, string | null>>,
): VersionText {
	const mapped: VersionText = {};
	for (const key of LISTING_KEYS) {
		const value = text[key];
		if (value != null) mapped[VERSION_FIELDS[key]] = value;
	}
	return mapped;
}

/**
 * The text of a language as the next push leaves it in the store: what waits in
 * the listing is sent first, what waits in the version after it. A text that a
 * push holds back because it may be out of date does not get there.
 */
export function textToPublish(
	listing: { draft: ListingRow | null; remote: ListingRow | null },
	version: { draft?: VersionRow; remote?: VersionRow } = {},
): ListingText {
	const text: ListingText = {};
	for (const key of LISTING_KEYS) {
		const field = VERSION_FIELDS[key];
		const store = version.remote?.[field] ?? listing.remote?.[key];
		const waiting = [
			[version.draft, version.draft?.[field], version.remote?.[field]],
			[listing.draft, listing.draft?.[key], listing.remote?.[key]],
		] as const;
		const edited = waiting.find(
			([draft, next, live]) =>
				draft?.isDirty &&
				!sameText(next, live) &&
				!("leftoverFields" in draft && draft.leftoverFields.includes(key)),
		);
		const value = edited ? edited[1] : (store ?? listing.draft?.[key]);
		if (value != null) text[key] = value;
	}
	return text;
}

/** Let the fields of an unsent version draft that nobody edited follow the store. */
export async function moveUntouchedVersionDraft(
	tx: Transaction,
	before: VersionRow | undefined,
	after: VersionRow,
): Promise<void> {
	if (!before) return;
	const [draft] = await tx
		.select()
		.from(versionLocalizations)
		.where(
			and(
				eq(versionLocalizations.versionId, after.versionId),
				eq(versionLocalizations.language, after.language),
				eq(versionLocalizations.source, "draft"),
				eq(versionLocalizations.isDirty, true),
			),
		)
		.limit(1);
	if (!draft) return;

	const moved = untouchedFields(VERSION_LOC_FIELDS, draft, before, after);
	if (Object.keys(moved).length > 0) {
		await tx
			.update(versionLocalizations)
			.set(moved)
			.where(eq(versionLocalizations.id, draft.id));
	}
}

/** A version draft without a text the store does not have waits for nothing. */
export async function settleVersionDraft(
	tx: Transaction,
	versionId: string,
	language: string,
): Promise<void> {
	const rows = await tx
		.select()
		.from(versionLocalizations)
		.where(
			and(
				eq(versionLocalizations.versionId, versionId),
				eq(versionLocalizations.language, language),
			),
		);
	const draft = rows.find((row) => row.source === "draft" && row.isDirty);
	const store = rows.find((row) => row.source === "remote");
	if (!draft) return;
	if (Object.keys(changedText(VERSION_LOC_FIELDS, draft, store)).length > 0)
		return;
	await tx
		.update(versionLocalizations)
		.set({ isDirty: false })
		.where(eq(versionLocalizations.id, draft.id));
}

/** A listing draft reached the store: the version being prepared now has it. */
export async function saveSentTextToVersions(
	tx: Transaction,
	appId: string,
	language: string,
	sent: Partial<Record<ListingField, string | null>>,
): Promise<void> {
	const text = toVersionText(sent);
	if (Object.keys(text).length === 0) return;

	const rows = await tx
		.select({ loc: versionLocalizations })
		.from(versionLocalizations)
		.innerJoin(appVersions, eq(versionLocalizations.versionId, appVersions.id))
		.where(
			and(
				eq(appVersions.appId, appId),
				inArray(appVersions.state, EDITABLE_VERSION_STATES),
				eq(versionLocalizations.language, language),
				eq(versionLocalizations.source, "remote"),
			),
		);
	for (const { loc } of rows) {
		await tx
			.update(versionLocalizations)
			.set(text)
			.where(eq(versionLocalizations.id, loc.id));
		await moveUntouchedVersionDraft(tx, loc, { ...loc, ...text });
	}
}

/**
 * Whether an edit also replaces the text that waits in the other editor, so
 * that both send the last one. Going back to the store text only takes back
 * the same edit there: a different text that waits is somebody's work.
 */
function replacesWaiting(text: {
	before: unknown;
	next: string;
	store: unknown;
	waiting: unknown;
}): boolean {
	return (
		!sameText(text.next, text.store) || sameText(text.waiting, text.before)
	);
}

/** Whether a text that an edit replaces was unsent work of its own. */
function isLost(text: {
	before: unknown;
	live: unknown;
	next: string;
	waiting: unknown;
}): boolean {
	return (
		!sameText(text.waiting, text.before) &&
		!sameText(text.waiting, text.live) &&
		!sameText(text.waiting, text.next)
	);
}

/**
 * An edit in the version editor also replaces the text a waiting listing draft
 * would send, so a later push of the listing cannot bring the older text back.
 * Returns the texts of its own that the listing draft has lost by that.
 */
export async function overrideListingDraft(
	tx: Transaction,
	appId: string,
	language: string,
	edited: VersionText,
	{ before, store }: { before: VersionRow; store: VersionRow },
): Promise<ListingText> {
	const lost: ListingText = {};
	if (Object.keys(edited).length === 0) return lost;
	const rows = await tx
		.select()
		.from(listings)
		.where(and(eq(listings.appId, appId), eq(listings.language, language)));
	const draft = rows.find((row) => row.source === "draft" && row.isDirty);
	const live = rows.find((row) => row.source === "remote");
	if (!draft) return lost;

	const text: ListingText = {};
	for (const key of LISTING_KEYS) {
		const field = VERSION_FIELDS[key];
		const next = edited[field];
		if (next === undefined) continue;
		const waiting = draft[key];
		if (
			!replacesWaiting({
				before: before[field],
				next,
				store: store[field],
				waiting,
			})
		)
			continue;
		text[key] = next;
		if (
			waiting &&
			isLost({ before: before[field], live: live?.[key], next, waiting })
		)
			lost[key] = waiting;
	}
	if (Object.keys(text).length > 0)
		await tx
			.update(listings)
			.set({
				...text,
				leftoverFields: draft.leftoverFields.filter((f) => !(f in text)),
			})
			.where(eq(listings.id, draft.id));
	return lost;
}

/**
 * The other way round: an edit of the listing also replaces the text a waiting
 * version draft would send, so the next push cannot bring the older text back.
 * Returns the texts of its own that the version editor has lost by that.
 */
export async function overrideVersionDrafts(
	tx: Transaction,
	appId: string,
	language: string,
	edited: ListingText,
	{
		before,
		isUndo,
		store,
	}: {
		before: ListingRow | undefined;
		/** A text that was just replaced comes back: it is no newer than the others. */
		isUndo: boolean;
		store: ListingRow | undefined;
	},
): Promise<ListingText> {
	const lost: ListingText = {};
	if (Object.keys(edited).length === 0) return lost;
	const rows = await tx
		.select({ row: versionLocalizations })
		.from(versionLocalizations)
		.innerJoin(appVersions, eq(versionLocalizations.versionId, appVersions.id))
		.where(
			and(
				eq(appVersions.appId, appId),
				inArray(appVersions.state, EDITABLE_VERSION_STATES),
				eq(versionLocalizations.language, language),
			),
		);
	const waiting = rows.filter(
		({ row }) => row.source === "draft" && row.isDirty,
	);
	for (const { row: draft } of waiting) {
		const live = rows.find(
			({ row }) => row.source === "remote" && row.versionId === draft.versionId,
		)?.row;
		const text: VersionText = {};
		for (const key of LISTING_KEYS) {
			const field = VERSION_FIELDS[key];
			const next = edited[key];
			if (next === undefined) continue;
			const waiting = draft[field];
			if (
				isUndo
					? !sameText(waiting, before?.[key])
					: !replacesWaiting({
							before: before?.[key],
							next,
							store: store?.[key],
							waiting,
						})
			)
				continue;
			text[field] = next;
			if (
				waiting &&
				isLost({ before: before?.[key], live: live?.[field], next, waiting })
			)
				lost[key] = waiting;
		}
		if (Object.keys(text).length > 0)
			await tx
				.update(versionLocalizations)
				.set(text)
				.where(eq(versionLocalizations.id, draft.id));
	}
	return lost;
}
