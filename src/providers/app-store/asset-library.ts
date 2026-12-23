import type { ApiClient, ApiResource } from "node-app-store-connect-api";
import { buildError, errorData } from "@/utils/errors";
import { createLogger } from "@/utils/logger";
import { isAscNotFound, isAscUnconfirmed } from "./asc-errors";
import type { AscRequestOptions } from "./asc-fetch";
import {
	type DeliveryOutcome,
	discardAll,
	discardReservation,
	failAfterRollback,
	rejection,
	type UploadPollOptions,
	uploadReservedParts,
	waitForDelivery,
} from "./asc-upload";

const log = createLogger("app-store-asset-library");

/**
 * iPhone Duo screenshots, through the App Asset Library (App Store Connect API
 * 4.6).
 *
 * Duo is the first device class Apple documents ONLY there: the
 * `ScreenshotDisplayType` list of the older `appScreenshotSets` has no Duo value
 * and those resources are deprecated. App Store Connect does answer with an
 * `APP_IPHONE_DUO` set that shows the same placements a second time, so readers
 * of sets have to skip it (`screenshot-sets.ts`). The model differs from sets:
 *
 * - an IMAGE is uploaded once, into the app's library;
 * - a PLACEMENT puts that image on one language of one version, inside a
 *   placement group (the device class).
 *
 * Both Duo displays share ONE group, so the outer and the inner display also
 * share one order and one limit of screenshots.
 *
 * The rest of AppBoard keeps speaking display types, screenshot ids and set ids.
 * `APP_IPHONE_DUO` stands for the group. The ids returned here carry a
 * prefix, which is how delete, reorder and delete-all recognise a placement
 * without a new request parameter (the Google Play `gp-` set ids do the same).
 */
export const IPHONE_DUO_DISPLAY_TYPE = "APP_IPHONE_DUO";

const PLACEMENT_ID_PREFIX = "duo-";
const SET_ID_PREFIX = "duo-set-";

const ASSET_CATEGORY = "APP_SCREENSHOTS_AND_PREVIEWS";
const DUO_DISPLAY_CLASS = "IPHONE_DUO";
/** The iMessage store has a Duo group of its own, with the same sizes. */
const DUO_PLATFORM = "IPHONE_APP_STORE";
const PLACEMENT_TYPE = "APP_SCREENSHOT";
const VERSION_FEATURE = "APP_STORE_VERSIONS";

const DEFAULT_MAX_SCREENSHOTS = 10;
const MAX_PAGE_SIZE = "200";

/** The group list is the same for every account and changes with new devices. */
const GROUP_CACHE_TTL_MS = 60 * 60 * 1_000;

/**
 * For a read whose failure the caller tolerates. The full retries take half a
 * minute, and everything else on the page would wait for them.
 */
export const OPTIONAL_READ = { maxAttempts: 2 } as const;

const NOT_OFFERED =
	"App Store Connect does not offer iPhone Duo screenshots for this account";

const IMAGE_RESOURCE = "appAssetLibraryImages";
const LIBRARY_RESOURCE = "appAssetLibraries";
const LOCALIZATION_RESOURCE = "appStoreVersionLocalizations";
const ORDERING_RESOURCE = "appAssetLibraryPlacementOrderingRequests";
const PLACEMENT_RESOURCE = "appAssetLibraryPlacements";

export interface PlacementGroup {
	id: string;
	maxCount: number;
}

/** The parts of `GET /v1/appAssetLibraryRefData` we read. */
export interface AssetLibraryRefData {
	features?: Array<{
		featureId?: string;
		placementPolicies?: Array<{
			groupLimits?: Array<{ groupIds?: string[]; maxCount?: number }>;
			placementType?: string;
		}>;
	}>;
	placementProfileGroups?: Array<{
		displayClassId?: string;
		placementProfileGroupId?: string;
		platform?: string;
	}>;
}

export interface DuoScreenshot {
	fileSize: number | null;
	height: number | null;
	id: string;
	imageId: string;
	screenshotSetId: string;
	/** Apple's state of the placement; `FAILED` = it will never be shown. */
	state: string | null;
	/** Apple's reasons when the placement failed. */
	stateDetails?: unknown;
	url: string;
	width: number | null;
}

