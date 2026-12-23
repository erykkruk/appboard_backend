import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
	spyOn,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import type { ApiResource } from "node-app-store-connect-api";
import { AIService } from "@/modules/ai/ai.service";
import { HistoryService } from "@/modules/history/history.service";
import { listingsController } from "@/modules/listings";
import { ListingsService } from "@/modules/listings/listings.service";
import { publishingController } from "@/modules/publishing";
import { PublishingService } from "@/modules/publishing/publishing.service";
import * as providerResolver from "@/modules/stores/provider-resolver";
import { vaultSession } from "@/modules/vault/vault.session";
import { extractAscError, isAscOutage } from "@/providers/app-store/asc-errors";
import * as ascClient from "@/providers/app-store/client";
import { REF_DATA } from "@/test/fake-app-store-connect";
import {
	authRequest,
	cleanupStores,
	getTestWorkspaceId,
	TEST_VAULT_DEK,
} from "@/test/setup";
import { createTestApp } from "@/test/test-helpers";
import { encrypt } from "@/utils/crypto";
import { db } from "@/utils/db";
import {
	appEvents,
	apps,
	appVersions,
	listingHistory,
	listings,
	stores,
	versionLocalizations,
} from "@/utils/db/schema";
import { keepConnection } from "@/utils/long-request";

const ASC_APP_ID = "1234567890";
const LIVE_INFO = "info-live";
const EDITABLE_INFO = "info-editable";
const VERSION = "ver-1";
const NAME_REFUSAL = "The name you entered is already being used";

type AscClient = Awaited<ReturnType<typeof ascClient.createAppStoreClient>>;

interface AscState {
	appInfos: ApiResource[];
	/** Error thrown by every request, as when App Store Connect is down. */
	down: Error | null;
	/** Languages the app infos have. */
	infoLocales: string[];
	/** Called when the languages of a version are read, before the answer. */
	onRead?: () => Promise<void>;
	/** Called after the store took a change. */
	onUpdate?: () => Promise<void>;
	reads: number;
	/** Error thrown by `update` or `create`, keyed by resource id or type. */
	refuse: Map<string, Error>;
	submitted: string[];
	/** Name served by an app info, keyed by its id. */
	titles: Map<string, string>;
	updates: { attributes?: Record<string, unknown>; id: string }[];
	versionCopyright: string;
	versionLocales: string[];
	/** Texts served by the version, the same for every language. */
	versionTexts: Record<string, string>;
	versions: ApiResource[];
}

function resource(
	type: string,
	id: string,
	attributes: Record<string, unknown>,
): ApiResource {
	return { attributes, id, type } as ApiResource;
}

function appleRefusal(detail: string, status = "409"): Error {
	return Object.assign(new Error(`HTTP ${status}`), {
		data: { errors: [{ code: "STATE_ERROR", detail, status }] },
	});
}

/** Fake App Store Connect whose first app info is the one already on sale. */
function fakeAsc(): AscState {
	const state: AscState = {
		appInfos: [
			resource("appInfos", LIVE_INFO, { appStoreState: "READY_FOR_SALE" }),
			resource("appInfos", EDITABLE_INFO, {
				appStoreState: "PREPARE_FOR_SUBMISSION",
			}),
		],
		down: null,
		infoLocales: ["en-US", "pl"],
		reads: 0,
		refuse: new Map(),
		submitted: [],
		titles: new Map(),
		updates: [],
		versionCopyright: "2025 Store",
		versionLocales: ["en-US", "pl"],
		versions: [
			resource("appStoreVersions", VERSION, {
				appStoreState: "PREPARE_FOR_SUBMISSION",
				platform: "IOS",
				versionString: "2.0",
			}),
		],
		versionTexts: {},
	};

	const client = {
		create: async (options: {
			attributes?: { locale?: string };
			type: string;
		}) => {
			const refusal = state.refuse.get(options.type);
			if (refusal) throw refusal;
			state.submitted.push(options.type);
			if (options.attributes?.locale) {
				state.infoLocales.push(options.attributes.locale);
				state.versionLocales.push(options.attributes.locale);
			}
			return resource(options.type, "created-1", {});
		},
		// Only the reference data of the iPhone Duo screenshots is read this way.
		fetchJson: async () => {
			if (state.down) throw state.down;
			return [resource("appAssetLibraryRefData", "1", { ...REF_DATA })];
		},
		read: async (path: string) => {
			const loc = path.match(
				/^appStoreVersionLocalizations\/version-loc-(.+)$/,
			);
			return {
				data: loc
					? resource("appStoreVersionLocalizations", path, { locale: loc[1] })
					: resource("appStoreVersions", VERSION, {
							appStoreState: "READY_FOR_REVIEW",
						}),
			};
		},
		readAll: async (path: string) => {
			state.reads++;
			if (state.down) throw state.down;
			if (path === `apps/${ASC_APP_ID}/appInfos`) {
				return { data: state.appInfos };
			}
			if (path === `apps/${ASC_APP_ID}/appStoreVersions`) {
				for (const version of state.versions)
					version.attributes.copyright = state.versionCopyright;
				return { data: state.versions };
			}
			const info = path.match(/^appInfos\/(.+)\/appInfoLocalizations$/);
			if (info) {
				return {
					data: state.infoLocales.map((locale) =>
						resource("appInfoLocalizations", `${info[1]}-${locale}`, {
							locale,
							name: state.titles.get(info[1]),
						}),
					),
				};
			}
			if (/^appStoreVersions\/.+\/appStoreVersionLocalizations$/.test(path)) {
				const data = state.versionLocales.map((locale) =>
					resource("appStoreVersionLocalizations", `version-loc-${locale}`, {
						...state.versionTexts,
						locale,
					}),
				);
				await state.onRead?.();
				return { data };
			}
			return { data: [] };
		},
		remove: async ({ id }: { id: string }) => {
			state.versionLocales = state.versionLocales.filter(
				(locale) => id !== `version-loc-${locale}`,
			);
		},
		update: async (
			target: { id: string },
			options: { attributes?: Record<string, unknown> },
		) => {
			const refusal = state.down ?? state.refuse.get(target.id);
			if (refusal) throw refusal;
			state.updates.push({ attributes: options.attributes, id: target.id });
			await state.onUpdate?.();
			return target;
		},
	};
	spyOn(ascClient, "createAppStoreClient").mockResolvedValue(
		client as unknown as AscClient,
	);
	return state;
}

function restoreAsc() {
	(
		ascClient.createAppStoreClient as unknown as { mockRestore?: () => void }
	).mockRestore?.();
}

