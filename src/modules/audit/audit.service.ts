import { and, eq } from "drizzle-orm";
import { AppsService } from "@/modules/apps/apps.service";
import { HistoryService } from "@/modules/history/history.service";
import {
	appStoreLocale,
	appstoreMeta,
	isoForListingLanguage,
} from "@/modules/research/appstore.client";
import {
	type AuditApp,
	type AuditOptions,
	type AuditResult,
	buildAudit,
	extractCompetitorCandidates,
	extractKeywordCandidates,
	inGenre,
	mergeAuditCandidates,
} from "@/modules/research/listing-audit";
import {
	buildSuggestions,
	type Suggestion,
} from "@/modules/research/listing-suggestions";
import { langFor, playstoreMeta } from "@/modules/research/playstore.client";
import { ResearchService } from "@/modules/research/research.service";
import type { ResearchAppMeta } from "@/modules/research/research.types";
import type { KeywordScore } from "@/modules/research/scoring-types";
import { AppEventsService } from "@/modules/tracking/app-events.service";
import { TrackingService } from "@/modules/tracking/tracking.service";
import { db } from "@/utils/db";
import { appAudits, apps, assets, listings, stores } from "@/utils/db/schema";
import { buildError, errorMessage } from "@/utils/errors";
import { createLogger } from "@/utils/logger";
import type {
	AppAuditReport,
	AppAuditResponse,
	AuditHistory,
	AuditHistoryPoint,
} from "./audit.types";
import { AuditAiService } from "./audit-ai.service";

const log = createLogger("audit-service");

const DEFAULT_COUNTRY = "us";
/**
 * Own terms scored per audit: tracked keywords, the keyword field and the
 * listing text. ResearchService.keywordScores caps one call at 10, so these
 * run in batches of SCORE_BATCH.
 */
const MAX_AUDIT_KEYWORDS = 16;
const SCORE_BATCH = 10;
/**
 * Second pass over terms taken from rival titles. Each one costs two live
 * store calls, so this stays small: the point is to break out of the app's
 * own vocabulary, not to enumerate the category.
 */
const MAX_COMPETITOR_KEYWORDS = 6;
/**
 * A failed run is retried on the next read only after this long, so an app
 * the store no longer serves does not burn a minute of calls per visit.
 */
const FAILED_RETRY_MS = 60 * 60 * 1000;
/** Pause between apps in the weekly sweep - the store calls are the cost. */
const WEEKLY_SWEEP_PAUSE_MS = 2000;
/** Stored failure reason; long stack traces help nobody in a card. */
const MAX_ERROR_CHARS = 300;

/** A run that has not finished in this long is treated as dead, not running. */
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
/** Terms seeded into nightly tracking after the first audit of a country. */
const AUTO_TRACK_LIMIT = 15;

/**
 * The synced store listing a market reads. Exact language first, then the
 * market's own regional variant (en-GB in the GB store), then the store's
 * default locale for the language (en-US), then any variant of it.
 */
export function pickListingForMarket<T extends { language: string }>(
	rows: T[],
	language: string,
	country: string,
): T | null {
	if (rows.length === 0) return null;
	const lower = (v: string) => v.toLowerCase();
	const wanted = lower(language);
	const bare = wanted.split(/[-_]/)[0] ?? wanted;
	const regional = `${bare}-${lower(country)}`;
	const storeDefault = lower(appStoreLocale(bare)?.listing ?? "");
	return (
		rows.find((r) => lower(r.language) === wanted) ??
		rows.find((r) => lower(r.language) === regional) ??
		(storeDefault
			? rows.find((r) => lower(r.language) === storeDefault)
			: undefined) ??
		rows.find((r) => lower(r.language).split(/[-_]/)[0] === bare) ??
		null
	);
}

interface AppRow {
	externalId: string;
	platform: string;
	primaryCategory: string | null;
	rawData: Record<string, unknown> | null;
	connectionMode: string | null;
}

