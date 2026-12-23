import { createHash } from "node:crypto";
import type {
	ApiClient,
	ApiResourceWithLinks,
} from "node-app-store-connect-api";
import {
	computeBackoffMs,
	isRetryableStatus,
	nextDelayMs,
	sleep,
} from "@/utils/backoff";
import { buildError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";
import {
	extractAscError,
	isAscNotFound,
	isAscOutage,
	MAX_ASC_OUTAGES,
} from "./asc-errors";

const log = createLogger("app-store-upload");

const MAX_ATTEMPTS_PER_PART = 5;

/** ~60s of processing, matching the library's old default. */
const DELIVERY_POLL_MAX_ATTEMPTS = 60;
const DELIVERY_POLL_INTERVAL_MS = 1_000;
const DELIVERY_POLL_MAX_READ_FAILURES = 3;

interface DeliveryState {
	errors?: Array<{ code?: string; description?: string }>;
	state?: string;
}

/** What one read of an uploaded asset says about Apple's processing. */
export type DeliveryOutcome =
	| { state: "complete" }
	| { state: "pending" }
	| { errors: unknown; state: "rejected" };

type ReadDeliveryOutcome = (
	attributes: Record<string, unknown> | undefined,
) => DeliveryOutcome;

interface UploadOperation {
	length: number;
	method: string;
	offset: number;
	requestHeaders: Array<{ name: string; value: string }>;
	url: string;
}

/**
 * Uploads the bytes of a reserved App Store Connect asset (screenshot, preview
 * or review attachment) and commits the reservation.
 *
 * Replaces the library's `uploadAsset()` for three reasons:
 *
 * 1. It commits with `sourceFileChecksum` (MD5 of the source file), which is how
 *    Apple verifies the delivered bytes — the library sends only
 *    `{ uploaded: true }`, so a corrupted upload could only be caught later via
 *    `assetDeliveryState`. It also gives us a checksum to dedupe against.
 * 2. Parts go sequentially with real backoff instead of a parallel, delay-free
 *    retry loop.
 * 3. A failed upload deletes the reservation instead of leaving an orphaned,
 *    never-committed asset row on Apple's side.
 *
 * The upload URLs are pre-signed and time-limited; per Apple's docs they must
 * NOT carry the JWT.
 */
export interface UploadPollOptions {
	intervalMs?: number;
	maxAttempts?: number;
}

export async function uploadAndCommitAsset(
	client: ApiClient,
	reservation: ApiResourceWithLinks,
	buffer: Buffer,
	label = "asset",
	pollOptions: UploadPollOptions = {},
): Promise<{ sourceFileChecksum: string }> {
	const sourceFileChecksum = md5(buffer);

	try {
		await uploadReservedParts(reservation, buffer, label);

		await client.update(reservation, {
			attributes: { sourceFileChecksum, uploaded: true },
		});

		await waitForDelivery(client, reservation, label, pollOptions);
	} catch (err) {
		await discardReservation(client, reservation, label);
		throw err;
	}

	return { sourceFileChecksum };
}

export function md5(buffer: Buffer): string {
	return createHash("md5").update(buffer).digest("hex");
}

/** Sends the bytes of a reservation to its pre-signed URLs, without committing. */
export async function uploadReservedParts(
	reservation: ApiResourceWithLinks,
	buffer: Buffer,
	label: string,
): Promise<void> {
	const operations = reservation.attributes?.uploadOperations as
		| UploadOperation[]
		| undefined;

	if (!operations?.length) {
		throw new Error(
			`${label} reservation ${reservation.type}/${reservation.id} has no uploadOperations`,
		);
	}

	for (const [index, operation] of operations.entries()) {
		await uploadPart(
			operation,
			buffer,
			`${label} part ${index + 1}/${operations.length}`,
		);
	}
}

/** Screenshots, previews and review attachments report `assetDeliveryState`. */
function readAssetDelivery(
	attributes: Record<string, unknown> | undefined,
): DeliveryOutcome {
	const delivery = attributes?.assetDeliveryState as DeliveryState | undefined;
	if (delivery?.state === "COMPLETE") return { state: "complete" };
	if (delivery?.state === "FAILED") {
		return { errors: delivery.errors, state: "rejected" };
	}
	return { state: "pending" };
}

/** Apple lists its reasons as `{ code, description }`, and sometimes none. */
export function rejection(label: string, errors: unknown): string {
	const reasons = (Array.isArray(errors) ? errors : [])
		.map((reason: { code?: string; description?: string } | null) =>
			(reason?.description || reason?.code || "").trim(),
		)
		.filter(Boolean);
	return `${label} was rejected by Apple: ${reasons.join(" ") || "Apple gave no reason"}`;
}

/**
 * Waits for Apple to finish processing the delivered bytes.
 *
 * Only `FAILED` means the asset is garbage and must be removed, which the caller
 * does when this throws. A slow queue or a hiccup on the read-back does NOT:
 * deleting there would destroy a successfully uploaded screenshot, which is
 * strictly worse than leaving one that is still processing. So a timeout is a
 * warning, not an error: the bytes are committed and Apple will finish on its own.
 */
export async function waitForDelivery(
	client: ApiClient,
	reservation: { id: string; links?: Record<string, string>; type: string },
	label: string,
	{
		intervalMs = DELIVERY_POLL_INTERVAL_MS,
		maxAttempts = DELIVERY_POLL_MAX_ATTEMPTS,
	}: UploadPollOptions = {},
	readOutcome: ReadDeliveryOutcome = readAssetDelivery,
): Promise<void> {
	const selfUrl =
		reservation.links?.self ?? `${reservation.type}/${reservation.id}`;

	let readFailures = 0;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			const asset = (await client.fetchJson(selfUrl)) as
				| { attributes?: Record<string, unknown> }
				| undefined;
			const outcome = readOutcome(asset?.attributes);

			if (outcome.state === "complete") return;

			if (outcome.state === "rejected") {
				throw new Error(rejection(label, outcome.errors));
			}

			readFailures = 0;
		} catch (err) {
			if (err instanceof Error && err.message.includes("rejected by Apple")) {
				throw err;
			}

			readFailures++;
			if (readFailures >= DELIVERY_POLL_MAX_READ_FAILURES) {
				log.warn(
					{ err, id: reservation.id, label },
					"Could not read asset delivery state; leaving the uploaded asset in place",
				);
				return;
			}
		}

		await sleep(intervalMs);
	}

	log.warn(
		{ id: reservation.id, label },
		"Asset still processing after the poll window; leaving it in place",
	);
}

