import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { ApiKeysService } from "@/modules/auth/api-keys.service";
import {
	authRequest,
	cleanupStores,
	getTestWorkspaceId,
	getTestWorkspaceIdB,
} from "@/test/setup";
import { seedTestApp, seedTestStore } from "@/test/test-helpers";
import { db } from "@/utils/db";
import { apiKeys, appTrackingConfig, listings } from "@/utils/db/schema";
import { panelUrl } from "@/utils/panel-url";

const ORIGIN = "http://localhost";
const FAKE_ID = "00000000-0000-4000-8000-000000000000";
const PANEL = panelUrl();

/**
 * Everything a `drafts` key may change. A route that shows up here by accident
 * is a way to publish, mail or read something it should not: before adding one,
 * read what its handler does.
 */
const OPEN_MUTATIONS = [
	"DELETE /api/apps/:appId/tracking/keywords/:keywordId",
	"PATCH /api/apps/:appId",
	"PATCH /api/apps/:appId/tracking/config",
	"PATCH /api/apps/:appId/tracking/keywords",
	"PATCH /api/apps/:appId/tracking/keywords/:keywordId",
	"POST /api/ai/draft-reply",
	"POST /api/ai/generate-description",
	"POST /api/ai/generate-listing-field",
	"POST /api/ai/generate-privacy",
	"POST /api/ai/generate-purchase-field",
	"POST /api/ai/generate-release-notes",
	"POST /api/ai/monetization-chat",
	"POST /api/ai/purchase-quick-action",
	"POST /api/ai/suggest-category",
	"POST /api/ai/suggest-keywords",
	"POST /api/ai/translate",
	"POST /api/ai/translate-localization",
	"POST /api/apps",
	"POST /api/apps/:appId/history/:historyId/rollback",
	"POST /api/apps/:appId/listings/translate-field-from/:language",
	"POST /api/apps/:appId/listings/translate-from/:language",
	"POST /api/apps/:appId/publishing/screenshots/validate",
	"POST /api/apps/:appId/research-runs/run",
	"POST /api/apps/:appId/tracking/check",
	"POST /api/apps/:appId/tracking/keywords",
	"POST /api/apps/:appId/tracking/keywords/bulk",
	"POST /api/research/analyze",
	"POST /api/research/compare",
	"POST /api/research/competitors",
	"POST /api/research/keyword-scores",
	"POST /api/research/keywords",
	"POST /api/research/markets",
	"POST /api/research/scrape",
	"POST /api/research/search",
	"POST /api/stores/import",
	"PUT /api/apps/:appId/listings/:language",
];

const CLOSED_READS = [
	"GET /api/ai/chat-history",
	"GET /api/apps/:appId/publishing/versions/:versionId/review-detail",
	"GET /api/apps/:appId/purchases/:purchaseId",
	"GET /api/apps/:appId/purchases/:purchaseId/review-info",
	"GET /api/apps/:appId/purchases/capabilities",
	"GET /api/apps/:appId/subscription-groups/:groupId",
	"GET /api/apps/:appId/subscription-groups/:groupId/review-info",
	"GET /api/settings",
	"GET /api/settings/:key",
	"GET /api/settings/monetization-guide",
	"GET /api/settings/monetization-prompts",
	"GET /api/settings/monetization-prompts/defaults",
	"GET /api/settings/prompts",
	"GET /api/settings/prompts/defaults",
	"GET /api/settings/purchase-prompts",
	"GET /api/settings/purchase-prompts/defaults",
	"GET /api/system/logs",
	"GET /api/vault/params",
];

/** Registered before the auth guard: open to anyone, with or without a key. */
const BEFORE_THE_GUARD = /^\/api\/(auth\/\*|demo|feedback|public)(\/|$)/;

let app: typeof import("@/index").app;
let drafts = "";
let full = "";
let draftsB = "";
let appId = "";
const keyIds: string[] = [];
const storeIds: string[] = [];

async function mint(workspaceId: string, access: "drafts" | "full") {
	const key = await ApiKeysService.create(workspaceId, `${access} key`, access);
	keyIds.push(key.id);
	return key.token;
}

function call(
	token: string,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<Response> {
	return app.handle(
		new Request(`${ORIGIN}${path}`, {
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...headers,
			},
			method,
		}),
	);
}

interface Refusal {
	code: string;
	data: { info: string; url: string };
}

/** The refusal, or null when the call got past the access guard. */
async function refusalOf(res: Response): Promise<Refusal | null> {
	if (res.status !== 403) return null;
	const body = (await res.json()) as Refusal;
	return body.code === "API_KEY_ACCESS" ? body : null;
}

