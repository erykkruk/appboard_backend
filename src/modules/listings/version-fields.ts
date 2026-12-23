/**
 * The App Store text of a language is kept twice: in `listings` and per version
 * in `version_localizations`, which has its own names. Both drafts are compared
 * with their own store row, so whatever one of them sends has to reach the
 * store row of the other.
 */
export const VERSION_FIELDS = {
	fullDesc: "description",
	keywords: "keywords",
	marketingUrl: "marketingUrl",
	promoText: "promotionalText",
	shortDesc: "subtitle",
	supportUrl: "supportUrl",
	title: "title",
	whatsNew: "whatsNew",
} as const;

/** Either name of a field as a version calls it. */
export function toVersionField(field: string): string {
	return (VERSION_FIELDS as Record<string, string>)[field] ?? field;
}
