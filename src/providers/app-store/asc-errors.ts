interface AscApiError {
	code?: string;
	detail?: string;
	source?: { parameter?: string; pointer?: string };
	status?: string;
	title?: string;
}

/**
 * The ASC client attaches the parsed error body to `err.data`, so read that
 * rather than regex-scraping the message string. Apple often omits `detail` and
 * puts the useful part in `code` (e.g. `ENTITY_ERROR.ATTRIBUTE.REQUIRED`) plus
 * a `source.pointer` naming the offending field.
 */
function ascErrors(err: unknown): AscApiError[] {
	const data = (err as { data?: { errors?: AscApiError[] } }).data;
	if (data?.errors?.length) return data.errors;

	if (err instanceof Error) {
		try {
			const jsonMatch = err.message.match(/\{[\s\S]*\}/);
			if (jsonMatch) {
				const parsed = JSON.parse(jsonMatch[0]) as { errors?: AscApiError[] };
				if (parsed.errors?.length) return parsed.errors;
			}
		} catch {
			// Not a JSON body: fall through to the raw message.
		}
	}

	return [];
}

export function extractAscError(err: unknown): string {
	const errors = ascErrors(err);

	if (errors.length) {
		return errors
			.map((e) => {
				const field = e.source?.pointer ?? e.source?.parameter;
				const message = e.detail || e.title || e.code || "Unknown error";
				return field ? `${message} (${field})` : message;
			})
			.join("; ");
	}

	return err instanceof Error ? err.message : String(err);
}