export class AuditService {
	/**
	 * The score over time, plus what we changed since the previous measurement.
	 * Points come from "audit_scored" events, so the series starts the first
	 * time an audit ran after this shipped - there is no way to backfill a
	 * score for a listing that no longer exists, and inventing one would be
	 * worse than a short history.
	 */
	static async history(appId: string, country?: string): Promise<AuditHistory> {
		const events = await AppEventsService.list(appId);
		const wanted = country?.toLowerCase();
		const points: AuditHistoryPoint[] = events
			.filter((e) => e.type === "audit_scored")
			.map((e) => {
				const meta = (e.meta ?? {}) as Record<string, unknown>;
				return {
					country: String(meta.country ?? ""),
					date: e.occurredAt.toISOString(),
					draftScore:
						meta.draftScore === null || meta.draftScore === undefined
							? null
							: Number(meta.draftScore),
					issues:
						meta.issues === null || meta.issues === undefined
							? null
							: Number(meta.issues),
					storeScore: Number(meta.storeScore ?? 0),
				};
			})
			.filter((p) => !wanted || p.country.toLowerCase() === wanted)
			// Events come back newest-first; a chart reads oldest-first.
			.reverse();

		// "Since the previous audit" is the window that explains the last move,
		// so the comparison point is the second-to-last measurement, not the last.
		const since = points.at(-2)?.date ?? null;
		const history = await HistoryService.getHistory(appId);
		const changes = history
			.map((h) => ({
				date: (h.publishedAt ?? h.createdAt).toISOString(),
				field: h.field,
				language: h.language,
				newValue: h.newValue,
				oldValue: h.oldValue,
			}))
			.filter((c) => !since || c.date > since);

		return { changes, points, since };
	}

	/**
	 * Cache-first read. Computing an audit costs a minute of live store calls,
	 * so the panel never waits on it: a stored report comes back immediately
	 * and a refresh runs in the background. A first-ever read returns
	 * "measuring" - never a zero score, never a hung request.
	 */
	static async read(
		appId: string,
		workspaceId: string,
		options: { country?: string; language?: string; refresh?: boolean } = {},
	): Promise<AppAuditResponse> {
		const [appRow] = await db
			.select({ rawData: apps.rawData })
			.from(apps)
			.where(eq(apps.id, appId))
			.limit(1);
		if (appRow && AppsService.isLocal(appRow)) {
			return { refreshing: false, report: null, status: "not-in-store" };
		}

		const country = await AuditService.resolveCountry(appId, options.country);
		const [row] = await db
			.select()
			.from(appAudits)
			.where(and(eq(appAudits.appId, appId), eq(appAudits.country, country)))
			.limit(1);

		const running =
			row?.status === "measuring" &&
			!!row.startedAt &&
			Date.now() - row.startedAt.getTime() < RUN_TIMEOUT_MS;
		if (running) {
			return {
				refreshing: true,
				report: row.report ?? null,
				status: "measuring",
			};
		}

		const report = row?.report ?? null;
		const hasReport = !!report;

		// A stored report stays until the weekly sweep or an explicit re-check.
		// Measuring on every visit was a minute of store calls per page view
		// and a number that moved under the reader's feet. Work starts only
		// when there is nothing to show, when the last run died or failed a
		// while ago, or when the caller asked for it.
		const deadRun = row?.status === "measuring" && !running;
		const failedLongAgo =
			row?.status === "failed" &&
			Date.now() - row.updatedAt.getTime() > FAILED_RETRY_MS;
		const needsRun =
			!row ||
			options.refresh === true ||
			deadRun ||
			(!hasReport && row.status === "ready") ||
			(!hasReport && failedLongAgo);

		if (needsRun) {
			await AuditService.markRunning(appId, country, row?.id);
			// Deliberately not awaited: the caller gets whatever we already have.
			void AuditService.refresh(appId, workspaceId, country, options.language);
		}

		// A run that failed before ever producing a report is not "measuring":
		// saying so would spin forever. Say what happened and offer Re-check.
		if (!hasReport && row?.status === "failed" && !needsRun) {
			return {
				error: row.lastError ?? "The last measurement failed.",
				refreshing: false,
				report: null,
				status: "failed",
			};
		}
		if (!hasReport) {
			return { refreshing: true, report: null, status: "measuring" };
		}
		return {
			error:
				row?.status === "failed"
					? (row.lastError ?? "last-run-failed")
					: undefined,
			refreshing: needsRun,
			report,
			status: "ready",
		};
	}

