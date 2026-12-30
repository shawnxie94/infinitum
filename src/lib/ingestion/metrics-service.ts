import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { buildFeedQualityScoreSql } from "@/lib/feed/quality-score";
import { parseTaskAiCallBreakdownJson } from "@/lib/tasks/ai-usage-contracts";

export type DailyArticleStat = {
  date: string;
  count: number;
};

export type DailyAiUsageStat = {
  date: string;
  totalCalls: number;
  itemUnderstandings: number;
  clusterMatches: number;
  clusterMerges: number;
  clusterSummaries: number;
  dailyReports: number;
};

export type DailySourceHealthStat = {
  date: string;
  healthy: number;
  failed: number;
  unknown: number;
};

export type QualityScoreBucket = {
  range: string;
  min: number;
  max: number;
  count: number;
};

export type IngestionMetrics = {
  dailyArticleStats: DailyArticleStat[];
  dailyAiUsageStats: DailyAiUsageStat[];
  dailySourceHealthStats: DailySourceHealthStat[];
  qualityScoreDistribution: QualityScoreBucket[];
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build an array of ISO date strings (YYYY-MM-DD) for the last `days` days, oldest first. */
function generateDateRange(days: number): string[] {
  const dates: string[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - i);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

type AiBreakdown = {
  itemUnderstandings: number;
  clusterMatches: number;
  clusterMerges: number;
  clusterSummaries: number;
  dailyReports: number;
};

/** Parse the JSON breakdown stored on a task run into typed counts. */
function parseAiBreakdown(json: string | null): AiBreakdown {
  const result: AiBreakdown = {
    itemUnderstandings: 0,
    clusterMatches: 0,
    clusterMerges: 0,
    clusterSummaries: 0,
    dailyReports: 0,
  };
  if (!json) return result;

  // 逐项容错：坏项（含 null/非对象/非法数值）只丢弃自身，不中断后续累计。
  for (const item of parseTaskAiCallBreakdownJson(json, { mode: "lenient" })) {
    switch (item.key) {
      case "item_understanding":
        result.itemUnderstandings += item.actual;
        break;
      case "cluster_match":
        result.clusterMatches += item.actual;
        break;
      case "cluster_merge":
        result.clusterMerges += item.actual;
        break;
      case "cluster_summary":
        result.clusterSummaries += item.actual;
        break;
      case "daily_report":
        result.dailyReports += item.actual;
        break;
    }
  }

  return result;
}

function buildQualityBuckets(): { range: string; min: number; max: number }[] {
  const buckets: { range: string; min: number; max: number }[] = [];
  for (let min = 0; min < 100; min += 10) {
    const max = min === 90 ? 100 : min + 9;
    buckets.push({ range: `${min}-${max}`, min, max });
  }
  return buckets;
}

const QUALITY_BUCKETS = buildQualityBuckets();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function getIngestionMetrics(days = 30): Promise<IngestionMetrics> {
  const dates = generateDateRange(days);
  const [dailyArticleStats, dailyAiUsageStats, dailySourceHealthStats, qualityScoreDistribution] =
    await Promise.all([
      getDailyArticleStats(dates),
      getDailyAiUsageStats(dates),
      getDailySourceHealthStats(dates),
      getQualityScoreDistribution(),
    ]);

  return {
    dailyArticleStats,
    dailyAiUsageStats,
    dailySourceHealthStats,
    qualityScoreDistribution,
  };
}

// ---------------------------------------------------------------------------
// Daily article count
// ---------------------------------------------------------------------------

async function getDailyArticleStats(dates: string[]): Promise<DailyArticleStat[]> {
  if (!dates.length) return [];
  const rows = await prisma.$queryRaw<{ date: string; count: bigint }[]>`
    SELECT date(createdAt / 1000, 'unixepoch') AS date, COUNT(*) AS count
    FROM items WHERE createdAt >= ${Date.parse(dates[0])} GROUP BY 1`;
  const counts = new Map(rows.map((row) => [row.date, Number(row.count)]));
  return dates.map((date) => ({ date, count: counts.get(date) ?? 0 }));
}

// ---------------------------------------------------------------------------
// Daily AI usage
// ---------------------------------------------------------------------------

const AI_USAGE_TASK_KINDS = [
  "ingestion",
  "item_regenerate_translation",
  "item_regenerate_summary",
  "item_reanalyze",
  "cluster_regenerate_summary",
  "daily_report_generate",
  "item_reparse_aggregations",
] as const;

async function getDailyAiUsageStats(dates: string[]): Promise<DailyAiUsageStat[]> {
  if (!dates.length) return [];
  const filter = Prisma.sql`kind IN (${Prisma.join([...AI_USAGE_TASK_KINDS])})
    AND status IN ('running','succeeded','partial','failed','cancelled')
    AND createdAt >= ${Date.parse(dates[0])}`;
  const totals = await prisma.$queryRaw<{ date: string; total: bigint }[]>`
    SELECT date(createdAt / 1000, 'unixepoch') AS date, SUM(aiCallCountActual) AS total
    FROM background_task_runs WHERE ${filter} GROUP BY 1`;
  const usage = new Map(dates.map((date) => [date, { date, totalCalls: 0, ...parseAiBreakdown(null) }]));
  for (const row of totals) {
    const entry = usage.get(row.date);
    if (entry) entry.totalCalls = Number(row.total);
  }

  // Preserve the shared lenient parser, including mixed arrays and invalid JSON.
  const batchSize = 256;
  let cursor = Prisma.empty;
  for (;;) {
    const rows = await prisma.$queryRaw<{
      seq: bigint; kind: string; status: string; createdMs: bigint; date: string; breakdown: string;
    }[]>`
      SELECT rowid AS seq, kind, status, CAST(createdAt AS INTEGER) AS createdMs,
        date(createdAt / 1000, 'unixepoch') AS date, aiCallBreakdownJson AS breakdown
      FROM background_task_runs WHERE ${filter} AND aiCallBreakdownJson IS NOT NULL
        ${cursor} ORDER BY kind, status, createdAt, rowid LIMIT ${batchSize}`;
    for (const row of rows) {
      const entry = usage.get(row.date);
      if (!entry) continue;
      const breakdown = parseAiBreakdown(row.breakdown);
      entry.itemUnderstandings += breakdown.itemUnderstandings;
      entry.clusterMatches += breakdown.clusterMatches;
      entry.clusterMerges += breakdown.clusterMerges;
      entry.clusterSummaries += breakdown.clusterSummaries;
      entry.dailyReports += breakdown.dailyReports;
    }
    if (rows.length < batchSize) break;
    // SQLite includes rowid as the last key of the kind/status/createdAt index.
    const last = rows[rows.length - 1];
    cursor = Prisma.sql`AND (kind, status, createdAt, rowid) >
      (${last.kind}, ${last.status}, ${last.createdMs}, ${last.seq})`;
  }
  return [...usage.values()];
}

// ---------------------------------------------------------------------------
// Daily source health trend
//
// Reconstructs end-of-day health counts by working backwards from today's
// current state and undoing each day's health-status changes recorded in
// source_health_logs.  This avoids needing a periodic snapshot table.
// ---------------------------------------------------------------------------

async function getDailySourceHealthStats(dates: string[]): Promise<DailySourceHealthStat[]> {
  if (!dates.length) return [];
  const sources = await prisma.source.findMany({
    where: { enabled: true },
    select: { id: true, healthStatus: true },
  });
  const logs = await prisma.$queryRaw<{ sourceId: string; date: string; fromStatus: string }[]>`
    SELECT sourceId, date, fromStatus FROM (
      SELECT l.sourceId, date(l.changedAt / 1000, 'unixepoch') AS date, l.fromStatus,
        ROW_NUMBER() OVER (PARTITION BY l.sourceId, date(l.changedAt / 1000, 'unixepoch')
          ORDER BY l.changedAt, l.id) AS position
      FROM source_health_logs l JOIN sources s ON s.id = l.sourceId AND s.enabled = 1
      WHERE l.changedAt >= ${Date.parse(dates[0])}
    ) WHERE position = 1 ORDER BY date DESC`;

  const counts = { healthy: 0, failed: 0, unknown: 0 };
  const state = new Map<string, keyof typeof counts>();
  function setStatus(id: string, status: string) {
    const previous = state.get(id);
    if (previous) counts[previous]--;
    const next = status === "healthy" || status === "failed" ? status : "unknown";
    counts[next]++;
    state.set(id, next);
  }
  for (const source of sources) setStatus(source.id, source.healthStatus);
  const result: DailySourceHealthStat[] = [];
  let index = 0;
  for (const date of [...dates].reverse()) {
    result.push({ date, ...counts });
    while (logs[index]?.date === date) {
      const log = logs[index++];
      if (state.has(log.sourceId)) setStatus(log.sourceId, log.fromStatus);
    }
  }
  return result.reverse();
}

// ---------------------------------------------------------------------------
// Quality score distribution
// ---------------------------------------------------------------------------

async function getQualityScoreDistribution(): Promise<QualityScoreBucket[]> {
  const singleQualityScore = buildFeedQualityScoreSql(Prisma.sql`i."qualityScore"`);

  const rows = await prisma.$queryRaw<Array<{ score: number | bigint; count: number | bigint }>>`
    WITH composite_scores AS (
      SELECT cc."displayQualityScore" AS score
      FROM "content_clusters" cc
      WHERE cc.status = 'active'
        AND cc."displayItemCount" > 1
      UNION ALL
      SELECT ${singleQualityScore} AS score
      FROM "items" i
      INNER JOIN "sources" s ON s.id = i."sourceId"
      LEFT JOIN "content_clusters" cg ON cg.id = i."clusterId"
      WHERE i.status = 'processed'
        AND i."moderationStatus" IN ('allowed', 'restored')
        AND i."isAggregation" = false
        AND s.enabled = true
        AND (i."clusterId" IS NULL OR cg.status = 'active')
        AND (i."clusterId" IS NULL OR COALESCE(cg."displayItemCount", 0) <= 1)
    )
    SELECT score, COUNT(*) AS count
    FROM composite_scores
    GROUP BY score
  `;

  const scoreCounts = new Map<number, number>();
  for (const row of rows) {
    scoreCounts.set(Number(row.score), Number(row.count));
  }

  return QUALITY_BUCKETS.map((bucket) => {
    let count = 0;
    for (let score = bucket.min; score <= bucket.max; score++) {
      count += scoreCounts.get(score) ?? 0;
    }
    return { ...bucket, count };
  });
}
