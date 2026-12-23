import { and, desc, eq, inArray, ne, notInArray } from "drizzle-orm";
import type { ApiClient, ApiResource } from "node-app-store-connect-api";
import sharp from "sharp";
import type { StoreType } from "@/config/const";
import { AgeRatingService } from "@/modules/age-rating/age-rating.service";
import { AssetsService } from "@/modules/assets/assets.service";
import {
	changedText,
	sameText,
	stillHolds,
} from "@/modules/listings/draft-sync";
import {
	hasChanges,
	ListingsService,
} from "@/modules/listings/listings.service";
import {
	changeTexts,
	OTHERS_SAVED,
	PUBLISH_RUNNING,
	publishAlone,
	watchPublishes,
	whilePublishing,
} from "@/modules/listings/text-changes";
import { toVersionField } from "@/modules/listings/version-fields";
import {
	moveUntouchedVersionDraft,
	overrideListingDraft,
	settleVersionDraft,
	textToPublish,
	toListingText,
	toVersionText,
	VERSION_LOC_FIELDS,
	type VersionText,
} from "@/modules/listings/version-text";
import { PrivacyDeclarationService } from "@/modules/privacy-declaration/privacy-declaration.service";
import { resolveProviderForApp } from "@/modules/stores/provider-resolver";
import { AppEventsService } from "@/modules/tracking/app-events.service";
import { decryptCredentials } from "@/modules/vault/credentials";
import { createProvider } from "@/providers";
import {
	currentAppInfo,
	EDITABLE_VERSION_STATES,
	iosListingVersions,
	isEditableVersion,
	versionState,
} from "@/providers/app-store";
import {
	ASC_NOT_ANSWERING,
	extractAscError,
	isAscNotFound,
	isAscOutage,
	isAscUnconfirmed,
	MAX_ASC_OUTAGES,
} from "@/providers/app-store/asc-errors";
import {
	discardAll,
	failAfterRollback,
	uploadAndCommitAsset,
} from "@/providers/app-store/asc-upload";
import {
	addDuoScreenshots,
	copyDuoScreenshots,
	type DuoScreenshot,
	type DuoScreenshotFile,
	IPHONE_DUO_DISPLAY_TYPE,
	isDuoNotOffered,
	isDuoScreenshotId,
	isDuoScreenshotSetId,
	listDuoScreenshots,
	OPTIONAL_READ,
	removeAllDuoScreenshots,
	removeDuoScreenshot,
	reorderDuoScreenshots,
} from "@/providers/app-store/asset-library";
import { createAppStoreClient } from "@/providers/app-store/client";
import {
	readScreenshotSets,
	type ScreenshotSet,
} from "@/providers/app-store/screenshot-sets";
import { isMockCredentials as isAppStoreMockCredentials } from "@/providers/app-store/types";
import { sleep } from "@/utils/backoff";
import { db } from "@/utils/db";
import {
	apps,
	appVersions,
	assets,
	inAppPurchases,
	listings,
	purchaseLocalizations,
	purchasePrices,
	stores,
	subscriptionGroups,
	versionLocalizations,
} from "@/utils/db/schema";
import { buildError, errorData, errorMessage } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("publishing-service");

const ASC_PLATFORM = "IOS";

/** Stands in for the language in a publish result: a version has one copyright. */
const COPYRIGHT_REF = "copyright";

/** `error` says why the copy ended early: `copied` images are in the store. */
interface CopyResult {
	copied: number;
	error?: string;
}

/** A review submission in any of these states blocks a new one. */
const IN_PROGRESS_SUBMISSION_STATES = [
	"WAITING_FOR_REVIEW",
	"IN_REVIEW",
	"UNRESOLVED_ISSUES",
];

/**
 * Bounded so the submit request cannot hang the panel: 6 × 5s ≈ 30s worst case.
 * fastlane polls 10×15s, but it runs from a CLI with no HTTP timeout above it.
 */
const REVIEW_READY_MAX_ATTEMPTS = 6;
const REVIEW_READY_POLL_INTERVAL_MS = 5_000;

/** Store texts older than this are read again before they are shown. */
const STORE_TEXT_MAX_AGE_MS = 10 * 60_000;
/** Pause after the store refused such a read. */
const STORE_TEXT_RETRY_MS = 60_000;
/** A page waits this long for it and then shows the last texts. */
const STORE_TEXT_WAIT_MS = 10_000;

function suggestNextVersion(versionString: string): string {
	const parts = versionString.split(".");
	if (parts.length < 2) return `${versionString}.1`;
	const patch = Number.parseInt(parts[parts.length - 1], 10);
	parts[parts.length - 1] = String(Number.isNaN(patch) ? 1 : patch + 1);
	return parts.join(".");
}

// The first size of a type is the default crop and split target.
const REQUIRED_SIZES: Record<string, [number, number][]> = {
	// iOS devices. The iPhone rows are Apple's live list
	// (`GET /v1/appAssetLibraryRefData`, checked 2026-12-22).
	APP_IPAD_PRO_129: [
		[2064, 2752],
		[2752, 2064],
		[2048, 2732],
		[2732, 2048],
	],
	APP_IPHONE_35: [
		[640, 960],
		[960, 640],
		[640, 920],
		[960, 600],
	],
	APP_IPHONE_40: [
		[640, 1136],
		[1136, 640],
		[640, 1096],
		[1136, 600],
	],
	APP_IPHONE_47: [
		[750, 1334],
		[1334, 750],
	],
	APP_IPHONE_55: [
		[1242, 2208],
		[2208, 1242],
	],
	APP_IPHONE_58: [
		[1125, 2436],
		[2436, 1125],
		[1170, 2532],
		[2532, 1170],
		[1080, 2340],
		[2340, 1080],
	],
	APP_IPHONE_61: [
		[1206, 2622],
		[2622, 1206],
		[1179, 2556],
		[2556, 1179],
	],
	APP_IPHONE_65: [
		[1242, 2688],
		[2688, 1242],
		[1284, 2778],
		[2778, 1284],
	],
	APP_IPHONE_67: [
		[1290, 2796],
		[2796, 1290],
		[1320, 2868],
		[2868, 1320],
		[1260, 2736],
		[2736, 1260],
	],
	// Outer display first, then the inner one. The store keeps both in one group.
	APP_IPHONE_DUO: [
		[1398, 2034],
		[2034, 1398],
		[2007, 2853],
		[2853, 2007],
	],
	// Android devices — RECOMMENDED sizes only (used for auto-crop targets and
	// split/preview). Actual validation for these display types is flexible:
	// Google Play accepts any size within GP_MIN_SIDE_PX..GP_MAX_SIDE_PX per
	// side and aspect ratio up to GP_MAX_ASPECT_RATIO (see isWithinGpBounds).
	phone: [
		[1284, 2778],
		[2778, 1284],
		[1242, 2688],
		[2688, 1242],
	],
	sevenInch: [
		[2048, 2732],
		[2732, 2048],
		[2064, 2752],
		[2752, 2064],
	],
	tenInch: [
		[2048, 2732],
		[2732, 2048],
		[2064, 2752],
		[2752, 2064],
	],
};

// Human-friendly labels for display types, used in dimension error suggestions
const DISPLAY_TYPE_NAMES: Record<string, string> = {
	APP_IPAD_PRO_129: 'iPad Pro 12.9"',
	APP_IPHONE_35: 'iPhone 3.5"',
	APP_IPHONE_40: 'iPhone 4.0"',
	APP_IPHONE_47: 'iPhone 4.7"',
	APP_IPHONE_55: 'iPhone 5.5"',
	APP_IPHONE_58: 'iPhone 5.8"',
	APP_IPHONE_61: 'iPhone 6.1"',
	APP_IPHONE_65: 'iPhone 6.5"',
	APP_IPHONE_67: 'iPhone 6.7"',
	APP_IPHONE_DUO: "iPhone Duo",
	phone: "Android phone",
	sevenInch: 'Android 7" tablet',
	tenInch: 'Android 10" tablet',
};

// Google Play does not enforce exact screenshot dimensions — any size within
// these bounds is accepted (each side 320–3840px, aspect ratio up to 2:1).
// Only Apple display types require exact-match presets.
const GP_FLEX_DISPLAY_TYPES = new Set(["phone", "sevenInch", "tenInch"]);
const GP_MIN_SIDE_PX = 320;
const GP_MAX_SIDE_PX = 3840;
const GP_MAX_ASPECT_RATIO = 2;

function isWithinGpBounds(width: number, height: number): boolean {
	const minSide = Math.min(width, height);
	const maxSide = Math.max(width, height);
	return (
		minSide >= GP_MIN_SIDE_PX &&
		maxSide <= GP_MAX_SIDE_PX &&
		maxSide / minSide <= GP_MAX_ASPECT_RATIO
	);
}

interface DimensionValidation {
	displayType: string;
	displayTypeName: string;
	matchedSize: [number, number] | null;
	providedDimensions: [number, number];
	supportedDimensions: [number, number][];
	suggestion: string;
	valid: boolean;
}

/**
 * Validate provided width×height against the accepted preset(s) for a display
 * type. Both portrait and landscape orientations are accepted because
 * REQUIRED_SIZES lists both. Returns the matched preset when the dimensions are
 * an exact match, otherwise the full list of supported sizes plus an actionable
 * suggestion string. Pure — performs no I/O. Throws for unknown display types.
 */
function validateScreenshotDimensions(
	displayType: string,
	width: number,
	height: number,
): DimensionValidation {
	const supportedDimensions = REQUIRED_SIZES[displayType];
	if (!supportedDimensions?.length) {
		throw new Error(`Unknown display type: ${displayType}`);
	}

	const displayTypeName = DISPLAY_TYPE_NAMES[displayType] ?? displayType;
	const matchedSize =
		supportedDimensions.find(([w, h]) => w === width && h === height) ?? null;

	// Google Play display types: flexible range validation (documented GP rule:
	// each side 320-3840px, longer side at most 2x the shorter). Exact preset
	// matches stay valid too — they are this app's established editor/export
	// targets, so they must never regress to invalid.
	if (GP_FLEX_DISPLAY_TYPES.has(displayType)) {
		const valid = matchedSize !== null || isWithinGpBounds(width, height);
		const suggestion = valid
			? `${displayTypeName} accepts ${width}x${height}.`
			: `${displayTypeName} accepts any size from ${GP_MIN_SIDE_PX} to ${GP_MAX_SIDE_PX}px per side with aspect ratio up to ${GP_MAX_ASPECT_RATIO}:1; you provided ${width}x${height}.`;
		return {
			displayType,
			displayTypeName,
			matchedSize,
			providedDimensions: [width, height],
			suggestion,
			supportedDimensions,
			valid,
		};
	}

	const supportedList = supportedDimensions
		.map(([w, h]) => `${w}x${h}`)
		.join(" or ");
	const suggestion = matchedSize
		? `${displayTypeName} accepts ${width}x${height}.`
		: `${displayTypeName} expects ${supportedList}; you provided ${width}x${height}.`;

	return {
		displayType,
		displayTypeName,
		matchedSize,
		providedDimensions: [width, height],
		suggestion,
		supportedDimensions,
		valid: matchedSize !== null,
	};
}

interface CropParams {
	x: number;
	y: number;
	width: number;
	height: number;
}

const MIN_SPLIT_PARTS = 2;
const MAX_SPLIT_PARTS = 10;
const MIN_PANORAMA_RATIO = 1.5;
/** Room for rounding when a picture is measured against the accepted sizes. */
const PANORAMA_TOLERANCE = 0.02;
/** Sizes that fit a panorama this equally well are the same shape. */
const SAME_FIT = 0.005;
const MAX_SCREENSHOTS_PER_SET = 10;
const MAX_PIXEL_COUNT = 100_000_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024; // 50 MB

/** Two pictures of the narrowest accepted size, side by side. */
function minPanoramaRatio(sizes: [number, number][]): number {
	const narrowest = Math.min(...sizes.map(([w, h]) => w / h));
	return Math.min(
		MIN_PANORAMA_RATIO,
		MIN_SPLIT_PARTS * narrowest * (1 - PANORAMA_TOLERANCE),
	);
}

/** The first size that fills a panorama with whole pictures. */
function bestSplitSize<T extends { height: number; width: number }>(
	sizes: T[],
	panorama: { height: number; width: number },
): T {
	const misfit = (size: T) => {
		const pictures =
			(panorama.width * size.height) / (panorama.height * size.width);
		const whole = Math.max(MIN_SPLIT_PARTS, Math.round(pictures));
		return Math.abs(pictures / whole - 1);
	};
	const best = Math.min(...sizes.map(misfit));
	return sizes.find((size) => misfit(size) <= best + SAME_FIT) ?? sizes[0];
}

async function processScreenshot(
	inputBuffer: Buffer,
	displayType: string,
	cropParams?: CropParams,
	targetSizeOverride?: [number, number],
): Promise<{ buffer: Buffer; height: number; width: number }> {
	const image = sharp(inputBuffer);
	const meta = await image.metadata();
	const imgW = meta.width ?? 0;
	const imgH = meta.height ?? 0;

	if (imgW === 0 || imgH === 0) {
		throw new Error("Could not read image dimensions");
	}

	// Google Play accepts flexible sizes — when the source is already within
	// GP bounds and the user did not request a crop, pass pixels through
	// unchanged (PNG-convert + flatten only) instead of stretching to a preset.
	if (
		!cropParams &&
		!targetSizeOverride &&
		GP_FLEX_DISPLAY_TYPES.has(displayType) &&
		isWithinGpBounds(imgW, imgH)
	) {
		const passthrough = await sharp(inputBuffer)
			.flatten({ background: { b: 255, g: 255, r: 255 } })
			.png({ compressionLevel: 6 })
			.toBuffer();
		log.info(
			{ from: `${imgW}x${imgH}`, to: `${imgW}x${imgH}` },
			"Processed screenshot (GP pass-through)",
		);
		return { buffer: passthrough, height: imgH, width: imgW };
	}

	// Pick target size
	const sizes = REQUIRED_SIZES[displayType];
	if (!sizes?.length) {
		throw new Error(`Unknown display type: ${displayType}`);
	}

	// Use crop area dimensions for orientation/aspect when user provided crop
	const refW = cropParams ? cropParams.width : imgW;
	const refH = cropParams ? cropParams.height : imgH;

	const isPortrait = refH >= refW;
	const candidates = sizes.filter(([w, h]) => (isPortrait ? h >= w : w >= h));
	const pool = candidates.length > 0 ? candidates : sizes;

	const refAspect = refW / refH;
	let best = pool[0];
	let bestDiff = Math.abs(best[0] / best[1] - refAspect);
	for (const size of pool) {
		const diff = Math.abs(size[0] / size[1] - refAspect);
		if (diff < bestDiff) {
			best = size;
			bestDiff = diff;
		}
	}

	const [targetW, targetH] = targetSizeOverride ?? best;

	let pipeline: sharp.Sharp;

	if (cropParams) {
		// User-defined crop region
		pipeline = sharp(inputBuffer).extract({
			height: Math.round(cropParams.height),
			left: Math.round(cropParams.x),
			top: Math.round(cropParams.y),
			width: Math.round(cropParams.width),
		});
	} else {
		// Auto center-crop to target aspect ratio
		const targetAspect = targetW / targetH;
		const srcAspect = imgW / imgH;

		let cropW: number;
		let cropH: number;
		if (srcAspect > targetAspect) {
			cropH = imgH;
			cropW = Math.round(imgH * targetAspect);
		} else {
			cropW = imgW;
			cropH = Math.round(imgW / targetAspect);
		}

		pipeline = sharp(inputBuffer).extract({
			height: cropH,
			left: Math.round((imgW - cropW) / 2),
			top: Math.round((imgH - cropH) / 2),
			width: cropW,
		});
	}

	const processed = await pipeline
		.resize(targetW, targetH)
		.flatten({ background: { b: 255, g: 255, r: 255 } })
		.png({ compressionLevel: 6 })
		.toBuffer();

	log.info(
		{ from: `${imgW}x${imgH}`, to: `${targetW}x${targetH}` },
		"Processed screenshot",
	);

	return { buffer: processed, height: targetH, width: targetW };
}

/** One pending text next to the one in the store, for whoever approves it. */
export interface PendingTextDiff {
	field: string;
	newValue: string | null;
	oldValue: string | null;
	/** "version" = the App Store version editor, "listing" = the listing draft. */
	source: "listing" | "version";
}

/** The pending texts of one language in one editor. */
export interface PendingTextChange {
	diffs: PendingTextDiff[];
	fields: string[];
	/** A listing draft from before 0.30.5, which may be out of date. */
	isLeftover?: boolean;
	/** The store has no texts in this language. */
	isNewLanguage?: boolean;
	language: string;
}

/**
 * An edit in one editor also replaces the text that waits in the other, so one
 * change can wait in both. It is listed once: with the listing, where it can be
 * thrown out, or with the version when the listing draft is a leftover, which a
 * push leaves out.
 */
