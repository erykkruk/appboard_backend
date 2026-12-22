import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { extractAscError, isAscOutage } from "@/providers/app-store/asc-errors";
import { ASC_URL_BASE, createAscFetch } from "@/providers/app-store/asc-fetch";
import {
	clearAscTokenCache,
	getAscToken,
	invalidateAscToken,
} from "@/providers/app-store/asc-token";
import { OPTIONAL_READ } from "@/providers/app-store/asset-library";
import { createAppStoreClient } from "@/providers/app-store/client";
import type { AppStoreApiCredentials } from "@/providers/app-store/types";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

const CREDENTIALS: AppStoreApiCredentials = {
	issuerId: "issuer-1",
	keyId: "key-1",
	privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};

const originalFetch = globalThis.fetch;

function jsonResponse(status: number, headers: Record<string, string> = {}) {
	return new Response("{}", {
		headers: { "content-type": "application/json", ...headers },
		status,
	});
}

describe("App Store Connect token", () => {
	beforeEach(() => clearAscTokenCache());

	it("signs an ES256 token with the claims Apple requires", async () => {
		const token = await getAscToken(CREDENTIALS);

		const header = decodeProtectedHeader(token);
		expect(header.alg).toBe("ES256");
		expect(header.kid).toBe("key-1");

		const claims = decodeJwt(token);
		expect(claims.iss).toBe("issuer-1");
		expect(claims.aud).toBe("appstoreconnect-v1");

		const nowSeconds = Math.floor(Date.now() / 1_000);
		// Backdated to survive a local clock running ahead of Apple's.
		expect(claims.iat).toBeLessThan(nowSeconds);
		// Well inside Apple's 20-minute ceiling.
		expect(claims.exp as number).toBeLessThanOrEqual(nowSeconds + 1_200);
		expect(claims.exp as number).toBeGreaterThan(nowSeconds);
	});

	it("reuses a cached token instead of re-signing on every call", async () => {
		const first = await getAscToken(CREDENTIALS);
		const second = await getAscToken(CREDENTIALS);
		expect(second).toBe(first);
	});

	it("mints a fresh token after invalidation", async () => {
		const first = await getAscToken(CREDENTIALS);
		invalidateAscToken(CREDENTIALS);
		const second = await getAscToken(CREDENTIALS);
		expect(second).not.toBe(first);
	});

	it("does not share tokens between credentials", async () => {
		const first = await getAscToken(CREDENTIALS);
		const other = await getAscToken({ ...CREDENTIALS, keyId: "key-2" });
		expect(other).not.toBe(first);
	});
});

