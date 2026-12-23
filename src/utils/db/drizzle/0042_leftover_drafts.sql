ALTER TABLE "listings" ADD COLUMN "is_leftover" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- "Push to App Store" left the listing drafts behind until now and called it done.
-- It sends them from this version on, but not these: the store may have a newer text.
UPDATE "listings" SET "is_leftover" = true
FROM "apps"
INNER JOIN "stores" ON "stores"."id" = "apps"."store_id"
WHERE "apps"."id" = "listings"."app_id"
	AND "stores"."type" = 'app_store'
	AND "stores"."connection_mode" = 'api'
	AND "listings"."source" = 'draft'
	AND "listings"."is_dirty";
