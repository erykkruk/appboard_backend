import type {
	ApiClient,
	ApiResource,
	CreateOptions,
} from "node-app-store-connect-api";
import sharp from "sharp";
import type { AssetLibraryRefData } from "@/providers/app-store/asset-library";

const UPLOAD_HOST = "https://upload.example.com/";
const CDN_HOST = "https://cdn.example.com/";

export const DUO_GROUP_ID = "IPHONE_DUO_PROFILE";
export const DUO_MAX_COUNT = 10;

/**
 * Cut from the live answer of `GET /v1/appAssetLibraryRefData` (2026-12-22).
 * The iMessage group comes first on purpose: it has the same display class.
 */
export const REF_DATA: AssetLibraryRefData = {
	features: [
		{
			featureId: "CUSTOM_PRODUCT_PAGES",
			placementPolicies: [
				{
					groupLimits: [{ groupIds: [DUO_GROUP_ID], maxCount: 3 }],
					placementType: "APP_SCREENSHOT",
				},
			],
		},
		{
			featureId: "APP_STORE_VERSIONS",
			placementPolicies: [
				{
					groupLimits: [
						{ groupIds: ["IMESSAGE_IPHONE_DUO_PROFILE"], maxCount: 4 },
					],
					placementType: "IMESSAGE_APP_SCREENSHOT",
				},
				{
					groupLimits: [{ groupIds: [DUO_GROUP_ID], maxCount: 3 }],
					placementType: "APP_PREVIEW",
				},
				{
					groupLimits: [
						{
							groupIds: ["IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", DUO_GROUP_ID],
							maxCount: DUO_MAX_COUNT,
						},
					],
					placementType: "APP_SCREENSHOT",
				},
			],
		},
	],
	placementProfileGroups: [
		{
			displayClassId: "IPHONE_DUO",
			placementProfileGroupId: "IMESSAGE_IPHONE_DUO_PROFILE",
			platform: "IMESSAGE_APP_STORE",
		},
		{
			displayClassId: "IPHONE_DYNAMIC_ISLAND_LARGE",
			placementProfileGroupId: "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE",
			platform: "IPHONE_APP_STORE",
		},
		{
			displayClassId: "IPHONE_DUO",
			placementProfileGroupId: DUO_GROUP_ID,
			platform: "IPHONE_APP_STORE",
		},
	],
};

interface FakeOptions {
	appleAppId: string;
	/** Locale -> version localization id. */
	localizations: Record<string, string>;
	refData?: AssetLibraryRefData;
	versionId?: string;
}

interface StoredImage {
	attributes: Record<string, unknown>;
	bytes?: Buffer;
	id: string;
}

/** Everything a test may want to break. A truthy return refuses the request. */
interface Faults {
	create?: (options: CreateOptions) => boolean;
	/** State the library image reports after the commit. */
	imageState?: string;
	/** Refuses the byte upload of the n-th library image (1-based). */
	imageUpload?: number;
	read?: (path: string) => boolean;
}

function appleError(detail: string, status = 409): Error {
	const body = { errors: [{ code: "STATE_ERROR", detail, status }] };
	const error = new Error(JSON.stringify(body));
	(error as Error & { data: unknown }).data = body;
	return error;
}

/**
 * In-memory App Store Connect with the two screenshot models side by side:
 * the older sets and the App Asset Library. It enforces the rules the code
 * relies on (editable groups take complete orderings, a placed image cannot be
 * deleted) so the tests check what ends up on the listing, not call shapes.
 */
