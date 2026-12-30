import { Prisma, BackgroundTaskKind, BackgroundTaskStatus, ModerationStatus, ModerationReason,
  ClusterDecisionRelation, ClusterDecisionSource } from "@prisma/client";
import { ITEM_PROCESSING_RECOVERY_LOOKBACK_MS, ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS } from "@/config/constants";
import { countClusterReviews, hasMissingAiTelemetry, issueTaskStatuses, priorityEntityWhere, splitReviewWhere } from "@/lib/admin/actionable-monitor";
import { AI_OPERATION_REGISTRY } from "@/lib/ai/operations";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import { DAILY_REPORT_TIMEZONE } from "@/lib/daily-report/types";
import { prisma } from "@/lib/db";
import { activeEntitySuggestionWhere } from "@/lib/entities/service";
import { UNDERSTANDING_BLOCKED, UNDERSTANDING_FAILED } from "@/lib/ingestion/content-input";
import { classifyItemProcessingRecoveryReasons, recoveryBaseWhere, recoverySelect } from "@/lib/items/processing-recovery";
import { getInactiveDays, normalizeSourceHealthStatus, sourceAttentionCodes } from "@/lib/source-monitor/service";
import { parseTaskStageTimingsJson, parseTaskTimelineJson } from "@/lib/tasks/json-contracts";

const DAY = 86_400_000;
const BATCH = 500;
type Db = Prisma.TransactionClient;
type Counts = Record<string, number>;
type Range = { start: string; end: string; groupBy: "none" | "day"; rangeStart: Date; rangeEndExclusive: Date; dayCount: number };

const stages = [
  "read", "ai_call", "validate", "writeback", "source_sync", "item_processing", "cluster_merge",
  "cluster_finalize", "recovery_batch", "recovery_persist", "delete", "mastra_snapshot_retention",
  "compute", "entity_alias_check", "entity_suggestion_candidates", "cluster_merge_clean_pairs",
  "prepare", "assess", "merge", "plan", "plan_validate", "write", "review", "repair", "persist_publish",
  "source_fetch", "rule_filter", "item_understanding", "cluster_assignment",
];
const operations = ["unknown", ...AI_OPERATION_REGISTRY.list().map(({ key }) => key)];

// Free-form database values must never become response keys, even in nested distributions.
function code(value: string | null, allowed: readonly string[]) {
  return value == null ? "unknown" : allowed.includes(value) ? value : "other";
}
function add(counts: Counts, key: string, n = 1) {
  counts[key] = (counts[key] ?? 0) + n;
}
function distribution() {
  return {} as Counts;
}
function moderation() {
  return { total: 0, byStatus: distribution(), byReason: distribution() };
}
function missing(unavailableReason: string) {
  return { value: null, unavailableReason };
}

