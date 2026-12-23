import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "bun";
import { and, eq, inArray } from "drizzle-orm";
import { toolNames } from "@/mcp/tools";
import { ApiKeysService } from "@/modules/auth/api-keys.service";
import {
	cleanupStores,
	getTestWorkspaceId,
	getTestWorkspaceIdB,
} from "@/test/setup";
import { seedTestApp, seedTestStore } from "@/test/test-helpers";
import { db } from "@/utils/db";
import { apiKeys, listings } from "@/utils/db/schema";
import { panelUrl } from "@/utils/panel-url";

/**
 * The hosted MCP server the way an agent uses it: a real MCP client over HTTP
 * against the assembled app.
 */
const PANEL = panelUrl();
const LIST_TOOLS = JSON.stringify({
	id: 1,
	jsonrpc: "2.0",
	method: "tools/list",
});

let server: Server<undefined>;
let url: string;
let appId = "";
let appIdB = "";
let drafts = "";
let full = "";
let draftsB = "";
const keyIds: string[] = [];
const storeIds: string[] = [];

async function mint(workspaceId: string, access: "drafts" | "full") {
	const key = await ApiKeysService.create(workspaceId, `mcp ${access}`, access);
	keyIds.push(key.id);
	return key.token;
}

beforeAll(async () => {
	const { app } = await import("@/index");
	server = Bun.serve({ fetch: (request) => app.handle(request), port: 0 });
	url = `http://localhost:${server.port}/mcp`;

	const storeA = await seedTestStore();
	const storeB = await seedTestStore(getTestWorkspaceIdB());
	storeIds.push(storeA.id, storeB.id);
	appId = (await seedTestApp(storeA.id)).id;
	appIdB = (await seedTestApp(storeB.id)).id;
	drafts = await mint(getTestWorkspaceId(), "drafts");
	full = await mint(getTestWorkspaceId(), "full");
	draftsB = await mint(getTestWorkspaceIdB(), "drafts");
	await db.insert(listings).values({
		appId,
		fullDesc: "Lists for the whole family.",
		language: "en-US",
		shortDesc: "Lists for families",
		source: "remote",
		title: "Test App",
	});
});

afterAll(async () => {
	await server.stop(true);
	await db.delete(apiKeys).where(inArray(apiKeys.id, keyIds));
	await cleanupStores(storeIds);
});

async function connect(token: string, headers: Record<string, string> = {}) {
	const client = new Client({ name: "test", version: "1" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL(url), {
			requestInit: {
				headers: { Authorization: `Bearer ${token}`, ...headers },
			},
		}),
	);
	return client;
}

async function callTool(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
	headers?: Record<string, string>,
) {
	const client = await connect(token, headers);
	const result = (await client.callTool({
		arguments: args,
		name,
	})) as CallToolResult;
	await client.close();
	const [first, second] = result.content.map((block) =>
		block.type === "text" ? block.text : "",
	);
	return { first, isError: result.isError === true, link: second ?? null };
}

function post(headers: Record<string, string>, body = LIST_TOOLS) {
	return fetch(url, {
		body,
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			...headers,
		},
		method: "POST",
	});
}

