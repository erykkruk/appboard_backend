import {
	boolean,
	date,
	index,
	integer,
	jsonb,
	pgTable,
	real,
	text,
	timestamp,
	unique,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import type { ApiKeyAccess, AppDevice } from "@/config/const";
import type { AppAuditReport } from "@/modules/audit/audit.types";
import type {
	KeywordCompetitor,
	KeywordScore,
	ResearchRunReport,
} from "@/modules/research/research.types";
import type { RatingHistogram } from "@/modules/reviews/ratings.types";
import type { SceneData } from "@/modules/screenshot-scenes/screenshot-scenes.types";
import type { RankLookupFailure } from "@/modules/tracking/tracking.types";

const timeColumns = {
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp({ mode: "date" })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
};

// ── Better Auth tables ──────────────────────────────────────────────

export const user = pgTable("user", {
	id: text().primaryKey(),
	...timeColumns,
	email: varchar({ length: 255 }).notNull().unique(),
	emailVerified: boolean().notNull().default(false),
	image: varchar({ length: 1024 }),
	name: varchar({ length: 255 }).notNull(),
});

export const session = pgTable(
	"session",
	{
		id: text().primaryKey(),
		...timeColumns,
		expiresAt: timestamp().notNull(),
		ipAddress: varchar({ length: 255 }),
		token: text().notNull().unique(),
		userAgent: text(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.userId)],
);

export const account = pgTable(
	"account",
	{
		id: text().primaryKey(),
		...timeColumns,
		accessToken: text(),
		accessTokenExpiresAt: timestamp(),
		accountId: text().notNull(),
		idToken: text(),
		password: text(),
		providerId: text().notNull(),
		refreshToken: text(),
		refreshTokenExpiresAt: timestamp(),
		scope: text(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.userId)],
);

export const verification = pgTable("verification", {
	id: text().primaryKey(),
	...timeColumns,
	expiresAt: timestamp().notNull(),
	identifier: text().notNull(),
	value: text().notNull(),
});

// ── Workspace tables ────────────────────────────────────────────────

export const workspaces = pgTable("workspaces", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	name: varchar({ length: 255 }).notNull(),
});

export const workspaceMembers = pgTable(
	"workspace_members",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		role: varchar({ length: 20 }).notNull().default("owner"),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [unique().on(t.workspaceId, t.userId), index().on(t.userId)],
);

// Workspace-scoped API keys for machine clients (MCP server, CLI). Only the
// sha-256 hash of the token is stored — never the plaintext. `prefix` is a
// short, non-secret display label (e.g. `ab_1a2b3c`) shown in the UI.
export const apiKeys = pgTable(
	"api_keys",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		access: varchar({ length: 20 })
			.$type<ApiKeyAccess>()
			.notNull()
			.default("full"),
		keyHash: varchar({ length: 255 }).notNull().unique(),
		lastUsedAt: timestamp(),
		name: varchar({ length: 255 }).notNull(),
		prefix: varchar({ length: 20 }).notNull(),
		revokedAt: timestamp(),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.workspaceId)],
);

// Per-workspace encryption vault. Holds the password-wrapped Data Encryption
// Key (DEK). The DEK itself is NEVER stored — only the ciphertext wrapped by a
// key derived (client-side) from the user's vault passphrase. Store credentials
// are encrypted with the DEK; without the passphrase the wrapped DEK is useless,
// so a stolen database cannot decrypt credentials.
export const workspaceVault = pgTable("workspace_vault", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	kdfParams: jsonb()
		.$type<{
			algo: string;
			memoryKiB: number;
			iterations: number;
			parallelism: number;
		}>()
		.notNull(),
	// base64 salt + KDF parameters (Argon2id) used by the client to derive the KEK
	kdfSalt: text().notNull(),
	// DEK-encrypted known constant — lets the server verify a correct unlock
	// without ever seeing the passphrase
	verifier: text().notNull(),
	workspaceId: uuid()
		.notNull()
		.references(() => workspaces.id, { onDelete: "cascade" })
		.unique(),
	wrapNonce: text().notNull(),
	// base64 — DEK encrypted (AES-GCM) under the passphrase-derived KEK
	wrappedDek: text().notNull(),
});

// ── Domain tables ───────────────────────────────────────────────────

export const stores = pgTable(
	"stores",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		// Per-connection capabilities the user opted into (see
		// `store-capabilities.ts`). NULL means "not set" and is treated as all
		// selectable capabilities enabled, so existing connections keep full access.
		capabilities: jsonb().$type<string[]>(),
		// "api" = real store credentials; "public" = credential-less connection
		// created by importing an app from a public store link (read-only).
		connectionMode: varchar({ length: 20 }).notNull().default("api"),
		credentials: text(),
		lastSyncedAt: timestamp(),
		name: varchar({ length: 255 }).notNull(),
		// Google Play only: the developer account's bulk-report bucket
		// (`pubsite_prod_...`, from Play Console > Download reports). NULL until
		// the user pastes it; Play exposes no API that returns it.
		playReportsBucket: varchar({ length: 255 }),
		status: varchar({ length: 50 }).notNull().default("disconnected"),
		type: varchar({ length: 50 }).notNull(),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.workspaceId)],
);

