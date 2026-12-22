import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { publishingController } from "@/modules/publishing";
import type { PendingTextDiff } from "@/modules/publishing/publishing.service";
import { db } from "@/utils/db";
import {
	apps,
	appVersions,
	listings,
	stores,
	versionLocalizations,
} from "@/utils/db/schema";
import { errorHandler } from "@/utils/errors/errorHandler";
import {
	authGuard,
	authRequest,
	authRequestB,
	cleanupStores,
	getTestWorkspaceId,
} from "./setup";

const app = new Elysia()
	.use(errorHandler)
	.use(authGuard)
	.group("/api", (a) => a.use(publishingController));

const storeIds: string[] = [];

afterAll(async () => {
	await cleanupStores(storeIds);
});

/** An app without a store connection, as a link import or a local app is. */
async function seedApp(type: "app_store" | "google_play") {
	const [store] = await db
		.insert(stores)
		.values({
			connectionMode: "public",
			name: `${type} (public)`,
			status: "connected",
			type,
			workspaceId: getTestWorkspaceId(),
		})
		.returning();
	storeIds.push(store.id);
	const [row] = await db
		.insert(apps)
		.values({
			bundleId: "com.example.pending",
			externalId: "com.example.pending",
			name: "Pending",
			platform: type === "app_store" ? "ios" : "android",
			storeId: store.id,
		})
		.returning();
	return row.id;
}

type ListingTexts = Partial<typeof listings.$inferInsert>;

async function seedListing(
	appId: string,
	language: string,
	texts: { draft?: ListingTexts; remote?: ListingTexts },
) {
	for (const source of ["draft", "remote"] as const) {
		const row = texts[source];
		if (!row) continue;
		await db
			.insert(listings)
			.values({ ...row, appId, isDirty: source === "draft", language, source });
	}
}

interface Overview {
	hasPendingChanges: boolean;
	listings: {
		changes: { diffs: PendingTextDiff[]; fields: string[]; language: string }[];
		count: number;
	};
	version: { isEditable: boolean; versionString: string } | null;
}

async function overviewOf(appId: string, request = authRequest) {
	const res = await app.handle(
		request(`http://localhost/api/apps/${appId}/publishing/overview`),
	);
	return { overview: (await res.json()) as Overview, status: res.status };
}

describe("pending text changes in the publishing overview", () => {
	it("gives the old and the new text of a listing draft", async () => {
		const appId = await seedApp("google_play");
		await seedListing(appId, "en-US", {
			draft: { fullDesc: "", title: "New", videoUrl: "https://example.com/v" },
			remote: { fullDesc: "Old text", title: "Old" },
		});

		const { overview, status } = await overviewOf(appId);
		expect(status).toBe(200);
		expect(overview.hasPendingChanges).toBe(true);
		const [change] = overview.listings.changes;
		expect(change.language).toBe("en-US");
		expect([...change.fields].sort()).toEqual([
			"fullDesc",
			"title",
			"videoUrl",
		]);
		const byField = new Map(change.diffs.map((diff) => [diff.field, diff]));
		expect(byField.size).toBe(3);
		expect(byField.get("title")).toEqual({
			field: "title",
			newValue: "New",
			oldValue: "Old",
			source: "listing",
		});
		expect(byField.get("fullDesc")).toMatchObject({
			newValue: "",
			oldValue: "Old text",
		});
		expect(byField.get("videoUrl")).toMatchObject({ oldValue: null });
	});

	it("leaves out what a publish does not send", async () => {
		const play = await seedApp("google_play");
		await seedListing(play, "de-DE", {
			// No draft text for the description, and an empty one where the store
			// never had any
			draft: { shortDesc: "", title: "Neu" },
			remote: { fullDesc: "Beschreibung", title: "Alt" },
		});
		const { overview } = await overviewOf(play);
		expect(overview.listings.changes[0]).toMatchObject({
			diffs: [{ field: "title" }],
			fields: ["title"],
		});

		const ios = await seedApp("app_store");
		await seedListing(ios, "en-US", {
			draft: { title: "Same", videoUrl: "https://example.com/v" },
			remote: { title: "Same" },
		});
		const { overview: iosOverview } = await overviewOf(ios);
		expect(iosOverview.listings.changes).toEqual([]);
		expect(iosOverview.hasPendingChanges).toBe(false);
	});

	it("covers the App Store version editor next to the listing drafts", async () => {
		const appId = await seedApp("app_store");
		await seedListing(appId, "en-US", {
			draft: { keywords: "new,words" },
		});
		const [version] = await db
			.insert(appVersions)
			.values({
				appId,
				externalId: "version-1",
				isEditable: true,
				state: "PREPARE_FOR_SUBMISSION",
				versionString: "2.0",
			})
			.returning();
		const row = {
			appId,
			externalId: "localization-1",
			language: "en-US",
			versionId: version.id,
		};
		await db.insert(versionLocalizations).values([
			{ ...row, description: "Old", keywords: "k", source: "remote" },
			{
				...row,
				description: "New",
				isDirty: true,
				keywords: "k",
				source: "draft",
			},
		]);

		const { overview } = await overviewOf(appId);
		expect(overview.listings.changes).toEqual([
			{
				diffs: [
					{
						field: "keywords",
						newValue: "new,words",
						oldValue: null,
						source: "listing",
					},
				],
				fields: ["keywords"],
				language: "en-US",
			},
			{
				diffs: [
					{
						field: "description",
						newValue: "New",
						oldValue: "Old",
						source: "version",
					},
				],
				fields: ["description"],
				language: "en-US",
			},
		]);
	});

	it("names the version that can be changed, else the newest one", async () => {
		const released = await seedApp("app_store");
		await db.insert(appVersions).values(
			["2.9.0", "2.10.0", "1.0"].map((versionString) => ({
				appId: released,
				externalId: `version-${versionString}`,
				isEditable: false,
				state: "READY_FOR_SALE",
				versionString,
			})),
		);
		expect((await overviewOf(released)).overview.version).toMatchObject({
			isEditable: false,
			versionString: "2.10.0",
		});

		const appId = await seedApp("app_store");
		await db.insert(appVersions).values([
			{
				appId,
				externalId: "version-live",
				isEditable: false,
				state: "READY_FOR_SALE",
				versionString: "1.0",
			},
			{
				appId,
				externalId: "version-next",
				isEditable: true,
				state: "PREPARE_FOR_SUBMISSION",
				versionString: "1.1",
			},
		]);
		const { overview } = await overviewOf(appId);
		expect(overview.version).toMatchObject({
			isEditable: true,
			versionString: "1.1",
		});
	});

	it("is not readable from another workspace", async () => {
		const appId = await seedApp("google_play");
		expect((await overviewOf(appId, authRequestB)).status).toBe(404);
	});
});
