import { areEquivalentContentUrls } from "@/lib/aggregation/persist";
import { normalizeDailyReportContent } from "@/lib/daily-report/content";
import { getTodayDailyReportDate, normalizeDailyReportDate } from "@/lib/daily-report/date";
import { buildDailyReportExportMarkdown } from "@/lib/daily-report/export";
import { getPublishedDailyReportForDigest } from "@/lib/daily-report/repository";
import { normalizeDailyReportSourceUrl } from "@/lib/daily-report/source-url";
import { DAILY_REPORT_TIMEZONE } from "@/lib/daily-report/types";
import { withEventBriefingCache } from "@/lib/events/cache";
import { listItemOriginalUrlsByIds } from "@/lib/events/repository";
import { getAllChannelEventBriefings } from "@/lib/events/service";
import type { EventBriefingEntryDTO } from "@/lib/events/types";
import { getSiteOrigin } from "@/lib/seo/metadata";

export const dynamic = "force-dynamic";

const MIN_CHANNEL_LIMIT = 1;
const MAX_CHANNEL_LIMIT = 200;
const BOT_DIGEST_CACHE_PREFIX = "bot-digest:v2:";
const BOT_DIGEST_TODAY_CACHE_TTL_MS = 2 * 60 * 1000;
const BOT_DIGEST_HISTORICAL_CACHE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_CACHE_CONTROL = "public, s-maxage=120, stale-while-revalidate=300";