export const apps = pgTable(
	"apps",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		bundleId: varchar({ length: 255 }).notNull(),
		// Form factors this store record serves (see APP_DEVICES). Kept apart
		// from `platform`, which stays the store family every other path uses.
		devices: jsonb().$type<AppDevice[]>().notNull().default(["phone"]),
		externalId: varchar({ length: 255 }).notNull(),
		iconUrl: varchar({ length: 1024 }),
		lastSyncedAt: timestamp(),
		name: varchar({ length: 255 }).notNull(),
		platform: varchar({ length: 50 }).notNull(),
		primaryCategory: varchar({ length: 100 }),
		rawData: jsonb(),
		secondaryCategory: varchar({ length: 100 }),
		status: varchar({ length: 50 }).notNull().default("active"),
		storeId: uuid()
			.notNull()
			.references(() => stores.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.storeId)],
);

export const errorLogs = pgTable(
	"error_logs",
	{
		code: varchar({ length: 64 }),
		context: jsonb().$type<Record<string, unknown>>(),
		createdAt: timestamp().notNull().defaultNow(),
		id: uuid().defaultRandom().primaryKey(),
		level: varchar({ length: 16 }).notNull().default("error"),
		message: text(),
		method: varchar({ length: 12 }),
		path: varchar({ length: 512 }),
		statusCode: integer(),
		// Deliberately no FK: logs must survive workspace/user deletion and an
		// insert must never fail on a missing reference.
		userId: text(),
		workspaceId: uuid(),
	},
	(t) => [index().on(t.createdAt), index().on(t.workspaceId)],
);

export const settings = pgTable(
	"settings",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		isEncrypted: boolean().notNull().default(false),
		key: varchar({ length: 255 }).notNull(),
		value: text(),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [unique().on(t.workspaceId, t.key)],
);

export const listings = pgTable(
	"listings",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		doNotTranslateFields: jsonb().$type<string[]>(),
		fullDesc: text(),
		isDirty: boolean().notNull().default(false),
		keywords: varchar({ length: 255 }),
		language: varchar({ length: 20 }).notNull(),
		// Fields whose text waited when 0.30.5 was installed. Until then "Push to
		// App Store" left such texts behind without a word, so nobody expects it to
		// send them, and the store may have a newer text by now. It still leaves
		// them out; the Publish page shows both texts and sends them.
		leftoverFields: jsonb().$type<string[]>().notNull().default([]),
		marketingUrl: varchar({ length: 1024 }),
		privacyUrl: varchar({ length: 1024 }),
		promoText: varchar({ length: 255 }),
		shortDesc: varchar({ length: 255 }),
		source: varchar({ length: 20 }).notNull().default("remote"),
		supportUrl: varchar({ length: 1024 }),
		syncedAt: timestamp(),
		title: varchar({ length: 255 }),
		translationInstructions: text(),
		videoUrl: varchar({ length: 1024 }),
		whatsNew: text(),
	},
	(t) => [unique().on(t.appId, t.language, t.source)],
);

export const listingHistory = pgTable(
	"listing_history",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		field: varchar({ length: 100 }).notNull(),
		language: varchar({ length: 20 }).notNull(),
		listingId: uuid().references(() => listings.id, { onDelete: "set null" }),
		newValue: text(),
		oldValue: text(),
		publishedAt: timestamp(),
	},
	(t) => [index().on(t.appId)],
);

export const assets = pgTable(
	"assets",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		assetType: varchar({ length: 50 }).notNull(),
		deviceType: varchar({ length: 50 }).notNull(),
		externalId: varchar({ length: 255 }),
		fileName: varchar({ length: 255 }),
		fileSize: integer(),
		height: integer(),
		isDirty: boolean().notNull().default(false),
		language: varchar({ length: 20 }).notNull(),
		sortOrder: integer().notNull().default(0),
		source: varchar({ length: 20 }).notNull().default("remote"),
		syncedAt: timestamp(),
		url: varchar({ length: 2048 }),
		width: integer(),
	},
	(t) => [index().on(t.appId)],
);

// Persisted scenes for the browser-based screenshot editor. The visual
// canvas and final image export live entirely on the frontend; the backend
// stores each scene's editor state (`scene` jsonb) so it can be reopened,
// localized per language, and optionally linked to an exported asset.
export const screenshotScenes = pgTable(
	"screenshot_scenes",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		assetId: uuid().references(() => assets.id, { onDelete: "set null" }),
		displayType: varchar({ length: 50 }).notNull(),
		language: varchar({ length: 20 }).notNull(),
		name: varchar({ length: 255 }).notNull(),
		scene: jsonb().$type<SceneData>().notNull(),
		sortOrder: integer().notNull().default(0),
	},
	(t) => [index().on(t.appId)],
);

