import { and, eq, inArray } from "drizzle-orm";
import { EDITABLE_VERSION_STATES } from "@/providers/app-store";
import { db } from "@/utils/db";
import { appVersions, listings, versionLocalizations } from "@/utils/db/schema";
import { untouchedFields } from "./draft-sync";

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
	sent: Record<string, string | null | undefined>,
): Promise<void> {
	const text: Partial<Record<VersionField, string>> = {};
	for (const key of LISTING_KEYS) {
		const value = sent[key];
		if (value != null) text[VERSION_FIELDS[key]] = value;
	}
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
 * An edit in the version editor also replaces the text a waiting listing draft
 * would send, so a later push of the listing cannot bring the older text back.
 */
export async function overrideListingDraft(
	appId: string,
	language: string,
	edited: Partial<Record<VersionField, string>>,
): Promise<void> {
	const text = toListingText(edited);
	if (Object.keys(text).length === 0) return;
	await db
		.update(listings)
		.set(text)
		.where(
			and(
				eq(listings.appId, appId),
				eq(listings.language, language),
				eq(listings.source, "draft"),
				eq(listings.isDirty, true),
			),
		);
}
