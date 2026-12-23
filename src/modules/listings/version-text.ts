import { and, eq, inArray } from "drizzle-orm";
import { EDITABLE_VERSION_STATES } from "@/providers/app-store";
import { db } from "@/utils/db";
import { appVersions, listings, versionLocalizations } from "@/utils/db/schema";
import { sameText, untouchedFields } from "./draft-sync";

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
type VersionRow = typeof versionLocalizations.$inferSelect;

const LISTING_KEYS = Object.keys(VERSION_FIELDS) as ListingField[];

/** Every text field of a version, named as in `version_localizations`. */
export const VERSION_LOC_FIELDS: readonly VersionField[] =
	Object.values(VERSION_FIELDS);

/** The same texts under the names `listings` uses. */
export function toListingText(
	text: Partial<Record<VersionField, string>>,
): Partial<Record<ListingField, string>> {
	const mapped: Partial<Record<ListingField, string>> = {};
	for (const key of LISTING_KEYS) {
		const value = text[VERSION_FIELDS[key]];
		if (value !== undefined) mapped[key] = value;
	}
	return mapped;
}

/** And back, under the names a version uses. */
export function toVersionText(
	text: Partial<Record<ListingField, string | null>>,
): Partial<Record<VersionField, string>> {
	const mapped: Partial<Record<VersionField, string>> = {};
	for (const key of LISTING_KEYS) {
		const value = text[key];
		if (value != null) mapped[VERSION_FIELDS[key]] = value;
	}
	return mapped;
}

/**
 * The text of a language as the next publish leaves it in the store: what waits
 * in the listing is sent first, what waits in the version after it.
 */
export function textToPublish(
	listing: { draft: ListingRow | null; remote: ListingRow | null },
	version: { draft?: VersionRow; remote?: VersionRow } = {},
): Partial<Record<ListingField, string>> {
	const text: Partial<Record<ListingField, string>> = {};
	for (const key of LISTING_KEYS) {
		const field = VERSION_FIELDS[key];
		const store = version.remote?.[field] ?? listing.remote?.[key];
		const waiting = [
			[version.draft, version.draft?.[field], version.remote?.[field]],
			[listing.draft, listing.draft?.[key], listing.remote?.[key]],
		] as const;
		const edited = waiting.find(
			([draft, next, live]) => draft?.isDirty && !sameText(next, live),
		);
		const value = edited ? edited[1] : (store ?? listing.draft?.[key]);
		if (value != null) text[key] = value;
	}
	return text;
}

/** Let the fields of an unsent version draft that nobody edited follow the store. */
export async function moveUntouchedVersionDraft(
	before: VersionRow | undefined,
	after: VersionRow,
): Promise<void> {
	if (!before) return;
	const [draft] = await db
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
		await db
			.update(versionLocalizations)
			.set(moved)
			.where(eq(versionLocalizations.id, draft.id));
	}
}

/** A listing draft reached the store: the version being prepared now has it. */
export async function saveSentTextToVersions(
	appId: string,
	language: string,
	sent: Partial<Record<ListingField, string | null>>,
): Promise<void> {
	const text = toVersionText(sent);
	if (Object.keys(text).length === 0) return;

	const rows = await db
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
		await db
			.update(versionLocalizations)
			.set(text)
			.where(eq(versionLocalizations.id, loc.id));
		await moveUntouchedVersionDraft(loc, { ...loc, ...text });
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

/**
 * An edit in the version editor also replaces the text a waiting listing draft
 * would send, so a later push of the listing cannot bring the older text back.
 */
export async function overrideListingDraft(
	appId: string,
	language: string,
	edited: Partial<Record<VersionField, string>>,
	{ before, store }: { before: VersionRow; store: VersionRow },
): Promise<void> {
	if (Object.keys(edited).length === 0) return;
	const isWaiting = and(
		eq(listings.appId, appId),
		eq(listings.language, language),
		eq(listings.source, "draft"),
		eq(listings.isDirty, true),
	);
	const [draft] = await db.select().from(listings).where(isWaiting).limit(1);
	if (!draft) return;

	const text: Partial<Record<ListingField, string>> = {};
	for (const key of LISTING_KEYS) {
		const field = VERSION_FIELDS[key];
		const next = edited[field];
		if (
			next !== undefined &&
			replacesWaiting({
				before: before[field],
				next,
				store: store[field],
				waiting: draft[key],
			})
		)
			text[key] = next;
	}
	if (Object.keys(text).length > 0)
		await db.update(listings).set(text).where(isWaiting);
}

/**
 * The other way round: an edit of the listing also replaces the text a waiting
 * version draft would send, so the next push cannot bring the older text back.
 */
export async function overrideVersionDrafts(
	appId: string,
	language: string,
	edited: Partial<Record<ListingField, string>>,
	{
		before,
		store,
	}: { before: ListingRow | undefined; store: ListingRow | undefined },
): Promise<void> {
	if (Object.keys(edited).length === 0) return;
	const waiting = await db
		.select({ draft: versionLocalizations })
		.from(versionLocalizations)
		.innerJoin(appVersions, eq(versionLocalizations.versionId, appVersions.id))
		.where(
			and(
				eq(appVersions.appId, appId),
				inArray(appVersions.state, EDITABLE_VERSION_STATES),
				eq(versionLocalizations.language, language),
				eq(versionLocalizations.source, "draft"),
				eq(versionLocalizations.isDirty, true),
			),
		);
	for (const { draft } of waiting) {
		const text: Partial<Record<VersionField, string>> = {};
		for (const key of LISTING_KEYS) {
			const field = VERSION_FIELDS[key];
			const next = edited[key];
			if (
				next !== undefined &&
				replacesWaiting({
					before: before?.[key],
					next,
					store: store?.[key],
					waiting: draft[field],
				})
			)
				text[field] = next;
		}
		if (Object.keys(text).length > 0)
			await db
				.update(versionLocalizations)
				.set(text)
				.where(eq(versionLocalizations.id, draft.id));
	}
}