export const reviews = pgTable(
	"reviews",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		appVersion: varchar({ length: 50 }),
		authorName: varchar({ length: 255 }),
		body: text(),
		device: varchar({ length: 255 }),
		externalId: varchar({ length: 255 }).notNull(),
		language: varchar({ length: 20 }),
		osVersion: varchar({ length: 50 }),
		rating: integer().notNull(),
		repliedAt: timestamp(),
		replyText: text(),
		reviewDate: timestamp(),
		storeType: varchar({ length: 50 }).notNull(),
		syncedAt: timestamp(),
		territory: varchar({ length: 10 }),
		title: varchar({ length: 500 }),
	},
	(t) => [index().on(t.appId)],
);

// Daily public store rating per app and storefront country: every star
// rating (star-only included), from the iTunes Lookup API and the Google Play
// store page. Only countries with at least one rating get a row.
export const appRatingSnapshots = pgTable(
	"app_rating_snapshots",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		average: real(),
		country: varchar({ length: 2 }).notNull(),
		currentVersionAverage: real(),
		currentVersionRatingCount: integer(),
		/** Local day (scheduler timezone) the snapshot belongs to. */
		day: date({ mode: "string" }).notNull(),
		fetchedAt: timestamp().notNull(),
		histogram: jsonb().$type<RatingHistogram>(),
		ratingCount: integer().notNull(),
		storeType: varchar({ length: 50 }).notNull(),
		version: varchar({ length: 50 }),
		writtenReviews: integer(),
	},
	(t) => [unique().on(t.appId, t.country, t.day), index().on(t.appId, t.day)],
);

// Progress of the day's rating refresh per app, so a run cut short by a
// restart or a throttling store resumes where it stopped.
export const appRatingRefreshes = pgTable("app_rating_refreshes", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	appId: uuid()
		.notNull()
		.references(() => apps.id, { onDelete: "cascade" })
		.unique(),
	completedAt: timestamp(),
	/** Local day of the run in progress or last finished. */
	day: date({ mode: "string" }).notNull(),
	doneCountries: jsonb().$type<string[]>().notNull().default([]),
	fullSweep: boolean().notNull().default(false),
	lastError: text(),
	/** Last day every storefront was checked, not only the rated ones. */
	lastFullSweepDay: date({ mode: "string" }),
	/** Set when a store throttled the run: no retry before this. */
	nextAttemptAt: timestamp(),
	reviewsSynced: boolean().notNull().default(false),
});

export const appAsoProfiles = pgTable("app_aso_profiles", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	appId: uuid()
		.notNull()
		.references(() => apps.id, { onDelete: "cascade" })
		.unique(),

	// Social Proof
	awards: jsonb().$type<string[]>(),

	// Tone & Branding
	brandVoiceExample: text(),

	// Core Information
	category: text(),

	// Competitors
	competitiveAdvantage: text(),
	competitors: jsonb().$type<string[]>(),
	differentiator: text(),
	downloadCount: text(),

	// Keywords
	excludeKeywords: jsonb().$type<string[]>(),

	// Product Details
	freeFeatures: jsonb().$type<string[]>(),
	keyFeatures: jsonb().$type<string[]>(),
	longTailKeywords: jsonb().$type<string[]>(),
	mainBenefit: text(),
	mustIncludeKeywords: jsonb().$type<string[]>(),
	oneLiner: text(),

	// Audience
	painPoints: jsonb().$type<string[]>(),
	positioning: text(),
	premiumFeatures: jsonb().$type<string[]>(),
	pressQuotes: jsonb().$type<string[]>(),
	price: text(),
	pricingModel: text(),
	problem: text(),
	targetAudience: text(),
	testimonials: jsonb().$type<string[]>(),
	tone: text(),
	userLanguage: text(),
	wordsToAvoid: jsonb().$type<string[]>(),
	wordsToInclude: jsonb().$type<string[]>(),
});

export const appVersions = pgTable(
	"app_versions",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		copyright: text(),
		copyrightDirty: boolean().notNull().default(false),
		externalId: varchar({ length: 255 }).notNull(),
		isEditable: boolean().notNull().default(false),
		state: varchar({ length: 100 }).notNull(),
		syncedAt: timestamp(),
		versionString: varchar({ length: 50 }).notNull(),
	},
	(t) => [unique().on(t.appId, t.externalId)],
);

