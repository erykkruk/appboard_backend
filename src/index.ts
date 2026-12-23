import cors from "@elysiajs/cors";
import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";
import config from "@/config";
import { auth } from "@/config/auth";
import {
	ageRatingController,
	ageRatingPresetsController,
} from "@/modules/age-rating";
import { aiController } from "@/modules/ai";
import { monetizationChatController } from "@/modules/ai/monetization-chat.controller";
import { aiChatHistoryController } from "@/modules/ai-chat-history";
import { appAiPromptsController } from "@/modules/app-ai-prompts";
import { appGroupsController } from "@/modules/app-groups";
import { appleAdsController } from "@/modules/apple-ads";
import { appsController } from "@/modules/apps";
import { asoProfileController } from "@/modules/aso-profile";
import { assetsController } from "@/modules/assets";
import { auditController } from "@/modules/audit";
import { authGuard } from "@/modules/auth";
import { apiKeyAccessGuard } from "@/modules/auth/api-key-access.guard";
import { apiKeysController } from "@/modules/auth/api-keys.controller";
import { bulkController } from "@/modules/bulk";
import { dailySummaryController } from "@/modules/daily-summary";
import { demoController } from "@/modules/demo";
import { devSessionController, devSessionEnabled } from "@/modules/dev-session";
import { featuresController } from "@/modules/features";
import { featureGuard } from "@/modules/features/features.guard";
import { feedbackController } from "@/modules/feedback";
import { groupAsoProfileController } from "@/modules/group-aso-profile";
import { historyController } from "@/modules/history";
import { listingsController } from "@/modules/listings";
import { mcpController } from "@/modules/mcp";
import { overviewController } from "@/modules/overview";
import {
	privacyDeclarationController,
	privacyTemplatesController,
} from "@/modules/privacy-declaration";
import { publicReportsController } from "@/modules/public-reports";
import { publishingController } from "@/modules/publishing";
import { purchasesController } from "@/modules/purchases";
import { researchController } from "@/modules/research";
import { reviewsController } from "@/modules/reviews";
import {
	startRatingsScheduler,
	stopRatingsScheduler,
} from "@/modules/reviews/ratings.scheduler";
import { screenshotScenesController } from "@/modules/screenshot-scenes";
import { settingsController } from "@/modules/settings";
import { storePerformanceController } from "@/modules/store-performance";
import { storesController } from "@/modules/stores";
import { storeCapabilityGuard } from "@/modules/stores/store-capabilities.guard";
import { bootstrap, systemController } from "@/modules/system";
import { trackingController } from "@/modules/tracking";
import { startScheduler } from "@/modules/tracking/scheduler.service";
import { vaultController } from "@/modules/vault";
import { vaultActionGuard } from "@/modules/vault/vault.guard";
import { shutdownAnalytics } from "@/utils/analytics";
import { errorHandler } from "@/utils/errors/errorHandler";
import { createLogger } from "@/utils/logger";

const log = createLogger("app");

const port = Number(config.PORT) || 6680;

/** Before 1.4 many database queries at once can stop the whole server. */
const SAFE_BUN_VERSION = ">=1.4.0";

export const app = new Elysia()
	.use(
		cors({
			origin: config.ALLOWED_ORIGINS?.split(",") ?? [],
		}),
	)
	// Expose the OpenAPI schema/docs in dev only — keep the API surface
	// private in production.
	.use(
		config.NODE_ENV === "production"
			? new Elysia({ name: "openapi-disabled" })
			: openapi(),
	)
	.use(errorHandler)
	.all("/api/auth/*", ({ request }) => auth.handler(request))
	// Public demo sign-in — must stay BEFORE the auth guard.
	.use(demoController)
	// Registered only for local development with test auth on (see module).
	.use(devSessionEnabled ? devSessionController : new Elysia())
	// Public feedback form (marketing site) — also pre-auth-guard.
	.use(feedbackController)
	// Public ASO check-up ingest (free tool) — also pre-auth-guard.
	.use(publicReportsController)
	// Hosted MCP server for AI agents: checks the API key itself and answers in
	// its own format. The return type is spelled out because `app` includes this.
	.use(mcpController((request): Promise<Response> => app.handle(request)))
	.use(authGuard)
	.group("/api", (app) =>
		app
			// First: a guard covers only the routes registered after it.
			.use(apiKeyAccessGuard)
			.use(featuresController)
			.use(featureGuard)
			.use(vaultActionGuard)
			.use(storeCapabilityGuard)
			.use(apiKeysController)
			.use(vaultController)
			.use(systemController)
			.use(storesController)
			.use(reviewsController)
			.use(publishingController)
			.use(appsController)
			.use(auditController)
			.use(bulkController)
			.use(overviewController)
			.use(asoProfileController)
			.use(privacyTemplatesController)
			.use(privacyDeclarationController)
			.use(ageRatingPresetsController)
			.use(ageRatingController)
			.use(settingsController)
			.use(aiController)
			.use(aiChatHistoryController)
			.use(appAiPromptsController)
			.use(assetsController)
			.use(screenshotScenesController)
			.use(listingsController)
			.use(appGroupsController)
			.use(groupAsoProfileController)
			.use(purchasesController)
			.use(monetizationChatController)
			.use(historyController)
			.use(appleAdsController)
			.use(researchController)
			.use(trackingController)
			.use(dailySummaryController)
			.use(storePerformanceController),
	)
	.listen(port);

export type App = typeof app;

await bootstrap();
startScheduler();
startRatingsScheduler();

log.info(`AppBoard backend running on http://localhost:${port}`);
if (!Bun.semver.satisfies(Bun.version, SAFE_BUN_VERSION)) {
	log.warn(
		{ needed: SAFE_BUN_VERSION, running: Bun.version },
		"This Bun version can stop answering under parallel load: run `bun upgrade`",
	);
}

async function shutdown() {
	log.info("Shutting down...");
	stopRatingsScheduler();
	app.stop();
	await shutdownAnalytics();
	process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
