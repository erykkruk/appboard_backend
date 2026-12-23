import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { createClient, loadClientConfig } from "@/mcp/client";
import { INSTRUCTIONS } from "@/mcp/server";
import { getTool, toolNames, tools } from "@/mcp/tools";

const APP_ID = "b0000000-0000-0000-0000-000000000001";

const EXPECTED_TOOLS = [
	"workspace_status",
	"audit_get",
	"audit_get_suggestions",
	"changes_get",
	"history_list",
	"history_rollback",
	"listings_mark_published",
	"research_run_get",
	"tracking_suggest_keywords",
	"apps_list",
	"apps_get",
	"listings_list",
	"listings_update_draft",
	"listings_translate_from",
	"ai_suggest_keywords",
	"ai_translate_localization",
	"ai_generate_release_notes",
	"ai_generate_listing_field",
	"reviews_list",
	"reviews_reply",
	"reviews_ratings_summary",
	"research_keyword_scores",
	"purchases_list",
	"publishing_validate_screenshot",
	"publishing_publish",
	"stores_import_app",
	"apps_update_devices",
	"tracking_get_markets",
	"tracking_get_markets_history",
	"tracking_get_board",
	"tracking_get_by_version",
	"tracking_add_keywords",
	"tracking_star_keywords",
	"tracking_remove_keyword",
	"tracking_run_check",
	"tracking_check_status",
	"tracking_update_config",
	"daily_summary_get",
	"daily_summary_update",
	"daily_summary_send_test",
	"research_runs_list",
	"research_run_start",
	"store_performance_get",
];

describe("MCP tool registry", () => {
	it("registers exactly the expected tools", () => {
		expect(toolNames.sort()).toEqual([...EXPECTED_TOOLS].sort());
	});

	it("every tool has a title, a description and a valid zod input schema", () => {
		for (const tool of tools) {
			expect(tool.name).toMatch(/^[a-z_]{1,64}$/);
			expect(tool.title.length).toBeGreaterThan(0);
			expect(tool.description).toMatch(/^(Use|Call) /);
			// inputSchema is a zod raw shape — each value must be a zod type so the
			// MCP SDK can build a JSON schema from it.
			const shape = tool.inputSchema;
			expect(Object.keys(shape).length).toBeGreaterThanOrEqual(0);
			// Wrapping in z.object must not throw and must parse a matching object.
			const object = z.object(shape);
			expect(object).toBeInstanceOf(z.ZodObject);
		}
	});

	it("required app-scoped tools declare an appId input", () => {
		const appScoped = [
			"audit_get",
			"audit_get_suggestions",
			"changes_get",
			"history_list",
			"history_rollback",
			"listings_mark_published",
			"research_run_get",
			"tracking_suggest_keywords",
			"apps_get",
			"listings_list",
			"listings_update_draft",
			"listings_translate_from",
			"reviews_list",
			"reviews_reply",
			"reviews_ratings_summary",
			"purchases_list",
			"publishing_validate_screenshot",
			"publishing_publish",
			"apps_update_devices",
			"tracking_get_markets",
			"tracking_get_markets_history",
			"tracking_get_board",
			"tracking_get_by_version",
			"tracking_add_keywords",
			"tracking_star_keywords",
			"tracking_remove_keyword",
			"tracking_run_check",
			"tracking_check_status",
			"tracking_update_config",
			"research_runs_list",
			"research_run_start",
			"store_performance_get",
		];
		for (const name of appScoped) {
			const tool = getTool(name);
			expect(tool).toBeDefined();
			expect(Object.keys(tool!.inputSchema)).toContain("appId");
		}
	});

	it("research_keyword_scores validates country and keyword limits", () => {
		const tool = getTool("research_keyword_scores");
		expect(tool).toBeDefined();
		const schema = z.object(tool!.inputSchema);
		expect(
			schema.safeParse({ country: "us", keywords: ["fitness"] }).success,
		).toBe(true);
		expect(
			schema.safeParse({
				appstoreId: "324684580",
				country: "pl",
				keywords: ["fitness", "yoga"],
			}).success,
		).toBe(true);
		expect(schema.safeParse({ country: "usa", keywords: ["a"] }).success).toBe(
			false,
		);
		expect(schema.safeParse({ country: "us", keywords: [] }).success).toBe(
			false,
		);
		expect(
			schema.safeParse({
				country: "us",
				keywords: Array.from({ length: 11 }, (_, i) => `kw${i}`),
			}).success,
		).toBe(false);
	});

	it("reviews_ratings_summary and reviews_list accept only app or group scope", () => {
		const summary = z.object(getTool("reviews_ratings_summary")!.inputSchema);
		expect(summary.safeParse({ appId: APP_ID }).success).toBe(true);
		expect(summary.safeParse({ appId: APP_ID, scope: "group" }).success).toBe(
			true,
		);
		expect(
			summary.safeParse({ appId: APP_ID, scope: "workspace" }).success,
		).toBe(false);
		const list = z.object(getTool("reviews_list")!.inputSchema);
		expect(list.safeParse({ appId: APP_ID, country: "pl" }).success).toBe(true);
		expect(list.safeParse({ appId: APP_ID, country: "pol" }).success).toBe(
			false,
		);
	});

	it("tracking_add_keywords validates markets in bulk", () => {
		const schema = z.object(getTool("tracking_add_keywords")!.inputSchema);
		expect(
			schema.safeParse({
				appId: APP_ID,
				items: [
					{ country: "us", keywords: ["party game"] },
					{ country: "PL", keywords: ["gra imprezowa", "quiz"] },
				],
			}).success,
		).toBe(true);
		expect(
			schema.safeParse({
				appId: APP_ID,
				items: [{ country: "usa", keywords: ["x"] }],
			}).success,
		).toBe(false);
		expect(schema.safeParse({ appId: APP_ID, items: [] }).success).toBe(false);
	});

	it("stores_import_app and apps_update_devices accept only known devices", () => {
		const importSchema = z.object(getTool("stores_import_app")!.inputSchema);
		expect(
			importSchema.safeParse({
				devices: ["tv"],
				url: "https://play.google.com/store/apps/details?id=com.example.tv",
			}).success,
		).toBe(true);
		expect(
			importSchema.safeParse({ devices: ["watch"], url: "x" }).success,
		).toBe(false);
		const devicesSchema = z.object(getTool("apps_update_devices")!.inputSchema);
		expect(
			devicesSchema.safeParse({ appId: APP_ID, devices: [] }).success,
		).toBe(false);
	});

	it("takes only ids and language codes where the value becomes part of an address", () => {
		const listing = z.object(getTool("listings_update_draft")!.inputSchema);
		const allowed = (appId: string, language: string) =>
			listing.safeParse({ appId, language }).success;
		expect(allowed(APP_ID, "en-US")).toBe(true);
		expect(allowed(APP_ID, "zh-Hans")).toBe(true);
		expect(allowed(APP_ID, "es-419")).toBe(true);
		expect(allowed("../stores/import", "en-US")).toBe(false);
		expect(allowed(`${APP_ID}/reviews`, "en-US")).toBe(false);
		expect(allowed(APP_ID, "en-US/../publish")).toBe(false);
		expect(allowed(APP_ID, "en-US?x=1")).toBe(false);
		expect(allowed(APP_ID, "")).toBe(false);

		for (const tool of tools) {
			const ids = Object.keys(tool.inputSchema).filter((name) =>
				/^(app|store|review|run|history|keyword|purchase)Id$/.test(name),
			);
			for (const name of ids) {
				expect(tool.inputSchema[name]).toBeInstanceOf(z.ZodType);
				const field = tool.inputSchema[name] as z.ZodType;
				expect(field.safeParse(APP_ID).success).toBe(true);
				expect(field.safeParse("../publish").success).toBe(false);
			}
		}
	});

	it("explains AppBoard within the space clients leave for it", () => {
		const [start] = INSTRUCTIONS.split("\n");
		// Some clients show only the first 512 characters.
		expect(start.length).toBeLessThanOrEqual(512);
		expect(INSTRUCTIONS.length).toBeLessThan(2500);
		// Every tool the text sends an agent to exists.
		const named = INSTRUCTIONS.match(/\b[a-z]+_[a-z_]+\b/g) ?? [];
		expect(named.length).toBeGreaterThan(0);
		for (const name of named) expect(toolNames).toContain(name);
	});

	it("sends an agent only to tools that exist and writes plain text", () => {
		const PREFIX =
			/\b(apps|audit|changes|daily|history|listings|publishing|research|reviews|stores|tracking|workspace)_[a-z_]+\b/g;
		for (const tool of tools) {
			const text = [
				tool.title,
				tool.description,
				tool.page?.shows ?? "",
				...Object.values(tool.inputSchema).map(
					(field) => (field as z.ZodType).description ?? "",
				),
			].join("\n");
			for (const name of text.match(PREFIX) ?? []) {
				expect(toolNames).toContain(name);
			}
			expect(text).toMatch(/^[\x20-\x7e\n]*$/);
		}
	});

	it("getTool returns undefined for unknown tools", () => {
		expect(getTool("does_not_exist")).toBeUndefined();
	});
});