function period() {
  const tasks = {
    boundary: "started_at", total: 0, byStatus: distribution(), byKindStatus: {} as Record<string, Counts>,
    excludedNullStartedAt: 0, excludedBoundary: "created_at", failed: 0, partial: 0,
  };
  const health = {
    tasks,
    fetches: {
      boundary: "started_at", total: 0, byTriggerType: distribution(), byStatus: distribution(),
      sourceCount: 0, itemCount: 0, itemsAdded: 0, successCount: 0, failureCount: 0,
      failureCountIncludes: "source_and_item_failures",
    },
    errors: { taskStatus: distribution(), stageFailures: distribution(), taskErrorKind: distribution(), fetchStatus: distribution() },
    aiRequests: {
      boundary: "created_at", attempts: 0, byOperation: distribution(), byAttemptType: distribution(),
      byStatus: distribution(), byErrorKind: distribution(), byTokenUsageSource: distribution(),
      parseFailures: 0, estimatedUsage: 0, missingUsage: 0,
      unavailableReason: "用量字段为 null 表示没有可汇总的数值，仅累加已记录用量",
      promptTokens: null as number | null, completionTokens: null as number | null, totalTokens: null as number | null,
      taskTelemetry: { boundary: "started_at", actual: 0, estimated: 0, missingAlerts: 0 },
    },
    sourceHealthChanges: { boundary: "changed_at", toFailed: 0, recovered: 0, affectedSources: 0, transitions: distribution() },
  };
  const pipeline = {
    filter: {
      boundary: "created_at_current_state", ordinary: moderation(), derived: moderation(),
      interestFilter: { rounds: 0, enabled: 0, unknown: 0, invalid: 0, byDecision: distribution(),
        technicalFailures: distribution(), disabled: missing("无初筛记录无法区分未启用、跳过与历史缺失") },
      firstFiltered: missing("仅留存当前审核态"), manualRestores: missing("未留存完整人工恢复流水"),
    },
    group: { decisions: 0, bySource: distribution(), byRelation: distribution() },
    split: { retainedLinks: 0, distinctParents: 0, attempts: missing("仅留存现有链接及部分任务指标"),
      undoAndResplit: missing("未留存完整撤销和重拆历史") },
    merge: { decisions: 0, byRelation: distribution(), distinctPairs: 0, byAppliedAction: distribution(),
      actionBoundary: "applied_at", lineageAndUndo: missing("未留存完整合并谱系和撤销流水") },
    entity: { boundary: "updated_at_current_state", kept: 0, ignored: 0,
      generated: missing("建议按当前候选集维护"), effectiveMerges: missing("建议处置不代表实体合并生效") },
  };
  let tasksWithoutTimings = 0;
  const timings = new Map<string, { kind: string; key: string; samples: number[]; sampledTasks: number }>();
  const metrics = new Map<string, number>();
  function record(key: string, value: number) {
    metrics.set(key, (metrics.get(key) ?? 0) + value);
  }
  function task(row: TaskRow) {
    const kind = code(row.kind, Object.values(BackgroundTaskKind));
    const status = code(row.status, Object.values(BackgroundTaskStatus));
    tasks.total++;
    add(tasks.byStatus, status);
    add(tasks.byKindStatus[kind] ??= {}, status);
    if (status === "failed" || status === "partial") {
      tasks[status]++;
      add(health.errors.taskStatus, status);
      const message = row.errorSummary;
      add(health.errors.taskErrorKind, !message ? "unknown" :
        message.startsWith(UNDERSTANDING_BLOCKED) ? "understanding_blocked" :
        message.startsWith(UNDERSTANDING_FAILED) ? "understanding_failed" : "other");
    }
    const telemetry = health.aiRequests.taskTelemetry;
    telemetry.actual += row.aiCallCountActual;
    telemetry.estimated += row.aiCallCountEstimated;
    if ((status === "succeeded" || status === "partial") && hasMissingAiTelemetry(row)) telemetry.missingAlerts++;
    const parsedStages = parseTaskStageTimingsJson(row.stageTimingsJson);
    if (!parsedStages.length) tasksWithoutTimings++;
    const sampled = new Set<string>();
    for (const stage of parsedStages) {
      const key = code(stage.key, stages);
      const id = kind + "/" + key;
      if (!timings.has(id)) timings.set(id, { kind, key, samples: [], sampledTasks: 0 });
      if (stage.status === "failed") add(health.errors.stageFailures, key);
      if (stage.durationMs !== null && stage.durationMs >= 0) {
        const timing = timings.get(id)!;
        timing.samples.push(stage.durationMs);
        if (!sampled.has(id)) timing.sampledTasks++;
        sampled.add(id);
      }
    }
    if (kind !== "ingestion") return;
    for (const node of parseTaskTimelineJson(row.taskTimelineJson)) {
      const metric = (label: string) => node.metrics.find((m) => m.label === label)?.value;
      if (node.key === "rule_filter") {
        const rules = metric("命中规则过滤") ?? metric("命中黑名单");
        const rejected = metric("初筛拦截");
        if (rules !== undefined) record("命中规则过滤", rules);
        if (rejected !== undefined) record("过滤", rejected);
        continue;
      }
      const labels = node.key === "item_understanding" ? ["过滤", "分析失败", "拆分成功", "拆分失败", "子事件"] :
        node.key === "cluster_assignment" ? ["指纹命中", "AI归组", "跳过", "新建"] : [];
      for (const label of labels) {
        const value = metric(label);
        if (value !== undefined) record(label, value);
      }
      if (node.key === "cluster_merge") {
        const before = metric("候选组"), after = metric("合并后");
        if (before !== undefined && after !== undefined) record("合并", before - after);
      }
    }
  }

  function finish() {
    const entries = Array.from(timings.values(), ({ kind, key, samples, sampledTasks }) => {
      samples.sort((a, b) => a - b);
      const n = samples.length;
      const total = Object.values(tasks.byKindStatus[kind]).reduce((sum, value) => sum + value, 0);
      const percentile = (p: number) => samples[Math.ceil(p * n) - 1] ?? null;
      return { kind, key, sampleCount: n, missingCount: total - sampledTasks,
        avgMs: n ? samples.reduce((a, b) => a + b, 0) / n : null, p50Ms: percentile(.5), p95Ms: percentile(.95) };
    });
    const value = (label: string) => metrics.get(label) ?? null;
    return {
      health: { ...health, stageTimings: { additiveWallClock: false, tasksWithoutTimings, entries } },
      pipeline: {
        timelineBoundary: "ingestion_started_at",
        unavailableReason: "时间线指标为 null 表示没有留存对应指标，仅汇总有记录的任务",
        filter: { ...pipeline.filter, timeline: { filtered: value("过滤"), ruleFiltered: value("命中规则过滤"), analysisFailed: value("分析失败") } },
        group: { ...pipeline.group, timeline: { fingerprint: value("指纹命中"), ai: value("AI归组"), skipped: value("跳过"), created: value("新建") } },
        split: { ...pipeline.split, timeline: { succeeded: value("拆分成功"), failed: value("拆分失败"), events: value("子事件") } },
        merge: { ...pipeline.merge, timeline: { merged: value("合并") } },
        entity: pipeline.entity,
      },
    };
  }
  return { health, pipeline, task, finish };
}

