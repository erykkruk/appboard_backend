import { describe, expect, it } from "bun:test";
import type { ApiClient } from "node-app-store-connect-api";
import { readScreenshotSets } from "@/providers/app-store/screenshot-sets";

const link = (id: string) => ({ id, type: "appScreenshots" });

/** Sets as `appStoreVersionLocalizations/{id}/appScreenshotSets` answers them. */
function clientWith(
	sets: { displayType: string; linked?: string[]; stored: string[] }[],
	included: string[],
) {
	const calls: string[] = [];
	const client = {
		readAll: async (path: string) => {
			calls.push(path);
			const own = sets.find(({ displayType }) => path.includes(displayType));
			if (own) return { data: own.stored.map(link) };
			return {
				data: sets.map(({ displayType, linked }) => ({
					attributes: { screenshotDisplayType: displayType },
					id: displayType,
					relationships: linked && {
						appScreenshots: { data: linked.map(link) },
					},
				})),
				included: {
					appScreenshots: Object.fromEntries(
						included.map((id) => [id, link(id)]),
					),
				},
			};
		},
	};
	return { calls, client: client as unknown as ApiClient };
}

describe("reading the screenshot sets of a language", () => {
	it("takes the screenshots of every set from one request, in store order", async () => {
		const { calls, client } = clientWith(
			[
				{ displayType: "APP_IPHONE_65", linked: ["b", "a"], stored: [] },
				{ displayType: "APP_IPHONE_67", linked: [], stored: [] },
			],
			["a", "b"],
		);

		const sets = await readScreenshotSets(client, "loc-en");

		expect(sets.map((set) => set.screenshots.map(({ id }) => id))).toEqual([
			["b", "a"],
			[],
		]);
		expect(calls).toHaveLength(1);
	});

	it("reads a set on its own when the answer does not hold all of it", async () => {
		const { client } = clientWith(
			[
				{ displayType: "APP_IPHONE_65", stored: ["a", "b"] },
				{
					displayType: "APP_IPHONE_67",
					linked: ["c", "d"],
					stored: ["c", "d"],
				},
			],
			["c"],
		);

		const sets = await readScreenshotSets(client, "loc-en");

		expect(sets.map((set) => set.screenshots.map(({ id }) => id))).toEqual([
			["a", "b"],
			["c", "d"],
		]);
	});

	it("leaves out the set that mirrors the iPhone Duo placements", async () => {
		const { client } = clientWith(
			[{ displayType: "APP_IPHONE_DUO", linked: ["a"], stored: ["a"] }],
			["a"],
		);

		expect(await readScreenshotSets(client, "loc-en")).toEqual([]);
	});
});