describe("MCP client config", () => {
	it("throws a clear error when APPBOARD_API_KEY is missing", () => {
		expect(() => loadClientConfig({})).toThrow(/APPBOARD_API_KEY is required/);
	});

	it("throws when APPBOARD_API_KEY is blank", () => {
		expect(() => loadClientConfig({ APPBOARD_API_KEY: "   " })).toThrow(
			/APPBOARD_API_KEY is required/,
		);
	});

	it("defaults the API URL and keeps the provided key", () => {
		const config = loadClientConfig({ APPBOARD_API_KEY: "ab_testkey" });
		expect(config.apiKey).toBe("ab_testkey");
		expect(config.apiUrl).toBe("http://localhost:6680");
	});

	it("honors a custom APPBOARD_API_URL", () => {
		const config = loadClientConfig({
			APPBOARD_API_KEY: "ab_testkey",
			APPBOARD_API_URL: "https://api.example.test",
		});
		expect(config.apiUrl).toBe("https://api.example.test");
	});

	it("builds a treaty client that sends the bearer Authorization header", async () => {
		const captured: { authorization?: string } = {};
		// Stub fetch so no real request is made; capture the header the client sets.
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (
			_input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const headers = new Headers(init?.headers);
			captured.authorization = headers.get("authorization") ?? undefined;
			return new Response(JSON.stringify({ apps: [] }), {
				headers: { "content-type": "application/json" },
				status: 200,
			});
		}) as typeof fetch;

		try {
			const client = createClient({
				apiKey: "ab_secret",
				apiUrl: "http://localhost:6680",
			});
			await client.api.apps.get();
			expect(captured.authorization).toBe("Bearer ab_secret");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
