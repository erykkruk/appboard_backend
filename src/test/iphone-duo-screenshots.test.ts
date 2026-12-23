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
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import sharp from "sharp";
import { AssetsService } from "@/modules/assets/assets.service";
import { publishingController } from "@/modules/publishing";
import { AppStoreProvider } from "@/providers/app-store";
import {
	type AssetLibraryRefData,
	addDuoScreenshots,
	clearDuoGroupCache,
	copyDuoScreenshots,
	isDuoScreenshotId,
	isDuoScreenshotSetId,
	listDuoScreenshots,
	removeDuoScreenshot,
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
import { apps, assets, stores } from "@/utils/db/schema";

const APPLE_APP_ID = "1234567890";
const EN = "loc-en";
const PL = "loc-pl";
const OUTER = { height: 2034, width: 1398 };
const INNER = { height: 2853, width: 2007 };
const PHONE = { height: 2778, width: 1284 };
const NO_WAIT = { intervalMs: 1, maxAttempts: 2 };

const originalFetch = globalThis.fetch;

function setUpStore(refData?: AssetLibraryRefData) {
	clearDuoGroupCache();
	const store = createFakeAppStoreConnect({
		appleAppId: APPLE_APP_ID,
		localizations: { "en-US": EN, pl: PL },
		refData,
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

	it("follows a changed screenshot limit", () => {
		const changed = JSON.parse(
			JSON.stringify(REF_DATA).replace(
				`"maxCount":${DUO_MAX_COUNT}`,
				'"maxCount":7',
			),
		);
		expect(resolveDuoGroup(changed)?.maxCount).toBe(7);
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
		).rejects.toThrow(
			"iPhone Duo screenshot bad.png was rejected by Apple: Apple gave no reason",
		);

		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("refuses a position outside the existing screenshots", async () => {
		const store = setUpStore();

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png"),
				insertAt: 3,
				localizationId: EN,
			}),
		).rejects.toMatchObject({ response: { code: "BAD_REQUEST" } });
		expect(store.images.size).toBe(0);
	});

	it("takes everything back when Apple rejects an image after a while", async () => {
		const store = setUpStore();
		store.faults.imageState = "UPLOAD_COMPLETE";
		let reads = 0;
		store.faults.read = (path) => {
			if (path === "appAssetLibraryImages/img-2" && ++reads === 2) {
				const attributes = store.images.get("img-2")?.attributes ?? {};
				attributes.state = "FAILED";
				attributes.stateDetails = [{ code: "IMAGE_INCORRECT" }];
			}
			return false;
		};

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("good.png", "bad.png"),
				localizationId: EN,
				pollOptions: { intervalMs: 1, maxAttempts: 5 },
			}),
		).rejects.toThrow("IMAGE_INCORRECT");
		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("puts the listing back when the order is refused, so a retry adds nothing twice", async () => {
		const store = setUpStore();
		const add = async (insertAt: number | undefined, ...names: string[]) =>
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files(...names),
				insertAt,
				localizationId: EN,
			});
		await add(undefined, "a.png", "b.png");
		store.faults.create = ({ type }) =>
			type === "appAssetLibraryPlacementOrderingRequests";

		await expect(add(1, "x.png")).rejects.toThrow("refused");
		expect(store.duoFiles(EN)).toEqual(["a.png", "b.png"]);
		expect(store.images.size).toBe(2);

		store.faults.create = undefined;
		await add(1, "x.png");
		expect(store.duoFiles(EN)).toEqual(["a.png", "x.png", "b.png"]);
	});

	it("goes on with a placement that Apple made without saying so", async () => {
		const store = setUpStore();
		let placed = 0;
		store.faults.createUnanswered = ({ type }) =>
			type === "appAssetLibraryPlacements" && ++placed === 2;

		const ids = await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files("a.png", "b.png", "c.png"),
			localizationId: EN,
		});

		expect(store.duoFiles(EN)).toEqual(["a.png", "b.png", "c.png"]);
		expect(ids).toEqual(
			(await listDuoScreenshots(store.client, EN)).map(({ id }) => id),
		);

		// The same on a copy: half a listing would be skipped by the next one.
		placed = 0;
		const source = await listDuoScreenshots(store.client, EN);
		expect(await copyDuoScreenshots(store.client, source, PL)).toBe(3);
		expect(store.duoFiles(PL)).toEqual(["a.png", "b.png", "c.png"]);
	});

	it("leaves a placement alone that another copy may have made", async () => {
		const store = setUpStore();
		await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files("a.png", "b.png", "c.png"),
			localizationId: EN,
		});
		const source = await listDuoScreenshots(store.client, EN);
		let placed = 0;
		store.faults.create = ({ type }) => {
			if (type !== "appAssetLibraryPlacements") return false;
			if (++placed === 1) store.place(PL, source[0].imageId);
			return placed !== 2;
		};
		store.faults.status = 503;

		await expect(
			copyDuoScreenshots(store.client, source, PL),
		).rejects.toMatchObject({
			response: {
				data: { info: expect.stringContaining("still be on the listing: 1") },
			},
		});

		// Its own second one is gone, the first may belong to somebody else.
		expect(store.duoFiles(PL)).toEqual(["a.png"]);

		store.faults.create = undefined;
		await expect(copyDuoScreenshots(store.client, source, PL)).rejects.toThrow(
			"already has 1 of 3 screenshots",
		);
		for (const { id } of await listDuoScreenshots(store.client, PL))
			await removeDuoScreenshot(store.client, id);
		expect(await copyDuoScreenshots(store.client, source, PL)).toBe(3);
		// All of them are there: nothing to do and nothing to report.
		expect(await copyDuoScreenshots(store.client, source, PL)).toBe(0);
	});

	it("does not look for a placement that Apple throttled", async () => {
		const store = setUpStore();
		store.faults.create = ({ type }) => type === "appAssetLibraryPlacements";
		store.faults.status = 429;

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png"),
				localizationId: EN,
			}),
		).rejects.toThrow("appAssetLibraryPlacements refused");

		// Only the one before the upload, for the limit of ten.
		expect(store.calls.filter((c) => c.endsWith("/placements"))).toHaveLength(
			1,
		);
		expect(store.images.size).toBe(0);
	});

	it("says how many new screenshots stayed when they cannot be taken back", async () => {
		const store = setUpStore();
		let placed = 0;
		store.faults.create = ({ type }) =>
			type === "appAssetLibraryPlacements" && ++placed === 3;
		store.faults.remove = () => true;
		store.faults.status = 503;

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png", "b.png", "c.png"),
				localizationId: EN,
			}),
		).rejects.toMatchObject({
			response: {
				code: "STORE_API_ERROR",
				data: { info: expect.stringContaining("still be on the listing: 2") },
			},
		});

		// Two unanswered deletes are enough to know that the rest will not work.
		expect(store.calls.filter((c) => c.startsWith("delete "))).toHaveLength(2);
	});

	it("says that a placement may be left when it cannot look for it", async () => {
		const store = setUpStore();
		store.faults.createUnanswered = ({ type }) =>
			type === "appAssetLibraryPlacements";
		const attempts: (number | undefined)[] = [];
		store.faults.read = (path, request) => {
			if (!path.endsWith("/placements") || !store.duoFiles(EN).length)
				return false;
			attempts.push(request?.maxAttempts);
			return true;
		};

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("a.png"),
				localizationId: EN,
			}),
		).rejects.toMatchObject({
			response: {
				data: { info: expect.stringContaining("still be on the listing: 1") },
			},
		});
		// This read decides what stays in the store: it gets every attempt.
		expect(attempts).toEqual([undefined]);
	});

	it("takes the upload back when the placement fails after the processing", async () => {
		const store = setUpStore();
		store.faults.placementState = "FAILED";

		await expect(
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files("wrong-size.png"),
				localizationId: EN,
			}),
		).rejects.toThrow("screenshot wrong-size.png was rejected by Apple");

		expect(store.duoFiles(EN)).toEqual([]);
		expect(store.images.size).toBe(0);
	});

	it("keeps a finished upload that it cannot check once more", async () => {
		const store = setUpStore();
		store.faults.read = (path) =>
			path.endsWith("/placements") && store.duoFiles(EN).length > 0;

		await addDuoScreenshots(store.client, {
			appleAppId: APPLE_APP_ID,
			files: await files("a.png"),
			localizationId: EN,
		});

		expect(store.duoFiles(EN)).toEqual(["a.png"]);
	});

	it("keeps what somebody else changed during the upload", async () => {
		const store = setUpStore();
		const add = async (insertAt: number | undefined, name: string) =>
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files(name),
				insertAt,
				localizationId: EN,
			});
		await add(undefined, "a.png");
		await add(undefined, "b.png");
		const [{ id }] = await listDuoScreenshots(store.client, EN);
		let changed = false;
		store.faults.read = (path) => {
			if (path.startsWith("appAssetLibraryImages/") && !changed) {
				changed = true;
				store.unplace(id.replace("duo-", ""));
				store.place(EN, "img-1");
			}
			return false;
		};

		await add(1, "x.png");

		expect(store.duoFiles(EN)).toEqual(["b.png", "x.png", "a.png"]);
	});

	it("keeps the order of the uploads when Apple gets done in another one", async () => {
		const store = setUpStore();
		store.faults.imageState = "UPLOAD_COMPLETE";
		const add = async (fileName: string, maxAttempts: number) =>
			addDuoScreenshots(store.client, {
				appleAppId: APPLE_APP_ID,
				files: await files(fileName),
				localizationId: EN,
				pollOptions: { intervalMs: 5, maxAttempts },
			});

		const slow = add("first.png", 20);
		while (!store.calls.some((call) => call.startsWith("commit ")))
			await Bun.sleep(1);
		await add("second.png", 1);
		await slow;

		expect(store.duoFiles(EN)).toEqual(["first.png", "second.png"]);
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
		state?: string;
		url: string;
		width: number;
	}

	const copy = (displayType?: string, targets?: string[]) =>
		send("POST", "screenshots/copy", {
			displayType,
			sourceLanguage: "en-US",
			targetLanguage: "pl",
			targetLanguages: targets,
			versionId: store.versionId,
		});

	const split = async (
		displayType: string,
		part: { height: number; width: number },
		parts: number,
		fields: Record<string, string> = {},
		panorama?: Buffer,
	) => {
		const image =
			panorama ??
			(await png({ height: part.height, width: part.width * parts }));
		const form = new FormData();
		form.append("displayType", displayType);
		form.append(
			"file",
			new File([new Uint8Array(image)], "pano.png", { type: "image/png" }),
		);
		form.append("language", "en-US");
		form.append("parts", String(parts));
		form.append("versionId", store.versionId);
		for (const [name, value] of Object.entries(fields))
			form.append(name, value);
		return send("POST", "screenshots/split-upload", form);
	};

	const list = async () => {
		const { body } = await send(
			"GET",
			`versions/${store.versionId}/screenshots`,
		);
		return body as {
			screenshots: ListedScreenshot[];
			unavailableDisplayTypes: string[];
			unavailableReasons: Record<string, string>;
		};
	};

	it("lists both displays in one ordered set next to the other devices", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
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
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		const attempts: (number | undefined)[] = [];
		store.faults.read = (path, request) => {
			if (!path.endsWith("/placements")) return false;
			attempts.push(request?.maxAttempts);
			return true;
		};

		const { screenshots, unavailableDisplayTypes } = await list();

		// Asked for the first of two languages only, and without the full retries.
		expect(attempts).toEqual([2]);

		expect(screenshots.map((s) => s.displayType)).toEqual(["APP_IPHONE_65"]);
		expect(unavailableDisplayTypes).toEqual(["APP_IPHONE_DUO"]);
	});

	it("copies every other device for an account without iPhone Duo and says why there is none", async () => {
		store = setUpStore({ placementProfileGroups: [] });
		spyOn(ascClient, "createAppStoreClient").mockResolvedValue(store.client);
		await upload("APP_IPHONE_65", PHONE, "phone.png");

		expect((await copy()).body).toEqual({
			copied: 1,
			results: [{ copied: 1, targetLanguage: "pl" }],
		});
		expect((await copy("APP_IPHONE_DUO")).status).toBe(502);
		expect((await list()).unavailableReasons).toEqual({
			APP_IPHONE_DUO:
				"App Store Connect does not offer iPhone Duo screenshots for this account",
		});
	});

	it("splits a panorama of two outer displays", async () => {
		const { body, status } = await split("APP_IPHONE_DUO", OUTER, 2, {
			targetHeight: String(OUTER.height),
			targetWidth: String(OUTER.width),
		});

		expect({ status, uploaded: body.uploaded }).toEqual({
			status: 200,
			uploaded: 2,
		});
		expect(
			(await list()).screenshots.map(({ height, width }) => [width, height]),
		).toEqual([
			[OUTER.width, OUTER.height],
			[OUTER.width, OUTER.height],
		]);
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

	it("reorders when a screenshot of the page is gone from the store", async () => {
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		await upload("APP_IPHONE_DUO", OUTER, "b.png");
		const [a, b] = (await list()).screenshots;

		const { body } = await send("PATCH", "screenshots/reorder", {
			screenshotIds: [b.externalId, "duo-deleted-meanwhile", a.externalId],
			screenshotSetId: a.screenshotSetId,
		});

		expect(body).toEqual({ reordered: true });
		expect(store.duoFiles(EN)).toEqual(["b.png", "a.png"]);
	});

	it("deletes all although somebody else was faster with one", async () => {
		for (const name of ["a.png", "b.png"])
			await upload("APP_IPHONE_DUO", OUTER, name);
		const [a] = (await list()).screenshots;
		store.faults.remove = (path) => {
			if (path.endsWith(a.externalId.replace("duo-", "/")))
				store.unplace(a.externalId.replace("duo-", ""));
			return false;
		};

		const { status } = await send(
			"DELETE",
			`screenshot-sets/${a.screenshotSetId}`,
		);

		expect(status).toBe(200);
		expect(store.duoFiles(EN)).toEqual([]);
	});

	it("still deletes, clears and reorders the other devices", async () => {
		for (const name of ["a.png", "b.png", "c.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		const [a, b, c] = (await list()).screenshots;
		const left = () => store.setFiles(EN, "APP_IPHONE_65");

		await send("PATCH", "screenshots/reorder", {
			screenshotIds: [c.externalId, b.externalId, a.externalId],
			screenshotSetId: a.screenshotSetId,
		});
		expect(left()).toEqual(["c.png", "b.png", "a.png"]);
		await send("DELETE", `screenshots/${b.externalId}`);
		expect(left()).toEqual(["c.png", "a.png"]);
		const { body } = await send(
			"DELETE",
			`screenshot-sets/${a.screenshotSetId}`,
		);
		expect(body).toEqual({ deleted: 2 });
		expect(left()).toEqual([]);
	});

	it("passes Apple's reason on when a delete or a new order is refused", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		await upload("APP_IPHONE_DUO", OUTER, "duo.png");
		store.faults.remove = () => true;
		store.faults.order = () => true;
		store.faults.create = () => true;

		for (const shot of (await list()).screenshots) {
			const answers = [
				await send("DELETE", `screenshots/${shot.externalId}`),
				await send("DELETE", `screenshot-sets/${shot.screenshotSetId}`),
				await send("PATCH", "screenshots/reorder", {
					screenshotIds: [shot.externalId],
					screenshotSetId: shot.screenshotSetId,
				}),
			];
			for (const { body, status } of answers) {
				expect(status).toBe(502);
				expect(body).toMatchObject({
					code: "STORE_API_ERROR",
					data: { info: expect.stringMatching(/refused|not removed/) },
				});
			}
		}
	});

	it("copies Duo to another language without uploading again", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		await upload("APP_IPHONE_DUO", OUTER, "outer.png");
		await upload("APP_IPHONE_DUO", INNER, "inner.png");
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
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		store.faults.read = (path) => path.endsWith("/placements");

		const { body, status } = await copy();

		expect(status).toBe(200);
		expect(body.copied).toBe(1);
		// A language that looks complete is not looked at again, so say it.
		expect(body.results[0].error).toContain("iPhone Duo: ");
		expect(store.setTypes(PL)).toEqual(["APP_IPHONE_65"]);
	});

	it("keeps the count when Duo is refused after the other devices", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		await upload("APP_IPHONE_DUO", OUTER, "b.png");
		let placed = 0;
		store.faults.create = ({ type }) =>
			type === "appAssetLibraryPlacements" && ++placed === 2;

		const { body } = await copy();

		expect(body).toMatchObject({
			copied: 1,
			results: [{ copied: 1, error: expect.stringContaining("refused") }],
		});
		// Half a set would be skipped by the next copy.
		expect(store.duoFiles(PL)).toEqual([]);
		// The images belong to the source language as well.
		expect(store.duoFiles(EN)).toEqual(["a.png", "b.png"]);
		expect(store.images.size).toBe(2);
	});

	it("copies a set completely or not at all", async () => {
		for (const name of ["a.png", "b.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		let created = 0;
		store.faults.create = ({ type }) =>
			type === "appScreenshots" && ++created === 2;

		const refused = await copy();
		expect(refused.status).toBe(502);
		expect(refused.body.data.info).toContain("appScreenshots refused");
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual([]);

		store.faults.create = undefined;
		store.faults.download = (id) => store.screenshotName(id) === "b.png";
		const unread = await copy();
		expect(unread.status).toBe(502);
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual([]);

		store.faults.download = undefined;
		expect((await copy()).body).toEqual({
			copied: 2,
			results: [{ copied: 2, targetLanguage: "pl" }],
		});
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual(["a.png", "b.png"]);
	});

	it("finds a screenshot of a set that Apple reserved without saying so", async () => {
		for (const name of ["a.png", "b.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		let created = 0;
		store.faults.createUnanswered = ({ type }) =>
			type === "appScreenshots" && ++created === 2;

		expect((await copy()).status).toBe(502);
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual([]);

		created = 0;
		expect((await split("APP_IPHONE_65", PHONE, 4)).status).toBe(502);
		expect(store.setFiles(EN, "APP_IPHONE_65")).toEqual(["a.png", "b.png"]);
	});

	it("removes no reservation when two calls upload the same file", async () => {
		await upload("APP_IPHONE_65", PHONE, "a.png");
		store.faults.createUnanswered = (request) => {
			if (request.type !== "appScreenshots") return false;
			store.reserveAgain(request);
			return true;
		};

		const { body, status } = await copy();

		expect(status).toBe(502);
		expect(body.data.info).toContain("still be on the listing: 1");
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual(["a.png", "a.png"]);
	});

	it("waits with a set while one of its screenshots is being uploaded", async () => {
		for (const name of ["a.png", "b.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		const finish = store.reopenScreenshot(
			(await list()).screenshots[1].externalId,
		);

		const early = await copy();
		expect(early.status).toBe(502);
		expect(early.body.data.info).toContain("no image for it yet");
		expect(store.setTypes(PL)).toEqual([]);
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual([]);

		finish();
		expect((await copy()).body.copied).toBe(2);
	});

	it("counts every screenshot of a set that may be left", async () => {
		for (const name of ["a.png", "b.png", "c.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		let commits = 0;
		store.faults.commit = () => ++commits === 3;
		store.faults.remove = () => true;

		const { body, status } = await copy();

		expect(status).toBe(502);
		expect(store.setFiles(PL, "APP_IPHONE_65")).toHaveLength(3);
		expect(body.data.info).toContain("still be on the listing: 3");
	});

	it("names every device it did not get to", async () => {
		await upload("APP_IPHONE_65", PHONE, "65.png");
		await upload("APP_IPHONE_67", { height: 2796, width: 1290 }, "67.png");
		await upload("APP_IPHONE_55", { height: 2208, width: 1242 }, "55.png");
		await upload("APP_IPHONE_DUO", OUTER, "duo.png");
		let created = 0;
		store.faults.create = ({ type }) =>
			type === "appScreenshotSets" && ++created === 2;
		store.faults.status = 429;

		const throttled = (await copy()).body;

		expect(throttled.copied).toBe(1);
		expect(throttled.results[0].error).toBe(
			[
				'iPhone 6.7": appScreenshotSets refused',
				'iPhone 5.5": not sent, App Store Connect is not answering right now',
				"iPhone Duo: not sent, App Store Connect is not answering right now",
			].join("; "),
		);

		// One server error on a write is about that set only.
		created = 1;
		store.faults.status = 503;
		const hiccup = (await copy()).body;
		expect(hiccup.copied).toBe(2);
		expect(hiccup.results[0].error).toBe(
			'iPhone 6.7": appScreenshotSets refused',
		);
	});

	it("copies the rest of a set that has a failed screenshot", async () => {
		for (const name of ["a.png", "b.png", "c.png"])
			await upload("APP_IPHONE_65", PHONE, name);
		store.failScreenshot((await list()).screenshots[1].externalId);

		const { body } = await copy();

		expect(body.results).toEqual([
			{
				copied: 2,
				error: 'iPhone 6.5": Apple could not process 1 of 3 screenshots',
				targetLanguage: "pl",
			},
		]);
		expect(store.setFiles(PL, "APP_IPHONE_65")).toEqual(["a.png", "c.png"]);
	});

	it("leaves out the Duo screenshots Apple could not process and says so", async () => {
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		await upload("APP_IPHONE_DUO", OUTER, "b.png");
		const [first] = store.images.values();
		first.attributes.state = "FAILED";

		expect((await list()).screenshots.map((s) => s.state)).toEqual([
			"FAILED",
			"PARENT_PREPARE_FOR_SUBMISSION",
		]);
		const { body } = await copy("APP_IPHONE_DUO");

		expect(body.copied).toBe(1);
		expect(body.results[0].error).toContain("1 of 2");
		expect(store.duoFiles(PL)).toEqual(["b.png"]);
	});

	it("passes on why the Duo screenshots of the source could not be read", async () => {
		await upload("APP_IPHONE_DUO", OUTER, "a.png");
		store.faults.read = (path) => path.endsWith("/placements");

		const { body, status } = await copy("APP_IPHONE_DUO");

		expect(status).toBe(502);
		expect(body.data.info).toContain("placements refused");
	});

	it("copies only the device that was asked for", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		await upload("APP_IPHONE_DUO", OUTER, "a.png");

		await copy("APP_IPHONE_65");

		expect(store.setTypes(PL)).toEqual(["APP_IPHONE_65"]);
		expect(store.duoFiles(PL)).toEqual([]);
	});

	it("does not go through every language when Apple is down", async () => {
		await upload("APP_IPHONE_65", PHONE, "phone.png");
		store.faults.read = () => true;
		store.calls.length = 0;

		const { body, status } = await copy(undefined, ["pl", "de-DE", "fr-FR"]);

		expect(status).toBe(502);
		expect(body.data.info).toContain("fr-FR: not sent");
		expect(store.calls).toHaveLength(2);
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

	it("cuts a panorama into its parts, sized for the display the caller chose", async () => {
		const colours = [
			{ b: 0, g: 0, r: 255 },
			{ b: 0, g: 255, r: 0 },
			{ b: 255, g: 0, r: 0 },
		];
		const panels = await Promise.all(
			colours.map(async (background, i) => ({
				input: await sharp({ create: { ...INNER, background, channels: 3 } })
					.png()
					.toBuffer(),
				left: i * INNER.width,
				top: 0,
			})),
		);
		const panorama = await sharp(
			await png({ height: INNER.height, width: INNER.width * 3 }),
		)
			.composite(panels)
			.png()
			.toBuffer();

		await split(
			"APP_IPHONE_DUO",
			INNER,
			3,
			{ targetHeight: String(OUTER.height), targetWidth: String(OUTER.width) },
			panorama,
		);

		const seen = await Promise.all(
			[...store.images.values()].map(async ({ bytes }) => {
				const image = sharp(bytes);
				const [{ channels }, { width }] = await Promise.all([
					image.stats(),
					image.metadata(),
				]);
				return [width, ...channels.map(({ mean }) => Math.round(mean))];
			}),
		);
		expect(seen).toEqual([
			[OUTER.width, 255, 0, 0],
			[OUTER.width, 0, 255, 0],
			[OUTER.width, 0, 0, 255],
		]);
	});

	it("splits into a set of another device at a position, or changes nothing", async () => {
		await upload("APP_IPHONE_65", PHONE, "a.png");
		await upload("APP_IPHONE_65", PHONE, "b.png");
		store.faults.order = () => true;
		const refused = await split("APP_IPHONE_65", PHONE, 4, { insertAt: "1" });
		expect(refused.status).toBe(502);
		expect(refused.body.data.info).toContain("order refused");
		expect(store.setFiles(EN, "APP_IPHONE_65")).toEqual(["a.png", "b.png"]);

		store.faults.order = undefined;
		const { body } = await split("APP_IPHONE_65", PHONE, 4, { insertAt: "1" });

		expect(body.uploaded).toBe(4);
		expect(store.setFiles(EN, "APP_IPHONE_65")).toEqual([
			"a.png",
			"pano_part1.png",
			"pano_part2.png",
			"pano_part3.png",
			"pano_part4.png",
			"b.png",
		]);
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
			await upload("APP_IPHONE_65", PHONE, "phone.png");
			store.faults.read = (path) => path === "appAssetLibraryRefData";

			const sync = provider();
			const synced = await sync.fetchAssets(APPLE_APP_ID, "en-US");
			store.calls.length = 0;
			await sync.fetchAssets(APPLE_APP_ID, "pl");

			expect(synced.map((asset) => asset.deviceType)).toEqual(["iPhone6.5"]);
			// One failed lookup per sync, not one per language.
			expect(store.calls).not.toContain("get appAssetLibraryRefData");
		});

		it("does not lose track of an upload that cannot be read back", async () => {
			let reads = 0;
			store.faults.read = (path) => path.endsWith("/placements") && ++reads > 1;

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

			store.faults.read = undefined;
			const [placed] = await listDuoScreenshots(store.client, EN);
			expect(uploaded).toMatchObject({ externalId: placed.id, url: "" });
		});

		it("returns the screenshot it uploaded, not the first one", async () => {
			const add = async (fileName: string) =>
				provider().uploadAsset(APPLE_APP_ID, "en-US", await png(INNER), {
					assetType: "screenshot",
					deviceType: "iPhoneDuo",
					fileName,
				});

			const first = await add("a.png");
			const second = await add("b.png");

			expect(second.externalId).not.toBe(first.externalId);
		});

		it("removes the rows an earlier sync made of the mirrored Duo set", async () => {
			await upload("APP_IPHONE_DUO", OUTER, "a.png");
			await db.insert(assets).values({
				appId,
				assetType: "screenshot",
				deviceType: "APP_IPHONE_DUO",
				externalId: "mirrored",
				language: "en-US",
				source: "remote",
			});

			await AssetsService.syncFromStore(appId);

			const rows = await db
				.select({ deviceType: assets.deviceType })
				.from(assets)
				.where(eq(assets.appId, appId));
			expect(rows).toEqual([{ deviceType: "iPhoneDuo" }]);
		});
	});
});