function parsePositiveLimit(raw: string, fieldName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${fieldName} 需为 ${MIN_CHANNEL_LIMIT}-${MAX_CHANNEL_LIMIT} 的正整数。`);
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_CHANNEL_LIMIT || parsed > MAX_CHANNEL_LIMIT) {
    throw new Error(`${fieldName} 需为 ${MIN_CHANNEL_LIMIT}-${MAX_CHANNEL_LIMIT} 的正整数。`);
  }

  return parsed;
}

function parseDefaultLimit(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") {
    return null;
  }

  return parsePositiveLimit(raw, "limit");
}

function parseChannelLimits(raw: string | null): Map<string, number> {
  const limits = new Map<string, number>();
  if (raw === null || raw.trim() === "") {
    return limits;
  }

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error("channelLimits 格式不合法，需为逗号分隔的 channelId:limit 映射。");
    }

    const segments = trimmed.split(":");
    if (segments.length !== 2) {
      throw new Error("channelLimits 格式不合法，需为逗号分隔的 channelId:limit 映射。");
    }

    const channelId = segments[0]!.trim();
    const rawLimit = segments[1]!.trim();
    if (!channelId || /\s/.test(channelId)) {
      throw new Error("channelLimits 格式不合法，频道 ID 不能为空或包含空白字符。");
    }

    limits.set(channelId, parsePositiveLimit(rawLimit, `channelLimits[${channelId}]`));
  }

  return limits;
}

function parseIncludeMarkdown(raw: string | null) {
  if (raw === null || raw.trim() === "") {
    return true;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === "0" || normalized === "false") {
    return false;
  }

  return true;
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

function toDigestBriefingEntry(
  entry: EventBriefingEntryDTO,
  rank: number,
  siteOrigin: string,
  parentOriginalUrlById: ReadonlyMap<string, string>,
) {
  return {
    rank,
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
  };
}

async function loadDailyDigestBase(date: string) {
  const today = getTodayDailyReportDate();
  const ttlMs = date < today ? BOT_DIGEST_HISTORICAL_CACHE_TTL_MS : BOT_DIGEST_TODAY_CACHE_TTL_MS;

  return withEventBriefingCache(
    `${BOT_DIGEST_CACHE_PREFIX}${date}`,
    async () => {
      const [digestReport, allBriefings] = await Promise.all([
        getPublishedDailyReportForDigest(date),
        getAllChannelEventBriefings({ date, tag: "all" }),
      ]);
      const report = digestReport?.report ?? null;
      const excludedRecentDuplicates = digestReport?.excludedRecentDuplicates ?? [];
      const parentItemIds = allBriefings.channels.flatMap(({ entries }) =>
        entries.flatMap((entry) =>
          entry.items
            .map((item) => item.parentItemId)
            .filter((parentId): parentId is string => Boolean(parentId)),
        ),
      );
      const parentOriginalUrlById = await listItemOriginalUrlsByIds(parentItemIds);

      return {
        report,
        excludedRecentDuplicates,
        renderedMarkdown: report ? buildDailyReportExportMarkdown(report) : null,
        blocks: report ? normalizeDailyReportContent(report.content).blocks : [],
        allBriefings,
        parentOriginalUrlById,
        generatedAt: new Date().toISOString(),
      };
    },
    ttlMs,
  );
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawDate = searchParams.get("date");
  let date: string;

  try {
    date = rawDate?.trim()
      ? normalizeDailyReportDate(rawDate)
      : getTodayDailyReportDate();
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "日期格式不合法，需为 YYYY-MM-DD。" },
      {
        status: 400,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }

  let defaultLimit: number | null;
  let channelLimitsMap: Map<string, number>;

  try {
    defaultLimit = parseDefaultLimit(searchParams.get("limit"));
    channelLimitsMap = parseChannelLimits(searchParams.get("channelLimits"));
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "limit 或 channelLimits 参数不合法。" },
      {
        status: 400,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const includeMarkdown = parseIncludeMarkdown(searchParams.get("includeMarkdown"));
  const siteOrigin = getSiteOrigin(request.headers);

  const {
    report,
    excludedRecentDuplicates,
    renderedMarkdown,
    blocks,
    allBriefings,
    parentOriginalUrlById,
    generatedAt,
  } = await loadDailyDigestBase(date);

  const dailyReportUrl = new URL(`/daily/${date}`, siteOrigin).toString();
  const exportMarkdownUrl = new URL(`/api/daily/${date}/export.md`, siteOrigin).toString();

  const dailyReport = report
    ? {
        exists: true,
        status: report.status,
        date: report.date,
        title: report.title,
        url: dailyReportUrl,
        exportMarkdownUrl,
        openingSummary: report.openingSummary,
        renderedMarkdown: includeMarkdown ? renderedMarkdown : null,
        blocks,
        sources: report.sources.map((source) => ({
          sourceNumber: source.sourceNumber,
          sourceName: source.sourceName,
          title: source.title,
          url: source.url,
          sectionName: source.sectionName,
          topic: source.topic,
          publishedAt: source.publishedAt ?? null,
        })),
        excludedRecentDuplicates,
        publishedAt: report.publishedAt,
        generatedAt: report.generatedAt,
      }
    : {
        exists: false,
        status: null,
        date,
        title: null,
        url: dailyReportUrl,
        exportMarkdownUrl,
        openingSummary: null,
        renderedMarkdown: null,
        blocks: [],
        sources: [],
        excludedRecentDuplicates: [],
        publishedAt: null,
        generatedAt: null,
      };

  const channels = allBriefings.channels.map(({ channel, entries }) => {
    const effectiveLimit = channelLimitsMap.get(channel.id) ?? defaultLimit;
    const limitedEntries = effectiveLimit === null ? entries : entries.slice(0, effectiveLimit);

    return {
      id: channel.id,
      name: channel.name,
      sortOrder: channel.sortOrder,
      dailyReportMinQuota: channel.dailyReportMinQuota ?? null,
      limit: effectiveLimit,
      totalCount: entries.length,
      returnedCount: limitedEntries.length,
      truncated: limitedEntries.length < entries.length,
      entries: limitedEntries.map((entry, index) =>
        toDigestBriefingEntry(entry, index + 1, siteOrigin, parentOriginalUrlById),
      ),
    };
  });

  return Response.json(
    {
      date,
      timezone: DAILY_REPORT_TIMEZONE,
      siteOrigin,
      generatedAt,
      dailyReport,
      briefing: {
        defaultLimit,
        channelLimits: Object.fromEntries(channelLimitsMap),
        channels,
      },
    },
    {
      headers: {
        "Cache-Control": PUBLIC_CACHE_CONTROL,
      },
    },
  );
}