function listedOnce(
	listingChanges: PendingTextChange[],
	versionChanges: PendingTextChange[],
): PendingTextChange[] {
	const without = (change: PendingTextChange, others: PendingTextChange[]) => {
		const same = others
			.filter((other) => other.language === change.language)
			.flatMap((other) => other.diffs);
		const diffs = change.diffs.filter(
			(diff) =>
				!same.some(
					(other) =>
						toVersionField(other.field) === toVersionField(diff.field) &&
						sameText(other.newValue, diff.newValue),
				),
		);
		return { ...change, diffs, fields: diffs.map((diff) => diff.field) };
	};
	return [
		...listingChanges.map((change) =>
			change.isLeftover ? without(change, versionChanges) : change,
		),
		...versionChanges.map((change) =>
			without(
				change,
				listingChanges.filter((listing) => !listing.isLeftover),
			),
		),
	].filter((change) => change.diffs.length > 0);
}

// Per-item outcome of publishAll. `ref` is the language (listings /
// localizations) or the asset filename/id; `error` is set only when failed.
export interface PublishReportItem {
	error?: string;
	kind: "asset" | "listing" | "localization";
	ref: string;
	status: "failed" | "published";
}

interface PublishOptions {
	/**
	 * Leaves out the listing texts from before 0.30.5, for every place where
	 * nobody has just read both texts.
	 */
	skipLeftovers?: boolean;
	submitForReview?: boolean;
}

export interface PublishAllResult {
	assets: { published: number };
	listings: { published: number };
	report: PublishReportItem[];
	/** False when it was not asked for, and when a change or the submission was refused. */
	submittedForReview: boolean;
	/** Languages with a text left out on request (`skipLeftovers`): it still waits. */
	leftovers?: string[];
	/** Why the submission failed. The changes in `report` are in the store all the same. */
	submitError?: string;
	versionLocalizations: { errors?: string[]; published: number };
}

function deliveryState(attributes: ApiResource["attributes"]): unknown {
	return (attributes.assetDeliveryState as { state?: string } | undefined)
		?.state;
}

/** What one call has added to a screenshot set, to be taken back when it fails. */
interface AddedToSet {
	created: { id: string; type: string }[];
	/** The file whose reservation was requested and not confirmed yet. */
	reserving?: { fileName: string; fileSize: number };
}

/** Runs a store request and passes a refusal on with Apple's reason. */
async function storeCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (!(err instanceof Error)) throw err;
		log.warn({ err }, "App Store Connect refused a screenshot change");
		buildError("storeApiError", { info: extractAscError(err) });
	}
}

/**
 * What waits in a version when a publish starts. An edit saved while it runs
 * was not approved with the rest, so it stays for the next one.
 */
interface PendingVersion {
	drafts: { changes: VersionText; draft: VersionLocalization }[];
	listingDrafts: (typeof listings.$inferSelect)[];
	version: typeof appVersions.$inferSelect;
}

type VersionLocalization = typeof versionLocalizations.$inferSelect;

export class PublishingService {
	static async getOverview(appId: string) {
		await PublishingService.refreshStoreTexts(appId);
		const app = await PublishingService.getAppWithStore(appId);

		// Listing changes
		const dirtyDrafts = await db
			.select()
			.from(listings)
			.where(
				and(
					eq(listings.appId, appId),
					eq(listings.isDirty, true),
					eq(listings.source, "draft"),
				),
			);

		const diffsByLang = new Map(
			(await ListingsService.getDraftDiffs(appId)).map((d) => [
				d.language,
				d.fields,
			]),
		);

		const storeTexts = await Promise.all([
			db
				.select({ language: listings.language })
				.from(listings)
				.where(and(eq(listings.appId, appId), eq(listings.source, "remote"))),
			db
				.select({ language: versionLocalizations.language })
				.from(versionLocalizations)
				.where(
					and(
						eq(versionLocalizations.appId, appId),
						eq(versionLocalizations.source, "remote"),
					),
				),
		]);
		const storeLanguages = new Set(
			storeTexts.flat().map(({ language }) => language),
		);
		// A connected store without a single text was not read yet, so nothing is
		// known about its languages.
		const isNewLanguage = (language: string) =>
			!storeLanguages.has(language) &&
			(storeLanguages.size > 0 || app.store.connectionMode !== "api");

		let listingChanges = dirtyDrafts
			.flatMap(({ language, leftoverFields }): PendingTextChange[] => {
				const diffs = (diffsByLang.get(language) ?? [])
					// Only what a publish sends: it leaves a field without a draft
					// text alone, and the App Store has no video address.
					.filter(
						(diff) =>
							diff.newValue !== null &&
							!(diff.field === "videoUrl" && app.store.type === "app_store"),
					)
					.map((diff): PendingTextDiff => ({ ...diff, source: "listing" }));
				const isLeftover = ({ field }: PendingTextDiff) =>
					leftoverFields.includes(field);
				const change = (part: PendingTextDiff[]): PendingTextChange => ({
					diffs: part,
					fields: part.map((diff) => diff.field),
					language,
					...(isNewLanguage(language) ? { isNewLanguage: true } : {}),
				});
				return [
					change(diffs.filter((diff) => !isLeftover(diff))),
					{ ...change(diffs.filter(isLeftover)), isLeftover: true },
				];
			})
			.filter((c) => c.diffs.length > 0);

		// App Store listing content lives in per-version localizations, NOT the
		// `listings` table — fold dirty version-localization drafts into the same
		// listing-changes summary so the push flow sees (and can push) them.
		if (app.store.type === "app_store") {
			listingChanges = listedOnce(
				listingChanges,
				await PublishingService.getDirtyVersionLocalizationChanges(appId),
			);
			const copyright = await PublishingService.unsentCopyright(appId);
			if (copyright) {
				listingChanges.push({
					// The new text replaces the synced one, so the old one is unknown.
					diffs: [
						{
							field: COPYRIGHT_REF,
							newValue: copyright,
							oldValue: null,
							source: "version",
						},
					],
					fields: [COPYRIGHT_REF],
					language: COPYRIGHT_REF,
				});
			}
		}

		// Asset changes
		const assetChanges = await AssetsService.getDirtyCount(appId);

		// Version info (App Store only) — use cached data
		let version: {
			isEditable: boolean;
			state: string;
			suggestedVersion: string | null;
			versionString: string;
		} | null = null;
		if (app.store.type === "app_store") {
			const cachedVersions = await db
				.select()
				.from(appVersions)
				.where(eq(appVersions.appId, appId));

			if (cachedVersions.length > 0) {
				// The rows come in no order, and an old version is no base for the
				// number of the next one.
				const [newest] = cachedVersions.toSorted((a, b) =>
					b.versionString.localeCompare(a.versionString, undefined, {
						numeric: true,
					}),
				);
				const latest = cachedVersions.find((v) => v.isEditable) ?? newest;
				version = {
					isEditable: latest.isEditable,
					state: latest.state,
					suggestedVersion: latest.isEditable
						? null
						: suggestNextVersion(latest.versionString),
					versionString: latest.versionString,
				};
			}
		} else {
			// Google Play: synthetic version (always editable)
			version = {
				isEditable: true,
				state: "ACTIVE",
				suggestedVersion: null,
				versionString: "Current",
			};
		}

		return {
			assets: assetChanges,
			hasPendingChanges: listingChanges.length > 0 || assetChanges.count > 0,
			listings: {
				changes: listingChanges,
				count: listingChanges.length,
			},
			version,
		};
	}

