import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { parseTaskAiCallBreakdownArray, parseTaskAiCallBreakdownJson } from "@/lib/tasks/ai-usage-contracts";
import { parseTaskStageTimingsJson, parseTaskTimelineJson } from "@/lib/tasks/json-contracts";
import { getTodayDailyReportDate, normalizeDailyReportDate } from "./date";
import { DAILY_REPORT_TIMEZONE } from "./types";
import type { TaskAiUsageSnapshot } from "@/lib/tasks/ai-usage";
import type { QualityEvidence, buildQualityTrace } from "./quality-trace";

type Totals = ReturnType<typeof buildQualityTrace>["totals"];
type Metadata = Omit<ReturnType<typeof buildQualityTrace>["metadata"], "usage"> & {
  model?: string; template?: string; pipeline?: string; action?: string; reason?: string;
  usage?: TaskAiUsageSnapshot;
};
type TrendRow = {
  date: string; totals: string | null; template: string | null; model: string | null;
  pipeline: string | null; signature: string | null; reviewModel: string | null;
  duration: number | null; calls: number | null;
  taskUsage: string | null; snapshotUsage: string | null; retries: string;
  lookback: number | null; threshold: number | null; capacity: number | null;
};
const DAY = 86400000;

export class QualityQueryError extends Error {}

function dateParam(value: string) {
  try { return normalizeDailyReportDate(value); }
  catch { throw new QualityQueryError("日期无效"); }
}

function integer(value: string | null, fallback: number, max: number) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new QualityQueryError("分页或范围参数无效");
  return n;
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Use one complete ledger per effective edition. A partial breakdown cannot establish its total.
function tokenUsage(breakdown: TaskAiUsageSnapshot["breakdown"], calls: number | null) {
  if (calls == null) return null;
  const entries = breakdown.filter(e => e.actual > 0);
  if (!entries.length || entries.some(e => count(e.totalTokens) == null)
    || entries.reduce((n, e) => n + e.actual, 0) !== calls) return null;
  const sources = new Set(entries.map(e => e.tokenUsageSource));
  const source = sources.has(undefined) ? "unknown" : sources.size > 1 ? "mixed" : entries[0].tokenUsageSource!;
  return { tokens: entries.reduce((n, e) => n + e.totalTokens!, 0), source };
}

