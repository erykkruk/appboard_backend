# AppBoard Backend

## Overview
Backend API for AppBoard — an ASO (App Store Optimization) management tool. Manages store connections, app metadata, and listing optimization.
Admin Panel - /Users/erykkruk/Development/Github/AppBoard/appboard_web
Website - /Users/erykkruk/Development/Github/AppBoard/appboard_website


## Tech Stack

| Category | Technology | Version |
|----------|-----------|---------|
| Runtime | Bun | 1.4.4 (pinned in the Dockerfile; 1.3 loses database queries under parallel load) |
| Framework | Elysia | 1.4.x |
| Database | PostgreSQL | 18 |
| ORM | Drizzle ORM | 0.45.x |
| Validation | ArkType | 2.1.x |
| Linter/Formatter | Biome | 2.3.x |
| Logger | Pino | 10.x |
| Package Manager | bun | - |

## Development Commands

| Command | Description |
|---------|------------|
| `bun run dev` | Start dev server with watch mode |
| `bun run start` | Start production server |
| `bun test` | Run tests |
| `bun run db:up` | Start PostgreSQL container |
| `bun run db:generate` | Generate Drizzle migrations |
| `bunx biome check --write .` | Lint and format all files |

## Directory Structure

```
src/
├── config/
│   ├── index.ts          # ArkType-validated env config
│   └── const.ts          # Shared constants, enums, types
├── modules/
│   ├── pagination/
│   │   └── index.ts      # Pagination Elysia macro
│   └── system/
│       ├── index.ts       # Health endpoint + bootstrap
│       ├── db.service.ts  # Paginated query helper
│       └── pagination.service.ts # Pagination response builder
├── utils/
│   ├── db/
│   │   ├── index.ts       # Drizzle client
│   │   ├── schema.ts      # Database tables
│   │   ├── relations.ts   # Drizzle relations
│   │   ├── migrate.ts     # Migration runner
│   │   └── drizzle/       # Generated SQL migrations
│   ├── errors/
│   │   ├── index.ts       # Error types + buildError()
│   │   └── errorHandler.ts # Global Elysia error handler
│   ├── crypto.ts          # AES-256-GCM encrypt/decrypt
│   ├── helpers.ts         # Shared helper functions
│   └── logger.ts          # Pino logger factory
├── test/
│   ├── setup.ts           # Test setup
│   ├── health.test.ts     # Health endpoint tests
│   ├── crypto.test.ts     # Crypto utility tests
│   └── errors.test.ts     # Error utility tests
└── index.ts               # App entry point
```

## Architecture Pattern

Feature-based modules under `src/modules/`. Each module contains its own controller, service, and types. Shared utilities live in `src/utils/`.

## Module Structure

```
src/modules/{feature}/
├── index.ts              # Elysia controller (routes)
├── {feature}.service.ts  # Business logic
├── {feature}.types.ts    # Feature-specific types
└── {feature}.test.ts     # Feature tests
```

## Naming Conventions

- Files: kebab-case (e.g., `error-handler.ts`) or dot-notation for services (e.g., `db.service.ts`)
- Classes: PascalCase
- Functions: camelCase
- Constants: SCREAMING_SNAKE_CASE
- DB tables: snake_case (handled by Drizzle casing config)

## Error Handling

Use `buildError()` from `@/utils/errors`:
```typescript
import { buildError } from "@/utils/errors";
buildError("notFound", { info: "App not found" });
```

All errors are typed via the `errors` object. Never throw raw errors.

`errorHandler` records failed requests in `error_logs` with the workspace and user of the request; a validation error is stored as request part, field path and expectation, never with a received value. `GET /api/system/logs` returns the caller's workspace on the hosted edition and the whole server when self-hosted.

## Multi-tenancy (Workspace Scoping)

All data is workspace-scoped. Every endpoint MUST operate within the authenticated user's workspace context.

- Auth guard (`src/modules/auth/index.ts`) derives `userId` + `workspaceId` from request
- Every store-scoped endpoint must call `verifyStoreOwnership(storeId, workspaceId!)`
- Every app-scoped endpoint must call `verifyAppOwnership(appId, workspaceId!)` (joins through stores)
- Service methods that query data MUST filter by `workspaceId` — never return cross-workspace results
- Settings use `(workspaceId, key)` unique constraint — same key can exist per workspace
- A setting that holds a secret belongs in `SENSITIVE_KEYS` (`settings.service.ts`): encrypted on save, masked in the list, and `SettingsService.encryptStoredSecrets()` brings stored rows to that form at every start

### Testing workspace context
- ALL tests MUST run authenticated via `authRequest()` from `test/setup.ts` (workspace A)
- Use `authRequestB()` for cross-workspace isolation tests (workspace B)
- `seedTestStore()` accepts optional `workspaceId` (defaults to workspace A)
- When writing new tests: always verify that workspace B cannot access workspace A resources
- Integration tests should cover the full flow: connect → sync → save → publish

## Feature Flags System

Workspace-scoped toggles for 12 modules. Reuses the `settings` table with `FEATURE_` prefix — no new migrations.

- **Definitions**: `src/modules/features/features.const.ts` — `FEATURE_DEFINITIONS`, `ROUTE_FEATURE_MAP`, `matchesPathPattern()`
- **Service**: `src/modules/features/features.service.ts` — `getAll()`, `isEnabled()`, `setAll()` (transactional)
- **Controller**: `src/modules/features/index.ts` — `GET /api/features`, `PATCH /api/features`
- **Guard**: `src/modules/features/features.guard.ts` — scoped `onBeforeHandle` hook returning 403 for disabled features

**Dependency cascade**: `dependsOn` in a definition forces a feature `false` when any dep is `false` (e.g., `MONETIZATION_CHAT` depends on `AI` + `PURCHASES`). Handled in `applyDependencyCascade()`.

**Path matching**: `matchesPathPattern()` uses segment-based subsequence matching — prevents `/api/ai` from matching `/api/ai-chat-history`.

**Registration order** (`src/index.ts`): `featuresController` → `featureGuard` → all other controllers. Guard must run BEFORE protected controllers inside the `/api` group.

## Research Module

Market research for ANY store app (not just connected ones) — port of the standalone aso-tool. `src/modules/research/`, all endpoints `POST /api/research/*` (search, scrape, analyze, keywords, markets, visual, competitors, compare), gated by the `RESEARCH` feature flag.