export interface DuoScreenshotFile {
	buffer: Buffer;
	fileName: string;
}

interface AddDuoScreenshotsParams {
	/** The app's Apple id (`apps.externalId`). */
	appleAppId: string;
	files: DuoScreenshotFile[];
	/** Position of the first new screenshot; omitted = after the existing ones. */
	insertAt?: number;
	localizationId: string;
	pollOptions?: UploadPollOptions;
}

export function isDuoScreenshotId(screenshotId: string): boolean {
	return (
		screenshotId.startsWith(PLACEMENT_ID_PREFIX) &&
		!isDuoScreenshotSetId(screenshotId)
	);
}

export function isDuoScreenshotSetId(screenshotSetId: string): boolean {
	return screenshotSetId.startsWith(SET_ID_PREFIX);
}

const toScreenshotId = (placementId: string) =>
	`${PLACEMENT_ID_PREFIX}${placementId}`;
const toPlacementId = (screenshotId: string) =>
	screenshotId.slice(PLACEMENT_ID_PREFIX.length);
const toSetId = (localizationId: string) => `${SET_ID_PREFIX}${localizationId}`;
const toLocalizationId = (screenshotSetId: string) =>
	screenshotSetId.slice(SET_ID_PREFIX.length);

/**
 * Finds the Duo screenshot group in Apple's reference data. Apple asks clients
 * to look group ids up instead of hard-coding them, so only the display class
 * and the platform are fixed here. Null = this catalogue has no Duo group.
 */
export function resolveDuoGroup(
	refData: AssetLibraryRefData,
): PlacementGroup | null {
	const id = refData.placementProfileGroups?.find(
		(group) =>
			group.displayClassId === DUO_DISPLAY_CLASS &&
			group.platform === DUO_PLATFORM,
	)?.placementProfileGroupId;
	if (!id) return null;

	const limit = refData.features
		?.find((feature) => feature.featureId === VERSION_FEATURE)
		?.placementPolicies?.find(
			(policy) => policy.placementType === PLACEMENT_TYPE,
		)
		?.groupLimits?.find((entry) => entry.groupIds?.includes(id));

	return { id, maxCount: limit?.maxCount ?? DEFAULT_MAX_SCREENSHOTS };
}

let cachedGroup: { expiresAt: number; group: PlacementGroup } | null = null;

/** Test helper: the next lookup asks App Store Connect again. */
export function clearDuoGroupCache(): void {
	cachedGroup = null;
}

async function getDuoGroup(
	client: ApiClient,
	request: AscRequestOptions = {},
): Promise<PlacementGroup> {
	if (cachedGroup && cachedGroup.expiresAt > Date.now()) {
		return cachedGroup.group;
	}
	const group = await fetchDuoGroup(client, request);
	cachedGroup = { expiresAt: Date.now() + GROUP_CACHE_TTL_MS, group };
	return group;
}

async function fetchDuoGroup(
	client: ApiClient,
	request: AscRequestOptions,
): Promise<PlacementGroup> {
	const [refData] = (await client.fetchJson("appAssetLibraryRefData", {
		...request,
	})) as ApiResource[] | undefined[];
	const group = resolveDuoGroup(
		(refData?.attributes ?? {}) as AssetLibraryRefData,
	);
	if (!group) {
		buildError("storeApiError", { info: NOT_OFFERED });
	}
	return group;
}

/** The account has no place for iPhone Duo screenshots: nothing went wrong. */
export function isDuoNotOffered(err: unknown): boolean {
	return errorData(err).info === NOT_OFFERED;
}

