import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type {
  SourceInactivityBucketKey,
  SourceMonitorEntry,
  SourceMonitorPagination,
  SourceMonitorSnapshot,
} from "@/lib/source-monitor/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_ATTENTION_DAYS = 7;

const INACTIVITY_BUCKETS: Array<{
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

export function getInactiveDays(lastItemCreatedAt: Date | null | undefined, now: Date) {
  if (!lastItemCreatedAt) {
    return null;
  }

  return Math.max(0, Math.floor((now.getTime() - lastItemCreatedAt.getTime()) / DAY_MS));
}

export function normalizeSourceHealthStatus(value: string) {
  if (value === "healthy" || value === "failed") {
    return value;
  }

  return "unknown";
}

export function sourceAttentionCodes(source: Pick<SourceMonitorEntry, "healthStatus" | "itemCount" | "inactiveDays">) {
  const reasons: ("failed" | "unchecked" | "empty" | "stale")[] = [];
  if (source.healthStatus === "failed") reasons.push("failed");
  if (source.healthStatus === "unknown") reasons.push("unchecked");
  if (source.itemCount === 0) reasons.push("empty");
  else if (source.inactiveDays !== null && source.inactiveDays >= STALE_ATTENTION_DAYS) reasons.push("stale");
  return reasons;
}

function getAttentionReasons(source: SourceMonitorEntry) {
  return sourceAttentionCodes(source).map((code) => {
    switch (code) {
      case "failed": return source.healthMessage ? `抓取异常：${source.healthMessage}` : "抓取异常";
      case "unchecked": return "尚未完成首次巡检";
      case "empty": return "尚无入库内容";
      case "stale": return `${source.inactiveDays} 天无新增内容`;
    }
  });
}

export type SourceMonitorFilter = {
  healthStatus?: string;
  inactivity?: string;
  groupName?: string;
};

export type SourceMonitorQuery = SourceMonitorFilter & {
  page?: number;
  pageSize?: number;
};

function normalizePage(value: number | undefined) {
  return Number.isFinite(value) && value != null && value > 0
    ? Math.max(1, Math.floor(value))
    : 1;
}

function normalizePageSize(value: number | undefined) {
  if (!Number.isFinite(value) || value == null) {
    return 10;
  }

  return Math.min(100, Math.max(1, Math.floor(value)));
}

// Materialize narrow keys only. The correlated probes use items(sourceId, createdAt).
function sourceState(now: Date) {
  return Prisma.sql`WITH latest AS MATERIALIZED (
    SELECT s.id, s.name, g.name AS groupName,
      CASE WHEN s.healthStatus IN ('healthy','failed') THEN s.healthStatus ELSE 'unknown' END AS health,
      CASE WHEN NOT EXISTS (SELECT 1 FROM items WHERE sourceId = s.id) THEN NULL
        ELSE (SELECT CAST(createdAt AS INTEGER) FROM items WHERE sourceId = s.id ORDER BY createdAt DESC LIMIT 1)
      END AS lastMs
    FROM sources s LEFT JOIN source_groups g ON g.id = s.groupId WHERE s.enabled = 1
  ), aged AS (
    SELECT *, CASE WHEN lastMs IS NULL THEN -1
      ELSE MAX(0, CAST((${now.getTime()} - lastMs) / ${DAY_MS} AS INTEGER)) END AS days
    FROM latest
  ), state AS (
    SELECT *, CASE WHEN health = 'failed' THEN 0 WHEN health = 'unknown' THEN 1
      WHEN days = -1 THEN 2 WHEN days >= ${STALE_ATTENTION_DAYS} THEN 3 ELSE 4 END AS priority
    FROM aged
  )`;
}

function bucketCondition(bucket: typeof INACTIVITY_BUCKETS[number]) {
  return bucket.maxDays === null
    ? Prisma.sql`(days = -1 OR days >= ${bucket.minDays})`
    : Prisma.sql`(days >= ${bucket.minDays} AND days < ${bucket.maxDays})`;
}

function filterCondition(opts: SourceMonitorFilter) {
  const conditions = [Prisma.sql`1`];
  if (opts.healthStatus && opts.healthStatus !== "all") conditions.push(Prisma.sql`health = ${opts.healthStatus}`);
  if (opts.groupName && opts.groupName !== "all") conditions.push(Prisma.sql`COALESCE(groupName, '未分组') = ${opts.groupName}`);
  const bucket = INACTIVITY_BUCKETS.find(({ key }) => key === opts.inactivity);
  if (bucket) conditions.push(bucketCondition(bucket));
  return Prisma.join(conditions, " AND ");
}

function paginate(totalItems: number, opts: SourceMonitorQuery): SourceMonitorPagination {
  const pageSize = normalizePageSize(opts.pageSize);
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  return { totalItems, totalPages, pageSize, page: Math.min(normalizePage(opts.page), totalPages) };
}

type PageRow = Pick<SourceMonitorEntry, "id" | "name" | "groupName" | "rssUrl" | "siteUrl" | "healthMessage"> & {
  health: string;
  healthCheckedAt: Date | null;
  lastFetchedAt: Date | null;
  lastMs: bigint | null;
  itemCount: bigint;
};

async function readPage(now: Date, condition: Prisma.Sql, pagination: SourceMonitorPagination, attention = false) {
  const { pageSize, page } = pagination;
  const order = attention ? Prisma.sql`p.priority, p.days DESC, p.name, p.id` : Prisma.sql`p.lastMs, p.name, p.id`;
  const rows = await prisma.$queryRaw<PageRow[]>(Prisma.sql`
    ${sourceState(now)}, selected AS MATERIALIZED (
      SELECT * FROM state p
      WHERE ${condition} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    )
    SELECT p.id, p.name, p.groupName, p.health, p.lastMs, s.rssUrl, s.siteUrl,
      s.healthMessage, s.healthCheckedAt, s.lastFetchedAt,
      (SELECT COUNT(*) FROM items WHERE sourceId = p.id) AS itemCount
    FROM selected p JOIN sources s ON s.id = p.id ORDER BY ${order}`);
  return rows.map(({ lastMs, health, ...row }) => {
    const latest = lastMs === null ? null : new Date(Number(lastMs));
    const entry: SourceMonitorEntry = {
      ...row,
      healthStatus: normalizeSourceHealthStatus(health),
      healthCheckedAt: row.healthCheckedAt?.toISOString() ?? null,
      lastFetchedAt: row.lastFetchedAt?.toISOString() ?? null,
      lastItemCreatedAt: latest?.toISOString() ?? null,
      inactiveDays: getInactiveDays(latest, now),
      itemCount: Number(row.itemCount),
    };
    return { ...entry, attentionReasons: getAttentionReasons(entry) };
  });
}

const attentionCondition = Prisma.sql`priority < 4`;

export async function getAttentionPage(now: Date, opts: SourceMonitorQuery) {
  const [counts] = await prisma.$queryRaw<{ total: bigint; failed: bigint; unknown: bigint }[]>`
    ${sourceState(now)}
    SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE priority = 0) AS failed,
      COUNT(*) FILTER (WHERE priority = 1) AS unknown FROM state WHERE ${attentionCondition}`;
  const pagination = paginate(Number(counts.total), opts);
  return {
    pagination,
    failedCount: Number(counts.failed),
    unknownCount: Number(counts.unknown),
    sources: counts.total ? await readPage(now, attentionCondition, pagination, true) : [],
  };
}

export async function getSourceMonitorSnapshot(
  now = new Date(),
  opts: SourceMonitorQuery = {},
): Promise<SourceMonitorSnapshot> {
  const condition = filterCondition(opts);
  const bucketCounts = INACTIVITY_BUCKETS.map((bucket) =>
    Prisma.sql`COUNT(*) FILTER (WHERE ${bucketCondition(bucket)}) AS ${Prisma.raw(bucket.key)}`);
  const [counts] = await prisma.$queryRaw<Record<string, bigint>[]>`
    ${sourceState(now)}
    SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${condition}) AS filtered,
      COUNT(*) FILTER (WHERE health = 'healthy') AS healthy,
      COUNT(*) FILTER (WHERE health = 'failed') AS failed,
      COUNT(*) FILTER (WHERE health = 'unknown') AS unknown,
      COUNT(*) FILTER (WHERE ${attentionCondition}) AS attention,
      ${Prisma.join(bucketCounts)} FROM state`;
  const pagination = paginate(Number(counts.filtered), opts);
  const groups = await prisma.$queryRaw<{ label: string; count: bigint }[]>`
    SELECT COALESCE(g.name, '未分组') AS label, COUNT(*) AS count
    FROM sources s LEFT JOIN source_groups g ON g.id = s.groupId WHERE s.enabled = 1 GROUP BY label`;
  return {
    generatedAt: now.toISOString(),
    totalEnabledSourceCount: Number(counts.total),
    filteredSourceCount: pagination.totalItems,
    pagination,
    sources: counts.filtered ? await readPage(now, condition, pagination) : [],
    health: {
      healthyCount: Number(counts.healthy),
      failedCount: Number(counts.failed),
      unknownCount: Number(counts.unknown),
      attentionTotal: Number(counts.attention),
      attentionSources: [],
    },
    inactivityBuckets: INACTIVITY_BUCKETS.map(({ key, label, minDays }) => ({
      key, label, days: minDays,
      cutoff: new Date(now.getTime() - minDays * DAY_MS).toISOString(),
      count: Number(counts[key]),
    })),
    groups: [
      { value: "all", label: "全部", count: Number(counts.total) },
      ...groups.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))
        .map(({ label, count }) => ({ value: label, label, count: Number(count) })),
    ],
  };
}