async function uploadPart(
	operation: UploadOperation,
	buffer: Buffer,
	label: string,
): Promise<void> {
	const body = buffer.subarray(
		operation.offset,
		operation.offset + operation.length,
	);

	const headers = new Headers();
	for (const header of operation.requestHeaders ?? []) {
		headers.set(header.name, header.value);
	}

	for (let attempt = 1; ; attempt++) {
		let response: Response;
		try {
			response = await fetch(operation.url, {
				body: body as unknown as BodyInit,
				headers,
				method: operation.method,
			});
		} catch (err) {
			if (attempt >= MAX_ATTEMPTS_PER_PART) throw err;
			await sleep(computeBackoffMs(attempt));
			continue;
		}

		if (response.ok) return;

		const retryable = isRetryableStatus(response.status);
		if (!retryable || attempt >= MAX_ATTEMPTS_PER_PART) {
			throw new Error(
				`Failed uploading ${label}: ${response.status} ${response.statusText} ${await response.text()}`,
			);
		}

		const delay = nextDelayMs(attempt, response.headers.get("retry-after"));
		log.warn(
			{ attempt, delay, label, status: response.status },
			"Upload part failed, retrying",
		);
		await sleep(delay);
	}
}

/** Returns the error when the asset is still in the store, null when it is gone. */
export async function discardReservation(
	client: ApiClient,
	reservation: { id: string; type: string },
	label: string,
): Promise<unknown> {
	try {
		await client.remove({ id: reservation.id, type: reservation.type });
		log.info(
			{ id: reservation.id, label },
			"Discarded failed asset reservation",
		);
		return null;
	} catch (err) {
		log.warn(
			{ err, id: reservation.id, label },
			"Failed to discard asset reservation",
		);
		return err;
	}
}

/**
 * Takes back what a failed call has created, in the given order, and returns
 * what is still in the store. It stops once Apple does not answer: every
 * further delete would only wait through its own retries.
 */
export async function discardAll(
	client: ApiClient,
	resources: { id: string; type: string }[],
	label: string,
): Promise<{ id: string; type: string }[]> {
	const left: { id: string; type: string }[] = [];
	let outages = 0;
	for (const resource of resources) {
		if (outages >= MAX_ASC_OUTAGES) {
			left.push(resource);
			continue;
		}
		const error = await discardReservation(client, resource, label);
		if (!error || isAscNotFound(error)) {
			outages = 0;
			continue;
		}
		outages = isAscOutage(error) ? outages + 1 : 0;
		left.push(resource);
	}
	return left;
}

/**
 * Passes a failure on and says so when the listing could not be put back.
 * `maybeListed` also counts what Apple may have created without saying so.
 */
export function failAfterRollback(err: unknown, maybeListed: number): never {
	if (maybeListed === 0) throw err;
	buildError("storeApiError", {
		info: `${extractAscError(err)} (new screenshots that may still be on the listing: ${maybeListed})`,
		unavailable: isAscOutage(err),
	});
}