/** Duo screenshots of one version localization, in store order. */
export async function listDuoScreenshots(
	client: ApiClient,
	localizationId: string,
	request: AscRequestOptions = {},
): Promise<DuoScreenshot[]> {
	const group = await getDuoGroup(client, request);
	const { data, included } = await client.readAll(
		`${LOCALIZATION_RESOURCE}/${localizationId}/placements`,
		{
			...request,
			params: {
				[`fields[${IMAGE_RESOURCE}]`]: "fileSize,imageAsset,state",
				"filter[placementGroup]": group.id,
				"filter[placementType]": PLACEMENT_TYPE,
				include: "image",
				limit: MAX_PAGE_SIZE,
				sort: "placementGroupPosition",
			},
		},
	);

	return (data ?? []).map((placement) => {
		const link = placement.relationships?.image?.data;
		const imageId = link && !Array.isArray(link) ? link.id : "";
		const image = included?.[IMAGE_RESOURCE]?.[imageId]?.attributes;
		// Missing until Apple has processed the upload.
		const asset = image?.imageAsset as
			| { height?: number; templateUrl?: string; width?: number }
			| undefined;

		return {
			fileSize: (image?.fileSize as number) ?? null,
			height: asset?.height ?? null,
			id: toScreenshotId(placement.id),
			imageId,
			screenshotSetId: toSetId(localizationId),
			state:
				image?.state === "FAILED"
					? "FAILED"
					: ((placement.attributes?.state as string) ?? null),
			stateDetails: placement.attributes?.stateDetails,
			url: fillTemplateUrl(asset?.templateUrl, asset?.width, asset?.height),
			width: asset?.width ?? null,
		};
	});
}

function fillTemplateUrl(
	templateUrl = "",
	width?: number,
	height?: number,
): string {
	if (!width || !height) return templateUrl;
	return templateUrl
		.replace("{w}", String(width))
		.replace("{h}", String(height))
		.replace("{f}", "png");
}

/** What one call has put into the store, to be taken back when it fails. */
interface AddedAssets {
	/** Images uploaded by this call. A copy has none: its images are in use. */
	imageIds: string[];
	placementIds: string[];
	/**
	 * What may be on the listing and is not removed: a placement another call may
	 * have made, or the image of one that nobody could look for.
	 */
	unsure: string[];
}

/**
 * Uploads screenshots and places them on one version localization. All or
 * nothing: every file is uploaded before the first one is placed, and when any
 * step fails the listing is put back to what it was.
 *
 * The images are placed before Apple has processed them (the placement waits
 * for its image), so the order on the listing is the order of the uploads and
 * not the order in which Apple got done.
 */
export async function addDuoScreenshots(
	client: ApiClient,
	params: AddDuoScreenshotsParams,
): Promise<string[]> {
	const { appleAppId, files, insertAt, localizationId, pollOptions } = params;

	const group = await getDuoGroup(client);
	const existing = await listDuoScreenshots(client, localizationId);

	if (existing.length + files.length > group.maxCount) {
		buildError("badRequest", {
			info: `Cannot add ${files.length} screenshots: ${existing.length} already exist, maximum is ${group.maxCount} for both iPhone Duo displays together`,
		});
	}
	if (insertAt !== undefined && (insertAt < 0 || insertAt > existing.length)) {
		buildError("badRequest", {
			info: `insertAt must be between 0 and ${existing.length}`,
		});
	}

	const library = (await client.fetchJson(
		`apps/${appleAppId}/assetLibrary`,
	)) as ApiResource;

	const added: AddedAssets = { imageIds: [], placementIds: [], unsure: [] };
	try {
		for (const file of files) {
			added.imageIds.push(await uploadLibraryImage(client, library.id, file));
		}
		await placeImages(client, group, localizationId, added.imageIds, added);

		for (const [index, id] of added.imageIds.entries()) {
			// An image that is still processing after the last poll is fine: Apple
			// finishes the placement on its own.
			await waitForDelivery(
				client,
				{ id, type: IMAGE_RESOURCE },
				toLabel(files[index]),
				pollOptions,
				readImageOutcome,
			);
		}

		await settlePlacements(client, group, localizationId, added, {
			files,
			insertAt:
				insertAt !== undefined && insertAt < existing.length
					? insertAt
					: undefined,
		});
	} catch (err) {
		await takeBack(client, added, err);
	}

	return added.placementIds.map(toScreenshotId);
}

/**
 * The last step of an upload. A placement can fail on its own after its image
 * was processed, and someone may have changed the listing during the uploads, so
 * the listing is read again before it is put in order.
 */
