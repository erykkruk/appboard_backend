ALTER TABLE "listings" ADD COLUMN "leftover_fields" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- "Push to App Store" left the listing drafts behind until now and called it done.
-- It sends them from this version on, but not these: the store may have a newer text.
-- Without video_url: the App Store has no such field, so nobody could compare it.
UPDATE "listings" SET "leftover_fields" = "waiting"."fields"
FROM (
	SELECT "draft"."id", jsonb_agg("text"."field") AS "fields"
	FROM "listings" AS "draft"
	INNER JOIN "apps" ON "apps"."id" = "draft"."app_id"
	INNER JOIN "stores" ON "stores"."id" = "apps"."store_id"
	LEFT JOIN "listings" AS "remote"
		ON "remote"."app_id" = "draft"."app_id"
		AND "remote"."language" = "draft"."language"
		AND "remote"."source" = 'remote'
	CROSS JOIN LATERAL (VALUES
		('fullDesc', "draft"."full_desc", "remote"."full_desc"),
		('keywords', "draft"."keywords", "remote"."keywords"),
		('marketingUrl', "draft"."marketing_url", "remote"."marketing_url"),
		('privacyUrl', "draft"."privacy_url", "remote"."privacy_url"),
		('promoText', "draft"."promo_text", "remote"."promo_text"),
		('shortDesc', "draft"."short_desc", "remote"."short_desc"),
		('supportUrl', "draft"."support_url", "remote"."support_url"),
		('title', "draft"."title", "remote"."title"),
		('whatsNew', "draft"."whats_new", "remote"."whats_new")
	) AS "text" ("field", "draft", "store")
	WHERE "stores"."type" = 'app_store'
		AND "stores"."connection_mode" = 'api'
		AND "draft"."source" = 'draft'
		AND "draft"."is_dirty"
		AND "text"."draft" <> coalesce("text"."store", '')
	GROUP BY "draft"."id"
) AS "waiting"
WHERE "listings"."id" = "waiting"."id";
