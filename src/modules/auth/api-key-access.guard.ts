import Elysia from "elysia";
import { authGuard } from "@/modules/auth";
import { buildError } from "@/utils/errors";
import { panelUrl } from "@/utils/panel-url";

const APP_ROUTE = "/api/apps/:appId";

/**
 * Everything a `drafts` key may call besides reading: work that a person looks
 * at and publishes later. A route that is not listed is closed, so a new one
 * stays shut until someone checks what it does and adds it.
 */
const DRAFTS_KEY_ROUTES = new Set([
	// Apps and listing drafts
	"POST /api/apps",
	`PATCH ${APP_ROUTE}`,
	`POST ${APP_ROUTE}/history/:historyId/rollback`,
	`PUT ${APP_ROUTE}/listings/:language`,
	`POST ${APP_ROUTE}/listings/translate-field-from/:language`,
	`POST ${APP_ROUTE}/listings/translate-from/:language`,
	`POST ${APP_ROUTE}/publishing/screenshots/validate`,
	"POST /api/stores/import",

	// Keyword tracking. /tracking/daily-summary is left out: it takes an e-mail
	// address (see CLOSED_FIELDS).
	`POST ${APP_ROUTE}/tracking/check`,
	`PATCH ${APP_ROUTE}/tracking/config`,
	`PATCH ${APP_ROUTE}/tracking/keywords`,
	`POST ${APP_ROUTE}/tracking/keywords`,
	`DELETE ${APP_ROUTE}/tracking/keywords/:keywordId`,
	`PATCH ${APP_ROUTE}/tracking/keywords/:keywordId`,
	`POST ${APP_ROUTE}/tracking/keywords/bulk`,

	// Research. /research/visual is left out: the AI provider opens the image
	// addresses from the request, which is a way out for data as well.
	`POST ${APP_ROUTE}/research-runs/run`,
	"POST /api/research/analyze",
	"POST /api/research/compare",
	"POST /api/research/competitors",
	"POST /api/research/keyword-scores",
	"POST /api/research/keywords",
	"POST /api/research/markets",
	"POST /api/research/scrape",
	"POST /api/research/search",

	// AI texts: the answer goes back to the caller, nothing is saved
	"POST /api/ai/draft-reply",
	"POST /api/ai/generate-description",
	"POST /api/ai/generate-listing-field",
	"POST /api/ai/generate-privacy",
	"POST /api/ai/generate-purchase-field",
	"POST /api/ai/generate-release-notes",
	"POST /api/ai/monetization-chat",
	"POST /api/ai/purchase-quick-action",
	"POST /api/ai/suggest-category",
	"POST /api/ai/suggest-keywords",
	"POST /api/ai/translate",
	"POST /api/ai/translate-localization",
]);

/**
 * Body fields a `drafts` key may not send on a route that is open to it. A store
 * review can carry instructions, and an e-mail address is a way out for data.
 * So is a model that searches the web.
 */
const CLOSED_FIELDS = new Map([
	[
		`PATCH ${APP_ROUTE}/tracking/config`,
		{
			field: "notifyEmail",
			info: "This API key cannot set the e-mail address for reports. Leave out `notifyEmail`, or give the user the link: they set it in AppBoard.",
		},
	],
	[
		"POST /api/research/analyze",
		{
			field: "model",
			info: "This API key cannot choose the AI model. Leave out `model`: the one from the workspace settings is used.",
		},
	],
	[
		"POST /api/research/compare",
		{
			field: "model",
			info: "This API key cannot choose the AI model. Leave out `model`: the one from the workspace settings is used.",
		},
	],
]);

/** Reads that can answer with a key or a password, or that do more than read. */
const CLOSED_READS = new Set([
	// The App Review sign-in, and the review notes where people write it down
	`${APP_ROUTE}/publishing/versions/:versionId/review-detail`,
	`${APP_ROUTE}/purchases/:purchaseId`,
	`${APP_ROUTE}/purchases/:purchaseId/review-info`,
	`${APP_ROUTE}/subscription-groups/:groupId`,
	`${APP_ROUTE}/subscription-groups/:groupId/review-info`,
	// What people write to the planner, the App Review sign-in included
	"/api/ai/chat-history",
	// Learns what the account may do by creating a product in the store
	`${APP_ROUTE}/purchases/capabilities`,
	// For the person who runs the server
	"/api/system/logs",
	"/api/vault/params",
]);

function isOpen(method: string, route: string): boolean {
	if (method === "GET" || method === "HEAD") {
		return (
			!CLOSED_READS.has(route) && !`${route}/`.startsWith("/api/settings/")
		);
	}
	return DRAFTS_KEY_ROUTES.has(`${method} ${route}`);
}

/** The refusal for a body with a field this key may not send, if there is one. */
function closedField(method: string, route: string, body: unknown) {
	const closed = CLOSED_FIELDS.get(`${method} ${route}`);
	if (!closed || typeof body !== "object" || body === null) return null;
	return closed.field in body ? closed : null;
}

/** What the agent should tell the user, and the page where a person can do it. */
function refusal(route: string, appId: string): { info: string; url: string } {
	if (!route.startsWith(`${APP_ROUTE}/`)) {
		return {
			info: "This API key prepares drafts and cannot do this. Give the user the link: they can do it in AppBoard.",
			url: panelUrl(),
		};
	}
	const appUrl = panelUrl(`/apps/${encodeURIComponent(appId)}`);
	if (
		/\/(publishing\/.+|listings\/(.+\/)?(publish|mark-published))$/.test(route)
	) {
		return {
			info: "This API key prepares drafts and cannot publish. Give the user the link: they review the changes and publish there.",
			url: `${appUrl}/publish`,
		};
	}
	if (route === `${APP_ROUTE}/reviews/:reviewId/reply`) {
		return {
			info: "This API key cannot reply to reviews. Give the user the link and your text: they post the reply there.",
			url: `${appUrl}/reviews`,
		};
	}
	return {
		info: "This API key prepares drafts and cannot do this. Give the user the link: they can do it in AppBoard.",
		url: `${appUrl}/dashboard`,
	};
}

/**
 * Limits a `drafts` API key. A person's session and a `full` key pass untouched.
 */
export const apiKeyAccessGuard = new Elysia({ name: "api-key-access-guard" })
	.use(authGuard)
	// Before validation, unlike the other guards: a closed route says so even
	// when the body is wrong, so an agent does not repair a call it may not make.
	.onTransform(
		{ as: "scoped" },
		({ apiKeyAccess, body, params, request, route }) => {
			if (apiKeyAccess !== "drafts") return;

			// The pattern of the matched route, not the address: `listings/categories`
			// would pass for `listings/:language`.
			const pattern = route.replace(/\/$/, "");
			// A route without parameters has no `params` at all.
			const appId = params?.appId ?? "";
			if (!isOpen(request.method, pattern)) {
				buildError("apiKeyAccess", refusal(pattern, appId));
			}

			const closed = closedField(request.method, pattern, body);
			if (closed) {
				const { url } = refusal(pattern, appId);
				buildError("apiKeyAccess", { info: closed.info, url });
			}
		},
	);
