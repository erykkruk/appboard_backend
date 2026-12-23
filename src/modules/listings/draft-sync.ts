import { and, type Column, eq, isNull } from "drizzle-orm";

/** The store does not tell a text that was never set from an empty one. */
export function sameText(a: unknown, b: unknown): boolean {
	return (a ?? "") === (b ?? "");
}

/**
 * A draft row is a full copy of the store text. When the store text changes
 * underneath it, only the fields the user edited may stay as they are: every
 * other field follows the store, so a later publish cannot send an old copy.
 *
 * Returns the draft fields that still hold the previous store value while the
 * store has a new one.
 */
export function untouchedFields<Field extends string>(
	fields: readonly Field[],
	draft: Partial<Record<Field, unknown>>,
	before: Partial<Record<Field, unknown>>,
	after: Partial<Record<Field, unknown>>,
): Partial<Record<Field, string | null>> {
	const moved: Partial<Record<Field, string | null>> = {};
	for (const field of fields) {
		const next = (after[field] ?? null) as string | null;
		if (!sameText(next, before[field]) && sameText(draft[field], before[field]))
			moved[field] = next;
	}
	return moved;
}

/**
 * Matches a draft row only while it holds the text that was sent. A publish
 * takes a while, and an edit saved in the meantime must stay pending.
 */
export function stillHolds<Field extends string>(
	table: Record<Field, Column>,
	fields: readonly Field[],
	sent: Record<Field, string | null>,
) {
	return and(
		...fields.map((field) => {
			const value = sent[field];
			return value === null ? isNull(table[field]) : eq(table[field], value);
		}),
	);
}
