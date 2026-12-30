import { Prisma } from "@prisma/client";
import { z } from "zod";

import { areEquivalentContentUrls } from "@/lib/aggregation/persist";
import { normalizeDailyReportContent } from "@/lib/daily-report/content";
import { readPipelineSummary } from "./pipeline-summary";
import { getDailyReportDateRange, getTodayDailyReportDate, normalizeDailyReportDate } from "@/lib/daily-report/date";
import { buildDailyReportExportMarkdown } from "@/lib/daily-report/export";
import type { QualityEvidence, buildQualityTrace } from "@/lib/daily-report/quality-trace";
import { getPublishedDailyReportForDigest } from "@/lib/daily-report/repository";
import { normalizeDailyReportSourceUrl } from "@/lib/daily-report/source-url";
import { DAILY_REPORT_TIMEZONE } from "@/lib/daily-report/types";
import { prisma } from "@/lib/db";
import { listItemOriginalUrlsByIds } from "@/lib/events/repository";
import { getAllChannelEventBriefings } from "@/lib/events/service";
import { normalizeEventBriefingTag, type EventBriefingEntryDTO } from "@/lib/events/types";
import { getDisplaySummary, getDisplayTitle } from "@/lib/feed/presentation";
import { resolveFeedFilters } from "@/lib/feed/range";
import { getCachedFeedItems } from "@/lib/feed/service";
import type { FeedEntryDTO } from "@/lib/feed/types";
import { getSiteOrigin } from "@/lib/seo/metadata";
import type { SourceInactivityBucketKey, SourceMonitorHealthStatus } from "@/lib/source-monitor/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_NEWS_DATE_SPAN_DAYS = 366;
const MAX_QUALITY_TREND_DAYS = 180;
const DISPLAYABLE_MODERATION_STATUSES = ["allowed", "restored"] as const;

type Totals = ReturnType<typeof buildQualityTrace>["totals"];

export class ServiceQueryError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = "invalid_request") {
    super(message);
    this.name = "ServiceQueryError";
    this.status = status;
    this.code = code;
  }
}

const YYYY_MM_DD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function validateStrictDate(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!YYYY_MM_DD_REGEX.test(trimmed)) {
    throw new ServiceQueryError(`${fieldName} 需为 YYYY-MM-DD 格式。`);
  }
  try {
    return normalizeDailyReportDate(trimmed);
  } catch {
    throw new ServiceQueryError(`${fieldName} 不是合法的日历日期。`);
  }
}

function validateDateRangeSpan(
  start: string | null | undefined,
  end: string | null | undefined,
  maxDays: number,
  label: string,
) {
  const normalizedStart = start ? validateStrictDate(start, `${label}起始日期`) : null;
  const normalizedEnd = end ? validateStrictDate(end, `${label}结束日期`) : null;

  if (normalizedStart && normalizedEnd) {
    const startMs = Date.parse(`${normalizedStart}T00:00:00.000Z`);
    const endMs = Date.parse(`${normalizedEnd}T00:00:00.000Z`);
    if (startMs > endMs) {
      throw new ServiceQueryError(`${label}起始日期不能晚于结束日期。`);
    }
    const spanDays = Math.floor((endMs - startMs) / DAY_MS) + 1;
    if (spanDays > maxDays) {
      throw new ServiceQueryError(`${label}时间跨度不能超过 ${maxDays} 天。`);
    }
  }

  return { start: normalizedStart, end: normalizedEnd };
}

function toIsoOrNull(value: Date | string | number | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const d = new Date(Number(trimmed));
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function toSafeNumber(value: number | bigint | string | null | undefined): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export type RatioMetricDTO = {
  numerator: number | null;
  denominator: number | null;
  rate: number | null;
  status: "known" | "zero_denominator" | "unknown";
};

function buildRatioMetric(pair: readonly number[] | null | undefined): RatioMetricDTO {
  if (!pair || pair.length < 2) {
    return { numerator: null, denominator: null, rate: null, status: "unknown" };
  }
  const numerator = pair[0];
  const denominator = pair[1];
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 0 || denominator < 0) {
    return { numerator: null, denominator: null, rate: null, status: "unknown" };
  }
  if (denominator === 0) {
    return { numerator, denominator: 0, rate: null, status: "zero_denominator" };
  }
  return {
    numerator,
    denominator,
    rate: Number((numerator / denominator).toFixed(4)),
    status: "known",
  };
}

function buildAssessDuplicateRatio(totals: Totals): RatioMetricDTO {
  const duplicates = totals.counts.assess_duplicate;
  if (
    duplicates != null &&
    totals.assessed != null &&
    totals.sampled != null &&
    totals.assessed === totals.sampled &&
    duplicates <= totals.assessed
  ) {
    return buildRatioMetric([duplicates, totals.assessed]);
  }
  return { numerator: null, denominator: null, rate: null, status: "unknown" };
}

function sanitizeDailyReportBlocks(rawBlocks: ReturnType<typeof normalizeDailyReportContent>["blocks"]) {
  return rawBlocks.map((block) => {
    if (block.type === "text") {
      return {
        type: "text" as const,
        title: block.title,
        body: block.body,
      };
    }
    return {
      type: "section" as const,
      ...(block.blockKey ? { blockKey: block.blockKey } : {}),
      title: block.title,
      items: block.items.map((item) => ({
        title: item.title,
        body: item.body,
        notes: item.notes ?? [],
        sourceIds: item.sourceIds,
      })),
    };
  });
}

function isInheritedParentUrl(itemUrl: string, parentUrl: string | undefined): boolean {
  if (!parentUrl) {
    return false;
  }
  if (areEquivalentContentUrls(itemUrl, parentUrl)) {
    return true;
  }
  const normalizedItemUrl = normalizeDailyReportSourceUrl(itemUrl);
  const normalizedParentUrl = normalizeDailyReportSourceUrl(parentUrl);
  return Boolean(normalizedItemUrl && normalizedItemUrl === normalizedParentUrl);
}

function buildOriginalLinks(
  entry: EventBriefingEntryDTO,
  parentOriginalUrlById: ReadonlyMap<string, string>,
) {
  const seen = new Set<string>();
  const links: Array<{
    title: string;
    sourceName: string;
    url: string;
    publishedAt: string;
    inheritedFromParent?: true;
  }> = [];

  for (const item of entry.items) {
    const key = normalizeDailyReportSourceUrl(item.originalUrl);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const parentUrl = item.parentItemId ? parentOriginalUrlById.get(item.parentItemId) : undefined;
    const inheritedFromParent = isInheritedParentUrl(item.originalUrl, parentUrl);
    links.push({
      title: item.title,
      sourceName: item.sourceName,
      url: item.originalUrl,
      publishedAt: item.publishedAt,
      ...(inheritedFromParent ? { inheritedFromParent: true as const } : {}),
    });
  }

  return links;
}

async function resolveLatestPublishedDailyReportDate(): Promise<string | null> {
  const latest = await prisma.dailyReport.findFirst({
    where: {
      timezone: DAILY_REPORT_TIMEZONE,
      status: "published",
    },
    orderBy: { date: "desc" },
    select: { date: true },
  });
  return latest?.date ?? null;
}

async function resolvePublishedDailyReportEdition(requestedDate?: string | null) {
  const date = requestedDate?.trim()
    ? validateStrictDate(requestedDate, "date")
    : await resolveLatestPublishedDailyReportDate();

  if (!date) {
    return {
      date: null,
      report: null,
      effectiveQualityId: null,
    };
  }

  const report = await prisma.dailyReport.findUnique({
    where: {
      date_timezone: {
        date,
        timezone: DAILY_REPORT_TIMEZONE,
      },
    },
    select: {
      id: true,
      date: true,
      timezone: true,
      status: true,
      title: true,
      publishedAt: true,
      generatedAt: true,
      currentRevisionId: true,
    },
  });

  if (!report || report.status !== "published") {
    return {
      date,
      report: null,
      effectiveQualityId: null,
    };
  }

  const effectiveQualityId = report.currentRevisionId
    ? `revision:${report.currentRevisionId}`
    : `legacy:${report.id}`;

  return {
    date: report.date,
    report,
    effectiveQualityId,
  };
}

// ============================================================================
// 1. search_news
// ============================================================================