	/**
	 * Accept-or-reject text proposals for one language, derived from the
	 * stored audit and the current draft (or the store text when there is no
	 * draft). Nothing here writes anything - accepting is the ordinary
	 * listing update, so it lands in the draft and shows up in the publish
	 * diff like any other edit.
	 */
	static async suggestions(
		appId: string,
		language?: string,
	): Promise<{
		/** Market of the audit the proposals come from. */
		country: string | null;
		language: string | null;
		source: "draft" | "remote" | null;
		status: "ready" | "no-audit";
		suggestions: Suggestion[];
	}> {
		const audits = await db
			.select()
			.from(appAudits)
			.where(and(eq(appAudits.appId, appId), eq(appAudits.status, "ready")));
		// Keywords belong to one market: take the audit that speaks the wanted
		// language, else the one of the home market.
		const home = await AuditService.resolveCountry(appId);
		audits.sort(
			(a, b) => Number(b.country === home) - Number(a.country === home),
		);
		const base = (code?: string) => code?.split("-")[0];
		const row =
			audits.find((a) => language && a.report?.language === language) ??
			audits.find(
				(a) => language && base(a.report?.language) === base(language),
			) ??
			audits[0];
		const report = row?.report ?? null;
		if (!report) {
			return {
				country: null,
				language: null,
				source: null,
				status: "no-audit",
				suggestions: [],
			};
		}

		const [appRow] = await db
			.select({ platform: apps.platform })
			.from(apps)
			.where(eq(apps.id, appId))
			.limit(1);
		const wanted = language ?? report.language;
		const rows = await db
			.select()
			.from(listings)
			.where(and(eq(listings.appId, appId), eq(listings.language, wanted)));
		const listing =
			rows.find((r) => r.source === "draft") ??
			rows.find((r) => r.source === "remote") ??
			null;
		if (!listing) {
			return {
				country: row.country,
				language: wanted,
				source: null,
				status: "ready",
				suggestions: [],
			};
		}

		const suggestions = buildSuggestions(
			{
				description: listing.fullDesc ?? undefined,
				keep: report.tracked ?? [],
				keywords: listing.keywords ?? undefined,
				language: wanted,
				name: listing.title ?? report.store.themes[0] ?? "",
				platform: appRow?.platform === "android" ? "android" : "ios",
				shortDesc: listing.shortDesc ?? undefined,
			},
			report.keywords,
			report.recommendable ?? [],
			report.store.issues,
		);
		return {
			country: row.country,
			language: wanted,
			source: listing.source === "draft" ? "draft" : "remote",
			status: "ready",
			suggestions,
		};
	}

	/**
	 * First audit for a country -> track its recommendable terms plus anything
	 * the app already ranks for, and switch nightly checks on. Only when the
	 * app tracks nothing yet: a hand-curated list is never overwritten.
	 */
	private static async autoTrack(
		appId: string,
		workspaceId: string,
		country: string,
		report: AppAuditReport,
	): Promise<void> {
		const existing = await TrackingService.getKeywords(appId);
		if (
			existing.some((k) => k.country.toLowerCase() === country.toLowerCase())
		) {
			return;
		}
		const allowed = new Set(report.recommendable.map((k) => k.toLowerCase()));
		const picked = report.keywords
			.filter((k) => !k.error)
			.filter((k) => allowed.has(k.keyword.toLowerCase()) || k.appRank != null)
			.sort((a, b) => b.opportunity - a.opportunity)
			.map((k) => k.keyword)
			.slice(0, AUTO_TRACK_LIMIT);
		if (picked.length === 0) return;
		await TrackingService.addKeywords(appId, country.toUpperCase(), picked);
		await TrackingService.updateConfig(appId, workspaceId, {
			rankTrackingEnabled: true,
		});
		log.info({ appId, count: picked.length, country }, "Auto-tracking seeded");
	}