const taskSelect = {
  id: true, kind: true, status: true, startedAt: true, progressTotal: true, aiCallCountActual: true,
  aiCallCountEstimated: true, stageTimingsJson: true, taskTimelineJson: true, errorSummary: true,
} satisfies Prisma.BackgroundTaskRunSelect;
type TaskRow = Prisma.BackgroundTaskRunGetPayload<{ select: typeof taskSelect }>;
type Period = ReturnType<typeof period>;

function screen(filter: Period["pipeline"]["filter"]["interestFilter"], json: string | null) {
  if (!json) { filter.unknown++; return; }
  try {
    const rounds = JSON.parse(json)?.rounds;
    if (!Array.isArray(rounds)) { filter.invalid++; return; }
    filter.enabled++;
    filter.rounds += rounds.length;
    for (const round of rounds) {
      if (round?.failure) add(filter.technicalFailures, code(round.failure, ["timeout", "request_failed", "invalid_response", "truncated", "empty_response"]));
      else add(filter.byDecision, code(round?.decision, ["pass", "filter", "uncertain"]));
    }
  } catch {
    filter.invalid++;
  }
}

async function readPeriods(db: Db, input: Range) {
  const { rangeStart: gte, rangeEndExclusive: lt, groupBy, dayCount } = input;
  const start = gte.getTime(), end = lt.getTime();
  const total = period();
  const days = Array.from({ length: groupBy === "day" ? dayCount : 0 }, period);
  const targets = (day: number | bigint) => days.length ? [total, days[Number(day)]] : [total];
  const bucket = (column: Prisma.Sql) => days.length
    ? Prisma.sql`CAST((${column} - ${start}) / ${DAY} AS INTEGER)` : Prisma.sql`0`;
  const createdDay = bucket(Prisma.sql`createdAt`);
  const startedDay = bucket(Prisma.sql`startedAt`);
  type Group = { day: bigint; n: bigint };
  let cursor: { id: string; startedAt: Date } | undefined;
  for (;;) {
    const rows: TaskRow[] = await db.backgroundTaskRun.findMany({
      where: { startedAt: { gte, lt }, ...(cursor && { OR: [
        { startedAt: { gt: cursor.startedAt } }, { startedAt: cursor.startedAt, id: { gt: cursor.id } },
      ] }) },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }], take: BATCH, select: taskSelect,
    });
    for (const row of rows) {
      for (const p of targets(Math.floor((row.startedAt!.getTime() - start) / DAY))) p.task(row);
    }
    if (rows.length < BATCH) break;
    const last = rows[rows.length - 1];
    cursor = { id: last.id, startedAt: last.startedAt! };
  }

  const excluded = await db.$queryRaw<Group[]>`
    SELECT ${createdDay} AS day, COUNT(*) AS n FROM background_task_runs
    WHERE startedAt IS NULL AND createdAt >= ${start} AND createdAt < ${end} GROUP BY day`;
  for (const row of excluded) for (const p of targets(row.day)) p.health.tasks.excludedNullStartedAt += Number(row.n);

  const fetchFields = ["sourceCount", "itemCount", "itemsAdded", "successCount", "failureCount"] as const;
  const fetches = await db.$queryRaw<(Group & Record<typeof fetchFields[number], bigint> & { triggerType: string; status: string })[]>`
    SELECT ${startedDay} AS day, triggerType, status, COUNT(*) AS n, SUM(sourceCount) AS sourceCount,
      SUM(itemCount) AS itemCount, SUM(itemsAdded) AS itemsAdded, SUM(successCount) AS successCount, SUM(failureCount) AS failureCount
    FROM fetch_runs WHERE startedAt >= ${start} AND startedAt < ${end} GROUP BY day, triggerType, status`;
  for (const row of fetches) for (const { health } of targets(row.day)) {
    const f = health.fetches, n = Number(row.n);
    f.total += n;
    add(f.byTriggerType, code(row.triggerType, ["scheduled", "manual"]), n);
    add(f.byStatus, code(row.status, ["running", "succeeded", "failed", "partial"]), n);
    if (row.status === "failed" || row.status === "partial") add(health.errors.fetchStatus, row.status, n);
    for (const key of fetchFields) f[key] += Number(row[key]);
  }

  type Receipt = Group & { operation: string; attemptType: string; status: string; errorKind: string | null;
    tokenUsageSource: string | null; parseFailures: bigint; missingUsage: bigint;
    promptTokens: bigint | null; completionTokens: bigint | null; totalTokens: bigint | null };
  const receipts = await db.$queryRaw<Receipt[]>`
    SELECT ${createdDay} AS day, operation, attemptType, status, errorKind, tokenUsageSource, COUNT(*) AS n,
      SUM(CASE WHEN parseDiagnosticJson IS NOT NULL OR parseSucceeded = 0 THEN 1 ELSE 0 END) AS parseFailures,
      SUM(CASE WHEN tokenUsageSource IS NULL OR totalTokens IS NULL THEN 1 ELSE 0 END) AS missingUsage,
      SUM(promptTokens) AS promptTokens, SUM(completionTokens) AS completionTokens, SUM(totalTokens) AS totalTokens
    FROM ai_request_receipts WHERE createdAt >= ${start} AND createdAt < ${end}
    GROUP BY day, operation, attemptType, status, errorKind, tokenUsageSource`;
  for (const r of receipts) for (const { health } of targets(r.day)) {
    const a = health.aiRequests, n = Number(r.n);
    a.attempts += n;
    add(a.byOperation, code(r.operation, operations), n);
    add(a.byAttemptType, code(r.attemptType, ["initial", "json_retry", "transient_retry", "structured_fallback", "business_repair", "model_fallback"]), n);
    add(a.byStatus, code(r.status, ["in_flight", "succeeded", "failed", "unknown", "denied_budget", "blocked_unresolved"]), n);
    add(a.byErrorKind, code(r.errorKind, ["Error", "TimeoutError", "AbortError", "SyntaxError", "OrphanedInFlight", "TypeError", "APIError"]), n);
    add(a.byTokenUsageSource, code(r.tokenUsageSource, ["provider", "estimated", "mixed"]), n);
    if (r.tokenUsageSource === "estimated" || r.tokenUsageSource === "mixed") a.estimatedUsage += n;
    a.missingUsage += Number(r.missingUsage);
    a.parseFailures += Number(r.parseFailures);
    for (const key of ["promptTokens", "completionTokens", "totalTokens"] as const) {
      if (r[key] !== null) a[key] = (a[key] ?? 0) + Number(r[key]);
    }
  }

  // No standalone createdAt index on items. Walk SQLite rowids once, including for 31 daily buckets.
  type Item = { seq: bigint; day: bigint; derived: bigint; moderationStatus: string; moderationReason: string | null; interestFilterJson: string | null };
  let seq: bigint | undefined;
  for (;;) {
    const rows: Item[] = await db.$queryRaw<Item[]>`
      SELECT rowid AS seq, ${createdDay} AS day, parentItemId IS NOT NULL AS derived, moderationStatus, moderationReason, interestFilterJson
      FROM items WHERE createdAt >= ${start} AND createdAt < ${end} ${seq === undefined ? Prisma.empty : Prisma.sql`AND rowid > ${seq}`}
      ORDER BY rowid LIMIT ${BATCH}`;
    for (const row of rows) for (const { pipeline } of targets(row.day)) {
      const m = row.derived ? pipeline.filter.derived : pipeline.filter.ordinary;
      m.total++;
      add(m.byStatus, code(row.moderationStatus, Object.values(ModerationStatus)));
      add(m.byReason, code(row.moderationReason, Object.values(ModerationReason)));
      if (!row.derived) screen(pipeline.filter.interestFilter, row.interestFilterJson);
    }
    if (rows.length < BATCH) break;
    seq = rows[rows.length - 1].seq;
  }

  const changes = await db.$queryRaw<(Group & { fromStatus: string; toStatus: string })[]>`
    SELECT ${bucket(Prisma.sql`changedAt`)} AS day, fromStatus, toStatus, COUNT(*) AS n FROM source_health_logs
    WHERE changedAt >= ${start} AND changedAt < ${end} GROUP BY day, fromStatus, toStatus`;
  for (const row of changes) for (const { health } of targets(row.day)) {
    const c = health.sourceHealthChanges, n = Number(row.n);
    const from = normalizeSourceHealthStatus(row.fromStatus), to = normalizeSourceHealthStatus(row.toStatus);
    add(c.transitions, from + "_to_" + to, n);
    if (to === "failed" && from !== "failed") c.toFailed += n;
    if (from === "failed" && to === "healthy") c.recovered += n;
  }
  const decisions = await db.$queryRaw<(Group & { kind: string; source: string; relation: string })[]>`
    SELECT ${createdDay} AS day, kind, source, relation, COUNT(*) AS n FROM cluster_decisions
    WHERE kind IN ('item_cluster','cluster_pair') AND createdAt >= ${start} AND createdAt < ${end}
    GROUP BY day, kind, source, relation`;
  for (const row of decisions) for (const { pipeline } of targets(row.day)) {
    const section = row.kind === "item_cluster" ? pipeline.group : pipeline.merge;
    section.decisions += Number(row.n);
    add(section.byRelation, code(row.relation, Object.values(ClusterDecisionRelation)), Number(row.n));
    if ("bySource" in section) add(section.bySource, code(row.source, Object.values(ClusterDecisionSource)), Number(row.n));
  }
  const applied = await db.$queryRaw<(Group & { appliedAction: string | null })[]>`
    SELECT ${bucket(Prisma.sql`appliedAt`)} AS day, appliedAction, COUNT(*) AS n FROM cluster_decisions
    WHERE kind = 'cluster_pair' AND appliedAt >= ${start} AND appliedAt < ${end} GROUP BY day, appliedAction`;
  for (const row of applied) for (const { pipeline } of targets(row.day)) {
    add(pipeline.merge.byAppliedAction, code(row.appliedAction, ["manual_review_merge", "manual_review_ignore", "merge_clusters_internal", "stale_orphan_cluster"]), Number(row.n));
  }
  const entities = await db.$queryRaw<(Group & { decision: "kept" | "ignored" })[]>`
    SELECT ${bucket(Prisma.sql`updatedAt`)} AS day, decision, COUNT(*) AS n FROM entity_suggestion_decisions
    WHERE updatedAt >= ${start} AND updatedAt < ${end} AND decision IN ('kept','ignored') GROUP BY day, decision`;
  for (const row of entities) for (const { pipeline } of targets(row.day)) pipeline.entity[row.decision] += Number(row.n);

  // Distinct counts are not additive across days. Keep identifiers inside SQLite.
  for (const daily of days.length ? [false, true] : [false]) {
    const by = (field: Prisma.Sql) => daily ? bucket(field) : Prisma.sql`0`;
    const at = (day: bigint) => daily ? days[Number(day)] : total;
    const logs = await db.$queryRaw<Group[]>`
      SELECT ${by(Prisma.sql`changedAt`)} AS day, COUNT(DISTINCT sourceId) AS n FROM source_health_logs
      WHERE changedAt >= ${start} AND changedAt < ${end} GROUP BY day`;
    for (const r of logs) at(r.day).health.sourceHealthChanges.affectedSources = Number(r.n);
    const pairs = await db.$queryRaw<Group[]>`
      SELECT ${by(Prisma.sql`createdAt`)} AS day, COUNT(DISTINCT pairKey) AS n FROM cluster_decisions
      WHERE kind = 'cluster_pair' AND createdAt >= ${start} AND createdAt < ${end} GROUP BY day`;
    for (const r of pairs) at(r.day).pipeline.merge.distinctPairs = Number(r.n);
    const links = await db.$queryRaw<(Group & { parents: bigint })[]>`
      SELECT ${by(Prisma.sql`createdAt`)} AS day, COUNT(*) AS n, COUNT(DISTINCT parentItemId) AS parents
      FROM aggregation_split_links WHERE createdAt >= ${start} AND createdAt < ${end} GROUP BY day`;
    for (const r of links) {
      const split = at(r.day).pipeline.split;
      split.retainedLinks = Number(r.n);
      split.distinctParents = Number(r.parents);
    }
  }
  return { ...total.finish(), buckets: days.map((p, i) => ({
    date: getTodayDailyReportDate(new Date(start + i * DAY)), ...p.finish(),
  })) };
}

