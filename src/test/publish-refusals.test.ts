import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import type { ApiResource } from "node-app-store-connect-api";
import { ListingsService } from "@/modules/listings/listings.service";
import { PublishingService } from "@/modules/publishing/publishing.service";
import * as ascClient from "@/providers/app-store/client";
import { authRequest, cleanupStores, getTestWorkspaceId } from "@/test/setup";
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
		create: async (options: { type: string }) => {
			const refusal = state.refuse.get(options.type);
			if (refusal) throw refusal;
			state.submitted.push(options.type);
			return resource(options.type, "created-1", {});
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
					data: ["en-US", "pl"].map((locale) =>
						resource("appInfoLocalizations", `${info[1]}-${locale}`, {
							locale,
							name: state.titles.get(info[1]),
						}),
					),
				};
			}
			if (/^appStoreVersions\/.+\/appStoreVersionLocalizations$/.test(path)) {
				return {
					data: state.versionLocales.map((locale) =>
						resource("appStoreVersionLocalizations", `version-loc-${locale}`, {
							...state.versionTexts,
							locale,
						}),
					),
				};
			}
			return { data: [] };
		},
		update: async (
			target: { id: string },
			options: { attributes?: Record<string, unknown> },
		) => {
			const refusal = state.down ?? state.refuse.get(target.id);
			if (refusal) throw refusal;
			state.updates.push({ attributes: options.attributes, id: target.id });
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
	const app = createTestApp();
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
		expect(result.report[0].error).toContain(NAME_REFUSAL);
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
});
