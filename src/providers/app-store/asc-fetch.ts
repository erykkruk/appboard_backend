import {
	computeBackoffMs,
	isRetryableStatus,
	nextDelayMs,
	sleep,
} from "@/utils/backoff";
import { createLogger } from "@/utils/logger";
import { getAscToken, invalidateAscToken } from "./asc-token";
import type { AppStoreApiCredentials } from "./types";

const log = createLogger("app-store-fetch");

export const ASC_URL_BASE = "https://api.appstoreconnect.apple.com";

/** Total attempts per request, including the first one. */
const MAX_ATTEMPTS = 6;

/**
 * How long one attempt may stay unanswered. Bun's own limit is minutes, which
 * with the retries would hold a publish for half an hour. Only for reads and
 * deletes: a write that was cut off here may still have been applied.
 */
const ATTEMPT_TIMEOUT_MS = 60_000;

/**
 * Verbs that are safe to repeat. A POST is not: Apple may have created the
 * resource and still answered 503, so replaying it would duplicate a screenshot
 * reservation or a review submission. Google's client draws the same line.
 */
const REPLAYABLE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

/**
 * A 429 never reaches the handler, so it is safe to retry for any verb.
 * A 5xx may mean the write landed, so only replay it for idempotent verbs.
 */
function shouldRetry(status: number, isReplayable: boolean): boolean {
	if (status === 429) return true;
	return isReplayable && isRetryableStatus(status);
}

/**
 * The library keeps the status of an error only when the body is Apple's JSON.
 * A gateway in front of the API answers with a page or a bare text instead, so
 * bring that into the same shape: the status decides what happens next.
 */
async function asAscError(response: Response): Promise<Response> {
	const { headers, status, statusText } = response;
	const body = await response.text();
	try {
		if (Array.isArray(JSON.parse(body)?.errors))
			return new Response(body, { headers, status, statusText });
	} catch {
		// Not JSON: described by its status below.
	}
	const title = `App Store Connect answered ${status} ${statusText}`.trim();
	// The library compares the content type literally.
	return new Response(
		JSON.stringify({ errors: [{ status: String(status), title }] }),
		{ headers: { "content-type": "application/json" }, status, statusText },
	);
}

/** The client library hands the options of a request through to `ascFetch`. */
export interface AscRequestOptions extends RequestInit {
	/** Fewer attempts, for a read that the caller can do without. */
	maxAttempts?: number;
}

export type AscFetch = (
	url: string,
	options?: AscRequestOptions,
) => Promise<Response>;

/**
 * The fetch implementation handed to `node-app-store-connect-api`.
 *
 * It replaces two behaviours of the library that are actively harmful:
 *
 * 1. Auth — the library signs one JWT per client and never refreshes it. We
 *    stamp every App Store Connect request with a cached token instead, and
 *    re-mint on a 401 rather than replaying the rejected token.
 * 2. Retries — the library re-fires 401/429/500 up to 11 times with *no* delay,
 *    which hammers Apple precisely while it is throttling us. We back off
 *    exponentially and honour `Retry-After`.
 *
 * Asset upload URLs (pre-signed, non-ASC hosts) pass through unauthenticated —
 * Apple's docs are explicit that they must not carry a JWT — but still get the
 * retry/backoff treatment.
 */
export function createAscFetch(credentials: AppStoreApiCredentials): AscFetch {
	return async function ascFetch(url, options) {
		const isAscRequest = url.startsWith(ASC_URL_BASE);
		const method = (options?.method ?? "GET").toUpperCase();
		const isReplayable = REPLAYABLE_METHODS.has(method);
		const maxAttempts = options?.maxAttempts ?? MAX_ATTEMPTS;
		let refreshedToken = false;
		let mayBeApplied = false;

		for (let attempt = 1; ; attempt++) {
			const requestOptions: RequestInit = { ...options };

			if (isAscRequest) {
				const headers = new Headers(options?.headers);
				headers.set(
					"Authorization",
					`Bearer ${await getAscToken(credentials)}`,
				);
				requestOptions.headers = headers;
				if (isReplayable)
					requestOptions.signal = AbortSignal.timeout(ATTEMPT_TIMEOUT_MS);
			}

			let response: Response;
			try {
				response = await fetch(url, requestOptions);
			} catch (err) {
				// A POST that never got a response may still have been applied by
				// Apple, so only replay it when the verb is safe to repeat.
				if (!isReplayable || attempt >= maxAttempts) throw err;
				mayBeApplied = true;
				const delay = computeBackoffMs(attempt);
				log.warn({ attempt, delay, err, url }, "Network error, retrying");
				await sleep(delay);
				continue;
			}

			// A token we believed was fresh was rejected — re-mint once and replay.
			// Safe for any verb: a 401 means Apple did not act on the request.
			if (response.status === 401 && isAscRequest && !refreshedToken) {
				refreshedToken = true;
				invalidateAscToken(credentials);
				log.warn({ url }, "App Store Connect rejected token, re-minting");
				continue;
			}

			if (
				!shouldRetry(response.status, isReplayable) ||
				attempt >= maxAttempts
			) {
				// The attempt that was not answered had removed it already.
				if (method === "DELETE" && response.status === 404 && mayBeApplied)
					return new Response(null, { status: 204 });
				return isAscRequest && !response.ok ? asAscError(response) : response;
			}
			mayBeApplied ||= response.status >= 500;

			const delay = nextDelayMs(attempt, response.headers.get("retry-after"));
			log.warn(
				{ attempt, delay, method, status: response.status, url },
				"App Store Connect request failed, backing off",
			);
			// Free the connection before sleeping — an undrained body pins a socket.
			await response.arrayBuffer().catch(() => undefined);
			await sleep(delay);
		}
	};
}
