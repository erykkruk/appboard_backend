import { and, eq } from "drizzle-orm";
import { APP_STORE_CATEGORIES } from "@/config/const";
import { AIService } from "@/modules/ai/ai.service";
import { resolveProviderForApp } from "@/modules/stores/provider-resolver";
import { AppEventsService } from "@/modules/tracking/app-events.service";
import {
	ASC_NOT_ANSWERING,
	MAX_ASC_OUTAGES,
} from "@/providers/app-store/asc-errors";
import { db } from "@/utils/db";
import { apps, listingHistory, listings, stores } from "@/utils/db/schema";
import { buildError, errorData, errorMessage } from "@/utils/errors";
import { createLogger } from "@/utils/logger";
import { changedText, sameText, untouchedFields } from "./draft-sync";
import {
	changeTexts,
	OTHERS_SAVED,
	PUBLISH_RUNNING,
	publishAlone,
	type Transaction,
	watchPublishes,
	whilePublishing,
} from "./text-changes";
import { overrideVersionDrafts, saveSentTextToVersions } from "./version-text";

const log = createLogger("listings-service");

// Draft listing update payload: translatable/string columns plus the two
// localization-control fields (DNT keys array + free-text instructions).
type UpdateDraftData = {
	doNotTranslateFields?: string[];
	translationInstructions?: string;
	[column: string]: string | string[] | undefined;
};

const LISTING_FIELDS = [
	"fullDesc",
	"keywords",
	"marketingUrl",
	"privacyUrl",
	"promoText",
	"shortDesc",
	"supportUrl",
	"title",
	"videoUrl",
	"whatsNew",
] as const;

type ListingField = (typeof LISTING_FIELDS)[number];
type ListingRow = typeof listings.$inferSelect;
type ListingText = Partial<Record<ListingField, string>>;

type DraftBatch = {
	changedFields: ListingText;
	draft: ListingRow;
	/** Changed fields whose text waits since before 0.30.5. */
	leftovers: ListingField[];
	remote: ListingRow | undefined;
};

type PublishFailure = { error: string; language: string };

type TranslationResults = Record<
	string,
	{ fields: string[]; model: string; replacedVersionDraft?: ListingText }
>;

type FieldTranslationResults = Record<
	string,
	{ model: string; replacedVersionDraft?: ListingText; value: string }
>;

/** Puts texts back that were just replaced. */
export type UndoData = {
	/** The fields among them that were older texts before. */
	leftoverFields: string[];
};

/** Texts of a language that is gone from the store, from its version editor. */
type MovedTexts = UndoData & {
	/** They would have been sent last, so they replace what waits in the listing. */
	isMoved: true;
};

type SavedDraft = {
	/** Texts an undo left alone: somebody has saved another one since. */
	changedSince?: ListingField[];
	/** The language is gone: its last text was cleared and the store has none. */
	isRemoved?: true;
	listing: ListingRow;
	/** Unsent texts of the version editor that are gone now. */
	replacedVersionDraft?: ListingText;
};

function textsOf(row: ListingRow) {
	return Object.fromEntries(LISTING_FIELDS.map((f) => [f, row[f]]));
}

export function hasChanges({ changedFields }: DraftBatch): boolean {
	return Object.keys(changedFields).length > 0;
}

// Mapping: DB column → AI field name (for translateLocalization)
const DB_TO_AI_FIELD: Record<string, string> = {
	fullDesc: "description",
	keywords: "keywords",
	promoText: "promotionalText",
	shortDesc: "shortDescription",
	title: "title",
	whatsNew: "whatsNew",
};

// Reverse mapping: AI field name → DB column
const AI_TO_DB_FIELD: Record<string, string> = {
	description: "fullDesc",
	keywords: "keywords",
	promotionalText: "promoText",
	shortDescription: "shortDesc",
	title: "title",
	whatsNew: "whatsNew",
};

// Translatable fields (excludes URL fields which shouldn't be translated)
const TRANSLATABLE_FIELDS = [
	"fullDesc",
	"keywords",
	"promoText",
	"shortDesc",
	"title",
	"whatsNew",
] as const;

const EXPORT_COLUMNS = [
	"language",
	"title",
	"shortDesc",
	"fullDesc",
	"keywords",
	"promoText",
	"whatsNew",
	"marketingUrl",
	"supportUrl",
	"privacyUrl",
	"videoUrl",
] as const;

type ExportRow = Record<(typeof EXPORT_COLUMNS)[number], string>;

function escapeCsvField(value: string): string {
	if (
		value.includes(",") ||
		value.includes('"') ||
		value.includes("\n") ||
		value.includes("\r")
	) {
		return `"${value.replace(/"/g, '""')}"`;
	}
	return value;
}

function rowToCsv(row: ExportRow): string {
	return EXPORT_COLUMNS.map((col) => escapeCsvField(row[col] ?? "")).join(",");
}

function toCsv(rows: ExportRow[]): string {
	const header = EXPORT_COLUMNS.join(",");
	const lines = rows.map(rowToCsv);
	return [header, ...lines].join("\n");
}

