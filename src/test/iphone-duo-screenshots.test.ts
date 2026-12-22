import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { Elysia } from "elysia";
import sharp from "sharp";
import { publishingController } from "@/modules/publishing";
import { AppStoreProvider } from "@/providers/app-store";
import {
	addDuoScreenshots,
	isDuoScreenshotId,
	isDuoScreenshotSetId,
	listDuoScreenshots,
	resolveDuoGroup,
} from "@/providers/app-store/asset-library";
import * as ascClient from "@/providers/app-store/client";
import {
	createFakeAppStoreConnect,
	DUO_GROUP_ID,
	DUO_MAX_COUNT,
	REF_DATA,
} from "@/test/fake-app-store-connect";
import {
	authGuard,
	authRequest,
	authRequestB,
	cleanupStores,
	getTestWorkspaceId,
} from "@/test/setup";
import { encrypt } from "@/utils/crypto";
import { db } from "@/utils/db";
import { apps, stores } from "@/utils/db/schema";

const APPLE_APP_ID = "1234567890";
const EN = "loc-en";
const PL = "loc-pl";
const OUTER = { height: 2034, width: 1398 };
const INNER = { height: 2853, width: 2007 };
const NO_WAIT = { intervalMs: 1, maxAttempts: 2 };

const originalFetch = globalThis.fetch;

function setUpStore() {
	const store = createFakeAppStoreConnect({
		appleAppId: APPLE_APP_ID,
		localizations: { "en-US": EN, pl: PL },
	});
	globalThis.fetch = store.fetchStub;
	return store;
}

async function png(size: { height: number; width: number }): Promise<Buffer> {
	return sharp({
		create: { ...size, background: { b: 90, g: 60, r: 30 }, channels: 3 },
	})
		.png()
		.toBuffer();
}

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("iPhone Duo placement group", () => {
	it("takes the App Store group and its screenshot limit from Apple's reference data", () => {
		expect(resolveDuoGroup(REF_DATA)).toEqual({
			id: DUO_GROUP_ID,
			maxCount: DUO_MAX_COUNT,
		});
	});

	it("follows a renamed group id", () => {
		const renamed = JSON.parse(
			JSON.stringify(REF_DATA).replaceAll(
				`"${DUO_GROUP_ID}"`,
				'"IPHONE_DUO_V2"',
			),
		);
		expect(resolveDuoGroup(renamed)?.id).toBe("IPHONE_DUO_V2");
	});

	it("never falls back to the iMessage group", () => {
		const iMessageOnly = {
			...REF_DATA,
			placementProfileGroups: REF_DATA.placementProfileGroups?.filter(
				(group) => group.platform === "IMESSAGE_APP_STORE",
			),
		};
		expect(resolveDuoGroup(iMessageOnly)).toBeNull();
		expect(resolveDuoGroup({})).toBeNull();
	});

	it("tells its ids from App Store screenshot and set ids", () => {
		expect(isDuoScreenshotId("duo-pl-1")).toBe(true);
		expect(isDuoScreenshotId("duo-set-loc-en")).toBe(false);
		expect(isDuoScreenshotSetId("duo-set-loc-en")).toBe(true);
		const uuid = "0f6b8a3e-6d9e-4b61-9d8d-0c2f6d2b7a10";
		expect(isDuoScreenshotId(uuid)).toBe(false);
		expect(isDuoScreenshotSetId(uuid)).toBe(false);
	});
});