export const versionLocalizations = pgTable(
	"version_localizations",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		description: text(),
		doNotTranslateFields: jsonb().$type<string[]>(),
		externalId: varchar({ length: 255 }),
		isDirty: boolean().notNull().default(false),
		keywords: varchar({ length: 255 }),
		language: varchar({ length: 20 }).notNull(),
		marketingUrl: varchar({ length: 1024 }),
		promotionalText: text(),
		source: varchar({ length: 20 }).notNull().default("remote"),
		subtitle: varchar({ length: 255 }),
		supportUrl: varchar({ length: 1024 }),
		syncedAt: timestamp(),
		title: varchar({ length: 255 }),
		translationInstructions: text(),
		versionId: uuid()
			.notNull()
			.references(() => appVersions.id, { onDelete: "cascade" }),
		whatsNew: text(),
	},
	(t) => [unique().on(t.versionId, t.language, t.source), index().on(t.appId)],
);

export const appAiPrompts = pgTable(
	"app_ai_prompts",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		field: varchar({ length: 50 }).notNull(),
		mode: varchar({ length: 20 }).notNull(),
		prompt: text().notNull(),
	},
	(t) => [unique().on(t.appId, t.field, t.mode)],
);

export const appPrivacyDeclarations = pgTable("app_privacy_declarations", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	appId: uuid()
		.notNull()
		.references(() => apps.id, { onDelete: "cascade" })
		.unique(),
	dataCollections:
		jsonb().$type<
			Array<{
				category: string;
				collected?: boolean;
				dataType: string;
				ephemeral?: boolean;
				linked: boolean;
				purposes: string[];
				required?: boolean;
				shared?: boolean;
				tracking: boolean;
			}>
		>(),
	gpDeletionMechanism: boolean().notNull().default(false),
	gpEncryptedInTransit: boolean().notNull().default(false),
	privacyPolicyUrl: varchar({ length: 2048 }),
	templateId: varchar({ length: 50 }).notNull(),
	trackingDomains: jsonb().$type<string[]>(),
	trackingEnabled: boolean().notNull().default(false),
});

export const appAgeRatings = pgTable("app_age_ratings", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	appId: uuid()
		.notNull()
		.references(() => apps.id, { onDelete: "cascade" })
		.unique(),
	appleQuestionnaire: jsonb().$type<Record<string, string>>(),
	appleRating: varchar({ length: 50 }),
	googleQuestionnaire: jsonb().$type<Record<string, string | boolean>>(),
	googleRating: varchar({ length: 50 }),
	presetId: varchar({ length: 50 }).notNull(),
});

/**
 * Latest listing audit per app and country. Computing one costs a minute of
 * live store calls, so the panel always reads the stored row and a refresh
 * runs in the background - the score is never a blocking request.
 */
export const appAudits = pgTable(
	"app_audits",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		country: varchar({ length: 2 }).notNull(),
		draftScore: integer(),
		/** Why the last run failed, so the panel can say it instead of spinning. */
		lastError: text(),
		/** Full report; NULL while the first measurement is still running. */
		report: jsonb().$type<AppAuditReport>(),
		startedAt: timestamp(),
		status: varchar({ length: 20 }).notNull().default("ready"),
		storeScore: integer().notNull(),
	},
	(t) => [unique().on(t.appId, t.country)],
);

/**
 * Things that happened to an app and could plausibly move its rankings: a new
 * version, a submission, a store publish. Listing FIELD changes already live
 * in `listing_history`; this covers everything that is not a field edit, so
 * the rank chart can mark "we changed something here" honestly.
 */
export const appEvents = pgTable(
	"app_events",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		/** Human-readable one-liner shown on the chart marker. */
		label: varchar({ length: 255 }).notNull(),
		meta: jsonb().$type<Record<string, unknown>>(),
		occurredAt: timestamp().notNull().defaultNow(),
		type: varchar({ length: 40 }).notNull(),
	},
	(t) => [index().on(t.appId, t.occurredAt)],
);

// ── App Groups ─────────────────────────────────────────────────────

export const appGroups = pgTable(
	"app_groups",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		iconUrl: varchar({ length: 1024 }),
		name: varchar({ length: 255 }).notNull(),
		sortOrder: integer().notNull().default(0),
		useSharedProfile: boolean().notNull().default(false),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [unique().on(t.workspaceId, t.name)],
);

export const appGroupMembers = pgTable(
	"app_group_members",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		groupId: uuid()
			.notNull()
			.references(() => appGroups.id, { onDelete: "cascade" }),
		sortOrder: integer().notNull().default(0),
	},
	(t) => [unique().on(t.groupId, t.appId), index().on(t.appId)],
);