async function trend(params: URLSearchParams) {
  const to = dateParam(params.get("to") ?? getTodayDailyReportDate());
  const days = integer(params.get("days"), 7, 180);
  const from = dateParam(params.get("from") ??
    new Date(Date.parse(to) - (days - 1) * DAY).toISOString().slice(0, 10));
  const span = (Date.parse(to) - Date.parse(from)) / DAY + 1;
  if (span < 1 || span > 180) throw new QualityQueryError("日期范围应为 1 至 180 天");
  // One compact aggregate per day. No historical revisions, candidate payloads or task checkpoints.
  const series = await prisma.$queryRaw<TrendRow[]>`
    SELECT r.date, q.totals, json_extract(q.metadata,'$.template') AS template,
      json_extract(q.metadata,'$.model') AS model, json_extract(q.metadata,'$.pipeline') AS pipeline,
      json_extract(q.metadata,'$.config.generationSignature') AS signature,
      json_extract(q.metadata,'$.config.reviewModel') AS reviewModel,
      CAST(json_extract(q.metadata,'$.config.recentTopicLookbackDays') AS REAL) AS lookback,
      CAST(json_extract(q.metadata,'$.config.minRelevanceScore') AS REAL) AS threshold,
      CAST(json_extract(q.metadata,'$.config.maxTotal') AS REAL) AS capacity,
      CAST(t.finishedAt - t.startedAt AS REAL) AS duration,
      t.aiCallBreakdownJson AS taskUsage,
      json_extract(q.metadata,'$.usage') AS snapshotUsage,
      json_array(json_extract(q.metadata,'$.reviewAttempts'),
        json_extract(q.metadata,'$.write.writeRetryCount'),
        json_extract(q.metadata,'$.write.repairCount')) AS retries,
      CAST(t.aiCallCountActual AS REAL) AS calls FROM daily_reports r LEFT JOIN daily_quality q
      ON q.id = coalesce('revision:' || r.currentRevisionId, 'legacy:' || r.id) AND q.reportId = r.id
    LEFT JOIN background_task_runs t ON t.id = q.taskRunId
    WHERE r.status='published' AND r.timezone=${DAILY_REPORT_TIMEZONE} AND r.date BETWEEN ${from} AND ${to}
    ORDER BY r.date ASC, r.timezone ASC LIMIT ${span}`;
  const runs = await prisma.backgroundTaskRun.groupBy({
    by: ["status"], where: { kind: "daily_report_generate", entityId: { gte: from, lte: to } },
    _count: true, _sum: { aiCallCountActual: true },
  });
  const outcomes = await prisma.dailyQuality.groupBy({
    by: ["outcome"], where: { date: { gte: from, lte: to }, reportId: null }, _count: true,
  });
  const points = series.map(({ totals, taskUsage, snapshotUsage, retries, ...point }) => {
    const snapshot = snapshotUsage ? JSON.parse(snapshotUsage) as TaskAiUsageSnapshot : null;
    const [reviewAttempts, writeRetries, repairs] = JSON.parse(retries).map(count) as (number | null)[];
    const usage = tokenUsage(parseTaskAiCallBreakdownJson(taskUsage, { mode: "lenient" }), point.calls)
      ?? (snapshot && tokenUsage(parseTaskAiCallBreakdownArray(snapshot.breakdown, { mode: "lenient" }), count(snapshot.actual)));
    return { ...point, totals: totals ? JSON.parse(totals) as Totals : null,
      reviewAttempts, writeRetries, repairs, usage };
  });
  const sums: Record<string, number> = {};
  const knownDays: Record<string, number> = {};
  function add(key: string, value?: number | null) {
    if (value == null) return;
    sums[key] = (sums[key] ?? 0) + value;
    knownDays[key] = (knownDays[key] ?? 0) + 1;
  }
  for (const { totals: t, reviewAttempts, writeRetries, repairs, usage } of points) {
    if (!t) continue;
    for (const key of ["pool", "beforeSampling", "sampled", "assessed", "passed", "nominated", "topics", "sources", "cited", "linked", "missingSource"] as const) add(key, t[key]);
    for (const key of ["top", "hot", "low"] as const) {
      add(key + "Numerator", t[key]?.[0]);
      add(key + "Denominator", t[key]?.[1]);
    }
    // Old snapshots may only record the exclusions. Never divide those by a partial assessment log.
    const duplicates = t.counts.assess_duplicate;
    if (duplicates != null && t.assessed != null && t.assessed === t.sampled && duplicates <= t.assessed) {
      add("duplicateNumerator", duplicates);
      add("duplicateDenominator", t.assessed);
    }
    add("reviewAttempts", reviewAttempts);
    add("reviewRetries", reviewAttempts == null ? null : Math.max(0, reviewAttempts - 1));
    add("writeRetries", writeRetries);
    add("repairs", repairs);
    if (usage) add("tokens_" + usage.source, usage.tokens);
    for (const [key, count] of Object.entries(t.counts)) add("stage_" + key, count);
    if (t.review) add("review_" + t.review, 1);
    if (t.partial != null) add("partial", Number(t.partial));
  }
  return { from, to, days: span, published: points.length, missing: points.filter(p => !p.totals).length,
    sums, knownDays, points, runs, outcomes };
}