export const searchNewsInputSchema = z.object({
  query: z.string().trim().max(120).optional(),
  range: z.enum(["today", "3d", "7d", "1m", "1y", "all"]).optional(),
  start: z.string().trim().optional(),
  end: z.string().trim().optional(),
  publishedStart: z.string().trim().optional(),
  publishedEnd: z.string().trim().optional(),
  groupId: z.string().trim().max(64).optional(),
  sourceId: z.string().trim().max(64).optional(),
  entryType: z.enum(["single", "cluster"]).optional(),
  sort: z.enum(["time_desc", "score_desc"]).default("time_desc"),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(50).default(20),
});

export type SearchNewsInput = z.input<typeof searchNewsInputSchema>;

function sanitizeFeedEntry(entry: FeedEntryDTO, siteOrigin: string) {
  const detailPath = `/?entryKeys=${encodeURIComponent(`${entry.type}:${entry.id}`)}`;
  const siteUrl = new URL(detailPath, siteOrigin).toString();

  if (entry.type === "single") {
    return {
      id: entry.id,
      type: "single" as const,
      title: entry.title,
      summary: entry.summary,
      originalUrl: entry.originalUrl,
      sourceName: entry.sourceName,
      author: entry.author ?? null,
      group: entry.group ? { id: entry.group.id, name: entry.group.name } : null,
      score: entry.score,
      publishedAt: entry.publishedAt,
      createdAt: entry.createdAt,
      siteUrl,
    };
  }

  return {
    id: entry.id,
    type: "cluster" as const,
    title: entry.title,
    summary: entry.summary,
    group: entry.group ? { id: entry.group.id, name: entry.group.name } : null,
    score: entry.score,
    sourceCount: entry.sourceCount,
    itemCount: entry.itemCount,
    latestPublishedAt: entry.latestPublishedAt,
    createdAt: entry.createdAt,
    siteUrl,
    hasMoreItems: entry.hasMoreItems,
    itemsPreview: entry.itemsPreview.map((item) => ({
      id: item.id,
      title: item.title,
      originalUrl: item.originalUrl,
      sourceName: item.sourceName,
      author: item.author ?? null,
      publishedAt: item.publishedAt,
      summary: item.summary,
      score: item.score,
      eventType: item.eventType ?? null,
    })),
  };
}

export async function searchNewsForService(
  rawInput: SearchNewsInput,
  options: { siteOrigin?: string; now?: Date } = {},
) {
  const parsed = searchNewsInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "资讯检索参数无效。");
  }
  const input = parsed.data;
  const createdSpan = validateDateRangeSpan(input.start, input.end, MAX_NEWS_DATE_SPAN_DAYS, "入库");
  const publishedSpan = validateDateRangeSpan(
    input.publishedStart,
    input.publishedEnd,
    MAX_NEWS_DATE_SPAN_DAYS,
    "发布",
  );

  const hasAdvancedFilter = Boolean(
    input.query ||
      input.sourceId ||
      input.entryType ||
      publishedSpan.start ||
      publishedSpan.end,
  );
  const effectiveRange =
    input.range ??
    (createdSpan.start || createdSpan.end ? "all" : hasAdvancedFilter ? "all" : "7d");

  const filters = resolveFeedFilters(
    {
      range: effectiveRange,
      sort: input.sort,
      start: createdSpan.start,
      end: createdSpan.end,
      publishedStart: publishedSpan.start,
      publishedEnd: publishedSpan.end,
      groupId: input.groupId || null,
      sourceId: input.sourceId || null,
      title: input.query || null,
      entryType: input.entryType ?? null,
      entryId: null,
      entryKeys: [],
    },
    options.now,
  );

  const result = await getCachedFeedItems(filters, {
    page: input.page,
    size: input.pageSize,
  });
  const siteOrigin = options.siteOrigin ?? getSiteOrigin();

  return {
    timezone: DAILY_REPORT_TIMEZONE,
    filters: {
      query: filters.title,
      range: filters.range,
      start: filters.start,
      end: filters.end,
      publishedStart: filters.publishedStart,
      publishedEnd: filters.publishedEnd,
      groupId: filters.groupId,
      sourceId: filters.sourceId,
      entryType: filters.entryType,
      sort: filters.sort,
    },
    pagination: {
      page: result.pagination.page,
      pageSize: result.pagination.size,
      total: result.pagination.total,
      totalPages: result.pagination.totalPages,
    },
    groups: result.groups.map((group) => ({
      id: group.id,
      name: group.name,
      count: group.count,
    })),
    items: result.items.map((item) => sanitizeFeedEntry(item, siteOrigin)),
  };
}

// ============================================================================
// 2. get_briefing
// ============================================================================

export const getBriefingInputSchema = z.object({
  date: z.string().trim().optional(),
  channelId: z.string().trim().max(64).optional(),
  tag: z.enum(["all", "follow_up", "new_content"]).default("all"),
  limit: z.number().int().min(1).max(100).default(30),
});

export type GetBriefingInput = z.input<typeof getBriefingInputSchema>;

export async function getBriefingForService(
  rawInput: GetBriefingInput,
  options: { siteOrigin?: string; now?: Date } = {},
) {
  const parsed = getBriefingInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "速览查询参数无效。");
  }
  const input = parsed.data;
  const date = input.date ? validateStrictDate(input.date, "date") : getTodayDailyReportDate(options.now);
  const tag = normalizeEventBriefingTag(input.tag);

  const allBriefings = await getAllChannelEventBriefings({
    date,
    tag,
    now: options.now,
  });

  const matchingChannels = input.channelId
    ? allBriefings.channels.filter(({ channel }) => channel.id === input.channelId)
    : allBriefings.channels;

  const parentItemIds = matchingChannels.flatMap(({ entries }) =>
    entries
      .slice(0, input.limit)
      .flatMap((entry) =>
        entry.items
          .map((item) => item.parentItemId)
          .filter((parentId): parentId is string => Boolean(parentId)),
      ),
  );
  const parentOriginalUrlById = await listItemOriginalUrlsByIds(parentItemIds);
  const siteOrigin = options.siteOrigin ?? getSiteOrigin();

  return {
    date: allBriefings.date,
    timezone: allBriefings.timezone,
    tag: allBriefings.tag,
    generatedAt: allBriefings.generatedAt,
    limit: input.limit,
    channels: matchingChannels.map(({ channel, entries }) => {
      const limited = entries.slice(0, input.limit);
      return {
        id: channel.id,
        name: channel.name,
        sortOrder: channel.sortOrder,
        dailyReportMinQuota: channel.dailyReportMinQuota ?? null,
        limit: input.limit,
        totalCount: entries.length,
        returnedCount: limited.length,
        truncated: limited.length < entries.length,
        entries: limited.map((entry, index) => ({
          rank: index + 1,
          id: entry.id,
          type: entry.type,
          title: entry.title,
          summary: entry.summary,
          category: entry.eventType,
          rankScore: entry.rankScore,
          qualityScore: entry.qualityScore,
          sourceCount: entry.sourceCount,
          itemCount: entry.itemCount,
          newSourceCountOnDate: entry.newSourceCountOnDate,
          newItemCountOnDate: entry.newItemCountOnDate,
          isFollowUp: entry.isFollowUp,
          updatedAt: entry.latestEffectiveAt ?? entry.latestCreatedAt,
          siteUrl: new URL(entry.detailHref, siteOrigin).toString(),
          originalLinks: buildOriginalLinks(entry, parentOriginalUrlById),
        })),
      };
    }),
  };
}

// ============================================================================
// 3. get_daily_report
// ============================================================================

export const getDailyReportInputSchema = z.object({
  date: z.string().trim().optional(),
  includeMarkdown: z.boolean().default(false),
});

export type GetDailyReportInput = z.input<typeof getDailyReportInputSchema>;