export const groupAsoProfiles = pgTable("group_aso_profiles", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,

	// Social Proof
	awards: jsonb().$type<string[]>(),

	// Tone & Branding
	brandVoiceExample: text(),

	// Core Information
	category: text(),

	// Competitors
	competitiveAdvantage: text(),
	competitors: jsonb().$type<string[]>(),
	differentiator: text(),
	downloadCount: text(),

	// Keywords
	excludeKeywords: jsonb().$type<string[]>(),

	// Product Details
	freeFeatures: jsonb().$type<string[]>(),
	groupId: uuid()
		.notNull()
		.references(() => appGroups.id, { onDelete: "cascade" })
		.unique(),
	keyFeatures: jsonb().$type<string[]>(),
	longTailKeywords: jsonb().$type<string[]>(),
	mainBenefit: text(),
	mustIncludeKeywords: jsonb().$type<string[]>(),
	oneLiner: text(),

	// Audience
	painPoints: jsonb().$type<string[]>(),
	positioning: text(),
	premiumFeatures: jsonb().$type<string[]>(),
	pressQuotes: jsonb().$type<string[]>(),
	price: text(),
	pricingModel: text(),
	problem: text(),
	targetAudience: text(),
	testimonials: jsonb().$type<string[]>(),
	tone: text(),
	userLanguage: text(),
	wordsToAvoid: jsonb().$type<string[]>(),
	wordsToInclude: jsonb().$type<string[]>(),
});

// ── In-App Purchases & Subscriptions ────────────────────────────────

export const subscriptionGroups = pgTable(
	"subscription_groups",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		availableTerritories: jsonb().$type<string[]>(),
		externalId: varchar({ length: 255 }).notNull(),
		name: varchar({ length: 255 }).notNull(),
		syncedAt: timestamp(),
	},
	(t) => [unique().on(t.appId, t.externalId)],
);

export const inAppPurchases = pgTable(
	"in_app_purchases",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		availableTerritories: jsonb().$type<string[]>(),
		duration: varchar({ length: 50 }),
		externalId: varchar({ length: 255 }).notNull(),
		familySharable: boolean().notNull().default(false),
		groupId: uuid().references(() => subscriptionGroups.id, {
			onDelete: "set null",
		}),
		name: varchar({ length: 255 }).notNull(),
		productId: varchar({ length: 255 }).notNull(),
		productType: varchar({ length: 50 }).notNull(),
		status: varchar({ length: 50 }).notNull().default("approved"),
		syncedAt: timestamp(),
		useGroupLocalizations: boolean().notNull().default(true),
	},
	(t) => [unique().on(t.appId, t.externalId), index().on(t.groupId)],
);

export const purchaseLocalizations = pgTable(
	"purchase_localizations",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		description: text(),
		externalId: varchar({ length: 255 }),
		language: varchar({ length: 20 }).notNull(),
		name: varchar({ length: 255 }),
		purchaseId: uuid()
			.notNull()
			.references(() => inAppPurchases.id, { onDelete: "cascade" }),
		syncedAt: timestamp(),
	},
	(t) => [unique().on(t.purchaseId, t.language)],
);

export const purchasePrices = pgTable(
	"purchase_prices",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		currency: varchar({ length: 10 }).notNull(),
		externalId: varchar({ length: 255 }),
		price: varchar({ length: 50 }).notNull(),
		pricePointId: varchar({ length: 255 }),
		purchaseId: uuid()
			.notNull()
			.references(() => inAppPurchases.id, { onDelete: "cascade" }),
		syncedAt: timestamp(),
		territory: varchar({ length: 10 }).notNull(),
	},
	(t) => [unique().on(t.purchaseId, t.territory)],
);

export const subscriptionGroupLocalizations = pgTable(
	"subscription_group_localizations",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		description: text(),
		externalId: varchar({ length: 255 }),
		groupId: uuid()
			.notNull()
			.references(() => subscriptionGroups.id, { onDelete: "cascade" }),
		language: varchar({ length: 20 }).notNull(),
		name: varchar({ length: 255 }),
	},
	(t) => [unique().on(t.groupId, t.language)],
);

export const subscriptionGroupReviewInfo = pgTable(
	"subscription_group_review_info",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		groupId: uuid()
			.notNull()
			.references(() => subscriptionGroups.id, { onDelete: "cascade" })
			.unique(),
		reviewNotes: text(),
		screenshotUrl: varchar({ length: 2048 }),
	},
);

// ── AI Chat ─────────────────────────────────────────────────────────

export const aiChatMessages = pgTable(
	"ai_chat_messages",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		chatType: varchar({ length: 50 }).notNull(),
		content: text().notNull(),
		role: varchar({ length: 20 }).notNull(),
		sortOrder: integer().notNull().default(0),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.appId), index().on(t.workspaceId)],
);

export const purchaseReviewInfo = pgTable("purchase_review_info", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	purchaseId: uuid()
		.notNull()
		.references(() => inAppPurchases.id, { onDelete: "cascade" })
		.unique(),
	reviewNotes: text(),
	screenshotUrl: varchar({ length: 2048 }),
	useGroupDefault: boolean().notNull().default(true),
});

// ── Research history & Rank tracking ────────────────────────────────