	private static async resolveCountry(
		appId: string,
		override?: string,
	): Promise<string> {
		if (override) return override.toLowerCase();
		const [row] = await db
			.select({ rawData: apps.rawData })
			.from(apps)
			.where(eq(apps.id, appId))
			.limit(1);
		const raw = row?.rawData as Record<string, unknown> | null;
		return (
			(raw?.publicCountry as string | undefined) ?? DEFAULT_COUNTRY
		).toLowerCase();
	}

	private static async markRunning(
		appId: string,
		country: string,
		existingId?: string,
	): Promise<void> {
		if (existingId) {
			await db
				.update(appAudits)
				.set({ startedAt: new Date(), status: "measuring" })
				.where(eq(appAudits.id, existingId));
			return;
		}
		await db
			.insert(appAudits)
			.values({
				appId,
				country,
				startedAt: new Date(),
				status: "measuring",
				storeScore: 0,
			})
			.onConflictDoNothing();
	}

	/** Runs the real computation and stores it. Never throws at the caller. */
	/**
	 * Every stored audit, measured again. Runs from the scheduler once a week
	 * at a quiet hour, so a report is never older than that without anyone
	 * pressing Re-check - and never re-measured just because a page opened.
	 */
	static async refreshAll(): Promise<number> {
		const rows = await db
			.select({
				appId: appAudits.appId,
				country: appAudits.country,
				id: appAudits.id,
				workspaceId: stores.workspaceId,
			})
			.from(appAudits)
			.innerJoin(apps, eq(appAudits.appId, apps.id))
			.innerJoin(stores, eq(apps.storeId, stores.id));

		let refreshed = 0;
		for (const row of rows) {
			try {
				await AuditService.markRunning(row.appId, row.country, row.id);
				await AuditService.refresh(row.appId, row.workspaceId, row.country);
				refreshed++;
			} catch (err) {
				log.warn({ appId: row.appId, err }, "Weekly audit refresh failed");
			}
			await new Promise((resolve) =>
				setTimeout(resolve, WEEKLY_SWEEP_PAUSE_MS),
			);
		}
		log.info({ refreshed, total: rows.length }, "Weekly audit sweep done");
		return refreshed;
	}

	private static async refresh(
		appId: string,
		workspaceId: string,
		country: string,
		language?: string,
	): Promise<void> {
		try {
			const { listing, report } = await AuditService.computeAudit(
				appId,
				workspaceId,
				{ country, language },
			);
			// The model's reading is a layer on top: with a key it adds
			// judgement, without one nothing is missing from the numbers.
			report.ai = await AuditAiService.analyze(
				workspaceId,
				report,
				listing,
			).catch((err) => {
				log.warn({ appId, err }, "Audit AI review failed");
				return null;
			});
			await db
				.insert(appAudits)
				.values({
					appId,
					country,
					draftScore: report.draft?.asoScore ?? null,
					lastError: null,
					report,
					status: "ready",
					storeScore: report.store.asoScore,
				})
				.onConflictDoUpdate({
					set: {
						draftScore: report.draft?.asoScore ?? null,
						lastError: null,
						report,
						startedAt: null,
						status: "ready",
						storeScore: report.store.asoScore,
						updatedAt: new Date(),
					},
					target: [appAudits.appId, appAudits.country],
				});
			// One point on the score timeline per successful measurement. The
			// stored report only ever holds the latest run, so without this row
			// "is the listing getting better?" has no answer at all.
			await AppEventsService.record(
				appId,
				"audit_scored",
				`Listing scored ${report.store.asoScore}/100 (${country.toUpperCase()})`,
				{
					country,
					draftScore: report.draft?.asoScore ?? null,
					issues: report.store.issues.length,
					storeScore: report.store.asoScore,
				},
			);
			// Nightly positions should start without anyone clicking "track":
			// the audit already knows which terms matter, so seed them once.
			await AuditService.autoTrack(appId, workspaceId, country, report).catch(
				(err) => log.warn({ appId, err }, "Auto-tracking after audit failed"),
			);
		} catch (error) {
			log.error({ appId, country, err: error }, "App audit failed");
			// Keep whatever report is already stored: a failed refresh must not
			// wipe a good number off the user's screen.
			await db
				.update(appAudits)
				.set({
					lastError: errorMessage(error).slice(0, MAX_ERROR_CHARS),
					startedAt: null,
					status: "failed",
				})
				.where(and(eq(appAudits.appId, appId), eq(appAudits.country, country)));
		}
	}

