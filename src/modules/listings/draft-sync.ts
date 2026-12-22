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
		const previous = before[field] ?? null;
		if (next !== previous && (draft[field] ?? null) === previous) {
			moved[field] = next;
		}
	}
	return moved;
}