/** The route table as the guard sees it, without what runs before the guard. */
function apiRoutes(isRead: boolean) {
	return app.routes
		.map((route) => ({ ...route, path: route.path.replace(/(.)\/$/, "$1") }))
		.filter(
			(route) =>
				route.path.startsWith("/api/") &&
				!BEFORE_THE_GUARD.test(route.path) &&
				(route.method === "GET") === isRead,
		);
}

beforeAll(async () => {
	({ app } = await import("@/index"));
	drafts = await mint(getTestWorkspaceId(), "drafts");
	full = await mint(getTestWorkspaceId(), "full");
	draftsB = await mint(getTestWorkspaceIdB(), "drafts");
	const store = await seedTestStore();
	storeIds.push(store.id);
	appId = (await seedTestApp(store.id)).id;
});

afterAll(async () => {
	await cleanupStores(storeIds);
	await db.delete(apiKeys).where(inArray(apiKeys.id, keyIds));
});

describe("routes open to a drafts key", () => {
	const realFetch = globalThis.fetch;

	beforeAll(() => {
		// The open routes run with made-up ids: none of them may reach a store.
		globalThis.fetch = Object.assign(
			async () => new Response("offline", { status: 503 }),
			{ preconnect: realFetch.preconnect },
		);
	});

	afterAll(() => {
		globalThis.fetch = realFetch;
	});

	async function openRoutes(isRead: boolean) {
		const open: string[] = [];
		const closed: string[] = [];
		for (const { method, path } of apiRoutes(isRead)) {
			const address = path
				.replace(":language", "en-US")
				.replace(/:\w+/g, FAKE_ID);
			const res = await call(drafts, method, address, isRead ? undefined : {});
			(!(await refusalOf(res)) ? open : closed).push(`${method} ${path}`);
		}
		return { closed: closed.sort(), open: open.sort() };
	}

	it("lets it change exactly the listed routes", async () => {
		const { closed, open } = await openRoutes(false);
		expect(open).toEqual(OPEN_MUTATIONS);
		expect(closed.length).toBeGreaterThan(100);
	});

	it("lets it read everything but the listed routes", async () => {
		const { closed } = await openRoutes(true);
		expect(closed).toEqual(CLOSED_READS);
	});
});

describe("refusal of a drafts key", () => {
	it("sends the user to the page where they can do it", async () => {
		const cases: [string, string, string][] = [
			["POST", `/api/apps/${appId}/publishing/publish`, "publish"],
			["POST", `/api/apps/${appId}/publishing/submit-review`, "publish"],
			["POST", `/api/apps/${appId}/listings/publish`, "publish"],
			["POST", `/api/apps/${appId}/listings/mark-published`, "publish"],
			["POST", `/api/apps/${appId}/listings/categories/publish`, "publish"],
			["POST", `/api/apps/${appId}/reviews/${FAKE_ID}/reply`, "reviews"],
			["POST", `/api/apps/${appId}/assets/sync`, "dashboard"],
		];
		for (const [method, path, page] of cases) {
			const refusal = await refusalOf(await call(drafts, method, path, {}));
			expect(refusal?.data.url).toBe(`${PANEL}/apps/${appId}/${page}`);
			expect(refusal?.data.info).toMatch(/^This API key .+\.$/);
		}
		for (const [method, path] of [
			["GET", "/api/settings"],
			["POST", "/api/stores/connect"],
			["POST", "/api/apps/bulk-copy"],
			["POST", "/api/auth/api-keys"],
			["DELETE", `/api/stores/${FAKE_ID}`],
		]) {
			const refusal = await refusalOf(
				await call(drafts, method, path, method === "GET" ? undefined : {}),
			);
			expect(refusal?.data.url).toBe(PANEL);
		}
	});

	it("comes before the body is checked", async () => {
		const res = await call(drafts, "POST", "/api/stores/connect", "nonsense");
		expect(await refusalOf(res)).not.toBeNull();
	});

	it("cannot be talked around with another spelling of the address", async () => {
		for (const [method, path] of [
			["GET", "/api/settings/"],
			["HEAD", "/api/settings"],
			["GET", "/api/./settings"],
			["GET", "/api/apps/../settings"],
			["GET", "/api/%73ettings"],
			["GET", "/api//settings"],
			["GET", "/API/SETTINGS"],
			["POST", `/api/apps/${appId}/listings/publish/`],
			["POST", `/api/apps/${appId}/listings/%70ublish`],
			["POST", `/api/apps/${appId}/publishing/PUBLISH`],
		]) {
			const res = await call(
				drafts,
				method,
				path,
				method === "POST" ? {} : undefined,
			);
			// Refused, or no such route: never an answer from the handler.
			expect([403, 404]).toContain(res.status);
		}
	});

	it("holds when the request carries a cookie or a second key as well", async () => {
		const withCookie = await call(drafts, "GET", "/api/settings", undefined, {
			cookie: "better-auth.session_token=made-up",
		});
		expect(await refusalOf(withCookie)).not.toBeNull();

		const headers = new Headers();
		headers.append("authorization", `Bearer ${drafts}`);
		headers.append("authorization", `Bearer ${full}`);
		const twoKeys = await app.handle(
			new Request(`${ORIGIN}/api/settings`, { headers }),
		);
		expect(twoKeys.status).toBe(401);
	});
});

