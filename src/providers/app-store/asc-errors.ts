import { errorMessage } from "@/utils/errors";

interface AscApiError {
	code?: string;
	detail?: string;
	/** Apple lists the real reasons of a refused submission here, keyed by resource. */
	meta?: { associatedErrors?: Record<string, AscApiError[]> };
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

/** Said for everything that is left unsent once Apple stops answering. */
export const ASC_NOT_ANSWERING =
	"not sent, App Store Connect is not answering right now";

/**
 * Outages in a row after which a publish stops. Every request already waits
 * through its own retries, so going on would only repeat that wait per
 * language; a single one can be a hiccup.
 */
export const MAX_ASC_OUTAGES = 2;

/**
 * True when App Store Connect did not judge the request at all: throttled, down
 * or unreachable. The next request would most likely end the same way.
 *
 * `write` is for a PATCH: it is not repeated after a server error, so that
 * answer cost no waiting and may be about this one resource only.
 */
export function isAscOutage(
	err: unknown,
	{ write = false }: { write?: boolean } = {},
): boolean {
	const [first] = ascErrors(err);
	if (first) {
		const status = Number(first.status);
		return status === 429 || (!write && status >= 500);
	}
	// A failed connection carries a system code (ERR_* is the key signing).
	return (
		err instanceof Error &&
		"code" in err &&
		!String(err.code).startsWith("ERR_")
	);
}

/**
 * True when a write got no usable answer, so Apple may have applied it. A
 * throttled one never got that far.
 */
export function isAscUnconfirmed(err: unknown): boolean {
	return isAscOutage(err) && Number(ascErrors(err)[0]?.status) !== 429;
}

/** True when Apple says that the resource does not exist (any more). */
export function isAscNotFound(err: unknown): boolean {
	return Number(ascErrors(err)[0]?.status) === 404;
}

export function extractAscError(err: unknown): string {
	const errors = ascErrors(err).flatMap((e) => {
		const associated = Object.values(e.meta?.associatedErrors ?? {}).flat();
		return associated.length ? associated : [e];
	});

	if (errors.length) {
		return errors
			.map((e) => {
				const field = e.source?.pointer ?? e.source?.parameter;
				const message = e.detail || e.title || e.code || "Unknown error";
				return field ? `${message} (${field})` : message;
			})
			.join("; ");
	}

	return errorMessage(err);
}