export function createFakeAppStoreConnect(options: FakeOptions) {
	const versionId = options.versionId ?? "ver-1";
	const calls: string[] = [];
	const commits: Record<string, unknown>[] = [];
	const faults: Faults = {};
	const images = new Map<string, StoredImage>();
	const placements = new Map<string, { id: string; imageId: string }[]>();
	const sets = new Map<
		string,
		{ displayType: string; id: string; items: StoredImage[] }[]
	>();
	const uploads = new Map<string, Buffer>();
	let sequence = 0;
	const nextId = (prefix: string) => `${prefix}-${++sequence}`;

	const relationId = (options: CreateOptions, name: string): string =>
		(options.relationships?.[name] as { id: string }).id;

	const imageAsset = async (image: StoredImage) => {
		const meta = await sharp(image.bytes).metadata();
		return {
			height: meta.height,
			templateUrl: `${CDN_HOST}${image.id}/{w}x{h}bb.{f}`,
			width: meta.width,
		};
	};

	const reserve = (id: string, attributes: CreateOptions["attributes"]) => ({
		...attributes,
		uploadOperations: [
			{
				length: attributes?.fileSize as number,
				method: "PUT",
				offset: 0,
				requestHeaders: [],
				url: `${UPLOAD_HOST}${id}`,
			},
		],
	});

	const client = {
		create: async (request: CreateOptions) => {
			calls.push(`create ${request.type}`);
			if (faults.create?.(request)) {
				throw appleError(`${request.type} refused`);
			}
			const { attributes, type } = request;
			switch (type) {
				case "appAssetLibraryImages": {
					const id = nextId("img");
					const image = {
						attributes: {
							...reserve(id, attributes),
							state: "AWAITING_UPLOAD",
						},
						id,
						type,
					};
					images.set(id, image);
					return image;
				}
				case "appAssetLibraryPlacements": {
					const localizationId = relationId(
						request,
						"appStoreVersionLocalization",
					);
					const placed = placements.get(localizationId) ?? [];
					if (placed.length >= DUO_MAX_COUNT) throw appleError("group is full");
					const placement = {
						id: nextId("pl"),
						imageId: relationId(request, "image"),
					};
					placements.set(localizationId, [...placed, placement]);
					return { attributes, id: placement.id, type };
				}
				case "appAssetLibraryPlacementOrderingRequests": {
					const localizationId = relationId(
						request,
						"appStoreVersionLocalization",
					);
					const placed = placements.get(localizationId) ?? [];
					const order = (
						request.relationships?.orderedPlacements as { id: string }[]
					).map(({ id }) => id);
					const known = placed.map(({ id }) => id).sort();
					if (JSON.stringify([...order].sort()) !== JSON.stringify(known)) {
						throw appleError("the order must name every placement once");
					}
					placements.set(
						localizationId,
						order.map((id) => placed.find((p) => p.id === id) as never),
					);
					return { attributes, id: nextId("order"), type };
				}
				case "appScreenshotSets": {
					const localizationId = relationId(
						request,
						"appStoreVersionLocalization",
					);
					const set = {
						displayType: attributes?.screenshotDisplayType as string,
						id: nextId("set"),
						items: [],
					};
					sets.set(localizationId, [...(sets.get(localizationId) ?? []), set]);
					return { attributes, id: set.id, type };
				}
				case "appScreenshots": {
					const id = nextId("shot");
					const shot = { attributes: reserve(id, attributes), id, type };
					const setId = relationId(request, "appScreenshotSet");
					findSet(setId).items.push(shot);
					return shot;
				}
				default:
					throw new Error(`Unexpected create ${type}`);
			}
		},
		fetchJson: async (path: string) => {
			calls.push(`get ${path}`);
			if (faults.read?.(path)) throw appleError(`${path} refused`, 500);
			if (path === "appAssetLibraryRefData") {
				return [
					{
						attributes: options.refData ?? REF_DATA,
						id: "1",
						type: "appAssetLibraryRefData",
					},
				];
			}
			if (path === `apps/${options.appleAppId}/assetLibrary`) {
				return {
					attributes: {},
					id: options.appleAppId,
					type: "appAssetLibraries",
				};
			}
			const [type, id] = path.split("/");
			if (type === "appAssetLibraryImages") return images.get(id);
			if (type === "appScreenshots") {
				return { attributes: { assetDeliveryState: { state: "COMPLETE" } } };
			}
			throw new Error(`Unexpected GET ${path}`);
		},
		postJson: async (path: string, body: unknown) => {
			calls.push(`patch ${path}`);
			const setId = path.split("/")[1];
			const set = findSet(setId);
			const order = (body as { data: { id: string }[] }).data;
			set.items = order.map(
				({ id }) => set.items.find((item) => item.id === id) as StoredImage,
			);
		},
		readAll: async (
			path: string,
			request?: { params?: Record<string, string> },
		) => {
			calls.push(`get ${path}`);
			if (faults.read?.(path)) throw appleError(`${path} refused`, 500);
			if (
				path === `appStoreVersions/${versionId}/appStoreVersionLocalizations`
			) {
				return {
					data: Object.entries(options.localizations).map(([locale, id]) => ({
						attributes: { locale },
						id,
						type: "appStoreVersionLocalizations",
					})),
				};
			}
			if (path === `apps/${options.appleAppId}/appStoreVersions`) {
				return {
					data: [
						{
							attributes: {
								appStoreState: "PREPARE_FOR_SUBMISSION",
								platform: "IOS",
							},
							id: versionId,
							type: "appStoreVersions",
						},
					],
				};
			}
			const [type, id, child] = path.split("/");
			if (type === "appScreenshotSets") {
				return { data: findSet(id).items };
			}
			if (child === "appScreenshotSets") {
				return {
					data: (sets.get(id) ?? []).map((set) => ({
						attributes: { screenshotDisplayType: set.displayType },
						id: set.id,
						type: "appScreenshotSets",
					})),
				};
			}
			if (child === "placements") {
				if (request?.params?.["filter[placementGroup]"] !== DUO_GROUP_ID) {
					throw new Error("Placements must be filtered by the Duo group");
				}
				const placed = placements.get(id) ?? [];
				const included: Record<string, unknown> = {};
				for (const { imageId } of placed) {
					included[imageId] = images.get(imageId);
				}
				return {
					data: placed.map((placement) => ({
						attributes: { placementGroup: DUO_GROUP_ID },
						id: placement.id,
						relationships: {
							image: {
								data: { id: placement.imageId, type: "appAssetLibraryImages" },
							},
						},
						type: "appAssetLibraryPlacements",
					})),
					included: { appAssetLibraryImages: included },
				};
			}
			throw new Error(`Unexpected list ${path}`);
		},
		remove: async ({ id, type }: { id: string; type: string }) => {
			calls.push(`delete ${type}/${id}`);
			if (type === "appAssetLibraryPlacements") {
				for (const [localizationId, placed] of placements) {
					placements.set(
						localizationId,
						placed.filter((placement) => placement.id !== id),
					);
				}
				return;
			}
			if (type === "appAssetLibraryImages") {
				if ([...placements.values()].flat().some((p) => p.imageId === id)) {
					throw appleError("ASSET_HAS_PLACEMENTS");
				}
				images.delete(id);
				return;
			}
			for (const set of [...sets.values()].flat()) {
				set.items = set.items.filter((item) => item.id !== id);
			}
		},
		update: async (
			resource: { id: string; type: string },
			{ attributes }: { attributes?: Record<string, unknown> },
		) => {
			calls.push(`commit ${resource.type}/${resource.id}`);
			commits.push(attributes ?? {});
			const target =
				images.get(resource.id) ??
				[...sets.values()]
					.flat()
					.flatMap((set) => set.items)
					.find((item) => item.id === resource.id);
			if (!target) throw new Error(`Unknown resource ${resource.id}`);
			target.bytes = uploads.get(resource.id);
			target.attributes.imageAsset = await imageAsset(target);
			target.attributes.state = faults.imageState ?? "PREPARE_FOR_SUBMISSION";
			return resource as ApiResource;
		},
	};

	function findSet(setId: string) {
		const set = [...sets.values()].flat().find((s) => s.id === setId);
		if (!set) throw appleError(`Unknown set ${setId}`, 404);
		return set;
	}

	/** Pre-signed upload targets and the image CDN. */
	const fetchStub = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = String(input);
		if (url.startsWith(UPLOAD_HOST)) {
			const id = url.slice(UPLOAD_HOST.length);
			calls.push(`put ${id}`);
			const uploaded = [...images.keys()].indexOf(id) + 1;
			if (uploaded > 0 && uploaded === faults.imageUpload) {
				return new Response("refused", { status: 403 });
			}
			uploads.set(id, Buffer.from(init?.body as Uint8Array));
			return new Response("");
		}
		if (url.startsWith(CDN_HOST)) {
			const id = url.slice(CDN_HOST.length).split("/")[0];
			calls.push(`download ${id}`);
			return new Response(new Uint8Array(uploads.get(id) ?? []));
		}
		throw new Error(`Unexpected request to ${url}`);
	};

	return {
		calls,
		client: client as unknown as ApiClient,
		commits,
		/** Names of the Duo images on a language, in store order. */
		duoFiles: (localizationId: string) =>
			(placements.get(localizationId) ?? []).map(
				({ imageId }) => images.get(imageId)?.attributes.fileName,
			),
		faults,
		fetchStub: fetchStub as unknown as typeof fetch,
		images,
		setTypes: (localizationId: string) =>
			(sets.get(localizationId) ?? []).map((set) => set.displayType),
		versionId,
	};
}