async function recovery(db: Db, now: Date) {
  const since = new Date(now.getTime() - ITEM_PROCESSING_RECOVERY_LOOKBACK_MS);
  const result = { eligibleSince: since.toISOString(), ready: 0, byReason: distribution(), future: 0,
    exhausted: 0, stopped: 0, outsideLookback: 0 };
  const { AND, ...common } = recoveryBaseWhere;
  let after: string | undefined;
  for (;;) {
    const rows = await db.item.findMany({
      where: { ...common, id: { gt: after }, OR: [{ AND }, { errorMessage: { startsWith: UNDERSTANDING_BLOCKED } }] },
      select: { ...recoverySelect, updatedAt: true }, orderBy: { id: "asc" }, take: BATCH,
    });
    for (const row of rows) {
      if (row.errorMessage?.startsWith(UNDERSTANDING_BLOCKED)) { result.stopped++; continue; }
      const reasons = classifyItemProcessingRecoveryReasons({ ...row, hasActiveSplitChildren: row._count.aggregationSplitChildren > 0 });
      if (!reasons.length) continue;
      if (row.processingAttemptCount >= ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS) result.exhausted++;
      else if (row.updatedAt < since) result.outsideLookback++;
      else if (row.nextProcessingRetryAt && row.nextProcessingRetryAt > now) result.future++;
      else {
        result.ready++;
        for (const reason of reasons) add(result.byReason, reason);
      }
    }
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1].id;
  }
  return result;
}