	private static async unsentCopyright(appId: string): Promise<string | null> {
		const [version] = await db
			.select({ copyright: appVersions.copyright })
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					inArray(appVersions.state, EDITABLE_VERSION_STATES),
					eq(appVersions.copyrightDirty, true),
					ne(appVersions.copyright, ""),
				),
			)
			.limit(1);
		return version?.copyright ?? null;
	}

	static async getPushPreview(appId: string) {
		const app = await PublishingService.getAppWithStore(appId);
		const isIos = app.store.type === "app_store";

		// Reuse overview for listings + assets
		const overview = await PublishingService.getOverview(appId);

		// Categories (from apps table)
		const categories =
			app.primaryCategory || app.secondaryCategory
				? {
						primaryCategory: app.primaryCategory ?? null,
						secondaryCategory: app.secondaryCategory ?? null,
					}
				: null;

		// Age Rating
		const ageRating = await AgeRatingService.get(appId);
		const ageRatingPreview = ageRating
			? {
					appleRating: ageRating.appleRating,
					configured: true,
					googleRating: ageRating.googleRating,
					presetId: ageRating.presetId,
				}
			: { configured: false };

		// Privacy Declaration
		const privacy = await PrivacyDeclarationService.get(appId);
		const privacyPreview = privacy
			? {
					configured: true,
					dataCollectionCount: Array.isArray(privacy.dataCollections)
						? privacy.dataCollections.length
						: 0,
					templateId: privacy.templateId,
					trackingEnabled: privacy.trackingEnabled,
				}
			: { configured: false };

		// Purchases summary
		const allPurchases = await db
			.select({ id: inAppPurchases.id, name: inAppPurchases.name })
			.from(inAppPurchases)
			.where(eq(inAppPurchases.appId, appId));

		const allGroups = await db
			.select({ id: subscriptionGroups.id, name: subscriptionGroups.name })
			.from(subscriptionGroups)
			.where(eq(subscriptionGroups.appId, appId));

		const purchaseIds = allPurchases.map((p) => p.id);
		let localizationCount = 0;
		let priceCount = 0;

		if (purchaseIds.length > 0) {
			const locs = await db
				.select({ id: purchaseLocalizations.id })
				.from(purchaseLocalizations)
				.where(inArray(purchaseLocalizations.purchaseId, purchaseIds));
			localizationCount = locs.length;

			const prices = await db
				.select({ id: purchasePrices.id })
				.from(purchasePrices)
				.where(inArray(purchasePrices.purchaseId, purchaseIds));
			priceCount = prices.length;
		}

		const purchasesPreview = {
			groupCount: allGroups.length,
			localizationCount,
			priceCount,
			purchaseCount: allPurchases.length,
		};

		return {
			ageRating: ageRatingPreview,
			assets: overview.assets,
			categories,
			isIos,
			listings: overview.listings,
			privacy: privacyPreview,
			purchases: purchasesPreview,
			version: overview.version,
		};
	}

	/**
	 * `listingOnly` reads the texts of the version the listing belongs to and
	 * leaves out those of the older versions, which takes one request each.
	 */
	static async syncVersions(
		appId: string,
		{ listingOnly = false }: { listingOnly?: boolean } = {},
	): Promise<{ error?: string; source: "cache" | "live"; synced: number }> {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			return { source: "cache" as const, synced: 0 };
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		if (!credentials.keyId) {
			return { source: "cache" as const, synced: 0 };
		}

		const isOutdated = watchPublishes(appId);
		const outdated = (synced: number) => ({
			error: PUBLISH_RUNNING,
			source: "cache" as const,
			synced,
		});
		if (isOutdated()) return outdated(0);

		try {
			const { readAll } = await createAppStoreClient(credentials);
			const { data } = await readAll(`apps/${app.externalId}/appStoreVersions`);
			const ascVersions = iosListingVersions((data ?? []) as ApiResource[]);

			if (!ascVersions.length) {
				return { source: "live" as const, synced: 0 };
			}
			// The version the listing belongs to, as in the listing sync.
			const listingVersion =
				ascVersions.find(isEditableVersion) ?? ascVersions[0];

			// Fetch appInfo localizations for title/subtitle. A version being
			// prepared has its own app info, next to the one on sale.
			const { data: infoData } = await readAll(
				`apps/${app.externalId}/appInfos`,
			);
			const appInfos = (infoData ?? []) as ApiResource[];
			const infoOf = (version: ApiResource): ApiResource | undefined =>
				isEditableVersion(version)
					? currentAppInfo(appInfos)
					: (appInfos.find((info) => !isEditableVersion(info)) ?? appInfos[0]);
			const infoLocsByInfo = new Map<string, Map<string, ApiResource>>();
			for (const info of appInfos) {
				if (listingOnly && info !== infoOf(listingVersion)) continue;
				const { data: infoLocs } = await readAll(
					`appInfos/${info.id}/appInfoLocalizations`,
				);
				infoLocsByInfo.set(
					info.id,
					new Map(
						((infoLocs ?? []) as ApiResource[]).map((l) => [
							l.attributes.locale as string,
							l,
						]),
					),
				);
			}

			let synced = 0;
			const now = new Date();

			for (const v of ascVersions) {
				const state = versionState(v) ?? "";
				const versionString = (v.attributes.versionString as string) ?? "";
				const copyright = (v.attributes.copyright as string) ?? "";
				const isEditable = isEditableVersion(v);
				const unsentCopyright = isEditable
					? await db.$count(
							appVersions,
							and(
								eq(appVersions.appId, appId),
								eq(appVersions.externalId, v.id),
								eq(appVersions.copyrightDirty, true),
								notInArray(appVersions.copyright, ["", copyright ?? ""]),
							),
						)
					: 0;

				// Upsert app_versions
				const [dbVersion] = await db
					.insert(appVersions)
					.values({
						appId,
						copyright,
						externalId: v.id,
						isEditable,
						state,
						syncedAt: now,
						versionString,
					})
					.onConflictDoUpdate({
						set: {
							...(unsentCopyright > 0
								? {}
								: { copyright, copyrightDirty: false }),
							isEditable,
							state,
							syncedAt: now,
							versionString,
						},
						target: [appVersions.appId, appVersions.externalId],
					})
					.returning();

				if (listingOnly && v !== listingVersion) continue;

				const infoLocByLang = infoLocsByInfo.get(infoOf(v)?.id ?? "");

				// Fetch localizations for this version
				const { data: versionLocs } = await readAll(
					`appStoreVersions/${v.id}/appStoreVersionLocalizations`,
				);
				const isSaved = await changeTexts(appId, async (tx) => {
					if (isOutdated()) return false;
					const remotesBefore = await tx
						.select()
						.from(versionLocalizations)
						.where(
							and(
								eq(versionLocalizations.versionId, dbVersion.id),
								eq(versionLocalizations.source, "remote"),
							),
						);

					const ascLocales: string[] = [];

					for (const loc of (versionLocs ?? []) as ApiResource[]) {
						const attrs = loc.attributes;
						const locale = attrs.locale as string;
						ascLocales.push(locale);
						const infoLoc = infoLocByLang?.get(locale);
						const versionText = {
							description: (attrs.description as string) ?? "",
							keywords: (attrs.keywords as string) ?? "",
							marketingUrl: (attrs.marketingUrl as string) ?? "",
							promotionalText: (attrs.promotionalText as string) ?? "",
							supportUrl: (attrs.supportUrl as string) ?? "",
							whatsNew: (attrs.whatsNew as string) ?? "",
						};
						const nameText = {
							subtitle: (infoLoc?.attributes?.subtitle as string) ?? "",
							title: (infoLoc?.attributes?.name as string) ?? "",
						};
						const read = {
							...versionText,
							...nameText,
							externalId: loc.id,
							syncedAt: now,
						};

						const [remote] = await tx
							.insert(versionLocalizations)
							.values({
								...read,
								appId,
								language: locale,
								source: "remote",
								versionId: dbVersion.id,
							})
							.onConflictDoUpdate({
								set: read,
								target: [
									versionLocalizations.versionId,
									versionLocalizations.language,
									versionLocalizations.source,
								],
							})
							.returning();
						await moveUntouchedVersionDraft(
							tx,
							remotesBefore.find((r) => r.language === locale),
							remote,
						);
						// Or the listing, the Publish page and the diffs go on showing an
						// older text as the one in the store.
						if (v === listingVersion)
							await ListingsService.saveStoreText(tx, appId, locale, {
								...toListingText({
									...versionText,
									...(infoLoc ? nameText : {}),
								}),
								...(infoLoc
									? {
											privacyUrl:
												(infoLoc.attributes.privacyPolicyUrl as string) ?? "",
										}
									: {}),
							});
					}

					// Remove localizations that no longer exist in ASC
					if (ascLocales.length > 0) {
						const deleted = await tx
							.delete(versionLocalizations)
							.where(
								and(
									eq(versionLocalizations.versionId, dbVersion.id),
									notInArray(versionLocalizations.language, ascLocales),
								),
							)
							.returning();

						if (deleted.length > 0) {
							log.info(
								{
									appId,
									removed: deleted.map((d) => d.language),
									versionId: v.id,
								},
								"Removed stale localizations not in ASC",
							);
						}
						// What waited there has no place in the version any more. In the
						// listing the user still sees it, and no push sends it by itself.
						const unsent = deleted.filter(
							(d) => isEditable && d.source === "draft" && d.isDirty,
						);
						for (const draft of unsent) {
							const text = toListingText(
								changedText(
									VERSION_LOC_FIELDS,
									draft,
									deleted.find(
										(d) =>
											d.source === "remote" && d.language === draft.language,
									),
								),
							);
							if (Object.keys(text).length === 0) continue;
							await ListingsService.saveDraft(
								tx,
								{ appId, language: draft.language, store: app.store },
								text,
								{ isMoved: true, leftoverFields: Object.keys(text) },
							);
						}
					}
					return true;
				});
				if (!isSaved) return outdated(synced);

				synced++;
			}

			await db
				.update(apps)
				.set({ lastSyncedAt: new Date() })
				.where(eq(apps.id, appId));

			PublishingService.storeTextReads.set(appId, {
				done: Promise.resolve(),
				until: Date.now() + STORE_TEXT_MAX_AGE_MS,
			});
			log.info({ appId, listingOnly, synced }, "Synced versions from ASC");
			return { source: "live" as const, synced };
		} catch (err) {
			log.warn({ appId, err }, "Could not sync versions from ASC, using cache");
			return {
				error: extractAscError(err),
				source: "cache" as const,
				synced: 0,
			};
		}
	}

	/** Per app: the last read of its store texts and until when it is good. */
	private static readonly storeTextReads = new Map<
		string,
		{ done: Promise<unknown>; until: number }
	>();

	/**
	 * Read the store texts again before a person or an agent works with them. An
	 * old copy shown as the text in the store gets approved, and the publish then
	 * replaces a newer text that nobody saw. Never fails and never waits long: a
	 * store that does not answer must not keep a page from opening.
	 */
	static async refreshStoreTexts(appId: string): Promise<void> {
		let read = PublishingService.storeTextReads.get(appId);
		if (!read || read.until <= Date.now()) {
			const started = {
				done: PublishingService.readStoreTexts(appId)
					.catch((err) => {
						log.warn(
							{ appId, err: errorMessage(err) },
							"Could not read the store texts again, using the last ones",
						);
						return 0;
					})
					.then((goodForMs) => {
						started.until = Date.now() + goodForMs;
					}),
				until: Number.POSITIVE_INFINITY,
			};
			read = started;
			PublishingService.storeTextReads.set(appId, read);
		}
		await Promise.race([read.done, sleep(STORE_TEXT_WAIT_MS)]);
	}

	private static async readStoreTexts(appId: string): Promise<number> {
		const app = await PublishingService.getAppWithStore(appId);
		if (app.store.connectionMode !== "api") return 0;
		if (app.store.type === "app_store") {
			const { error } = await PublishingService.syncVersions(appId, {
				listingOnly: true,
			});
			return error ? STORE_TEXT_RETRY_MS : STORE_TEXT_MAX_AGE_MS;
		}
		// Reading Google Play opens an edit, and that ends the edit in which a
		// publish or an upload of the same account is running. So the texts of the
		// other stores are read here only when there are none yet.
		const known = await db.$count(
			listings,
			and(eq(listings.appId, appId), eq(listings.source, "remote")),
		);
		if (known === 0) await ListingsService.syncFromStore(appId);
		return 0;
	}

	static async listVersions(appId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: return a single synthetic "default" version (GP has no version concept)
		if (app.store.type !== "app_store") {
			return {
				source: "live" as const,
				versions: [
					{
						id: "default",
						isEditable: true,
						state: "ACTIVE",
						versionString: "Current",
					},
				],
			};
		}

		if (!app.store.credentials) {
			return { source: "live" as const, versions: [] };
		}

		// Try to sync from ASC first
		const syncResult = await PublishingService.syncVersions(appId);

		// Read from local DB
		const cachedVersions = await db
			.select()
			.from(appVersions)
			.where(eq(appVersions.appId, appId));

		return {
			source: syncResult.source,
			versions: cachedVersions.map((v) => ({
				id: v.externalId,
				isEditable: v.isEditable,
				state: v.state,
				versionString: v.versionString,
			})),
		};
	}

	static async getVersionLocalizations(appId: string, versionId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: return listings data mapped to the version localizations shape
		if (app.store.type !== "app_store") {
			const appListings = await db
				.select()
				.from(listings)
				.where(eq(listings.appId, appId));

			// Merge drafts over remotes (same pattern as iOS version localizations)
			const remotes = appListings.filter((l) => l.source === "remote");
			const draftByLang = new Map(
				appListings
					.filter((l) => l.source === "draft")
					.map((d) => [d.language, d]),
			);

			const localizations = remotes.map((remote) => {
				const draft = draftByLang.get(remote.language);
				const merged = draft ?? remote;
				return {
					description: "",
					fullDescription: merged.fullDesc ?? "",
					isDirty: draft?.isDirty ?? false,
					keywords: "",
					language: merged.language,
					localizationId: remote.id,
					marketingUrl: undefined as string | undefined,
					promotionalText: undefined as string | undefined,
					shortDescription: merged.shortDesc ?? "",
					subtitle: "",
					supportUrl: undefined as string | undefined,
					title: merged.title ?? "",
					whatsNew: undefined as string | undefined,
				};
			});

			return {
				copyright: "",
				localizations,
				source: "live" as const,
				state: "ACTIVE",
				versionId: "default",
				versionString: "Current",
			};
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		// Find the cached version by externalId
		let [dbVersion] = await db
			.select()
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					eq(appVersions.externalId, versionId),
				),
			)
			.limit(1);

		// If no cached version, try syncing first
		if (!dbVersion) {
			await PublishingService.syncVersions(appId);
			const result = await db
				.select()
				.from(appVersions)
				.where(
					and(
						eq(appVersions.appId, appId),
						eq(appVersions.externalId, versionId),
					),
				)
				.limit(1);
			dbVersion = result[0];
		}

		if (!dbVersion) buildError("notFound", { info: "Version not found" });

		// Get remote localizations
		const remoteLocs = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.versionId, dbVersion.id),
					eq(versionLocalizations.source, "remote"),
				),
			);

		// Get draft localizations
		const draftLocs = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.versionId, dbVersion.id),
					eq(versionLocalizations.source, "draft"),
				),
			);

		const draftByLang = new Map(draftLocs.map((d) => [d.language, d]));

		// Merge: unsent draft over remote. Once a draft is sent, the remote row
		// is the newer text.
		const localizations = remoteLocs.map((remote) => {
			const draft = draftByLang.get(remote.language);
			const merged = draft?.isDirty ? draft : remote;
			return {
				description: merged.description ?? "",
				isDirty: draft?.isDirty ?? false,
				keywords: merged.keywords ?? "",
				language: merged.language,
				localizationId: remote.externalId ?? remote.id,
				marketingUrl: merged.marketingUrl ?? undefined,
				promotionalText: merged.promotionalText ?? undefined,
				subtitle: merged.subtitle ?? "",
				supportUrl: merged.supportUrl ?? undefined,
				title: merged.title ?? "",
				whatsNew: merged.whatsNew ?? undefined,
			};
		});

		// Determine source based on sync freshness
		const isFresh =
			dbVersion.syncedAt && Date.now() - dbVersion.syncedAt.getTime() < 60_000;
		const source = isFresh ? ("live" as const) : ("cache" as const);

		return {
			copyright: dbVersion.copyright ?? "",
			localizations,
			source,
			state: dbVersion.state,
			versionId,
			versionString: dbVersion.versionString,
		};
	}

	static async updateVersionCopyright(
		appId: string,
		versionId: string,
		copyright: string,
	) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Copyright is only available for App Store apps",
			});
		}

		// The version page saves what it has just loaded: that is not an edit.
		const unchanged = await db.$count(
			appVersions,
			and(
				eq(appVersions.appId, appId),
				eq(appVersions.externalId, versionId),
				eq(appVersions.copyright, copyright),
				eq(appVersions.copyrightDirty, false),
			),
		);
		if (unchanged > 0) return { savedLocally: false, updated: true };

		// Save locally first
		await db
			.update(appVersions)
			.set({ copyright, copyrightDirty: true })
			.where(
				and(
					eq(appVersions.appId, appId),
					eq(appVersions.externalId, versionId),
				),
			);

		// Try to push to ASC
		let savedLocally = false;
		try {
			const credentials = decryptCredentials(
				app.store.credentials!,
				app.store.workspaceId,
			);
			const client = await createAppStoreClient(credentials);
			await client.update(
				{ id: versionId, type: "appStoreVersions" },
				{ attributes: { copyright } },
			);

			// Mark as clean after successful push
			await db
				.update(appVersions)
				.set({ copyrightDirty: false })
				.where(
					and(
						eq(appVersions.appId, appId),
						eq(appVersions.externalId, versionId),
					),
				);
		} catch (err) {
			log.warn(
				{ appId, err, versionId },
				"Could not push copyright to ASC, saved locally",
			);
			savedLocally = true;
		}

		log.info({ appId, savedLocally, versionId }, "Updated version copyright");
		return { savedLocally, updated: true };
	}

	static async getReviewDetail(appId: string, versionId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Review detail is only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		try {
			const { data: reviewDetail } = await client.read(
				`appStoreVersions/${versionId}/appStoreReviewDetail`,
			);

			if (!reviewDetail) {
				return { reviewDetail: null };
			}

			const detail = reviewDetail as unknown as ApiResource;
			const attrs = detail.attributes;

			// Fetch attachments
			let attachments: {
				id: string;
				fileName: string;
				fileSize: number;
				url: string;
			}[] = [];

			try {
				const { data: attachmentData } = await client.readAll(
					`appStoreReviewDetails/${detail.id}/appStoreReviewAttachments`,
				);

				attachments = ((attachmentData ?? []) as ApiResource[]).map((att) => {
					const a = att.attributes;
					const asset = a.uploadOperations
						? undefined
						: (a.imageAsset as Record<string, unknown> | undefined);
					let url = "";
					if (asset?.templateUrl) {
						url = (asset.templateUrl as string)
							.replace("{w}", String(asset.width ?? 0))
							.replace("{h}", String(asset.height ?? 0))
							.replace("{f}", "png");
					}
					return {
						fileName: (a.fileName as string) ?? "",
						fileSize: (a.fileSize as number) ?? 0,
						id: att.id,
						url,
					};
				});
			} catch {
				log.warn({ appId, versionId }, "Could not fetch review attachments");
			}

			return {
				reviewDetail: {
					attachments,
					contactEmail: (attrs.contactEmail as string) ?? "",
					contactFirstName: (attrs.contactFirstName as string) ?? "",
					contactLastName: (attrs.contactLastName as string) ?? "",
					contactPhone: (attrs.contactPhone as string) ?? "",
					demoAccountName: (attrs.demoAccountName as string) ?? "",
					demoAccountPassword: (attrs.demoAccountPassword as string) ?? "",
					demoAccountRequired: (attrs.demoAccountRequired as boolean) ?? false,
					notes: (attrs.notes as string) ?? "",
					reviewDetailId: detail.id,
				},
			};
		} catch (err) {
			// If 404, no review detail exists yet
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("404") || msg.includes("not found")) {
				return { reviewDetail: null };
			}
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, versionId },
				"Failed to fetch review detail",
			);
			buildError("storeApiError", {
				info: `Failed to fetch review detail: ${detail}`,
			});
		}
	}

	static async updateReviewDetail(
		appId: string,
		versionId: string,
		data: {
			contactFirstName?: string;
			contactLastName?: string;
			contactPhone?: string;
			contactEmail?: string;
			demoAccountName?: string;
			demoAccountPassword?: string;
			demoAccountRequired?: boolean;
			notes?: string;
		},
	) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Review detail is only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials!,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		const attributes: Record<string, string | boolean> = {};
		if (data.contactFirstName !== undefined)
			attributes.contactFirstName = data.contactFirstName;
		if (data.contactLastName !== undefined)
			attributes.contactLastName = data.contactLastName;
		if (data.contactPhone !== undefined)
			attributes.contactPhone = data.contactPhone;
		if (data.contactEmail !== undefined)
			attributes.contactEmail = data.contactEmail;
		if (data.demoAccountName !== undefined)
			attributes.demoAccountName = data.demoAccountName;
		if (data.demoAccountPassword !== undefined)
			attributes.demoAccountPassword = data.demoAccountPassword;
		if (data.demoAccountRequired !== undefined)
			attributes.demoAccountRequired = data.demoAccountRequired;
		if (data.notes !== undefined) attributes.notes = data.notes;

		try {
			// Try to get existing review detail
			let reviewDetailId: string | null = null;
			try {
				const { data: existing } = await client.read(
					`appStoreVersions/${versionId}/appStoreReviewDetail`,
				);
				if (existing) {
					reviewDetailId = (existing as unknown as ApiResource).id;
				}
			} catch {
				// No existing detail
			}

			if (reviewDetailId) {
				await client.update(
					{ id: reviewDetailId, type: "appStoreReviewDetails" },
					{ attributes },
				);
			} else {
				await client.create({
					attributes,
					relationships: {
						appStoreVersion: { id: versionId, type: "appStoreVersions" },
					},
					type: "appStoreReviewDetails",
				});
			}
		} catch (err) {
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, versionId },
				"Failed to update review detail",
			);
			buildError("storeApiError", {
				info: `Failed to update review detail: ${detail}`,
			});
		}

		log.info({ appId, versionId }, "Updated review detail");
		return { updated: true };
	}

	static async uploadReviewAttachment(
		appId: string,
		versionId: string,
		file: File,
	) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Review attachments are only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		// Get review detail ID
		let reviewDetailId: string;
		try {
			const { data: existing } = await client.read(
				`appStoreVersions/${versionId}/appStoreReviewDetail`,
			);
			if (!existing) {
				buildError("notFound", {
					info: "Review detail not found. Save review information first.",
				});
			}
			reviewDetailId = (existing as unknown as ApiResource).id;
		} catch (err) {
			if (err && typeof err === "object" && "status" in err) throw err;
			const detail = extractAscError(err);
			buildError("storeApiError", {
				info: `Failed to get review detail: ${detail}`,
			});
		}

		const buffer = Buffer.from(await file.arrayBuffer());

		try {
			const attachment = (await client.create({
				attributes: {
					fileName: file.name,
					fileSize: buffer.length,
				},
				relationships: {
					appStoreReviewDetail: {
						id: reviewDetailId,
						type: "appStoreReviewDetails",
					},
				},
				type: "appStoreReviewAttachments",
			})) as unknown as ApiResource;

			await uploadAndCommitAsset(
				client,
				attachment,
				buffer,
				"reviewAttachment",
			);

			log.info(
				{ appId, attachmentId: attachment.id, fileName: file.name },
				"Uploaded review attachment",
			);

			return { attachmentId: attachment.id, uploaded: true };
		} catch (err) {
			if (err && typeof err === "object" && "status" in err) throw err;
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, fileName: file.name },
				"Failed to upload review attachment",
			);
			buildError("storeApiError", {
				info: `Failed to upload attachment: ${detail}`,
			});
		}
	}

	static async deleteReviewAttachment(appId: string, attachmentId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Review attachments are only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const { remove } = await createAppStoreClient(credentials);

		await remove({ id: attachmentId, type: "appStoreReviewAttachments" });

		log.info({ appId, attachmentId }, "Deleted review attachment");
		return { deleted: true };
	}

	static async updateVersionLocalization(
		appId: string,
		versionId: string,
		localizationId: string,
		data: {
			description?: string;
			fullDescription?: string;
			keywords?: string;
			marketingUrl?: string;
			promotionalText?: string;
			shortDescription?: string;
			subtitle?: string;
			supportUrl?: string;
			title?: string;
			whatsNew?: string;
		},
	) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: save to the listings table via ListingsService
		if (app.store.type !== "app_store") {
			// localizationId is the listings.id — look up the language
			const [listing] = await db
				.select({ language: listings.language })
				.from(listings)
				.where(eq(listings.id, localizationId))
				.limit(1);

			if (!listing) buildError("notFound", { info: "Listing not found" });

			const updateData: Record<string, string | undefined> = {};
			if (data.title !== undefined) updateData.title = data.title;
			if (data.fullDescription !== undefined)
				updateData.fullDesc = data.fullDescription;
			if (data.description !== undefined)
				updateData.fullDesc = data.description;
			if (data.shortDescription !== undefined)
				updateData.shortDesc = data.shortDescription;
			if (data.subtitle !== undefined) updateData.shortDesc = data.subtitle;
			if (data.keywords !== undefined) updateData.keywords = data.keywords;
			if (data.whatsNew !== undefined) updateData.whatsNew = data.whatsNew;

			const { listing: result } = await ListingsService.updateDraft(
				appId,
				listing.language,
				updateData,
			);
			return {
				language: listing.language,
				localizationId,
				result,
				updated: true,
			};
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		// Find the cached version by externalId (versionId is ASC external ID)
		const [dbVersion] = await db
			.select()
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					eq(appVersions.externalId, versionId),
				),
			)
			.limit(1);

		if (!dbVersion)
			buildError("notFound", { info: "Version not found in local cache" });

		const replacedListingDraft = await changeTexts(appId, async (tx) => {
			// Find the remote localization to get language
			const [remoteLoc] = await tx
				.select()
				.from(versionLocalizations)
				.where(
					and(
						eq(versionLocalizations.versionId, dbVersion.id),
						eq(versionLocalizations.source, "remote"),
						eq(versionLocalizations.externalId, localizationId),
					),
				)
				.limit(1);

			if (!remoteLoc)
				buildError("notFound", { info: "Localization not found" });

			// The editor saves one field at a time, so edits that were saved before
			// and are not in the store yet stay in the draft.
			const [unsentDraft] = await tx
				.select()
				.from(versionLocalizations)
				.where(
					and(
						eq(versionLocalizations.versionId, dbVersion.id),
						eq(versionLocalizations.language, remoteLoc.language),
						eq(versionLocalizations.source, "draft"),
						eq(versionLocalizations.isDirty, true),
					),
				)
				.limit(1);
			const base = unsentDraft ?? remoteLoc;

			// Build the draft data: start with the base values, overlay provided fields
			const draftValues = {
				appId,
				description: data.description ?? base.description,
				externalId: localizationId,
				isDirty: true,
				keywords: data.keywords ?? base.keywords,
				language: remoteLoc.language,
				marketingUrl: data.marketingUrl ?? base.marketingUrl,
				promotionalText: data.promotionalText ?? base.promotionalText,
				source: "draft" as const,
				subtitle: data.subtitle ?? base.subtitle,
				supportUrl: data.supportUrl ?? base.supportUrl,
				title: data.title ?? base.title,
				versionId: dbVersion.id,
				whatsNew: data.whatsNew ?? base.whatsNew,
			};

			// Upsert draft
			await tx
				.insert(versionLocalizations)
				.values(draftValues)
				.onConflictDoUpdate({
					set: {
						description: draftValues.description,
						externalId: localizationId,
						isDirty: true,
						keywords: draftValues.keywords,
						marketingUrl: draftValues.marketingUrl,
						promotionalText: draftValues.promotionalText,
						subtitle: draftValues.subtitle,
						supportUrl: draftValues.supportUrl,
						title: draftValues.title,
						whatsNew: draftValues.whatsNew,
					},
					target: [
						versionLocalizations.versionId,
						versionLocalizations.language,
						versionLocalizations.source,
					],
				});

			if (!dbVersion.isEditable) return {};
			const edited: VersionText = {};
			for (const field of VERSION_LOC_FIELDS) {
				const value = data[field];
				if (value !== undefined && !sameText(value, base[field]))
					edited[field] = value;
			}
			return overrideListingDraft(tx, appId, remoteLoc.language, edited, {
				before: base,
				store: remoteLoc,
			});
		});

		log.info(
			{ appId, fields: Object.keys(data), localizationId, savedLocally: true },
			"Saved version localization draft locally",
		);

		return {
			...(Object.keys(replacedListingDraft).length > 0
				? { replacedListingDraft }
				: {}),
			savedLocally: true,
			updated: true,
		};
	}

	/** Every version that can still be edited, with what waits in it now. */
	private static async pendingVersions(
		appId: string,
	): Promise<PendingVersion[]> {
		const versions = await db
			.select()
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					inArray(appVersions.state, EDITABLE_VERSION_STATES),
				),
			);
		return Promise.all(versions.map(PublishingService.pendingVersion));
	}

	private static async pendingVersion(
		version: PendingVersion["version"],
	): Promise<PendingVersion> {
		const rows = await db
			.select()
			.from(versionLocalizations)
			.where(eq(versionLocalizations.versionId, version.id));
		return {
			drafts: rows
				.filter((row) => row.source === "draft" && row.isDirty)
				.map((draft) => ({
					changes: changedText(
						VERSION_LOC_FIELDS,
						draft,
						rows.find(
							(row) =>
								row.source === "remote" && row.language === draft.language,
						),
					),
					draft,
				})),
			// The listing belongs to the version being prepared, not to one on sale.
			listingDrafts: version.isEditable
				? await db
						.select()
						.from(listings)
						.where(
							and(
								eq(listings.appId, version.appId),
								eq(listings.source, "draft"),
							),
						)
				: [],
			version,
		};
	}

	static async publishVersionLocalizations(appId: string, versionId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		// Find the cached version
		const [dbVersion] = await db
			.select()
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					eq(appVersions.externalId, versionId),
				),
			)
			.limit(1);

		if (!dbVersion)
			buildError("notFound", { info: "Version not found in local cache" });

		return publishAlone(appId, async () =>
			PublishingService.publishPendingVersion(
				app,
				await PublishingService.pendingVersion(dbVersion),
			),
		);
	}

	private static async publishPendingVersion(
		app: Awaited<ReturnType<typeof PublishingService.getAppWithStore>>,
		pending: PendingVersion,
	) {
		return whilePublishing(app.id, () =>
			PublishingService.sendPendingVersion(app, pending),
		);
	}

	private static async sendPendingVersion(
		app: Awaited<ReturnType<typeof PublishingService.getAppWithStore>>,
		{ drafts, listingDrafts, version: dbVersion }: PendingVersion,
	) {
		const appId = app.id;
		const versionId = dbVersion.externalId;
		const copyrightUnsent = dbVersion.copyrightDirty && !!dbVersion.copyright;
		if (drafts.length === 0 && !copyrightUnsent) {
			return { published: 0 };
		}
		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		let credentials: Record<string, string>;
		try {
			credentials = decryptCredentials(
				app.store.credentials,
				app.store.workspaceId,
			) as Record<string, string>;
		} catch (err) {
			// A locked vault has its own answer, which asks for the passphrase.
			if (!(err instanceof Error)) throw err;
			buildError("badRequest", { info: "Invalid App Store credentials" });
		}

		// The demo connection has no store behind it: every text is taken as is.
		let client: Awaited<ReturnType<typeof createAppStoreClient>> | null = null;
		try {
			if (!isAppStoreMockCredentials(credentials))
				client = await createAppStoreClient(credentials);
		} catch (err) {
			log.warn({ appId, err }, "Could not connect to ASC for publish");
			const refs = drafts.map(({ draft }) => draft.language);
			if (copyrightUnsent) refs.push(COPYRIGHT_REF);
			return {
				error: "store_unavailable",
				errors: refs.map(
					(ref) => `${ref}: the App Store Connect API key could not be used`,
				),
				published: 0,
				savedLocally: true,
			};
		}

		let published = 0;
		let outages = 0;
		const errors: string[] = [];

		const remotes = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.versionId, dbVersion.id),
					eq(versionLocalizations.source, "remote"),
				),
			);

		for (const { changes, draft } of drafts) {
			if (Object.keys(changes).length === 0) {
				await changeTexts(appId, (tx) =>
					settleVersionDraft(tx, dbVersion.id, draft.language),
				);
				continue;
			}
			const remote = remotes.find((r) => r.language === draft.language);
			// A language that was removed and added again has a new id.
			const externalId = remote?.externalId ?? draft.externalId;
			if (!externalId) {
				errors.push(
					`${draft.language}: this language is not in App Store Connect yet`,
				);
				continue;
			}
			if (outages >= MAX_ASC_OUTAGES) {
				errors.push(`${draft.language}: ${ASC_NOT_ANSWERING}`);
				continue;
			}
			let titleRefusal: string | null = null;
			let titleOutage = false;
			// A write is not repeated after a server error, so one alone does not
			// say that App Store Connect is down.
			let writing = true;

			try {
				// What the listing has just sent is in the store already.
				const unsent = changedText(VERSION_LOC_FIELDS, changes, remote);

				// Push version localization fields
				const versionLocAttrs: VersionText = {};
				for (const field of PublishingService.VERSION_TEXT_FIELDS) {
					if (unsent[field] !== undefined)
						versionLocAttrs[field] = unsent[field];
				}

				if (Object.keys(versionLocAttrs).length > 0) {
					await client?.update(
						{ id: externalId, type: "appStoreVersionLocalizations" },
						{ attributes: versionLocAttrs },
					);
				}

				// Push title/subtitle via appInfoLocalizations: they are shared with
				// everything else that edits the app info.
				const infoAttrs: Record<string, string> = {};
				if (unsent.title !== undefined) infoAttrs.name = unsent.title;
				if (unsent.subtitle !== undefined) infoAttrs.subtitle = unsent.subtitle;

				if (client && Object.keys(infoAttrs).length > 0) {
					titleRefusal =
						"Could not find appInfoLocalization for title/subtitle";
					try {
						writing = false;
						const { data: versionLoc } = await client.read(
							`appStoreVersionLocalizations/${externalId}`,
						);
						const locale =
							((versionLoc as unknown as ApiResource)?.attributes
								?.locale as string) ?? "";

						if (locale) {
							const { data: appInfos } = await client.readAll(
								`apps/${app.externalId}/appInfos`,
							);
							if (appInfos?.length) {
								const latestInfo = currentAppInfo(appInfos as ApiResource[]);
								const { data: infoLocs } = await client.readAll(
									`appInfos/${latestInfo.id}/appInfoLocalizations`,
								);
								const infoLoc = ((infoLocs ?? []) as ApiResource[]).find(
									(l) => l.attributes.locale === locale,
								);
								if (infoLoc) {
									writing = true;
									await client.update(
										{
											id: infoLoc.id,
											type: "appInfoLocalizations",
										},
										{ attributes: infoAttrs },
									);
									titleRefusal = null;
								}
							}
						}
					} catch (err) {
						titleOutage =
							isAscOutage(err, { write: writing }) &&
							Object.keys(versionLocAttrs).length === 0;
						titleRefusal = extractAscError(err);
						log.warn(
							{ appId, detail: titleRefusal, err, language: draft.language },
							"Failed to push title/subtitle to ASC",
						);
					}
				}

				outages = titleOutage ? outages + 1 : 0;

				// What the store accepted. The draft waits on for a refused name, and
				// for an edit saved since this publish started.
				const sent: VersionText = {
					...versionLocAttrs,
					...(titleRefusal === null
						? { subtitle: unsent.subtitle, title: unsent.title }
						: {}),
				};
				await changeTexts(appId, async (tx) => {
					await tx
						.update(versionLocalizations)
						.set({ ...sent, syncedAt: new Date() })
						.where(
							and(
								eq(versionLocalizations.versionId, dbVersion.id),
								eq(versionLocalizations.language, draft.language),
								eq(versionLocalizations.source, "remote"),
							),
						);
					if (dbVersion.isEditable)
						await ListingsService.saveStoreText(
							tx,
							appId,
							draft.language,
							toListingText(sent),
							listingDrafts.find((l) => l.language === draft.language),
						);
					await settleVersionDraft(tx, dbVersion.id, draft.language);
				});

				if (titleRefusal !== null) {
					const rest = Object.keys(versionLocAttrs).length > 0;
					errors.push(
						`${draft.language}: title/subtitle: ${titleRefusal}${rest ? ` ${OTHERS_SAVED}` : ""}`,
					);
					continue;
				}

				published++;
			} catch (err) {
				outages = isAscOutage(err, { write: true }) ? outages + 1 : 0;
				const detail = extractAscError(err);
				log.error(
					{ appId, detail, err, language: draft.language },
					"Failed to publish version localization",
				);
				errors.push(`${draft.language}: ${detail}`);
			}
		}

		// Also push dirty copyright if needed
		if (copyrightUnsent && outages >= MAX_ASC_OUTAGES) {
			errors.push(`${COPYRIGHT_REF}: ${ASC_NOT_ANSWERING}`);
		} else if (copyrightUnsent) {
			try {
				await client?.update(
					{ id: versionId, type: "appStoreVersions" },
					{ attributes: { copyright: dbVersion.copyright } },
				);
				await db
					.update(appVersions)
					.set({ copyrightDirty: false })
					.where(
						and(
							eq(appVersions.id, dbVersion.id),
							stillHolds(appVersions, ["copyright"], dbVersion),
						),
					);
				published++;
			} catch (err) {
				log.warn({ appId, err }, "Failed to push copyright to ASC");
				errors.push(`${COPYRIGHT_REF}: ${extractAscError(err)}`);
			}
		}

		log.info(
			{ appId, errors: errors.length, published, versionId },
			"Published version localizations",
		);

		return {
			...(errors.length > 0 ? { errors } : {}),
			published,
		};
	}

	// Version-localization fields that are part of the version itself.
	private static readonly VERSION_TEXT_FIELDS = [
		"keywords",
		"description",
		"promotionalText",
		"whatsNew",
		"marketingUrl",
		"supportUrl",
	] as const;

	/**
	 * Summarize dirty App Store version-localization drafts as listing changes
	 * (`{ language, fields, diffs }`) so the overview/push-preview surfaces them
	 * the same way as Google Play listing edits. Only versions that can still be
	 * edited: the store takes no change to the others, so those drafts are not
	 * pending.
	 */
	static async getDirtyVersionLocalizationChanges(appId: string) {
		const rows = await db
			.select()
			.from(versionLocalizations)
			.innerJoin(
				appVersions,
				eq(versionLocalizations.versionId, appVersions.id),
			)
			.where(
				and(
					eq(appVersions.appId, appId),
					inArray(appVersions.state, EDITABLE_VERSION_STATES),
				),
			);

		const byVersionLang = new Map<string, VersionLocalization>();
		for (const row of rows) {
			const vl = row.version_localizations;
			byVersionLang.set(`${vl.versionId}:${vl.language}:${vl.source}`, vl);
		}

		const changes: PendingTextChange[] = [];
		for (const row of rows) {
			const vl = row.version_localizations;
			if (vl.source !== "draft" || !vl.isDirty) continue;
			const remote = byVersionLang.get(`${vl.versionId}:${vl.language}:remote`);
			const diffs: PendingTextDiff[] = [];
			for (const field of VERSION_LOC_FIELDS) {
				const draftVal = vl[field];
				if (draftVal === null || sameText(draftVal, remote?.[field])) continue;
				diffs.push({
					field,
					newValue: draftVal,
					oldValue: remote?.[field] ?? null,
					source: "version",
				});
			}
			if (diffs.length > 0) {
				changes.push({
					diffs,
					fields: diffs.map((diff) => diff.field),
					language: vl.language,
				});
			}
		}
		return changes;
	}

	/**
	 * Push the text changes of the app to App Store Connect: the listing drafts
	 * and the drafts of each version that can still be edited. Listing texts from
	 * before 0.30.5 stay: this route never sent them, so nobody expects it to.
	 * Returns the aggregate published count + any errors.
	 */
	static async publishAllDirtyLocalizations(appId: string) {
		return publishAlone(appId, () => PublishingService.sendTexts(appId));
	}

	private static async sendTexts(appId: string) {
		const app = await PublishingService.getAppWithStore(appId);
		if (app.store.type !== "app_store") return { errors: [], published: 0 };
		// A connection that cannot be used at all (a locked vault, no key) is
		// answered with its own error, before anything is sent.
		resolveProviderForApp(app);

		let published = 0;
		const errors: string[] = [];
		const versions = await PublishingService.pendingVersions(appId);

		// The listing drafts first, as in publishAll. An edit in one editor also
		// replaces the waiting draft of the other, so both send the last edit.
		try {
			const result = await ListingsService.publishDrafts(
				appId,
				await ListingsService.pendingDrafts(appId, { skipLeftovers: true }),
			);
			published += result.published;
			errors.push(...result.failures.map((f) => `${f.language}: ${f.error}`));
		} catch (err) {
			errors.push(errorMessage(err));
		}
		for (const version of versions) {
			try {
				const result = await PublishingService.publishPendingVersion(
					app,
					version,
				);
				published += result.published ?? 0;
				if ("errors" in result && result.errors) errors.push(...result.errors);
			} catch (err) {
				errors.push(errorMessage(err));
			}
		}

		return { errors, published };
	}

	static async addVersionLocalization(
		appId: string,
		versionId: string,
		locale: string,
	) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: create a listing entry in the listings table
		if (app.store.type !== "app_store") {
			await db
				.insert(listings)
				.values({
					appId,
					fullDesc: "",
					language: locale,
					shortDesc: "",
					source: "remote",
					title: "",
				})
				.onConflictDoUpdate({
					set: { syncedAt: new Date() },
					target: [listings.appId, listings.language, listings.source],
				});

			log.info({ appId, locale }, "Added GP listing language");
			return { added: true, language: locale };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials!,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		try {
			await client.create({
				attributes: { locale },
				relationships: {
					appStoreVersion: { id: versionId, type: "appStoreVersions" },
				},
				type: "appStoreVersionLocalizations",
			});
		} catch (err) {
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, locale, versionId },
				"Failed to add version localization",
			);
			buildError("storeApiError", {
				info: `Failed to add localization: ${detail}`,
			});
		}

		log.info({ appId, locale, versionId }, "Added version localization");

		return { added: true, language: locale };
	}

	static async addVersionLocalizationWithTranslation(
		appId: string,
		versionId: string,
		locale: string,
		sourceLocale: string,
		workspaceId: string,
	) {
		// 1. Create the locale in ASC
		await PublishingService.addVersionLocalization(appId, versionId, locale);

		// 2. Sync to get the new localization in DB
		await PublishingService.syncVersions(appId);

		// 3. Find the DB version
		const [dbVersion] = await db
			.select()
			.from(appVersions)
			.where(
				and(
					eq(appVersions.appId, appId),
					eq(appVersions.externalId, versionId),
				),
			)
			.limit(1);

		if (!dbVersion)
			buildError("notFound", { info: "Version not found after sync" });

		// 4. Get source localization data
		const [sourceLoc] = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.versionId, dbVersion.id),
					eq(versionLocalizations.language, sourceLocale),
					eq(versionLocalizations.source, "remote"),
				),
			)
			.limit(1);

		if (!sourceLoc) {
			log.warn(
				{ appId, sourceLocale },
				"Source localization not found, skipping translation",
			);
			return { added: true, language: locale, translated: false };
		}

		// 5. Collect non-empty text fields
		const fields: Record<string, string> = {};
		if (sourceLoc.title?.trim()) fields.title = sourceLoc.title;
		if (sourceLoc.subtitle?.trim()) fields.subtitle = sourceLoc.subtitle;
		if (sourceLoc.description?.trim())
			fields.description = sourceLoc.description;
		if (sourceLoc.keywords?.trim()) fields.keywords = sourceLoc.keywords;
		if (sourceLoc.promotionalText?.trim())
			fields.promotionalText = sourceLoc.promotionalText;
		if (sourceLoc.whatsNew?.trim()) fields.whatsNew = sourceLoc.whatsNew;
		// What already waits for this language was prepared by somebody.
		const { draft, remote } = await ListingsService.getByLanguage(
			appId,
			locale,
		);
		const prepared = draft?.isDirty
			? changedText(
					VERSION_LOC_FIELDS,
					toVersionText(draft),
					toVersionText(remote ?? {}),
				)
			: {};
		for (const field of VERSION_LOC_FIELDS)
			if (prepared[field]) delete fields[field];

		if (Object.keys(fields).length === 0) {
			log.info({ appId, sourceLocale }, "No text fields to translate");
			return { added: true, language: locale, translated: false };
		}

		// 6. Get app info for contextual translation
		const [appInfo] = await db
			.select({ name: apps.name, platform: apps.platform })
			.from(apps)
			.where(eq(apps.id, appId))
			.limit(1);

		// 7. Translate via AI
		let translations: Record<string, string>;
		try {
			const { AIService } = await import("@/modules/ai/ai.service");
			const result = await AIService.translateLocalization(
				workspaceId,
				appId,
				appInfo?.name ?? "Unknown App",
				appInfo?.platform ?? "ios",
				fields,
				sourceLocale,
				locale,
			);
			translations = result.translations;
		} catch (err) {
			log.warn(
				{ appId, err, locale, sourceLocale },
				"AI translation failed, language was added without translations",
			);
			return { added: true, language: locale, translated: false };
		}

		// 8. Find the new localization's externalId
		const [newLoc] = await db
			.select()
			.from(versionLocalizations)
			.where(
				and(
					eq(versionLocalizations.versionId, dbVersion.id),
					eq(versionLocalizations.language, locale),
					eq(versionLocalizations.source, "remote"),
				),
			)
			.limit(1);

		if (!newLoc?.externalId) {
			log.warn(
				{ appId, locale },
				"New localization not found after sync, cannot save translations",
			);
			return { added: true, language: locale, translated: false };
		}

		// 9. Save translated fields as draft
		await PublishingService.updateVersionLocalization(
			appId,
			versionId,
			newLoc.externalId,
			translations,
		);

		log.info(
			{ appId, fields: Object.keys(translations), locale, sourceLocale },
			"Added localization with AI translation",
		);

		return { added: true, language: locale, translated: true };
	}

	static async deleteVersionLocalization(
		appId: string,
		localizationId: string,
	) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: delete listing entry
		if (app.store.type !== "app_store") {
			const deleted = await db
				.delete(listings)
				.where(eq(listings.id, localizationId))
				.returning();

			if (deleted.length === 0) {
				buildError("notFound", { info: "Listing not found" });
			}

			log.info({ appId, localizationId }, "Deleted GP listing language");
			return { deleted: true };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Version localizations are only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials!,
			app.store.workspaceId,
		);
		const { remove } = await createAppStoreClient(credentials);

		try {
			await remove({
				id: localizationId,
				type: "appStoreVersionLocalizations",
			});
		} catch (err) {
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, localizationId },
				"Failed to delete version localization",
			);
			buildError("storeApiError", {
				info: `Failed to delete localization: ${detail}`,
			});
		}

		// Its texts go with it, as the user was told. Left here, the next read of
		// the store would bring them back as texts that no publish can send.
		await changeTexts(appId, async (tx) => {
			const [language] = await tx
				.select()
				.from(versionLocalizations)
				.where(
					and(
						eq(versionLocalizations.appId, appId),
						eq(versionLocalizations.externalId, localizationId),
						eq(versionLocalizations.source, "remote"),
					),
				)
				.limit(1);
			if (!language) return;
			await tx
				.delete(versionLocalizations)
				.where(
					and(
						eq(versionLocalizations.versionId, language.versionId),
						eq(versionLocalizations.language, language.language),
					),
				);
		});

		log.info({ appId, localizationId }, "Deleted version localization");

		return { deleted: true };
	}

	/**
	 * Screenshots stored in the local assets table, mapped to the response
	 * shape of the screenshots endpoint. Used for Google Play (source of
	 * truth is the DB) and for mock/demo App Store stores that have no live
	 * App Store Connect connection.
	 */
	private static async getDbScreenshots(appId: string) {
		const dbAssets = await db
			.select()
			.from(assets)
			.where(and(eq(assets.appId, appId), eq(assets.assetType, "screenshot")));

		return dbAssets.map((a) => ({
			deviceType: a.deviceType ?? "phone",
			displayType: a.deviceType ?? "phone",
			externalId: a.externalId ?? a.id,
			height: a.height ?? null,
			language: a.language ?? "en-US",
			screenshotSetId: `gp-${a.deviceType ?? "phone"}-${a.language ?? "en-US"}`,
			url: a.url ?? "",
			width: a.width ?? null,
		}));
	}

	static async getVersionScreenshots(appId: string, versionId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		// Google Play: return assets from the assets table as screenshots
		if (app.store.type !== "app_store") {
			return { screenshots: await PublishingService.getDbScreenshots(appId) };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Screenshots are only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		// Mock/demo App Store stores have no ASC key — serve seeded DB assets
		// (same shape as the GP branch) instead of calling the live ASC API.
		if (isAppStoreMockCredentials(credentials)) {
			return { screenshots: await PublishingService.getDbScreenshots(appId) };
		}
		if (!credentials.keyId)
			buildError("badRequest", { info: "Missing App Store credentials" });

		const client = await createAppStoreClient(credentials);
		const { readAll } = client;

		const { data: versionLocs } = await readAll(
			`appStoreVersions/${versionId}/appStoreVersionLocalizations`,
		);

		if (!versionLocs?.length) {
			return { screenshots: [] };
		}

		const IPHONE_DISPLAY_TYPES = new Set([
			"APP_IPHONE_35",
			"APP_IPHONE_40",
			"APP_IPHONE_47",
			"APP_IPHONE_55",
			"APP_IPHONE_58",
			"APP_IPHONE_61",
			"APP_IPHONE_65",
			"APP_IPHONE_67",
		]);

		const DISPLAY_TYPE_LABELS: Record<string, string> = {
			APP_IPHONE_35: 'iPhone 3.5"',
			APP_IPHONE_40: 'iPhone 4.0"',
			APP_IPHONE_47: 'iPhone 4.7"',
			APP_IPHONE_55: 'iPhone 5.5"',
			APP_IPHONE_58: 'iPhone 5.8"',
			APP_IPHONE_61: 'iPhone 6.1"',
			APP_IPHONE_65: 'iPhone 6.5"',
			APP_IPHONE_67: 'iPhone 6.7"',
		};

		const screenshots: {
			deviceType: string;
			displayType: string;
			externalId: string;
			height: number | null;
			language: string;
			screenshotSetId: string;
			/** Only for iPhone Duo: `FAILED` = Apple will never show it. */
			state?: string | null;
			url: string;
			width: number | null;
		}[] = [];
		/** Why the screenshots of a display type are not in the list. */
		const unavailableReasons: Record<string, string> = {};

		for (const loc of versionLocs as ApiResource[]) {
			const locale = loc.attributes.locale as string;

			// Started next to the sets, so the second lookup adds no waiting time.
			// Once it failed, the other languages are not asked: each would wait
			// through its own retries.
			const duoLookup = unavailableReasons[IPHONE_DUO_DISPLAY_TYPE]
				? null
				: PublishingService.readDuoScreenshots(client, loc.id);

			for (const set of await readScreenshotSets(client, loc.id)) {
				const { displayType } = set;
				if (!IPHONE_DISPLAY_TYPES.has(displayType)) continue;

				for (const item of set.screenshots) {
					const attrs = item.attributes;
					const imageAsset = attrs.imageAsset as
						| Record<string, unknown>
						| undefined;

					let url = (imageAsset?.templateUrl as string) ?? "";
					const width = (imageAsset?.width as number) ?? null;
					const height = (imageAsset?.height as number) ?? null;

					// Replace template placeholders with actual dimensions
					if (url && width && height) {
						url = url
							.replace("{w}", String(width))
							.replace("{h}", String(height))
							.replace("{f}", "png");
					}

					screenshots.push({
						deviceType: DISPLAY_TYPE_LABELS[displayType] ?? displayType,
						displayType,
						externalId: item.id,
						height,
						language: locale,
						screenshotSetId: set.id,
						url,
						width,
					});
				}
			}

			const duoRead = await duoLookup;
			if (duoRead?.error)
				unavailableReasons[IPHONE_DUO_DISPLAY_TYPE] = duoRead.error;

			for (const duo of duoRead?.screenshots ?? []) {
				screenshots.push({
					deviceType: DISPLAY_TYPE_NAMES[IPHONE_DUO_DISPLAY_TYPE],
					displayType: IPHONE_DUO_DISPLAY_TYPE,
					externalId: duo.id,
					height: duo.height,
					language: locale,
					screenshotSetId: duo.screenshotSetId,
					state: duo.state,
					url: duo.url,
					width: duo.width,
				});
			}
		}

		log.info(
			{ appId, count: screenshots.length, versionId },
			"Fetched version screenshots",
		);

		return {
			screenshots,
			// Not read is not the same as "none uploaded": the caller has to be able
			// to tell an empty device from one the store did not answer for.
			unavailableDisplayTypes: Object.keys(unavailableReasons),
			unavailableReasons,
		};
	}

	/**
	 * iPhone Duo screenshots come from a different Apple API than every other
	 * device, so a failure there must not take the other devices down with it.
	 */
	private static async readDuoScreenshots(
		client: ApiClient,
		localizationId: string,
	): Promise<{ error?: string; screenshots?: DuoScreenshot[] }> {
		try {
			return {
				screenshots: await listDuoScreenshots(
					client,
					localizationId,
					OPTIONAL_READ,
				),
			};
		} catch (err) {
			const error = extractAscError(err);
			log.warn(
				{ detail: error, localizationId },
				"Could not read iPhone Duo screenshots",
			);
			return { error };
		}
	}

	static async deleteScreenshot(appId: string, screenshotId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			// Google Play: screenshotId is externalId ?? id from getVersionScreenshots
			const [asset] = await db
				.select()
				.from(assets)
				.where(and(eq(assets.appId, appId), eq(assets.assetType, "screenshot")))
				.then((rows) =>
					rows.filter(
						(a) => a.id === screenshotId || a.externalId === screenshotId,
					),
				);

			if (!asset) buildError("notFound", { info: "Screenshot not found" });

			await AssetsService.deleteAsset(appId, asset.id);

			log.info({ appId, screenshotId }, "Deleted screenshot from Google Play");

			return { deleted: true };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		await storeCall(() =>
			isDuoScreenshotId(screenshotId)
				? removeDuoScreenshot(client, screenshotId)
				: client.remove({ id: screenshotId, type: "appScreenshots" }),
		);

		log.info(
			{ appId, screenshotId },
			"Deleted screenshot from App Store Connect",
		);

		return { deleted: true };
	}

	static async uploadScreenshot(
		appId: string,
		versionId: string,
		language: string,
		displayType: string,
		file: File,
		cropParams?: CropParams,
	) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			// Google Play: process image and upload via AssetsService
			const rawBuffer = Buffer.from(await file.arrayBuffer());

			const gpMeta = await sharp(rawBuffer).metadata();
			PublishingService.assertValidDimensions(
				displayType,
				gpMeta.width ?? 0,
				gpMeta.height ?? 0,
				cropParams,
			);

			let processed: { buffer: Buffer; height: number; width: number };
			try {
				processed = await processScreenshot(rawBuffer, displayType, cropParams);
			} catch (err) {
				if (err && typeof err === "object" && "response" in err) throw err;
				log.error(
					{ appId, displayType, err, fileName: file.name },
					"Failed to process screenshot image",
				);
				buildError("badRequest", {
					info: `Image processing failed: ${err instanceof Error ? err.message : String(err)}`,
				});
			}

			const pngName = file.name.replace(/\.\w+$/, ".png");
			const asset = await AssetsService.upload(
				appId,
				language,
				"screenshot",
				displayType,
				processed.buffer,
				pngName,
			);

			log.info(
				{
					appId,
					fileName: pngName,
					screenshotId: asset.id,
					size: `${processed.width}x${processed.height}`,
				},
				"Uploaded screenshot to Google Play",
			);

			return { screenshotId: asset.externalId ?? asset.id, uploaded: true };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		// Find the localization for this language
		const { data: versionLocs } = await client.readAll(
			`appStoreVersions/${versionId}/appStoreVersionLocalizations`,
		);
		const loc = ((versionLocs ?? []) as ApiResource[]).find(
			(l) => l.attributes.locale === language,
		);
		if (!loc) {
			buildError("notFound", {
				info: `No localization found for language "${language}"`,
			});
		}

		const rawBuffer = Buffer.from(await file.arrayBuffer());

		const ascMeta = await sharp(rawBuffer).metadata();
		PublishingService.assertValidDimensions(
			displayType,
			ascMeta.width ?? 0,
			ascMeta.height ?? 0,
			cropParams,
		);

		// Process image: crop to correct aspect ratio, resize, flatten alpha
		let processed: { buffer: Buffer; height: number; width: number };
		try {
			processed = await processScreenshot(rawBuffer, displayType, cropParams);
		} catch (err) {
			if (err && typeof err === "object" && "response" in err) throw err;
			log.error(
				{ appId, displayType, err, fileName: file.name },
				"Failed to process screenshot image",
			);
			buildError("badRequest", {
				info: `Image processing failed: ${err instanceof Error ? err.message : String(err)}`,
			});
		}

		const pngName = file.name.replace(/\.\w+$/, ".png");

		if (displayType === IPHONE_DUO_DISPLAY_TYPE) {
			const [screenshotId] = await PublishingService.uploadDuoScreenshots(
				client,
				{
					appId,
					appleAppId: app.externalId,
					files: [{ buffer: processed.buffer, fileName: pngName }],
					language,
					localizationId: loc.id,
				},
			);
			return { screenshotId, uploaded: true };
		}

		// Find or create screenshot set for this display type
		const { data: sets } = await client.readAll(
			`appStoreVersionLocalizations/${loc.id}/appScreenshotSets`,
		);
		let screenshotSet = ((sets ?? []) as ApiResource[]).find(
			(s) => s.attributes.screenshotDisplayType === displayType,
		);

		if (!screenshotSet) {
			try {
				// node-app-store-connect-api create() returns ApiResource directly
				screenshotSet = (await client.create({
					attributes: { screenshotDisplayType: displayType },
					relationships: {
						appStoreVersionLocalization: loc,
					},
					type: "appScreenshotSets",
				})) as unknown as ApiResource;
			} catch (err) {
				const detail = extractAscError(err);
				log.error(
					{ appId, detail, displayType, err, language },
					"Failed to create screenshot set",
				);
				buildError("storeApiError", {
					info: `Failed to create screenshot set: ${detail}`,
				});
			}
		}

		try {
			// Create screenshot resource
			// node-app-store-connect-api create() returns ApiResource directly (not wrapped in { data })
			const screenshot = (await client.create({
				attributes: {
					fileName: pngName,
					fileSize: processed.buffer.length,
				},
				relationships: {
					appScreenshotSet: screenshotSet,
				},
				type: "appScreenshots",
			})) as unknown as ApiResource;

			// 2. Upload binary data, commit with an MD5 checksum, poll until processed
			await uploadAndCommitAsset(
				client,
				screenshot,
				processed.buffer,
				`screenshot ${pngName}`,
			);

			log.info(
				{
					appId,
					fileName: pngName,
					screenshotId: screenshot.id,
					size: `${processed.width}x${processed.height}`,
				},
				"Uploaded screenshot to App Store Connect",
			);

			return { screenshotId: screenshot.id, uploaded: true };
		} catch (err) {
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, displayType, err, fileName: pngName, language },
				"Failed to upload screenshot to App Store Connect",
			);
			buildError("storeApiError", {
				info: detail,
			});
		}
	}

	private static async uploadDuoScreenshots(
		client: ApiClient,
		params: {
			appId: string;
			appleAppId: string;
			files: DuoScreenshotFile[];
			insertAt?: number;
			language: string;
			localizationId: string;
		},
	): Promise<string[]> {
		const { appId, language, ...upload } = params;
		try {
			const screenshotIds = await addDuoScreenshots(client, upload);
			log.info(
				{ appId, language, screenshotIds },
				"Uploaded iPhone Duo screenshots to App Store Connect",
			);
			return screenshotIds;
		} catch (err) {
			// Already typed (limit reached, bad position): keep the status.
			if (err && typeof err === "object" && "response" in err) throw err;
			const detail = extractAscError(err);
			log.error(
				{ appId, detail, err, language },
				"Failed to upload iPhone Duo screenshots to App Store Connect",
			);
			buildError("storeApiError", { info: detail });
		}
	}

	/**
	 * Validate an uploaded screenshot's dimensions against the accepted preset(s)
	 * for a display type WITHOUT uploading. Returns a plain result (never throws
	 * on wrong dimensions) so callers can surface friendly UI feedback. Unknown
	 * display types still raise a typed badRequest.
	 */
	static async validateScreenshotFile(displayType: string, file: File) {
		if (!REQUIRED_SIZES[displayType]?.length) {
			buildError("badRequest", {
				info: `Unknown display type: ${displayType}`,
			});
		}

		const rawBuffer = Buffer.from(await file.arrayBuffer());
		const meta = await sharp(rawBuffer).metadata();
		const width = meta.width ?? 0;
		const height = meta.height ?? 0;

		if (width === 0 || height === 0) {
			buildError("badRequest", { info: "Could not read image dimensions" });
		}

		const result = validateScreenshotDimensions(displayType, width, height);

		return {
			displayType: result.displayType,
			displayTypeName: result.displayTypeName,
			providedDimensions: result.providedDimensions,
			suggestion: result.suggestion,
			supportedDimensions: result.supportedDimensions,
			valid: result.valid,
		};
	}

	/**
	 * Throwing guard used in the upload paths. When the user did NOT supply an
	 * explicit crop region, a screenshot whose dimensions match none of the
	 * accepted presets is genuinely wrong (auto center-cropping would silently
	 * distort the listing), so we raise the typed dimension error with actionable
	 * data instead of letting a raw sharp/store error bubble. When cropParams are
	 * present the user is intentionally adjusting, so we defer to the existing
	 * crop/resize pipeline.
	 */
	private static assertValidDimensions(
		displayType: string,
		width: number,
		height: number,
		cropParams?: CropParams,
	) {
		if (cropParams) return;

		const result = validateScreenshotDimensions(displayType, width, height);
		if (result.valid) return;

		buildError("invalidScreenshotDimensions", {
			displayType: result.displayType,
			displayTypeName: result.displayTypeName,
			info: result.suggestion,
			providedDimensions: result.providedDimensions,
			suggestion: result.suggestion,
			supportedDimensions: result.supportedDimensions,
		});
	}

	static async previewScreenshot(
		displayType: string,
		file: File,
		cropParams?: CropParams,
	) {
		const rawBuffer = Buffer.from(await file.arrayBuffer());

		try {
			const { buffer, height, width } = await processScreenshot(
				rawBuffer,
				displayType,
				cropParams,
			);
			const base64 = buffer.toString("base64");

			return {
				height,
				preview: `data:image/png;base64,${base64}`,
				width,
			};
		} catch (err) {
			log.error(
				{ displayType, err, fileName: file.name },
				"Failed to process screenshot for preview",
			);
			buildError("badRequest", {
				info: `Image processing failed: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	private static validateSplitParams(
		displayType: string,
		imgWidth: number,
		imgHeight: number,
		parts: number,
		skipPanoramaCheck = false,
	) {
		if (parts < MIN_SPLIT_PARTS || parts > MAX_SPLIT_PARTS) {
			buildError("badRequest", {
				info: `Parts must be between ${MIN_SPLIT_PARTS} and ${MAX_SPLIT_PARTS}`,
			});
		}

		if (imgWidth === 0 || imgHeight === 0)
			buildError("badRequest", { info: "Could not read image dimensions" });

		const sizes = REQUIRED_SIZES[displayType];
		if (!sizes?.length) {
			buildError("badRequest", {
				info: `Unknown display type: ${displayType}`,
			});
		}

		const minRatio = minPanoramaRatio(sizes);
		if (!skipPanoramaCheck && imgWidth < imgHeight * minRatio) {
			buildError("badRequest", {
				info: `Image must be a panorama (width must be at least ${minRatio.toFixed(2)}x height)`,
			});
		}

		if (imgWidth * imgHeight > MAX_PIXEL_COUNT) {
			buildError("badRequest", {
				info: `Image too large: ${imgWidth}x${imgHeight} exceeds maximum of ${MAX_PIXEL_COUNT} pixels`,
			});
		}

		return sizes;
	}

	static async splitPreview(
		displayType: string,
		file: File,
		parts: number,
		targetWidth?: number,
		targetHeight?: number,
	) {
		const rawBuffer = Buffer.from(await file.arrayBuffer());
		const meta = await sharp(rawBuffer).metadata();
		const originalWidth = meta.width ?? 0;
		const originalHeight = meta.height ?? 0;

		const sizes = PublishingService.validateSplitParams(
			displayType,
			originalWidth,
			originalHeight,
			parts,
		);

		// Available portrait sizes for user selection. The inner iPhone Duo display
		// is held in landscape as well.
		const portraitSizes = sizes.filter(([w, h]) => h >= w);
		const availableSizes = (
			displayType === IPHONE_DUO_DISPLAY_TYPE || portraitSizes.length === 0
				? sizes
				: portraitSizes
		).map(([w, h]) => ({ height: h, width: w }));
		const suggestedSize = bestSplitSize(availableSizes, {
			height: originalHeight,
			width: originalWidth,
		});

		// Use user-chosen size or default to the one that fits the picture
		if (!targetWidth || !targetHeight) {
			targetWidth = suggestedSize.width;
			targetHeight = suggestedSize.height;
		}

		const partWidth = Math.floor(originalWidth / parts);
		const partHeight = originalHeight;

		// Auto-detect suggested parts based on target aspect ratio
		const targetAspect = targetWidth / targetHeight;
		const suggestedParts = Math.max(
			MIN_SPLIT_PARTS,
			Math.min(
				MAX_SPLIT_PARTS,
				Math.round(originalWidth / (originalHeight * targetAspect)),
			),
		);

		// Generate preview with split lines overlay using sharp composite
		const svgLines = Array.from({ length: parts - 1 }, (_, i) => {
			const x = Math.round((i + 1) * partWidth);
			return `<line x1="${x}" y1="0" x2="${x}" y2="${originalHeight}" stroke="white" stroke-width="4" stroke-dasharray="20,10" />`;
		}).join("");

		const svgOverlay = Buffer.from(
			`<svg width="${originalWidth}" height="${originalHeight}">${svgLines}</svg>`,
		);

		// Composite SVG onto original, then resize for smaller output
		const composited = await sharp(rawBuffer)
			.composite([{ input: svgOverlay, left: 0, top: 0 }])
			.toBuffer();

		const previewBuffer = await sharp(composited)
			.resize(Math.min(originalWidth, 2000))
			.png({ compressionLevel: 8 })
			.toBuffer();

		const previewUrl = `data:image/png;base64,${previewBuffer.toString("base64")}`;

		return {
			availableSizes,
			originalHeight,
			originalWidth,
			partHeight,
			parts,
			partWidth,
			previewUrl,
			suggestedParts,
			suggestedSize,
			targetHeight,
			targetWidth,
		};
	}

	/** Cuts a panorama into equal parts and sizes each one for the display type. */
	private static async splitIntoScreenshots(
		panorama: Buffer,
		fileName: string,
		displayType: string,
		parts: number,
		target?: [number, number],
	): Promise<{ buffer: Buffer; fileName: string }[]> {
		const meta = await sharp(panorama).metadata();
		const width = meta.width ?? 0;
		const partWidth = Math.floor(width / parts);

		const files: { buffer: Buffer; fileName: string }[] = [];
		for (let i = 0; i < parts; i++) {
			const left = i * partWidth;
			const part = await sharp(panorama)
				.extract({
					height: meta.height ?? 0,
					left,
					top: 0,
					// Last part takes remaining width to avoid rounding gaps
					width: i === parts - 1 ? width - left : partWidth,
				})
				.toBuffer();
			const { buffer } = await processScreenshot(
				part,
				displayType,
				undefined,
				target,
			);
			files.push({
				buffer,
				fileName: fileName.replace(/\.\w+$/, `_part${i + 1}.png`),
			});
		}
		return files;
	}

	static async splitUpload(
		appId: string,
		versionId: string,
		language: string,
		displayType: string,
		file: File,
		parts: number,
		insertAt?: number,
		targetWidth?: number,
		targetHeight?: number,
		cropParams?: { x: number; y: number; width: number; height: number },
	) {
		let rawBuffer: Buffer = Buffer.from(await file.arrayBuffer());

		// If crop params provided, extract the crop region first
		if (cropParams) {
			rawBuffer = await sharp(rawBuffer)
				.extract({
					height: Math.round(cropParams.height),
					left: Math.round(cropParams.x),
					top: Math.round(cropParams.y),
					width: Math.round(cropParams.width),
				})
				.toBuffer();
		}

		const meta = await sharp(rawBuffer).metadata();
		const imgWidth = meta.width ?? 0;
		const imgHeight = meta.height ?? 0;

		PublishingService.validateSplitParams(
			displayType,
			imgWidth,
			imgHeight,
			parts,
			!!cropParams,
		);

		// Check existing screenshot count
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			// Google Play: check existing count from DB, split and upload via AssetsService
			const existingAssets = await db
				.select()
				.from(assets)
				.where(
					and(
						eq(assets.appId, appId),
						eq(assets.assetType, "screenshot"),
						eq(assets.deviceType, displayType),
						eq(assets.language, language),
					),
				);
			const existingCount = existingAssets.length;

			if (existingCount + parts > MAX_SCREENSHOTS_PER_SET) {
				buildError("badRequest", {
					info: `Cannot add ${parts} screenshots: ${existingCount} already exist, maximum is ${MAX_SCREENSHOTS_PER_SET}`,
				});
			}

			if (
				insertAt !== undefined &&
				(insertAt < 0 || insertAt > existingCount)
			) {
				buildError("badRequest", {
					info: `insertAt must be between 0 and ${existingCount}`,
				});
			}

			const partWidth = Math.floor(imgWidth / parts);
			const screenshotIds: string[] = [];
			const addedAssets: typeof existingAssets = [];

			for (let i = 0; i < parts; i++) {
				const left = i * partWidth;
				const width = i === parts - 1 ? imgWidth - left : partWidth;

				const partBuffer = await sharp(rawBuffer)
					.extract({ height: imgHeight, left, top: 0, width })
					.toBuffer();

				const targetOverride =
					targetWidth && targetHeight
						? ([targetWidth, targetHeight] as [number, number])
						: undefined;
				const processed = await processScreenshot(
					partBuffer,
					displayType,
					undefined,
					targetOverride,
				);

				const pngName = file.name.replace(/\.\w+$/, `_part${i + 1}.png`);
				const asset = await AssetsService.upload(
					appId,
					language,
					"screenshot",
					displayType,
					processed.buffer,
					pngName,
				);

				screenshotIds.push(asset.externalId ?? asset.id);
				addedAssets.push(asset);
			}

			// Reorder if insertAt specified
			if (insertAt !== undefined && existingCount > 0) {
				const inOrder = existingAssets.sort(
					(a, b) => a.sortOrder - b.sortOrder,
				);
				const reorderItems = [
					...inOrder.slice(0, insertAt),
					...addedAssets,
					...inOrder.slice(insertAt),
				].map((asset, idx) => ({ id: asset.id, sortOrder: idx }));
				await AssetsService.reorder(reorderItems);
			}

			log.info(
				{ appId, displayType, language, parts, screenshotIds },
				"Split-uploaded panorama screenshots to Google Play",
			);

			return { screenshotIds, uploaded: parts };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		// Find localization
		const { data: versionLocs } = await client.readAll(
			`appStoreVersions/${versionId}/appStoreVersionLocalizations`,
		);
		const loc = ((versionLocs ?? []) as ApiResource[]).find(
			(l) => l.attributes.locale === language,
		);
		if (!loc) {
			buildError("notFound", {
				info: `No localization found for language "${language}"`,
			});
		}

		const target: [number, number] | undefined =
			targetWidth && targetHeight ? [targetWidth, targetHeight] : undefined;

		if (displayType === IPHONE_DUO_DISPLAY_TYPE) {
			const screenshotIds = await PublishingService.uploadDuoScreenshots(
				client,
				{
					appId,
					appleAppId: app.externalId,
					files: await PublishingService.splitIntoScreenshots(
						rawBuffer,
						file.name,
						displayType,
						parts,
						target,
					),
					insertAt,
					language,
					localizationId: loc.id,
				},
			);
			return { screenshotIds, uploaded: parts };
		}

		// Find or create screenshot set
		const { data: sets } = await client.readAll(
			`appStoreVersionLocalizations/${loc.id}/appScreenshotSets`,
		);
		let screenshotSet = ((sets ?? []) as ApiResource[]).find(
			(s) => s.attributes.screenshotDisplayType === displayType,
		);

		if (!screenshotSet) {
			screenshotSet = (await client.create({
				attributes: { screenshotDisplayType: displayType },
				relationships: {
					appStoreVersionLocalization: loc,
				},
				type: "appScreenshotSets",
			})) as unknown as ApiResource;
		}

		// Check existing count
		const { data: existingScreenshots } = await client.readAll(
			`appScreenshotSets/${screenshotSet.id}/appScreenshots`,
		);
		const existingCount = ((existingScreenshots ?? []) as ApiResource[]).length;

		if (existingCount + parts > MAX_SCREENSHOTS_PER_SET) {
			buildError("badRequest", {
				info: `Cannot add ${parts} screenshots: ${existingCount} already exist, maximum is ${MAX_SCREENSHOTS_PER_SET}`,
			});
		}

		// Validate insertAt bounds
		if (insertAt !== undefined && (insertAt < 0 || insertAt > existingCount)) {
			buildError("badRequest", {
				info: `insertAt must be between 0 and ${existingCount}`,
			});
		}

		// Split and upload each part
		const partFiles = await PublishingService.splitIntoScreenshots(
			rawBuffer,
			file.name,
			displayType,
			parts,
			target,
		);
		const added: AddedToSet = { created: [] };
		try {
			for (const part of partFiles) {
				await PublishingService.addToScreenshotSet(
					client,
					screenshotSet.id,
					part,
					added,
				);
			}

			// If insertAt is specified, reorder to place new screenshots at the right
			// position. Read again first: the set may have changed meanwhile.
			if (insertAt !== undefined && insertAt < existingCount) {
				const path = `appScreenshotSets/${screenshotSet.id}`;
				const { data: current } = await client.readAll(
					`${path}/appScreenshots`,
				);
				const own = new Set(added.created.map(({ id }) => id));
				const others = (current ?? [])
					.filter(({ id }) => !own.has(id))
					.map(({ id }) => ({ id, type: "appScreenshots" }));

				await client.postJson(
					`${path}/relationships/appScreenshots`,
					{
						data: [
							...others.slice(0, insertAt),
							...added.created,
							...others.slice(insertAt),
						],
					},
					{ method: "PATCH" },
				);
			}
		} catch (err) {
			// All or nothing, or a second try would add the parts again.
			log.error(
				{ appId, displayType, err, language },
				"Failed to split-upload screenshots to App Store Connect",
			);
			return storeCall(() =>
				PublishingService.undoSetUpload(
					client,
					screenshotSet.id,
					added,
					((existingScreenshots ?? []) as ApiResource[]).map(({ id }) => id),
					err,
				),
			);
		}
		const screenshotIds = added.created.map(({ id }) => id);

		log.info(
			{
				appId,
				displayType,
				language,
				parts,
				screenshotIds,
			},
			"Split-uploaded panorama screenshots",
		);

		return { screenshotIds, uploaded: parts };
	}

	/**
	 * Copy the source language's TEXT metadata into the target language draft.
	 * Straight value copy (no translation): listings title/shortDesc/fullDesc/
	 * keywords/promoText/whatsNew, plus versionLocalization fields for App Store.
	 * Uses the draft-update paths so isDirty is set and history is respected.
	 * Best-effort — failures are logged, never thrown.
	 */
	private static async copyLocalizationText(
		appId: string,
		isAppStore: boolean,
		versionId: string,
		sourceLanguage: string,
		targetLanguage: string,
	): Promise<void> {
		const [dbVersion] = isAppStore
			? await db
					.select()
					.from(appVersions)
					.where(
						and(
							eq(appVersions.appId, appId),
							eq(appVersions.externalId, versionId),
						),
					)
					.limit(1)
			: [];
		const versionLocs = dbVersion
			? await db
					.select()
					.from(versionLocalizations)
					.where(eq(versionLocalizations.versionId, dbVersion.id))
			: [];
		const versionText = (language: string, source: "draft" | "remote") =>
			versionLocs.find((l) => l.language === language && l.source === source);

		const source = textToPublish(
			await ListingsService.getByLanguage(appId, sourceLanguage),
			{
				draft: versionText(sourceLanguage, "draft"),
				remote: versionText(sourceLanguage, "remote"),
			},
		);
		// An empty text is nothing to copy: it would empty the one of the target.
		const copied = {
			fullDesc: source.fullDesc || undefined,
			keywords: source.keywords || undefined,
			promoText: source.promoText || undefined,
			shortDesc: source.shortDesc || undefined,
			title: source.title || undefined,
			whatsNew: source.whatsNew || undefined,
		};
		if (!Object.values(copied).some(Boolean)) return;

		// Listings text metadata (both stores keep listing text here).
		try {
			await ListingsService.updateDraft(appId, targetLanguage, copied);
		} catch (err) {
			log.warn(
				{ appId, err, sourceLanguage, targetLanguage },
				"Failed to copy listing text between languages",
			);
		}

		// The version keeps its own copy of the text.
		const target = versionText(targetLanguage, "remote");
		if (!target?.externalId) return;
		try {
			await PublishingService.updateVersionLocalization(
				appId,
				versionId,
				target.externalId,
				toVersionText(copied),
			);
		} catch (err) {
			log.warn(
				{ appId, err, sourceLanguage, targetLanguage },
				"Failed to copy version localization text between languages",
			);
		}
	}

	static async copyScreenshots(
		appId: string,
		versionId: string,
		sourceLanguage: string,
		targetLanguage: string,
		displayType?: string,
		copyLocalizations = false,
	): Promise<CopyResult> {
		const app = await PublishingService.getAppWithStore(appId);

		if (copyLocalizations) {
			await PublishingService.copyLocalizationText(
				appId,
				app.store.type === "app_store",
				versionId,
				sourceLanguage,
				targetLanguage,
			);
		}
		if (app.store.type !== "app_store") {
			// Google Play: download source screenshots from URLs, re-upload to target language
			const conditions = [
				eq(assets.appId, appId),
				eq(assets.assetType, "screenshot"),
				eq(assets.language, sourceLanguage),
			];
			if (displayType) {
				conditions.push(eq(assets.deviceType, displayType));
			}

			const sourceAssets = await db
				.select()
				.from(assets)
				.where(and(...conditions))
				.orderBy(assets.sortOrder);

			if (sourceAssets.length === 0) {
				buildError("badRequest", {
					info: `No screenshots found for source language "${sourceLanguage}"`,
				});
			}

			// Check target doesn't already have screenshots for the same device types
			const deviceTypes = [...new Set(sourceAssets.map((a) => a.deviceType))];
			for (const dt of deviceTypes) {
				const existingTarget = await db
					.select()
					.from(assets)
					.where(
						and(
							eq(assets.appId, appId),
							eq(assets.assetType, "screenshot"),
							eq(assets.language, targetLanguage),
							eq(assets.deviceType, dt),
						),
					)
					.limit(1);

				if (existingTarget.length > 0) {
					log.warn(
						{ appId, deviceType: dt, targetLanguage },
						"Target already has screenshots for this device type, skipping",
					);
				}
			}

			let copied = 0;

			for (const sourceAsset of sourceAssets) {
				if (!sourceAsset.url) continue;

				// Validate URL scheme
				let parsedUrl: URL;
				try {
					parsedUrl = new URL(sourceAsset.url);
				} catch {
					log.warn(
						{ assetId: sourceAsset.id, url: sourceAsset.url },
						"Invalid screenshot URL, skipping",
					);
					continue;
				}
				if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
					continue;
				}

				let response: Response;
				try {
					response = await fetch(sourceAsset.url, {
						signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
					});
				} catch (err) {
					log.warn(
						{
							assetId: sourceAsset.id,
							error: err instanceof Error ? err.message : String(err),
						},
						"Failed to fetch source screenshot, skipping",
					);
					continue;
				}

				if (!response.ok) {
					log.warn(
						{ assetId: sourceAsset.id, status: response.status },
						"Failed to download source screenshot, skipping",
					);
					continue;
				}

				const imageBuffer = Buffer.from(await response.arrayBuffer());
				if (imageBuffer.length > MAX_DOWNLOAD_SIZE) {
					continue;
				}

				const fileName = sourceAsset.fileName ?? "screenshot.png";

				await AssetsService.upload(
					appId,
					targetLanguage,
					"screenshot",
					sourceAsset.deviceType,
					imageBuffer,
					fileName,
				);

				copied++;
			}

			log.info(
				{ appId, copied, sourceLanguage, targetLanguage },
				"Copied screenshots between languages on Google Play",
			);

			return { copied };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		// Get localizations
		const { data: versionLocs } = await client.readAll(
			`appStoreVersions/${versionId}/appStoreVersionLocalizations`,
		);
		const allLocs = (versionLocs ?? []) as ApiResource[];

		const sourceLoc = allLocs.find(
			(l) => l.attributes.locale === sourceLanguage,
		);
		const targetLoc = allLocs.find(
			(l) => l.attributes.locale === targetLanguage,
		);

		if (!sourceLoc) {
			buildError("notFound", {
				info: `Source language "${sourceLanguage}" not found`,
			});
		}
		if (!targetLoc) {
			buildError("notFound", {
				info: `Target language "${targetLanguage}" not found`,
			});
		}

		const sourceSets = await readScreenshotSets(client, sourceLoc.id);
		const setsToProcess = displayType
			? sourceSets.filter((set) => set.displayType === displayType)
			: sourceSets;

		// What was not copied is part of the answer: a language that looks complete
		// is not looked at again.
		const problems: string[] = [];

		// Duo screenshots are not in any set. When the caller asked for Duo alone a
		// failed read is an error; for "every device" it must not stop the rest.
		let duoSource: DuoScreenshot[] = [];
		if (displayType === IPHONE_DUO_DISPLAY_TYPE) {
			duoSource = await listDuoScreenshots(client, sourceLoc.id);
		} else if (!displayType) {
			try {
				duoSource = await listDuoScreenshots(
					client,
					sourceLoc.id,
					OPTIONAL_READ,
				);
			} catch (err) {
				if (!isDuoNotOffered(err))
					problems.push(`iPhone Duo: ${extractAscError(err)}`);
			}
		}
		const noteUnprocessed = (device: string, usable: number, all: number) => {
			if (usable < all)
				problems.push(
					`${device}: Apple could not process ${all - usable} of ${all} screenshots`,
				);
		};
		const duoUsable = duoSource.filter(({ state }) => state !== "FAILED");
		noteUnprocessed("iPhone Duo", duoUsable.length, duoSource.length);

		if (
			setsToProcess.length === 0 &&
			duoUsable.length === 0 &&
			problems.length === 0
		) {
			buildError("badRequest", {
				info: `No screenshots found for source language "${sourceLanguage}"`,
			});
		}

		const targetSets = await readScreenshotSets(client, targetLoc.id);

		let copied = 0;
		let unavailable = false;

		for (const sourceSet of setsToProcess) {
			if (sourceSet.screenshots.length === 0) continue;
			const device =
				DISPLAY_TYPE_NAMES[sourceSet.displayType] ?? sourceSet.displayType;

			const targetSet = targetSets.find(
				(set) => set.displayType === sourceSet.displayType,
			);
			if (targetSet?.screenshots.length) {
				log.warn(
					{ appId, displayType: sourceSet.displayType, targetLanguage },
					"Target already has screenshots for this display type, skipping",
				);
				continue;
			}
			if (unavailable) {
				problems.push(`${device}: ${ASC_NOT_ANSWERING}`);
				continue;
			}

			const screenshots = sourceSet.screenshots.filter(
				({ attributes }) => deliveryState(attributes) !== "FAILED",
			);
			noteUnprocessed(device, screenshots.length, sourceSet.screenshots.length);
			if (screenshots.length === 0) continue;

			try {
				copied += await PublishingService.copyScreenshotSet(
					client,
					{ ...sourceSet, screenshots },
					targetSet,
					targetLoc,
				);
			} catch (err) {
				const detail = extractAscError(err);
				log.warn(
					{ appId, detail, displayType: sourceSet.displayType, targetLanguage },
					"Could not copy a screenshot set",
				);
				problems.push(`${device}: ${detail}`);
				// All of these are writes: a server error is about this set only.
				unavailable =
					isAscOutage(err, { write: true }) || !!errorData(err).unavailable;
			}
		}

		if (duoUsable.length > 0 && unavailable) {
			problems.push(`iPhone Duo: ${ASC_NOT_ANSWERING}`);
		} else if (duoUsable.length > 0) {
			try {
				copied += await copyDuoScreenshots(client, duoUsable, targetLoc.id);
			} catch (err) {
				problems.push(`iPhone Duo: ${extractAscError(err)}`);
				unavailable =
					isAscOutage(err, { write: true }) || !!errorData(err).unavailable;
			}
		}

		log.info(
			{ appId, copied, problems, sourceLanguage, targetLanguage },
			"Copied screenshots between languages",
		);

		const error = problems.join("; ");
		if (error && copied === 0) {
			buildError("storeApiError", { info: error, unavailable });
		}
		return error ? { copied, error } : { copied };
	}

	/**
	 * Copies one screenshot set, all or nothing: a target that is not empty is
	 * skipped by the next copy, so half a set would stay half a set.
	 */
	private static async copyScreenshotSet(
		client: ApiClient,
		source: ScreenshotSet,
		emptyTarget: ScreenshotSet | undefined,
		targetLoc: ApiResource,
	): Promise<number> {
		// One without an image stops the copy before anything is written.
		const files = source.screenshots.map((screenshot) => ({
			fileName: (screenshot.attributes.fileName as string) ?? "screenshot.png",
			url: PublishingService.screenshotUrl(screenshot),
		}));
		const targetSetId =
			emptyTarget?.id ??
			(
				await client.create({
					attributes: { screenshotDisplayType: source.displayType },
					relationships: { appStoreVersionLocalization: targetLoc },
					type: "appScreenshotSets",
				})
			).id;

		const added: AddedToSet = { created: [] };
		try {
			for (const { fileName, url } of files) {
				const buffer = await PublishingService.downloadScreenshot(
					url,
					fileName,
				);
				await PublishingService.addToScreenshotSet(
					client,
					targetSetId,
					{ buffer, fileName },
					added,
				);
			}
		} catch (err) {
			await PublishingService.undoSetUpload(
				client,
				targetSetId,
				added,
				[],
				err,
			);
		}
		return added.created.length;
	}

	private static async addToScreenshotSet(
		client: ApiClient,
		screenshotSetId: string,
		file: { buffer: Buffer; fileName: string },
		added: AddedToSet,
	): Promise<void> {
		const attributes = {
			fileName: file.fileName,
			fileSize: file.buffer.length,
		};
		added.reserving = attributes;
		const screenshot = await client.create({
			attributes,
			relationships: {
				appScreenshotSet: { id: screenshotSetId, type: "appScreenshotSets" },
			},
			type: "appScreenshots",
		});
		added.created.push({ id: screenshot.id, type: "appScreenshots" });
		added.reserving = undefined;
		await uploadAndCommitAsset(
			client,
			screenshot,
			file.buffer,
			`screenshot ${file.fileName}`,
		);
	}

	/** Empties a set of what a failed call added and passes its error on. */
	private static async undoSetUpload(
		client: ApiClient,
		screenshotSetId: string,
		{ created, reserving }: AddedToSet,
		before: string[],
		err: unknown,
	): Promise<never> {
		const own = [...created];
		let unsure = 0;
		if (reserving && isAscUnconfirmed(err)) {
			// Apple may have made the reservation and only failed to say so. It has
			// no file yet, so it is nobody's finished screenshot.
			const known = new Set([...before, ...created.map(({ id }) => id)]);
			try {
				const { data } = await client.readAll(
					`appScreenshotSets/${screenshotSetId}/appScreenshots`,
				);
				const found = ((data ?? []) as ApiResource[]).filter(
					({ attributes, id }) =>
						!known.has(id) &&
						attributes.fileName === reserving.fileName &&
						attributes.fileSize === reserving.fileSize &&
						deliveryState(attributes) === "AWAITING_UPLOAD",
				);
				// With more than one, another call is uploading the same file.
				if (found.length === 1)
					own.push({ id: found[0].id, type: "appScreenshots" });
				else unsure = found.length > 1 ? 1 : 0;
			} catch {
				unsure = 1;
			}
		}
		const left = await discardAll(client, own, "screenshot");
		return failAfterRollback(err, left.length + unsure);
	}

	private static failDownload(fileName: string, reason: string): never {
		log.warn({ fileName, reason }, "Screenshot download");
		throw new Error(`${fileName} could not be downloaded: ${reason}`);
	}

	/** Where the image of a store screenshot is, in full size. */
	private static screenshotUrl(screenshot: ApiResource): string {
		const { fileName = "a screenshot", imageAsset } = screenshot.attributes as {
			fileName?: string;
			imageAsset?: { height?: number; templateUrl?: string; width?: number };
		};
		if (!imageAsset?.templateUrl) {
			return PublishingService.failDownload(
				fileName,
				"App Store Connect has no image for it yet",
			);
		}
		const url = imageAsset.templateUrl
			.replace("{w}", String(imageAsset.width ?? 0))
			.replace("{h}", String(imageAsset.height ?? 0))
			.replace("{f}", "png");

		// Validate URL scheme to prevent SSRF
		if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
			return PublishingService.failDownload(
				fileName,
				"its address is not valid",
			);
		}
		return url;
	}

	private static async downloadScreenshot(
		url: string,
		fileName: string,
	): Promise<Buffer> {
		const fail = (reason: string) =>
			PublishingService.failDownload(fileName, reason);

		// Download the screenshot image with timeout and size limit
		let response: Response;
		try {
			response = await fetch(url, {
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
		} catch (err) {
			return fail(err instanceof Error ? err.message : String(err));
		}
		if (!response.ok) return fail(`status ${response.status}`);

		const tooBig = `it is larger than ${MAX_DOWNLOAD_SIZE / 1024 / 1024} MB`;
		if (Number(response.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_SIZE)
			return fail(tooBig);
		const buffer = Buffer.from(await response.arrayBuffer());
		return buffer.length > MAX_DOWNLOAD_SIZE ? fail(tooBig) : buffer;
	}

	static async reorderScreenshots(
		appId: string,
		screenshotSetId: string,
		screenshotIds: string[],
	) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			// Google Play: screenshotIds are externalId ?? id from getVersionScreenshots
			// Map them to actual asset DB IDs for AssetsService.reorder()
			const gpAssets = await db
				.select()
				.from(assets)
				.where(
					and(eq(assets.appId, appId), eq(assets.assetType, "screenshot")),
				);

			const reorderItems = screenshotIds
				.map((extId, idx) => {
					const asset = gpAssets.find(
						(a) => a.externalId === extId || a.id === extId,
					);
					return asset ? { id: asset.id, sortOrder: idx } : null;
				})
				.filter(
					(item): item is { id: string; sortOrder: number } => item !== null,
				);

			await AssetsService.reorder(reorderItems);

			log.info(
				{ appId, count: screenshotIds.length, screenshotSetId },
				"Reordered screenshots on Google Play",
			);

			return { reordered: true };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		if (isDuoScreenshotSetId(screenshotSetId)) {
			await storeCall(() =>
				reorderDuoScreenshots(client, screenshotSetId, screenshotIds),
			);
		} else {
			// PATCH relationships endpoint to reorder
			const url = `appScreenshotSets/${screenshotSetId}/relationships/appScreenshots`;
			const body = {
				data: screenshotIds.map((id) => ({
					id,
					type: "appScreenshots",
				})),
			};

			await storeCall(() => client.postJson(url, body, { method: "PATCH" }));
		}

		log.info(
			{ appId, count: screenshotIds.length, screenshotSetId },
			"Reordered screenshots on App Store Connect",
		);

		return { reordered: true };
	}

	static async deleteAllScreenshots(appId: string, screenshotSetId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			// Google Play: screenshotSetId format is "gp-{deviceType}-{language}"
			const parts = screenshotSetId.split("-");
			// Format: gp-phone-en-US or gp-sevenInch-en-US
			const deviceType = parts[1];
			const language = parts.slice(2).join("-"); // language may contain hyphens

			const gpAssets = await db
				.select()
				.from(assets)
				.where(
					and(
						eq(assets.appId, appId),
						eq(assets.assetType, "screenshot"),
						eq(assets.deviceType, deviceType),
						eq(assets.language, language),
					),
				);

			let deleted = 0;
			for (const asset of gpAssets) {
				await AssetsService.deleteAsset(appId, asset.id);
				deleted++;
			}

			log.info(
				{ appId, deleted, screenshotSetId },
				"Deleted all screenshots from Google Play set",
			);

			return { deleted };
		}

		if (!app.store.credentials) {
			buildError("badRequest", {
				info: "Missing App Store credentials",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);

		let deleted = 0;
		if (isDuoScreenshotSetId(screenshotSetId)) {
			deleted = await storeCall(() =>
				removeAllDuoScreenshots(client, screenshotSetId),
			);
		} else {
			await storeCall(async () => {
				const { data: items } = await client.readAll(
					`appScreenshotSets/${screenshotSetId}/appScreenshots`,
				);
				for (const item of items ?? []) {
					try {
						await client.remove({ id: item.id, type: "appScreenshots" });
					} catch (err) {
						// Somebody else was faster.
						if (!isAscNotFound(err)) throw err;
					}
					deleted++;
				}
			});
		}

		log.info(
			{ appId, deleted, screenshotSetId },
			"Deleted all screenshots from set",
		);

		return { deleted };
	}

	static async publishAll(
		appId: string,
		options?: PublishOptions,
	): Promise<PublishAllResult> {
		return publishAlone(appId, () => PublishingService.sendAll(appId, options));
	}

	private static async sendAll(
		appId: string,
		options?: PublishOptions,
	): Promise<PublishAllResult> {
		const app = await PublishingService.getAppWithStore(appId);

		// Granular, per-item report. One failing item never aborts the rest:
		// every publish unit is wrapped in its own try/catch and recorded here.
		const report: PublishReportItem[] = [];

		// Everything that waits now, before the first request: this is what the
		// user approved.
		const versions =
			app.store.type === "app_store"
				? await PublishingService.pendingVersions(appId)
				: [];
		const listingDrafts = await ListingsService.pendingDrafts(appId, options);

		// --- Listings (per dirty draft language) ---
		const listingLangs = listingDrafts
			.filter(hasChanges)
			.map(({ draft }) => draft.language);

		let listingResult: { published: number } = { published: 0 };
		try {
			const { failures, published } = await ListingsService.publishDrafts(
				appId,
				listingDrafts,
			);
			listingResult = { published };
			for (const language of listingLangs) {
				const failure = failures.find((f) => f.language === language);
				report.push(
					failure
						? {
								error: failure.error,
								kind: "listing",
								ref: language,
								status: "failed",
							}
						: { kind: "listing", ref: language, status: "published" },
				);
			}
		} catch (err) {
			const detail = errorMessage(err);
			log.error({ appId, err: detail }, "Failed to publish listings");
			for (const language of listingLangs) {
				report.push({
					error: detail,
					kind: "listing",
					ref: language,
					status: "failed",
				});
			}
		}

		// --- Version drafts of App Store apps ---
		// After the listing drafts, so the history records the text the store had.
		// An edit in one editor also replaces the waiting draft of the other, so
		// both send the last edit.
		const versionLocResult: { published: number; errors?: string[] } = {
			published: 0,
		};
		for (const pending of versions) {
			// What this version is about to push, so each can be reported.
			const refs = pending.drafts
				.filter(({ changes }) => Object.keys(changes).length > 0)
				.map(({ draft }) => draft.language);
			if (pending.version.copyrightDirty && pending.version.copyright)
				refs.push(COPYRIGHT_REF);

			try {
				const result = await PublishingService.publishPendingVersion(
					app,
					pending,
				);
				versionLocResult.published += result.published;
				const resultErrors: string[] =
					"errors" in result && result.errors ? result.errors : [];
				if (resultErrors.length) {
					versionLocResult.errors = [
						...(versionLocResult.errors ?? []),
						...resultErrors,
					];
				}

				// Map per-language outcome: a language is failed when its error
				// string is present, otherwise it published successfully.
				const errorByLang = new Map<string, string>();
				for (const e of resultErrors) {
					const [lang] = e.split(":");
					if (lang) errorByLang.set(lang.trim(), e);
				}
				for (const ref of refs) {
					const failure = errorByLang.get(ref);
					report.push(
						failure
							? {
									error: failure,
									kind: "localization",
									ref,
									status: "failed",
								}
							: { kind: "localization", ref, status: "published" },
					);
				}
			} catch (err) {
				const detail = errorMessage(err);
				log.error(
					{ appId, err: detail },
					"Failed to publish version localizations",
				);
				for (const ref of refs) {
					report.push({
						error: detail,
						kind: "localization",
						ref,
						status: "failed",
					});
				}
			}
		}

		// --- Assets (per dirty asset) ---
		const dirtyAssets = await db
			.select({
				fileName: assets.fileName,
				id: assets.id,
			})
			.from(assets)
			.where(and(eq(assets.appId, appId), eq(assets.isDirty, true)));

		let assetResult: { published: number } = { published: 0 };
		try {
			assetResult = await AssetsService.publishAssets(appId);
			for (const asset of dirtyAssets) {
				report.push({
					kind: "asset",
					ref: asset.fileName ?? asset.id,
					status: "published",
				});
			}
		} catch (err) {
			const detail = errorMessage(err);
			log.error({ appId, err: detail }, "Failed to publish assets");
			for (const asset of dirtyAssets) {
				report.push({
					error: detail,
					kind: "asset",
					ref: asset.fileName ?? asset.id,
					status: "failed",
				});
			}
		}

		const failed = report.filter((r) => r.status === "failed").length;
		// Last, because a version draft may have sent the same text.
		const leftovers = options?.skipLeftovers
			? await ListingsService.getLeftoverLanguages(appId)
			: [];

		// Submit for review if requested (App Store only). Not with a refused
		// change: Apple would review a version the user did not approve. Nor with
		// a text left out: a version in review takes no more changes.
		let submittedForReview = false;
		let submitError: string | undefined;
		if (
			options?.submitForReview === true &&
			app.store.type === "app_store" &&
			leftovers.length > 0
		) {
			submitError = `Older texts are still waiting (${leftovers.join(", ")}). Publish or discard them on the Publish page first.`;
		} else if (
			options?.submitForReview === true &&
			app.store.type === "app_store" &&
			failed === 0
		) {
			try {
				await PublishingService.submitForReview(appId);
				submittedForReview = true;
			} catch (err) {
				submitError = errorMessage(err);
				log.error({ appId, err: submitError }, "Failed to submit for review");
			}
		}

		log.info(
			{
				appId,
				assetsPublished: assetResult.published,
				failed,
				listingsPublished: listingResult.published,
				versionLocalizationsPublished: versionLocResult.published,
			},
			"All changes published",
		);

		return {
			assets: assetResult,
			...(leftovers.length > 0 ? { leftovers } : {}),
			listings: listingResult,
			report,
			submittedForReview,
			...(submitError ? { submitError } : {}),
			versionLocalizations: versionLocResult,
		};
	}

	static async getVersionInfo(appId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store" || !app.store.credentials) {
			return null;
		}

		// Use cached version data
		const cachedVersions = await db
			.select()
			.from(appVersions)
			.where(eq(appVersions.appId, appId));

		if (cachedVersions.length > 0) {
			const latest = cachedVersions[0];
			return {
				isEditable: latest.isEditable,
				state: latest.state,
				versionString: latest.versionString,
			};
		}

		// No cached data — try syncing
		await PublishingService.syncVersions(appId);

		const [synced] = await db
			.select()
			.from(appVersions)
			.where(eq(appVersions.appId, appId))
			.limit(1);

		if (!synced) return null;

		return {
			isEditable: synced.isEditable,
			state: synced.state,
			versionString: synced.versionString,
		};
	}

	static async createVersion(appId: string, versionString: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type !== "app_store") {
			buildError("badRequest", {
				info: "Version creation is only available for App Store apps",
			});
		}

		const credentials = decryptCredentials(
			app.store.credentials!,
			app.store.workspaceId,
		);
		const provider = createProvider(app.store.type as StoreType, credentials);
		const result = await provider.createVersion(app.externalId, versionString);

		log.info(
			{ appId, state: result.state, versionString: result.versionString },
			"Created new version",
		);

		// Auto-copy languages from the previous version
		const copiedLanguages: string[] = [];

		if (result.versionId) {
			const previousVersions = await db
				.select()
				.from(appVersions)
				.where(eq(appVersions.appId, appId))
				.orderBy(desc(appVersions.createdAt))
				.limit(1);

			if (previousVersions.length > 0) {
				const prevLocs = await db
					.select({ language: versionLocalizations.language })
					.from(versionLocalizations)
					.where(
						and(
							eq(versionLocalizations.versionId, previousVersions[0].id),
							eq(versionLocalizations.source, "remote"),
						),
					);

				if (credentials.keyId) {
					// Real ASC credentials — create localizations on ASC
					const client = await createAppStoreClient(credentials);

					for (const loc of prevLocs) {
						try {
							await client.create({
								attributes: { locale: loc.language },
								relationships: {
									appStoreVersion: {
										id: result.versionId,
										type: "appStoreVersions",
									},
								},
								type: "appStoreVersionLocalizations",
							});
							copiedLanguages.push(loc.language);
						} catch (err) {
							log.warn(
								{ err, locale: loc.language },
								"Failed to copy locale to new version",
							);
						}
					}
				} else {
					// Mock mode — just report which languages would be copied
					for (const loc of prevLocs) {
						copiedLanguages.push(loc.language);
					}
				}

				if (copiedLanguages.length > 0 && credentials.keyId) {
					await PublishingService.syncVersions(appId);
					log.info(
						{ appId, copiedLanguages, count: copiedLanguages.length },
						"Copied languages to new version",
					);
				}
			}
		}

		await AppEventsService.record(
			appId,
			"version_created",
			`Version ${versionString} created`,
			{ versionString },
		);

		return {
			copiedLanguages,
			state: result.state,
			versionString: result.versionString,
		};
	}

	static async submitForReview(appId: string) {
		const app = await PublishingService.getAppWithStore(appId);

		if (app.store.type === "google_play") {
			const credentials = decryptCredentials(
				app.store.credentials!,
				app.store.workspaceId,
			);
			const provider = createProvider(app.store.type as StoreType, credentials);
			if ("sendChangesForReview" in provider) {
				await (
					provider as { sendChangesForReview: (id: string) => Promise<void> }
				).sendChangesForReview(app.externalId);
			}
			log.info({ appId }, "GP changes sent for review");
			return { submitted: true };
		}

		if (app.store.type !== "app_store") {
			buildError("badRequest", {
				info: "Submit for review is not supported for this store type",
			});
		}

		try {
			return await PublishingService.submitVersionForReview(app);
		} catch (err) {
			// Pass on what Apple misses (age rating, build, screenshots...); our own
			// typed errors already say it.
			if (!(err instanceof Error)) throw err;
			buildError("storeApiError", { info: extractAscError(err) });
		}
	}

	private static async submitVersionForReview(
		app: Awaited<ReturnType<typeof PublishingService.getAppWithStore>>,
	) {
		const credentials = decryptCredentials(
			app.store.credentials!,
			app.store.workspaceId,
		);
		const client = await createAppStoreClient(credentials);
		const { create, read, readAll, update } = client;

		const { data } = await readAll(`apps/${app.externalId}/appStoreVersions`);
		const versions = iosListingVersions((data ?? []) as ApiResource[]);

		if (!versions.length)
			buildError("notFound", { info: "No app store version found" });

		const version = versions.find(isEditableVersion);

		if (!version) {
			const states = versions
				.map((v) => versionState(v) ?? "UNKNOWN")
				.join(", ");
			buildError("badRequest", {
				info: `Cannot submit for review: no editable version (found: ${states}). Editable states are ${EDITABLE_VERSION_STATES.join(", ")}.`,
			});
			throw new Error("unreachable");
		}

		// Apple replaced the single-shot appStoreVersionSubmissions POST with a
		// three-step review submission (fastlane made the same move). The old
		// endpoint still exists but is legacy and does not support multi-item
		// submissions.
		const { data: openSubmissions } = await readAll(
			`apps/${app.externalId}/reviewSubmissions`,
			{
				params: {
					"filter[platform]": ASC_PLATFORM,
					"filter[state]": IN_PROGRESS_SUBMISSION_STATES.join(","),
				},
			},
		);

		if ((openSubmissions as ApiResource[])?.length) {
			buildError("badRequest", {
				info: "This app already has a review submission in progress. Cancel it in App Store Connect before submitting again.",
			});
		}

		const submission = await PublishingService.getOrCreateReviewSubmission(
			client,
			app.externalId,
		);

		await create({
			relationships: {
				appStoreVersion: version,
				reviewSubmission: submission,
			},
			type: "reviewSubmissionItems",
		});

		// Apple needs a moment to move the version to READY_FOR_REVIEW after the
		// item is attached; submitting before that fails.
		await PublishingService.waitForReviewReadiness(read, version.id);

		await update(
			{ id: submission.id, type: "reviewSubmissions" },
			{ attributes: { submitted: true } },
		);

		log.info(
			{ appId: app.id, submissionId: submission.id, versionId: version.id },
			"Submitted app for review",
		);

		await AppEventsService.record(
			app.id,
			"version_submitted",
			"Submitted for review",
		);

		return { submitted: true };
	}

	private static async getOrCreateReviewSubmission(
		client: Awaited<ReturnType<typeof createAppStoreClient>>,
		externalId: string,
	): Promise<ApiResource> {
		const { create, readAll } = client;

		const { data: ready } = await readAll(
			`apps/${externalId}/reviewSubmissions`,
			{
				params: {
					"filter[platform]": ASC_PLATFORM,
					"filter[state]": "READY_FOR_REVIEW",
				},
			},
		);

		const existing = (ready as ApiResource[])?.[0];
		if (existing) {
			// A submission staged outside AppBoard may already carry items; adding
			// ours would submit someone else's changes along with it.
			const { data: items } = await readAll(
				`reviewSubmissions/${existing.id}/items`,
			);
			if ((items as ApiResource[])?.length) {
				buildError("badRequest", {
					info: "App Store Connect already has a review submission with pending items that AppBoard did not create. Review it in App Store Connect first.",
				});
			}
			return existing;
		}

		return create({
			attributes: { platform: ASC_PLATFORM },
			relationships: { app: { data: { id: externalId, type: "apps" } } },
			type: "reviewSubmissions",
		});
	}

	/**
	 * Apple needs a moment to flip the version to READY_FOR_REVIEW after the item
	 * is attached. This runs inside an HTTP request, so the wait is deliberately
	 * short — fastlane can afford 10×15s from a CLI, we cannot.
	 *
	 * READY_FOR_REVIEW only exists in the `appVersionState` vocabulary. If Apple
	 * doesn't return that field we cannot observe readiness at all, so we stop
	 * immediately rather than burning the whole budget waiting for a value that
	 * can never appear.
	 */
	private static async waitForReviewReadiness(
		read: Awaited<ReturnType<typeof createAppStoreClient>>["read"],
		versionId: string,
	): Promise<void> {
		for (let attempt = 1; attempt <= REVIEW_READY_MAX_ATTEMPTS; attempt++) {
			const { data } = await read(`appStoreVersions/${versionId}`);
			const version = data as unknown as ApiResource;
			const state = version.attributes?.appVersionState as string | undefined;

			if (state === "READY_FOR_REVIEW") return;

			if (!state) {
				log.info(
					{ versionId },
					"App Store Connect does not report appVersionState; submitting without waiting",
				);
				return;
			}

			if (attempt < REVIEW_READY_MAX_ATTEMPTS) {
				await sleep(REVIEW_READY_POLL_INTERVAL_MS);
			}
		}

		log.warn(
			{ versionId },
			"Version never reached READY_FOR_REVIEW; submitting anyway",
		);
	}

	private static async getAppWithStore(appId: string) {
		const result = await db
			.select({ app: apps, store: stores })
			.from(apps)
			.innerJoin(stores, eq(apps.storeId, stores.id))
			.where(eq(apps.id, appId))
			.limit(1);

		if (result.length === 0) buildError("notFound", { info: "App not found" });

		return { ...result[0].app, store: result[0].store };
	}
}
