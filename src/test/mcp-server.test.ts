import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createClient } from "@/mcp/client";
import { buildMcpServer, INSTRUCTIONS } from "@/mcp/server";
import {
	changedPart,
	compact,
	cut,
	fieldsNotInStore,
	listingLimits,
	thin,
	tooLongFields,
} from "@/mcp/shape";
import { tools } from "@/mcp/tools";

const PANEL = "https://panel.example.com";
const APP_ID = "b0000000-0000-0000-0000-000000000001";
const ROW_ID = "b0000000-0000-0000-0000-000000000002";

type Answer = { body: unknown; status?: number };

/** An MCP client talking to our server, with the API replaced by `answer`. */
async function connect(answer: (path: string) => Answer) {
	const server = buildMcpServer({
		client: createClient(
			{ apiKey: "ab_test", apiUrl: "http://api.example.com" },
			{
				fetcher: Object.assign(
					async (input: RequestInfo | URL, init?: RequestInit) => {
						const { method, url } = new Request(input, init);
						const { body, status } = answer(
							`${method} ${new URL(url).pathname}`,
						);
						return Response.json(body, { status });
					},
					{ preconnect: fetch.preconnect },
				),
				parseDate: false,
			},
		),
		panelUrl: PANEL,
	});
	const client = new Client({ name: "test", version: "1" });
	const [ours, theirs] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(ours), client.connect(theirs)]);
	return client;
}