function parseCsvLine(line: string): string[] {
	const fields: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (inQuotes) {
			if (char === '"') {
				if (i + 1 < line.length && line[i + 1] === '"') {
					current += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				current += char;
			}
		} else if (char === '"') {
			inQuotes = true;
		} else if (char === ",") {
			fields.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	fields.push(current);
	return fields;
}

function parseCsv(content: string): {
	rows: Record<string, string>[];
	errors: string[];
} {
	const errors: string[] = [];
	const lines: string[] = [];

	// Handle multiline quoted fields by joining lines within quotes
	let buffer = "";
	let inQuotes = false;
	for (const rawLine of content.split(/\r?\n/)) {
		if (!inQuotes) {
			buffer = rawLine;
		} else {
			buffer += `\n${rawLine}`;
		}
		const quoteCount = (buffer.match(/"/g) || []).length;
		inQuotes = quoteCount % 2 !== 0;
		if (!inQuotes) {
			lines.push(buffer);
			buffer = "";
		}
	}
	if (buffer) lines.push(buffer);

	if (lines.length < 2) {
		return {
			errors: ["CSV file must have a header row and at least one data row"],
			rows: [],
		};
	}

	const headers = parseCsvLine(lines[0]).map((h) => h.trim());
	const rows: Record<string, string>[] = [];

	for (let i = 1; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;

		const values = parseCsvLine(line);
		const row: Record<string, string> = {};
		for (let j = 0; j < headers.length; j++) {
			const val = values[j]?.trim() ?? "";
			if (val) row[headers[j]] = val;
		}

		if (!row.language) {
			errors.push(`Row ${i + 1}: missing required field "language"`);
			continue;
		}

		rows.push(row);
	}

	return { errors, rows };
}

function parseJsonContent(content: string): {
	rows: Record<string, string>[];
	errors: string[];
} {
	const errors: string[] = [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return { errors: ["Invalid JSON format"], rows: [] };
	}

	if (!Array.isArray(parsed)) {
		return { errors: ["JSON must be an array of objects"], rows: [] };
	}

	const rows: Record<string, string>[] = [];
	for (let i = 0; i < parsed.length; i++) {
		const item = parsed[i];
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			errors.push(`Item ${i + 1}: must be an object`);
			continue;
		}

		const row: Record<string, string> = {};
		for (const [key, value] of Object.entries(item)) {
			if (typeof value === "string" && value) {
				row[key] = value;
			}
		}

		if (!row.language) {
			errors.push(`Item ${i + 1}: missing required field "language"`);
			continue;
		}

		rows.push(row);
	}

	return { errors, rows };
}

export class ListingsService {
	static async syncFromStore(appId: string) {
		const app = await ListingsService.getAppWithStore(appId);
		const provider = resolveProviderForApp(app);

		// Reading Google Play opens an edit, and that ends the one of a publish.
		const isOutdated = watchPublishes(appId);
		if (isOutdated()) buildError("publishRunning", { info: PUBLISH_RUNNING });
		const fetched = await provider.fetchListings(app.externalId);
		await changeTexts(appId, async (tx) => {
			if (isOutdated()) buildError("publishRunning", { info: PUBLISH_RUNNING });
			const before = await tx
				.select()
				.from(listings)
				.where(and(eq(listings.appId, appId), eq(listings.source, "remote")));

			for (const listing of fetched) {
				const [remote] = await tx
					.insert(listings)
					.values({
						appId,
						fullDesc: listing.fullDesc,
						keywords: listing.keywords,
						language: listing.language,
						marketingUrl: listing.marketingUrl,
						privacyUrl: listing.privacyUrl,
						promoText: listing.promoText,
						shortDesc: listing.shortDesc,
						source: "remote",
						supportUrl: listing.supportUrl,
						syncedAt: new Date(),
						title: listing.title,
						videoUrl: listing.videoUrl,
						whatsNew: listing.whatsNew,
					})
					.onConflictDoUpdate({
						set: {
							fullDesc: listing.fullDesc,
							keywords: listing.keywords,
							marketingUrl: listing.marketingUrl,
							privacyUrl: listing.privacyUrl,
							promoText: listing.promoText,
							shortDesc: listing.shortDesc,
							supportUrl: listing.supportUrl,
							syncedAt: new Date(),
							title: listing.title,
							videoUrl: listing.videoUrl,
							whatsNew: listing.whatsNew,
						},
						target: [listings.appId, listings.language, listings.source],
					})
					.returning();
				// The public page of a link import lags behind the text the user pasted
				// into the store, so only an API read may move a draft.
				if (app.store.connectionMode === "api") {
					await ListingsService.moveUntouchedDraftFields(
						tx,
						before.find((r) => r.language === listing.language),
						remote,
					);
				}
			}
		});

		// Sync categories from store
		try {
			const categories = await provider.fetchCategories(app.externalId);
			await db
				.update(apps)
				.set({
					primaryCategory: categories.primaryCategory,
					secondaryCategory: categories.secondaryCategory,
				})
				.where(eq(apps.id, appId));
			log.info({ appId, categories }, "Categories synced from store");
		} catch (err) {
			log.warn({ appId, err }, "Failed to sync categories from store");
		}

		await db
			.update(apps)
			.set({ lastSyncedAt: new Date() })
			.where(eq(apps.id, appId));

		log.info({ appId, count: fetched.length }, "Listings synced from store");
		return { synced: fetched.length };
	}

	/**
	 * The store text of the version being prepared, as it was just sent or read:
	 * the listing has the same. `draftBefore` is the listing draft at the start of
	 * a publish: what was edited since then is newer than the text that was sent.
	 */
	static async saveStoreText(
		tx: Transaction,
		appId: string,
		language: string,
		text: ListingText,
		draftBefore?: ListingRow | null,
	) {
		if (Object.keys(text).length === 0) return;
		const { remote } = await ListingsService.readTexts(tx, appId, language);
		const live = { ...text, syncedAt: new Date() };
		const [after] = await tx
			.insert(listings)
			.values({ ...live, appId, language, source: "remote" })
			.onConflictDoUpdate({
				set: live,
				target: [listings.appId, listings.language, listings.source],
			})
			.returning();
		await ListingsService.moveUntouchedDraftFields(
			tx,
			remote,
			after,
			draftBefore,
		);
	}

	/**
	 * Let the draft fields that nobody edited follow the store. A draft without
	 * unsent changes follows completely: it is the base of the next edit.
	 */
	private static async moveUntouchedDraftFields(
		tx: Transaction,
		before: ListingRow | undefined,
		after: ListingRow,
		draftBefore?: ListingRow | null,
	) {
		const { draft } = await ListingsService.readTexts(
			tx,
			after.appId,
			after.language,
		);
		if (!draft) return;

		// A draft can be older than the first sync: what it leaves empty was never
		// compared with the store.
		const base = draft.isDirty ? (before ?? {}) : draft;
		const fields = LISTING_FIELDS.filter(
			(f) => !draftBefore?.isDirty || sameText(draft[f], draftBefore[f]),
		);
		const moved = untouchedFields(fields, draft, base, after);
		const text = { ...draft, ...moved };
		const isDirty =
			draft.isDirty && LISTING_FIELDS.some((f) => !sameText(text[f], after[f]));
		if (Object.keys(moved).length > 0 || isDirty !== draft.isDirty) {
			await tx
				.update(listings)
				.set({ ...moved, isDirty })
				.where(eq(listings.id, draft.id));
		}
	}

	private static async readTexts(
		tx: Transaction,
		appId: string,
		language: string,
	): Promise<{ draft?: ListingRow; remote?: ListingRow }> {
		const rows = await tx
			.select()
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.language, language)));
		return {
			draft: rows.find((row) => row.source === "draft"),
			remote: rows.find((row) => row.source === "remote"),
		};
	}

	static async getAll(appId: string) {
		return db.select().from(listings).where(eq(listings.appId, appId));
	}

	static async getByLanguage(appId: string, language: string) {
		const result = await db
			.select()
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.language, language)));

		// No row yet for this language is a normal "not created" state (e.g. a new
		// locale, or an app whose store listing hasn't been synced) — return an
		// empty listing the editor can fill in, not a 404 that breaks the page.
		const remote = result.find((l) => l.source === "remote");
		const draft = result.find((l) => l.source === "draft");

		return { draft: draft ?? null, remote: remote ?? null };
	}

	static async updateDraft(
		appId: string,
		language: string,
		data: UpdateDraftData,
		undo?: UndoData,
	) {
		const { store } = await ListingsService.getAppWithStore(appId);
		return changeTexts(appId, (tx) =>
			ListingsService.saveDraft(tx, { appId, language, store }, data, undo),
		);
	}

	static async saveDraft(
		tx: Transaction,
		{
			appId,
			language,
			store,
		}: {
			appId: string;
			language: string;
			store: { connectionMode: string };
		},
		edit: UpdateDraftData,
		undo?: MovedTexts | UndoData,
	): Promise<SavedDraft> {
		const data = { ...edit };
		const { draft, remote } = await ListingsService.readTexts(
			tx,
			appId,
			language,
		);
		const before = draft?.isDirty ? draft : remote;
		const others = LISTING_FIELDS.filter(
			(f) =>
				undo &&
				data[f] !== undefined &&
				!sameText(before?.[f], remote?.[f]) &&
				!sameText(before?.[f], data[f]),
		);
		const isMoved = undo !== undefined && "isMoved" in undo;
		const changedSince = isMoved ? [] : others;
		for (const field of changedSince) delete data[field];
		if (isMoved && others.length > 0) {
			log.warn(
				{
					appId,
					language,
					replaced: Object.fromEntries(others.map((f) => [f, before?.[f]])),
				},
				"Replaced other unsent texts of a language the store no longer has",
			);
		}
		const edited = LISTING_FIELDS.filter(
			(f) => data[f] !== undefined && !sameText(data[f], before?.[f]),
		);
		const olderAgain = LISTING_FIELDS.filter(
			(f) => data[f] !== undefined && undo?.leftoverFields.includes(f),
		);
		const replacedVersionDraft = await overrideVersionDrafts(
			tx,
			appId,
			language,
			Object.fromEntries(
				edited.filter((f) => !olderAgain.includes(f)).map((f) => [f, data[f]]),
			),
			{ before, isUndo: undo !== undefined, store: remote },
		);

		// An older text that is edited is a new one. So is every text of a language
		// the store does not have: there is no newer text to protect.
		const stillOlder =
			draft?.isDirty && (remote || edited.length === 0)
				? LISTING_FIELDS.filter(
						(f) => draft.leftoverFields.includes(f) && !edited.includes(f),
					)
				: [];
		const next = {
			...data,
			isDirty: true,
			leftoverFields: [...new Set([...stillOlder, ...olderAgain])],
		};
		// A draft without unsent edits is as old as the publish that sent it, so
		// the edit starts from the text the store has now. The public page of a
		// link import lags behind what the user pasted: keep the draft.
		const isApi = store.connectionMode === "api";
		const base =
			remote && (!draft || (!draft.isDirty && isApi)) ? textsOf(remote) : {};
		const [listing] = draft
			? await tx
					.update(listings)
					.set({ ...base, ...next })
					.where(eq(listings.id, draft.id))
					.returning()
			: await tx
					.insert(listings)
					.values({
						...base,
						doNotTranslateFields: remote?.doNotTranslateFields,
						translationInstructions: remote?.translationInstructions,
						...next,
						appId,
						language,
						source: "draft",
					})
					.returning();
		const isRemoved =
			!remote && (await ListingsService.dropClearedLanguage(tx, listing, data));

		return {
			listing,
			...(changedSince.length > 0 ? { changedSince } : {}),
			...(isRemoved ? { isRemoved } : {}),
			...(Object.keys(replacedVersionDraft).length > 0
				? { replacedVersionDraft }
				: {}),
		};
	}

	/**
	 * A language without a store text goes away when its last text is cleared.
	 * As an empty draft it would be sent with every publish, and a store refuses
	 * a language code it does not know. One the store has comes back by a sync.
	 */
	private static async dropClearedLanguage(
		tx: Transaction,
		draft: ListingRow,
		data: UpdateDraftData,
	): Promise<boolean> {
		const isCleared =
			LISTING_FIELDS.some((field) => data[field] === "") &&
			LISTING_FIELDS.every((field) => !draft[field]);
		if (isCleared) await tx.delete(listings).where(eq(listings.id, draft.id));
		return isCleared;
	}

	static async getDraftDiffs(appId: string) {
		const all = await db
			.select()
			.from(listings)
			.where(eq(listings.appId, appId));

		// Group by language
		const byLang = new Map<
			string,
			{ draft?: (typeof all)[0]; remote?: (typeof all)[0] }
		>();
		for (const row of all) {
			const entry = byLang.get(row.language) ?? {};
			if (row.source === "draft") entry.draft = row;
			else if (row.source === "remote") entry.remote = row;
			byLang.set(row.language, entry);
		}

		const diffs: Array<{
			/** The store has no texts in this language. */
			isNewLanguage?: true;
			language: string;
			fields: Array<{
				field: string;
				oldValue: string | null;
				newValue: string | null;
			}>;
		}> = [];

		for (const [language, { draft, remote }] of byLang) {
			if (!draft) continue;

			const fields: Array<{
				field: string;
				oldValue: string | null;
				newValue: string | null;
			}> = [];

			for (const field of LISTING_FIELDS) {
				const draftVal = (draft[field] ?? null) as string | null;
				const remoteVal = (remote?.[field] ?? null) as string | null;
				// An empty draft field and a store field that was never set are the
				// same thing to a person; listing "" vs null as a change put a blank
				// "Keywords:" row in every copy-and-paste.
				if ((draftVal ?? "") !== (remoteVal ?? "")) {
					fields.push({ field, newValue: draftVal, oldValue: remoteVal });
				}
			}

			if (fields.length > 0) {
				diffs.push({
					fields,
					...(remote ? {} : { isNewLanguage: true }),
					language,
				});
			}
		}

		// Stable ordering: sort by language for deterministic output
		diffs.sort((a, b) => a.language.localeCompare(b.language));
		return diffs;
	}

	/**
	 * Every dirty draft next to the remote row it will replace. `skipLeftovers`
	 * leaves out the texts that wait since before 0.30.5. A language the store
	 * does not have goes there as a whole, so one such text holds all of it back.
	 */
	static async pendingDrafts(
		appId: string,
		{ skipLeftovers = false }: { skipLeftovers?: boolean } = {},
	): Promise<DraftBatch[]> {
		const rows = await ListingsService.getAll(appId);
		return rows
			.filter((row) => row.source === "draft" && row.isDirty)
			.map((draft): DraftBatch => {
				const remote = rows.find(
					(row) => row.source === "remote" && row.language === draft.language,
				);
				// Without a store text everything the draft has is sent, so the store
				// gets the complete listing (Google Play requires a title etc.).
				const changed = LISTING_FIELDS.filter(
					(f) =>
						draft[f] !== null && !(remote && sameText(draft[f], remote[f])),
				);
				const leftovers = changed.filter((f) =>
					draft.leftoverFields.includes(f),
				);
				const isLeftOut = (f: ListingField) =>
					skipLeftovers &&
					(remote ? leftovers.includes(f) : leftovers.length > 0);
				return {
					changedFields: Object.fromEntries(
						changed.filter((f) => !isLeftOut(f)).map((f) => [f, draft[f]]),
					),
					draft,
					leftovers,
					remote,
				};
			})
			.filter(
				(batch) =>
					!skipLeftovers || batch.leftovers.length === 0 || hasChanges(batch),
			);
	}

	/** Publish every dirty draft; an answer without an error means all of them. */
	static async publish(appId: string) {
		const { failures, published } = await publishAlone(appId, () =>
			ListingsService.publishDrafts(appId),
		);
		if (failures.length > 0) {
			buildError("storeApiError", {
				info: failures.map((f) => `${f.language}: ${f.error}`).join("; "),
			});
		}
		return { published };
	}

	/** Languages with a changed text that waits since before 0.30.5. */
	static async getLeftoverLanguages(appId: string): Promise<string[]> {
		const drafts = await ListingsService.pendingDrafts(appId);
		return drafts
			.filter(({ leftovers }) => leftovers.length > 0)
			.map(({ draft }) => draft.language);
	}

	/**
	 * Publish these drafts, or every dirty one, and say which languages the store
	 * refused.
	 */
	static async publishDrafts(
		appId: string,
		drafts?: DraftBatch[],
	): Promise<{ failures: PublishFailure[]; published: number }> {
		return whilePublishing(appId, async () =>
			ListingsService.sendDrafts(
				appId,
				drafts ?? (await ListingsService.pendingDrafts(appId)),
			),
		);
	}

	private static async sendDrafts(
		appId: string,
		batchUpdates: DraftBatch[],
	): Promise<{ failures: PublishFailure[]; published: number }> {
		const app = await ListingsService.getAppWithStore(appId);
		const provider = resolveProviderForApp(app);

		if (batchUpdates.length === 0) {
			return { failures: [], published: 0 };
		}
		const failures: PublishFailure[] = [];
		const partlySaved: string[] = [];

		const changes = batchUpdates.filter(hasChanges);

		// GP: use single edit+commit for all languages
		if (changes.length > 0 && provider.batchPublishListings) {
			const updates = changes.map((u) => ({
				data: u.changedFields,
				language: u.draft.language,
			}));
			try {
				await provider.batchPublishListings(app.externalId, updates);
				// Successful publish — ensure app is not marked as draft
				if (app.status === "draft") {
					await db
						.update(apps)
						.set({ status: "active" })
						.where(eq(apps.id, appId));
				}
			} catch (err) {
				await ListingsService.detectDraftApp(err, appId);
				throw err;
			}
		} else if (changes.length > 0) {
			// App Store / fallback: update per-language then publish
			let outages = 0;
			for (const batch of changes) {
				const { changedFields, draft } = batch;
				if (outages >= MAX_ASC_OUTAGES) {
					failures.push({
						error: ASC_NOT_ANSWERING,
						language: draft.language,
					});
					continue;
				}
				try {
					await provider.updateListing(
						app.externalId,
						draft.language,
						changedFields,
					);
					outages = 0;
				} catch (err) {
					// App Store Connect saves each language on its own. The other
					// stores get one submission for all of them, so stop there.
					if (app.store.type !== "app_store") throw err;
					const { saved, unavailable } = errorData(err);
					outages = unavailable ? outages + 1 : 0;
					const savedFields = LISTING_FIELDS.filter(
						(f) => Array.isArray(saved) && saved.includes(f),
					);
					failures.push({
						error:
							savedFields.length > 0
								? `${errorMessage(err)} ${OTHERS_SAVED}`
								: errorMessage(err),
						language: draft.language,
					});
					if (savedFields.length > 0) partlySaved.push(draft.language);
					await ListingsService.recordSavedFields(appId, batch, savedFields);
				}
			}
			await provider.publishListings(app.externalId);
		}

		const refused = new Set(failures.map((f) => f.language));
		const accepted = batchUpdates.filter((u) => !refused.has(u.draft.language));
		if (accepted.length === 0 && partlySaved.length === 0)
			return { failures, published: 0 };

		const { published } = await ListingsService.commitPublished(
			appId,
			accepted,
			{ partlySaved },
		);
		return { failures, published };
	}

	/**
	 * A draft the user carried into the store by hand. Apps added from a link
	 * or created here have no API to publish through, but the text still
	 * changed in the store: record the same history and chart marker as a
	 * real publish and close the drafts, so the rank chart shows when the
	 * text changed and the draft reminder stops asking.
	 */
	static async markPublished(appId: string) {
		const app = await ListingsService.getAppWithStore(appId);
		if (app.store.connectionMode === "api") {
			buildError("badRequest", {
				info: "This store is connected through its API: publish sends the changes for you",
			});
		}

		const batchUpdates = await ListingsService.pendingDrafts(appId);
		if (batchUpdates.length === 0) {
			return { published: 0 };
		}

		return ListingsService.commitPublished(appId, batchUpdates, {
			manual: true,
		});
	}

	private static async recordHistory(
		tx: Transaction,
		{ draft, remote }: DraftBatch,
		fields: readonly ListingField[],
	) {
		const { appId, language } = draft;
		// Somebody may have thrown out the draft of a new language while it was on
		// its way: the store has the text all the same.
		const now = await ListingsService.readTexts(tx, appId, language);
		for (const field of fields) {
			// Null stays null: the text is not known, e.g. the keywords of an app
			// imported by link. A text the store does not have is read as "".
			const oldVal = remote?.[field] ?? null;
			const newVal = draft[field] ?? null;
			if (!sameText(oldVal, newVal)) {
				await tx.insert(listingHistory).values({
					appId,
					field,
					language,
					listingId: now.draft?.id === draft.id ? draft.id : null,
					newValue: newVal,
					oldValue: oldVal,
					publishedAt: new Date(),
				});
			}
		}
	}

	/**
	 * What the store took, also of a language it refused in part. Without it our
	 * copy of the store would be behind, and taking such a change back would look
	 * like nothing to send. The draft waits on while the store lacks a text of it:
	 * one that was refused, left out or edited since the publish started.
	 */
	private static async recordSavedFields(
		appId: string,
		batch: DraftBatch,
		fields: ListingField[],
	) {
		const { draft } = batch;
		const { language } = draft;
		await changeTexts(appId, async (tx) => {
			await ListingsService.recordHistory(tx, batch, fields);
			if (fields.length > 0) {
				const saved = Object.fromEntries(fields.map((f) => [f, draft[f]]));
				const live = { ...saved, syncedAt: new Date() };
				await tx
					.insert(listings)
					.values({ ...live, appId, language, source: "remote" })
					.onConflictDoUpdate({
						set: live,
						target: [listings.appId, listings.language, listings.source],
					});
				await saveSentTextToVersions(tx, appId, language, saved);
			}

			const now = await ListingsService.readTexts(tx, appId, language);
			if (!now.draft) return;
			const waiting = changedText(LISTING_FIELDS, now.draft, now.remote);
			await tx
				.update(listings)
				.set({
					isDirty: Object.keys(waiting).length > 0,
					leftoverFields: now.draft.leftoverFields.filter((f) => f in waiting),
				})
				.where(eq(listings.id, now.draft.id));
		});
	}

	/** History rows, the chart marker, remote rows brought up to date, drafts clean. */
	private static async commitPublished(
		appId: string,
		batchUpdates: DraftBatch[],
		options: { manual?: boolean; partlySaved?: string[] } = {},
	) {
		// One event for the whole publish. Field-level detail already lands in
		// listing_history; this is the marker that says "a release happened", so
		// a draft that was edited back to the store text does not get one, and a
		// language the store took in part does.
		const languages = [
			...batchUpdates.filter(hasChanges).map((b) => b.draft.language),
			...(options.partlySaved ?? []),
		];
		if (languages.length > 0) {
			await AppEventsService.record(
				appId,
				"listing_published",
				options.manual
					? `Listing updated in the store by hand (${languages.join(", ")})`
					: `Listing published (${languages.join(", ")})`,
				{ languages, manual: options.manual === true },
			);
		}

		for (const batch of batchUpdates) {
			// By hand the whole text went into the store, through the API only what
			// the draft changes.
			await ListingsService.recordSavedFields(
				appId,
				batch,
				LISTING_FIELDS.filter(
					(field) => options.manual || field in batch.changedFields,
				),
			);
		}

		log.info(
			{ appId, count: batchUpdates.length, manual: options.manual === true },
			"Listings published",
		);
		return { published: batchUpdates.filter(hasChanges).length };
	}

	static generateTemplate(format: "csv" | "json"): string {
		if (format === "json") {
			const template: Record<string, string> = {};
			for (const col of EXPORT_COLUMNS) {
				template[col] = "";
			}
			return JSON.stringify([template], null, 2);
		}

		const emptyRow = {} as ExportRow;
		for (const col of EXPORT_COLUMNS) {
			emptyRow[col] = col === "language" ? "en-US" : "";
		}
		return toCsv([emptyRow]);
	}

	static async exportListings(
		appId: string,
		format: "csv" | "json",
	): Promise<string> {
		const allListings = await db
			.select()
			.from(listings)
			.where(eq(listings.appId, appId));

		// Group by language, prefer draft over remote
		const byLanguage = new Map<string, (typeof allListings)[number]>();
		for (const listing of allListings) {
			const existing = byLanguage.get(listing.language);
			if (
				!existing ||
				(listing.source === "draft" && existing.source === "remote")
			) {
				byLanguage.set(listing.language, listing);
			}
		}

		const rows: ExportRow[] = [];
		for (const listing of byLanguage.values()) {
			const row = {} as ExportRow;
			for (const col of EXPORT_COLUMNS) {
				row[col] = (listing[col as keyof typeof listing] as string) ?? "";
			}
			rows.push(row);
		}

		if (format === "json") {
			return JSON.stringify(rows, null, 2);
		}
		return toCsv(rows);
	}

	static async importListings(
		appId: string,
		file: File,
	): Promise<{
		errors: string[];
		imported: number;
		/** Texts of the version editor that a row has replaced, by language. */
		replacedVersionDrafts?: Record<string, ListingText>;
	}> {
		const content = await file.text();
		const isJson =
			file.type === "application/json" || file.name?.endsWith(".json");

		const { rows, errors } = isJson
			? parseJsonContent(content)
			: parseCsv(content);

		let imported = 0;
		const replacedVersionDrafts: Record<string, ListingText> = {};
		for (const row of rows) {
			const data: Record<string, string | undefined> = {};
			for (const field of LISTING_FIELDS) {
				if (field in row && row[field]) {
					data[field] = row[field];
				}
			}

			// A file may carry only some columns: the rest stays as in the store.
			const { replacedVersionDraft } = await ListingsService.updateDraft(
				appId,
				row.language,
				data,
			);
			if (replacedVersionDraft)
				replacedVersionDrafts[row.language] = replacedVersionDraft;

			imported++;
		}

		log.info(
			{ appId, errorCount: errors.length, imported },
			"Listings imported",
		);
		return {
			errors,
			imported,
			...(Object.keys(replacedVersionDrafts).length > 0
				? { replacedVersionDrafts }
				: {}),
		};
	}

	static async getCategories(appId: string) {
		const [app] = await db
			.select({
				platform: apps.platform,
				primaryCategory: apps.primaryCategory,
				secondaryCategory: apps.secondaryCategory,
			})
			.from(apps)
			.where(eq(apps.id, appId))
			.limit(1);

		if (!app) buildError("notFound", { info: "App not found" });

		return {
			availableCategories: APP_STORE_CATEGORIES,
			primaryCategory: app.primaryCategory,
			secondaryCategory: app.secondaryCategory,
		};
	}

	static async updateCategories(
		appId: string,
		primaryCategory: string,
		secondaryCategory?: string,
	) {
		// Auto-save to local DB only
		await db
			.update(apps)
			.set({
				primaryCategory,
				secondaryCategory: secondaryCategory ?? null,
			})
			.where(eq(apps.id, appId));

		log.info(
			{ appId, primaryCategory, secondaryCategory },
			"Categories saved locally",
		);

		return { primaryCategory, secondaryCategory: secondaryCategory ?? null };
	}

	static async publishCategories(appId: string) {
		const app = await ListingsService.getAppWithStore(appId);

		if (!app.primaryCategory) {
			log.info({ appId }, "No primary category set — skipping publish");
			return { skipped: true, success: true };
		}

		const provider = resolveProviderForApp(app);

		await provider.updateCategories(
			app.externalId,
			app.primaryCategory,
			app.secondaryCategory ?? undefined,
		);

		log.info({ appId }, "Categories published to store");
		return { success: true };
	}

	static async translateFromLanguage(
		workspaceId: string,
		appId: string,
		sourceLanguage: string,
	): Promise<{
		translated: number;
		results: TranslationResults;
	}> {
		const app = await ListingsService.getAppWithStore(appId);

		// Get source listing (prefer draft, fallback to remote)
		const sourceListing = await ListingsService.getSourceListing(
			appId,
			sourceLanguage,
		);

		// Build AI fields from source listing
		const aiFields = ListingsService.buildAiFields(sourceListing);
		if (Object.keys(aiFields).length === 0) {
			return { results: {}, translated: 0 };
		}

		// Get all distinct languages for this app (excluding source)
		const targetLanguages = await ListingsService.getOtherLanguages(
			appId,
			sourceLanguage,
		);
		if (targetLanguages.length === 0) {
			return { results: {}, translated: 0 };
		}

		const results: TranslationResults = {};

		for (const targetLang of targetLanguages) {
			// Per-target localization settings: which fields must not be translated
			// and any free-text instructions to steer the AI translation.
			const { doNotTranslateFields, translationInstructions } =
				await ListingsService.getTargetLocalizationSettings(appId, targetLang);

			// Exclude "do not translate" fields from the AI request — they are
			// copied verbatim from the source instead.
			const aiFieldsToTranslate: Record<string, string> = {};
			for (const [aiField, value] of Object.entries(aiFields)) {
				if (!doNotTranslateFields.has(aiField)) {
					aiFieldsToTranslate[aiField] = value;
				}
			}

			const dbData: Record<string, string> = {};

			if (Object.keys(aiFieldsToTranslate).length > 0) {
				const { model, translations } = await AIService.translateLocalization(
					workspaceId,
					appId,
					app.name,
					app.platform,
					aiFieldsToTranslate,
					sourceLanguage,
					targetLang,
					translationInstructions ?? undefined,
				);

				// Convert AI field names back to DB columns and save
				for (const [aiField, value] of Object.entries(translations)) {
					const dbField = AI_TO_DB_FIELD[aiField];
					if (dbField && value) {
						dbData[dbField] = value;
					}
				}

				if (Object.keys(dbData).length > 0) {
					results[targetLang] = {
						fields: Object.keys(translations),
						model,
					};
				}
			}

			// Copy "do not translate" fields through verbatim from the source.
			for (const aiField of doNotTranslateFields) {
				const sourceValue = aiFields[aiField];
				const dbField = AI_TO_DB_FIELD[aiField];
				if (dbField && sourceValue) {
					dbData[dbField] = sourceValue;
				}
			}

			if (Object.keys(dbData).length > 0) {
				const { replacedVersionDraft } = await ListingsService.updateDraft(
					appId,
					targetLang,
					dbData,
				);
				results[targetLang] ??= {
					fields: Object.keys(dbData).map((f) => DB_TO_AI_FIELD[f] ?? f),
					model: "",
				};
				if (replacedVersionDraft)
					results[targetLang].replacedVersionDraft = replacedVersionDraft;
			}
		}

		log.info(
			{ appId, sourceLanguage, targetCount: targetLanguages.length },
			"Translated all languages from source",
		);

		return { results, translated: Object.keys(results).length };
	}

	static async translateFieldFromLanguage(
		workspaceId: string,
		appId: string,
		sourceLanguage: string,
		field: string,
	): Promise<{
		translated: number;
		results: FieldTranslationResults;
	}> {
		const app = await ListingsService.getAppWithStore(appId);

		// Get source listing
		const sourceListing = await ListingsService.getSourceListing(
			appId,
			sourceLanguage,
		);

		// Validate the field exists and has a value
		const dbField = AI_TO_DB_FIELD[field] ?? field;
		const aiField = DB_TO_AI_FIELD[dbField] ?? field;

		const sourceValue = sourceListing[dbField as keyof typeof sourceListing] as
			| string
			| null;
		if (!sourceValue) {
			buildError("badRequest", {
				info: `Field "${field}" is empty in source language "${sourceLanguage}"`,
			});
		}

		const aiFields: Record<string, string> = { [aiField]: sourceValue! };

		// Get all distinct languages for this app (excluding source)
		const targetLanguages = await ListingsService.getOtherLanguages(
			appId,
			sourceLanguage,
		);
		if (targetLanguages.length === 0) {
			return { results: {}, translated: 0 };
		}

		const results: FieldTranslationResults = {};

		for (const targetLang of targetLanguages) {
			const { model, translations } = await AIService.translateLocalization(
				workspaceId,
				appId,
				app.name,
				app.platform,
				aiFields,
				sourceLanguage,
				targetLang,
			);

			const translatedValue = translations[aiField];
			if (translatedValue) {
				const saveField = AI_TO_DB_FIELD[aiField] ?? aiField;
				const { replacedVersionDraft } = await ListingsService.updateDraft(
					appId,
					targetLang,
					{ [saveField]: translatedValue },
				);
				results[targetLang] = {
					model,
					value: translatedValue,
					...(replacedVersionDraft ? { replacedVersionDraft } : {}),
				};
			}
		}

		log.info(
			{
				appId,
				field: aiField,
				sourceLanguage,
				targetCount: targetLanguages.length,
			},
			"Translated field to all languages",
		);

		return { results, translated: Object.keys(results).length };
	}

	/**
	 * Loads the target language's "do not translate" field keys and free-text
	 * translation instructions. DNT keys are normalized to AI field names so they
	 * match the keys used by AIService.translateLocalization. Prefers the draft
	 * listing, falls back to remote. Returns empty defaults when no row exists.
	 */
	private static async getTargetLocalizationSettings(
		appId: string,
		language: string,
	): Promise<{
		doNotTranslateFields: Set<string>;
		translationInstructions: string | null;
	}> {
		const rows = await db
			.select({
				doNotTranslateFields: listings.doNotTranslateFields,
				source: listings.source,
				translationInstructions: listings.translationInstructions,
			})
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.language, language)));

		const draft = rows.find((r) => r.source === "draft");
		const remote = rows.find((r) => r.source === "remote");
		const target = draft ?? remote;

		const normalized = new Set<string>();
		for (const key of target?.doNotTranslateFields ?? []) {
			// Accept either DB column names or AI field names; store AI field names.
			normalized.add(DB_TO_AI_FIELD[key] ?? key);
		}

		return {
			doNotTranslateFields: normalized,
			translationInstructions: target?.translationInstructions ?? null,
		};
	}

	private static async getSourceListing(appId: string, language: string) {
		const result = await db
			.select()
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.language, language)));

		const draft = result.find((l) => l.source === "draft");
		const remote = result.find((l) => l.source === "remote");
		const { store } = await ListingsService.getAppWithStore(appId);
		let sourceListing = draft ?? remote;
		if (draft && remote) {
			// A sent draft of a connected store may be older than the store text, and
			// a push holds the older texts back: there the text of the store counts.
			sourceListing =
				draft.isDirty || store.connectionMode !== "api"
					? {
							...draft,
							...Object.fromEntries(
								draft.leftoverFields.map((f) => [f, remote[f as ListingField]]),
							),
						}
					: remote;
		}

		if (!sourceListing) {
			buildError("notFound", {
				info: `No listing found for language "${language}"`,
			});
		}

		return sourceListing;
	}

	private static buildAiFields(
		listing: Record<string, unknown>,
	): Record<string, string> {
		const aiFields: Record<string, string> = {};
		for (const dbField of TRANSLATABLE_FIELDS) {
			const value = listing[dbField] as string | null;
			if (value?.trim()) {
				const aiField = DB_TO_AI_FIELD[dbField];
				if (aiField) {
					aiFields[aiField] = value;
				}
			}
		}
		return aiFields;
	}

	private static async getOtherLanguages(
		appId: string,
		excludeLanguage: string,
	): Promise<string[]> {
		const allListings = await db
			.select({ language: listings.language })
			.from(listings)
			.where(eq(listings.appId, appId));

		const languages = new Set(allListings.map((l) => l.language));
		languages.delete(excludeLanguage);
		return [...languages];
	}

	static async getAppWithStore(appId: string) {
		const result = await db
			.select({ app: apps, store: stores })
			.from(apps)
			.innerJoin(stores, eq(apps.storeId, stores.id))
			.where(eq(apps.id, appId))
			.limit(1);

		if (result.length === 0) buildError("notFound", { info: "App not found" });

		return { ...result[0].app, store: result[0].store };
	}

	/**
	 * Detects "draft app" error from GP API and marks the app accordingly.
	 */
	private static async detectDraftApp(err: unknown, appId: string) {
		const msg =
			(err as { message?: string })?.message ??
			JSON.stringify((err as { response?: unknown })?.response ?? "");
		if (/draft\s+app/i.test(msg)) {
			log.warn({ appId }, "GP draft app detected — marking status");
			await db.update(apps).set({ status: "draft" }).where(eq(apps.id, appId));
		}
	}
}
