import { and, desc, eq } from "drizzle-orm";
import { ListingsService } from "@/modules/listings/listings.service";
import { db } from "@/utils/db";
import { listingHistory } from "@/utils/db/schema";
import { buildError } from "@/utils/errors";

export class HistoryService {
	static async getHistory(
		appId: string,
		filters?: { field?: string; language?: string },
	) {
		const conditions = [eq(listingHistory.appId, appId)];

		if (filters?.language) {
			conditions.push(eq(listingHistory.language, filters.language));
		}
		if (filters?.field) {
			conditions.push(eq(listingHistory.field, filters.field));
		}

		return db
			.select()
			.from(listingHistory)
			.where(and(...conditions))
			.orderBy(desc(listingHistory.createdAt));
	}

	static async rollback(appId: string, historyId: string) {
		const [entry] = await db
			.select()
			.from(listingHistory)
			.where(
				and(eq(listingHistory.id, historyId), eq(listingHistory.appId, appId)),
			)
			.limit(1);

		if (!entry) buildError("notFound", { info: "History entry not found" });

		// Null means that AppBoard had never read the text this change replaced.
		// Sending an empty one instead would remove it from the store.
		const { store } = await ListingsService.getAppWithStore(appId);
		if (entry.oldValue === null && store.connectionMode === "api") {
			buildError("badRequest", {
				info: "AppBoard did not know the text the store had before this change, so it cannot bring it back",
			});
		}

		await ListingsService.updateDraft(appId, entry.language, {
			[entry.field]: entry.oldValue ?? "",
		});

		return { success: true };
	}
}
