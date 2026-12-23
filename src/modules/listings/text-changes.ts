import { eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { apps } from "@/utils/db/schema";
import { buildError } from "@/utils/errors";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A draft is read, compared with the store text and written back, in the
 * listing and in the version editor at once. So changes of the texts of an app
 * wait for each other, or one of two at the same moment is lost. `change` may
 * use only `tx`: another connection could wait for this one for ever.
 */
export async function changeTexts<T>(
	appId: string,
	change: (tx: Transaction) => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx
			.select({ id: apps.id })
			.from(apps)
			.where(eq(apps.id, appId))
			.for("no key update");
		return change(tx);
	});
}

/** Follows the reason when the store refused only a part of a language. */
export const OTHERS_SAVED = "(the other changes of this language were saved)";

/** Why a read of the store was refused or dropped. */
export const PUBLISH_RUNNING =
	"Changes of this app are being published. Sync again when that is done.";

const appsPublishing = new Set<string>();

/**
 * One publish of an app at a time. Each sends the texts of its own start, so of
 * two at once the one that began first could put its older text over a newer one.
 */
export async function publishAlone<T>(
	appId: string,
	publish: () => Promise<T>,
): Promise<T> {
	if (appsPublishing.has(appId)) {
		buildError("publishRunning", {
			info: "Changes of this app are being published already. Try again when that is done.",
		});
	}
	appsPublishing.add(appId);
	try {
		return await publish();
	} finally {
		appsPublishing.delete(appId);
	}
}

const publishes = new Map<string, { ended: number; running: number }>();

/** Marks the time in which texts of the app are on their way to the store. */
export async function whilePublishing<T>(
	appId: string,
	work: () => Promise<T>,
): Promise<T> {
	const state = publishes.get(appId) ?? { ended: 0, running: 0 };
	publishes.set(appId, state);
	state.running++;
	try {
		return await work();
	} finally {
		state.running--;
		state.ended++;
	}
}

/**
 * Tells whether a publish of the app was running at any time since this call.
 * What was read from the store meanwhile can be the text from before it.
 */
export function watchPublishes(appId: string): () => boolean {
	const ended = publishes.get(appId)?.ended ?? 0;
	return () => {
		const state = publishes.get(appId);
		return !!state && (state.running > 0 || state.ended !== ended);
	};
}