describe("adding iPhone Duo screenshots", () => {
	const files = (...names: string[]) =>
		Promise.all(
			names.map(async (fileName) => ({
				buffer: await png({ height: 20, width: 14 }),
				fileName,
			})),
		);

	it("uploads every file before the first one is placed, and commits without a checksum", async () => {
		const store = setUpStore();

		await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files("a.png", "b.png"),
			localizationId: EN,
		});

		const steps = store.calls.filter((call) => !call.startsWith("get "));
		expect(steps).toEqual([
			"create appAssetLibraryImages",
			"put img-1",
			"commit appAssetLibraryImages/img-1",
			"create appAssetLibraryImages",
			"put img-2",
			"commit appAssetLibraryImages/img-2",
			"create appAssetLibraryPlacements",
			"create appAssetLibraryPlacements",
		]);
		expect(store.commits).toEqual([{ uploaded: true }, { uploaded: true }]);
		expect(store.duoFiles(EN)).toEqual(["a.png", "b.png"]);
	});

	it("inserts at a position without losing the existing order", async () => {
		const store = setUpStore();
		const add = async (insertAt: number | undefined, ...names: string[]) =>
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files(...names),
				insertAt,
				localizationId: EN,
			});

		await add(undefined, "a.png", "b.png");
		await add(1, "x.png", "y.png");

		expect(store.duoFiles(EN)).toEqual(["a.png", "x.png", "y.png", "b.png"]);
	});

	it("leaves the listing and the library untouched when one upload fails", async () => {
		const store = setUpStore();
		store.faults.imageUpload = 2;

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png", "b.png", "c.png"),
				localizationId: EN,
			}),
		).rejects.toThrow("403");

		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("takes placed screenshots back when a later one is refused", async () => {
		const store = setUpStore();
		let placed = 0;
		store.faults.create = ({ type }) =>
			type === "appAssetLibraryPlacements" && ++placed === 2;

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png", "b.png"),
				localizationId: EN,
			}),
		).rejects.toThrow("refused");

		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("places an image Apple is still processing", async () => {
		const store = setUpStore();
		store.faults.imageState = "UPLOAD_COMPLETE";

		await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files("slow.png"),
			localizationId: EN,
			pollOptions: NO_WAIT,
		});

		expect(store.duoFiles(EN)).toEqual(["slow.png"]);
	});

	it("reports an image Apple rejects and removes it", async () => {
		const store = setUpStore();
		store.faults.imageState = "FAILED";

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("bad.png"),
				localizationId: EN,
				pollOptions: NO_WAIT,
			}),
		).rejects.toThrow("rejected by Apple");

		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("refuses more than the shared limit before anything is uploaded", async () => {
		const store = setUpStore();
		const names = Array.from({ length: DUO_MAX_COUNT }, (_, i) => `${i}.png`);
		await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files(...names),
			localizationId: EN,
		});
		const before = store.images.size;

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("one-too-many.png"),
				localizationId: EN,
			}),
		).rejects.toMatchObject({
			response: {
				code: "BAD_REQUEST",
				data: { info: expect.stringContaining("maximum is 10") },
			},
		});
		expect(store.images.size).toBe(before);
	});
});

