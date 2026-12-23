import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import { AppleAdsService } from "@/modules/apple-ads/apple-ads.service";
import { settingsController } from "@/modules/settings";
import { SettingsService } from "@/modules/settings/settings.service";
import { decrypt, encrypt } from "@/utils/crypto";
import { db } from "@/utils/db";
import { settings } from "@/utils/db/schema";
import {
	authGuard,
	authRequest,
	authRequestB,
	cleanupSettings,
	getTestWorkspaceId,
	getTestWorkspaceIdB,
} from "./setup";

const TEST_KEYS = [
	"APPLE_ADS_CLIENT_ID",
	"APPLE_ADS_KEY_ID",
	"APPLE_ADS_PRIVATE_KEY",
	"APPLE_ADS_TEAM_ID",
	"APP_THEME",
	"FEATURE_FLAG_A",
	"FEATURE_FLAG_B",
	"OPENROUTER_API_KEY",
];

describe("Settings module", () => {
	const app = new Elysia()
		.use(authGuard)
		.group("/api", (app) => app.use(settingsController));

	afterAll(async () => {
		await cleanupSettings(TEST_KEYS);
		await cleanupSettings(TEST_KEYS, getTestWorkspaceIdB());
	});

	it("PUT /api/settings/:key sets a setting", async () => {
		const response = await app
			.handle(
				authRequest("http://localhost/api/settings/APP_THEME", {
					body: JSON.stringify({ value: "dark" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			)
			.then((res) => res.json());

		expect(response.success).toBe(true);
		expect(response.key).toBe("APP_THEME");
	});

	it("GET /api/settings/:key gets a setting", async () => {
		const response = await app
			.handle(authRequest("http://localhost/api/settings/APP_THEME"))
			.then((res) => res.json());

		expect(response.setting).toBeDefined();
		expect(response.setting.key).toBe("APP_THEME");
		expect(response.setting.value).toBe("dark");
	});

	it("GET /api/settings lists all settings", async () => {
		const response = await app
			.handle(authRequest("http://localhost/api/settings"))
			.then((res) => res.json());

		expect(response.settings).toBeArray();
		expect(response.settings.length).toBeGreaterThanOrEqual(1);
	});

	it("PATCH /api/settings updates multiple settings", async () => {
		const response = await app
			.handle(
				authRequest("http://localhost/api/settings", {
					body: JSON.stringify({
						FEATURE_FLAG_A: "enabled",
						FEATURE_FLAG_B: "disabled",
					}),
					headers: { "Content-Type": "application/json" },
					method: "PATCH",
				}),
			)
			.then((res) => res.json());

		expect(response.updated).toBe(2);
	});

	it("PUT /api/settings/OPENROUTER_API_KEY encrypts sensitive values", async () => {
		await app.handle(
			authRequest("http://localhost/api/settings/OPENROUTER_API_KEY", {
				body: JSON.stringify({ value: "test-key-12345" }),
				headers: { "Content-Type": "application/json" },
				method: "PUT",
			}),
		);

		// The list endpoint should mask encrypted values
		const listRes = await app
			.handle(authRequest("http://localhost/api/settings"))
			.then((res) => res.json());

		const apiKeySetting = listRes.settings.find(
			(s: { key: string }) => s.key === "OPENROUTER_API_KEY",
		);
		expect(apiKeySetting).toBeDefined();
		expect(apiKeySetting.value).toBe("********");
		expect(apiKeySetting.isEncrypted).toBe(true);

		// The get endpoint should decrypt it
		const getRes = await app
			.handle(authRequest("http://localhost/api/settings/OPENROUTER_API_KEY"))
			.then((res) => res.json());

		expect(getRes.setting.value).toBe("test-key-12345");
	});

	it("PATCH with masked value '********' does not overwrite encrypted key", async () => {
		// First, set a real key
		await app.handle(
			authRequest("http://localhost/api/settings/OPENROUTER_API_KEY", {
				body: JSON.stringify({ value: "real-secret-key" }),
				headers: { "Content-Type": "application/json" },
				method: "PUT",
			}),
		);

		// Now PATCH with masked value (simulating frontend sending back masked data)
		await app.handle(
			authRequest("http://localhost/api/settings", {
				body: JSON.stringify({ OPENROUTER_API_KEY: "********" }),
				headers: { "Content-Type": "application/json" },
				method: "PATCH",
			}),
		);

		// The original value should still be intact
		const getRes = await app
			.handle(authRequest("http://localhost/api/settings/OPENROUTER_API_KEY"))
			.then((res) => res.json());

		expect(getRes.setting.value).toBe("real-secret-key");
	});

	it("PUT /api/settings/:key overwrites existing value", async () => {
		await app.handle(
			authRequest("http://localhost/api/settings/APP_THEME", {
				body: JSON.stringify({ value: "light" }),
				headers: { "Content-Type": "application/json" },
				method: "PUT",
			}),
		);

		const response = await app
			.handle(authRequest("http://localhost/api/settings/APP_THEME"))
			.then((res) => res.json());

		expect(response.setting.value).toBe("light");
	});

	it("encrypted key persists after re-reading", async () => {
		// Set the key
		await app.handle(
			authRequest("http://localhost/api/settings/OPENROUTER_API_KEY", {
				body: JSON.stringify({ value: "persist-test-key-999" }),
				headers: { "Content-Type": "application/json" },
				method: "PUT",
			}),
		);

		// Read it back multiple times to verify persistence
		for (let i = 0; i < 3; i++) {
			const res = await app
				.handle(authRequest("http://localhost/api/settings/OPENROUTER_API_KEY"))
				.then((r) => r.json());

			expect(res.setting.value).toBe("persist-test-key-999");
		}
	});

	describe("workspace isolation", () => {
		it("workspace B cannot see workspace A settings", async () => {
			// Set a value in workspace A
			await app.handle(
				authRequest("http://localhost/api/settings/APP_THEME", {
					body: JSON.stringify({ value: "dark" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			);

			// Workspace B should get a 404
			const res = await app.handle(
				authRequestB("http://localhost/api/settings/APP_THEME"),
			);

			expect(res.status).toBe(404);
		});

		it("workspace B settings are independent from workspace A", async () => {
			// Set different values in each workspace
			await app.handle(
				authRequest("http://localhost/api/settings/APP_THEME", {
					body: JSON.stringify({ value: "dark" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			);

			await app.handle(
				authRequestB("http://localhost/api/settings/APP_THEME", {
					body: JSON.stringify({ value: "light" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			);

			// Each workspace gets its own value
			const resA = await app
				.handle(authRequest("http://localhost/api/settings/APP_THEME"))
				.then((r) => r.json());
			const resB = await app
				.handle(authRequestB("http://localhost/api/settings/APP_THEME"))
				.then((r) => r.json());

			expect(resA.setting.value).toBe("dark");
			expect(resB.setting.value).toBe("light");
		});

		it("workspace B encrypted key is independent from workspace A", async () => {
			// Set different API keys per workspace
			await app.handle(
				authRequest("http://localhost/api/settings/OPENROUTER_API_KEY", {
					body: JSON.stringify({ value: "workspace-a-key" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			);

			await app.handle(
				authRequestB("http://localhost/api/settings/OPENROUTER_API_KEY", {
					body: JSON.stringify({ value: "workspace-b-key" }),
					headers: { "Content-Type": "application/json" },
					method: "PUT",
				}),
			);

			const resA = await app
				.handle(authRequest("http://localhost/api/settings/OPENROUTER_API_KEY"))
				.then((r) => r.json());
			const resB = await app
				.handle(
					authRequestB("http://localhost/api/settings/OPENROUTER_API_KEY"),
				)
				.then((r) => r.json());

			expect(resA.setting.value).toBe("workspace-a-key");
			expect(resB.setting.value).toBe("workspace-b-key");
		});

		it("listing settings only returns own workspace", async () => {
			const resA = await app
				.handle(authRequest("http://localhost/api/settings"))
				.then((r) => r.json());
			const resB = await app
				.handle(authRequestB("http://localhost/api/settings"))
				.then((r) => r.json());

			// Both should have settings but they should be different sets
			const aKeys = resA.settings.map((s: { key: string }) => s.key);
			const bKeys = resB.settings.map((s: { key: string }) => s.key);

			// Workspace A has more settings from earlier tests
			expect(aKeys).toContain("APP_THEME");
			expect(bKeys).toContain("APP_THEME");

			// Encrypted values are masked in both
			const aApiKey = resA.settings.find(
				(s: { key: string }) => s.key === "OPENROUTER_API_KEY",
			);
			const bApiKey = resB.settings.find(
				(s: { key: string }) => s.key === "OPENROUTER_API_KEY",
			);
			expect(aApiKey.value).toBe("********");
			expect(bApiKey.value).toBe("********");
		});
	});

	describe("sensitive keys", () => {
		const A = getTestWorkspaceId();
		const B = getTestWorkspaceIdB();

		const listed = async (request: Request, key: string) => {
			const { settings: rows } = (await app
				.handle(request)
				.then((res) => res.json())) as {
				settings: { isEncrypted: boolean; key: string; value: string }[];
			};
			return rows.find((row) => row.key === key);
		};

		/** Write a row directly, without the service. */
		const storePlain = async (workspaceId: string, key: string, value = "") => {
			await cleanupSettings([key], workspaceId);
			await db
				.insert(settings)
				.values({ isEncrypted: false, key, value, workspaceId });
		};

		const stored = async (workspaceId: string, key: string) => {
			const [row] = await db
				.select()
				.from(settings)
				.where(
					and(eq(settings.workspaceId, workspaceId), eq(settings.key, key)),
				);
			return row;
		};

		it.each([
			"OPENROUTER_API_KEY",
			"APPLE_ADS_PRIVATE_KEY",
		])("%s is stored encrypted and the mask does not overwrite it", async (key) => {
			await SettingsService.set(A, key, "first-value");
			const response = await app
				.handle(
					authRequest("http://localhost/api/settings", {
						body: JSON.stringify({ [key.toLowerCase()]: "********" }),
						headers: { "Content-Type": "application/json" },
						method: "PATCH",
					}),
				)
				.then((res) => res.json());
			expect(response.updated).toBe(1);

			const row = await stored(A, key);
			expect(row.isEncrypted).toBe(true);
			expect(decrypt(row.value ?? "")).toBe("first-value");
			expect(await SettingsService.getRaw(A, key)).toBe("first-value");
		});

		it("the list masks a sensitive key by its name as well", async () => {
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY", "plain-value");
			const list = "http://localhost/api/settings";
			expect(
				await listed(authRequest(list), "APPLE_ADS_PRIVATE_KEY"),
			).toMatchObject({ isEncrypted: false, value: "********" });

			// An empty value has nothing to hide and must not look configured.
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY");
			expect(
				await listed(authRequest(list), "APPLE_ADS_PRIVATE_KEY"),
			).toMatchObject({ value: "" });
		});

		it("the start-up step encrypts stored rows once", async () => {
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY", "apple-key-a");
			await storePlain(A, "OPENROUTER_API_KEY");
			await storePlain(A, "APPLE_ADS_CLIENT_ID", "client-a");
			await storePlain(A, "APPLE_ADS_KEY_ID", "key-a");
			await storePlain(A, "APPLE_ADS_TEAM_ID", "team-a");
			await storePlain(B, "APPLE_ADS_PRIVATE_KEY", "apple-key-b");
			await SettingsService.set(B, "OPENROUTER_API_KEY", "router-key-b");
			const encryptedBefore = await stored(B, "OPENROUTER_API_KEY");

			await SettingsService.encryptStoredSecrets();

			for (const [workspaceId, value] of [
				[A, "apple-key-a"],
				[B, "apple-key-b"],
			]) {
				const row = await stored(workspaceId, "APPLE_ADS_PRIVATE_KEY");
				expect(row.isEncrypted).toBe(true);
				expect(row.value).not.toContain(value);
				expect(decrypt(row.value ?? "")).toBe(value);
			}
			expect((await AppleAdsService.getCredentials(A))?.privateKey).toBe(
				"apple-key-a",
			);

			// Other keys, empty values and encrypted rows stay as they are.
			expect(await stored(A, "APPLE_ADS_CLIENT_ID")).toMatchObject({
				isEncrypted: false,
				value: "client-a",
			});
			expect(await stored(A, "OPENROUTER_API_KEY")).toMatchObject({
				isEncrypted: false,
				value: "",
			});
			expect(await stored(B, "OPENROUTER_API_KEY")).toEqual(encryptedBefore);

			// The second start finds nothing to do.
			const rows = () =>
				db
					.select()
					.from(settings)
					.where(inArray(settings.key, TEST_KEYS))
					.orderBy(settings.id);
			const afterFirst = await rows();
			await SettingsService.encryptStoredSecrets();
			expect(await rows()).toEqual(afterFirst);
		});

		it("two instances can run the start-up step at the same time", async () => {
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY", "apple-key-a");
			await storePlain(B, "APPLE_ADS_PRIVATE_KEY", "apple-key-b");

			await Promise.all(
				Array.from({ length: 4 }, () => SettingsService.encryptStoredSecrets()),
			);

			expect(await SettingsService.getRaw(A, "APPLE_ADS_PRIVATE_KEY")).toBe(
				"apple-key-a",
			);
			expect(await SettingsService.getRaw(B, "APPLE_ADS_PRIVATE_KEY")).toBe(
				"apple-key-b",
			);
		});

		it.each([
			{ isEncrypted: true, title: "encrypted" },
			{ isEncrypted: false, title: "plain" },
		])("a key saved $title while the start-up step runs is kept", async ({
			isEncrypted,
		}) => {
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY", "old-key");
			const { id } = await stored(A, "APPLE_ADS_PRIVATE_KEY");

			let step: Promise<void> | undefined;
			await db.transaction(async (tx) => {
				const value = isEncrypted ? encrypt("new-key") : "new-key";
				await tx
					.update(settings)
					.set({ isEncrypted, value })
					.where(eq(settings.id, id));
				// The step still reads the old row and then waits for this one.
				step = SettingsService.encryptStoredSecrets();
				await Bun.sleep(200);
			});
			await step;

			expect(await SettingsService.getRaw(A, "APPLE_ADS_PRIVATE_KEY")).toBe(
				"new-key",
			);
		});

		it("a failing start-up step does not stop the start", async () => {
			await storePlain(A, "APPLE_ADS_PRIVATE_KEY", "apple-key-a");
			const update = spyOn(db, "update").mockImplementation(() => {
				throw new Error("database unavailable");
			});
			try {
				await SettingsService.encryptStoredSecrets();
				expect(update).toHaveBeenCalledTimes(1);
			} finally {
				update.mockRestore();
			}
			expect(await stored(A, "APPLE_ADS_PRIVATE_KEY")).toMatchObject({
				isEncrypted: false,
				value: "apple-key-a",
			});
		});
	});
});