async function settlePlacements(
	client: ApiClient,
	group: PlacementGroup,
	localizationId: string,
	added: AddedAssets,
	{
		files,
		insertAt,
	}: { files: DuoScreenshotFile[]; insertAt: number | undefined },
): Promise<void> {
	const own = added.placementIds.map(toScreenshotId);
	let listed: DuoScreenshot[];
	try {
		listed = await listDuoScreenshots(
			client,
			localizationId,
			insertAt === undefined ? OPTIONAL_READ : {},
		);
	} catch (err) {
		if (insertAt !== undefined) throw err;
		// Not worth taking a finished upload back.
		log.warn({ err, localizationId }, "Could not check the new placements");
		return;
	}

	const failed = listed.find(
		({ id, state }) => own.includes(id) && state === "FAILED",
	);
	if (failed) {
		throw new Error(
			rejection(toLabel(files[own.indexOf(failed.id)]), failed.stateDetails),
		);
	}
	if (insertAt === undefined) return;

	const others = listed.map(({ id }) => id).filter((id) => !own.includes(id));

	await orderPlacements(client, group, localizationId, [
		...others.slice(0, insertAt),
		...own,
		...others.slice(insertAt),
	]);
}

/** Puts the listing back after a failed call and passes its error on. */
async function takeBack(
	client: ApiClient,
	added: AddedAssets,
	err: unknown,
): Promise<never> {
	// Placements first: Apple does not delete an image that is still placed.
	const left = await discardAll(
		client,
		[
			...added.placementIds.map((id) => ({ id, type: PLACEMENT_RESOURCE })),
			...added.imageIds.map((id) => ({ id, type: IMAGE_RESOURCE })),
		],
		"iPhone Duo screenshot",
	);
	return failAfterRollback(
		err,
		left.filter(({ type }) => type === PLACEMENT_RESOURCE).length +
			added.unsure.length,
	);
}

/**
 * Puts the source language's Duo screenshots on the target language. The images
 * are already in the library, so nothing is downloaded or uploaded again.
 * A target that has Duo screenshots is left alone, like the set-based copy does,
 * and the call fails when these are only a part of the source's.
 */
export async function copyDuoScreenshots(
	client: ApiClient,
	source: DuoScreenshot[],
	targetLocalizationId: string,
): Promise<number> {
	const target = await listDuoScreenshots(client, targetLocalizationId);
	if (target.length > 0) {
		log.warn(
			{ targetLocalizationId },
			"Target already has iPhone Duo screenshots, skipping",
		);
		const wanted = new Set(source.map(({ imageId }) => imageId));
		const present = new Set(target.map(({ imageId }) => imageId));
		// A part of the same screenshots is what a failed copy can leave behind.
		if (
			present.size < wanted.size &&
			[...present].every((imageId) => wanted.has(imageId))
		) {
			throw new Error(
				`this language already has ${present.size} of ${wanted.size} screenshots, delete them and copy again`,
			);
		}
		return 0;
	}

	const added: AddedAssets = { imageIds: [], placementIds: [], unsure: [] };
	try {
		await placeImages(
			client,
			await getDuoGroup(client),
			targetLocalizationId,
			source.map((screenshot) => screenshot.imageId),
			added,
		);
	} catch (err) {
		await takeBack(client, added, err);
	}
	return source.length;
}

/**
 * Takes a screenshot off the listing. The image stays in the app's library: it
 * may be placed on other languages, custom product pages or a live version.
 */
export async function removeDuoScreenshot(
	client: ApiClient,
	screenshotId: string,
): Promise<void> {
	await client.remove({
		id: toPlacementId(screenshotId),
		type: PLACEMENT_RESOURCE,
	});
}

export async function removeAllDuoScreenshots(
	client: ApiClient,
	screenshotSetId: string,
): Promise<number> {
	const screenshots = await listDuoScreenshots(
		client,
		toLocalizationId(screenshotSetId),
	);
	for (const screenshot of screenshots) {
		try {
			await removeDuoScreenshot(client, screenshot.id);
		} catch (err) {
			// Somebody else was faster.
			if (!isAscNotFound(err)) throw err;
		}
	}
	return screenshots.length;
}

/**
 * Applies the wanted order. Apple takes the complete list of a group, so a
 * screenshot the caller did not know about (added in App Store Connect since the
 * page was opened) keeps its place at the end instead of failing the request.
 */