describe("publishing to App Store Connect reports what Apple refused", () => {
	const app = createTestApp().group("/api", (api) =>
		api.use(listingsController).use(publishingController),
	);
	const storeIds: string[] = [];
	let appId: string;
	let asc: AscState;

	beforeEach(async () => {
		const [store] = await db
			.insert(stores)
			.values({
				credentials: encrypt(
					JSON.stringify({ issuerId: "i", keyId: "k", privateKey: "p" }),
				),
				name: "Publish refusals",
				status: "connected",
				type: "app_store",
				workspaceId: getTestWorkspaceId(),
			})
			.returning();
		storeIds.push(store.id);
		const [row] = await db
			.insert(apps)
			.values({
				bundleId: "com.test.refusals",
				externalId: ASC_APP_ID,
				name: "Refusals",
				platform: "ios",
				storeId: store.id,
			})
			.returning();
		appId = row.id;
		asc = fakeAsc();
	});

	afterEach(restoreAsc);

	afterAll(async () => {
		await cleanupStores(storeIds);
	});

	async function seedListing(
		language: string,
		draft: { fullDesc?: string; title?: string },
	) {
		await db.insert(listings).values([
			{
				appId,
				fullDesc: "Old description",
				language,
				source: "remote",
				title: "Old title",
			},
			{
				appId,
				fullDesc: draft.fullDesc ?? "Old description",
				isDirty: true,
				language,
				source: "draft",
				title: draft.title ?? "Old title",
			},
		]);
	}

	async function listing(language: string, source: "draft" | "remote") {
		const [row] = await db
			.select()
			.from(listings)
			.where(
				and(
					eq(listings.appId, appId),
					eq(listings.language, language),
					eq(listings.source, source),
				),
			);
		return row;
	}

	async function seedVersionDraft(
		language: string,
		draft: { description?: string; subtitle?: string; title?: string },
	) {
		const version = await seedVersion();
		const base = {
			appId,
			description: "Old description",
			externalId: `version-loc-${language}`,
			keywords: "old,words",
			language,
			subtitle: "Old subtitle",
			title: "Old title",
			versionId: version.id,
		};
		await db.insert(versionLocalizations).values([
			{ ...base, source: "remote" },
			{ ...base, ...draft, isDirty: true, source: "draft" },
		]);
	}

	async function seedVersion(
		values: { copyright?: string; copyrightDirty?: boolean } = {},
	) {
		const [version] = await db
			.insert(appVersions)
			.values({
				appId,
				externalId: VERSION,
				isEditable: true,
				state: "PREPARE_FOR_SUBMISSION",
				versionString: "2.0",
				...values,
			})
			.onConflictDoUpdate({
				set: { versionString: "2.0", ...values },
				target: [appVersions.appId, appVersions.externalId],
			})
			.returning();
		return version;
	}

	async function post(path: string) {
		const res = await app.handle(
			authRequest(`http://localhost/api/apps/${appId}/${path}`, {
				method: "POST",
			}),
		);
		return {
			body: (await res.json()) as Record<string, unknown> & {
				data?: { info: string };
			},
			status: res.status,
		};
	}

	async function publishEvents() {
		return db
			.select({ label: appEvents.label })
			.from(appEvents)
			.where(eq(appEvents.appId, appId));
	}

	async function versionDraft(language: string) {
		const [row] = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.appId, appId),
					eq(versionLocalizations.language, language),
					eq(versionLocalizations.source, "draft"),
				),
			);
		return row;
	}

	it("writes the title to the editable app info, not to the one on sale", async () => {
		await seedListing("en-US", { title: "New title" });

		const result = await PublishingService.publishAll(appId);

		expect(asc.updates).toEqual([
			{ attributes: { name: "New title" }, id: `${EDITABLE_INFO}-en-US` },
		]);
		expect(result.report).toEqual([
			{ kind: "listing", ref: "en-US", status: "published" },
		]);
		expect((await listing("en-US", "draft")).isDirty).toBe(false);
	});

	it("keeps the draft and passes on Apple's reason when the title is refused", async () => {
		await seedListing("en-US", { title: "New title" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const result = await PublishingService.publishAll(appId);

		expect(result.report).toHaveLength(1);
		expect(result.report[0]).toMatchObject({
			kind: "listing",
			ref: "en-US",
			status: "failed",
		});
		expect(result.report[0].error).toContain(NAME_REFUSAL);
		expect(result.listings.published).toBe(0);
		expect((await listing("en-US", "draft")).isDirty).toBe(true);
		expect((await listing("en-US", "remote")).title).toBe("Old title");
		const history = await db
			.select()
			.from(listingHistory)
			.where(eq(listingHistory.appId, appId));
		expect(history).toEqual([]);
		expect(await publishEvents()).toEqual([]);
	});

	it("says that a new version is needed when none can be edited", async () => {
		await seedListing("en-US", { fullDesc: "New description" });
		asc.versions = [
			resource("appStoreVersions", VERSION, {
				appStoreState: "READY_FOR_SALE",
				platform: "IOS",
				versionString: "2.0",
			}),
		];

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0].status).toBe("failed");
		expect(result.report[0].error).toContain("new version");
		expect((await listing("en-US", "draft")).isDirty).toBe(true);
	});

	it("reports a language that the version does not have", async () => {
		await seedListing("pl", { fullDesc: "Nowy opis" });
		asc.versionLocales = ["en-US"];

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0]).toMatchObject({ ref: "pl", status: "failed" });
		expect((await listing("pl", "draft")).isDirty).toBe(true);
	});

	it("publishes the other languages when one is refused", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedListing("pl", { title: "Nowy tytul" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const result = await PublishingService.publishAll(appId);

		const byLanguage = new Map(result.report.map((r) => [r.ref, r.status]));
		expect(byLanguage.get("en-US")).toBe("failed");
		expect(byLanguage.get("pl")).toBe("published");
		expect(result.listings.published).toBe(1);
		expect((await listing("pl", "draft")).isDirty).toBe(false);
		expect((await listing("pl", "remote")).title).toBe("Nowy tytul");
		expect((await listing("en-US", "draft")).isDirty).toBe(true);
	});

	it("does not submit for review when a change was refused", async () => {
		await seedListing("en-US", { title: "New title" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const result = await PublishingService.publishAll(appId, {
			submitForReview: true,
		});

		expect(result.submittedForReview).toBe(false);
		expect(asc.submitted).toEqual([]);
	});

	it("answers the listing publish endpoint with an error, not with success", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedListing("pl", { title: "Nowy tytul" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const res = await app.handle(
			authRequest(`http://localhost/api/apps/${appId}/listings/publish`, {
				method: "POST",
			}),
		);

		expect(res.status).toBe(502);
		const body = (await res.json()) as {
			code: string;
			data: { info: string };
		};
		expect(body.code).toBe("STORE_API_ERROR");
		expect(body.data.info).toContain(NAME_REFUSAL);
		expect(body.data.info).toContain("en-US");
		// The accepted language is recorded, so a second try sends only the rest.
		expect((await listing("pl", "draft")).isDirty).toBe(false);
	});

	it("keeps a version draft whose title was refused", async () => {
		await seedVersionDraft("en-US", {
			description: "New description",
			title: "New title",
		});
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const result = await PublishingService.publishAll(appId);

		expect(result.report).toHaveLength(1);
		expect(result.report[0]).toMatchObject({
			kind: "localization",
			ref: "en-US",
			status: "failed",
		});
		expect(result.report[0].error).toContain(
			`${NAME_REFUSAL} (the other changes of this language were saved)`,
		);
		expect(result.versionLocalizations.published).toBe(0);
		expect((await versionDraft("en-US")).isDirty).toBe(true);
	});

	it("leaves an unchanged title of a version draft alone", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		const result = await PublishingService.publishAll(appId);

		expect(result.report).toEqual([
			{ kind: "localization", ref: "en-US", status: "published" },
		]);
		expect(asc.updates.map((u) => u.id)).toEqual(["version-loc-en-US"]);
		expect((await versionDraft("en-US")).isDirty).toBe(false);
	});

	it("submits for review once everything was accepted", async () => {
		await seedListing("en-US", { title: "New title" });

		const result = await PublishingService.publishAll(appId, {
			submitForReview: true,
		});

		expect(result.submittedForReview).toBe(true);
		expect(asc.submitted).toContain("reviewSubmissionItems");
	});

	it("reads the title of the version being prepared, not of the one on sale", async () => {
		asc.titles.set(LIVE_INFO, "On sale");
		asc.titles.set(EDITABLE_INFO, "Next");
		asc.versions.push(
			resource("appStoreVersions", "ver-0", {
				appStoreState: "READY_FOR_SALE",
				platform: "IOS",
				versionString: "1.0",
			}),
		);

		await ListingsService.syncFromStore(appId);
		await PublishingService.syncVersions(appId);

		expect((await listing("en-US", "remote")).title).toBe("Next");
		const rows = await db
			.select({
				title: versionLocalizations.title,
				version: appVersions.versionString,
			})
			.from(versionLocalizations)
			.innerJoin(
				appVersions,
				eq(versionLocalizations.versionId, appVersions.id),
			)
			.where(
				and(
					eq(versionLocalizations.appId, appId),
					eq(versionLocalizations.language, "en-US"),
				),
			);
		const titles = new Map(rows.map((r) => [r.version, r.title]));
		expect(titles.get("2.0")).toBe("Next");
		expect(titles.get("1.0")).toBe("On sale");
	});

	it("does not call version drafts published when App Store Connect cannot be reached", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		restoreAsc();
		spyOn(ascClient, "createAppStoreClient").mockRejectedValue(
			new Error("connect timeout"),
		);

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0]).toMatchObject({
			kind: "localization",
			ref: "en-US",
			status: "failed",
		});
		expect((await versionDraft("en-US")).isDirty).toBe(true);
	});

	it("puts a readable reason in the report for a typed error", async () => {
		await db
			.update(stores)
			.set({ credentials: "not-decryptable" })
			.where(eq(stores.id, storeIds[storeIds.length - 1]));
		await seedVersionDraft("en-US", { description: "New description" });

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0].status).toBe("failed");
		expect(result.report[0].error).toBe("Invalid App Store credentials");
	});

	it("finds the editable app info by its current state attribute, in any order", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedVersionDraft("pl", { title: "Nowy tytul" });
		asc.appInfos = [
			resource("appInfos", LIVE_INFO, { state: "READY_FOR_DISTRIBUTION" }),
			resource("appInfos", EDITABLE_INFO, { state: "PREPARE_FOR_SUBMISSION" }),
		];

		await PublishingService.publishAll(appId);
		await ListingsService.updateDraft(appId, "en-US", { title: "Newer" });
		asc.appInfos.reverse();
		await PublishingService.publishAll(appId);

		expect(asc.updates.map((u) => [u.id, u.attributes])).toEqual([
			[`${EDITABLE_INFO}-en-US`, { name: "New title" }],
			[`${EDITABLE_INFO}-pl`, { name: "Nowy tytul" }],
			[`${EDITABLE_INFO}-en-US`, { name: "Newer" }],
		]);
	});

	it("records what the store took of a refused language, so it can be taken back", async () => {
		await seedListing("en-US", {
			fullDesc: "New description",
			title: "Regretted title",
		});
		asc.refuse.set("version-loc-en-US", appleRefusal("Too long"));

		const first = await PublishingService.publishAll(appId);
		expect(first.report[0].error).toContain("Too long");
		expect(first.report[0].error).toContain("were saved");
		expect((await listing("en-US", "remote")).title).toBe("Regretted title");
		expect((await listing("en-US", "remote")).fullDesc).toBe("Old description");
		expect((await listing("en-US", "draft")).isDirty).toBe(true);

		asc.refuse.clear();
		await ListingsService.updateDraft(appId, "en-US", { title: "Old title" });
		await ListingsService.publish(appId);

		expect(asc.updates.map((u) => u.attributes)).toEqual([
			{ name: "Regretted title" },
			{ name: "Old title" },
			{ description: "New description" },
		]);
		const history = await db
			.select({
				field: listingHistory.field,
				newValue: listingHistory.newValue,
				oldValue: listingHistory.oldValue,
			})
			.from(listingHistory)
			.where(eq(listingHistory.appId, appId))
			.orderBy(listingHistory.publishedAt);
		expect(history).toContainEqual({
			field: "title",
			newValue: "Regretted title",
			oldValue: "Old title",
		});
		expect(history).toContainEqual({
			field: "title",
			newValue: "Old title",
			oldValue: "Regretted title",
		});
	});

	it("names both parts when the store refuses both", async () => {
		await seedListing("en-US", { fullDesc: "New", title: "New title" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));
		asc.refuse.set("version-loc-en-US", appleRefusal("Too long"));

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0].error).toContain(NAME_REFUSAL);
		expect(result.report[0].error).toContain("Too long");
	});

	it("does not mark a listing as published when nothing changed", async () => {
		await seedListing("en-US", {});
		await seedVersionDraft("pl", {});

		const { report } = await PublishingService.publishAll(appId);

		expect(report).toEqual([]);
		expect(asc.updates).toEqual([]);
		expect((await listing("en-US", "draft")).isDirty).toBe(false);
		expect((await versionDraft("pl")).isDirty).toBe(false);
		expect(await publishEvents()).toEqual([]);
	});

	it("stops asking once App Store Connect does not answer", async () => {
		const languages = ["de-DE", "en-US", "fr-FR", "it", "pl"];
		for (const language of languages)
			await seedListing(language, { title: `New ${language}` });
		asc.down = appleRefusal("The service is unavailable", "503");

		const { failures, published } = await ListingsService.publishDrafts(appId);

		expect(asc.reads).toBe(2);
		expect(published).toBe(0);
		expect(failures.map((f) => f.language).sort()).toEqual(languages);
		expect(failures.at(-1)?.error).toContain("not sent");
		for (const language of languages)
			expect((await listing(language, "draft")).isDirty).toBe(true);
	});

	it("goes on after a refusal and after a single hiccup", async () => {
		await seedListing("de-DE", { title: "Neu" });
		await seedListing("en-US", { title: "New" });
		await seedListing("pl", { title: "Nowy" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal("Hiccup", "503"));

		const { failures } = await ListingsService.publishDrafts(appId);

		// de-DE is not in the store: a refusal, not an outage.
		expect(failures.map((f) => f.language).sort()).toEqual(["de-DE", "en-US"]);
		expect((await listing("pl", "remote")).title).toBe("Nowy");
	});

	it("stops the version drafts and the copyright too when Apple is down", async () => {
		for (const language of ["de-DE", "en-US", "pl"])
			await seedVersionDraft(language, { description: "New" });
		await seedVersion({ copyright: "2026 New", copyrightDirty: true });
		asc.down = Object.assign(new TypeError("fetch failed"), {
			code: "ECONNREFUSED",
		});

		const result = await PublishingService.publishAll(appId);

		expect(result.report.map((r) => r.status)).toEqual(
			new Array(4).fill("failed"),
		);
		expect(
			result.report.filter((r) => r.error?.includes("not sent")),
		).toHaveLength(2);
	});

	it("sends only the fields a version draft changes", async () => {
		await seedVersionDraft("en-US", { subtitle: "New subtitle" });
		await seedVersionDraft("pl", { description: "Nowy opis" });

		await PublishingService.publishAll(appId);

		expect(asc.updates).toEqual([
			{
				attributes: { subtitle: "New subtitle" },
				id: `${EDITABLE_INFO}-en-US`,
			},
			{ attributes: { description: "Nowy opis" }, id: "version-loc-pl" },
		]);
	});

	it("keeps edits made in the store when a version draft is published later", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		asc.titles.set(EDITABLE_INFO, "Title from the store");
		asc.versionTexts = {
			description: "Description from the store",
			keywords: "store,words",
		};

		await PublishingService.syncVersions(appId);
		const draft = await versionDraft("en-US");
		expect(draft.title).toBe("Title from the store");
		expect(draft.keywords).toBe("store,words");
		expect(draft.description).toBe("New description");
		await PublishingService.publishAll(appId);

		expect(asc.updates.map((u) => u.attributes)).toEqual([
			{ description: "New description" },
		]);
	});

	it("keeps every field that was saved before the next one", async () => {
		await seedVersionDraft("en-US", {});
		const save = (data: Record<string, string>) =>
			PublishingService.updateVersionLocalization(
				appId,
				VERSION,
				"version-loc-en-US",
				data,
			);

		await save({ title: "New title" });
		await save({ description: "New description" });

		const { localizations } = await PublishingService.getVersionLocalizations(
			appId,
			VERSION,
		);
		expect(localizations[0]).toMatchObject({
			description: "New description",
			isDirty: true,
			title: "New title",
		});
	});

	it("shows and edits the store text once a version draft was sent", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		await PublishingService.publishAll(appId);
		asc.versionTexts = { description: "Description from the store" };
		await PublishingService.syncVersions(appId);

		const read = async () =>
			(await PublishingService.getVersionLocalizations(appId, VERSION))
				.localizations[0].description;
		expect(await read()).toBe("Description from the store");
		await PublishingService.updateVersionLocalization(
			appId,
			VERSION,
			"version-loc-en-US",
			{ keywords: "new,words" },
		);
		expect(await read()).toBe("Description from the store");
	});

	it("lets the untouched fields of a listing draft follow the store", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedListing("pl", {});
		await db
			.update(listings)
			.set({ isDirty: false })
			.where(and(eq(listings.appId, appId), eq(listings.language, "pl")));
		asc.titles.set(EDITABLE_INFO, "Title from the store");
		asc.versionTexts = { description: "Description from the store" };

		await ListingsService.syncFromStore(appId);

		expect(await listing("en-US", "draft")).toMatchObject({
			fullDesc: "Description from the store",
			title: "New title",
		});
		expect(await listing("pl", "draft")).toMatchObject({
			fullDesc: "Description from the store",
			title: "Title from the store",
		});
	});

	it("reports a refused copyright and does not submit the version", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		await seedVersion({ copyright: "2026 New", copyrightDirty: true });
		asc.refuse.set(VERSION, appleRefusal("Copyright is not valid"));

		const result = await PublishingService.publishAll(appId, {
			submitForReview: true,
		});

		expect(result.report).toContainEqual({
			error: "copyright: Copyright is not valid",
			kind: "localization",
			ref: "copyright",
			status: "failed",
		});
		expect(result.submittedForReview).toBe(false);
		expect(asc.submitted).toEqual([]);
	});

	it("keeps an unsent copyright through a sync and sends it on its own", async () => {
		await seedVersion({ copyright: "2026 New", copyrightDirty: true });

		await PublishingService.syncVersions(appId);
		const result = await PublishingService.publishAll(appId);

		expect(asc.updates).toEqual([
			{ attributes: { copyright: "2026 New" }, id: VERSION },
		]);
		expect(result.report).toEqual([
			{ kind: "localization", ref: "copyright", status: "published" },
		]);
		await PublishingService.syncVersions(appId);
		const [version] = await db
			.select()
			.from(appVersions)
			.where(eq(appVersions.appId, appId));
		expect(version.copyright).toBe("2025 Store");
	});

	it("does not submit when only a version draft was refused", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		asc.refuse.set("version-loc-en-US", appleRefusal("Too long"));

		const result = await PublishingService.publishAll(appId, {
			submitForReview: true,
		});

		expect(result.report[0]).toMatchObject({ ref: "en-US", status: "failed" });
		expect(result.submittedForReview).toBe(false);
		expect((await versionDraft("en-US")).isDirty).toBe(true);
	});

	it("keeps the report when the submission itself is refused", async () => {
		await seedListing("en-US", { title: "New title" });
		asc.refuse.set(
			"reviewSubmissionItems",
			Object.assign(new Error("HTTP 409"), {
				data: {
					errors: [
						{
							detail: "Please check associated errors to see why.",
							meta: {
								associatedErrors: {
									"/v1/ageRatingDeclarations/1": [
										{ detail: "The age rating is missing" },
									],
								},
							},
							status: "409",
						},
					],
				},
			}),
		);

		const result = await PublishingService.publishAll(appId, {
			submitForReview: true,
		});
		expect(result).toMatchObject({
			report: [{ ref: "en-US", status: "published" }],
			submitError: "The age rating is missing",
			submittedForReview: false,
		});

		const { body, status } = await post("publishing/submit-review");
		expect(status).toBe(502);
		expect(body.data?.info).toBe("The age rating is missing");
	});

	it("answers the push of all texts with an error when one was refused", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedVersionDraft("pl", { description: "Nowy opis" });
		asc.refuse.set("version-loc-pl", appleRefusal("Too long"));

		const refused = await post("publishing/publish-localizations");
		expect(refused.status).toBe(502);
		expect(refused.body.data?.info).toBe("pl: Too long");
		expect((await listing("en-US", "draft")).isDirty).toBe(false);

		asc.refuse.clear();
		const accepted = await post("publishing/publish-localizations");
		expect(accepted).toEqual({
			body: { errors: [], published: 1 },
			status: 200,
		});
		const { listings: pending } = await PublishingService.getOverview(appId);
		expect(pending.count).toBe(0);
	});

	it("does not count a draft of a version that is no longer editable as pending", async () => {
		await seedVersionDraft("en-US", { description: "New description" });
		asc.versions[0].attributes.appStoreState = "READY_FOR_SALE";

		const { listings: pending } = await PublishingService.getOverview(appId);
		expect(pending.count).toBe(0);
		const pushed = await post("publishing/publish-localizations");
		expect(pushed).toEqual({ body: { errors: [], published: 0 }, status: 200 });
		expect(asc.updates).toEqual([]);
	});

	it("fails a language whose title has no place in the app info", async () => {
		await seedVersionDraft("de-DE", { title: "Neuer Titel" });

		const result = await PublishingService.publishAll(appId);

		expect(result.report[0]).toMatchObject({ ref: "de-DE", status: "failed" });
		expect((await versionDraft("de-DE")).isDirty).toBe(true);
	});

	it("stops at the first refusal of a store with one submission for all", async () => {
		await seedListing("en-US", { title: "New title" });
		await db
			.update(stores)
			.set({ type: "huawei_appgallery" })
			.where(eq(stores.id, storeIds[storeIds.length - 1]));
		let submitted = 0;
		const resolver = spyOn(
			providerResolver,
			"resolveProviderForApp",
		).mockReturnValue({
			publishListings: async () => {
				submitted++;
			},
			updateListing: async () => {
				throw new Error("refused");
			},
		} as never);

		try {
			await expect(ListingsService.publish(appId)).rejects.toThrow("refused");
		} finally {
			resolver.mockRestore();
		}
		expect(submitted).toBe(0);
	});

	it("answers a screenshot copy that copied nothing with an error", async () => {
		await seedVersion();
		const copy = (targetLanguages: string[]) =>
			app.handle(
				authRequest(
					`http://localhost/api/apps/${appId}/publishing/screenshots/copy`,
					{
						body: JSON.stringify({
							sourceLanguage: "en-US",
							targetLanguage: targetLanguages[0],
							targetLanguages,
							versionId: VERSION,
						}),
						headers: { "Content-Type": "application/json" },
						method: "POST",
					},
				),
			);

		const res = await copy(["pl"]);

		expect(res.status).toBe(400);
		expect(
			((await res.json()) as { data: { info: string } }).data.info,
		).toContain("No screenshots found");
	});

	const history = () =>
		db
			.select({
				field: listingHistory.field,
				id: listingHistory.id,
				newValue: listingHistory.newValue,
				oldValue: listingHistory.oldValue,
			})
			.from(listingHistory)
			.where(eq(listingHistory.appId, appId));

	/** A version text of a language, as the last sync read it. */
	async function seedVersionText(
		language: string,
		text: Partial<typeof versionLocalizations.$inferInsert>,
	) {
		const version = await seedVersion();
		await db.insert(versionLocalizations).values({
			...text,
			appId,
			externalId: `version-loc-${language}`,
			language,
			source: "remote",
			versionId: version.id,
		});
	}

	const editVersion = (
		language: string,
		data: Parameters<typeof PublishingService.updateVersionLocalization>[3],
	) =>
		PublishingService.updateVersionLocalization(
			appId,
			VERSION,
			`version-loc-${language}`,
			data,
		);

	const editorText = async (language: string) =>
		(
			await PublishingService.getVersionLocalizations(appId, VERSION)
		).localizations.find((l) => l.language === language);

	/** Runs `edit` right after the store took the first change. */
	function duringPublish(edit: () => Promise<unknown>) {
		let done = false;
		asc.onUpdate = async () => {
			if (done) return;
			done = true;
			await edit();
		};
	}

	it("keeps a listing edit that was saved while the publish was running", async () => {
		await seedListing("en-US", { title: "New title" });
		duringPublish(() =>
			ListingsService.updateDraft(appId, "en-US", { title: "Newer title" }),
		);

		await ListingsService.publish(appId);

		expect((await listing("en-US", "remote")).title).toBe("New title");
		expect(await listing("en-US", "draft")).toMatchObject({
			isDirty: true,
			title: "Newer title",
		});
	});

	it("keeps a version edit that was saved while the publish was running", async () => {
		await seedVersionDraft("en-US", { description: "Sent" });
		duringPublish(() => editVersion("en-US", { description: "Typed later" }));

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		expect(await editorText("en-US")).toMatchObject({
			description: "Typed later",
			isDirty: true,
		});
	});

	it("keeps a copyright that was saved while the publish was running", async () => {
		await seedVersion({ copyright: "2026 Sent", copyrightDirty: true });
		duringPublish(() => seedVersion({ copyright: "2026 Typed later" }));

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		expect((await seedVersion()).copyrightDirty).toBe(true);
	});

	it.each([
		"publishAll",
		"publishAllDirtyLocalizations",
	] as const)("does not send a text that was saved while %s was running", async (push) => {
		await seedListing("en-US", { fullDesc: "Approved" });
		await seedListing("pl", {});
		await seedVersionText("pl", { description: "Old description" });
		await editVersion("pl", { description: "Zatwierdzony" });
		await seedVersion({ copyright: "2026 Approved", copyrightDirty: true });
		duringPublish(async () => {
			await ListingsService.updateDraft(appId, "pl", { fullDesc: "Później" });
			await seedVersion({ copyright: "2026 Later" });
		});

		await PublishingService[push](appId);

		expect(asc.updates.map((u) => u.attributes)).toEqual([
			{ description: "Approved" },
			{ description: "Zatwierdzony" },
			{ copyright: "2026 Approved" },
		]);
		expect(await listing("pl", "remote")).toMatchObject({
			fullDesc: "Zatwierdzony",
		});
		for (const draft of [
			await listing("pl", "draft"),
			await versionDraft("pl"),
		])
			expect(draft.isDirty).toBe(true);
		expect((await listing("pl", "draft")).fullDesc).toBe("Później");
		expect((await versionDraft("pl")).description).toBe("Później");
		expect((await seedVersion()).copyrightDirty).toBe(true);
	});

	describe("two edits at the same moment", () => {
		const texts = { fullDesc: "New description", title: "New title" };
		const saveBoth = () =>
			Promise.all([
				ListingsService.updateDraft(appId, "en-US", { title: texts.title }),
				ListingsService.updateDraft(appId, "en-US", {
					fullDesc: texts.fullDesc,
				}),
			]);

		it("are both kept in a listing that was sent before", async () => {
			await seedListing("en-US", { title: "Sent" });
			await ListingsService.publish(appId);

			await saveBoth();

			expect(await listing("en-US", "draft")).toMatchObject(texts);
		});

		it("are both kept in a language without a draft", async () => {
			await saveBoth();

			expect(await listing("en-US", "draft")).toMatchObject(texts);
		});

		it("are both kept in the version editor", async () => {
			await seedVersionText("en-US", { description: "Old", title: "Old" });

			await Promise.all([
				editVersion("en-US", { title: texts.title }),
				editVersion("en-US", { description: texts.fullDesc }),
			]);

			expect(await versionDraft("en-US")).toMatchObject({
				description: texts.fullDesc,
				title: texts.title,
			});
		});
	});

	it("lets the last edit win when a listing draft and the version editor disagree", async () => {
		await seedListing("en-US", { fullDesc: "Copied from another language" });
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { description: "Copied from another language" });
		await editVersion("en-US", { description: "Old description" });

		await PublishingService.publishAll(appId);

		expect(asc.updates).toEqual([]);
		expect((await listing("en-US", "draft")).fullDesc).toBe("Old description");
	});

	it.each([
		"publishAll",
		"publishAllDirtyLocalizations",
	] as const)("lets a newer listing edit win over the version editor in %s", async (push) => {
		await seedListing("en-US", {});
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", {
			description: "Older, from the version",
			keywords: "new,words",
		});
		await ListingsService.updateDraft(appId, "en-US", {
			fullDesc: "Newer, from the listing",
		});

		await PublishingService[push](appId);

		expect(asc.updates.map((u) => u.attributes)).toEqual([
			{ description: "Newer, from the listing", keywords: "new,words" },
		]);
		expect(await editorText("en-US")).toMatchObject({
			description: "Newer, from the listing",
			keywords: "new,words",
		});
		expect((await PublishingService.getOverview(appId)).hasPendingChanges).toBe(
			false,
		);

		asc.updates.length = 0;
		await PublishingService[push](appId);
		expect(asc.updates).toEqual([]);
	});

	it.each([
		"publishAll",
		"publishAllDirtyLocalizations",
	] as const)("does not bring an older text back after a refusal in %s", async (push) => {
		await seedListing("en-US", {});
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { description: "Older", title: "Taken" });
		await ListingsService.updateDraft(appId, "en-US", { fullDesc: "Newer" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));
		await PublishingService[push](appId);

		asc.refuse.clear();
		await ListingsService.updateDraft(appId, "en-US", { title: "Free" });
		await PublishingService[push](appId);

		const sent = asc.updates.map((u) => u.attributes);
		expect(sent).toContainEqual({ description: "Newer" });
		expect(sent).toContainEqual({ name: "Free" });
		expect(sent).not.toContainEqual({ description: "Older" });
		expect((await PublishingService.getOverview(appId)).hasPendingChanges).toBe(
			false,
		);
	});

	it("records the text the store had when both editors changed a field", async () => {
		await seedListing("en-US", {});
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { description: "From the version" });
		await ListingsService.updateDraft(appId, "en-US", {
			fullDesc: "From the listing",
		});

		await PublishingService.publishAll(appId);

		expect(await history()).toMatchObject([
			{
				field: "fullDesc",
				newValue: "From the listing",
				oldValue: "Old description",
			},
		]);
		expect(await publishEvents()).toEqual([
			{ label: "Listing published (en-US)" },
		]);
	});

	describe("two different texts that wait for the same field", () => {
		beforeEach(async () => {
			// Only drafts from before 0.30.5 can disagree.
			await seedListing("en-US", { fullDesc: "Waits in the listing" });
			await seedVersionDraft("en-US", { description: "Waits in the version" });
		});

		it("keeps the listing text when the version editor goes back to the store text", async () => {
			await editVersion("en-US", { description: "Old description" });

			expect((await listing("en-US", "draft")).fullDesc).toBe(
				"Waits in the listing",
			);
		});

		it("keeps the version text when the listing goes back to the store text", async () => {
			await ListingsService.updateDraft(appId, "en-US", {
				fullDesc: "Old description",
			});

			expect((await versionDraft("en-US")).description).toBe(
				"Waits in the version",
			);
		});

		it("lets a new text replace both", async () => {
			await ListingsService.updateDraft(appId, "en-US", { fullDesc: "New" });
			expect((await versionDraft("en-US")).description).toBe("New");

			await editVersion("en-US", { description: "Newer" });
			expect((await listing("en-US", "draft")).fullDesc).toBe("Newer");
		});

		it("keeps the version text when the listing text is put back", async () => {
			await saveListing({ fullDesc: "Old description" });

			await saveListing({
				fullDesc: "Waits in the listing",
				undo: { leftoverFields: [] },
			});

			expect((await listing("en-US", "draft")).fullDesc).toBe(
				"Waits in the listing",
			);
			expect((await versionDraft("en-US")).description).toBe(
				"Waits in the version",
			);
		});
	});

	async function saveListing(body: Record<string, unknown>) {
		const res = await app.handle(
			authRequest(`http://localhost/api/apps/${appId}/listings/en-US`, {
				body: JSON.stringify(body),
				headers: { "Content-Type": "application/json" },
				method: "PUT",
			}),
		);
		expect(res.status).toBe(200);
		return (await res.json()) as Record<string, unknown>;
	}

	describe("an edit that replaces a text of the version editor", () => {
		const replacedVersionDraft = { fullDesc: "Written for an hour" };

		beforeEach(async () => {
			await seedVersionDraft("en-US", {
				description: replacedVersionDraft.fullDesc,
			});
		});

		it("gives that text back", async () => {
			expect(await saveListing({ fullDesc: "By an agent" })).toMatchObject({
				listing: { fullDesc: "By an agent" },
				replacedVersionDraft,
			});
			expect((await versionDraft("en-US")).description).toBe("By an agent");
		});

		it("names no text that nobody has edited or that stays the same", async () => {
			const { title, fullDesc } = {
				fullDesc: replacedVersionDraft.fullDesc,
				title: "New title",
			};
			expect(await saveListing({ fullDesc, title })).not.toHaveProperty(
				"replacedVersionDraft",
			);
		});

		it("gives that text back from a rollback", async () => {
			const [{ id }] = await db
				.insert(listingHistory)
				.values({
					appId,
					field: "fullDesc",
					language: "en-US",
					newValue: "Old description",
					oldValue: "Even older",
				})
				.returning();

			expect(await HistoryService.rollback(appId, id)).toEqual({
				replacedVersionDraft,
				success: true,
			});
		});

		it("gives that text back from a translation", async () => {
			await seedListing("en-US", {});
			await seedListing("pl", { fullDesc: "Nowy opis" });
			const translate = spyOn(
				AIService,
				"translateLocalization",
			).mockResolvedValue({
				model: "test",
				translations: { description: "Translated" },
			});
			try {
				const { results } = await ListingsService.translateFromLanguage(
					getTestWorkspaceId(),
					appId,
					"pl",
				);
				expect(results["en-US"]).toMatchObject({ replacedVersionDraft });
			} finally {
				translate.mockRestore();
			}
		});

		it("gives that text back from the translation of one field", async () => {
			await seedListing("en-US", {});
			await seedListing("pl", { fullDesc: "Nowy opis" });
			const translate = spyOn(
				AIService,
				"translateLocalization",
			).mockResolvedValue({
				model: "test",
				translations: { description: "Translated" },
			});
			try {
				const { results } = await ListingsService.translateFieldFromLanguage(
					getTestWorkspaceId(),
					appId,
					"pl",
					"description",
				);
				expect(results["en-US"]).toMatchObject({ replacedVersionDraft });
			} finally {
				translate.mockRestore();
			}
		});

		it("gives that text back from an import", async () => {
			const rows = [{ fullDesc: "From a file", language: "en-US" }];

			expect(
				await ListingsService.importListings(
					appId,
					new File([JSON.stringify(rows)], "texts.json", {
						type: "application/json",
					}),
				),
			).toEqual({
				errors: [],
				imported: 1,
				replacedVersionDrafts: { "en-US": replacedVersionDraft },
			});
		});
	});

	it("lists a change once that waits in both editors", async () => {
		await seedListing("en-US", { title: "New title" });
		await seedVersionText("en-US", {
			description: "Old description",
			title: "Old title",
		});
		await editVersion("en-US", { description: "Typed", whatsNew: "Notes" });

		const pending = async () =>
			(await PublishingService.getOverview(appId)).listings.changes.map(
				({ diffs, language }) => [
					language,
					...diffs.map(({ field, source }) => `${source} ${field}`),
				],
			);

		expect(await pending()).toEqual([
			["en-US", "listing fullDesc", "listing title", "listing whatsNew"],
		]);

		// Two different texts stay apart: a person has to see both.
		await db
			.update(listings)
			.set({ fullDesc: "Older" })
			.where(and(eq(listings.appId, appId), eq(listings.source, "draft")));
		expect(await pending()).toEqual([
			["en-US", "listing fullDesc", "listing title", "listing whatsNew"],
			["en-US", "version description"],
		]);

		// Keeping the store text takes the change back in both editors.
		await ListingsService.updateDraft(appId, "en-US", { whatsNew: "" });
		expect((await editorText("en-US"))?.whatsNew ?? "").toBe("");
	});

	it("tells a language the store does not have from one without a name", async () => {
		await db.insert(listings).values([
			{ appId, language: "pl", source: "remote" },
			{ appId, isDirty: true, language: "pl", source: "draft", title: "Nowa" },
			{
				appId,
				fullDesc: "Texte",
				isDirty: true,
				language: "fr-FR",
				source: "draft",
			},
		]);
		const changes = async () =>
			(await PublishingService.getOverview(appId)).listings.changes
				.map(({ isNewLanguage = false, language }) => [language, isNewLanguage])
				.sort();
		expect(await changes()).toEqual([
			["fr-FR", true],
			["pl", false],
		]);

		// Nothing was read from the store: no language can be called new.
		asc.down = appleRefusal("Down", "503");
		await db
			.delete(listings)
			.where(and(eq(listings.appId, appId), eq(listings.source, "remote")));
		await db.delete(appVersions).where(eq(appVersions.appId, appId));
		expect(await changes()).toEqual([
			["fr-FR", false],
			["pl", false],
		]);
	});

	describe("an edit that replaces a text of the listing draft", () => {
		beforeEach(async () => {
			await seedListing("en-US", { fullDesc: "Written for an hour" });
			await seedVersionText("en-US", { description: "Old description" });
		});

		it("gives that text back", async () => {
			expect(await editVersion("en-US", { description: "New" })).toEqual({
				replacedListingDraft: { fullDesc: "Written for an hour" },
				savedLocally: true,
				updated: true,
			});
			// The listing draft has the edit now, so the next one replaces nothing.
			expect(
				await editVersion("en-US", { description: "Newer" }),
			).not.toHaveProperty("replacedListingDraft");
		});

		it("names no text that nobody has edited or that stays the same", async () => {
			expect(
				await editVersion("en-US", {
					description: "Written for an hour",
					title: "New title",
				}),
			).not.toHaveProperty("replacedListingDraft");
		});
	});

	describe("a text that comes back after it was thrown out", () => {
		const undo = { leftoverFields: ["fullDesc", "keywords"] };

		beforeEach(async () => {
			await seedListing("en-US", { fullDesc: "Mine", title: "New title" });
			await saveListing({ fullDesc: "Old description" });
		});

		it("does not replace a text that was saved in the meantime", async () => {
			await saveListing({ fullDesc: "By an assistant" });

			expect(
				await saveListing({ fullDesc: "Mine", keywords: "mine", undo }),
			).toMatchObject({
				changedSince: ["fullDesc"],
				listing: {
					fullDesc: "By an assistant",
					keywords: "mine",
					leftoverFields: ["keywords"],
				},
			});
		});

		it("does not replace a text that was typed in the version editor since", async () => {
			await seedVersionText("en-US", { description: "Old description" });
			await editVersion("en-US", { description: "Typed since" });

			expect(await saveListing({ fullDesc: "Mine", undo })).toMatchObject({
				changedSince: ["fullDesc"],
				listing: { fullDesc: "Typed since" },
			});
			expect((await versionDraft("en-US")).description).toBe("Typed since");
		});

		it("comes back once, also when it is asked for twice", async () => {
			for (let i = 0; i < 2; i++) {
				const answer = await saveListing({ fullDesc: "Mine", undo });
				expect(answer).toMatchObject({
					listing: { fullDesc: "Mine", leftoverFields: ["fullDesc"] },
				});
				expect(answer).not.toHaveProperty("changedSince");
			}
		});
	});

	it("takes an edit back in both editors", async () => {
		await seedListing("en-US", {});
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { description: "Regretted" });
		await ListingsService.updateDraft(appId, "en-US", {
			fullDesc: "Old description",
		});

		expect((await PublishingService.getOverview(appId)).hasPendingChanges).toBe(
			false,
		);
	});

	it("shows what a version sync read as the store text of the listing", async () => {
		await seedListing("en-US", { title: "New title" });
		asc.titles.set(EDITABLE_INFO, "Title from the store");
		asc.versionTexts = { description: "Description from the store" };

		await PublishingService.syncVersions(appId);

		expect(await ListingsService.getDraftDiffs(appId)).toEqual([
			{
				fields: [
					{
						field: "title",
						newValue: "New title",
						oldValue: "Title from the store",
					},
				],
				language: "en-US",
			},
		]);
	});

	it("does not take the listing texts from a version on sale while another one is prepared", async () => {
		await seedListing("en-US", {});
		asc.versions.push(
			resource("appStoreVersions", "ver-0", {
				appStoreState: "READY_FOR_SALE",
				platform: "IOS",
				versionString: "1.0",
			}),
		);
		asc.titles.set(LIVE_INFO, "Title on sale");
		asc.titles.set(EDITABLE_INFO, "Title being prepared");

		await PublishingService.syncVersions(appId);

		expect((await listing("en-US", "remote")).title).toBe(
			"Title being prepared",
		);
	});

	describe("texts that changed in the store since the last sync", () => {
		const overview = () => PublishingService.getOverview(appId);

		beforeEach(() => {
			asc.titles.set(EDITABLE_INFO, "Renamed in the store");
			asc.versionTexts = { description: "Edited in the store" };
		});

		it("are what an edit is compared with", async () => {
			await seedListing("en-US", { title: "New title" });
			await seedVersionDraft("pl", { description: "Nowy opis" });

			await overview();

			expect(await ListingsService.getDraftDiffs(appId)).toEqual([
				{
					fields: [
						{
							field: "title",
							newValue: "New title",
							oldValue: "Renamed in the store",
						},
					],
					language: "en-US",
				},
			]);
			expect(await versionDraft("pl")).toMatchObject({
				description: "Nowy opis",
				title: "Renamed in the store",
			});
		});

		it("are read for an app that was just connected", async () => {
			await ListingsService.updateDraft(appId, "en-US", { title: "New title" });

			const { version } = await overview();

			expect(version).toMatchObject({ isEditable: true, versionString: "2.0" });
			expect(await listing("en-US", "remote")).toMatchObject({
				fullDesc: "Edited in the store",
				title: "Renamed in the store",
			});
			expect((await listing("en-US", "draft")).fullDesc).toBe(
				"Edited in the store",
			);
		});

		it("are read once, by one request per list, until ten minutes have passed", async () => {
			asc.versions.push(
				resource("appStoreVersions", "ver-0", {
					appStoreState: "READY_FOR_SALE",
					platform: "IOS",
					versionString: "1.0",
				}),
			);

			await Promise.all([overview(), overview()]);
			await overview();
			expect(asc.reads).toBe(4);

			setSystemTime(Date.now() + 11 * 60_000);
			try {
				await overview();
			} finally {
				setSystemTime();
			}
			expect(asc.reads).toBe(8);
		});

		it("stay as they were while the store cannot be read", async () => {
			await seedListing("en-US", { title: "New title" });
			asc.down = new Error("App Store Connect is down");
			await overview();
			asc.down = null;
			await overview();

			expect(asc.reads).toBe(1);
			expect((await listing("en-US", "remote")).title).toBe("Old title");
		});

		it("are not replaced by a read that a publish overtook", async () => {
			asc.versionTexts = { description: "Old description" };
			await seedListing("en-US", { fullDesc: "Published now" });
			let isRead = () => {};
			const reading = new Promise<void>((resolve) => {
				isRead = resolve;
			});
			let release = () => {};
			asc.onRead = () => {
				isRead();
				return new Promise((resolve) => {
					release = resolve;
				});
			};
			const read = overview();
			await reading;
			asc.onRead = undefined;

			await PublishingService.publishAll(appId);
			release();
			await read;

			for (const source of ["draft", "remote"] as const)
				expect((await listing("en-US", source)).fullDesc).toBe("Published now");
		});

		it("are not read while a publish is running", async () => {
			await seedListing("en-US", { title: "New title" });
			let reads = 0;
			duringPublish(async () => {
				reads = asc.reads;
				await overview();
				reads = asc.reads - reads;
				await expect(
					ListingsService.syncFromStore(appId),
				).rejects.toMatchObject({ code: 409 });
			});

			await ListingsService.publish(appId);

			expect(reads).toBe(0);
		});

		it("move an unsent text to the listing when its language was removed", async () => {
			await seedListing("en-US", { title: "New title" });
			await seedVersionDraft("pl", { description: "Nowy opis" });
			asc.versionLocales = ["en-US"];

			const { listings: pending } = await overview();

			expect(pending.changes).toMatchObject([
				{ fields: ["title"], language: "en-US" },
				{ fields: ["fullDesc"], isLeftover: true, language: "pl" },
			]);
			expect((await listing("pl", "draft")).fullDesc).toBe("Nowy opis");
		});

		it("are read right after the vault was unlocked", async () => {
			const isOurStore = eq(stores.id, storeIds.at(-1) as string);
			const [{ credentials }] = await db
				.select()
				.from(stores)
				.where(isOurStore);
			const setCredentials = (value: string | null) =>
				db.update(stores).set({ credentials: value }).where(isOurStore);
			await setCredentials("vault:locked");
			vaultSession.lock(getTestWorkspaceId());
			try {
				await overview();
			} finally {
				vaultSession.unlock(getTestWorkspaceId(), TEST_VAULT_DEK);
			}
			expect(asc.reads).toBe(0);

			await setCredentials(credentials);
			await overview();
			expect(asc.reads).toBe(4);
		});

		it("are read from Google Play only when there are none yet, because that ends a running upload", async () => {
			await db
				.update(stores)
				.set({ type: "google_play" })
				.where(eq(stores.id, storeIds.at(-1) as string));
			let reads = 0;
			const resolver = spyOn(
				providerResolver,
				"resolveProviderForApp",
			).mockReturnValue({
				fetchCategories: async () => ({}),
				fetchListings: async () => {
					reads++;
					return [{ language: "en-US", title: "Play title" }];
				},
			} as never);
			try {
				await overview();
				await overview();
			} finally {
				resolver.mockRestore();
			}

			expect(reads).toBe(1);
			expect((await listing("en-US", "remote")).title).toBe("Play title");
		});
	});

	describe("a language that comes and goes", () => {
		it("takes its unsent texts with it when it is removed here", async () => {
			await seedListing("en-US", { title: "New title" });
			await seedVersionDraft("pl", { description: "Nowy opis" });

			await PublishingService.deleteVersionLocalization(
				appId,
				"version-loc-pl",
			);

			expect(
				(await PublishingService.getOverview(appId)).listings.changes,
			).toMatchObject([{ fields: ["title"], language: "en-US" }]);
			expect(
				await PublishingService.publishAll(appId, { submitForReview: true }),
			).toMatchObject({
				report: [{ ref: "en-US", status: "published" }],
				submittedForReview: true,
			});
		});

		it("keeps its texts here when the store refuses to remove it", async () => {
			await seedVersionDraft("pl", { description: "Nowy opis" });
			spyOn(
				await ascClient.createAppStoreClient({}),
				"remove",
			).mockRejectedValue(appleRefusal("The version is in review"));

			await expect(
				PublishingService.deleteVersionLocalization(appId, "version-loc-pl"),
			).rejects.toMatchObject({ response: { code: "STORE_API_ERROR" } });

			expect((await versionDraft("pl")).description).toBe("Nowy opis");
		});

		it("leaves the text of the version editor when it is removed in the store", async () => {
			await seedListing("pl", { fullDesc: "Waits in the listing" });
			await seedVersionDraft("pl", { description: "Waits in the version" });
			asc.versionLocales = ["en-US"];

			await PublishingService.getOverview(appId);

			expect(await listing("pl", "draft")).toMatchObject({
				fullDesc: "Waits in the version",
				leftoverFields: ["fullDesc"],
			});
		});

		it("is sent under its new id when it was removed and added again", async () => {
			await seedVersionDraft("pl", { description: "Nowy opis" });
			await db
				.update(versionLocalizations)
				.set({ externalId: "version-loc-before" })
				.where(eq(versionLocalizations.appId, appId));
			await PublishingService.syncVersions(appId);

			await PublishingService.publishVersionLocalizations(appId, VERSION);

			expect(asc.updates).toEqual([
				{ attributes: { description: "Nowy opis" }, id: "version-loc-pl" },
			]);
		});

		it("is published although its draft was thrown out on the way", async () => {
			await ListingsService.updateDraft(appId, "pl", { title: "Nowy" });
			await seedListing("en-US", { title: "New title" });
			asc.onUpdate = async () => {
				await db
					.delete(listings)
					.where(
						and(
							eq(listings.appId, appId),
							eq(listings.language, "pl"),
							eq(listings.source, "draft"),
						),
					);
			};

			const { report } = await PublishingService.publishAll(appId);

			expect(report.map(({ ref, status }) => [ref, status]).sort()).toEqual([
				["en-US", "published"],
				["pl", "published"],
			]);
			expect((await listing("pl", "remote")).title).toBe("Nowy");
			const entries = await db
				.select()
				.from(listingHistory)
				.where(eq(listingHistory.appId, appId));
			expect(entries.find(({ language }) => language === "pl")).toMatchObject({
				listingId: null,
				newValue: "Nowy",
			});
		});

		it("gets no translation of a text that was prepared for it", async () => {
			asc.titles.set(EDITABLE_INFO, "Store title");
			asc.versionTexts = { description: "Store description" };
			await PublishingService.syncVersions(appId);
			await ListingsService.updateDraft(appId, "de-DE", { title: "Meins" });
			const translate = spyOn(
				AIService,
				"translateLocalization",
			).mockResolvedValue({
				model: "test",
				translations: { description: "Beschreibung" },
			});
			try {
				expect(
					await PublishingService.addVersionLocalizationWithTranslation(
						appId,
						VERSION,
						"de-DE",
						"en-US",
						getTestWorkspaceId(),
					),
				).toMatchObject({ translated: true });
				expect(translate.mock.calls[0][4]).toEqual({
					description: "Store description",
				});
			} finally {
				translate.mockRestore();
			}
			expect((await listing("de-DE", "draft")).title).toBe("Meins");
			expect((await versionDraft("de-DE")).description).toBe("Beschreibung");
		});
	});

	it("refuses a second publish until the first one is done", async () => {
		await seedListing("en-US", { title: "New title" });
		const second: unknown[] = [];
		duringPublish(async () => {
			for (const publish of [
				() => ListingsService.publish(appId),
				() => PublishingService.publishAll(appId),
				() => PublishingService.publishAllDirtyLocalizations(appId),
			])
				second.push(await publish().catch((err: unknown) => err));
			await seedVersion();
			second.push(
				await PublishingService.publishVersionLocalizations(
					appId,
					VERSION,
				).catch((err: unknown) => err),
			);
		});

		await PublishingService.publishAll(appId);

		expect(second).toHaveLength(4);
		for (const answer of second)
			expect(answer).toMatchObject({
				code: 409,
				response: { code: "PUBLISH_RUNNING" },
			});
		expect((await PublishingService.publishAll(appId)).report).toEqual([]);
	});

	it("counts no language for which nothing was sent", async () => {
		await seedListing("en-US", {});

		expect(await ListingsService.publish(appId)).toEqual({ published: 0 });
		expect((await listing("en-US", "draft")).isDirty).toBe(false);
	});

	describe("listing texts from before 0.30.5", () => {
		const OLDER = "Saved in September";
		const push = (body: Record<string, unknown> = {}) =>
			app.handle(
				authRequest(`http://localhost/api/apps/${appId}/publishing/publish`, {
					body: JSON.stringify(body),
					headers: { "Content-Type": "application/json" },
					method: "POST",
				}),
			);
		const descriptions = () =>
			asc.updates.map((u) => u.attributes?.description).filter(Boolean);
		const pending = async () =>
			(await PublishingService.getOverview(appId)).listings.changes.map(
				({ diffs: _diffs, ...change }) => change,
			);
		const older = { fields: ["fullDesc"], isLeftover: true, language: "en-US" };

		beforeEach(async () => {
			await seedListing("en-US", { fullDesc: OLDER });
			await db
				.update(listings)
				.set({ leftoverFields: ["fullDesc"] })
				.where(and(eq(listings.appId, appId), eq(listings.source, "draft")));
			await seedVersionText("en-US", {
				description: "Old description",
				title: "Old title",
			});
		});

		describe("next to an edit in the version editor", () => {
			beforeEach(async () => {
				await editVersion("en-US", { whatsNew: "December notes" });
			});

			it("are left out of Push to App Store", async () => {
				const { body, status } = await post("publishing/publish-localizations");

				// The edit waits in both editors and goes to the store once.
				expect({ body, status }).toEqual({
					body: { errors: [], published: 2 },
					status: 200,
				});
				expect(asc.updates.map((u) => u.attributes)).toEqual([
					{ whatsNew: "December notes" },
				]);
				expect(await pending()).toEqual([older]);
			});

			it("are left out of a publish on request, which then submits nothing", async () => {
				const res = await push({ skipLeftovers: true, submitForReview: true });

				expect(await res.json()).toMatchObject({
					leftovers: ["en-US"],
					report: [
						{ kind: "listing", ref: "en-US", status: "published" },
						{ kind: "localization", ref: "en-US", status: "published" },
					],
					submitError: expect.stringContaining("en-US"),
					submittedForReview: false,
				});
				expect(descriptions()).toEqual([]);
				expect(asc.submitted).toEqual([]);
			});

			it("go out with the publish of the Publish page", async () => {
				const res = await push();

				expect(await res.json()).not.toHaveProperty("leftovers");
				expect(descriptions()).toEqual([OLDER]);
				// The next edit is a new one.
				await ListingsService.updateDraft(appId, "en-US", { fullDesc: "New" });
				await post("publishing/publish-localizations");
				expect(descriptions()).toEqual([OLDER, "New"]);
			});

			it("are not named when the version editor sent the same text", async () => {
				await editVersion("en-US", { description: "Newer" });

				const res = await push({ skipLeftovers: true });

				expect(await res.json()).not.toHaveProperty("leftovers");
				expect(descriptions()).toEqual(["Newer"]);
			});
		});

		it("stay behind when a newer text of the same language goes out", async () => {
			await saveListing({ title: "New title" });
			expect(await pending()).toEqual([
				{ fields: ["title"], language: "en-US" },
				older,
			]);

			const res = await push({ skipLeftovers: true });

			expect(await res.json()).toMatchObject({
				leftovers: ["en-US"],
				report: [{ kind: "listing", ref: "en-US", status: "published" }],
			});
			expect(asc.updates.map((u) => u.attributes)).toEqual([
				{ name: "New title" },
			]);
			expect(await pending()).toEqual([older]);
		});

		it("are not listed when the version editor sends the same text", async () => {
			await editVersion("en-US", { whatsNew: "December notes" });
			await db
				.update(versionLocalizations)
				.set({ description: OLDER })
				.where(
					and(
						eq(versionLocalizations.appId, appId),
						eq(versionLocalizations.source, "draft"),
					),
				);

			expect(await pending()).toEqual([
				{ fields: ["whatsNew"], language: "en-US" },
				{ fields: ["description"], language: "en-US" },
			]);
		});

		it("are new texts once they were edited", async () => {
			await saveListing({ fullDesc: "Written today" });

			expect(await pending()).toEqual([
				{ fields: ["fullDesc"], language: "en-US" },
			]);
		});

		it("are older texts again when throwing them out is taken back", async () => {
			await editVersion("en-US", { description: "Only copy" });
			// As two drafts from before that disagree.
			await db
				.update(listings)
				.set({ fullDesc: OLDER, leftoverFields: ["fullDesc"] })
				.where(and(eq(listings.appId, appId), eq(listings.source, "draft")));
			await saveListing({ fullDesc: "Old description", title: "New title" });
			expect((await listing("en-US", "draft")).leftoverFields).toEqual([]);

			await saveListing({
				fullDesc: OLDER,
				undo: { leftoverFields: ["fullDesc"] },
			});

			expect(await pending()).toContainEqual(older);
			expect((await versionDraft("en-US")).description).toBe("Only copy");
			await push({ skipLeftovers: true });
			expect(descriptions()).toEqual(["Only copy"]);
		});

		it("hold back all of a language the store does not have, until it is edited", async () => {
			await db.insert(listings).values({
				appId,
				isDirty: true,
				keywords: "",
				language: "de-DE",
				leftoverFields: ["title"],
				source: "draft",
				title: "Alter Titel",
			});
			const german = async () =>
				(await ListingsService.pendingDrafts(appId, { skipLeftovers: true }))
					.filter(({ draft }) => draft.language === "de-DE")
					.map(({ changedFields }) => changedFields);
			expect(await german()).toEqual([]);

			await ListingsService.updateDraft(appId, "de-DE", { keywords: "neu" });

			expect(await german()).toEqual([
				{ keywords: "neu", title: "Alter Titel" },
			]);
		});
	});

	it("marks a release for a language the store took in part", async () => {
		await seedListing("en-US", { fullDesc: "New", title: "Taken" });
		await seedListing("pl", { fullDesc: "Nowy opis" });
		asc.refuse.set(`${EDITABLE_INFO}-en-US`, appleRefusal(NAME_REFUSAL));

		await PublishingService.publishAll(appId);

		expect(await publishEvents()).toEqual([
			{ label: "Listing published (pl, en-US)" },
		]);
	});

	it("compares both drafts with what the other one has sent", async () => {
		await seedListing("en-US", { fullDesc: "From the listing" });
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { keywords: "new,words" });

		await PublishingService.publishAll(appId);
		expect(await editorText("en-US")).toMatchObject({
			description: "From the listing",
			keywords: "new,words",
		});

		await editVersion("en-US", { description: "From the version" });
		await PublishingService.publishAll(appId);
		await ListingsService.updateDraft(appId, "en-US", {
			fullDesc: "From the listing",
		});
		asc.updates.length = 0;
		await PublishingService.publishAll(appId);

		expect(asc.updates).toEqual([
			{
				attributes: { description: "From the listing" },
				id: "version-loc-en-US",
			},
		]);
	});

	it("does not take a text that was typed and removed again for an edit", async () => {
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { promotionalText: "x" });
		await editVersion("en-US", { promotionalText: "" });
		asc.versionTexts = {
			description: "Old description",
			promotionalText: "Set in the store",
		};
		await PublishingService.syncVersions(appId);
		await editVersion("en-US", { description: "New description" });

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		expect(asc.updates).toEqual([
			{
				attributes: { description: "New description" },
				id: "version-loc-en-US",
			},
		]);
	});

	it("follows the store again once a copyright is no unsent edit", async () => {
		await seedVersion({ copyright: "", copyrightDirty: true });
		await PublishingService.syncVersions(appId);
		asc.versionCopyright = "2026 Store";
		await PublishingService.syncVersions(appId);

		expect(await seedVersion()).toMatchObject({
			copyright: "2026 Store",
			copyrightDirty: false,
		});

		await seedVersion({ copyright: "2026 Mine", copyrightDirty: true });
		asc.versions[0].attributes.appStoreState = "READY_FOR_SALE";
		await PublishingService.syncVersions(appId);
		expect((await seedVersion()).copyright).toBe("2026 Store");
	});

	it("lists an unsent copyright as a pending change", async () => {
		await seedVersion({ copyright: "2026 Mine", copyrightDirty: true });

		const { hasPendingChanges, listings: pending } =
			await PublishingService.getOverview(appId);

		expect(hasPendingChanges).toBe(true);
		expect(pending.changes).toEqual([
			{
				diffs: [
					{
						field: "copyright",
						newValue: "2026 Mine",
						oldValue: null,
						source: "version",
					},
				],
				fields: ["copyright"],
				language: "copyright",
			},
		]);
	});

	it("takes a first text back by sending an empty one", async () => {
		await seedListing("en-US", {});
		await ListingsService.syncFromStore(appId);
		await ListingsService.updateDraft(appId, "en-US", {
			promoText: "First promo",
		});
		await ListingsService.publish(appId);
		const [entry] = await history();
		await HistoryService.rollback(appId, entry.id);
		asc.updates.length = 0;

		await ListingsService.publish(appId);

		expect(asc.updates).toEqual([
			{ attributes: { promotionalText: "" }, id: "version-loc-en-US" },
		]);
	});

	it("does not empty a text whose earlier version it never read", async () => {
		await ListingsService.updateDraft(appId, "pl", { shortDesc: "First" });
		await ListingsService.publish(appId);
		await ListingsService.updateDraft(appId, "pl", { shortDesc: "Second" });
		await ListingsService.publish(appId);
		const [first, second] = await history();
		expect([first.oldValue, second.oldValue]).toEqual([null, "First"]);
		expect(await ListingsService.getDraftDiffs(appId)).toEqual([]);

		await expect(
			HistoryService.rollback(appId, first.id),
		).rejects.toMatchObject({ response: { code: "BAD_REQUEST" } });
		await HistoryService.rollback(appId, second.id);
		asc.updates.length = 0;
		await ListingsService.publish(appId);

		expect(asc.updates).toEqual([
			{ attributes: { subtitle: "First" }, id: `${EDITABLE_INFO}-pl` },
		]);
	});

	it("does not take back a field that a link import could not read", async () => {
		await db.insert(listings).values({
			appId,
			language: "en-US",
			source: "remote",
			syncedAt: new Date(),
			title: "Old title",
		});
		await ListingsService.updateDraft(appId, "en-US", { keywords: "new" });
		await ListingsService.publish(appId);
		const [entry] = await history();

		expect(entry.oldValue).toBeNull();
		await expect(
			HistoryService.rollback(appId, entry.id),
		).rejects.toMatchObject({ response: { code: "BAD_REQUEST" } });
	});

	it("publishes a new language although its store text was saved in the meantime", async () => {
		await ListingsService.updateDraft(appId, "pl", { shortDesc: "Nowy" });
		duringPublish(() =>
			db.insert(listings).values({ appId, language: "pl", source: "remote" }),
		);

		expect(await ListingsService.publish(appId)).toEqual({ published: 1 });

		expect((await listing("pl", "remote")).shortDesc).toBe("Nowy");
		expect((await listing("pl", "draft")).isDirty).toBe(false);
	});

	it("fills a draft that is older than the first sync with the store text", async () => {
		await ListingsService.updateDraft(appId, "en-US", {});
		await ListingsService.updateDraft(appId, "en-US", { keywords: "mine" });
		asc.versionTexts = {
			description: "Store description",
			keywords: "store,words",
		};

		await ListingsService.syncFromStore(appId);

		expect(await listing("en-US", "draft")).toMatchObject({
			fullDesc: "Store description",
			isDirty: true,
			keywords: "mine",
		});
		await ListingsService.publish(appId);
		expect(asc.updates).toEqual([
			{ attributes: { keywords: "mine" }, id: "version-loc-en-US" },
		]);
		expect((await history()).map((h) => h.field)).toEqual(["keywords"]);
	});

	it("sends the same What's New again for the next version", async () => {
		asc.versionTexts = { whatsNew: "Bug fixes" };
		await ListingsService.syncFromStore(appId);
		asc.versionTexts = {};
		await ListingsService.syncFromStore(appId);
		await ListingsService.updateDraft(appId, "en-US", {
			whatsNew: "Bug fixes",
		});

		await ListingsService.publish(appId);

		expect(asc.updates).toEqual([
			{ attributes: { whatsNew: "Bug fixes" }, id: "version-loc-en-US" },
		]);
	});

	it("keeps the text of the version on sale away from the one being prepared", async () => {
		await seedListing("en-US", {});
		await seedVersionDraft("en-US", { description: "For the version on sale" });
		await db
			.update(appVersions)
			.set({ isEditable: false, state: "READY_FOR_SALE" })
			.where(eq(appVersions.appId, appId));

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		expect(asc.updates).toHaveLength(1);
		expect((await listing("en-US", "remote")).fullDesc).toBe("Old description");
	});

	it("counts only what the push would send as pending", async () => {
		await seedListing("en-US", { fullDesc: "From the listing" });
		await seedVersionText("en-US", { description: "Old description" });
		await ListingsService.updateDraft(appId, "en-US", { promoText: "" });
		await editVersion("en-US", { description: "From the version" });
		expect(
			(await PublishingService.getOverview(appId)).listings.changes.map(
				({ fields, language }) => ({ fields, language }),
			),
		).toEqual([{ fields: ["fullDesc"], language: "en-US" }]);

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		// Nothing is left to remind anybody of.
		expect((await listing("en-US", "draft")).isDirty).toBe(false);
		expect((await PublishingService.getOverview(appId)).hasPendingChanges).toBe(
			false,
		);
	});

	it("keeps a listing text taken back while the version was being sent", async () => {
		await seedListing("en-US", { title: "Waiting title" });
		await seedVersionText("en-US", { description: "Old description" });
		await editVersion("en-US", { description: "From the version" });
		asc.onUpdate = async () => {
			await ListingsService.updateDraft(appId, "en-US", {
				fullDesc: "Old description",
			});
		};

		await PublishingService.publishVersionLocalizations(appId, VERSION);

		expect(await listing("en-US", "draft")).toMatchObject({
			fullDesc: "Old description",
			isDirty: true,
		});
	});

	it("takes the copyright a page saves unchanged for no edit, and counts a new one", async () => {
		await seedVersion({ copyright: "2025 Store", copyrightDirty: false });
		asc.down = new Error("offline");

		await PublishingService.updateVersionCopyright(
			appId,
			VERSION,
			"2025 Store",
		);
		expect((await seedVersion()).copyrightDirty).toBe(false);

		await PublishingService.updateVersionCopyright(appId, VERSION, "2026 Mine");
		expect((await seedVersion()).copyrightDirty).toBe(true);
		asc.down = null;
		expect(
			await PublishingService.publishVersionLocalizations(appId, VERSION),
		).toEqual({ published: 1 });
	});

	it("starts an edit of a sent listing draft from the text in the store", async () => {
		await seedListing("en-US", { title: "Sent long ago" });
		await db
			.update(listings)
			.set({ isDirty: false })
			.where(eq(listings.appId, appId));

		await ListingsService.updateDraft(appId, "en-US", { keywords: "new" });
		await ListingsService.publish(appId);

		expect(asc.updates).toEqual([
			{ attributes: { keywords: "new" }, id: "version-loc-en-US" },
		]);
	});

	it("copies the text the editor shows, not one that was sent before", async () => {
		await seedVersionDraft("en-US", { description: "Sent long ago" });
		await seedVersionText("pl", { description: "Stary opis" });
		await PublishingService.publishVersionLocalizations(appId, VERSION);
		asc.versionTexts = { description: "Newer text from the store" };
		await PublishingService.syncVersions(appId);

		await PublishingService.copyScreenshots(
			appId,
			VERSION,
			"en-US",
			"pl",
			undefined,
			true,
		).catch(() => undefined);

		expect((await versionDraft("pl")).description).toBe(
			"Newer text from the store",
		);
	});

	describe("a copy of the texts to another language", () => {
		const copyToPolish = () =>
			PublishingService.copyScreenshots(
				appId,
				VERSION,
				"en-US",
				"pl",
				undefined,
				true,
			).catch(() => undefined);

		beforeEach(async () => {
			await seedListing("pl", {});
			await seedVersionText("pl", { description: "Stary opis" });
			await seedVersionText("en-US", {
				description: "Old description",
				keywords: "old,words",
			});
			await db.insert(listings).values({
				appId,
				fullDesc: "Old description",
				keywords: "old,words",
				language: "en-US",
				source: "remote",
			});
		});

		it("takes what waits in either editor", async () => {
			await ListingsService.updateDraft(appId, "en-US", {
				fullDesc: "Waits in the listing",
			});
			await editVersion("en-US", { keywords: "waits,in,the,version" });

			await copyToPolish();

			expect(await listing("pl", "draft")).toMatchObject({
				fullDesc: "Waits in the listing",
				keywords: "waits,in,the,version",
			});
			expect(await versionDraft("pl")).toMatchObject({
				description: "Waits in the listing",
				keywords: "waits,in,the,version",
			});
		});

		it("takes the store text where a push holds an older one back", async () => {
			await ListingsService.updateDraft(appId, "en-US", { fullDesc: "Older" });
			await db
				.update(listings)
				.set({ leftoverFields: ["fullDesc"] })
				.where(and(eq(listings.appId, appId), eq(listings.language, "en-US")));

			await copyToPolish();

			expect((await versionDraft("pl")).description).toBe("Old description");
			const translate = spyOn(
				AIService,
				"translateLocalization",
			).mockResolvedValue({ model: "test", translations: {} });
			try {
				await ListingsService.translateFromLanguage(
					getTestWorkspaceId(),
					appId,
					"en-US",
				);
				expect(translate.mock.calls[0][4]).toEqual({
					description: "Old description",
					keywords: "old,words",
				});
			} finally {
				translate.mockRestore();
			}
		});

		it("empties nothing where the source has no text", async () => {
			const isText = (language: string) =>
				and(
					eq(versionLocalizations.appId, appId),
					eq(versionLocalizations.language, language),
				);
			await db
				.update(versionLocalizations)
				.set({ keywords: "", subtitle: "" })
				.where(isText("en-US"));
			await db
				.update(versionLocalizations)
				.set({ keywords: "nasze,slowa", subtitle: "Nasz podtytul" })
				.where(isText("pl"));

			await copyToPolish();

			expect(await versionDraft("pl")).toMatchObject({
				description: "Old description",
				keywords: "nasze,slowa",
				subtitle: "Nasz podtytul",
			});
			expect((await listing("pl", "draft")).shortDesc).not.toBe("");
		});

		it("takes the later of two edits", async () => {
			await editVersion("en-US", { description: "Older" });
			await ListingsService.updateDraft(appId, "en-US", { fullDesc: "Newer" });

			await copyToPolish();

			expect((await listing("pl", "draft")).fullDesc).toBe("Newer");
			expect((await versionDraft("pl")).description).toBe("Newer");
		});
	});

	it("records a text of a new language once, however often the rest is refused", async () => {
		await db.insert(listings).values({
			appId,
			fullDesc: "Opis",
			isDirty: true,
			language: "pl",
			source: "draft",
			title: "Zajety",
		});
		asc.refuse.set(`${EDITABLE_INFO}-pl`, appleRefusal(NAME_REFUSAL));
		await ListingsService.publishDrafts(appId);
		await ListingsService.publishDrafts(appId);
		asc.refuse.clear();
		await ListingsService.publishDrafts(appId);

		expect((await history()).map((h) => h.field).sort()).toEqual([
			"fullDesc",
			"title",
		]);
		expect(asc.updates.map((u) => u.id)).toEqual([
			"version-loc-pl",
			`${EDITABLE_INFO}-pl`,
		]);
	});

	it("goes on with the other languages when Apple fails on single ones", async () => {
		const languages = ["de-DE", "en-US", "fr-FR", "it", "pl"];
		asc.versionLocales = languages;
		for (const language of languages)
			await seedVersionDraft(language, {
				description: "New",
				title: "New",
			});
		const broken = appleRefusal("An unexpected error occurred", "500");
		asc.refuse.set("version-loc-de-DE", broken);
		asc.refuse.set("version-loc-en-US", broken);
		asc.infoLocales = languages;

		const result = await PublishingService.publishVersionLocalizations(
			appId,
			VERSION,
		);

		expect(result.published).toBe(3);
	});

	it("goes on when only the names fail and the texts are saved", async () => {
		const languages = ["de-DE", "en-US", "fr-FR", "it"];
		asc.versionLocales = languages;
		asc.infoLocales = languages;
		for (const language of languages) {
			await seedListing(language, { fullDesc: "New", title: "New" });
			asc.refuse.set(
				`${EDITABLE_INFO}-${language}`,
				appleRefusal("Too many requests", "429"),
			);
		}

		await ListingsService.publishDrafts(appId);

		expect(asc.updates.map((u) => u.id)).toHaveLength(languages.length);
	});

	it("accepts every text of a demo connection", async () => {
		await seedVersionDraft("en-US", { description: "New", title: "New" });
		await db
			.update(stores)
			.set({ credentials: encrypt(JSON.stringify({ mock: true })) })
			.where(eq(stores.id, storeIds.at(-1) as string));

		const { body, status } = await post("publishing/publish-localizations");

		expect(status).toBe(200);
		expect(body).toMatchObject({ errors: [], published: 1 });
		expect(asc.updates).toEqual([]);
	});

	it("asks for the passphrase when the vault is locked", async () => {
		await seedVersionDraft("en-US", { description: "New" });
		await db
			.update(stores)
			.set({ credentials: "vault:locked" })
			.where(eq(stores.id, storeIds.at(-1) as string));
		vaultSession.lock(getTestWorkspaceId());
		try {
			for (const path of [
				"publishing/publish-localizations",
				`publishing/versions/${VERSION}/publish-localizations`,
			])
				expect((await post(path)).status).toBe(423);
		} finally {
			vaultSession.unlock(getTestWorkspaceId(), TEST_VAULT_DEK);
		}
	});

	it("answers a copy with the reasons when only the text was copied", async () => {
		await seedVersionDraft("en-US", {});
		await seedVersionText("pl", { description: "Stary opis" });

		const res = await app.handle(
			authRequest(
				`http://localhost/api/apps/${appId}/publishing/screenshots/copy`,
				{
					body: JSON.stringify({
						copyLocalizations: true,
						sourceLanguage: "en-US",
						targetLanguage: "pl",
						versionId: VERSION,
					}),
					headers: { "Content-Type": "application/json" },
					method: "POST",
				},
			),
		);

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			copied: 0,
			results: [
				{ copied: 0, error: expect.stringContaining("No screenshots") },
			],
		});
		expect((await versionDraft("pl")).description).toBe("Old description");
	});
});