	/**
	 * Two scores for one app: what the store currently serves, and what your
	 * draft would score if published. Both run the same rules engine the free
	 * browser check-up runs, so a number never means two different things.
	 */
	static async forApp(
		appId: string,
		workspaceId: string,
		options: { country?: string; language?: string } = {},
	): Promise<AppAuditReport> {
		return (await AuditService.computeAudit(appId, workspaceId, options))
			.report;
	}

	/**
	 * Google Play metadata reader, replaceable in tests: the scraper talks to
	 * the real store and cannot be stubbed through fetch.
	 */
	static playMeta: (
		packageName: string,
		country: string,
	) => Promise<ResearchAppMeta> = playstoreMeta;

	private static async computeAudit(
		appId: string,
		workspaceId: string,
		options: { country?: string; language?: string } = {},
	): Promise<{ listing: AuditApp; report: AppAuditReport }> {
		const [row] = await db
			.select({
				connectionMode: stores.connectionMode,
				externalId: apps.externalId,
				platform: apps.platform,
				primaryCategory: apps.primaryCategory,
				rawData: apps.rawData,
			})
			.from(apps)
			.innerJoin(stores, eq(apps.storeId, stores.id))
			.where(eq(apps.id, appId))
			.limit(1);

		if (!row) buildError("notFound", { info: "App not found" });
		const app = row as AppRow;

		// Nothing is published, so there is no store listing to measure. Saying
		// "0/100" or inventing a score would be a lie; the panel shows the
		// write-your-listing path instead.
		if (AppsService.isLocal(app)) {
			buildError("badRequest", {
				info: "This app is not in a store yet, so there is no listing to score. Write your title and description first - the audit starts working the moment it is live.",
			});
		}

		const country =
			options.country ??
			(app.rawData?.publicCountry as string | undefined) ??
			DEFAULT_COUNTRY;

		// Google Play has no keyword difficulty data, so the audit there is the
		// text and screenshot rules on what the store serves - a real score for
		// a real listing, minus the rules that would only report missing data.
		if (app.platform !== "ios") {
			return AuditService.computePlayAudit(
				appId,
				app,
				country,
				options.language,
			);
		}

		// The store score must come from what the store actually serves, not
		// from our last sync - otherwise "in the store" silently means "in our
		// database", and the two numbers stop meaning different things. Ask in
		// the language of the market being audited: a PL storefront serving a
		// Polish listing must be scored on the Polish text, not on the English
		// fallback the API returns when no language is requested.
		const auditLanguage = options.language ?? langFor(country);
		const iso = isoForListingLanguage(auditLanguage);
		const meta = await appstoreMeta(app.externalId, country, iso ?? undefined);

		// Apple never serves the subtitle or the keyword field publicly. For an
		// app whose listing we sync from App Store Connect they are known, and
		// without them the audit reports an empty subtitle that is not empty.
		const remote = pickListingForMarket(
			await db
				.select()
				.from(listings)
				.where(and(eq(listings.appId, appId), eq(listings.source, "remote"))),
			auditLanguage,
			country,
		);
		const tracked = (await TrackingService.getKeywords(appId))
			.filter((k) => k.country.toLowerCase() === country.toLowerCase())
			.map((k) => k.keyword);

		const storeApp: AuditApp = {
			country,
			description: meta.description ?? "",
			genre: meta.genre ?? app.primaryCategory ?? "",
			keywordField: remote?.keywords?.trim() || undefined,
			languages: meta.languages,
			name: meta.title,
			rating: meta.rating,
			ratingsCount: meta.ratingsCount,
			// The preview list is capped at 6 for display; the audit needs the
			// real total or "only N screenshots" lies about every rich listing.
			screenshots: meta.screenshotCount ?? meta.screenshots?.length ?? 0,
			subtitle: remote?.shortDesc?.trim() || undefined,
			updated: meta.lastUpdate,
		};

		const candidates = mergeAuditCandidates(
			tracked,
			storeApp.keywordField,
			extractKeywordCandidates(storeApp),
			MAX_AUDIT_KEYWORDS,
		);
		const own = await AuditService.scoreInBatches(
			candidates,
			country,
			app.externalId,
			workspaceId,
		);

		// Pass two: the words your rivals use. Without this the audit can only
		// ever suggest terms already written in your own listing, which is
		// exactly the blind spot that lets an app miss its category's name.
		const rivals = own.flatMap((score) => score.competitors ?? []);
		const alreadyScored = own.map((s) => s.keyword);
		// Mine every rival so coverage stays wide (you want to know that a term
		// is contested), but remember which terms came from apps in your own
		// category - only those are safe to recommend.
		const fromRivals = extractCompetitorCandidates(
			rivals,
			storeApp.name,
			alreadyScored,
		).slice(0, MAX_COMPETITOR_KEYWORDS);
		const fromPeers = extractCompetitorCandidates(
			rivals.filter(inGenre(storeApp.genre)),
			storeApp.name,
			alreadyScored,
		);
		const competitorScores = fromRivals.length
			? await ResearchService.keywordScores(
					fromRivals,
					country,
					app.externalId,
					workspaceId,
				)
			: [];
		const keywords = [...own, ...competitorScores];
		// Your own listing's words are always fair game to suggest; a rival's
		// only when that rival is in your category.
		const recommendable = [...candidates, ...fromPeers];

		const store = buildAudit(storeApp, keywords, { recommendable });
		const draft = await AuditService.draftAudit(
			appId,
			storeApp,
			keywords,
			auditLanguage,
			{ recommendable },
		);

		log.info(
			{
				appId,
				country,
				draftScore: draft?.asoScore,
				storeScore: store.asoScore,
			},
			"App audit computed",
		);

		return {
			listing: storeApp,
			report: {
				ai: null,
				appId,
				country,
				draft: draft
					? {
							asoScore: draft.asoScore,
							changedFields: draft.changedFields,
							issues: draft.issues,
							strengths: draft.strengths,
							themes: draft.themes,
						}
					: null,
				keywords,
				keywordsSupported: true,
				// The report speaks the language of the market it measured. Falling
				// back to en-US here would hand Polish keyword proposals to the
				// English listing. The synced listing's locale ("en-US", not
				// "en") is what the suggestions look the listing up by.
				language: draft?.language ?? remote?.language ?? auditLanguage,
				measuredAt: new Date().toISOString(),
				recommendable,
				store,
				tracked,
			},
		};
	}