export async function getDailyReportForService(
  rawInput: GetDailyReportInput,
  options: { siteOrigin?: string } = {},
) {
  const parsed = getDailyReportInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "日报查询参数无效。");
  }
  const input = parsed.data;
  const resolvedDate = input.date
    ? validateStrictDate(input.date, "date")
    : await resolveLatestPublishedDailyReportDate();

  const siteOrigin = options.siteOrigin ?? getSiteOrigin();

  if (!resolvedDate) {
    return {
      exists: false,
      status: null,
      date: null,
      timezone: DAILY_REPORT_TIMEZONE,
      title: null,
      openingSummary: null,
      closingThought: null,
      url: null,
      exportMarkdownUrl: null,
      renderedMarkdown: null,
      blocks: [],
      sources: [],
      excludedRecentDuplicates: [],
      publishedAt: null,
      generatedAt: null,
    };
  }

  const digestReport = await getPublishedDailyReportForDigest(resolvedDate);
  const report = digestReport?.report ?? null;
  const dailyReportUrl = new URL(`/daily/${resolvedDate}`, siteOrigin).toString();
  const exportMarkdownUrl = new URL(`/api/daily/${resolvedDate}/export.md`, siteOrigin).toString();

  if (!report || report.status !== "published") {
    return {
      exists: false,
      status: null,
      date: resolvedDate,
      timezone: DAILY_REPORT_TIMEZONE,
      title: null,
      openingSummary: null,
      closingThought: null,
      url: dailyReportUrl,
      exportMarkdownUrl,
      renderedMarkdown: null,
      blocks: [],
      sources: [],
      excludedRecentDuplicates: [],
      publishedAt: null,
      generatedAt: null,
    };
  }

  const normalizedContent = normalizeDailyReportContent(report.content);
  const renderedMarkdown = input.includeMarkdown ? buildDailyReportExportMarkdown(report) : null;

  return {
    exists: true,
    status: "published" as const,
    date: report.date,
    timezone: report.timezone,
    title: report.title,
    openingSummary: report.openingSummary,
    closingThought: report.closingThought,
    url: dailyReportUrl,
    exportMarkdownUrl,
    renderedMarkdown,
    blocks: sanitizeDailyReportBlocks(normalizedContent.blocks),
    excludedRecentDuplicates: digestReport?.excludedRecentDuplicates ?? [],
    sources: report.sources.map((source) => ({
      sourceNumber: source.sourceNumber,
      sourceName: source.sourceName,
      title: source.title,
      url: source.url,
      sectionName: source.sectionName,
      topic: source.topic,
      publishedAt: source.publishedAt ?? null,
    })),
    publishedAt: report.publishedAt,
    generatedAt: report.generatedAt,
  };
}

// ============================================================================
// 4. get_daily_quality
// ============================================================================

export const getDailyQualityInputSchema = z.object({
  date: z.string().trim().optional(),
});

export type GetDailyQualityInput = z.input<typeof getDailyQualityInputSchema>;

export async function getDailyQualityForService(rawInput: GetDailyQualityInput) {
  const parsed = getDailyQualityInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "单日质量查询参数无效。");
  }

  const { date, report, effectiveQualityId } = await resolvePublishedDailyReportEdition(parsed.data.date);
  if (!report || !effectiveQualityId) {
    return {
      date,
      timezone: DAILY_REPORT_TIMEZONE,
      published: false,
      tracked: false,
      status: "no_published_report" as const,
      title: null,
      publishedAt: null,
      generatedAt: null,
      funnel: null,
      rates: null,
      stageCounts: null,
      sections: null,
      review: null,
      candidateSummary: null,
    };
  }

  const qualityRow = await prisma.dailyQuality.findFirst({
    where: {
      id: effectiveQualityId,
      reportId: report.id,
      date: report.date,
    },
    select: {
      id: true,
      totals: true,
      metadata: true,
    },
  });

  if (!qualityRow) {
    return {
      date: report.date,
      timezone: report.timezone,
      published: true,
      tracked: false,
      status: "untracked" as const,
      title: report.title,
      publishedAt: report.publishedAt?.toISOString() ?? null,
      generatedAt: report.generatedAt.toISOString(),
      funnel: null,
      rates: null,
      stageCounts: null,
      sections: null,
      review: null,
      candidateSummary: null,
    };
  }

  const totals = JSON.parse(qualityRow.totals) as Totals;
  const rawMetadata = JSON.parse(qualityRow.metadata) as { historyScope?: string | null };

  const [totalCandidates, crossDayCandidates, reviewPendingCandidates] = await prisma.$transaction([
    prisma.dailyQualityCandidate.count({ where: { qualityId: qualityRow.id } }),
    prisma.dailyQualityCandidate.count({ where: { qualityId: qualityRow.id, crossDay: true } }),
    prisma.dailyQualityCandidate.count({
      where: {
        qualityId: qualityRow.id,
        cited: false,
        citation: "not_cited",
        relevance: { gte: 90 },
      },
    }),
  ]);

  return {
    date: report.date,
    timezone: report.timezone,
    published: true,
    tracked: true,
    status: "tracked" as const,
    title: report.title,
    publishedAt: report.publishedAt?.toISOString() ?? null,
    generatedAt: report.generatedAt.toISOString(),
    funnel: {
      pool: totals.pool,
      beforeSampling: totals.beforeSampling,
      sampled: totals.sampled,
      assessed: totals.assessed,
      passed: totals.passed,
      nominated: totals.nominated,
      topics: totals.topics,
      sources: totals.sources,
      cited: totals.cited,
      linked: totals.linked,
      missingSource: totals.missingSource,
      unresolvedNumbers: totals.unresolvedNumbers,
      topicsWithoutReferences: totals.topicsWithoutReferences,
      referencesKnown: totals.referencesKnown,
      hasAudit: totals.hasAudit,
    },
    rates: {
      top10Coverage: buildRatioMetric(totals.top),
      hotTopicCoverage: buildRatioMetric(totals.hot),
      lowRelevanceShare: buildRatioMetric(totals.low),
      assessDuplicateRate: buildAssessDuplicateRatio(totals),
    },
    stageCounts: totals.counts,
    sections: totals.breakdown.map((section) => ({
      key: section.key,
      min: section.min ?? null,
      recommended: section.recommended ?? null,
      suggested: section.suggested ?? null,
      max: section.max ?? null,
      supply: section.supply ?? null,
      nominated: section.nominated ?? null,
      retained: section.retained ?? null,
      actual: section.actual,
    })),
    review: {
      status: totals.review ?? null,
      partial: totals.partial ?? null,
      historyScope: rawMetadata.historyScope ?? null,
    },
    candidateSummary: {
      total: totalCandidates,
      crossDay: crossDayCandidates,
      reviewPending: totals.referencesKnown ? reviewPendingCandidates : null,
    },
  };
}

// ============================================================================
// 5. list_daily_candidates
// ============================================================================

export const CANDIDATE_STAGES = [
  "cited",
  "retained",
  "write_omitted",
  "section_cut",
  "global_cut",
  "cut_unknown",
  "plan_unselected",
  "assess_rejected",
  "assess_duplicate",
  "unsampled",
  "recent_duplicate",
  "current_duplicate",
  "no_daily_evidence",
  "unknown",
] as const;

export const listDailyCandidatesInputSchema = z.object({
  date: z.string().trim().optional(),
  scope: z
    .enum(["all", "cross_day", "review_pending", "top10_unselected", "hot_unselected", "low_relevance_cited", "cited"])
    .default("all"),
  crossDay: z.boolean().optional(),
  stage: z.enum(CANDIDATE_STAGES).optional(),
  citation: z.enum(["linked", "missing_source", "not_cited", "unknown"]).optional(),
  suggested: z.string().trim().max(64).optional(),
  cited: z.boolean().optional(),
  top: z.boolean().optional(),
  hot: z.boolean().optional(),
  review: z.boolean().optional(),
  low: z.boolean().optional(),
  minRelevance: z.number().int().min(0).max(100).optional(),
  q: z.string().trim().max(120).optional(),
  number: z.number().int().min(1).max(1000000).optional(),
  sort: z.enum(["ordinal_asc", "relevance_desc"]).default("ordinal_asc"),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
});

export type ListDailyCandidatesInput = z.input<typeof listDailyCandidatesInputSchema>;

function sanitizeCandidateEvidence(rawEvidenceJson: string) {
  let evidence: QualityEvidence;
  try {
    evidence = JSON.parse(rawEvidenceJson) as QualityEvidence;
  } catch {
    return null;
  }

  return {
    channelId: evidence.channelId ?? null,
    channelRank: evidence.channelRank ?? null,
    sourceName: evidence.sourceName ?? null,
    sourceCount: evidence.sourceCount ?? null,
    itemCount: evidence.itemCount ?? null,
    event: {
      type: evidence.eventType ?? null,
      subject: evidence.eventSubject ?? null,
      action: evidence.eventAction ?? null,
      object: evidence.eventObject ?? null,
      date: evidence.eventDate ?? null,
    },
    assessment: evidence.assessment
      ? {
          isWorthReading: evidence.assessment.isWorthReading,
          relevanceScore: evidence.assessment.relevanceScore,
          historyDecision: evidence.assessment.historyDecision,
          suggestedBlockKey: evidence.assessment.suggestedBlockKey,
          matchedRecentTopicTitle: evidence.assessment.matchedRecentTopicTitle,
        }
      : null,
    nomination: evidence.nomination
      ? {
          block: evidence.nomination.block,
          priority: evidence.nomination.priority,
          retained: evidence.nomination.retained,
        }
      : null,
    finalTopics: (evidence.final ?? []).map((entry) => ({
      block: entry.block,
      title: entry.title,
      sourceIds: entry.sourceIds,
    })),
    sources: (evidence.sources ?? []).map((source) => ({
      sourceNumber: source.sourceNumber,
      sourceName: source.sourceName,
      title: source.title,
    })),
    history: evidence.history
      ? {
          matchedTitle: evidence.history.matchedTitle,
          matchedDate: evidence.history.matchedDate,
          todayDistinct: evidence.history.todayDistinct,
          todayItems: evidence.history.todayItems,
          isFollowUp: evidence.history.isFollowUp,
          addedEvidenceSources: evidence.history.addedEvidenceSources,
          factIncrement: evidence.history.factIncrement,
          matches: (evidence.history.matches ?? []).map((match) => ({
            date: match.date,
            sourceName: match.sourceName ?? null,
            sectionName: match.sectionName ?? null,
            topic: match.topic ?? null,
            title: match.title,
            by: match.by,
          })),
        }
      : null,
  };
}