- **Scraping**: iTunes API via raw fetch (`appstore.client.ts`); Google Play via `google-play-scraper` (`playstore.client.ts`, sort NEWEST = raw `2`). Keep `google-play-scraper` >= 10.1.4: older versions drop the exact-match featured card (Play shows the app whose name matches the query as a large first card in its own section), so a brand keyword read "not ranked" in PL/DE while the app was #1 (0.30.2).
- **IMPORTANT — Apple reviews RSS is dead** (returns 0 entries for every app since mid-2026). `appstoreReviews()` tries RSS first, then falls back to parsing `"$kind":"Review"` objects server-rendered into `https://apps.apple.com/{cc}/app/id{id}?see-all=reviews` (~50 reviews). The amp-api requires a token that is no longer embedded in the page/JS — don't waste time hunting for it.
- **AI** (`research.ai.ts`): OpenRouter with workspace `OPENROUTER_API_KEY` setting (same as ai module); model override via `RESEARCH_MODEL` setting or request body; Polish prompts; responses validated with ArkType; deep mode = map-reduce (chunks of 150, 3 parallel).
- **Heuristics** (`research.heuristics.ts`): keyword-bucket categorization (EN+PL) of negative reviews — works without an AI key, returned with every scrape.
- Caps: keywords ≤15, single-pass analysis ≤300 reviews, Play reviews 250/1500 (deep), compare 120/side, visual ≤6 images.
- **Keyword scoring** (`POST /api/research/keyword-scores`, ≤10 keywords, App Store only): popularity estimate (1-100, regression calibrated against Apple's official searchPopularity1to100 - weights in `keyword-scoring.ts` are calibrated constants, NEVER hand-tune), difficulty (7 weighted sub-scores + backfill/weak-leader/small-result corrections + brand-keyword detection + Top 5/10/20 tiers with monotonicity), opportunity + classification (`sweet-spot`/`hidden-gem`/... kebab ids, frontend renders labels), download estimates (searches x TTR power-law x CVR range, per-country market multipliers). All pure math over one iTunes search per keyword (25 competitors); methodology reimplemented from RespectASO (AGPL) - logic rewritten in TS, do not copy their code verbatim.

## Reviews + Store Ratings

- **Written reviews**: `reviews` table, one row per store review. App Store = ASC `customerReviews` (`include=response`, all territories; `territory` stored as alpha-2 like every other source, older rows may still hold ASC alpha-3 "USA" - the country filter matches both). Google Play API returns only the last 7 days, so the **daily ratings job also runs `syncFromStore` for every API-connected app** (once per day, before the ratings); link-imported (public) apps sync only on import / manual Sync.
- **Scope**: every Reviews endpoint takes `?scope=app|group`. `group` = all members of the app's app group (workspace re-checked), an app in no group falls back to itself. Groups allow one app per platform, so an Android TV / Apple TV record cannot join the phone apps' group.
- **Ratings (star-only included)**: `GET /api/apps/:appId/reviews/ratings` (+ `POST .../ratings/refresh`), module `src/modules/reviews/ratings.*`. Sources: iTunes Lookup per storefront (`averageUserRating`, `userRatingCount`, current-version fields) and the public Google Play page per country (score, ratings, written review count, histogram; Google shows ratings per country). Snapshots in `app_rating_snapshots` (one row per app + country + local day, only countries with ratings), progress in `app_rating_refreshes` (resumable: `doneCountries`, `nextAttemptAt` after a throttle, 30 min).
- **Schedule**: own 60 s tick in `ratings.scheduler.ts` (started from `src/index.ts`, not from tracking `scheduler.service.ts`), from **04:00 Europe/Warsaw**, once per local day. Full sweep of all ~175 storefronts every 7 days (first run included), otherwise only rated countries + tracked markets + review countries + import country. All requests through the shared `breakerPacer` (3.5 s App Store, 1.5 s Play). A Play 404 = not sold there, not a failure.
- **Aggregation** (`ratings.aggregate.ts`, pure): newest snapshot per app+country (drop countries > 8 days behind the app's newest refresh), dedupe by store listing (`storeType + externalId + country`, an iPhone and Apple TV record of one App Store app count once), weighted average computed from raw rows and rounded once. App Store `writtenReviews` = live count of our ASC reviews per country (Apple reports no count); Play = the count the store page shows.

## Keyword Score History + Apple Ads

- **Global score cache (0.25.0)**: `keyword_score_cache` - one row per (keyword, country), shared by EVERY workspace, holding the raw top-25 iTunes search a score is computed from + `scoredAt`. Every scoring path (`ResearchService.keywordScores`: `/research/keyword-scores`, MCP `research_keyword_scores`, audits, auto-research `scoreMarketIdeas`) reads it first and asks the App Store only when the entry is missing or older than 7 days (`KEYWORD_SCORE_CACHE_TTL_DAYS`); body `refresh: true` bypasses it for that batch. The derived numbers (difficulty, tiers, internal popularity) are recomputed from the cached search on read, so a weight change applies at once and hit/miss give identical numbers. NEVER cache app- or workspace-specific parts: own rank (`appstoreId`, live per request) and the Apple Ads popularity source are applied per request on top (`scoreFromSearch`). Scores carry `scoredAt` + `cached`. No seed from old snapshots on purpose: snapshots keep only 10 competitors, scoring needs 25. Retention 60 days (scheduler cleanup).
- **History**: `keyword_score_snapshots` - one row per workspace+keyword+country+day, upserted by every `POST /api/research/keyword-scores` call. The row's `day` is the MEASUREMENT day (`scoredAt` of the cached search, UTC), not the request day: a cached score never shows up as a new trend point. Endpoints: `GET .../history` (latest per pair, no payload), `GET/DELETE .../history/:id`, `GET .../trend`, `GET .../summary` (per-country aggregates: download intervals at current ranks, classification distribution, top opportunities). Retention 90 days (scheduler cleanup).
- **Scheduler** (`tracking/scheduler.service.ts`): rank checks per store from `RANK_CHECK_HOURS_BY_STORE` (`tracking.types.ts`, 0.29.0): App Store 00:00 + 12:00, **Google Play 00:00 only** (two full Play checks a day drew HTTP 429, see "Play rank checks" below); manual checks unchanged. A slot is skipped when the last check finished less than `RANK_CHECK_MIN_GAP_MS_BY_STORE` ago (App Store 6 h, Play 2 h: with 6 h a manual Play check in the evening skipped 00:00 and left a 48 h gap). `/tracking` `schedule.rankCheckHours` follows the app's store, 06:00 auto-research, 07:30 workspace daily summary, **01:00 keyword-score cache refresh** (global, see below), **02:00 Apple dataset sync** (no-op outside Monday rollovers).
- **Nightly score refresh = global cache refresh** (`tracking/score-refresh.service.ts`, 0.25.0): collects tracked (keyword, country) pairs of ALL rank-tracking apps in ALL workspaces, dedupes them, and asks the App Store (one competitor search per pair, through the shared throttle + breaker) only for pairs whose cache entry is missing or older than 6 days, oldest first, a slice of `max(50, ceil(pairs / 7))` per night. Progress lives in `keyword_score_refresh_runs` (one row per local day): a run a restart cut off is `running` with nobody owning it and resumes on the next tick of the same day (window 01:00-24:00) with the rest of its slice; `completed`/`failed` rows end the day. Afterwards `fillWorkspaceSnapshots` gives every workspace a snapshot of each tracked pair's newest cached measurement it lacks (no store traffic; appRank = newest App Store position from `rank_snapshots`, i.e. the 00:00 rank check, top 50 - the refresh no longer runs top-200 rank searches). `app_tracking_config.last_score_refresh_at` is no longer written.
- **Apple Ads** (`src/modules/apple-ads/`, flaga RESEARCH, prefix `/api/apple-ads`): oficjalna popularity z Apple Ads Platform API v1. Credentials per workspace w `settings` (APPLE_ADS_* - private key encrypted); wazne: popularity endpoint to DATASET (top ~500 terms per genre per tydzien Sun-Sat), nie lookup - sync do `apple_top_terms` + `apple_dataset_weeks` (kwarantanna: tydzien aktywowany dopiero po walidacji; retention 26 tygodni). Scoring robi dual-source: `POPULARITY_SOURCE` setting (internal|apple); przy "apple" wartosc oficjalna gdy term jest w datasecie, inaczej estymata z capem = floor kategorii - 1 (`inferAppleGenre` glosuje po konkurentach). `KeywordScore.popularity` = wartosc EFEKTYWNA; `internalPopularity`/`applePopularity`/`popularitySource`/`popularityFallback` niosa szczegoly. Impression share per apka: `apple_impression_shares` (sync on demand).
- **Resilience**: `appstoreKeywordSearch` ma SSR fallback (serialized-server-data + Lookup API, identyczny ksztalt), `appstoreKeywordRank` skanuje top 200 z fallbackiem SSR; batch scoring pacing adaptacyjny 300ms->3s.
- **Kalibracja**: `scripts/estimator-study.ts` - refit wag estymatora na oficjalnych danych (print-only; wagi w `keyword-scoring.ts` aktualizowac tylko gdy holdout lepszy). `popularitySignalComponents()` to JEDYNY feature extractor - dzielony przez produkcje i study.

## Public ASO Check-up (free tool ingest)

- **Silnik scoringu jest browser-safe**: `scoring-types.ts` (zero importow) + `keyword-scoring.ts` (importuje TYLKO type-only z scoring-types). Panel (appboard_web) kopiuje oba pliki przez `scripts/sync-aso-engine.sh` i liczy darmowy raport W PRZEGLADARCE uzytkownika (iTunes odpytywany z IP odwiedzajacego - zero calli Apple z naszego backendu dla anonimow). Test `public-reports.test.ts` pilnuje tej granicy - nie dodawaj importow do tych plikow.
- **Ingest**: `POST /api/public/aso-reports` (PRE-auth-guard, jak feedback; rate limit 100/h/IP - jeden check-up "all markets" wysyla obserwacje per storefront, IP tylko jako sha256). Tabele `public_aso_reports` + `public_keyword_observations` - crowd data, source="web_client", NIEZAUFANE (walidacja zakresow na wejsciu) i trzymane OSOBNO od danych workspace'ow. To rosnaca baza keyword->score per kraj/dzien.
- **Udostepnianie raportu** (od 0.17.0): przegladarka po skonczonym check-upie wysyla CALY snapshot raportu do `POST /api/public/aso-reports/share` (`{ tool, store, country: "all"|cc, trackId?, appName?, payload: { version, ... } }`, limit 4 MB, 20/h/IP) i dostaje `{ id }`; `GET /api/public/aso-reports/share/:id` (300/h/IP, cache 5 min) oddaje snapshot + metadane (bez ipHash). Tabela `public_report_shares`, retencja 365 dni (`PublicReportsService.cleanupShares` w sprzataniu schedulera). Payload jest formatem panelu (`src/lib/aso-check/share.ts`), backend sprawdza tylko koperte - panel renderuje go WYLACZNIE przez `sanitizeSharedReport` (URL-e obrazkow i linkow z allowlisty hostow, CTA przepisane na sign-up), bo to tresc od anonimow serwowana pod app.appboard.dev/aso-check/r/<id>.
- **Wszystkie rynki w darmowym check-upie** (0.17.0): panel iteruje po `KEYWORD_COUNTRIES` (30 storefrontow) w przegladarce; dla Play limity proxy to 100 lookupow i 500 keyword-calli/h/IP (cache per keyword+kraj na dobe zostaje).

## Link-first import (public connection mode)

Apps can be added from a public store link WITHOUT API credentials - integration is an optional add-on for publishing.

- `POST /api/stores/import` (body: `{ url }` or `{ platform, externalId, country? }`) parses the link (`stores/store-url.ts`, reuses research `parseStoreUrl`), validates the app exists publicly, creates/reuses ONE credential-less store per (workspace, type) with `stores.connectionMode = "public"` (`credentials = NULL`, status "connected"), inserts the app row and syncs the public listing + screenshots immediately. Import country pinned in `apps.rawData.publicCountry`.
- **Providers**: `src/providers/public/` - `PublicAppStoreProvider` (iTunes lookup + review RSS/web fallback) and `PublicGooglePlayProvider` (google-play-scraper). Reads are wired (listings, assets, reviews, categories); EVERY write raises typed **403 `INTEGRATION_REQUIRED`** - the panel renders a "connect your store API" CTA off that code. Never a silent no-op.
- **Single choke point**: `resolveProviderForStore/ForApp` (`stores/provider-resolver.ts`) replaces the old `decryptCredentials + createProvider` pattern in services. Do NOT construct providers by hand in services - always go through the resolver.
- `storeCapabilityGuard` additionally blocks publishing/purchases MUTATIONS (non-GET) for public apps with 403 INTEGRATION_REQUIRED; GETs stay open (cached/local data). Reviews are not blocked there - public review sync genuinely works, only reply fails at the provider.
- **Upgrade path**: connecting a real API store re-binds imported apps by `externalId` (App Store externalId == iTunes trackId; Play == packageName), so drafts/history/tracked keywords survive; `syncApps` then deletes emptied public connections.
- `GET /stores` and `GET /apps` expose `connectionMode` ("api" | "public") for the panel.
- **Reviews at import**: `importApp` also runs `ReviewsService.syncFromStore` (detached in production, awaited under `NODE_ENV === "test"` so the stubbed fetch covers it) - the Reviews screen reads only the `reviews` table, and a fresh import must not open on "No reviews synced yet".
- **Auto research on import**: every import fires a background deep research run (`ResearchRunsService.runForApp` with `autoKeywords: true` - full review scrape, pricing/IAP meta, top-50 positions for keywords derived from title+genre via `mainKeywordCandidates`; AI analysis best-effort). Skipped when `NODE_ENV === "test"` (would outlive stubbed fetch and hit real stores).

## App audit + fix queue (`src/modules/audit/`)

- **Engine = `src/modules/research/listing-audit.ts`** (browser-safe: only type imports from `scoring-types`, synced to the panel by `scripts/sync-aso-engine.sh` together with `keyword-scoring.ts` and `listing-suggestions.ts`; the boundary test in `public-reports.test.ts` guards all three). Rules produce `AuditIssue { actionable }`: `actionable: false` = context the panel must NOT render with a button (few ratings, stale update, ranks-only-brand). Measuring runs on every scored keyword; RECOMMENDING (title-upgrade, missing-winnable-terms) only on `options.recommendable` = own-listing candidates + rivals from the app's own genre (`inGenre`). Never let a cross-category term become advice.
- Keyword candidates: own title/description (multilingual stopword list - Polish/German/French/Spanish fillers included on purpose, "nie"/"nikt" used to become "keywords") + a second pass over rival titles (`extractCompetitorCandidates`). Brand token never counts as a ranking win (`isBrandKeyword`).
- `GET /apps/:id/audit` is **cache-first**: table `app_audits` (unique appId+country, `report` NULL while measuring). A read returns instantly with `status: "measuring" | "ready" | "failed" | "not-in-store"`; the real computation (~1 min of live iTunes calls) runs detached. **A stored report is never re-measured because a page opened**: work starts only when there is no report, when the last run died (`RUN_TIMEOUT_MS`) or failed more than an hour ago, or on `?refresh=true` (the panel's Re-check). Freshness is the scheduler's job: `AuditService.refreshAll()` every Monday 03:00 local (`isAuditRefreshDue`). A run that fails before any report exists is answered as `status: "failed"` with `error` = `app_audits.last_error` (the store client's message) and is retried on read only after an hour or on Re-check - never shown as "measuring". Never make this endpoint blocking again - the socket died at 29 s. Store score comes from the LIVE listing in the audited market's language (`appstoreMeta(id, country, iso)`), draft score from the same rules over the draft row.
- **Google Play apps get a text-only audit** (`computePlayAudit`): store text via `playstoreMeta` (`AuditService.playMeta` is the test seam), `buildAudit(app, [], { keywordsUnavailable: true })` drops every keyword rule (`KEYWORD_RULE_IDS`) because there is no difficulty data for Play; the report says `keywordsSupported: false` and the panel hides the keyword table instead of showing "you rank for nothing".
- **AI review of the audit** (`audit-ai.service.ts`): after the deterministic report, when the workspace has a working OpenRouter key, `AuditAiService.analyze` asks the model chosen for research in Settings (`AI_MODEL_RESEARCH`) for a summary, up to 4 priorities and rewrites (title/subtitle/keywords/opening, store limits enforced after the fact, only recommendable keywords). Stored in `report.ai`; a failure logs and leaves `ai: null`. The numbers never depend on the model.
- `GET /api/ai/models` returns OpenRouter's live text-model catalog (cached 6 h, `:batch` and non-text models dropped) so the Settings picker offers what exists today; `AIService.complete()` is the public completion entry point for features outside the AI module.
- `GET /apps/:id/audit/suggestions` - deterministic before/after proposals (title, subtitle, keyword field) from `listing-suggestions.ts`; accepting is the ordinary `PUT /apps/:id/listings/:language`. The report carries `language` = audited market language so Polish proposals never land on `en-US`.

## Public import: every language, real facts

- `PublicAppStoreProvider.fetchListings` fetches one listing per language in `languageCodesISO2A` via the Lookup `l=` param (`APP_STORE_LOCALES` map in `appstore.client.ts`); a language whose text equals the default is a fallback, not a localization, and is skipped. `fetchAssets(appId, language)` returns that language's screenshots, upgraded from the 320x480 thumbnail to the full-size CDN box (`fullSizeStoreImage`, verified: `1284x2778bb` returns the original, never upscaled). Assets sync reconciles for public connections (rows the store no longer serves are deleted).
- Reviews: `appstoreReviews` MERGES the RSS feed and the store web page (both partial) and dedupes on content; the public provider reads every storefront implied by the app's languages (cap 8) and stamps `territory`. Ratings without text are not exposed by Apple anywhere.
- `apps.rawData.storeFacts` (`{ rating, ratingsCount, version, updatedAt, releaseNotes }`) is written at import, by `syncApps`, and refreshed on every public review sync; `GET /apps/:id/reviews/stats` returns `storeRating` / `storeRatingsCount` next to the text-review average - they are different numbers and the panel shows both.
- Local apps: `POST /apps { name, platform }` creates an app that is in no store (`rawData.notInStore = true`, `externalId = local-<uuid>` so a later real connection can never mis-bind it). The audit answers `not-in-store` immediately; every store write stays a typed 403.

## AI prompts (single source)

`src/modules/ai/ai.prompts.ts` is the only place listing-copy prompts live: `buildListingSystemPrompt(field, mode, platform)` composes role + shared principles + the store's indexing facts + the field's rules + output rules. The runtime fallback in `resolvePrompt` (after per-app and per-workspace overrides) and the Settings "defaults" (`getAllDefaultPrompts`, native store per field) are the same text - the old duplicate `buildSystemPrompt` in `ai.service.ts` is gone. House rules baked into every prompt: no competitor or third-party names in metadata (Apple 2.3.7 / Play metadata policy), no promotional words, no emoji or typographic characters, never invent facts, count characters and cut words to fit. Keyword research (`suggestKeywords`), review replies (`draftReply`, 350-character Play limit, no incentives for ratings), localization (`translateLocalization`, `translate`), category choice and the audit review (`audit-ai.service.ts`) follow the same rules. `ai-prompts.test.ts` guards limits, policy lines and the absence of typographic characters in every prompt source file (`ai.service.ts`, `monetization.prompts.ts`, `audit-ai.service.ts`, `research.ai.ts` included).

Decisions baked into the prompts (2026-09-07 refactor, backend 0.16.3): `fieldLimit(field, platform)` is the only limit table (Play release notes 500, everything else as before) and every prompt states a limit once; the user prompt of `generateListingField` carries the current title/subtitle/keyword field of that language (draft, else remote) so the App Store once-per-word rule is checkable, and says "Current listing: unknown" instead of inviting invention; Play overrides for the description are read under `fullDescription` (`settingsField`); `generateReleaseNotes` runs in generate mode with the change list as a brief (and accepts `language`/`platform`); `suggestKeywords` returns `keywords` without the `competitors` cluster (rival names come back as `trackingOnly`, for rank tracking only) and errors on non-JSON instead of comma-splitting prose; `suggestCategory` offers `GOOGLE_PLAY_CATEGORIES` on Play (no secondary there) and rejects ids the store does not have; `stripEmoji` keeps line structure and maps typographic dashes/quotes/ellipsis to ASCII; the audit review writes summary and priorities in English and the rewrites in the listing language, treats the Play "subtitle" slot as the 80-character short description and forces `keywords: null` there.

## AI key resolution

`AIService.resolveApiKey`: the workspace's `OPENROUTER_API_KEY` setting first; the env `OPENROUTER_API_KEY` (instance key) only when `DEPLOYMENT_MODE !== "cloud"`. On the cloud deployment every workspace is a separate customer and the instance key must never pay for them - `GET /api/ai/status` reports `configured: false` there until the workspace adds its own key. Last OpenRouter failure per workspace lives in `ai-errors.ts` and is cleared when a new key is saved.

## Tracker board (`GET /apps/:id/tracking/board`)

One call behind the whole tracker view for a single market - the panel cannot line up three separate responses per keyword without guessing. `TrackingBoardService.getBoard` (`tracking/board.service.ts`) joins, per (keyword, country): position + previous + delta + best (from `rank_snapshots`), the latest daily score with its difficulty delta (from `keyword_score_snapshots`, workspace-scoped), the leader of the phrase (`payload.competitors[0]`, fetched ONLY for each keyword's newest day - carrying every payload would be tens of MB), rank and difficulty sparkline series (last 30 points), and which indexed listing fields already carry the term.

- **Runs** are `rank_snapshots` grouped by UTC day (same day key the score snapshots use); two checks a day means the later one wins the day. Per run: measured / ranked / top10 / average difficulty.
- **Movement** compares the two most recent run days. `entered` and `dropped` are their own kinds - turning "outside the scan" into a number would invent a position nobody measured.
- **`metadataGap`** = terms our own title / subtitle / keyword field targets while the store does not rank us; **`metadataUntracked`** = keyword-field terms with no tracking at all (candidates, not gaps). Metadata is the text recorded with the market's newest measurement (`rank_snapshots.listing_version_id` -> `listing_versions`: live version, market language from `marketListingLanguage`); only without one the LIVE synced listing of the market's language (`source = "remote"` first). A draft nobody can search for cannot explain a ranking. Never use `langFor` (Play scraper map, 7 countries, everything else `en`) for a market's listing language: until 0.30.3 it made cz/hu/tr boards read the English listing and `metadataFields` empty.
- Keywords that were measured but are no longer tracked stay on the board - dropping them would erase their history. Horizon: 180 days.

## Downloads per keyword (`GET /apps/:id/tracking/keyword-downloads?country=`, 0.30.0)

`KeywordDownloadsService.forMarket` (`tracking/keyword-downloads.service.ts`) answers per tracked keyword of one market how many downloads it brings. Two sources, never mixed:
- **Google Play = real numbers**: `StorePerformanceService.report(..., { months: 2 })` (its own 6 h cache entry; the Store performance page asks for 6 months, a different key), months[0] = month to date, months[1] = latest full month. Keywords match Play search terms after `normalizeSearchTerm` (lowercase, accents dropped incl. hand-folded letters NFD cannot split like `ł`/`ß`, whitespace collapsed); spellings that fold together are summed; Play placeholders ("Other", "No search terms specified") never count. Play's traffic-source file has no country column, so the numbers are app-wide (`scope: "all_countries"`) on every market's board; a keyword missing from the top 50 terms Play reports is `null`, never 0. Header total = "Google Play search" traffic source acquisitions. TV-only packages: `tvOnly`, Play reports their traffic as "Other". Bucket problems pass through as `play.status` + `message`.
- **App Store = estimate, not Apple data**: `estimatedDailyDownloadsAt(payload.downloads, latestPosition)` (`research/download-estimate.ts`) - the same helper the keyword score summary uses, so both read one curve (searches x TTR x CVR range). Position = newest rank snapshot; past position 20 the curve gives 0 (`beyondModel`); no score or no rank = `estimate: null`. Returned per day (model unit) and per month (x `ESTIMATE_DAYS_PER_MONTH` = 30). Apple Ads has no keyword-level installs in AppBoard (only impression share), so nothing is taken from it.

## Devices (Apple TV / Android TV) + rank checks at scale (0.19.0)

- **`apps.devices`** (jsonb, default `["phone"]`, values `APP_DEVICES` = phone | tablet | tv) sits NEXT TO `platform`, which stays `ios | android` (store family) because every listing/publishing/AI path, the panel and `appboard_mobile` key off it. Never add platform values like `tvos`. Apple TV = a device of the iOS App Store record; an Android TV build = its own Play package with `devices: ["tv"]`. Set via `PATCH /apps/:appId { devices }`, `POST /apps`, or `POST /stores/import { ..., devices }` (re-import of an existing app with devices updates them). Store sync only ADDS devices it detects (ASC `appStoreVersions.platform` TV_OS -> tv, IOS -> phone), never drops what the user set.
- **Honesty rule** (`tracking/rank-support.ts`): Apple has no public tvOS search, so a tvOS-only App Store record is NOT rank-trackable (`POST /tracking/check` -> 422 `data.code = RANK_TRACKING_UNSUPPORTED`, scheduler skips it, markets say `rankTracking.supported: false`). iOS + tv is measured in iPhone search; Android TV packages in Play web search.
- **Rank lookups** (`tracking/rank-lookup.ts`): one process-wide `StoreThrottle` per store (App Store 3.5 s, Play 1.5 s between lookups, shared by every concurrent run), retries 403/429/5xx/network, max 4 attempts. 403/429 ("too fast") halve that store's rate (gap x2, capped at 4x base) and pause the whole store 5 min (or Retry-After); 20 consecutive successes undo one halving, never faster than base. 5xx/network back off 10 s -> 60 s without slowing the store. `ResearchService.positionFor` and `appstoreSearchPosition` now THROW on a refused search (null = answered, not ranked). **A failed lookup never writes a NULL `rank_snapshots` row** - it is counted on the run (`failed`, `failures[]`, capped 200) and logged.
- **Background jobs** (`tracking/rank-check.jobs.ts`, table `rank_check_runs`): `POST /tracking/check` -> 202 `{ run, alreadyRunning }`; poll `GET /tracking/check` (latest) or `/tracking/check/:runId`. In-process map = one run per app (scheduler slot or a second click returns the running job). A `running` row no job owns (restart) is reported as `interrupted`. The scheduler starts rank checks detached (awaiting a 40-min run used to block the 01:00/02:00/09:00 slots); the digest email goes out in `onComplete`. `/tracking/summary` starts the first check in the background and returns `rankCheck` instead of blocking. Tests: `configureRankLookup({ sleep: async () => {}, spacingMs: { appstore: 0, playstore: 0 } })` + `RankCheckJobs.waitFor(appId)`.
- **Per-market view**: `GET /tracking/markets` (per country tracked / measured / ranked / top10 / top50 / median / avg / best, improved / declined / entered / dropped vs each keyword's previous measurement, `failedLastRun`, `lastCheckedAt`; totals over all keywords; `lastRun`; `rankTracking`). Drill-down = the existing board. Bulk add: `POST /tracking/keywords/bulk { items: [{ country, keywords[] }] }` (<= 250 markets x 100 keywords) never fails on the 20-per-market cap: per market `added / skipped / rejected`.
- **Market history** (0.27.0): `GET /tracking/markets/history?days=` (1-180, default 90; MCP `tracking_get_markets_history`) feeds the sparklines of the dashboard market table. `TrackingMarketsHistoryService` (`tracking/markets-history.service.ts`) is ONE grouped query: per (country, local day in `SCHEDULER_TZ`) every currently tracked keyword at its last measurement on or before that day (same rule as the live table, so the last point equals `/tracking/markets`), ranked / top10 / top50 / median without app-name keywords (brand list decided in TS by `isBrandKeyword`), `tracked` counts a keyword from min(added day, first measurement) because imported history predates `createdAt`. Days with no measurement in a market are omitted (gap, not a flat line). Drizzle renders aliased CTE fields without the table name, so every alias in that query is unique. Prod cost 2026-11-04: ~150 ms for Buzzin (2041 keywords, 63 markets), no extra index.
- **Circuit breaker** (`StoreBreaker` in `rank-lookup.ts`): a rank check or score refresh stops after 8 failed lookups in a row, after 30 min without any store answer (requests do not wait for a slot past that deadline), or at 4 h run time. The run ends `failed` with error `Store throttled: ...` / `Run time limit reached` (code `STORE_THROTTLED`); unchecked keywords get no snapshot. Retry-After is honoured up to the 5 min pause for rank lookups (`parseRetryAfterMs(h, maxMs)`, default cap 60 s elsewhere).
- **Summary first check**: restarted when the latest run is not running, measured 0 and ended over 30 min ago (`shouldStartFirstCheck`), and only while the app has no positions.
- **Play rank checks (0.29.0)**, after Play answered HTTP 429 at the 12:00 slot of 2026-11-04 (Buzzin: phone + Android TV, 2041 keywords x 63 markets each, ~4,080 lookups a slot): (1) **one Play search serves every Play app**: the default fetcher hands the ordered package ids of each Play answer (top 50, ids only) to `PlaySearchCache` (`tracking/play-search-cache.ts`, process-wide, all workspaces, key = language + country + keyword, TTL `PLAY_SEARCH_REUSE_TTL_MS` 6 h, cap 20,000). **Scheduled** runs read it (`lookupRank(..., { reuseSearch: true })`): a hit costs no request, no throttle slot and is NOT a store answer for the breaker (it never resets the failure streak or the stall clock); manual / summary checks always ask Play. Snapshot `createdAt` stays the run time. Buzzin: ~2,058 distinct pairs a day instead of ~8,160 lookups. (2) **Oldest first** was already there (`orderLeastRecentlyMeasured`: never measured, then oldest snapshot), and a breaker-stopped run writes no snapshot for the rest, so the next run starts with exactly the keywords it missed. (3) **Deferred runs**: when a run's turn in the per-store queue comes while `StoreThrottle.deferredReason()` says the store is blocked (the run ahead of it was stopped by throttle answers), it ends before any store request (no listing-version call either) with `status: "interrupted"` and an error starting with `Deferred:` (code `STORE_DEFERRED`), never `failed` with 0 checked. The web shows it as "stopped early" with that text.
- **Play priority + catch-up slot (0.30.1)**, after the 00:00 slot of 2026-11-05 measured 1,194 of 2,046 Buzzin phone keywords before Play answered 429 (brand "buzzin" was in the unmeasured tail, the Android TV run was deferred): (1) `orderForRankCheck` puts brand keywords (`isBrandKeyword` with the app name) and starred keywords first, each group oldest first, then the rest oldest first; (2) Play spacing 1.5 s -> 3 s; (3) Play has a second slot at 03:00 (`RANK_CHECK_HOURS_BY_STORE.playstore = [0, 3]`): scheduled Play runs skip keywords measured in the last `RANK_CHECK_FRESH_MS_BY_STORE.playstore` (6 h, `skipRecentlyMeasured`), so 03:00 only measures what 00:00 missed, and a run with nothing left asks the store nothing (no listing-version calls) and sends no digest. Manual checks and the App Store measure everything as before.
- **Latest positions**: `TrackingService.getLatestMeasurements` (LATERAL ... LIMIT 2 per tracked keyword, index `rank_snapshots_latest_idx`, migration 0035) feeds summary, digest, `/tracking` positions and `/markets`; snapshots of untracked keywords are no longer listed. Never go back to "newest N rows of the app".
- **Keyword-score refresh (01:00)** sends its searches through `breakerPacer("appstore", breaker)` (`ResearchService.fetchKeywordSearch` with `pace`), so they share the rank-check throttle, retry policy and circuit breaker and use `appstoreKeywordSearchStrict` (no SSR/lookup fallback around the throttle). It runs detached from the scheduler tick (1 iTunes call per stale deduped pair; Buzzin ~1920 pairs = ~275 calls, ~16 min a night). Paced `keywordScores` callers (auto-research) still use `appstoreKeywordRankStrict` (top 200, throws on refusal) for the own rank.
- **ASC versions**: an App Store record with Apple TV lists TV_OS versions in `apps/{id}/appStoreVersions`. Every listing/publishing read goes through `iosListingVersions()` (IOS only when any IOS exists, list unchanged otherwise). Never index `appStoreVersions[0]` directly. `app_versions` rows synced before 0.19.0 may still include a TV_OS version (no platform column; not deleted).

## Daily summary email (`src/modules/daily-summary/`, 0.23.0)

- One morning email per workspace (07:30 local, `DEFAULT_SCHEDULER_TZ`) covering every app with rank tracking OR auto-research on: tracked / ranked / top 10 WITHOUT the app name (`totals.earned*` from `TrackingMarketsService.getMarkets`), top 5 gains and drops (brand terms excluded), starred keywords, top 3 markets, latest scheduled research run + the ideas it scored. Builder is pure (`daily-summary.builder.ts`, fixture in `src/test/fixtures/daily-summary.fixture.ts`) and maps typographic characters to ASCII (`asciiText`) because AI summaries can carry them.
- Setting = table `workspace_daily_summary` (one row per workspace, no row = off). `GET/PATCH /api/tracking/daily-summary`, `POST /api/tracking/daily-summary/test` (5/h, does not touch the daily guard, 503 `MAIL_UNAVAILABLE` without SMTP). Under `/tracking` on purpose: the RESEARCH flag gates it. MCP: `daily_summary_get/update/send_test`.
- **While enabled, `sendRankDigest` and `sendAutoResearchReport` return without mailing** (replaced, not doubled). Disabled or no row = exactly the old per-app emails. Never drop that check.
- Recipient: setting email, else the first per-app `notifyEmail` of the workspace, else the owner.
- **Once a day**: `claimDay` is one conditional UPDATE of `last_sent_on` (local YYYY-MM-DD) before sending, so restarts, overlapping ticks or a second instance never send twice; a failed send is not retried that day. Due window 07:30-12:00; until 09:30 it waits while an app of the workspace is still in a rank check, research or score refresh (`isAppBusy` in the scheduler).
- Every scheduled auto-research records an `auto_research_completed` app event (`{ runId, country, markets, scored, topIdeas }`); the summary reads it for the "N ideas scored, best by opportunity" line. Runs before 0.23.0 have no event and show without that line.
- Report mails go through `reportMail` (`tracking/report-mail.ts`), the test seam for "what would have been mailed". Links use `PANEL_URL` (default https://app.appboard.dev).

## Audit history (`GET /apps/:id/audit/history`)

`app_audits` only ever holds the latest report, so every successful audit also records an `audit_scored` app event (`{ country, storeScore, draftScore, issues }`). `AuditService.history` reads those into an oldest-first score timeline plus the listing edits made since the PREVIOUS measurement (`since`), which is the window that explains the last move. `audit_scored` is deliberately NOT in `CHART_EVENT_TYPES`: measuring a listing does not change it. There is no backfill - the series starts at the first run recorded after this shipped.

## Store performance (Google Play bulk reports, 0.22.0)

`src/modules/store-performance/`, `GET /apps/:appId/store-performance?months=1..12&refresh=true` (RESEARCH flag), MCP tool `store_performance_get`.

- **Source**: the Play Console bulk-report bucket of the developer account (`pubsite_prod_...`), stored per Play connection in `stores.play_reports_bucket` (migration 0037, nullable). Set with `PATCH /stores/:storeId/play-reports-bucket { bucket }` (accepts the bare name, `gs://...` URI or a Cloud Console URL; `normalizePlayReportsBucket` rejects anything that is not a bucket name, null/"" clears). Play exposes no API that returns the bucket id.
- **Auth**: the connection's own service account key, `devstorage.read_only` scope (`googleAccessToken` in `play-reports.storage.ts`). The account needs the Play Console ACCOUNT permission "View app information and download bulk reports (read-only)". Verified 2026-11-04: Cloud Storage answers 403 `storage.objects.list` denied when it is missing.
- **Files**: `stats/store_performance/store_performance_<pkg>_<YYYYMM>_traffic_source.csv` and `_country.csv`, `stats/installs/installs_<pkg>_<YYYYMM>_overview.csv`. UTF-16LE with BOM. `total_store_performance_*` is a different file with other columns - never read it as traffic (names are built exactly, not prefix-matched). Country header is "Country / region" and has an "Other" row. The service LISTS the two prefixes first (one call surfaces 403/404 for the whole bucket) and downloads only files that exist.
- **Placeholders**: "Other" / "No search terms specified" / empty in the search term column are totals, not keywords (`searchTermPlaceholders`); "Other" / "No UTM source specified" / "No UTM campaign specified" are not campaigns. Conversion = summed acquisitions / summed visitors (never average Play's per-row rate). Android TV packages: everything is "Other", no terms (`tvOnly`).
- **Errors are states, not HTTP errors**: `status` = ok | bucket_missing | integration_required (link import or demo connection) | access_denied (401/403) | bucket_not_found | credentials_invalid | error, always with a `message` that says how to fix it. iOS = `{ supported: false }`.
- **Cache**: in memory, 6 h per (store, bucket, package, months), successes only; `refresh=true` and a bucket change drop it. Store id is in the key so another workspace pasting the same bucket never reads our cached numbers.

## App events + reminders (`src/modules/tracking/`)

- `app_events` (`AppEventsService.record`, never throws) marks version created/submitted and listing published; `GET /apps/:id/tracking/history` merges them with `listing_history` into chart annotations (`CHART_EVENT_TYPES` only - reminder events are housekeeping).
- `DraftReminderService` (scheduler, 09:00 local): a dirty draft older than 3 days + `notifyEmail` on the tracking config -> one email per app per 7 days, cooldown tracked by the `draft_reminder_sent` event. `canPublish` (store `connectionMode === "api"`) picks the copy: API stores are told to push, everyone else to paste into the store console and press "I pasted it into the store" (`POST /listings/mark-published`).

## Rank positions per store version (0.28.0)

Every rank snapshot remembers which store listing was live when it was measured, so "with version X (and its title / subtitle / keywords) keyword K in country C was at N" is a query, not a guess.

- **Table `listing_versions`** (migration 0038): one row per (app, listing language) per distinct state = store version + the ranking text (title, subtitle / Play short description, iOS keyword field), with a sha256 `fingerprint`. A new row only when the state differs from the NEWEST row of that (app, language), so A -> B -> A is three rows and each row is one contiguous period (`firstSeenAt` .. `lastSeenAt`). `language` NULL = no listing fits the market. `rank_snapshots.listing_version_id` (nullable, `ON DELETE SET NULL`) points at it; NULL = unknown.
- **Recording** (`ListingVersionService.recordForRun`, start of every rank check): one public store call per run for the live version (iTunes Lookup `version` + `currentVersionReleaseDate`; Play page `version` + `updated`, "Varies with device" = unknown) through the rank-check throttle (`StorePacer`), asked in the default country (`us`) first and in up to `VERSION_LOOKUP_COUNTRIES` (3) storefronts of the run: a storefront without the app answers "not found" (App Store Andorra `ad`, which sorts first), and asking only the first country left every Buzzin iOS measurement from 2026-11-06 to 0.30.3 as `unknown`. Backfill reads history from `us` for the same reason. Text comes from AppBoard's synced data, no extra store calls: iOS = the `version_localizations` of the live version string; when that version is not synced yet, the newest synced version BELOW it (`syncedVersionAtOrBefore`, numeric compare; never a newer one, that is a draft or in review), and only when nothing at or below it is synced, the `listings` table. Reason: `listings` keeps whatever the last listing sync wrote (Buzzin 2026-11-27: text from 14.10 and 6 of 40 languages), while every release the team ships without opening publishing has no `app_versions` row. History rebuilds (`versionKeywordsOnly`) never borrow another version's keywords. Play = synced `listings` (`remote`). Country -> listing language: `marketListingLanguage` (regional variant first: en-GB in gb, es-419 for Latin America on Play, zh-Hant in tw; `EXTRA_MARKET_LANGUAGE` covers the markets the audit map skips - never treat a country code as a language code, ar = Argentina, ca = Canada). A failed version lookup never fails the run: the state is recorded with version NULL.
- **Text is as fresh as the last sync.** There is no scheduled listing sync, so a release whose text AppBoard has not synced yet is recorded with the previous text and gets a new state once synced. ASC title/subtitle in `version_localizations` are the CURRENT appInfo on every version row (sync overwrites them); only the keyword field is really per version.
- **Backfill** (`ListingVersionService.backfill`, before recording, once per app, marker app event `listing_versions_backfilled`, not a chart event): snapshots older than the first observed state are matched to the release live at that time. App Store: the "Version History" sheet of the public app page (`parseAppStoreVersionHistory`, the page lists the latest ~25 releases). Play: no history exists, only the live version and its update date. Rows are `inferred = true`, carry only the keyword field (iOS per-version keywords; titles of the past are unknown). Snapshots older than the oldest known release stay NULL. A store that could not be read is retried on the next run (no marker).
- **API**: `GET /apps/:id/tracking/by-version?country=` (MCP `tracking_get_by_version`): versions newest first (`key` = version string or `unknown`, release date, measured period, measurements, newest listing text, `changedFields` vs the previous version - only fields known on both sides, `inferred`), per keyword cells by version key (`last`, `best`, `measurements`, `ranked`, `delta` = previous version's last minus this last, positive = up). `GET /tracking/history` snapshots carry `version`.
- **Tests**: `configureRankLookup({ versions })` injects a `StoreVersionSource`; under `NODE_ENV=test` the default is `NO_STORE_VERSIONS` (no store calls, no throttle slot).

## iPhone Duo screenshots (App Asset Library, 0.31.0)

Apple documents Duo screenshots only in the App Asset Library (App Store Connect API 4.6): an image is uploaded once into the app's library, a placement puts it on one language of one version. `src/providers/app-store/asset-library.ts` is the only client of it; every other device still uses `appScreenshotSets`.

- **`APP_IPHONE_DUO` is our name**, not a value of Apple's `ScreenshotDisplayType`. Never send it to `appScreenshotSets`. App Store Connect does answer with a set of that name that shows the placements a second time: read sets through `readScreenshotSets()` (`screenshot-sets.ts`), which leaves it out and fetches all sets of a language in one request. Both displays share one placement group, so also one order and one limit (10 today, read from Apple's reference data together with the group id, kept for 1 h).
- **Ids carry a prefix**: `duo-<placementId>` for a screenshot, `duo-set-<localizationId>` for the set. Delete, reorder and delete-all route on it, so the request contract did not change.
- The commit sends `uploaded: true` without a checksum (library images have no `sourceFileChecksum`). An upload is all or nothing, in this order: upload every file, place them all, wait for Apple's processing, check the placements (one can fail on its own, e.g. for a size of another device), set the order. Placing before the wait keeps the order of the uploads. Any failure, a refused order included, takes the new placements and images back; when that fails too, the error says how many may still be on the listing. A write that got no answer may have been applied (`isAscUnconfirmed`, never a 429), so its result is looked for: a placement that is there is used and the call goes on (`findUnconfirmed`; a copy that fails later leaves it and counts it, because a second copy of the language may have made it, and the next copy says that only a part is there), a screenshot reservation in a set is removed with the rest (`undoSetUpload`, which splitting and copying into sets use).
- Deleting removes the placement. The image stays in the library, because another language, a product page or the live version may use it.
- `GET .../versions/:versionId/screenshots` adds `unavailableDisplayTypes`: types the store did not answer for, and `unavailableReasons` with the store's words for each. An account that is not offered Duo screenshots is not a failed copy: a copy of every device leaves Duo out without a word. A failed Duo lookup must never hide the other screenshots or read as "none uploaded". It gets 2 attempts instead of 6 (`OPTIONAL_READ`) and is not repeated for the other languages. Duo entries carry `state`; `FAILED` = Apple will never show the image.
- **Copying to another language** (`copyScreenshots`) fills every set completely or not at all, because the next copy skips a set that is not empty. The answer is `{ copied, error? }`: `error` names what is missing (a refused set, a device not sent because Apple stopped answering, screenshots Apple could not process, unread Duo screenshots) and is an error answer only when nothing was copied.
- `REQUIRED_SIZES` for iPhones is Apple's live list (`GET /v1/appAssetLibraryRefData`, checked 2026-12-22). The first size of a type is the default target, the crop's aspect ratio decides between the outer and the inner display. The panel mirrors the table in two files (see its CLAUDE.md).
- Tests: `src/test/fake-app-store-connect.ts` is an in-memory App Store Connect with both models. Not covered: a real upload to Apple.

## Alternative Stores (MULTI_STORE)

Six Android stores behind the `MULTI_STORE` feature flag, each with a real provider under `src/providers/<store>/`. All extend `AlternativeStoreProvider` (`src/providers/alternative/base.ts`), which raises a typed 400 for every capability a store's API cannot do — **never a silent no-op**. A provider overrides only what it truly implements, so `src/config/store-capabilities.ts` stays honest (`wired` vs `consoleOnly`).

| Store | Wired through the API | Notes |
|-------|----------------------|-------|
| Huawei AppGallery | listings (read/write), submit, screenshot **read** | No app-list endpoint — resolves apps from `packageNames` on the connection. Errors arrive as HTTP 200 + `ret.code != 0`. Screenshot upload has no documented bind step, so it is console-only. |
| Samsung Galaxy Store | listings, screenshots (read/upload), submit | RS256 JWT (≤20 min) → `accessToken` that never expires (re-minted daily). `contentUpdate` replaces the whole screenshot array, so existing images are re-sent with `reuseYn: "Y"`. |
| Amazon Appstore | listings (incl. keywords), screenshots, submit | Everything happens inside an "edit"; every mutation needs `If-Match` with the resource ETag. **412 = app in review**, not a stale tag. No app-list endpoint — uses `packageNames`. |
| RuStore | auth + app list only | Token = base64 `SHA512withRSA` over `keyId + timestamp` (no delimiter), sent as the `Public-Token` header. Publishing is create-a-new-immutable-draft and undocumented → console-only. |
| ONE Store | credential validation only | Its public "v7 API" is the IAP server API; **no app-submission API exists**. |
| Xiaomi GetApps | credential validation only (local PEM parse) | Only an APK push endpoint is documented; no listing metadata API. |

**Credential contract** (exact JSON field names the panel sends to `POST /stores/connect`, validated with ArkType in `src/providers/alternative/credentials.schema.ts`):
`huawei_appgallery` + `amazon_appstore` + `onestore` → `{ clientId, clientSecret }` · `samsung_galaxy` → `{ serviceAccountId, privateKey }` · `rustore` → `{ keyId, privateKey }` · `xiaomi_getapps` → `{ email, privateKey }`. Huawei and Amazon also accept optional `packageNames: string[]`.

Credentials go through the E2EE vault exactly like the primary stores. `credentials.mock === true` still routes to `MockStoreProvider` for the demo seed.

## Access of API keys (`drafts` and `full`, 0.32.0)

`api_keys.access`: `full` can do what a person can do in the workspace, `drafts` reads and prepares work that a person publishes later. The panel suggests `drafts` for an AI agent. Keys made before 0.32.0 are `full`.

- **Deny by default**: `src/modules/auth/api-key-access.guard.ts` runs first inside the `/api` group. Every route that changes something is closed to a `drafts` key unless it is in `DRAFTS_KEY_ROUTES`; every read is open unless it is in `CLOSED_READS` or under `/settings`. It compares the pattern of the matched route, never the address.
- **To open a route**: read what its handler does (store write, e-mail, a fetch of an address from the request, credentials, deleting something a person made), add `METHOD /api/...` to `DRAFTS_KEY_ROUTES` and to the list in `src/test/api-key-access.test.ts`. That test walks the real route table, so a route that is new or renamed shows up there.
- **A new read** that can answer with a password, a key or App Review notes belongs in `CLOSED_READS`.
- **Closed fields** (`CLOSED_FIELDS`): `notifyEmail` of the tracking config is refused although the route is open. Reviews and competitor pages are written by strangers and an agent reads them; an e-mail address for reports would be a way to send workspace data to one of them. `/tracking/daily-summary` is closed for the same reason, and `model` on the research routes because a model can search the web.
- **Refusal**: 403 `{ code: "API_KEY_ACCESS", data: { info, url } }`. `info` is one sentence for the agent, `url` the panel page where a person does it (`panelUrl()`, env `PANEL_URL`).
- **What am I**: `GET /api/auth/api-keys/current` tells a key its own access, so an agent does not offer what the key cannot do. Everything else under `/auth/api-keys` needs a person's session.

## Hosted MCP server (`src/mcp/`, `src/modules/mcp/`, 0.32.0)

`POST /mcp`, reachable as `<panel>/mcp` (hosted: https://app.appboard.dev/mcp). Tool table and setup: `src/mcp/README.md`.

- **One registry, two transports**: tools live in `src/mcp/tools.ts`, `buildMcpServer({ client, panelUrl })` in `src/mcp/server.ts` turns them into a server. `src/mcp/index.ts` runs it over STDIO against a remote API, `src/modules/mcp/index.ts` over Streamable HTTP without sessions (a new server per request). A tool added to the registry is in both.
- **The inner call carries only the key**: the hosted route is mounted before the auth guard, checks the bearer key itself and calls `app.handle` with that key and no other header or cookie. Access is decided by the API's guards alone. Never add a shortcut into a service there.
- **A tool** is a thin wrapper over REST routes: no business logic. It declares `effect` (the three hints follow from it), `page` (the panel page behind the link) and a description that starts with when to use it. Ids and languages become part of an address and Eden does not encode them, so they go through `idSchema` / `languageSchema`. The input is strict: a field with a wrong name is an error, not a silent loss. Countries that get measured go through `storeCountrySchema`.
- **Links**: the first text block is pure JSON, the second one the link for the user and what they see there. `refused` is set where a refusal is the normal way (publish, reply, mark as published): the tool then answers "nothing was sent" with the link instead of an error. Never let a result read as if something was published.
- **Nothing gets lost silently**: a draft holds the only copy of an unpublished text, so a tool that replaces one gives the old text back (`replacedDraft`, and `replacedVersionDraft` when the App Store version editor held another one). A translation gives back up to about 15,000 characters and names the rest (`notShown`). For an app without a store connection the fields of an older draft that go out as well are named (`alsoPending`). A failed call that may have done a part of its work says so (`failureNote`).
- **Texts of strangers**: reviews, store pages and rival names reach the model as they are. `toJson` escapes the characters a person would not see in them (joiners stay readable).
- **Sizes**: a model pays for every character. Lists leave out what the next step does not need (`src/mcp/shape.ts`) and say how to get the rest (`details`, `language`, `country`, `offset`). Ordinary answers stay under about 8,000 characters. When a REST answer grows, look at the tool that passes it on.
- **One message per request**: the hosted route refuses batches and bodies over 10 MB before the transport sees them. The announced length is checked first: the panel's proxy cuts a longer body, so the rest never arrives.
- **Older texts are the user's decision**: `changes_get` names them by field and language (`leftovers`), `publishing_publish` always passes `skipLeftovers`, names the languages it left out and starts its status with the reason when the version was not submitted.
- **Streams**: the answer is an event stream with a keep-alive every 15 s, which is what keeps a slow tool alive past the server's 30 s idle timeout and the panel's proxy. Do not switch to JSON answers.

## Publish results (0.30.5)

A publish answer is what a person (or an agent) acts on, so it must say what the store took and what it refused.

- **`AppStoreProvider.updateListing` throws** `STORE_API_ERROR` with Apple's reason when any part was refused: name / subtitle, no editable version, language missing on the version. Never swallow a refusal there. The error data also carries `saved` (listing fields the store took all the same, recorded in the remote row and in history right away) and `unavailable` (nothing was judged: throttled, down or unreachable, `isAscOutage`). A server error on a PATCH is about that one resource, not an outage (`{ write: true }`): it is not repeated, so going on costs nothing.
- **App Store languages are published one by one**: `ListingsService.publishDrafts` returns `{ published, failures[] }`, commits only the accepted languages and leaves the refused drafts dirty. The endpoint `POST /listings/publish` (`ListingsService.publish`) answers 502 when any language was refused. Other stores send one submission for all languages, so there the first error stops everything. After `MAX_ASC_OUTAGES` (2) outages in a row the rest is reported as not sent instead of waiting through the retries once per language.
- **`POST /publishing/publish-localizations`** is the panel's "Push to App Store": it sends the listing drafts (leftovers excepted, see below) AND the drafts of every editable version and answers 502 with all reasons when anything was refused. Drafts of a version that is no longer editable are neither sent nor counted as pending. A locked vault answers 423 before anything is sent; the demo connection takes every text.
- **`publishAll`** puts every refusal in `report[]` (`status: "failed"`, readable `error`; the copyright of a version has `ref: "copyright"` and counts as pending in the overview until Apple took it), does not submit for review when anything failed, and says so in `submittedForReview`. A refused submission keeps the report and adds `submitError`.
- **A draft is a full copy of the store text, only its changed fields count.** Publishing sends the fields that differ from the remote row, `syncVersions` / `ListingsService.syncFromStore` move the fields nobody edited along with the store (`untouchedFields`), and saving one field in the version editor keeps the edits saved before. Link imports are left alone: their public page lags behind what the user pasted. An empty text and one that was never set are the same (`sameText`). A read of the store saves an empty text as `""`, never leaves it out, or our copy keeps the old one. null means "not known", in the remote row and as `oldValue` in history: a link import never sees keywords, promotional text or URLs, so `syncedAt` alone does not prove that a text was read. A rollback to such an entry is refused instead of emptying the store text. An empty text is nothing to copy: copies between languages and apps skip it.
- **App Store texts are kept twice**, in `listings` and per version in `version_localizations`, each with its own draft. Whatever one of them sends also goes into the store row of the other, and so does what `syncVersions` reads (a version already on sale does not: the listing belongs to the version being prepared). An edit in one editor replaces the text that waits in the other (`src/modules/listings/version-text.ts`), so both send the last edit; going back to the store text takes back only the same edit there. A push sends the listing drafts first and the version drafts after them: only the listing writes history and the chart marker, so it has to see the store text from before. Keep that order in every route that pushes both. An edit that replaces an unsent text of the other editor returns it, because nothing else keeps it: `replacedVersionDraft` (`PUT /listings/:language`, `translate-from`, `translate-field-from`, rollback; the import has `replacedVersionDrafts` by language) and `replacedListingDraft` (the PATCH of the version editor). A language that was removed in App Store Connect takes its version rows with it; its unsent text moves to the listing draft as an older one and replaces what waits there, because it is the one a push would have sent last. A language that is removed in the version editor of AppBoard loses its unsent texts there, as the dialog says.
- **A publish sends what waited when it started.** `publishAll` and `publish-localizations` take the listing drafts and the version drafts (`pendingDrafts`, `pendingVersions`) before the first request, because that is what the user approved. What is saved while it runs stays pending, whichever editor it comes from. One publish of an app at a time (`publishAlone`, in memory): of two at once the one that began first could put its older text over a newer one, so the second gets 409 `PUBLISH_RUNNING`. Every new route that publishes texts needs it.
- **Changes of the texts of an app wait for each other** (`changeTexts` in `src/modules/listings/text-changes.ts`, a row lock on the app). A draft is read, compared with the store text and written back as a whole row in two tables, so every such change belongs in there, and inside it only `tx` may be used. `whilePublishing` marks a running publish: a read of the store that overlaps one is dropped, or it would bring the text from before it back, and `syncFromStore` answers 409 `PUBLISH_RUNNING`.
- **Store texts are read again before anybody works with them** (`PublishingService.refreshStoreTexts`, called by the overview, the push preview and every `GET /listings*`). A person approves the difference to "the text in the store", so an old copy there costs a newer text. App Store: at most once in 10 minutes per app, 4 requests (`syncVersions` with `listingOnly`), one read shared by parallel requests; a page waits up to 10 s and then shows the last texts. Other stores: only when no text was ever read, because reading Google Play opens an edit and that ends the edit of a running upload or publish of the same account. Never read Google Play just because a page opened.
- **A copy of the texts to another language** takes per field what the next publish would leave in the store (`textToPublish`) and writes the same text to the listing and to the version. An older text that a push holds back is neither copied nor translated: the store text is. "Add language with translation" leaves out the fields for which a text is already waiting.
- **Listing texts from before 0.30.5 are leftovers** (`listings.leftover_fields`, the names of the fields, set once by migration 0042 for App Store connections). Until then "Push to App Store" left listing drafts behind and reported success, so many of them are old copies of the store text. Only the publish of the Publish page sends them, because a person sees both texts there. `publish-localizations` leaves them out, any other caller of `publishAll` passes `skipLeftovers` and gets their languages in `leftovers`; while one is left out nothing is submitted for review. The mark is per field: an edited text is a new one and goes out alone, and the overview lists the older texts of a language as an entry of their own with `isLeftover`. In a language the store does not have the first edit makes the whole draft new. `undo: { leftoverFields }` on the PUT puts texts back that were just thrown out: with their mark, and without replacing a text that somebody has saved since. Such a field stays as it is in both editors and is named in `changedSince`.
- **Long publishes keep their connection**: routes that push many languages run inside `keepConnection()` (`@/utils/long-request`), because Elysia closes a silent connection after 30 s. Never lift that timeout without putting it back.
- **Name and subtitle live in an app info, not in the version.** While a version is being prepared an app has two app infos (on sale + editable) in an order Apple does not document. Use `currentAppInfo()`, never `appInfos[0]`. `syncVersions` gives each version the texts of its own app info.
- Text of anything thrown: `errorMessage()` from `@/utils/errors` (typed errors are not `Error`s, `String(err)` gives `[object Object]`); App Store Connect errors: `extractAscError()` from `@/providers/app-store/asc-errors`.

## History + Diff System

GitHub-style version control for listing fields.

- **History**: `src/modules/history/`, `GET /apps/:id/history` (filters: `language`, `field`), `POST /apps/:id/history/:historyId/rollback`. Rollback saves the old value through `ListingsService.updateDraft`; an old text that was empty is taken back by sending an empty one, an unknown one (null) is refused with 400 for API-connected stores.
- **Every pending text**: `GET /apps/:id/publishing/overview` is the one place that knows them all (listing drafts, App Store version drafts, an unsent copyright under the language `copyright`). Each `listings.changes` entry has `diffs: { field, oldValue, newValue, source }[]`; `fields` names the same ones. A draft field that is null is not sent by a publish and is not listed. A change that waits in both editors is listed once: with the listing (where it can be thrown out), or with the version while the listing text is a leftover. `isNewLanguage` = the store has no texts in this language; it comes from the store rows, never from an empty old title, and is left out while no store text was read.
- **Published drafts get old**: a sync brings only the `remote` row up to date, so a clean draft can differ from the store. For an API-connected store the next edit and a translation start from the store text; a link import keeps the draft, so its older fields go out again with the next edit. The MCP tools name those fields there (`alsoPending`).
- **A language without a `remote` row** goes away when its last text is cleared (`ListingsService.dropClearedLanguage`): as an empty draft it would be refused at every publish. If the store does have it, the next sync brings it back.
- **Draft diffs**: `ListingsService.getDraftDiffs(appId)` in `listings.service.ts` + endpoint `GET /apps/:id/listings/diffs` — compares draft vs remote listings per language, returns only changed fields.
- **Hand publish**: `POST /apps/:id/listings/mark-published` (`ListingsService.markPublished`) is the way out for apps with no store API (link import, local apps): no provider call, but the same `commitPublished` tail as a real publish - history rows, `listing_published` event with `meta.manual = true`, remote rows brought up to date (created when missing, so the next diff is measured against what the user pasted), drafts clean. 400 for API-connected stores - they use `/publish`.
- **Underlying data**: `listingHistory` table tracks `oldValue`/`newValue` per field per language on publish.

## Anti-patterns

- NEVER use `console.log` — use `createLogger()` from `@/utils/logger`
- NEVER hardcode secrets — use config from `@/config`
- NEVER put business logic in controllers — use service classes
- NEVER use raw SQL — use Drizzle ORM
- NEVER store credentials unencrypted — use `encrypt()`/`decrypt()` from `@/utils/crypto`
- E2EE vault is OPT-IN per workspace (since 2026-08-30): no vault → credentials are encrypted with the server env key (default); vault configured but locked → 423 `VAULT_LOCKED`; vault unlocked → DEK-wrapped `vault:` blobs. `POST /api/vault/disable` (requires unlocked vault) re-encrypts credentials back to the env key and removes the vault. Never store credentials in plaintext
- NEVER use `any` type
- NEVER skip workspace scoping — every endpoint MUST use `workspaceId` from auth guard
- NEVER write tests without auth context — always use `authRequest()` or `authRequestB()`

## Best Practices

- ALWAYS validate env config with ArkType schema in `@/config`
- ALWAYS use `@/` path aliases for imports
- ALWAYS format with `bunx biome check --write` before committing
- ALWAYS run `bun test` before committing
- ALWAYS use the pagination macro for list endpoints
- ALWAYS export `type App` from index.ts for Eden Treaty client generation

## New Feature Checklist

1. Create module directory under `src/modules/{feature}/`
2. Define service class with business logic — pass `workspaceId` to all queries
3. Define Elysia controller with routes — call `verifyAppOwnership` or `verifyStoreOwnership`
4. Register controller in `src/index.ts` under `/api` group
5. Write tests in `src/test/` — use `authRequest()` for workspace A, test isolation with `authRequestB()`
6. Include workspace isolation tests (workspace B cannot access workspace A resources)
7. Run `bun test` and `bunx biome check --write .`

## Ports

- Backend: 6680
- PostgreSQL: 5441

## Environment

Copy `.env.example` to `.env` for local development. All config is validated at startup via ArkType.
