import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { getPipelineSummaryForService as summary } from "@/lib/service-access/queries";

const input = { start: "2024-01-01", end: "2024-01-03" };
const start = new Date("2023-12-31T16:00:00Z");
const next = new Date("2024-01-01T16:00:00Z");
const end = new Date("2024-01-03T16:00:00Z");
const now = new Date("2024-02-01T16:00:00Z");
const secret = "SENTINEL_https://private.invalid/sk-credentials";

async function reset() {
  await prisma.fetchRun.deleteMany();
  await prisma.backgroundTaskRun.deleteMany();
  await prisma.aiRequestReceipt.deleteMany();
  await prisma.sourceHealthLog.deleteMany();
  await prisma.clusterDecision.deleteMany();
  await prisma.entitySuggestionDecision.deleteMany();
  await prisma.entitySuggestionCandidate.deleteMany();
  await prisma.item.deleteMany();
  await prisma.source.deleteMany();
}

function assertSafe(value: unknown) {
  if (typeof value === "string") expect(value).not.toMatch(/SENTINEL|https?:|private\.invalid|sk-credentials/);
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) { assertSafe(key); assertSafe(child); }
  }
}

describe("pipeline summary", () => {
  beforeEach(async () => {
    await reset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(async () => { vi.useRealTimers(); await reset(); });

  it.each([
    {}, { start: input.start }, { ...input, end: "2024-1-02" }, { ...input, start: " 2024-01-01" },
    { ...input, end: "2023-02-29" }, { ...input, start: "2024-01-04" }, { ...input, groupBy: "week" },
    { ...input, end: "2024-02-01" }, { start: "2024-02-02", end: "2024-02-02" },
    { start: "2024-02-03", end: "2024-02-03" },
  ])("rejects invalid or incomplete windows %j", async (args) => {
    await expect(summary(args)).rejects.toMatchObject({ status: 400 });
  });

  it("includes yesterday and all 31 complete days, with no snapshot in empty buckets", async () => {
    const result = await summary({ start: "2024-01-02", end: "2024-02-01", groupBy: "day" });
    expect(result.dayCount).toBe(31);
    expect(result.buckets).toHaveLength(31);
    expect(result.buckets[30]).toEqual({ date: "2024-02-01", health: result.health, pipeline: result.pipeline });
    expect(result.health.tasks.total).toBe(0);
    expect(result.health.aiRequests.totalTokens).toBeNull();
    expect(result.snapshot.taskQueue.queued.oldestAgeMs).toBeNull();
    expect(result.snapshot.ingestionBacklog.oldestAgeMs).toBeNull();
    expect(result.snapshot.historicalEndOfDayBacklog).toBeNull();
    expect((await summary({ start: "2024-02-01", end: "2024-02-01" })).buckets).toEqual([]);
  });

  it("separates event clocks, deduplicates across midnight and redacts every key and value", async () => {
    const source = await prisma.source.create({ data: {
      name: secret, rssUrl: secret, siteUrl: secret, healthStatus: "failed", healthMessage: secret,
    } });
    const task = { kind: "ingestion", triggerType: "manual", label: secret, errorSummary: secret, createdAt: start } as const;
    const timeline = [
      ["item_understanding", ["过滤", "分析失败", "拆分成功", "拆分失败", "子事件"]],
      ["cluster_assignment", ["指纹命中", "AI归组", "跳过", "新建"]],
      ["cluster_merge", ["合并后", "候选组"]],
    ] as const;
    await prisma.backgroundTaskRun.createMany({ data: [
      { ...task, startedAt: new Date(+start - 1), status: "failed" },
      { ...task, startedAt: start, status: "partial", aiCallCountActual: 3,
        stageTimingsJson: JSON.stringify([{ key: "source_sync", label: secret, durationMs: 10 },
          { key: secret, label: secret, status: "failed", detail: secret }]),
        taskTimelineJson: JSON.stringify(timeline.map(([key, labels]) => ({ key, label: secret, status: "partial",
          metrics: labels.map((label, i) => ({ label, value: i + 1 })) }))) },
      { ...task, startedAt: new Date(+next - 1), status: "failed",
        stageTimingsJson: JSON.stringify([{ key: "source_sync", label: secret, durationMs: 30 }]) },
      { ...task, startedAt: next, status: "succeeded", kind: "item_reanalyze", progressTotal: 1,
        stageTimingsJson: JSON.stringify([{ key: "ai_call", label: secret }]) },
      { ...task, startedAt: new Date(+end - 1), status: "succeeded" },
      { ...task, startedAt: end, status: "running" }, { ...task, status: "queued" },
    ] });
    await prisma.fetchRun.create({ data: { triggerType: "manual", startedAt: start, errorSummary: secret,
      status: "partial", sourceCount: 2, failureCount: 3, successCount: 1, itemsAdded: 4, itemCount: 7 } });
    const receipt = { operation: secret, attemptType: secret, model: secret, promptFingerprint: secret,
      configFingerprint: secret, status: secret, errorKind: secret, errorMessage: secret, responseRaw: secret };
    await prisma.aiRequestReceipt.createMany({ data: [
      { ...receipt, requestId: "a", createdAt: start, parseDiagnosticJson: secret, totalTokens: 6, tokenUsageSource: "estimated" },
      { ...receipt, requestId: "b", createdAt: next, operation: "item_filter", status: "failed" },
      { ...receipt, requestId: "c", createdAt: end, totalTokens: 99 },
    ] });
    const log = { sourceId: source.id, sourceName: secret, message: secret };
    await prisma.sourceHealthLog.createMany({ data: [
      { ...log, fromStatus: "healthy", toStatus: "failed", changedAt: start },
      { ...log, fromStatus: "failed", toStatus: "healthy", changedAt: next },
    ] });
    const item = { sourceId: source.id, originalTitle: secret, originalUrl: secret, canonicalUrl: secret,
      fullText: secret, summaryText: secret, publishedAt: end, createdAt: start };
    const parent = await prisma.item.create({ data: { ...item, urlHash: "p", moderationReason: "marketing",
      moderationStatus: "filtered", isAggregation: true, aggregationParseStatus: "failed",
      interestFilterJson: JSON.stringify({ rounds: [{ decision: "uncertain" }, { failure: "timeout" }, { failure: secret }] }) } });
    const child = await prisma.item.create({ data: { ...item, urlHash: "c", parentItemId: parent.id } });
    await prisma.aggregationSplitLink.create({ data: { parentItemId: parent.id, childItemId: child.id,
      eventIndex: 1, fingerprint: secret, oneLiner: secret, createdAt: next } });
    await prisma.ingestionBacklog.create({ data: { sourceId: source.id, urlHash: "old", payload: secret, createdAt: start } });
    const decision = { pairKey: secret, source: "llm", inputHash: secret, relation: "same_event", reasonText: secret } as const;
    await prisma.clusterDecision.createMany({ data: [
      { ...decision, kind: "item_cluster", createdAt: start },
      { ...decision, kind: "cluster_pair", createdAt: start, appliedAt: next, appliedAction: "manual_review_merge" },
      { ...decision, kind: "cluster_pair", createdAt: next, appliedAt: end, appliedAction: secret },
      { ...decision, kind: "cluster_pair", createdAt: new Date(+start - 1), appliedAt: start, appliedAction: secret },
    ] });
    await prisma.entitySuggestionDecision.create({ data: { sourceEntityNormalized: secret, targetEntityNormalized: secret,
      decision: "kept", updatedAt: next } });

    const result = await summary({ ...input, groupBy: "day" });
    assertSafe(result);
    expect(result.rangeStart).toBe(start.toISOString());
    expect(result.rangeEndExclusive).toBe(end.toISOString());
    expect(result.buckets.map((b) => b.health.tasks.total)).toEqual([2, 1, 1]);
    expect(result.buckets[1].pipeline.merge.byAppliedAction).toEqual({ manual_review_merge: 1 });
    expect(result.health).toMatchObject({
      tasks: { total: 4, failed: 1, partial: 1, excludedNullStartedAt: 1, byKindStatus: { ingestion: { failed: 1 } } },
      fetches: { total: 1, failureCount: 3, itemsAdded: 4, byTriggerType: { manual: 1 } },
      errors: { taskErrorKind: { other: 2 }, stageFailures: { other: 1 } },
      aiRequests: { attempts: 2, totalTokens: 6, estimatedUsage: 1, missingUsage: 1, parseFailures: 1,
        byOperation: { other: 1, item_filter: 1 }, taskTelemetry: { actual: 3, missingAlerts: 1 } },
      sourceHealthChanges: { toFailed: 1, recovered: 1, affectedSources: 1 },
    });
    expect(result.health.stageTimings.entries).toContainEqual({ kind: "ingestion", key: "source_sync", sampleCount: 2,
      missingCount: 1, avgMs: 20, p50Ms: 10, p95Ms: 30 });
    expect(result.pipeline).toMatchObject({
      filter: { ordinary: { total: 1, byReason: { marketing: 1 } }, derived: { total: 1 },
        timeline: { filtered: 1, analysisFailed: 2 }, interestFilter: { rounds: 3, technicalFailures: { timeout: 1, other: 1 } } },
      group: { decisions: 1, bySource: { llm: 1 }, timeline: { fingerprint: 1, ai: 2, skipped: 3, created: 4 } },
      split: { retainedLinks: 1, distinctParents: 1, timeline: { succeeded: 3, failed: 4, events: 5 } },
      merge: { decisions: 2, distinctPairs: 1, byAppliedAction: { other: 1, manual_review_merge: 1 }, timeline: { merged: 1 } },
      entity: { kept: 1, ignored: 0 },
    });
    expect(result.snapshot).toMatchObject({
      asOf: result.asOf, sources: { enabled: 1, attention: 1, byReason: { failed: 1, stale: 1 } },
      taskQueue: { queued: { total: 1, oldestAgeMs: +now - +start }, running: { total: 1, oldestAgeMs: +now - +end } },
      ingestionBacklog: { total: 1, oldestAgeMs: +now - +start }, reviewBacklog: { splits: { failed: 1 }, filtered: { total: 1 } },
    });
    const plain = await summary(input);
    expect(plain).toEqual({ ...result, groupBy: "none", buckets: [] });
    expect(await prisma.backgroundTaskRun.count()).toBe(7);
  });

  it("walks beyond the recovery cap and stable same-timestamp task cursor", async () => {
    const source = await prisma.source.create({ data: { name: secret, rssUrl: secret, siteUrl: secret } });
    const item = { sourceId: source.id, originalUrl: secret, originalTitle: secret, canonicalUrl: secret,
      publishedAt: now, status: "processed", summaryStatus: "failed", updatedAt: now } as const;
    await prisma.item.createMany({ data: [
      ...Array.from({ length: 501 }, (_, i) => ({ ...item, urlHash: String(i) })),
      { ...item, urlHash: "later", nextProcessingRetryAt: new Date(+now + 1) },
      { ...item, urlHash: "limit", processingAttemptCount: 3 },
      { ...item, urlHash: "stop", status: "failed", errorMessage: "条目理解停止重试：" + secret },
      { ...item, urlHash: "old", updatedAt: start }, { ...item, urlHash: "filtered", moderationStatus: "filtered" },
    ] });
    await prisma.backgroundTaskRun.createMany({ data: Array.from({ length: 501 }, () => ({
      kind: "ingestion" as const, label: secret, status: "succeeded" as const, triggerType: "manual" as const, startedAt: start,
    })) });
    const result = await summary(input);
    expect(result.health.tasks.total).toBe(501);
    expect(result.snapshot.processingRecovery).toMatchObject({ ready: 501, future: 1, exhausted: 1, stopped: 1,
      outsideLookback: 1, byReason: { summary_failed: 501 } });
  });

  it.each([
    ["background_task_runs", "startedAt >= 1 AND startedAt < 2", "background_task_runs_startedAt_idx"],
    ["items", "moderationStatus='filtered' AND updatedAt>=1", "items_moderationStatus_updatedAt_idx"],
    ["items", "isAggregation=1 AND aggregationParseStatus IN ('detected','failed','parsed') AND updatedAt>=1", "items_aggregationParseStatus_updatedAt_idx"],
    ["cluster_decisions", "kind='cluster_pair' AND createdAt>=1 AND createdAt<2", "cluster_decisions_kind_createdAt_idx"],
  ])("uses the expected index for %s %s", async (table, where, index) => {
    const plan = await prisma.$queryRawUnsafe<{ detail: string }[]>(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ${table} WHERE ${where}`);
    expect(plan.some((row) => row.detail.includes("SEARCH") && row.detail.includes(index))).toBe(true);
  });
});