describe("what a drafts key may not send on an open route", () => {
	const configPath = () => `/api/apps/${appId}/tracking/config`;

	it("changes the tracking config but never the e-mail address", async () => {
		const ok = await call(drafts, "PATCH", configPath(), {
			rankTrackingEnabled: true,
		});
		expect(ok.status).toBe(200);

		for (const notifyEmail of ["someone@example.com", null]) {
			const res = await call(drafts, "PATCH", configPath(), {
				notifyEmail,
				rankTrackingEnabled: false,
			});
			const refusal = await refusalOf(res);
			expect(refusal?.data.info).toContain("notifyEmail");
			expect(refusal?.data.url).toBe(`${PANEL}/apps/${appId}/dashboard`);
		}

		const [config] = await db
			.select()
			.from(appTrackingConfig)
			.where(eq(appTrackingConfig.appId, appId));
		expect(config).toMatchObject({
			notifyEmail: null,
			rankTrackingEnabled: true,
		});
	});

	it("does not choose the AI model", async () => {
		for (const path of ["/api/research/analyze", "/api/research/compare"]) {
			const res = await call(drafts, "POST", path, { model: "any/model" });
			expect((await refusalOf(res))?.data.info).toContain("`model`");
		}
	});
});

describe("everyone else", () => {
	it("a full key works on routes a drafts key cannot use", async () => {
		expect((await call(full, "GET", "/api/settings")).status).toBe(200);
		expect(
			(await call(full, "POST", `/api/apps/${appId}/listings/publish`)).status,
		).toBe(200);
		const res = await call(
			full,
			"PATCH",
			`/api/apps/${appId}/tracking/config`,
			{
				notifyEmail: "someone@example.com",
			},
		);
		expect(res.status).toBe(200);
	});

	it("so does a person", async () => {
		const settings = await app.handle(authRequest(`${ORIGIN}/api/settings`));
		expect(settings.status).toBe(200);
		const config = await app.handle(
			authRequest(`${ORIGIN}/api/apps/${appId}/tracking/config`, {
				body: JSON.stringify({ notifyEmail: null }),
				headers: { "content-type": "application/json" },
				method: "PATCH",
			}),
		);
		expect(config.status).toBe(200);
	});

	it("a key of another workspace does not reach this one", async () => {
		const draft = { title: "Not yours" };
		const save = await call(
			draftsB,
			"PUT",
			`/api/apps/${appId}/listings/en-US`,
			draft,
		);
		expect(save.status).toBe(404);
		expect((await call(draftsB, "GET", `/api/apps/${appId}`)).status).toBe(404);
		expect(
			await db.select().from(listings).where(eq(listings.appId, appId)),
		).toEqual([]);
	});
});

describe("access of a key", () => {
	const create = (body: object) =>
		app.handle(
			authRequest(`${ORIGIN}/api/auth/api-keys`, {
				body: JSON.stringify(body),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
		);

	it("is full unless the person picks drafts, and is listed", async () => {
		for (const [body, access] of [
			[{ name: "Old client" }, "full"],
			[{ access: "full", name: "Full" }, "full"],
			[{ access: "drafts", name: "Agent" }, "drafts"],
		] as const) {
			const res = await create(body);
			expect(res.status).toBe(200);
			const key = (await res.json()) as { access: string; id: string };
			keyIds.push(key.id);
			expect(key.access).toBe(access);
		}
		const list = await app.handle(authRequest(`${ORIGIN}/api/auth/api-keys`));
		const rows = (await list.json()) as { access: string; name: string }[];
		expect(rows.find((row) => row.name === "Agent")?.access).toBe("drafts");
	});

	it("is not something a caller can invent", async () => {
		expect((await create({ access: "admin", name: "Admin" })).status).toBe(422);
	});

	it("limits a key whose stored access this version does not know", async () => {
		const token = await mint(getTestWorkspaceId(), "full");
		await db
			.update(apiKeys)
			.set({ access: "later" as "full" })
			.where(eq(apiKeys.id, keyIds[keyIds.length - 1]));
		expect(await refusalOf(await call(token, "GET", "/api/settings"))).toEqual(
			expect.objectContaining({ code: "API_KEY_ACCESS" }),
		);
	});
});
