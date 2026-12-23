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
	toJson,
	tooLongFields,
} from "@/mcp/shape";
import { tools } from "@/mcp/tools";

const PANEL = "https://panel.example.com";
const APP_ID = "b0000000-0000-0000-0000-000000000001";
const ROW_ID = "b0000000-0000-0000-0000-000000000002";

type Answer = { body: unknown; status?: number };

/** An MCP client talking to our server, with the API replaced by `answer`. */
async function connect(answer: (path: string, body?: unknown) => Answer) {
	const server = buildMcpServer({
		client: createClient(
			{ apiKey: "ab_test", apiUrl: "http://api.example.com" },
			{
				fetcher: Object.assign(
					async (input: RequestInfo | URL, init?: RequestInit) => {
						const request = new Request(input, init);
						const sent = await request.text();
						const { body, status } = answer(
							`${request.method} ${new URL(request.url).pathname}`,
							sent.startsWith("{") ? JSON.parse(sent) : undefined,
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
	answer: (path: string, body?: unknown) => Answer,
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
		// They set where reports are mailed to.
		for (const name of ["daily_summary_update", "tracking_update_config"]) {
			expect(hints(name)?.openWorldHint).toBe(true);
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
		expect(mark.link).toContain("What waits for publishing");

		// The tool knows the page of the setting better than the API.
		const config = await callTool(
			"tracking_update_config",
			{ appId: APP_ID, notifyEmail: "team@example.com" },
			refused,
		);
		expect(config.link).toContain("/research?tab=automation");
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

	it("names a field it does not know instead of dropping it", async () => {
		const { first, isError } = await callTool(
			"listings_update_draft",
			{ appId: APP_ID, language: "en-US", subtitle: "Plan with friends" },
			() => ({ body: {} }),
		);
		expect(isError).toBe(true);
		expect(first).toContain("subtitle");

		const nested = await callTool(
			"tracking_add_keywords",
			{
				appId: APP_ID,
				items: [{ country: "us", keywords: ["trip"], starred: true }],
			},
			() => ({ body: {} }),
		);
		expect(nested.isError).toBe(true);
		expect(nested.first).toContain("starred");
	});

	it("measures only in countries that have a store", async () => {
		const add = (country: string) =>
			callTool(
				"tracking_add_keywords",
				{ appId: APP_ID, items: [{ country, keywords: ["trip"] }] },
				() => ({
					body: {
						results: [
							{ added: ["trip"], country: "gb", rejected: [], skipped: [] },
						],
						totals: { added: 1, rejected: 0, skipped: 0 },
					},
				}),
			);
		const unknown = await add("uk");
		expect(unknown.isError).toBe(true);
		expect(unknown.first).toContain("gb");
		// Google Play is there, the App Store is not.
		expect((await add("bd")).isError).toBe(false);
		expect(JSON.parse((await add("GB")).first).results).toEqual([
			{ added: 1, country: "gb", rejected: [], skipped: [] },
		]);
	});

	it("shows characters a person would not see", async () => {
		const hidden = "\u2028Link \u202e\u0085\u{e0041}";
		const { first } = await callTool("apps_get", { appId: APP_ID }, () => ({
			body: { app: { id: APP_ID, name: `Trips${hidden}`, store: {} } },
		}));
		expect(first).toContain("\\u2028Link \\u202e\\u0085\\udb40\\udc41");
		expect(JSON.parse(first).app.name).toBe(`Trips${hidden}`);
	});

	it("starts with what the key may do and what is switched off", async () => {
		const status = async (access: string, ai: boolean) => {
			const { first } = await callTool("workspace_status", {}, (path) => {
				if (path.endsWith("/api-keys/current")) return { body: { access } };
				if (path.endsWith("/features")) {
					return {
						body: {
							features: {
								AI: ai,
								HISTORY: true,
								LISTINGS: true,
								PUBLISHING: true,
								PURCHASES: true,
								RESEARCH: true,
								REVIEWS: true,
							},
						},
					};
				}
				if (path.endsWith("/stores")) {
					return { body: { stores: [{ name: "Play" }] } };
				}
				if (path.endsWith("/vault/status")) return { body: { exists: false } };
				return ai ? { body: { configured: true } } : refusal("DISABLED");
			});
			return JSON.parse(first) as { keyAccess: string; notes: string[] };
		};
		expect(await status("full", true)).toMatchObject({
			keyAccess: "full",
			notes: [],
		});
		const limited = await status("drafts", false);
		expect(limited.keyAccess).toBe("drafts");
		expect(limited.notes).toEqual([
			expect.stringContaining("cannot publish or reply"),
			expect.stringContaining("refused: AI."),
		]);
	});

	it("recommends only keywords the app can win", async () => {
		const score = (keyword: string, rest: object) => ({
			appRank: null,
			classification: "moderate",
			competitors: [],
			difficulty: 30,
			keyword,
			popularity: 40,
			...rest,
		});
		const report = (path: string) =>
			path.endsWith("/tracking")
				? { body: { keywords: [{ country: "us", keyword: "travel" }] } }
				: audit;
		const audit = {
			body: {
				report: {
					country: "us",
					keywords: [
						score("trip budget", {}),
						score("travel", { difficulty: 92 }),
						score("my trips", { appRank: 8, difficulty: 92 }),
						score("rare words", { popularity: 5 }),
						score("bank app", {}),
						score("old trips", { appRank: 5, classification: "avoid" }),
						score("refused", { difficulty: 0, error: "HTTP 403" }),
					],
					keywordsSupported: true,
					recommendable: [
						"trip budget",
						"travel",
						"my trips",
						"rare words",
						"old trips",
						"refused",
					],
					store: { issues: [], strengths: [] },
				},
				status: "ready",
			},
		};
		const { first } = await callTool("audit_get", { appId: APP_ID }, report);
		const { keywords } = JSON.parse(first) as {
			keywords: {
				keyword: string;
				recommended?: boolean;
				tracked?: boolean;
			}[];
		};
		// The report was written before the audit started to track.
		expect(
			keywords.filter((row) => row.tracked).map((row) => row.keyword),
		).toEqual(["travel"]);
		expect(
			keywords.filter((row) => row.recommended).map((row) => row.keyword),
		).toEqual(["trip budget", "my trips"]);
		expect(keywords[0]).toMatchObject({ appRank: null });
		// Zeros of a refused search would read as an easy keyword.
		expect(keywords.at(-1)).toEqual({
			error: "HTTP 403",
			keyword: "refused",
		} as never);

		const details = await callTool(
			"audit_get",
			{ appId: APP_ID, details: true },
			report,
		);
		expect(details.first).toContain('"difficulty":92');
		expect(details.first).not.toContain("competitors");
		expect(details.first).toContain('"tracked":["travel"]');
	});

	it("does not pass a refused keyword search off as an easy keyword", async () => {
		const { first } = await callTool(
			"research_keyword_scores",
			{ country: "US", keywords: ["trip"] },
			() => ({
				body: {
					scores: [
						{
							competitors: [],
							difficulty: 0,
							error: "iTunes API HTTP 403",
							keyword: "trip",
						},
					],
				},
			}),
		);
		expect(JSON.parse(first)).toEqual({
			country: "us",
			scores: [{ error: "iTunes API HTTP 403", keyword: "trip" }],
		});
	});

	it("marks removed keywords and old positions on the board", async () => {
		const row = (keyword: string, measuredAt: string | null, id = ROW_ID) => ({
			bestPosition: null,
			keyword,
			keywordId: id || null,
			latestPosition: measuredAt ? 7 : null,
			measuredAt,
		});
		const { first } = await callTool(
			"tracking_get_board",
			{ appId: APP_ID, country: "us" },
			() => ({
				body: {
					countries: ["us"],
					country: "us",
					keywords: [
						row("new", "2026-12-22T00:10:00.000Z"),
						// The same check, before midnight.
						row("evening", "2026-12-21T23:10:00.000Z"),
						row("old", "2026-12-02T23:10:00.000Z"),
						row("removed", "2026-12-22T00:10:00.000Z", ""),
						row("never", null),
					],
					metadataGap: [{ keyword: "old" }, { keyword: "never" }],
					runs: [{ day: "2026-12-22" }, { day: "2026-12-21" }],
				},
			}),
		);
		const board = JSON.parse(first) as {
			keywords: Record<string, unknown>[];
			targetedNotRanked: string[];
		};
		const marked = (key: string) =>
			board.keywords.filter((k) => k[key]).map((k) => k.keyword);
		expect(marked("measuredOn")).toEqual(["old"]);
		expect(marked("notTracked")).toEqual(["removed"]);
		expect(marked("neverMeasured")).toEqual(["never"]);
		expect(board.targetedNotRanked).toEqual(["old"]);
	});

	it("gives back what a rollback replaces and names what comes with it", async () => {
		const rollback = async (draft: object, connectionMode = "public") => {
			const { first } = await callTool(
				"history_rollback",
				{ appId: APP_ID, historyId: ROW_ID },
				(path) => {
					if (path.endsWith("/listings")) {
						const live = { language: "pl", source: "remote", title: "Live" };
						return {
							body: {
								listings: [
									{ ...live, fullDesc: "New" },
									{
										fullDesc: "New",
										...draft,
										language: "pl",
										source: "draft",
									},
								],
							},
						};
					}
					if (path.endsWith("/history")) {
						const entry = { field: "title", id: ROW_ID, language: "pl" };
						return { body: { history: [{ ...entry, oldValue: "Before" }] } };
					}
					if (path.endsWith("/rollback"))
						return { body: { replacedVersionDraft: { title: "Version" } } };
					return { body: { app: { store: { connectionMode } } } };
				},
			);
			return JSON.parse(first) as Record<string, unknown>;
		};
		expect(await rollback({ isDirty: true, title: "Waiting" })).toMatchObject({
			replacedDraft: { title: "Waiting" },
			replacedVersionDraft: { title: "Version" },
		});
		const sent = { fullDesc: "Old", isDirty: false, title: "Live" };
		const clean = await rollback(sent);
		expect(clean.replacedDraft).toBeUndefined();
		expect(clean.alsoPending).toEqual(["fullDesc"]);
		// A connected store starts the draft from the store text.
		expect((await rollback(sent, "api")).alsoPending).toBeUndefined();
	});

	it("passes on why a rollback was refused", async () => {
		const entry = { field: "title", id: ROW_ID, language: "pl" };
		const { first, isError } = await callTool(
			"history_rollback",
			{ appId: APP_ID, historyId: ROW_ID },
			(path) =>
				path.startsWith("POST")
					? {
							body: { code: "BAD_REQUEST", data: { info: "Not recorded" } },
							status: 400,
						}
					: {
							body: {
								app: {},
								history: [{ ...entry, oldValue: null }],
								listings: [],
							},
						},
		);
		expect(isError).toBe(true);
		expect(first).toContain("Not recorded");
	});

	it("says what a translation replaced, started from and brings along", async () => {
		const long = "x".repeat(8000);
		let translated = false;
		const { first } = await callTool(
			"listings_translate_from",
			{ appId: APP_ID, language: "en-US" },
			(path) => {
				if (path.startsWith("POST")) {
					translated = true;
					return {
						body: {
							results: {
								"de-DE": { replacedVersionDraft: { fullDesc: "Neu" } },
								fr: { replacedVersionDraft: { fullDesc: long } },
								it: {},
								pl: { replacedVersionDraft: { fullDesc: "Z wersji" } },
							},
							translated: 4,
						},
					};
				}
				if (!path.endsWith("/listings")) {
					const store = { connectionMode: "public" };
					return { body: { app: { platform: "ios", store } } };
				}
				const target = (language: string, texts: object, isDirty: boolean) => ({
					...texts,
					...(translated && { fullDesc: `AI ${language}` }),
					isDirty: translated || isDirty,
					language,
					source: "draft",
				});
				const store = (language: string, texts: object) => ({
					...texts,
					language,
					source: "remote",
				});
				return {
					body: {
						listings: [
							store("en-US", { fullDesc: "Now", title: "Trips" }),
							{
								...store("en-US", { fullDesc: "Before", title: "Trips" }),
								isDirty: false,
								source: "draft",
							},
							target("pl", { fullDesc: "Moje" }, true),
							store("de-DE", { fullDesc: "Alt", whatsNew: "2.5" }),
							target("de-DE", { fullDesc: "Alt", whatsNew: "2.4" }, false),
							target("fr", { fullDesc: long }, true),
							target("it", { fullDesc: long }, true),
						],
					},
				};
			},
		);
		expect(JSON.parse(first)).toMatchObject({
			alsoPending: [{ fields: ["whatsNew"], language: "de-DE" }],
			olderSource: ["fullDesc"],
			replacedDrafts: [
				{
					fullDesc: "Moje",
					language: "pl",
					replacedVersionDraft: { fullDesc: "Z wersji" },
				},
				{ language: "de-DE", replacedVersionDraft: { fullDesc: "Neu" } },
				// The same text waited in both editors.
				{ fullDesc: long, language: "fr" },
				// The answer has room for some long texts, not for every language.
				{ language: "it", notShown: ["fullDesc"] },
			],
		});
	});

	it("shows an earlier draft once the store text has changed", async () => {
		const list = async (input: object, connectionMode = "public") => {
			const row = (language: string, source: string, title: string) => ({
				isDirty: false,
				language,
				source,
				title,
			});
			const { first } = await callTool(
				"listings_list",
				{ appId: APP_ID, ...input },
				() => ({
					body: {
						app: { store: { connectionMode } },
						listings: [
							row("en-US", "remote", "Now"),
							row("en-US", "draft", "Before"),
							row("pl", "remote", "Same"),
							row("pl", "draft", "Same"),
						],
					},
				}),
			);
			const { listings } = JSON.parse(first) as {
				listings: { language: string; olderThanStore?: string[] }[];
			};
			return listings;
		};
		const rows = await list({});
		expect(rows.map((row) => row.language)).toEqual(["en-US", "en-US", "pl"]);
		expect(rows.map((row) => row.olderThanStore)).toEqual([
			undefined,
			["title"],
			undefined,
		]);
		// The language counts with details too.
		expect(await list({ details: true, language: "pl" })).toHaveLength(2);
		// It never goes out again when the next draft starts from the store text.
		expect(await list({}, "api")).toHaveLength(2);
	});

	it("names old drafts and fields with two waiting texts", async () => {
		const change = (
			language: string,
			field: string,
			source: string,
			isLeftover?: boolean,
		) => ({
			diffs: [{ field, newValue: `${source} text`, oldValue: "Store", source }],
			fields: [field],
			...(isLeftover && { isLeftover }),
			language,
		});
		const read = async (changes: object[], input: object = {}) => {
			const { first } = await callTool(
				"changes_get",
				{ appId: APP_ID, ...input },
				() => ({
					body: {
						assets: { count: 0 },
						listings: { changes },
						version: null,
					},
				}),
			);
			return JSON.parse(first) as Record<string, unknown>;
		};
		const twice = [
			change("en-US", "fullDesc", "listing", true),
			change("en-US", "description", "version"),
			change("pl", "title", "listing"),
			change("pl", "whatsNew", "version"),
		];
		expect(await read(twice)).toMatchObject({
			count: 4,
			editedTwice: [{ field: "fullDesc", language: "en-US" }],
			leftovers: [{ fields: ["fullDesc"], language: "en-US" }],
		});
		const pl = await read(twice, { language: "pl" });
		expect(pl.editedTwice).toBeUndefined();
		expect(pl.leftovers).toBeUndefined();
	});

	it("says whether a language without any text left is gone", async () => {
		const save = async (sent: object, listing: object, inStore: boolean) => {
			const { first } = await callTool(
				"listings_update_draft",
				{ appId: APP_ID, language: "de", ...sent },
				(path) => {
					if (path.startsWith("PUT")) return { body: { listing } };
					if (!path.endsWith("/listings")) {
						const app = { platform: "ios", store: { type: "app_store" } };
						return { body: { app } };
					}
					const live = { isDirty: false, language: "de", source: "remote" };
					return { body: { listings: inStore ? [live] : [] } };
				},
			);
			return JSON.parse(first).status as string;
		};
		const empty = { fullDesc: null, title: "" };
		expect(await save({ title: "" }, empty, false)).toStartWith("Removed");
		// In the store: an empty text is one more change to publish.
		expect(await save({ title: "" }, empty, true)).toContain("does not remove");
		const text = { fullDesc: "Text", title: "" };
		expect(await save({ title: "" }, text, false)).toBe(
			"Saved as a draft. Not published.",
		);
		// Settings of a language that has no texts yet.
		expect(
			await save({ translationInstructions: "Informal" }, empty, false),
		).toBe("Saved as a draft. Not published.");
	});

	it("filters reviews by day and by stars", async () => {
		const review = (id: string, rating: number, reviewDate: string) => ({
			id,
			rating,
			reviewDate,
		});
		const { first } = await callTool(
			"reviews_list",
			{ appId: APP_ID, maxRating: 2, since: "2026-12-01" },
			() => ({
				body: {
					countries: [],
					reviews: [
						review("a", 1, "2026-12-02T00:00:00.000Z"),
						review("b", 5, "2026-12-02T00:00:00.000Z"),
						review("c", 2, "2026-12-01T00:00:00.000Z"),
						review("d", 1, "2026-11-30T23:00:00.000Z"),
						{ id: "e", rating: 1, reviewDate: null },
					],
				},
			}),
		);
		const { reviews, total } = JSON.parse(first) as {
			reviews: { id: string }[];
			total: number;
		};
		expect(total).toBe(2);
		expect(reviews.map((row) => row.id)).toEqual(["a", "c"]);
	});

	it("says for which customers a publish is visible", async () => {
		const publish = async (
			type: "app_store" | "google_play",
			submittedForReview: boolean,
			status = "published",
		) => {
			const { first } = await callTool(
				"publishing_publish",
				{ appId: APP_ID },
				(path) =>
					path.startsWith("GET")
						? { body: { app: { store: { type } } } }
						: {
								body: {
									report: status
										? [{ kind: "listing", ref: "en-US", status }]
										: [],
									submittedForReview,
									versionLocalizations: { errors: [] },
								},
							},
			);
			return (JSON.parse(first) as { status: string }).status;
		};
		expect(await publish("google_play", false)).toBe("Sent to the store.");
		expect(await publish("app_store", false)).toContain("Not live yet");
		expect(await publish("app_store", true)).toContain("submitted for review");
		expect(await publish("app_store", false, "failed")).toContain("refused");
		expect(await publish("app_store", false, "")).toContain("nothing to");
		// The usual second step after a publish.
		expect(await publish("app_store", true, "")).toContain(
			"was submitted for review",
		);
	});

	it("leaves old drafts to the user and says why a version was not submitted", async () => {
		const publish = async (body: object) => {
			let sent: unknown;
			const { first } = await callTool(
				"publishing_publish",
				{ appId: APP_ID, submitForReview: true },
				(path, request) => {
					if (path.startsWith("GET")) {
						return { body: { app: { store: { type: "app_store" } } } };
					}
					sent = request;
					return {
						body: {
							report: [],
							submittedForReview: false,
							versionLocalizations: {},
							...body,
						},
					};
				},
			);
			return { answer: JSON.parse(first) as Record<string, unknown>, sent };
		};
		const { answer, sent } = await publish({
			leftovers: ["de-DE"],
			submitError: "Older texts are still waiting (de-DE).",
		});
		expect(sent).toEqual({ skipLeftovers: true, submitForReview: true });
		expect(answer.leftovers).toEqual(["de-DE"]);
		expect(answer.status).toStartWith(
			"The version was not submitted for review: Older texts are still waiting",
		);
		const refused = await publish({
			report: [{ kind: "listing", ref: "en-US", status: "published" }],
			submitError: "The build is missing.",
		});
		expect(refused.answer).not.toHaveProperty("leftovers");
		expect(refused.answer.status).toContain("The build is missing.");
		expect(refused.answer.status).toContain("Not live yet");
	});

	it("says after a failed publish that a part may have gone through", async () => {
		const { first, isError } = await callTool(
			"publishing_publish",
			{ appId: APP_ID },
			(path) =>
				path.startsWith("GET")
					? { body: { app: { store: { type: "app_store" } } } }
					: {
							body: {
								code: "STORE_API_ERROR",
								data: { info: "Review failed" },
							},
							status: 502,
						},
		);
		expect(isError).toBe(true);
		expect(first).toContain("Review failed");
		expect(first).toContain("may already be in the store");

		const off = await callTool("publishing_publish", { appId: APP_ID }, () =>
			refusal("FORBIDDEN", "Feature PUBLISHING is disabled"),
		);
		expect(off.first).toContain("is disabled");
		expect(off.first).not.toContain("may already be");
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

	it("escapes hidden characters and stays the same JSON", () => {
		const value = {
			text: "a\u2066b\u009fc\u{e007f}\u{e0100}\ufe00\u200b\ufeff \u0105 \u{1f600}\u200d\ufe0f",
		};
		const json = toJson(value);
		expect(json).toBe(
			'{"text":"a\\u2066b\\u009fc\\udb40\\udc7f\\udb40\\udd00\\ufe00\\u200b\\ufeff \u0105 \u{1f600}\u200d\ufe0f"}',
		);
		expect(JSON.parse(json)).toEqual(value);
		expect(toJson(undefined)).toBe("null");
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
		expect(part.old).toEndWith("Old end. [1568 characters in all]");
		expect(part.new).toEndWith("New end. [1568 characters in all]");
		expect(part.new?.length).toBeLessThan(130);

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
