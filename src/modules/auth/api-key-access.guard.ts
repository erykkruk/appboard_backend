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

	// Keyword tracking. The config route refuses `notifyEmail` by itself, and
	// /tracking/daily-summary is left out for the same reason: a store review
	// can carry instructions, and an e-mail address is a way out for data.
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

/** Reads that can answer with a key or a password. */
const CLOSED_READS = new Set([
	// The App Review sign-in, and the review notes where people write it down
	`${APP_ROUTE}/publishing/versions/:versionId/review-detail`,
	`${APP_ROUTE}/purchases/:purchaseId`,
	`${APP_ROUTE}/purchases/:purchaseId/review-info`,
	`${APP_ROUTE}/subscription-groups/:groupId`,
	`${APP_ROUTE}/subscription-groups/:groupId/review-info`,
	// For the person who runs the server
	"/api/system/logs",
	"/api/vault/params",
]);

function isOpen(method: string, route: string): boolean {
	if (method === "GET" || method === "HEAD") {
		return !CLOSED_READS.has(route) && !`${route}/`.startsWith("/api/settings/");
	}
	return DRAFTS_KEY_ROUTES.has(`${method} ${route}`);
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
	if (/\/(publishing\/.+|listings\/(.+\/)?(publish|mark-published))$/.test(route)) {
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
	.onTransform({ as: "scoped" }, ({ apiKeyAccess, params, request, route }) => {
		if (apiKeyAccess !== "drafts") return;

		// The pattern of the matched route, not the address: `listings/categories`
		// would pass for `listings/:language`.
		const pattern = route.replace(/\/$/, "");
		if (isOpen(request.method, pattern)) return;

		buildError("apiKeyAccess", refusal(pattern, params.appId));
	});