export async function listDailyCandidatesForService(rawInput: ListDailyCandidatesInput) {
  const parsed = listDailyCandidatesInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "候选查询参数无效。");
  }
  const input = parsed.data;

  // Map scope presets into filter flags
  const effectiveCrossDay = input.crossDay ?? (input.scope === "cross_day" ? true : undefined);
  const effectiveReview = input.review ?? (input.scope === "review_pending" ? true : false);
  const effectiveLow = input.low ?? (input.scope === "low_relevance_cited" ? true : false);
  const effectiveTop = input.top ?? (input.scope === "top10_unselected" ? true : false);
  const effectiveHot = input.hot ?? (input.scope === "hot_unselected" ? true : false);
  const effectiveCited =
    input.cited !== undefined
      ? input.cited
      : input.scope === "cited"
        ? true
        : input.scope === "top10_unselected" || input.scope === "hot_unselected"
          ? false
          : undefined;

  if (effectiveReview && (effectiveLow || effectiveCited === true)) {
    throw new ServiceQueryError("筛选条件冲突：高分未选不能与已引用或低相关已引用同时启用。");
  }
  if (effectiveLow && effectiveCited === false) {
    throw new ServiceQueryError("筛选条件冲突：低相关已引用要求 cited=true。");
  }

  const { date, report, effectiveQualityId } = await resolvePublishedDailyReportEdition(input.date);
  if (!report || !effectiveQualityId) {
    return {
      date,
      timezone: DAILY_REPORT_TIMEZONE,
      published: false,
      tracked: false,
      status: "no_published_report" as const,
      sort: input.sort,
      pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
      items: [],
    };
  }

  const qualityRow = await prisma.dailyQuality.findFirst({
    where: {
      id: effectiveQualityId,
      reportId: report.id,
      date: report.date,
    },
    select: { id: true },
  });

  if (!qualityRow) {
    return {
      date: report.date,
      timezone: report.timezone,
      published: true,
      tracked: false,
      status: "untracked" as const,
      sort: input.sort,
      pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
      items: [],
    };
  }

  const citationFilter =
    input.citation ??
    (effectiveReview || input.scope === "top10_unselected" || input.scope === "hot_unselected"
      ? "not_cited"
      : undefined);

  const citedFilter =
    effectiveLow
      ? true
      : effectiveReview
        ? false
        : effectiveCited;

  const relevanceFilter =
    effectiveReview || effectiveLow || input.minRelevance != null
      ? {
          gte: effectiveReview ? Math.max(90, input.minRelevance ?? 0) : input.minRelevance,
          lt: effectiveLow ? 60 : undefined,
        }
      : undefined;

  const where: Prisma.DailyQualityCandidateWhereInput = {
    qualityId: qualityRow.id,
    AND: effectiveHot
      ? {
          suggested: "hot-topics",
          relevance: { gte: 90 },
          stage: { notIn: ["assess_duplicate", "assess_rejected"] },
        }
      : undefined,
    crossDay: effectiveCrossDay,
    snapshotRank: effectiveTop ? { lte: 10 } : undefined,
    title: input.q ? { contains: input.q } : undefined,
    stage: input.stage,
    citation: citationFilter,
    suggested: input.suggested,
    number: input.number,
    cited: citedFilter,
    relevance: relevanceFilter,
  };

  const orderBy: Prisma.DailyQualityCandidateOrderByWithRelationInput[] =
    input.sort === "relevance_desc"
      ? [{ relevance: "desc" }, { ordinal: "desc" }]
      : [{ ordinal: "asc" }];

  const total = await prisma.dailyQualityCandidate.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / input.pageSize));
  const page = Math.min(input.page, totalPages);
  const skip = (page - 1) * input.pageSize;

  const rows = await prisma.dailyQualityCandidate.findMany({
    where,
    orderBy,
    skip,
    take: input.pageSize,
  });

  return {
    date: report.date,
    timezone: report.timezone,
    published: true,
    tracked: true,
    status: "tracked" as const,
    sort: input.sort,
    pagination: {
      page,
      pageSize: input.pageSize,
      total,
      totalPages,
    },
    items: rows.map((row) => ({
      ordinal: row.ordinal,
      poolRank: row.poolRank,
      snapshotRank: row.snapshotRank,
      number: row.number,
      clusterId: row.clusterId,
      itemId: row.itemId,
      title: row.title,
      score: row.score,
      relevance: row.relevance,
      suggested: row.suggested,
      stage: row.stage,
      cited: row.cited,
      citation: row.citation,
      crossDay: row.crossDay,
      evidence: sanitizeCandidateEvidence(row.evidence),
    })),
  };
}

// ============================================================================
// 6. get_quality_trend
// ============================================================================

export const getQualityTrendInputSchema = z.object({
  days: z.number().int().min(1).max(MAX_QUALITY_TREND_DAYS).default(7),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
});

export type GetQualityTrendInput = z.input<typeof getQualityTrendInputSchema>;

type PublicTrendRow = {
  date: string;
  publishedAt: Date | string | number | null;
  totals: string | null;
};