describe("POST /mcp", () => {
	it("lists every tool to a client with a key", async () => {
		const client = await connect(drafts);
		expect(client.getServerVersion()?.name).toBe("appboard-mcp");
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name).sort()).toEqual(toolNames.sort());
		await client.close();
	});

	it("reads the apps of the key's workspace", async () => {
		const { first, isError, link } = await callTool(drafts, "apps_list");
		expect(isError).toBe(false);
		const ids = JSON.parse(first).apps.map((app: { id: string }) => app.id);
		expect(ids).toContain(appId);
		expect(ids).not.toContain(appIdB);
		expect(link).toContain(`${PANEL}/dashboard`);
	});

	it("saves a draft, shows it as waiting and publishes nothing", async () => {
		const save = await callTool(drafts, "listings_update_draft", {
			appId,
			keywords: "lists,family",
			language: "en-US",
			shortDesc: "Shared lists for the whole family",
			title: "Test App: Shared Family Lists!!",
		});
		expect(save.isError).toBe(false);
		expect(JSON.parse(save.first)).toMatchObject({
			// Google Play has no keyword field.
			notSaved: ["keywords"],
			saved: ["shortDesc", "title"],
			status: "Saved as a draft. Not published.",
			tooLong: [{ field: "title", length: 31, limit: 30 }],
		});
		expect(save.link).toContain(`${PANEL}/apps/${appId}/publish`);

		const changes = await callTool(drafts, "changes_get", { appId });
		expect(JSON.parse(changes.first).changes).toEqual([
			{
				field: "shortDesc",
				language: "en-US",
				new: "Shared lists for the whole family",
				old: "Lists for families",
				source: "listing",
			},
			{
				field: "title",
				language: "en-US",
				new: "Test App: Shared Family Lists!!",
				old: "Test App",
				source: "listing",
			},
		]);

		const [live] = await db
			.select({ title: listings.title })
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.source, "remote")));
		expect(live.title).toBe("Test App");
	});

	it("gives back the unpublished text of a person it replaces", async () => {
		// Nobody's text was waiting here before: the test above saved it.
		const { first } = await callTool(full, "listings_update_draft", {
			appId,
			language: "en-US",
			shortDesc: "Lists for families",
			title: "Test App: Lists",
		});
		expect(JSON.parse(first).replacedDraft).toEqual({
			shortDesc: "Shared lists for the whole family",
			title: "Test App: Shared Family Lists!!",
		});
		// The store text itself is not lost, so it is not worth a mention.
		const again = await callTool(full, "listings_update_draft", {
			appId,
			language: "en-US",
			shortDesc: "Lists for the family",
		});
		expect(JSON.parse(again.first).replacedDraft).toBeUndefined();
	});

	it("starts from the store text again once a draft was sent", async () => {
		await db
			.update(listings)
			.set({ isDirty: false })
			.where(and(eq(listings.appId, appId), eq(listings.source, "draft")));
		const { first } = await callTool(drafts, "listings_update_draft", {
			appId,
			language: "en-US",
			shortDesc: "Lists for everyone",
		});
		expect(JSON.parse(first).alsoPending).toBeUndefined();
		const changes = await callTool(drafts, "changes_get", { appId });
		expect(JSON.parse(changes.first).changes).toMatchObject([
			{ field: "shortDesc", new: "Lists for everyone" },
		]);
	});

	it("hands publishing over to a person when the key prepares drafts", async () => {
		const publish = await callTool(drafts, "publishing_publish", { appId });
		expect(publish.isError).toBe(false);
		expect(JSON.parse(publish.first)).toEqual({
			note: expect.stringContaining("cannot publish"),
			published: false,
		});
		expect(publish.link).toContain(`${PANEL}/apps/${appId}/publish`);
		const { first } = await callTool(drafts, "changes_get", { appId });
		expect(JSON.parse(first).count).toBeGreaterThan(0);
	});

	it("keeps the workspaces apart", async () => {
		const read = await callTool(draftsB, "listings_list", { appId });
		expect(read.isError).toBe(true);
		expect(read.first).toContain("Use apps_list");
		const write = await callTool(draftsB, "listings_update_draft", {
			appId,
			language: "en-US",
			title: "Taken over",
		});
		expect(write.isError).toBe(true);
	});

	it("passes on the key and nothing else of the request", async () => {
		// Names a person of workspace A, which the API accepts under test.
		const { first } = await callTool(
			draftsB,
			"apps_list",
			{},
			{
				"x-test-user-id": "test-user-001",
			},
		);
		const ids = JSON.parse(first).apps.map((app: { id: string }) => app.id);
		expect(ids).toContain(appIdB);
		expect(ids).not.toContain(appId);
	});

	it("does not let an id lead to another address", async () => {
		const { first, isError } = await callTool(full, "apps_get", {
			appId: "../settings",
		});
		expect(isError).toBe(true);
		expect(first).toContain("Use apps_list");
	});

	it("answers 401 without a valid key, also to a signed-in person", async () => {
		const revoked = await ApiKeysService.create(getTestWorkspaceId(), "old");
		keyIds.push(revoked.id);
		await ApiKeysService.revoke(getTestWorkspaceId(), revoked.id);

		const refused: Record<string, string>[] = [
			{},
			{ authorization: "Bearer ab_unknown" },
			{ authorization: "Bearer " },
			{ authorization: `Basic ${drafts}` },
			{ authorization: `Bearer ${revoked.token}` },
			{ "x-test-user-id": "test-user-001" },
		];
		for (const headers of refused) {
			const res = await post(headers);
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toBe("Bearer");
			expect(await res.json()).toEqual({
				code: "UNAUTHORIZED",
				data: {
					info: expect.stringContaining("Authorization: Bearer"),
					url: `${PANEL}/settings/agents`,
				},
			});
		}
		// The scheme is not case-sensitive in HTTP.
		expect((await post({ authorization: `bearer ${drafts}` })).status).toBe(
			200,
		);
	});

	it("answers a broken or too large body without a server error", async () => {
		const authorization = `Bearer ${drafts}`;
		expect((await post({ authorization }, "{ not json")).status).toBe(400);
		expect((await post({ authorization }, "")).status).toBe(400);
		expect((await post({ authorization }, `[${LIST_TOOLS}]`)).status).toBe(400);
		const huge = "x".repeat(10 * 1024 * 1024 + 1);
		expect((await post({ authorization }, huge)).status).toBe(413);
		// Sent in chunks, so without a length in the headers.
		const chunked = await fetch(url, {
			body: new Blob([huge]).stream(),
			headers: { authorization, "content-type": "application/json" },
			method: "POST",
		});
		expect(chunked.status).toBe(413);
	});

	it("refuses a request that is announced as too large without waiting for it", async () => {
		const { app } = await import("@/index");
		// The proxy in front cuts the body, so the rest never arrives.
		const res = await app.handle(
			new Request(url, {
				body: new ReadableStream({
					start: (c) => c.enqueue(new Uint8Array(8)),
				}),
				headers: {
					authorization: `Bearer ${drafts}`,
					"content-length": String(11 * 1024 * 1024),
				},
				method: "POST",
			}),
		);
		expect(res.status).toBe(413);
	});

	it("does not count a client that goes away while sending as a server error", async () => {
		const { app } = await import("@/index");
		const res = await app.handle(
			new Request(url, {
				body: new ReadableStream({
					pull: (controller) => controller.error(new Error("closed")),
				}),
				headers: { authorization: `Bearer ${drafts}` },
				method: "POST",
			}),
		);
		expect(res.status).toBe(400);
	});

	it("tells other methods, and a person with a browser, what this is", async () => {
		for (const method of ["GET", "DELETE", "PUT"]) {
			const res = await fetch(url, { method });
			expect(res.status).toBe(405);
			expect(res.headers.get("allow")).toBe("POST");
			expect(await res.text()).toContain(`${PANEL}/settings/agents`);
		}
	});
});