// Per-app rank-tracking + auto-research configuration. One row per app.
// All automations default to OFF so nothing runs until the user opts in.
export const appTrackingConfig = pgTable(
	"app_tracking_config",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" })
			.unique(),
		autoResearchEnabled: boolean().notNull().default(false),
		// daily | weekly | monthly
		autoResearchFrequency: varchar({ length: 20 }).notNull().default("weekly"),
		emailRankDigest: boolean().notNull().default(false),
		lastAutoResearchAt: timestamp(),
		lastRankCheckAt: timestamp(),
		lastScoreRefreshAt: timestamp(),
		// Where reports are sent; NULL falls back to the workspace owner's email.
		notifyEmail: varchar({ length: 255 }),
		rankTrackingEnabled: boolean().notNull().default(false),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.workspaceId)],
);

// One morning email per workspace that replaces the per-app rank digests and
// research reports while it is enabled. Off by default (backward compatible).
export const workspaceDailySummary = pgTable("workspace_daily_summary", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	// NULL = the first per-app notifyEmail of the workspace, then the owner.
	email: varchar({ length: 255 }),
	enabled: boolean().notNull().default(false),
	lastSentAt: timestamp(),
	// Local calendar day (scheduler timezone, YYYY-MM-DD) of the last
	// scheduled send. Claimed atomically before sending: never twice a day.
	lastSentOn: varchar({ length: 10 }),
	workspaceId: uuid()
		.notNull()
		.references(() => workspaces.id, { onDelete: "cascade" })
		.unique(),
});

// Keywords the user wants to track per app + country. Capped at 40 per
// (appId, country) in the service.
export const trackedKeywords = pgTable(
	"tracked_keywords",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		country: varchar({ length: 2 }).notNull(),
		keyword: varchar({ length: 255 }).notNull(),
		/** Marked as one of "our" keywords: the ones the team actually targets. */
		starred: boolean().notNull().default(false),
	},
	(t) => [unique().on(t.appId, t.country, t.keyword), index().on(t.appId)],
);

// One state of an app's live store listing for one listing language: the
// store version plus the text that ranks (title, subtitle / short
// description, keyword field). A new row is written only when the state
// differs from the previous row of the same (app, language), so A -> B -> A
// gives three rows and every row is one contiguous period. `language` NULL =
// the market's listing language is unknown, only the version is. `inferred`
// rows were rebuilt afterwards from the store's version history, not seen by
// a rank check.
export const listingVersions = pgTable(
	"listing_versions",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		fingerprint: varchar({ length: 64 }).notNull(),
		firstSeenAt: timestamp().notNull(),
		inferred: boolean().notNull().default(false),
		keywords: text(),
		language: varchar({ length: 20 }),
		lastSeenAt: timestamp().notNull(),
		subtitle: varchar({ length: 255 }),
		title: varchar({ length: 255 }),
		versionReleasedAt: timestamp(),
		versionString: varchar({ length: 50 }),
	},
	(t) => [index().on(t.appId, t.language, t.firstSeenAt)],
);

// Time-series of a tracked keyword's search-ranking position. `createdAt` is
// the capture time; `position` NULL means "not in the top 50".
export const rankSnapshots = pgTable(
	"rank_snapshots",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		country: varchar({ length: 2 }).notNull(),
		keyword: varchar({ length: 255 }).notNull(),
		// The listing state live when this was measured; NULL = unknown
		// (measured before versions were recorded and not recoverable).
		listingVersionId: uuid().references(() => listingVersions.id, {
			onDelete: "set null",
		}),
		platform: varchar({ length: 20 }).notNull(),
		position: integer(),
	},
	(t) => [
		index().on(t.appId, t.keyword, t.country),
		index().on(t.appId),
		// Newest measurements per tracked keyword (LATERAL ... LIMIT 2).
		index("rank_snapshots_latest_idx").on(
			t.appId,
			t.country,
			t.keyword,
			t.createdAt.desc(),
		),
	],
);

// One rank-check job (manual "Check now" or the scheduler). The check runs in
// the background, throttled per store, so the panel polls this row for
// progress. A lookup the store refused (403/429/5xx after retries) is counted
// in `failed` and listed in `failures` - it is never written to rank_snapshots
// as a NULL position, which would read as "not ranked".
export const rankCheckRuns = pgTable(
	"rank_check_runs",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		// Lookups done so far (measured + failed); total = tracked keywords.
		checked: integer().notNull().default(0),
		error: text(),
		failed: integer().notNull().default(0),
		failures: jsonb().$type<RankLookupFailure[]>(),
		finishedAt: timestamp(),
		// manual | scheduled | summary
		kind: varchar({ length: 16 }).notNull().default("manual"),
		measured: integer().notNull().default(0),
		ranked: integer().notNull().default(0),
		startedAt: timestamp().notNull().defaultNow(),
		// running | completed | failed | interrupted
		status: varchar({ length: 16 }).notNull().default("running"),
		total: integer().notNull().default(0),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.appId, t.createdAt), index().on(t.workspaceId)],
);