describe("App Store Connect fetch", () => {
	beforeEach(() => clearAscTokenCache());
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("authenticates App Store Connect requests", async () => {
		const seen: Array<Headers | undefined> = [];
		globalThis.fetch = (async (_url: string, options?: RequestInit) => {
			seen.push(options?.headers as Headers);
			return jsonResponse(200);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(seen[0]?.get("Authorization")).toStartWith("Bearer ");
	});

	it("never attaches the JWT to a pre-signed upload URL", async () => {
		const seen: Array<Headers | undefined> = [];
		globalThis.fetch = (async (_url: string, options?: RequestInit) => {
			seen.push(options?.headers as Headers);
			return jsonResponse(200);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		await ascFetch("https://upload.itunes.apple.com/upload/abc", {
			headers: new Headers({ "Content-Type": "image/png" }),
			method: "PUT",
		});

		expect(seen[0]?.get("Authorization")).toBeNull();
	});

	it("re-mints the token once when Apple rejects it, then replays", async () => {
		const tokens: string[] = [];
		let call = 0;

		globalThis.fetch = (async (_url: string, options?: RequestInit) => {
			call++;
			const headers = options?.headers as Headers;
			tokens.push(headers.get("Authorization") ?? "");
			return jsonResponse(call === 1 ? 401 : 200);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(response.status).toBe(200);
		expect(call).toBe(2);
		// The replay must not reuse the rejected token.
		expect(tokens[1]).not.toBe(tokens[0]);
	});

	it("gives up rather than looping forever on a persistent 401", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return jsonResponse(401);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(response.status).toBe(401);
		expect(call).toBe(2);
	});

	it("honours Retry-After on a 429 and retries", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return call === 1
				? jsonResponse(429, { "retry-after": "0" })
				: jsonResponse(200);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(response.status).toBe(200);
		expect(call).toBe(2);
	});

	it("does not retry a client error", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return jsonResponse(400);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(response.status).toBe(400);
		expect(call).toBe(1);
	});

	it("never replays a POST after a 5xx — Apple may have applied it", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return jsonResponse(503);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/appScreenshots`, {
			method: "POST",
		});

		// Retrying would duplicate the screenshot reservation / review submission.
		expect(response.status).toBe(503);
		expect(call).toBe(1);
	});

	it("limits how long a read may stay unanswered, but not a write", async () => {
		const signals: (AbortSignal | null | undefined)[] = [];
		globalThis.fetch = (async (_url: string, options?: RequestInit) => {
			signals.push(options?.signal);
			return jsonResponse(signals.length === 1 ? 503 : 200, {
				"retry-after": "0",
			});
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		await ascFetch(`${ASC_URL_BASE}/v1/apps`);
		await ascFetch(`${ASC_URL_BASE}/v1/apps/1`, { method: "PATCH" });

		expect(signals).toHaveLength(3);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		// A new limit per attempt, or the retries would share what is left of it.
		expect(signals[1]).not.toBe(signals[0]);
		expect(signals[2]).toBeUndefined();
	});

	it("does retry a GET after a 5xx", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return call === 1
				? jsonResponse(503, { "retry-after": "0" })
				: jsonResponse(200);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/apps`);

		expect(response.status).toBe(200);
		expect(call).toBe(2);
	});

	it("retries a POST that was throttled — a 429 never reached the handler", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return call === 1
				? jsonResponse(429, { "retry-after": "0" })
				: jsonResponse(201);
		}) as unknown as typeof fetch;

		const ascFetch = createAscFetch(CREDENTIALS);
		const response = await ascFetch(`${ASC_URL_BASE}/v1/appScreenshots`, {
			method: "POST",
		});

		expect(response.status).toBe(201);
		expect(call).toBe(2);
	});

	it("gives a read that the caller can do without fewer attempts", async () => {
		let call = 0;
		globalThis.fetch = (async () => {
			call++;
			return jsonResponse(503, { "retry-after": "0" });
		}) as unknown as typeof fetch;
		const client = await createAppStoreClient(CREDENTIALS);

		await client.readAll("apps", OPTIONAL_READ).catch(() => undefined);

		expect(call).toBe(2);
	});

	it("takes a 404 for a delete whose first attempt was applied unanswered", async () => {
		const answers = (statuses: number[]) => {
			globalThis.fetch = (async () =>
				jsonResponse(statuses.shift() ?? 500, {
					"retry-after": "0",
				})) as unknown as typeof fetch;
			return createAscFetch(CREDENTIALS)(
				`${ASC_URL_BASE}/v1/appScreenshots/1`,
				{
					method: "DELETE",
				},
			);
		};

		expect((await answers([503, 404])).status).toBe(204);
		expect((await answers([429, 404])).status).toBe(404);
		expect((await answers([404])).status).toBe(404);
	});

	it("keeps the status of an answer that is not Apple's JSON", async () => {
		globalThis.fetch = (async () =>
			new Response("upstream connect error", {
				headers: { "retry-after": "0" },
				status: 503,
				statusText: "Service Unavailable",
			})) as unknown as typeof fetch;
		const client = await createAppStoreClient(CREDENTIALS);

		const err = await client.readAll("apps").catch((e: unknown) => e);

		expect(isAscOutage(err)).toBe(true);
		expect(extractAscError(err)).toBe(
			"App Store Connect answered 503 Service Unavailable",
		);
	});
});
