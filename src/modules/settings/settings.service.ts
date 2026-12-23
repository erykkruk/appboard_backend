import { and, eq, inArray, ne } from "drizzle-orm";
import { AiErrors } from "@/modules/ai/ai-errors";
import { decrypt, encrypt } from "@/utils/crypto";
import { db } from "@/utils/db";
import { settings } from "@/utils/db/schema";
import { buildError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("settings");

const SENSITIVE_KEYS = ["OPENROUTER_API_KEY", "APPLE_ADS_PRIVATE_KEY"];
const MASK = "********";

function normalizeKey(key: string): string {
	return key.toUpperCase();
}

export class SettingsService {
	static async getAll(workspaceId: string) {
		const rows = await db
			.select()
			.from(settings)
			.where(eq(settings.workspaceId, workspaceId));
		return rows.map((row) => ({
			...row,
			value:
				row.isEncrypted || (row.value && SENSITIVE_KEYS.includes(row.key))
					? MASK
					: row.value,
		}));
	}

	static async get(workspaceId: string, key: string) {
		const k = normalizeKey(key);
		const [row] = await db
			.select()
			.from(settings)
			.where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, k)))
			.limit(1);

		if (!row) buildError("notFound", { info: `Setting '${k}' not found` });

		return {
			...row,
			value: row.isEncrypted ? decrypt(row.value!) : row.value,
		};
	}

	static async getRaw(
		workspaceId: string,
		key: string,
	): Promise<string | null> {
		const k = normalizeKey(key);
		const [row] = await db
			.select()
			.from(settings)
			.where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, k)))
			.limit(1);

		if (!row) return null;
		return row.isEncrypted && row.value ? decrypt(row.value) : row.value;
	}

	static async set(workspaceId: string, key: string, value: string) {
		const k = normalizeKey(key);
		const isEncrypted = SENSITIVE_KEYS.includes(k);

		if (isEncrypted && value === MASK) return { key: k, success: true };

		const storedValue = isEncrypted ? encrypt(value) : value;

		const existing = await db
			.select()
			.from(settings)
			.where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, k)))
			.limit(1);

		if (existing.length > 0) {
			await db
				.update(settings)
				.set({ isEncrypted, value: storedValue })
				.where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, k)));
		} else {
			await db.insert(settings).values({
				isEncrypted,
				key: k,
				value: storedValue,
				workspaceId,
			});
		}

		// A fresh key deserves a clean slate: the panel should not keep saying
		// the previous one was rejected until the next AI call happens.
		if (k === "OPENROUTER_API_KEY") AiErrors.clear(workspaceId);

		return { key: k, success: true };
	}

	static async delete(workspaceId: string, key: string) {
		const k = normalizeKey(key);
		await db
			.delete(settings)
			.where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, k)));
		return { key: k, success: true };
	}

	/**
	 * Bring every stored value of a sensitive key to the encrypted form. Runs at
	 * each start, does nothing when all of them are, and never stops the start.
	 * The old value is part of the WHERE clause, so a row that another instance
	 * or a user changed in the meantime stays as they wrote it.
	 */
	static async encryptStoredSecrets(): Promise<void> {
		try {
			const rows = await db
				.select({ id: settings.id, value: settings.value })
				.from(settings)
				.where(
					and(
						inArray(settings.key, SENSITIVE_KEYS),
						eq(settings.isEncrypted, false),
						ne(settings.value, ""),
					),
				);
			let count = 0;
			for (const { id, value } of rows) {
				if (!value) continue;
				const updated = await db
					.update(settings)
					.set({ isEncrypted: true, value: encrypt(value) })
					.where(
						and(
							eq(settings.id, id),
							eq(settings.isEncrypted, false),
							eq(settings.value, value),
						),
					)
					.returning({ id: settings.id });
				count += updated.length;
			}
			if (count > 0) log.info({ count }, "Stored settings encrypted");
		} catch (err) {
			// Only the database error code: the error itself names the parameters.
			const { cause } = err as { cause?: { code?: string; errno?: string } };
			log.error(
				{ code: cause?.errno ?? cause?.code },
				"Encrypting stored settings failed, next try at the next start",
			);
		}
	}

	static async update(workspaceId: string, data: Record<string, string>) {
		const entries = Object.entries(data);
		for (const [key, value] of entries) {
			await SettingsService.set(workspaceId, key, value);
		}
		const allSettings = await SettingsService.getAll(workspaceId);
		return { settings: allSettings, updated: entries.length };
	}
}