async function snapshot(db: Db, now: Date) {
  const since = new Date(now.getTime() - DAY);
  const age = (date: Date | null) => date ? Math.max(0, now.getTime() - date.getTime()) : null;
  const sources = { enabled: 0, byHealth: distribution(), attention: 0, byReason: distribution() };
  const enabled = await db.$queryRaw<{ healthStatus: string; latest: bigint | null; itemCount: bigint }[]>`
    SELECT s.healthStatus, COUNT(i.createdAt) AS itemCount, MAX(i.createdAt) AS latest FROM sources s
    LEFT JOIN items i ON i.sourceId = s.id WHERE s.enabled = 1 GROUP BY s.id`;
  for (const row of enabled) {
    const healthStatus = normalizeSourceHealthStatus(row.healthStatus);
    const latest = row.latest === null ? null : new Date(Number(row.latest));
    const reasons = sourceAttentionCodes({ healthStatus, itemCount: Number(row.itemCount),
      inactiveDays: getInactiveDays(latest, now) });
    sources.enabled++;
    add(sources.byHealth, healthStatus);
    if (reasons.length) sources.attention++;
    for (const reason of reasons) add(sources.byReason, reason);
  }
  const queue = await db.backgroundTaskRun.groupBy({
    by: ["status", "kind"], where: { status: { in: ["queued", "running"] } },
    _count: true, _min: { createdAt: true, startedAt: true },
  });
  function queueState(status: "queued" | "running") {
    const byKind = distribution();
    let oldestAgeMs: number | null = null;
    let total = 0;
    for (const row of queue.filter((q) => q.status === status)) {
      add(byKind, code(row.kind, Object.values(BackgroundTaskKind)), row._count);
      total += row._count;
      const ms = age(status === "queued" ? row._min.createdAt : row._min.startedAt);
      if (ms !== null) oldestAgeMs = Math.max(oldestAgeMs ?? 0, ms);
    }
    return { total, byKind, oldestAgeMs };
  }
  const backlog = await db.ingestionBacklog.aggregate({ _count: true, _min: { createdAt: true } });
  const filtered = { total: 0, byReason: distribution(), independentReviewFlag: false };
  for (const row of await db.item.groupBy({ by: ["moderationReason"], where: { moderationStatus: "filtered" }, _count: true })) {
    filtered.total += row._count;
    add(filtered.byReason, code(row.moderationReason, Object.values(ModerationReason)), row._count);
  }
  const splits = { detected: 0, failed: 0, parsed: 0 };
  for (const row of await db.item.groupBy({ by: ["aggregationParseStatus"], where: splitReviewWhere, _count: true })) {
    const key = row.aggregationParseStatus;
    if (key === "detected" || key === "failed" || key === "parsed") splits[key] = row._count;
  }
  const entities = {
    total: 0, byReason: distribution(), priority: await db.entitySuggestionCandidate.count({ where: priorityEntityWhere }),
    priorityCriteria: { status: priorityEntityWhere.status, minConfidence: priorityEntityWhere.confidence.gte,
      minAffectedItems: priorityEntityWhere.affectedItemCount.gte, includesTokenOverlap: true },
  };
  for (const row of await db.entitySuggestionCandidate.groupBy({ by: ["reason"], where: activeEntitySuggestionWhere, _count: true })) {
    entities.total += row._count;
    add(entities.byReason, code(row.reason, ["compact_match", "punctuation_match", "singular_match", "edit_distance", "auto_alias_vote", "auto_alias_scan"]), row._count);
  }
  const clusters = await countClusterReviews(db);
  const recent = await countClusterReviews(db, since);
  const adminActionItemsCompatibility = {
    window: "rolling_24h", since: since.toISOString(), sources: sources.attention, entities: entities.total,
    clusters: recent.total,
    filteredContent: await db.item.count({ where: { moderationStatus: "filtered", updatedAt: { gte: since } } }),
    aggregationSplits: await db.item.count({ where: { ...splitReviewWhere, updatedAt: { gte: since } } }),
    tasks: await db.backgroundTaskRun.count({ where: { status: { in: [...issueTaskStatuses] }, startedAt: { gte: since } } }),
  };
  return {
    asOf: now.toISOString(), historicalEndOfDayBacklog: null, unavailableReason: "仅保留当前积压，无法还原历史日末快照",
    sources, taskQueue: { queued: queueState("queued"), running: queueState("running") },
    ingestionBacklog: { total: backlog._count, oldestAgeMs: age(backlog._min.createdAt) },
    processingRecovery: await recovery(db, now),
    reviewBacklog: { splits, filtered, clusters: { openDecisions: clusters.total, distinctPairs: clusters.distinctPairs }, entities },
    adminActionItemsCompatibility,
  };
}

export async function readPipelineSummary(input: Range) {
  const periods = await readPeriods(prisma, input);
  // Prisma SQLite transactions use BEGIN IMMEDIATE, even for read-only work.
  const current = await snapshot(prisma, new Date());
  return {
    schemaVersion: 1, start: input.start, end: input.end, dayCount: input.dayCount, timezone: DAILY_REPORT_TIMEZONE,
    rangeStart: input.rangeStart.toISOString(), rangeEndExclusive: input.rangeEndExclusive.toISOString(),
    groupBy: input.groupBy, asOf: current.asOf, ...periods, snapshot: current,
  };
}