async function callTool(
	name: string,
	args: Record<string, unknown>,
	answer: (path: string) => Answer,
) {
	const client = await connect(answer);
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

const refusal = (code: string, info?: string, url?: string) => ({
	body: { code, data: { info, url } },
	status: 403,
});

describe("MCP server", () => {
	it("introduces itself and shows every tool with a title and three hints", async () => {
		const client = await connect(() => ({ body: {} }));
		expect(client.getInstructions()).toBe(INSTRUCTIONS);
		const listed = (await client.listTools()).tools;
		expect(listed.map((tool) => tool.name).sort()).toEqual(
			tools.map((tool) => tool.name).sort(),
		);
		for (const tool of listed) {
			expect(tool.title?.length).toBeGreaterThan(0);
			expect(tool.annotations).toEqual({
				destructiveHint: expect.any(Boolean),
				openWorldHint: expect.any(Boolean),
				readOnlyHint: expect.any(Boolean),
				title: tool.title,
			});
		}
		await client.close();
	});

	it("marks what a customer sees as destructive and what only reads as read only", async () => {
		const client = await connect(() => ({ body: {} }));
		const listed = (await client.listTools()).tools;
		const hints = (name: string) =>
			listed.find((tool) => tool.name === name)?.annotations;
		for (const name of ["publishing_publish", "reviews_reply"]) {
			expect(hints(name)).toMatchObject({
				destructiveHint: true,
				openWorldHint: true,
				readOnlyHint: false,
			});
		}
		expect(hints("listings_update_draft")).toMatchObject({
			destructiveHint: false,
			openWorldHint: false,
			readOnlyHint: false,
		});
		// Exactly the tools that change nothing, in AppBoard or outside.
		expect(
			listed
				.filter((tool) => tool.annotations?.readOnlyHint)
				.map((tool) => tool.name)
				.sort(),
		).toEqual([
			"ai_generate_listing_field",
			"ai_generate_release_notes",
			"ai_suggest_keywords",
			"ai_translate_localization",
			"apps_get",
			"apps_list",
			"audit_get_suggestions",
			"changes_get",
			"daily_summary_get",
			"history_list",
			"listings_list",
			"publishing_validate_screenshot",
			"purchases_list",
			"research_keyword_scores",
			"research_run_get",
			"research_runs_list",
			"reviews_list",
			"reviews_ratings_summary",
			"store_performance_get",
			"tracking_check_status",
			"tracking_get_board",
			"tracking_get_by_version",
			"tracking_get_markets",
			"tracking_get_markets_history",
			"tracking_suggest_keywords",
			"workspace_status",
		]);
		await client.close();
	});

	it("puts JSON into the first block and the link for the user into the second", async () => {
		const { first, isError, link } = await callTool(
			"tracking_get_markets",
			{ appId: APP_ID },
			() => ({ body: { app: {}, lastRun: null, markets: [] } }),
		);
		expect(isError).toBe(false);
		expect(JSON.parse(first)).toEqual({ lastRun: null, markets: [] });
		// No country given and none in the answer: the page picks one.
		expect(link).toContain(
			`${PANEL}/apps/${APP_ID}/research?tab=keywords&kw=all\n`,
		);
	});

	it("fills the country of a link from the input or the answer", async () => {
		const board = (country: string) => ({
			body: {
				countries: [country],
				country,
				keywords: [],
				metadataGap: [],
				runs: [],
			},
		});
		const given = await callTool(
			"tracking_get_board",
			{ appId: APP_ID, country: "PL" },
			() => board("pl"),
		);
		expect(given.link).toContain("&country=pl\n");
		const picked = await callTool("tracking_get_board", { appId: APP_ID }, () =>
			board("de"),
		);
		expect(picked.link).toContain("&country=de\n");
	});

	it("tells what a person does instead when the key may not publish", async () => {
		const url = `${PANEL}/apps/${APP_ID}/publish`;
		const refused = () => refusal("API_KEY_ACCESS", "Give them the link.", url);

		const publish = await callTool(
			"publishing_publish",
			{ appId: APP_ID },
			refused,
		);
		expect(publish.isError).toBe(false);
		expect(JSON.parse(publish.first)).toEqual({
			note: "Give them the link.",
			published: false,
		});
		expect(publish.link).toContain(url);

		const reply = await callTool(
			"reviews_reply",
			{ appId: APP_ID, reviewId: ROW_ID, text: "Thank you" },
			refused,
		);
		expect(reply.isError).toBe(false);
		expect(JSON.parse(reply.first)).toEqual({
			note: "Give them the link.",
			replied: false,
			text: "Thank you",
		});

		const mark = await callTool(
			"listings_mark_published",
			{ appId: APP_ID },
			refused,
		);
		expect(JSON.parse(mark.first)).toMatchObject({ markedAsPublished: false });

		// Anywhere else a refusal is an error, still with the way out.
		const summary = await callTool(
			"daily_summary_update",
			{ enabled: true },
			refused,
		);
		expect(summary.isError).toBe(true);
		expect(summary.link).toContain(url);
		expect(mark.link).toContain("Every pending change");
	});

	it("says what to do about a refusal the user can solve", async () => {
		const failed = (answer: Answer, name = "publishing_publish") =>
			callTool(name, { appId: APP_ID }, () => answer);

		const vault = await failed(refusal("VAULT_LOCKED"));
		expect(vault.isError).toBe(true);
		expect(vault.first).toStartWith("AppBoard API error (403): ");
		expect(vault.first).toContain("passphrase");
		expect(vault.link).toContain(`${PANEL}/settings\n`);

		const byHand = await failed(refusal("INTEGRATION_REQUIRED"));
		expect(byHand.first).toContain("copies the texts");
		expect(byHand.link).toContain(`/apps/${APP_ID}/publish`);

		const missing = await failed(
			{
				body: { code: "NOT_FOUND", data: { info: "App not found" } },
				status: 404,
			},
			"apps_get",
		);
		expect(missing.first).toContain("Use apps_list");
		expect(missing.link).toBeNull();

		const noAi = await callTool(
			"ai_suggest_keywords",
			{ appName: "Trips" },
			() => ({
				body: {
					code: "BAD_REQUEST",
					data: {
						info: "OpenRouter API key not configured. Go to Settings to add it.",
					},
				},
				status: 400,
			}),
		);
		expect(noAi.first).toContain("Write the text yourself");
		expect(noAi.link).toContain(`${PANEL}/settings\n`);
	});

	it("does not send a long request back inside an error", async () => {
		const { first, isError } = await callTool(
			"apps_get",
			{ appId: APP_ID },
			() => ({
				body: { code: "VALIDATION", data: { info: "x".repeat(50_000) } },
				status: 422,
			}),
		);
		expect(isError).toBe(true);
		expect(first.length).toBeLessThan(1200);
	});
});

describe("Answer shaping", () => {
	it("cuts long texts and says how long they are", () => {
		expect(cut("short", 10)).toBe("short");
		expect(cut("a".repeat(20), 10)).toBe(
			`${"a".repeat(10)}... [20 characters]`,
		);
		expect(cut(null, 10)).toBeNull();
	});

	it("leaves out empty fields but keeps zero and false", () => {
		expect(
			compact({ a: null, b: "", c: [], d: 0, e: false, f: undefined, g: "x" }),
		).toEqual({ d: 0, e: false, g: "x" } as never);
	});

	it("thins a series but keeps its first and last point", () => {
		const points = Array.from({ length: 90 }, (_, i) => i);
		const few = thin(points, 8);
		expect(few.length).toBe(8);
		expect(few[0]).toBe(0);
		expect(few.at(-1)).toBe(89);
		expect(thin([1, 2], 8)).toEqual([1, 2]);
	});

	it("shows the changed part of a long text on both sides", () => {
		const text = "Plan a trip with friends. ".repeat(60);
		const part = changedPart(`${text}Old end.`, `${text}New end.`, 400);
		expect(part.shortened).toBe(true);
		expect(part.old).toEndWith("Old end.");
		expect(part.new).toEndWith("New end.");
		expect(part.new?.length).toBeLessThan(100);

		const inserted = changedPart(text, `${text}${text}`, 400);
		expect(inserted.new?.length).toBeLessThan(500);

		expect(changedPart("a", "b", 400)).toEqual({
			new: "b",
			old: "a",
			shortened: false,
		});
		expect(changedPart(null, text, 400).old).toBeNull();
	});

	it("takes the limits of a text from the store of the app", () => {
		expect(listingLimits("ios")).toMatchObject({
			keywords: 100,
			shortDesc: 30,
			title: 30,
		});
		expect(listingLimits("android")).toEqual({
			fullDesc: 4000,
			shortDesc: 80,
			title: 30,
		});
		const texts = { shortDesc: "x".repeat(50), title: "x".repeat(31) };
		expect(tooLongFields("android", texts)).toEqual([
			{ field: "title", length: 31, limit: 30 },
		]);
		expect(tooLongFields("ios", texts).map((row) => row.field)).toEqual([
			"shortDesc",
			"title",
		]);
	});

	it("knows which texts a store has no place for", () => {
		const fields = ["keywords", "title", "videoUrl"];
		expect(fieldsNotInStore("google_play", fields)).toEqual(["keywords"]);
		expect(fieldsNotInStore("app_store", fields)).toEqual(["videoUrl"]);
		expect(fieldsNotInStore("huawei_appgallery", fields)).toEqual([]);
	});
});