describe("publishing endpoints with iPhone Duo", () => {
	const app = new Elysia()
		.use(authGuard)
		.group("/api", (api) => api.use(publishingController));
	const storeIds: string[] = [];
	let appId = "";
	let store: ReturnType<typeof setUpStore>;

	beforeAll(async () => {
		const credentials = {
			issuerId: "issuer",
			keyId: "key",
			privateKey: "not-used-by-the-fake",
		};
		const [row] = await db
			.insert(stores)
			.values({
				credentials: encrypt(JSON.stringify(credentials)),
				name: "Duo store",
				status: "connected",
				type: "app_store",
				workspaceId: getTestWorkspaceId(),
			})
			.returning();
		storeIds.push(row.id);
		const [appRow] = await db
			.insert(apps)
			.values({
				bundleId: "com.test.duo",
				externalId: APPLE_APP_ID,
				name: "Duo app",
				platform: "ios",
				storeId: row.id,
			})
			.returning();
		appId = appRow.id;
	});

	beforeEach(() => {
		store = setUpStore();
		spyOn(ascClient, "createAppStoreClient").mockResolvedValue(store.client);
	});

	afterEach(() => {
		(
			ascClient.createAppStoreClient as unknown as { mockRestore(): void }
		).mockRestore();
	});

	afterAll(() => cleanupStores(storeIds));

	const url = (path: string) =>
		`http://localhost/api/apps/${appId}/publishing/${path}`;

	const send = async (
		method: string,
		path: string,
		body?: FormData | Record<string, unknown>,
		request = authRequest,
	) => {
		const isForm = body instanceof FormData;
		const res = await app.handle(
			request(url(path), {
				body: isForm ? body : body && JSON.stringify(body),
				headers: isForm ? {} : { "Content-Type": "application/json" },
				method,
			}),
		);
		return { body: await res.json(), status: res.status };
	};

	const upload = async (
		displayType: string,
		size: { height: number; width: number },
		name: string,
	) => {
		const form = new FormData();
		form.append("displayType", displayType);
		form.append(
			"file",
			new File([new Uint8Array(await png(size))], name, { type: "image/png" }),
		);
		form.append("language", "en-US");
		form.append("versionId", store.versionId);
		return send("POST", "screenshots/upload", form);
	};

	interface ListedScreenshot {
		displayType: string;
		externalId: string;
		height: number;
		language: string;
		screenshotSetId: string;
		url: string;
		width: number;
	}

	const list = async () => {
		const { body } = await send(
			"GET",
			`versions/${store.versionId}/screenshots`,
		);
		return body as {
			screenshots: ListedScreenshot[];
			unavailableDisplayTypes: string[];
		};
	};

	it("lists both displays in one ordered set next to the other devices", async () => {
		await upload("APP_IPHONE_65", { height: 2778, width: 1284 }, "phone.png");
		const outer = await upload("APP_IPHONE_DUO", OUTER, "outer.jpg");
		const inner = await upload("APP_IPHONE_DUO", INNER, "inner.png");
		expect(outer).toMatchObject({ body: { uploaded: true }, status: 200 });

		const { screenshots, unavailableDisplayTypes } = await list();

		expect(unavailableDisplayTypes).toEqual([]);
		expect(screenshots.map((s) => [s.displayType, s.width, s.height])).toEqual([
			["APP_IPHONE_65", 1284, 2778],
			["APP_IPHONE_DUO", 1398, 2034],
			["APP_IPHONE_DUO", 2007, 2853],
		]);
		const duo = screenshots.slice(1);
		expect(duo.map((s) => s.externalId)).toEqual([
			outer.body.screenshotId,
			inner.body.screenshotId,
		]);
		expect(new Set(duo.map((s) => s.screenshotSetId)).size).toBe(1);
		expect(duo[0].url).toEndWith("/1398x2034bb.png");
		// The older sets are never asked to hold a Duo screenshot.
		expect(store.setTypes(EN)).toEqual(["APP_IPHONE_65"]);
	});

	it("rejects a wrong size without leaving anything behind", async () => {
		const wrong = { height: 2500, width: 1500 };

		const duo = await upload("APP_IPHONE_DUO", wrong, "wrong.png");
		expect(duo.status).toBe(422);
		expect(duo.body.data.supportedDimensions).toEqual([
			[1398, 2034],
			[2034, 1398],
			[2007, 2853],
			[2853, 2007],
		]);
		const phone = await upload("APP_IPHONE_65", wrong, "wrong.png");
		expect(phone.status).toBe(422);

		expect(store.images.size).toBe(0);
		expect(store.setTypes(EN)).toEqual([]);
	});

	it("passes Apple's reason on when the version cannot be edited", async () => {
		store.faults.create = ({ type }) => type === "appAssetLibraryPlacements";

		const { body, status } = await upload("APP_IPHONE_DUO", INNER, "in.png");

		expect(status).toBe(502);
		expect(body).toMatchObject({
			code: "STORE_API_ERROR",
			data: { info: "appAssetLibraryPlacements refused" },
		});
	});

	it("still lists the other devices when Apple does not answer for Duo", async () => {
		await upload("APP_IPHONE_65", { height: 2778, width: 1284 }, "phone.png");
		store.faults.read = (path) => path.endsWith("/placements");

		const { screenshots, unavailableDisplayTypes } = await list();

		expect(screenshots.map((s) => s.displayType)).toEqual(["APP_IPHONE_65"]);
		expect(unavailableDisplayTypes).toEqual(["APP_IPHONE_DUO"]);
	});

	it("reorders, deletes one and deletes all by the listed ids", async () => {
		for (const name of ["a.png", "b.png", "c.png"]) {
			await upload("APP_IPHONE_DUO", OUTER, name);
		}
		const [a, b, c] = (await list()).screenshots;

		// "a" was not on the caller's page: it keeps its place at the end.
		const reordered = await send("PATCH", "screenshots/reorder", {
			screenshotIds: [c.externalId, b.externalId],
			screenshotSetId: a.screenshotSetId,
		});
		expect(reordered.body).toEqual({ reordered: true });
		expect(store.duoFiles(EN)).toEqual(["c.png", "b.png", "a.png"]);

		await send("DELETE", `screenshots/${b.externalId}`);
		expect(store.duoFiles(EN)).toEqual(["c.png", "a.png"]);

		const cleared = await send(
			"DELETE",
			`screenshot-sets/${a.screenshotSetId}`,
		);
		expect(cleared.body).toEqual({ deleted: 2 });
		expect(store.duoFiles(EN)).toEqual([]);
		// Other languages or a live version may still use the images.
		expect(store.images.size).toBe(3);
	});

	it("copies Duo to another language without uploading again", async () => {
		await upload("APP_IPHONE_65", { height: 2778, width: 1284 }, "phone.png");
		await upload("APP_IPHONE_DUO", OUTER, "outer.png");
		await upload("APP_IPHONE_DUO", INNER, "inner.png");
		const copy = (displayType?: string) =>
			send("POST", "screenshots/copy", {
				displayType,
				sourceLanguage: "en-US",
				targetLanguage: "pl",
				versionId: store.versionId,
			});

		const duoOnly = await copy("APP_IPHONE_DUO");
		expect(duoOnly.body.copied).toBe(2);
		expect(store.duoFiles(PL)).toEqual(["outer.png", "inner.png"]);
		expect(store.setTypes(PL)).toEqual([]);
		expect(store.images.size).toBe(2);

		// Every device: the phone set is new, the Duo screenshots stay as they are.
		const everything = await copy();
		expect(everything.body.copied).toBe(1);
		expect(store.setTypes(PL)).toEqual(["APP_IPHONE_65"]);
		expect(store.duoFiles(PL)).toHaveLength(2);
	});

	it("copies the other devices when the Duo lookup fails", async () => {
		await upload("APP_IPHONE_65", { height: 2778, width: 1284 }, "phone.png");
		store.faults.read = (path) => path.endsWith("/placements");

		const { body } = await send("POST", "screenshots/copy", {
			sourceLanguage: "en-US",
			targetLanguage: "pl",
			versionId: store.versionId,
		});

		expect(body.copied).toBe(1);
		expect(store.setTypes(PL)).toEqual(["APP_IPHONE_65"]);
	});

	it("splits a panorama into inner-display screenshots at a position", async () => {
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		await upload("APP_IPHONE_DUO", OUTER, "b.png");
		const form = new FormData();
		form.append("displayType", "APP_IPHONE_DUO");
		form.append(
			"file",
			new File(
				[
					new Uint8Array(
						await png({ height: INNER.height, width: INNER.width * 3 }),
					),
				],
				"pano.png",
				{ type: "image/png" },
			),
		);
		form.append("insertAt", "1");
		form.append("language", "en-US");
		form.append("parts", "3");
		form.append("targetHeight", String(INNER.height));
		form.append("targetWidth", String(INNER.width));
		form.append("versionId", store.versionId);

		const { body } = await send("POST", "screenshots/split-upload", form);

		expect(body.uploaded).toBe(3);
		expect(store.duoFiles(EN)).toEqual([
			"a.png",
			"pano_part1.png",
			"pano_part2.png",
			"pano_part3.png",
			"b.png",
		]);
		const added = (await list()).screenshots.slice(1, 4);
		expect(added.map((s) => s.externalId)).toEqual(body.screenshotIds);
		expect(added.every((s) => s.width === INNER.width)).toBe(true);
	});

	it("keeps another workspace out", async () => {
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		const [shot] = (await list()).screenshots;

		const attempts = await Promise.all([
			send("DELETE", `screenshots/${shot.externalId}`, undefined, authRequestB),
			send(
				"DELETE",
				`screenshot-sets/${shot.screenshotSetId}`,
				undefined,
				authRequestB,
			),
			send(
				"PATCH",
				"screenshots/reorder",
				{
					screenshotIds: [shot.externalId],
					screenshotSetId: shot.screenshotSetId,
				},
				authRequestB,
			),
		]);

		expect(attempts.map(({ status }) => status)).toEqual([404, 404, 404]);
		expect(store.duoFiles(EN)).toEqual(["a.png"]);
	});

	describe("asset sync", () => {
		const provider = () =>
			new AppStoreProvider({
				issuerId: "issuer",
				keyId: "key",
				privateKey: "not-used-by-the-fake",
			});

		it("uploads, reads and deletes Duo as its own device", async () => {
			const uploaded = await provider().uploadAsset(
				APPLE_APP_ID,
				"en-US",
				await png(INNER),
				{
					assetType: "screenshot",
					deviceType: "iPhoneDuo",
					fileName: "inner.png",
				},
			);
			expect(uploaded).toMatchObject({
				deviceType: "iPhoneDuo",
				height: INNER.height,
				width: INNER.width,
			});

			const synced = await provider().fetchAssets(APPLE_APP_ID, "en-US");
			expect(synced).toEqual([uploaded]);

			await provider().deleteAsset(APPLE_APP_ID, uploaded.externalId);
			expect(await listDuoScreenshots(store.client, EN)).toEqual([]);
		});

		it("still syncs the other devices when Apple does not answer for Duo", async () => {
			await upload("APP_IPHONE_65", { height: 2778, width: 1284 }, "phone.png");
			store.faults.read = (path) => path === "appAssetLibraryRefData";

			const synced = await provider().fetchAssets(APPLE_APP_ID, "en-US");

			expect(synced.map((asset) => asset.deviceType)).toEqual(["iPhone6.5"]);
		});
	});
});