	/** keywordScores answers at most SCORE_BATCH terms per call. */
	private static async scoreInBatches(
		terms: string[],
		country: string,
		externalId: string,
		workspaceId: string,
	): Promise<KeywordScore[]> {
		const out: KeywordScore[] = [];
		for (let i = 0; i < terms.length; i += SCORE_BATCH) {
			out.push(
				...(await ResearchService.keywordScores(
					terms.slice(i, i + SCORE_BATCH),
					country,
					externalId,
					workspaceId,
				)),
			);
		}
		return out;
	}

	private static async computePlayAudit(
		appId: string,
		app: AppRow,
		country: string,
		language?: string,
	): Promise<{ listing: AuditApp; report: AppAuditReport }> {
		const auditLanguage = language ?? langFor(country);
		const meta = await AuditService.playMeta(app.externalId, country);
		const storeApp: AuditApp = {
			country,
			description: meta.description ?? "",
			genre: meta.genre ?? app.primaryCategory ?? "",
			name: meta.title,
			rating: meta.rating,
			ratingsCount: meta.ratingsCount,
			screenshots: meta.screenshotCount ?? meta.screenshots?.length ?? 0,
			subtitle: meta.summary ?? undefined,
			updated: meta.lastUpdate,
		};
		const options = { keywordsUnavailable: true, recommendable: [] };
		const store = buildAudit(storeApp, [], options);
		const draft = await AuditService.draftAudit(
			appId,
			storeApp,
			[],
			auditLanguage,
			options,
		);

		log.info(
			{
				appId,
				country,
				draftScore: draft?.asoScore,
				storeScore: store.asoScore,
			},
			"Play audit computed (text rules only)",
		);

		return {
			listing: storeApp,
			report: {
				ai: null,
				appId,
				country,
				draft: draft
					? {
							asoScore: draft.asoScore,
							changedFields: draft.changedFields,
							issues: draft.issues,
							strengths: draft.strengths,
							themes: draft.themes,
						}
					: null,
				keywords: [],
				keywordsSupported: false,
				language: draft?.language ?? auditLanguage,
				measuredAt: new Date().toISOString(),
				recommendable: [],
				store,
			},
		};
	}