export async function getQualityTrendForService(
  rawInput: GetQualityTrendInput,
  options: { now?: Date } = {},
) {
  const parsed = getQualityTrendInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "质量趋势查询参数无效。");
  }
  const input = parsed.data;
  const to = input.to ? validateStrictDate(input.to, "to") : getTodayDailyReportDate(options.now);
  const from = input.from
    ? validateStrictDate(input.from, "from")
    : new Date(Date.parse(`${to}T00:00:00.000Z`) - (input.days - 1) * DAY_MS).toISOString().slice(0, 10);

  const span = Math.floor((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
  if (span < 1 || span > MAX_QUALITY_TREND_DAYS) {
    throw new ServiceQueryError(`日期范围应为 1 至 ${MAX_QUALITY_TREND_DAYS} 天。`);
  }

  const series = await prisma.$queryRaw<PublicTrendRow[]>`
    SELECT r.date, r.publishedAt, q.totals
    FROM daily_reports r
    LEFT JOIN daily_quality q
      ON q.id = coalesce('revision:' || r.currentRevisionId, 'legacy:' || r.id)
     AND q.reportId = r.id
    WHERE r.status = 'published'
      AND r.timezone = ${DAILY_REPORT_TIMEZONE}
      AND r.date BETWEEN ${from} AND ${to}
    ORDER BY r.date ASC, r.timezone ASC
    LIMIT ${span}
  `;

  const sums: Record<string, number> = {};
  const knownDays: Record<string, number> = {};
  const stageCounts: Record<string, number> = {};
  const stageKnownDays: Record<string, number> = {};

  function addMetric(key: string, value: number | null | undefined) {
    if (value == null) return;
    sums[key] = (sums[key] ?? 0) + value;
    knownDays[key] = (knownDays[key] ?? 0) + 1;
  }

  let topNum = 0;
  let topDen = 0;
  let topKnownDays = 0;
  let hotNum = 0;
  let hotDen = 0;
  let hotKnownDays = 0;
  let lowNum = 0;
  let lowDen = 0;
  let lowKnownDays = 0;
  let dupNum = 0;
  let dupDen = 0;
  let dupKnownDays = 0;

  const points = series.map((row) => {
    const totals = row.totals ? (JSON.parse(row.totals) as Totals) : null;
    if (!totals) {
      return {
        date: row.date,
        publishedAt: toIsoOrNull(row.publishedAt),
        tracked: false,
        totals: null,
        rates: null,
        stageCounts: null,
      };
    }

    for (const key of [
      "pool",
      "beforeSampling",
      "sampled",
      "assessed",
      "passed",
      "nominated",
      "topics",
      "sources",
      "cited",
      "linked",
      "missingSource",
    ] as const) {
      addMetric(key, totals[key]);
    }

    if (totals.top) {
      topNum += totals.top[0];
      topDen += totals.top[1];
      topKnownDays += 1;
    }
    if (totals.hot) {
      hotNum += totals.hot[0];
      hotDen += totals.hot[1];
      hotKnownDays += 1;
    }
    if (totals.low) {
      lowNum += totals.low[0];
      lowDen += totals.low[1];
      lowKnownDays += 1;
    }

    const dupRatio = buildAssessDuplicateRatio(totals);
    if (dupRatio.status !== "unknown" && dupRatio.numerator != null && dupRatio.denominator != null) {
      dupNum += dupRatio.numerator;
      dupDen += dupRatio.denominator;
      dupKnownDays += 1;
    }

    for (const [stage, count] of Object.entries(totals.counts)) {
      stageCounts[stage] = (stageCounts[stage] ?? 0) + count;
      stageKnownDays[stage] = (stageKnownDays[stage] ?? 0) + 1;
    }

    return {
      date: row.date,
      publishedAt: toIsoOrNull(row.publishedAt),
      tracked: true,
      totals: {
        pool: totals.pool,
        beforeSampling: totals.beforeSampling,
        sampled: totals.sampled,
        assessed: totals.assessed,
        passed: totals.passed,
        nominated: totals.nominated,
        topics: totals.topics,
        sources: totals.sources,
        cited: totals.cited,
        linked: totals.linked,
        missingSource: totals.missingSource,
        referencesKnown: totals.referencesKnown,
        review: totals.review ?? null,
        partial: totals.partial ?? null,
      },
      rates: {
        top10Coverage: buildRatioMetric(totals.top),
        hotTopicCoverage: buildRatioMetric(totals.hot),
        lowRelevanceShare: buildRatioMetric(totals.low),
        assessDuplicateRate: dupRatio,
      },
      stageCounts: totals.counts,
    };
  });

  const trackedDays = points.filter((p) => p.tracked).length;
  const untrackedDays = points.length - trackedDays;

  return {
    from,
    to,
    timezone: DAILY_REPORT_TIMEZONE,
    days: span,
    publishedDays: points.length,
    trackedDays,
    untrackedDays,
    sums,
    knownDays,
    stageCounts,
    stageKnownDays,
    rates: {
      top10Coverage: {
        ...(topKnownDays > 0 ? buildRatioMetric([topNum, topDen]) : buildRatioMetric(null)),
        knownDays: topKnownDays,
      },
      hotTopicCoverage: {
        ...(hotKnownDays > 0 ? buildRatioMetric([hotNum, hotDen]) : buildRatioMetric(null)),
        knownDays: hotKnownDays,
      },
      lowRelevanceShare: {
        ...(lowKnownDays > 0 ? buildRatioMetric([lowNum, lowDen]) : buildRatioMetric(null)),
        knownDays: lowKnownDays,
      },
      assessDuplicateRate: {
        ...(dupKnownDays > 0 ? buildRatioMetric([dupNum, dupDen]) : buildRatioMetric(null)),
        knownDays: dupKnownDays,
      },
    },
    points,
  };
}

// ============================================================================
// 7. get_source_stats (Physical SQL filtering, sorting & pagination)
// ============================================================================

const SOURCE_INACTIVITY_BUCKETS: ReadonlyArray<{
  key: SourceInactivityBucketKey;
  label: string;
  minDays: number;
  maxDays: number | null;
}> = [
  { key: "day", label: "1天", minDays: 1, maxDays: 7 },
  { key: "week", label: "1周", minDays: 7, maxDays: 30 },
  { key: "month", label: "1月", minDays: 30, maxDays: 90 },
  { key: "quarter", label: "3月", minDays: 90, maxDays: 180 },
  { key: "half_year", label: "6月", minDays: 180, maxDays: 365 },
  { key: "year", label: "1年", minDays: 365, maxDays: null },
];

export const getSourceStatsInputSchema = z.object({
  healthStatus: z.enum(["all", "healthy", "failed", "unknown"]).default("all"),
  inactivity: z.enum(["all", "day", "week", "month", "quarter", "half_year", "year"]).default("all"),
  groupId: z.string().trim().max(64).optional(),
  groupName: z.string().trim().max(64).optional(),
  search: z.string().trim().max(120).optional(),
  sort: z.enum(["oldest_update", "latest_update", "item_count_desc", "name_asc"]).default("oldest_update"),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
});

export type GetSourceStatsInput = z.input<typeof getSourceStatsInputSchema>;

type SourceStatsSummaryRow = {
  totalEnabled: bigint;
  healthyCount: bigint;
  failedCount: bigint;
  unknownCount: bigint;
  trackedInactivityCount: bigint;
  untrackedInactivityCount: bigint;
  bucketDay: bigint;
  bucketWeek: bigint;
  bucketMonth: bigint;
  bucketQuarter: bigint;
  bucketHalfYear: bigint;
  bucketYear: bigint;
};

type SourceStatsGroupRow = {
  groupId: string | null;
  groupName: string;
  count: bigint;
};

type SourceStatsEntryRow = {
  id: string;
  name: string;
  siteUrl: string;
  groupId: string | null;
  groupName: string | null;
  healthStatus: string;
  healthCheckedAt: Date | string | number | null;
  lastFetchedAt: Date | string | number | null;
  lastItemCreatedAtMs: number | bigint | null;
  inactiveDays: number | bigint | null;
  itemCount: bigint;
  displayableItemCount: bigint;
  recent7dItemCount: bigint;
  isPrimary: number | boolean;
  weight: number | bigint;
};

function sqlDateToEpochMs(colSql: Prisma.Sql) {
  return Prisma.sql`CASE
    WHEN ${colSql} IS NULL THEN NULL
    WHEN typeof(${colSql}) IN ('integer', 'real') THEN CAST(${colSql} AS INTEGER)
    WHEN julianday(${colSql}) IS NOT NULL THEN CAST(ROUND((julianday(${colSql}) - 2440587.5) * 86400000.0) AS INTEGER)
    ELSE NULL
  END`;
}

function normalizeHealthStatus(value: string): SourceMonitorHealthStatus {
  if (value === "healthy" || value === "failed") {
    return value;
  }
  return "unknown";
}

export async function getSourceStatsForService(
  rawInput: GetSourceStatsInput,
  options: { now?: Date } = {},
) {
  const parsed = getSourceStatsInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "信源统计查询参数无效。");
  }
  const input = parsed.data;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const recent7dCutoffMs = nowMs - 7 * DAY_MS;

  const baseCte = Prisma.sql`
    WITH item_stats AS (
      SELECT
        i."sourceId" AS "sourceId",
        COUNT(*) AS "itemCount",
        SUM(
          CASE
            WHEN i.status = 'processed'
             AND i."moderationStatus" IN ('allowed', 'restored')
             AND i."isAggregation" = 0
            THEN 1 ELSE 0
          END
        ) AS "displayableItemCount",
        SUM(
          CASE
            WHEN i.status = 'processed'
             AND i."moderationStatus" IN ('allowed', 'restored')
             AND i."isAggregation" = 0
             AND ${sqlDateToEpochMs(Prisma.sql`i."createdAt"`)} >= ${recent7dCutoffMs}
            THEN 1 ELSE 0
          END
        ) AS "recent7dItemCount",
        MAX(${sqlDateToEpochMs(Prisma.sql`i."createdAt"`)}) AS "lastItemCreatedAtMs"
      FROM "items" i
      GROUP BY i."sourceId"
    ),
    source_metrics AS (
      SELECT
        s.id AS id,
        s.name AS name,
        s."siteUrl" AS "siteUrl",
        s."groupId" AS "groupId",
        g.name AS "groupName",
        CASE
          WHEN s."healthStatus" IN ('healthy', 'failed') THEN s."healthStatus"
          ELSE 'unknown'
        END AS "healthStatus",
        s."healthCheckedAt" AS "healthCheckedAt",
        s."lastFetchedAt" AS "lastFetchedAt",
        s."isPrimary" AS "isPrimary",
        s.weight AS weight,
        COALESCE(st."itemCount", 0) AS "itemCount",
        COALESCE(st."displayableItemCount", 0) AS "displayableItemCount",
        COALESCE(st."recent7dItemCount", 0) AS "recent7dItemCount",
        st."lastItemCreatedAtMs" AS "lastItemCreatedAtMs",
        CASE
          WHEN st."lastItemCreatedAtMs" IS NULL THEN NULL
          ELSE MAX(0, CAST((${nowMs} - st."lastItemCreatedAtMs") / ${DAY_MS} AS INTEGER))
        END AS "inactiveDays"
      FROM "sources" s
      LEFT JOIN "source_groups" g ON g.id = s."groupId"
      LEFT JOIN item_stats st ON st."sourceId" = s.id
      WHERE s.enabled = 1
    )
  `;

  const whereClauses: Prisma.Sql[] = [Prisma.sql`1 = 1`];
  if (input.healthStatus !== "all") {
    whereClauses.push(Prisma.sql`"healthStatus" = ${input.healthStatus}`);
  }
  if (input.groupId) {
    whereClauses.push(Prisma.sql`"groupId" = ${input.groupId}`);
  }
  if (input.groupName) {
    if (input.groupName === "未分组") {
      whereClauses.push(Prisma.sql`"groupName" IS NULL`);
    } else {
      whereClauses.push(Prisma.sql`"groupName" = ${input.groupName}`);
    }
  }
  if (input.search) {
    const pattern = `%${input.search}%`;
    whereClauses.push(Prisma.sql`(name LIKE ${pattern} OR "siteUrl" LIKE ${pattern})`);
  }
  if (input.inactivity !== "all") {
    const bucket = SOURCE_INACTIVITY_BUCKETS.find((b) => b.key === input.inactivity);
    if (bucket) {
      if (bucket.maxDays === null) {
        whereClauses.push(Prisma.sql`("inactiveDays" IS NULL OR "inactiveDays" >= ${bucket.minDays})`);
      } else {
        whereClauses.push(
          Prisma.sql`("inactiveDays" IS NOT NULL AND "inactiveDays" >= ${bucket.minDays} AND "inactiveDays" < ${bucket.maxDays})`,
        );
      }
    }
  }

  const whereSql = Prisma.join(whereClauses, " AND ");

  const orderBySql = (() => {
    switch (input.sort) {
      case "latest_update":
        return Prisma.sql`ORDER BY CASE WHEN "lastItemCreatedAtMs" IS NULL THEN 1 ELSE 0 END ASC, "lastItemCreatedAtMs" DESC, name ASC, id ASC`;
      case "item_count_desc":
        return Prisma.sql`ORDER BY "displayableItemCount" DESC, "itemCount" DESC, name ASC, id ASC`;
      case "name_asc":
        return Prisma.sql`ORDER BY name ASC, id ASC`;
      case "oldest_update":
      default:
        return Prisma.sql`ORDER BY CASE WHEN "lastItemCreatedAtMs" IS NULL THEN 0 ELSE 1 END ASC, "lastItemCreatedAtMs" ASC, name ASC, id ASC`;
    }
  })();

  const [summaryRows, groupRows, filteredCountRows] = await Promise.all([
    prisma.$queryRaw<SourceStatsSummaryRow[]>`
      ${baseCte}
      SELECT
        COUNT(*) AS "totalEnabled",
        SUM(CASE WHEN "healthStatus" = 'healthy' THEN 1 ELSE 0 END) AS "healthyCount",
        SUM(CASE WHEN "healthStatus" = 'failed' THEN 1 ELSE 0 END) AS "failedCount",
        SUM(CASE WHEN "healthStatus" = 'unknown' THEN 1 ELSE 0 END) AS "unknownCount",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL THEN 1 ELSE 0 END) AS "trackedInactivityCount",
        SUM(CASE WHEN "inactiveDays" IS NULL THEN 1 ELSE 0 END) AS "untrackedInactivityCount",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL AND "inactiveDays" >= 1 AND "inactiveDays" < 7 THEN 1 ELSE 0 END) AS "bucketDay",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL AND "inactiveDays" >= 7 AND "inactiveDays" < 30 THEN 1 ELSE 0 END) AS "bucketWeek",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL AND "inactiveDays" >= 30 AND "inactiveDays" < 90 THEN 1 ELSE 0 END) AS "bucketMonth",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL AND "inactiveDays" >= 90 AND "inactiveDays" < 180 THEN 1 ELSE 0 END) AS "bucketQuarter",
        SUM(CASE WHEN "inactiveDays" IS NOT NULL AND "inactiveDays" >= 180 AND "inactiveDays" < 365 THEN 1 ELSE 0 END) AS "bucketHalfYear",
        SUM(CASE WHEN "inactiveDays" IS NULL OR "inactiveDays" >= 365 THEN 1 ELSE 0 END) AS "bucketYear"
      FROM source_metrics
    `,
    prisma.$queryRaw<SourceStatsGroupRow[]>`
      ${baseCte}
      SELECT
        "groupId",
        COALESCE("groupName", '未分组') AS "groupName",
        COUNT(*) AS count
      FROM source_metrics
      GROUP BY "groupId", COALESCE("groupName", '未分组')
      ORDER BY "groupName" ASC, COALESCE("groupId", '') ASC
    `,
    prisma.$queryRaw<Array<{ total: bigint }>>`
      ${baseCte}
      SELECT COUNT(*) AS total
      FROM source_metrics
      WHERE ${whereSql}
    `,
  ]);

  const totalFiltered = toSafeNumber(filteredCountRows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalFiltered / input.pageSize));
  const page = Math.min(input.page, totalPages);
  const offset = (page - 1) * input.pageSize;

  const pageRows = await prisma.$queryRaw<SourceStatsEntryRow[]>`
    ${baseCte}
    SELECT
      id,
      name,
      "siteUrl",
      "groupId",
      "groupName",
      "healthStatus",
      "healthCheckedAt",
      "lastFetchedAt",
      "lastItemCreatedAtMs",
      "inactiveDays",
      "itemCount",
      "displayableItemCount",
      "recent7dItemCount",
      "isPrimary",
      weight
    FROM source_metrics
    WHERE ${whereSql}
    ${orderBySql}
    LIMIT ${input.pageSize}
    OFFSET ${offset}
  `;

  const summary = summaryRows[0];
  const bucketCounts: Record<SourceInactivityBucketKey, number> = {
    day: toSafeNumber(summary?.bucketDay ?? 0),
    week: toSafeNumber(summary?.bucketWeek ?? 0),
    month: toSafeNumber(summary?.bucketMonth ?? 0),
    quarter: toSafeNumber(summary?.bucketQuarter ?? 0),
    half_year: toSafeNumber(summary?.bucketHalfYear ?? 0),
    year: toSafeNumber(summary?.bucketYear ?? 0),
  };

  return {
    generatedAt: now.toISOString(),
    sort: input.sort,
    summary: {
      totalEnabledSources: toSafeNumber(summary?.totalEnabled ?? 0),
      filteredSources: totalFiltered,
      healthyCount: toSafeNumber(summary?.healthyCount ?? 0),
      failedCount: toSafeNumber(summary?.failedCount ?? 0),
      unknownCount: toSafeNumber(summary?.unknownCount ?? 0),
      trackedInactivityCount: toSafeNumber(summary?.trackedInactivityCount ?? 0),
      untrackedInactivityCount: toSafeNumber(summary?.untrackedInactivityCount ?? 0),
    },
    inactivityBuckets: SOURCE_INACTIVITY_BUCKETS.map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      minDays: bucket.minDays,
      maxDays: bucket.maxDays,
      count: bucketCounts[bucket.key],
    })),
    groups: groupRows.map((row) => ({
      id: row.groupId,
      name: row.groupName,
      count: toSafeNumber(row.count),
    })),
    pagination: {
      page,
      pageSize: input.pageSize,
      total: totalFiltered,
      totalPages,
    },
    sources: pageRows.map((row) => ({
      id: row.id,
      name: row.name,
      siteUrl: row.siteUrl,
      groupId: row.groupId,
      groupName: row.groupName,
      healthStatus: normalizeHealthStatus(row.healthStatus),
      hasHealthError: row.healthStatus === "failed",
      healthCheckedAt: toIsoOrNull(row.healthCheckedAt),
      lastFetchedAt: toIsoOrNull(row.lastFetchedAt),
      lastItemCreatedAt:
        row.lastItemCreatedAtMs != null ? toIsoOrNull(toSafeNumber(row.lastItemCreatedAtMs)) : null,
      inactiveDays: row.inactiveDays != null ? toSafeNumber(row.inactiveDays) : null,
      itemCount: toSafeNumber(row.itemCount),
      displayableItemCount: toSafeNumber(row.displayableItemCount),
      recent7dItemCount: toSafeNumber(row.recent7dItemCount),
      isPrimary: Boolean(row.isPrimary),
      weight: toSafeNumber(row.weight),
    })),
  };
}

