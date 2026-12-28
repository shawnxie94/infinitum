import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { parseTaskAiCallBreakdownJson } from "@/lib/tasks/ai-usage-contracts";
import { parseTaskStageTimingsJson, parseTaskTimelineJson } from "@/lib/tasks/json-contracts";
import { getTodayDailyReportDate, normalizeDailyReportDate } from "./date";
import { DAILY_REPORT_TIMEZONE } from "./types";
import type { buildQualityTrace } from "./quality-trace";

type Totals = ReturnType<typeof buildQualityTrace>["totals"];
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

async function trend(params: URLSearchParams) {
  const to = dateParam(params.get("to") ?? getTodayDailyReportDate());
  const days = integer(params.get("days"), 7, 180);
  const from = dateParam(params.get("from") ??
    new Date(Date.parse(to) - (days - 1) * DAY).toISOString().slice(0, 10));
  const span = (Date.parse(to) - Date.parse(from)) / DAY + 1;
  if (span < 1 || span > 180) throw new QualityQueryError("日期范围应为 1 至 180 天");
  // One compact aggregate per day. No historical revisions, candidate payloads or task checkpoints.
  const series = await prisma.$queryRaw<Array<{ date: string; totals: string | null }>>`
    SELECT r.date, q.totals FROM daily_reports r LEFT JOIN daily_quality q
      ON q.id = coalesce('revision:' || r.currentRevisionId, 'legacy:' || r.id) AND q.reportId = r.id
    WHERE r.status='published' AND r.timezone=${DAILY_REPORT_TIMEZONE} AND r.date BETWEEN ${from} AND ${to}
    ORDER BY r.date ASC, r.timezone ASC LIMIT ${span}`;
  const runs = await prisma.backgroundTaskRun.groupBy({
    by: ["status"], where: { kind: "daily_report_generate", entityId: { gte: from, lte: to } },
    _count: true, _sum: { aiCallCountActual: true },
  });
  const outcomes = await prisma.dailyQuality.groupBy({
    by: ["outcome"], where: { date: { gte: from, lte: to }, reportId: null }, _count: true,
  });
  const points = series.map(s => ({ date: s.date, totals: s.totals ? JSON.parse(s.totals) as Totals : null }));
  const sums: Record<string, number> = {};
  const knownDays: Record<string, number> = {};
  function add(key: string, value?: number | null) {
    if (value == null) return;
    sums[key] = (sums[key] ?? 0) + value;
    knownDays[key] = (knownDays[key] ?? 0) + 1;
  }
  for (const { totals: t } of points) {
    if (!t) continue;
    for (const key of ["pool", "beforeSampling", "sampled", "assessed", "passed", "nominated", "topics", "sources", "cited", "linked", "missingSource"] as const) add(key, t[key]);
    for (const key of ["top", "hot", "low"] as const) {
      add(key + "Numerator", t[key]?.[0]);
      add(key + "Denominator", t[key]?.[1]);
    }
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
      prisma.dailyQuality.findMany({ where, take, skip, orderBy: { id: "desc" },
        select: { id: true, taskRunId: true, revisionId: true, outcome: true } }),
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
      totals: JSON.parse(q.totals), metadata: JSON.parse(q.metadata),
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
  if (review && low) throw new QualityQueryError("筛选条件冲突");
  const where: Prisma.DailyQualityCandidateWhereInput = {
    qualityId: id, crossDay: view === "crossDay" ? true : undefined,
    title: q ? { contains: q } : undefined, stage: params.get("stage") ?? undefined,
    citation: params.get("citation") ?? (review ? "not_cited" : undefined),
    suggested: params.get("suggested") ?? undefined, clusterId: params.get("clusterId") ?? undefined,
    itemId: params.get("itemId") ?? undefined,
    number: params.has("number") ? integer(params.get("number"), 1, 2147483647) : undefined,
    cited: low ? true : review ? false : undefined,
    relevance: review || low || minimum != null
      ? { gte: review ? Math.max(90, minimum ?? 0) : minimum, lt: low ? 60 : undefined } : undefined,
  };
  const orderBy: Prisma.DailyQualityCandidateOrderByWithRelationInput[] = params.get("sort") === "relevance"
    ? [{ relevance: "desc" }, { ordinal: "desc" }] : [{ ordinal: "asc" }];
  const [items, total] = await prisma.$transaction([
    prisma.dailyQualityCandidate.findMany({ where, orderBy, skip, take }),
    prisma.dailyQualityCandidate.count({ where }),
  ]);
  return { id, date, items: items.map(row => ({ ...row, evidence: JSON.parse(row.evidence) })), total, page, pageSize: take };
}