	/**
	 * Re-runs the same rules against the unpublished draft. Screenshot count,
	 * ratings and freshness come from the store either way - a draft cannot
	 * change them, and pretending otherwise would inflate the number.
	 */
	private static async draftAudit(
		appId: string,
		storeApp: AuditApp,
		keywords: KeywordScore[],
		language: string,
		options: AuditOptions = {},
	): Promise<
		(AuditResult & { changedFields: string[]; language: string }) | null
	> {
		const rows = await db
			.select()
			.from(listings)
			.where(eq(listings.appId, appId));
		const draftRows = rows.filter((r) => r.source === "draft");
		const { country } = storeApp;
		const shown = pickListingForMarket(
			rows.filter((r) => r.source === "remote"),
			language,
			country,
		);
		// The draft of the listing this market reads. An app without a listing in
		// the language of the market shows its main one there.
		const draftRow = shown
			? draftRows.find((r) => r.language === shown.language)
			: (pickListingForMarket(draftRows, language, country) ??
				pickListingForMarket(draftRows, "en-US", "us") ??
				draftRows[0]);
		if (!draftRow) return null;

		const changedFields: string[] = [];
		if (draftRow.title && draftRow.title !== storeApp.name) {
			changedFields.push("title");
		}
		if (draftRow.fullDesc && draftRow.fullDesc !== storeApp.description) {
			changedFields.push("description");
		}
		if (draftRow.shortDesc && draftRow.shortDesc !== storeApp.subtitle) {
			changedFields.push("subtitle");
		}
		if (draftRow.keywords && draftRow.keywords !== storeApp.keywordField) {
			changedFields.push("keywords");
		}

		const draftApp: AuditApp = {
			...storeApp,
			description: draftRow.fullDesc ?? storeApp.description,
			keywordField: draftRow.keywords ?? storeApp.keywordField,
			name: draftRow.title ?? storeApp.name,
			subtitle: draftRow.shortDesc ?? storeApp.subtitle,
		};

		return {
			...buildAudit(draftApp, keywords, options),
			changedFields,
			language: draftRow.language,
		};
	}

	/** Screenshot count AppBoard holds locally, used by the panel's fix queue. */
	static async localScreenshotCount(appId: string): Promise<number> {
		const rows = await db
			.select({ id: assets.id })
			.from(assets)
			.where(and(eq(assets.appId, appId), eq(assets.assetType, "screenshot")));
		return rows.length;
	}
}