// Daily keyword-scoring snapshots: one row per workspace+keyword+country+day
// (manual searches and the scheduled refresh both upsert the same day row).
// `payload` carries the full score (breakdown, tiers, downloads, competitors).
export const keywordScoreSnapshots = pgTable(
	"keyword_score_snapshots",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appRank: integer(),
		classification: varchar({ length: 32 }).notNull(),
		country: varchar({ length: 2 }).notNull(),
		day: date({ mode: "string" }).notNull(),
		difficulty: integer().notNull(),
		keyword: varchar({ length: 255 }).notNull(),
		opportunity: integer().notNull(),
		payload: jsonb().$type<KeywordScore>().notNull(),
		popularity: integer(),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [
		unique().on(t.workspaceId, t.keyword, t.country, t.day),
		index().on(t.workspaceId, t.keyword, t.country),
		index().on(t.workspaceId, t.day),
	],
);

// Global keyword score cache: the App Store search behind a keyword score
// depends only on (keyword, country), never on the asking app or workspace,
// so one row serves every workspace. Holds the raw top-25 search result the
// score is derived from (difficulty, tiers, internal popularity are pure math
// over it, recomputed on read) and when the store was asked. Nothing app- or
// workspace-specific (own rank, Apple Ads source) is stored here.
export const keywordScoreCache = pgTable(
	"keyword_score_cache",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		competitors: jsonb().$type<KeywordCompetitor[]>().notNull(),
		country: varchar({ length: 2 }).notNull(),
		keyword: varchar({ length: 255 }).notNull(),
		scoredAt: timestamp().notNull(),
	},
	(t) => [unique().on(t.keyword, t.country), index().on(t.scoredAt)],
);

// One row per local day of the nightly cache refresh: how many stale
// (keyword, country) pairs that day's slice takes and how far it got, so a
// restart resumes the slice instead of starting a new one.
export const keywordScoreRefreshRuns = pgTable("keyword_score_refresh_runs", {
	id: uuid().defaultRandom().primaryKey(),
	...timeColumns,
	day: date({ mode: "string" }).notNull().unique(),
	due: integer().notNull().default(0),
	error: text(),
	failed: integer().notNull().default(0),
	finishedAt: timestamp(),
	pairs: integer().notNull().default(0),
	refreshed: integer().notNull().default(0),
	startedAt: timestamp().notNull().defaultNow(),
	// running | completed | failed
	status: varchar({ length: 16 }).notNull().default("running"),
	target: integer().notNull().default(0),
});

// ── Public ASO check-up reports ─────────────────────────────────────
// Anonymous crowd data from the free browser-side ASO check (no account):
// the visitor's browser computes the scores and posts the results here.
// Client-submitted = UNTRUSTED: ranges are validated on ingest, rows carry
// source="web_client" and are never mixed into workspace-scoped data.

export const publicAsoReports = pgTable(
	"public_aso_reports",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appName: varchar({ length: 255 }),
		asoScore: integer(),
		country: varchar({ length: 2 }).notNull(),
		ipHash: varchar({ length: 64 }).notNull(),
		keywordCount: integer().notNull(),
		source: varchar({ length: 32 }).notNull().default("web_client"),
		store: varchar({ length: 16 }).notNull().default("appstore"),
		// NULL for keyword-only checks (the difficulty checker has no app).
		trackId: varchar({ length: 255 }),
	},
	(t) => [index().on(t.trackId, t.country), index().on(t.createdAt)],
);

export const publicKeywordObservations = pgTable(
	"public_keyword_observations",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appRank: integer(),
		classification: varchar({ length: 32 }).notNull(),
		country: varchar({ length: 2 }).notNull(),
		day: date({ mode: "string" }).notNull(),
		difficulty: integer().notNull(),
		keyword: varchar({ length: 255 }).notNull(),
		opportunity: integer().notNull(),
		popularity: integer(),
		reportId: uuid()
			.notNull()
			.references(() => publicAsoReports.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.keyword, t.country, t.day), index().on(t.reportId)],
);

// Daily free-tool quota. One row per (day, tool, subject) where a subject is
// either a hashed IP or a cookie id - both are counted, and the higher of the
// two decides, so clearing cookies or switching IP alone does not reset it.
export const publicToolUsage = pgTable(
	"public_tool_usage",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		day: date({ mode: "string" }).notNull(),
		subject: varchar({ length: 64 }).notNull(),
		subjectKind: varchar({ length: 8 }).notNull(),
		tool: varchar({ length: 32 }).notNull(),
		used: integer().notNull().default(0),
	},
	(t) => [
		unique().on(t.day, t.tool, t.subjectKind, t.subject),
		index().on(t.day),
	],
);

