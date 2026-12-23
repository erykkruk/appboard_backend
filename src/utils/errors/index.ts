import { status } from "elysia";

type ErrorData = { [key: string]: unknown; info?: string };

export const errors = {
	apiKeyAccess: { code: "API_KEY_ACCESS", status: 403 },
	badRequest: { code: "BAD_REQUEST", status: 400 },
	encryptionFailed: { code: "ENCRYPTION_FAILED", status: 500 },
	forbidden: { code: "FORBIDDEN", status: 403 },
	integrationRequired: { code: "INTEGRATION_REQUIRED", status: 403 },
	invalidScreenshotDimensions: {
		code: "INVALID_SCREENSHOT_DIMENSIONS",
		status: 422,
	},
	mailUnavailable: { code: "MAIL_UNAVAILABLE", status: 503 },
	notFound: { code: "NOT_FOUND", status: 404 },
	publishRunning: { code: "PUBLISH_RUNNING", status: 409 },
	rateLimitExceeded: { code: "RATE_LIMIT_EXCEEDED", status: 429 },
	somethingWentWrong: { code: "SOMETHING_WENT_WRONG", status: 500 },
	storeApiError: { code: "STORE_API_ERROR", status: 502 },
	storeConnectionFailed: { code: "STORE_CONNECTION_FAILED", status: 502 },
	storeUnavailable: { code: "STORE_UNAVAILABLE", status: 503 },
	unauthorized: { code: "UNAUTHORIZED", status: 401 },
	validationFailed: { code: "VALIDATION", status: 422 },
	vaultLocked: { code: "VAULT_LOCKED", status: 423 },
	vaultRequired: { code: "VAULT_REQUIRED", status: 428 },
} as const satisfies Record<
	string,
	{ code: string; data?: ErrorData; status: number }
>;

export function buildError(type: keyof typeof errors, data?: ErrorData): never {
	const error = errors[type];
	if (!error) {
		throw status(500, { code: errors.somethingWentWrong.code });
	}
	throw status(error.status, { code: error.code, data });
}

/** The `data` that buildError() was called with, or nothing for other errors. */
export function errorData(error: unknown): ErrorData {
	const response = (error as { response?: { data?: ErrorData } } | null)
		?.response;
	return response?.data ?? {};
}

/**
 * Pull a human-readable message out of whatever was thrown. buildError() throws
 * an Elysia status object whose message lives in `.response.data.info`; native
 * errors use `.message`; everything else falls back to its type and key names.
 */
export function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	const err = error as Record<string, unknown> | null;
	const response = err?.response as
		| { code?: string; data?: { info?: string } }
		| undefined;
	if (response?.data?.info) return response.data.info;
	if (response?.code) return response.code;
	if (typeof err?.message === "string") return err.message;
	// Names only: the values of an unknown object can be anything.
	const keys = Object.keys(Object(error)).slice(0, 20).join(", ");
	return `Unknown ${typeof error}${keys ? ` with ${keys}` : ""}`;
}