export async function reorderDuoScreenshots(
	client: ApiClient,
	screenshotSetId: string,
	screenshotIds: string[],
): Promise<void> {
	const localizationId = toLocalizationId(screenshotSetId);
	const current = (await listDuoScreenshots(client, localizationId)).map(
		(screenshot) => screenshot.id,
	);
	const wanted = [...new Set(screenshotIds)].filter((id) =>
		current.includes(id),
	);

	await orderPlacements(client, await getDuoGroup(client), localizationId, [
		...wanted,
		...current.filter((id) => !wanted.includes(id)),
	]);
}

const toLabel = (file: DuoScreenshotFile) =>
	`iPhone Duo screenshot ${file.fileName}`;

async function uploadLibraryImage(
	client: ApiClient,
	libraryId: string,
	file: DuoScreenshotFile,
): Promise<string> {
	const label = toLabel(file);
	const image = await client.create({
		attributes: {
			category: ASSET_CATEGORY,
			fileName: file.fileName,
			fileSize: file.buffer.length,
		},
		relationships: { assetLibrary: { id: libraryId, type: LIBRARY_RESOURCE } },
		type: IMAGE_RESOURCE,
	});

	try {
		await uploadReservedParts(image, file.buffer, label);
		// No checksum here: library images are verified against `fileSize`, and
		// the resource has no `sourceFileChecksum` attribute.
		await client.update(image, { attributes: { uploaded: true } });
	} catch (err) {
		await discardReservation(client, image, label);
		throw err;
	}

	return image.id;
}

function readImageOutcome(
	attributes: Record<string, unknown> | undefined,
): DeliveryOutcome {
	switch (attributes?.state) {
		case undefined:
		case "AWAITING_UPLOAD":
		case "UPLOAD_COMPLETE":
			return { state: "pending" };
		case "FAILED":
			return { errors: attributes.stateDetails, state: "rejected" };
		default:
			return { state: "complete" };
	}
}

async function placeImages(
	client: ApiClient,
	group: PlacementGroup,
	localizationId: string,
	imageIds: string[],
	added: AddedAssets,
): Promise<void> {
	for (const imageId of imageIds) {
		const request = {
			attributes: {
				placementGroup: group.id,
				placementType: PLACEMENT_TYPE,
			},
			relationships: {
				appStoreVersionLocalization: {
					id: localizationId,
					type: LOCALIZATION_RESOURCE,
				},
				image: { id: imageId, type: IMAGE_RESOURCE },
			},
			type: PLACEMENT_RESOURCE,
		};
		try {
			added.placementIds.push((await client.create(request)).id);
		} catch (err) {
			const id = await findUnconfirmed(
				client,
				localizationId,
				imageId,
				added,
				err,
			);
			// The image of a copy is not ours alone: a second copy of the same
			// language may have placed it.
			if (added.imageIds.includes(imageId)) added.placementIds.push(id);
			else added.unsure.push(id);
		}
	}
}

/**
 * Apple may have placed the image and only failed to say so. Then the placement
 * is on the listing and the call goes on with it: taking everything back would
 * throw away good work, and leaving it unnoticed would double it on a retry.
 */
async function findUnconfirmed(
	client: ApiClient,
	localizationId: string,
	imageId: string,
	added: AddedAssets,
	err: unknown,
): Promise<string> {
	if (!isAscUnconfirmed(err)) throw err;

	let listed: DuoScreenshot[];
	try {
		listed = await listDuoScreenshots(client, localizationId);
	} catch {
		added.unsure.push(imageId);
		throw err;
	}
	const placed = listed
		.filter((screenshot) => screenshot.imageId === imageId)
		.map(({ id }) => toPlacementId(id))
		.find((id) => ![...added.placementIds, ...added.unsure].includes(id));
	if (!placed) throw err;
	return placed;
}

async function orderPlacements(
	client: ApiClient,
	group: PlacementGroup,
	localizationId: string,
	screenshotIds: string[],
): Promise<void> {
	await client.create({
		attributes: { placementGroup: group.id },
		relationships: {
			appStoreVersionLocalization: {
				id: localizationId,
				type: LOCALIZATION_RESOURCE,
			},
			orderedPlacements: screenshotIds.map((id) => ({
				id: toPlacementId(id),
				type: PLACEMENT_RESOURCE,
			})),
		},
		type: ORDERING_RESOURCE,
	});
}