// Shared free check-up reports. The visitor's browser computes the report,
// posts the whole snapshot once and gets a link (/aso-check/r/<id>) that
// renders exactly this payload. Client data again: size-capped on ingest,
// passed through a sanitizer on the panel side and never joined to workspace
// tables.
export const publicReportShares = pgTable(
	"public_report_shares",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appName: varchar({ length: 255 }),
		// "all" for a multi-market report, otherwise the storefront code.
		country: varchar({ length: 8 }).notNull(),
		ipHash: varchar({ length: 64 }).notNull(),
		payload: jsonb().$type<Record<string, unknown>>().notNull(),
		store: varchar({ length: 16 }).notNull().default("appstore"),
		tool: varchar({ length: 32 }).notNull().default("aso-check"),
		trackId: varchar({ length: 255 }),
	},
	(t) => [index().on(t.createdAt), index().on(t.trackId)],
);

// ── Apple Ads weekly datasets ───────────────────────────────────────
// Apple's top-search-terms dataset is the same for everyone (public weekly
// data per country/genre), synced using whichever connected workspace's
// credentials run the sync - so these two tables are deliberately NOT
// workspace-scoped. They never hold user data; endpoints stay auth-guarded.

export const appleTopTerms = pgTable(
	"apple_top_terms",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		country: varchar({ length: 2 }).notNull(),
		genre: varchar({ length: 100 }).notNull(),
		popularity: integer().notNull(),
		popularityInGenre: integer().notNull(),
		popularityTier: integer().notNull(),
		rankInGenre: integer().notNull(),
		term: varchar({ length: 200 }).notNull(),
		week: date({ mode: "string" }).notNull(),
	},
	(t) => [
		unique().on(t.country, t.week, t.genre, t.term),
		index().on(t.country, t.week, t.term),
		index().on(t.country, t.week, t.genre),
	],
);

// A country-week becomes "active" only after row + dataset sanity checks
// pass; lookups and floors always read the active week.
export const appleDatasetWeeks = pgTable(
	"apple_dataset_weeks",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		country: varchar({ length: 2 }).notNull(),
		status: varchar({ length: 16 }).notNull().default("active"),
		termCount: integer().notNull(),
		week: date({ mode: "string" }).notNull(),
	},
	(t) => [unique().on(t.country, t.week), index().on(t.country)],
);

// Per-app impression share from the Apple Ads insights API (workspace data:
// scoped through the app's cascade).
export const appleImpressionShares = pgTable(
	"apple_impression_shares",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid()
			.notNull()
			.references(() => apps.id, { onDelete: "cascade" }),
		country: varchar({ length: 2 }).notNull(),
		highShare: real().notNull(),
		lowShare: real().notNull(),
		popularityTier: integer(),
		rank: integer(),
		searchTerm: varchar({ length: 200 }).notNull(),
		week: date({ mode: "string" }).notNull(),
	},
	(t) => [
		unique().on(t.appId, t.country, t.searchTerm, t.week),
		index().on(t.appId),
	],
);

// Persisted research reports. `appId` NULL = a save from the standalone tool;
// otherwise the run is tied to a connected app.
export const researchRuns = pgTable(
	"research_runs",
	{
		id: uuid().defaultRandom().primaryKey(),
		...timeColumns,
		appId: uuid().references(() => apps.id, { onDelete: "set null" }),
		country: varchar({ length: 2 }),
		externalId: varchar({ length: 255 }),
		// manual | scheduled
		kind: varchar({ length: 20 }).notNull().default("manual"),
		report: jsonb().$type<ResearchRunReport>().notNull(),
		store: varchar({ length: 20 }),
		summary: text(),
		title: varchar({ length: 255 }),
		workspaceId: uuid()
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
	},
	(t) => [index().on(t.workspaceId), index().on(t.appId)],
);

export const schema = {
	account,
	aiChatMessages,
	apiKeys,
	appAgeRatings,
	appAiPrompts,
	appAsoProfiles,
	appAudits,
	appEvents,
	appGroupMembers,
	appGroups,
	appPrivacyDeclarations,
	appRatingRefreshes,
	appRatingSnapshots,
	apps,
	appTrackingConfig,
	appVersions,
	assets,
	errorLogs,
	groupAsoProfiles,
	inAppPurchases,
	keywordScoreCache,
	keywordScoreRefreshRuns,
	keywordScoreSnapshots,
	listingHistory,
	listings,
	publicReportShares,
	purchaseLocalizations,
	purchasePrices,
	purchaseReviewInfo,
	rankCheckRuns,
	rankSnapshots,
	researchRuns,
	reviews,
	screenshotScenes,
	session,
	settings,
	stores,
	subscriptionGroupLocalizations,
	subscriptionGroupReviewInfo,
	subscriptionGroups,
	trackedKeywords,
	user,
	verification,
	versionLocalizations,
	workspaceDailySummary,
	workspaceMembers,
	workspaces,
	workspaceVault,
};