// ============================================================================
// 8. get_event_timeline (Verifiable relations & chronological items)
// ============================================================================

export const getEventTimelineInputSchema = z
  .object({
    clusterId: z.string().trim().min(1).max(64).optional(),
    itemId: z.string().trim().min(1).max(64).optional(),
    order: z.enum(["asc", "desc"]).default("asc"),
    page: z.number().int().min(1).max(1000).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
  })
  .refine((data) => Boolean(data.clusterId || data.itemId), {
    message: "请至少提供 clusterId 或 itemId。",
  });

export type GetEventTimelineInput = z.input<typeof getEventTimelineInputSchema>;

type TimelineItemRow = {
  id: string;
  originalTitle: string;
  translatedTitle: string | null;
  summaryText: string | null;
  rssExcerpt: string | null;
  originalUrl: string;
  author: string | null;
  publishedAt: Date | string | number;
  publishedAtKnown: number | boolean;
  createdAt: Date | string | number;
  effectiveAtMs: number | bigint;
  qualityScore: number | bigint;
  eventType: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
  sourceName: string;
  sourceSiteUrl: string;
};

type RelatedFollowUpClusterRow = {
  otherId: string;
  title: string;
  summary: string;
  latestPublishedAt: Date | string | number;
  decisionSource: string;
  decidedAt: Date | string | number;
};

