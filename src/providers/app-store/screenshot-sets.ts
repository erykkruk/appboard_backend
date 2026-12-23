import type { ApiClient, ApiResource } from "node-app-store-connect-api";
import { IPHONE_DUO_DISPLAY_TYPE } from "./asset-library";

const SCREENSHOT_RESOURCE = "appScreenshots";
/** Apple's maximum for linked screenshots; a set holds 10. */
const MAX_LINKED_SCREENSHOTS = "50";

export interface ScreenshotSet {
	displayType: string;
	id: string;
	/** In store order. */
	screenshots: ApiResource[];
}

/**
 * The screenshot sets of one version localization together with their
 * screenshots, in one request.
 *
 * App Store Connect also shows the iPhone Duo placements as a set of their own.
 * It is left out here: `asset-library.ts` is the one place that reads and
 * writes Duo, or every screenshot would count twice.
 */
export async function readScreenshotSets(
	client: ApiClient,
	localizationId: string,
): Promise<ScreenshotSet[]> {
	const { data, included } = await client.readAll(
		`appStoreVersionLocalizations/${localizationId}/appScreenshotSets`,
		{
			params: {
				include: SCREENSHOT_RESOURCE,
				[`limit[${SCREENSHOT_RESOURCE}]`]: MAX_LINKED_SCREENSHOTS,
			},
		},
	);

	const sets: ScreenshotSet[] = [];
	for (const set of data ?? []) {
		const displayType = (set.attributes.screenshotDisplayType as string) ?? "";
		if (displayType === IPHONE_DUO_DISPLAY_TYPE) continue;

		const links = set.relationships?.[SCREENSHOT_RESOURCE]?.data;
		const linked = Array.isArray(links)
			? links.map(({ id }) => included?.[SCREENSHOT_RESOURCE]?.[id])
			: [undefined];
		// A set must never look emptier than it is: a copy would fill it again.
		const screenshots = linked.every((item) => item !== undefined)
			? linked
			: ((await client.readAll(`appScreenshotSets/${set.id}/appScreenshots`))
					.data ?? []);

		sets.push({ displayType, id: set.id, screenshots });
	}
	return sets;
}