export async function queryDailyQuality(params: URLSearchParams) {
  const view = params.get("view") ?? "trend";
  if (view === "trend") return trend(params);
  if (view === "latest") {
    // The latest published report may not have been projected yet.
    const latest = await prisma.dailyReport.findFirst({
      where: { timezone: DAILY_REPORT_TIMEZONE, status: "published" },
      orderBy: { date: "desc" }, select: { date: true },
    });
    return { latest: latest?.date ?? null };
  }
  if (!["day", "runs", "candidates", "crossDay"].includes(view)) throw new QualityQueryError("未知查询");
  const date = dateParam(params.get("date") ?? "");
  const page = integer(params.get("page"), 1, 1000000);
  const take = integer(params.get("pageSize"), 25, 100);
  const skip = (page - 1) * take;
  const report = await prisma.dailyReport.findUnique({
    where: { date_timezone: { date, timezone: DAILY_REPORT_TIMEZONE } },
    select: { id: true, currentRevisionId: true, status: true, publishedAt: true },
  });
  const current = report?.currentRevisionId ? `revision:${report.currentRevisionId}` : report ? `legacy:${report.id}` : null;
  if (view === "runs") {
    const where = { date };
    const [items, total] = await prisma.$transaction([
      prisma.$queryRaw<Array<{ id: string; taskRunId: string | null; revisionId: string | null;
        outcome: string; revisionNo: number | null }>>`
        SELECT q.id, q.taskRunId, q.revisionId, q.outcome, CAST(v.revisionNo AS REAL) AS revisionNo
        FROM daily_quality q LEFT JOIN daily_report_revisions v ON v.id=q.revisionId AND v.dailyReportId=q.reportId
        WHERE q.date=${date} ORDER BY q.id DESC LIMIT ${take} OFFSET ${skip}`,
      prisma.dailyQuality.count({ where }),
    ]);
    return { current, report, items, total, page, pageSize: take };
  }
  const id = params.get("id") ?? current;
  const identity = id ? await prisma.dailyQuality.findFirst({
    where: { id, date }, select: { taskRunId: true, outcome: true, revisionId: true },
  }) : null;
  if (!id || !identity) return { date, report, missing: true };
  if (view === "day") {
    const q = await prisma.dailyQuality.findUniqueOrThrow({ where: { id }, select: { totals: true, metadata: true } });
    const task = identity.taskRunId ? await prisma.backgroundTaskRun.findUnique({
      where: { id: identity.taskRunId }, select: { status: true, startedAt: true, finishedAt: true,
        aiCallCountActual: true, aiCallBreakdownJson: true, stageTimingsJson: true, taskTimelineJson: true },
    }) : null;
    return { date, id, report, ...identity, effective: current === id && report?.status === "published",
      totals: JSON.parse(q.totals) as Totals, metadata: JSON.parse(q.metadata) as Metadata,
      task: task && { status: task.status, startedAt: task.startedAt, finishedAt: task.finishedAt,
        calls: task.aiCallCountActual, stages: parseTaskStageTimingsJson(task.stageTimingsJson)
          .map(({ key, durationMs, status }) => ({ key, durationMs, status })),
        timeline: parseTaskTimelineJson(task.taskTimelineJson)
          .map(({ key, durationMs, status, modelName, metrics }) => ({ key, durationMs, status, modelName, metrics })),
        usage: parseTaskAiCallBreakdownJson(task.aiCallBreakdownJson), cost: null } };
  }
  const q = params.get("q")?.trim();
  if (q && q.length > 120) throw new QualityQueryError("查询过长");
  const review = params.get("review") === "1";
  const low = params.get("low") === "1";
  const minimum = params.has("minRelevance") ? integer(params.get("minRelevance"), 90, 100) : undefined;
  const cited = params.get("cited") === "1";
  if (review && (low || cited)) throw new QualityQueryError("筛选条件冲突");
  const hot = params.get("hot") === "1";
  const where: Prisma.DailyQualityCandidateWhereInput = {
    // Both rejection decisions take precedence over every later stage in buildQualityTrace.
    AND: hot ? { suggested: "hot-topics", relevance: { gte: 90 },
      stage: { notIn: ["assess_duplicate", "assess_rejected"] } } : undefined,
    qualityId: id, crossDay: view === "crossDay" ? true : undefined,
    snapshotRank: params.get("top") === "1" ? { lte: 10 } : undefined,
    title: q ? { contains: q } : undefined, stage: params.get("stage") ?? undefined,
    citation: params.get("citation") ?? (review ? "not_cited" : undefined),
    suggested: params.get("suggested") ?? undefined, clusterId: params.get("clusterId") ?? undefined,
    itemId: params.get("itemId") ?? undefined,
    number: params.has("number") ? integer(params.get("number"), 1, 2147483647) : undefined,
    cited: low || cited ? true : review ? false : undefined,
    relevance: review || low || minimum != null
      ? { gte: review ? Math.max(90, minimum ?? 0) : minimum, lt: low ? 60 : undefined } : undefined,
  };
  const orderBy: Prisma.DailyQualityCandidateOrderByWithRelationInput[] = params.get("sort") === "relevance"
    ? [{ relevance: "desc" }, { ordinal: "desc" }] : [{ ordinal: "asc" }];
  const [items, total] = await prisma.$transaction([
    prisma.dailyQualityCandidate.findMany({ where, orderBy, skip, take }),
    prisma.dailyQualityCandidate.count({ where }),
  ]);
  return { id, date, items: items.map(row => ({ ...row, evidence: JSON.parse(row.evidence) as QualityEvidence })), total, page, pageSize: take };
}

type Result = Awaited<ReturnType<typeof queryDailyQuality>>;
export type QualityTrend = Extract<Result, { points: unknown }>;
export type QualityRuns = Extract<Result, { current: unknown }>;
export type QualityDay = Extract<Result, { effective: boolean }>;
export type QualityCandidates = Extract<Result, { id: string; items: unknown }>;