type PublishedDailyAppearanceRow = {
  date: string;
  title: string;
  publishedAt: Date | string | number | null;
  sectionName: string | null;
  topic: string | null;
};

export async function getEventTimelineForService(
  rawInput: GetEventTimelineInput,
  options: { siteOrigin?: string } = {},
) {
  const parsed = getEventTimelineInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceQueryError(parsed.error.issues[0]?.message ?? "事件时间线参数无效。");
  }
  const input = parsed.data;
  const siteOrigin = options.siteOrigin ?? getSiteOrigin();

  let targetClusterId = input.clusterId ?? null;

  if (!targetClusterId && input.itemId) {
    const item = await prisma.item.findFirst({
      where: {
        id: input.itemId,
        status: "processed",
        moderationStatus: { in: [...DISPLAYABLE_MODERATION_STATUSES] },
        isAggregation: false,
        source: { is: { enabled: true } },
      },
      select: {
        id: true,
        clusterId: true,
        originalTitle: true,
        translatedTitle: true,
        summaryText: true,
        rssExcerpt: true,
        originalUrl: true,
        author: true,
        publishedAt: true,
        publishedAtKnown: true,
        createdAt: true,
        qualityScore: true,
        eventType: true,
        eventSubject: true,
        eventAction: true,
        eventObject: true,
        eventDate: true,
        source: { select: { name: true, siteUrl: true } },
        cluster: { select: { id: true, status: true } },
      },
    });

    if (!item) {
      return {
        found: false,
        kind: null,
        event: null,
        pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
        timeline: [],
        relatedEvents: [],
        publishedDailyAppearances: [],
      };
    }

    if (item.clusterId && item.cluster?.status === "active") {
      targetClusterId = item.clusterId;
    } else if (item.clusterId && item.cluster?.status !== "active") {
      return {
        found: false,
        kind: null,
        event: null,
        pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
        timeline: [],
        relatedEvents: [],
        publishedDailyAppearances: [],
      };
    } else {
      const effectiveAt = item.publishedAtKnown ? item.publishedAt : item.createdAt;
      const appearances = await prisma.dailyReportSource.findMany({
        where: {
          itemId: item.id,
          dailyReport: { status: "published", timezone: DAILY_REPORT_TIMEZONE },
        },
        select: {
          sectionName: true,
          topic: true,
          dailyReport: { select: { date: true, title: true, publishedAt: true } },
        },
        orderBy: [{ dailyReport: { date: "asc" } }, { sourceNumber: "asc" }],
      });

      return {
        found: true,
        kind: "single" as const,
        event: {
          id: item.id,
          type: "single" as const,
          title: getDisplayTitle(item.originalTitle, item.translatedTitle),
          summary: getDisplaySummary(item.summaryText, item.rssExcerpt, null),
          score: item.qualityScore,
          itemCount: 1,
          sourceCount: 1,
          eventType: item.eventType,
          eventSubject: item.eventSubject,
          eventAction: item.eventAction,
          eventObject: item.eventObject,
          eventDate: item.eventDate,
          earliestEffectiveAt: effectiveAt.toISOString(),
          latestEffectiveAt: effectiveAt.toISOString(),
          siteUrl: new URL(`/?entryKeys=${encodeURIComponent(`single:${item.id}`)}`, siteOrigin).toString(),
        },
        pagination: { page: 1, pageSize: input.pageSize, total: 1, totalPages: 1 },
        timeline: [
          {
            id: item.id,
            title: getDisplayTitle(item.originalTitle, item.translatedTitle),
            summary: getDisplaySummary(item.summaryText, item.rssExcerpt, null),
            originalUrl: item.originalUrl,
            sourceName: item.source.name,
            author: item.author ?? null,
            publishedAt: item.publishedAt.toISOString(),
            publishedAtKnown: item.publishedAtKnown,
            createdAt: item.createdAt.toISOString(),
            effectiveAt: effectiveAt.toISOString(),
            timeSource: item.publishedAtKnown ? ("published_at" as const) : ("captured_at" as const),
            qualityScore: item.qualityScore,
            eventType: item.eventType,
            eventSubject: item.eventSubject,
            eventAction: item.eventAction,
            eventObject: item.eventObject,
            eventDate: item.eventDate,
            relation: "standalone_article" as const,
          },
        ],
        relatedEvents: [],
        publishedDailyAppearances: appearances.map((a) => ({
          date: a.dailyReport.date,
          reportTitle: a.dailyReport.title,
          publishedAt: a.dailyReport.publishedAt?.toISOString() ?? null,
          sectionName: a.sectionName,
          topic: a.topic,
          relation: "cited_in_published_daily" as const,
        })),
      };
    }
  }

  if (!targetClusterId) {
    throw new ServiceQueryError("请提供有效的 clusterId 或 itemId。");
  }

  const cluster = await prisma.contentCluster.findFirst({
    where: {
      id: targetClusterId,
      status: "active",
    },
    select: {
      id: true,
      title: true,
      summary: true,
      score: true,
      displayQualityScore: true,
      latestPublishedAt: true,
      eventType: true,
      eventSubject: true,
      eventAction: true,
      eventObject: true,
      eventDate: true,
    },
  });

  if (!cluster) {
    return {
      found: false,
      kind: null,
      event: null,
      pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
      timeline: [],
      relatedEvents: [],
      publishedDailyAppearances: [],
    };
  }

  const effectiveAtExpr = Prisma.sql`CASE
    WHEN i."publishedAtKnown" = 1 THEN ${sqlDateToEpochMs(Prisma.sql`i."publishedAt"`)}
    ELSE ${sqlDateToEpochMs(Prisma.sql`i."createdAt"`)}
  END`;

  const [statsRows, relatedFollowUps, dailyAppearances] = await Promise.all([
    prisma.$queryRaw<
      Array<{
        totalItems: bigint;
        sourceCount: bigint;
        earliestMs: number | bigint | null;
        latestMs: number | bigint | null;
      }>
    >`
      SELECT
        COUNT(*) AS "totalItems",
        COUNT(DISTINCT i."sourceId") AS "sourceCount",
        MIN(${effectiveAtExpr}) AS "earliestMs",
        MAX(${effectiveAtExpr}) AS "latestMs"
      FROM "items" i
      INNER JOIN "sources" s ON s.id = i."sourceId"
      WHERE i."clusterId" = ${cluster.id}
        AND i.status = 'processed'
        AND i."moderationStatus" IN ('allowed', 'restored')
        AND i."isAggregation" = 0
        AND s.enabled = 1
    `,
    // Only return verifiable, active cluster_pair follow_up relations recorded in cluster_decisions.
    prisma.$queryRaw<RelatedFollowUpClusterRow[]>`
      SELECT
        other.id AS "otherId",
        other.title AS title,
        other.summary AS summary,
        other."latestPublishedAt" AS "latestPublishedAt",
        d.source AS "decisionSource",
        d."createdAt" AS "decidedAt"
      FROM "cluster_decisions" d
      INNER JOIN "content_clusters" other
        ON other.id = CASE
          WHEN d."leftClusterId" = ${cluster.id} THEN d."rightClusterId"
          ELSE d."leftClusterId"
        END
      WHERE d.kind = 'cluster_pair'
        AND d.relation = 'follow_up'
        AND d."appliedAt" IS NULL
        AND other.status = 'active'
        AND (d."leftClusterId" = ${cluster.id} OR d."rightClusterId" = ${cluster.id})
        AND EXISTS (
          SELECT 1
          FROM "items" oi
          INNER JOIN "sources" os ON os.id = oi."sourceId"
          WHERE oi."clusterId" = other.id
            AND oi.status = 'processed'
            AND oi."moderationStatus" IN ('allowed', 'restored')
            AND oi."isAggregation" = 0
            AND os.enabled = 1
        )
      ORDER BY other."latestPublishedAt" ASC, other.id ASC
      LIMIT 20
    `,
    prisma.$queryRaw<PublishedDailyAppearanceRow[]>`
      SELECT DISTINCT
        dr.date AS date,
        dr.title AS title,
        dr."publishedAt" AS "publishedAt",
        drs."sectionName" AS "sectionName",
        drs.topic AS topic
      FROM "daily_report_sources" drs
      INNER JOIN "daily_reports" dr ON dr.id = drs."dailyReportId"
      WHERE drs."clusterId" = ${cluster.id}
        AND dr.status = 'published'
        AND dr.timezone = ${DAILY_REPORT_TIMEZONE}
      ORDER BY dr.date ASC, COALESCE(drs."sourceNumber", 0) ASC
      LIMIT 30
    `,
  ]);

  const totalItems = toSafeNumber(statsRows[0]?.totalItems ?? 0);
  if (totalItems === 0) {
    return {
      found: false,
      kind: null,
      event: null,
      pagination: { page: input.page, pageSize: input.pageSize, total: 0, totalPages: 1 },
      timeline: [],
      relatedEvents: [],
      publishedDailyAppearances: [],
    };
  }

  const totalPages = Math.max(1, Math.ceil(totalItems / input.pageSize));
  const page = Math.min(input.page, totalPages);
  const offset = (page - 1) * input.pageSize;

  const orderBySql =
    input.order === "desc"
      ? Prisma.sql`ORDER BY "effectiveAtMs" DESC, ${sqlDateToEpochMs(Prisma.sql`i."createdAt"`)} DESC, i.id DESC`
      : Prisma.sql`ORDER BY "effectiveAtMs" ASC, ${sqlDateToEpochMs(Prisma.sql`i."createdAt"`)} ASC, i.id ASC`;

  const itemRows = await prisma.$queryRaw<TimelineItemRow[]>`
    SELECT
      i.id AS id,
      i."originalTitle" AS "originalTitle",
      i."translatedTitle" AS "translatedTitle",
      i."summaryText" AS "summaryText",
      i."rssExcerpt" AS "rssExcerpt",
      i."originalUrl" AS "originalUrl",
      i.author AS author,
      i."publishedAt" AS "publishedAt",
      i."publishedAtKnown" AS "publishedAtKnown",
      i."createdAt" AS "createdAt",
      ${effectiveAtExpr} AS "effectiveAtMs",
      i."qualityScore" AS "qualityScore",
      i."eventType" AS "eventType",
      i."eventSubject" AS "eventSubject",
      i."eventAction" AS "eventAction",
      i."eventObject" AS "eventObject",
      i."eventDate" AS "eventDate",
      s.name AS "sourceName",
      s."siteUrl" AS "sourceSiteUrl"
    FROM "items" i
    INNER JOIN "sources" s ON s.id = i."sourceId"
    WHERE i."clusterId" = ${cluster.id}
      AND i.status = 'processed'
      AND i."moderationStatus" IN ('allowed', 'restored')
      AND i."isAggregation" = 0
      AND s.enabled = 1
    ${orderBySql}
    LIMIT ${input.pageSize}
    OFFSET ${offset}
  `;

  // Deduplicate relatedEvents by clusterId in case duplicate decision rows exist
  const seenRelated = new Set<string>();
  const relatedEvents = relatedFollowUps.flatMap((row) => {
    if (seenRelated.has(row.otherId)) {
      return [];
    }
    seenRelated.add(row.otherId);
    return [
      {
        clusterId: row.otherId,
        title: row.title,
        summary: row.summary,
        latestPublishedAt: toIsoOrNull(row.latestPublishedAt),
        relation: "follow_up" as const,
        evidenceSource: row.decisionSource,
        decidedAt: toIsoOrNull(row.decidedAt),
        siteUrl: new URL(`/?entryKeys=${encodeURIComponent(`cluster:${row.otherId}`)}`, siteOrigin).toString(),
      },
    ];
  });

  const earliestMs = statsRows[0]?.earliestMs;
  const latestMs = statsRows[0]?.latestMs;

  return {
    found: true,
    kind: "cluster" as const,
    event: {
      id: cluster.id,
      type: "cluster" as const,
      title: cluster.title,
      summary: cluster.summary,
      score: cluster.displayQualityScore || cluster.score,
      itemCount: totalItems,
      sourceCount: toSafeNumber(statsRows[0]?.sourceCount ?? 0),
      eventType: cluster.eventType,
      eventSubject: cluster.eventSubject,
      eventAction: cluster.eventAction,
      eventObject: cluster.eventObject,
      eventDate: cluster.eventDate,
      earliestEffectiveAt: earliestMs != null ? toIsoOrNull(toSafeNumber(earliestMs)) : null,
      latestEffectiveAt: latestMs != null ? toIsoOrNull(toSafeNumber(latestMs)) : null,
      siteUrl: new URL(`/?entryKeys=${encodeURIComponent(`cluster:${cluster.id}`)}`, siteOrigin).toString(),
    },
    pagination: {
      page,
      pageSize: input.pageSize,
      total: totalItems,
      totalPages,
    },
    timeline: itemRows.map((row) => {
      const known = Boolean(row.publishedAtKnown);
      return {
        id: row.id,
        title: getDisplayTitle(row.originalTitle, row.translatedTitle),
        summary: getDisplaySummary(row.summaryText, row.rssExcerpt, null),
        originalUrl: row.originalUrl,
        sourceName: row.sourceName,
        author: row.author ?? null,
        publishedAt: toIsoOrNull(row.publishedAt),
        publishedAtKnown: known,
        createdAt: toIsoOrNull(row.createdAt),
        effectiveAt: toIsoOrNull(toSafeNumber(row.effectiveAtMs)),
        timeSource: known ? ("published_at" as const) : ("captured_at" as const),
        qualityScore: toSafeNumber(row.qualityScore),
        eventType: row.eventType,
        eventSubject: row.eventSubject,
        eventAction: row.eventAction,
        eventObject: row.eventObject,
        eventDate: row.eventDate,
        relation: "member_article" as const,
      };
    }),
    relatedEvents,
    publishedDailyAppearances: dailyAppearances.map((a) => ({
      date: a.date,
      reportTitle: a.title,
      publishedAt: toIsoOrNull(a.publishedAt),
      sectionName: a.sectionName,
      topic: a.topic,
      relation: "cited_in_published_daily" as const,
    })),
  };
}

export const getPipelineSummaryInputSchema = z.object({
  start: z.string().regex(YYYY_MM_DD_REGEX),
  end: z.string().regex(YYYY_MM_DD_REGEX),
  groupBy: z.enum(["none", "day"]).default("none"),
}).strict();

export async function getPipelineSummaryForService(input: unknown) {
  const parsed = getPipelineSummaryInputSchema.safeParse(input);
  if (!parsed.success) throw new ServiceQueryError("需要 start、end（YYYY-MM-DD），groupBy 仅支持 none 或 day。");
  const { start, end, groupBy } = parsed.data;
  const rangeStart = getDailyReportDateRange(validateStrictDate(start, "start")).start;
  const rangeEndExclusive = getDailyReportDateRange(validateStrictDate(end, "end")).end;
  const dayCount = (rangeEndExclusive.getTime() - rangeStart.getTime()) / DAY_MS;
  if (dayCount < 1 || dayCount > 31 || end >= getTodayDailyReportDate()) {
    throw new ServiceQueryError("仅支持连续 1–31 个已结束的上海自然日。");
  }
  return readPipelineSummary({ start, end, groupBy, rangeStart, rangeEndExclusive, dayCount });
}