describe("App Store Connect errors", () => {
	const withBody = (...errors: Record<string, unknown>[]) =>
		Object.assign(new Error("raw body"), { data: { errors } });

	it("names every refused field", () => {
		expect(
			extractAscError(
				withBody(
					{ detail: "Too long", source: { pointer: "/data/attributes/name" } },
					{ code: "ENTITY_ERROR.ATTRIBUTE.REQUIRED", title: "Missing" },
					{ code: "STATE_ERROR" },
				),
			),
		).toBe("Too long (/data/attributes/name); Missing; STATE_ERROR");
	});

	it("tells an outage from an answer", () => {
		const network = Object.assign(new TypeError("reset"), {
			code: "ECONNRESET",
		});
		const signing = Object.assign(new Error("bad key"), {
			code: "ERR_OSSL_ASN1_DECODE_ERROR",
		});
		expect(isAscOutage(withBody({ status: "429" }))).toBe(true);
		expect(isAscOutage(withBody({ status: "503" }))).toBe(true);
		expect(isAscOutage(network)).toBe(true);
		expect(isAscOutage(withBody({ status: "503" }), { write: true })).toBe(
			false,
		);
		expect(isAscOutage(withBody({ status: "429" }), { write: true })).toBe(
			true,
		);
		expect(isAscOutage(withBody({ status: "409" }))).toBe(false);
		expect(isAscOutage(signing)).toBe(false);
		expect(isAscOutage(new Error("No localization found"))).toBe(false);
	});
});

describe("keepConnection", () => {
	it("lifts the idle timeout for the work only", async () => {
		const seen: (number | string)[] = [];
		const request = new Request("http://localhost/");
		const server = {
			timeout: (_request: Request, seconds: number) => seen.push(seconds),
		} as unknown as Parameters<typeof keepConnection>[0]["server"];

		await keepConnection({ request, server }, async () => {
			seen.push("work");
		});
		await keepConnection({ request, server }, async () => {
			throw new Error("refused");
		}).catch(() => seen.push("failed"));

		expect(seen).toEqual([0, "work", 30, 0, 30, "failed"]);
	});
});
