import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  runtimeConfig: null as unknown,
  rssItems: [] as unknown[],
  dailyReportOutcome: null as "partial" | "rejected" | "unavailable" | null,
  aliasPairCalls: 0,
  understandingOverride: null as Record<string, unknown> | null,
  understandingCalls: 0,
}));

vi.mock("@/lib/daily-report/generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/daily-report/generation")>();
  return {
    ...actual,
    executeDailyReportWorkflowStage: vi.fn(async (_taskRun: unknown, stage: string, projection: {
      onCheckpoint?: (checkpoint: unknown) => Promise<void>;
      onPartial?: (summary: string) => Promise<void>;
    }) => {
      await ensureDefaultDailyReportSchedule();
      const outcome = mockState.dailyReportOutcome;
      if (stage !== "persist_publish" || !outcome) return;
      await projection.onCheckpoint?.({ reviewStatus: outcome === "partial" ? "passed" : outcome });
      const summary = outcome === "partial"
        ? "日报部分完成"
        : outcome === "rejected"
          ? "审核未通过，已保留草稿"
          : "审核不可用，已保留草稿";
      await projection.onPartial?.(summary);
    }),
  };
});

vi.mock("@/lib/ai/provider-next", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAiProvider: (_config: unknown, _prompts: unknown, _client: unknown, options?: {
    onUsage?: (usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cachedTokens: number;
      cachedTokensReported: boolean;
      tokenUsageSource: "provider";
    }, usageKey?: string) => void;
  }) => new Proxy({}, {
    get: (_target, property) => {
      if (property === "assessEntityAliasPairs") {
        return async (input: { pairs: Array<{ aName: string; bName: string }> }) => {
          mockState.aliasPairCalls += 1;
          options?.onUsage?.({
            promptTokens: 640,
            completionTokens: 90,
            totalTokens: 730,
            cachedTokens: 0,
            cachedTokensReported: false,
            tokenUsageSource: "provider",
          }, "entity_alias_check");
          return input.pairs.map(() => ({ isSameEntity: false, confidence: "high", canonicalName: null }));
        };
      }
      return vi.fn(async () => null);
    },
  }),
}));

vi.mock("@/lib/items/service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveAiProvider: vi.fn(async (_provider: unknown, options?: {
    onUsage?: (usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cachedTokens: number;
      cachedTokensReported: boolean;
      tokenUsageSource: "provider";
    }, usageKey?: string) => void;
  }) => ({
    understandItem: vi.fn(async () => {
      mockState.understandingCalls += 1;
      options?.onUsage?.({
        promptTokens: 310,
        completionTokens: 70,
        totalTokens: 380,
        cachedTokens: 12,
        cachedTokensReported: true,
        tokenUsageSource: "provider",
      }, "item_understanding");
      const validResult = {
        summary: "测试摘要",
        translatedTitle: "测试中文标题",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 80,
        qualityRationale: "测试",
        eventSignature: { eventType: null, eventSubject: null, eventAction: null, eventObject: null, eventDate: null },
        aggregation: { isAggregation: false, mainEvent: null, events: [] },
        diagnostics: { summaryValid: true, analysisValid: true, aggregationValid: true },
      };
      return mockState.understandingOverride
        ? { ...validResult, ...mockState.understandingOverride }
        : validResult;
    }),
  })),
  generateItemReanalysisUnderstanding: vi.fn(async (_itemId: string, options: { aiProvider: { understandItem: () => Promise<unknown> } }) =>
    options.aiProvider.understandItem()),
  generateItemRegenerationUnderstanding: vi.fn(async (_item: unknown, options: { aiProvider: { understandItem: () => Promise<unknown> } }) =>
    options.aiProvider.understandItem()),
}));

vi.mock("@/lib/ingestion/parser", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createRssParser: () => ({ parseURL: vi.fn(async () => ({ items: mockState.rssItems })) }),
}));

vi.mock("@/lib/settings/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/service")>();
  return {
    ...actual,
    getIngestionRuntimeConfig: vi.fn(async () => mockState.runtimeConfig
      ?? actual.getIngestionRuntimeConfig()),
  };
});

vi.mock("@/lib/entities/service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  autoNormalizeEntityAliases: vi.fn(async (_now: Date, aiProvider?: {
    assessEntityAliasPairs?: (input: { pairs: Array<{ aName: string; bName: string; evidence: string[] }> }) => Promise<unknown>;
  }) => {
    await aiProvider?.assessEntityAliasPairs?.({ pairs: [{ aName: "A", bName: "B", evidence: [] }] });
    return {
      result: { candidatePairs: 1, adjudicatedPairs: 1, autoMergedAliases: 0, mediumSuggestions: 0 },
      mediumRecords: [],
    };
  }),
}));

// vitest 环境下 Mastra step 内读取 settings 会悬挂（真实 worker 无此问题），
// cluster 摘要用例改为注入 stub provider，只验证 tracker + 用量投影接线。
vi.mock("@/lib/clusters/service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveClusterSummaryProvider: vi.fn(async (options?: {
    onUsage?: (usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cachedTokens: number;
      cachedTokensReported: boolean;
      tokenUsageSource: "provider";
    }, usageKey?: string) => void;
  }) => ({
    summarizeCluster: vi.fn(async () => {
      options?.onUsage?.({
        promptTokens: 420,
        completionTokens: 80,
        totalTokens: 500,
        cachedTokens: 0,
        cachedTokensReported: false,
        tokenUsageSource: "provider",
      }, "cluster_summary");
      return null;
    }),
  })),
}));

import { prisma } from "@/lib/db";
import { buildClusterSummaryInputHash } from "@/lib/clusters/helpers";
import type { ClusterSummaryWorkflowPayload } from "@/lib/clusters/service";
import { ensureDefaultDailyReportSchedule } from "@/lib/tasks/service";
import { getAiRuntime, triggerTaskWorkflow } from "@/lib/ai-orchestration/runtime";
import { createClusterSummaryWorkflowDefinition } from "@/lib/workflows/clusters";
import {
  createItemReanalyzeWorkflowDefinition,
  createItemRegenerationWorkflowDefinition,
} from "@/lib/workflows/items";

describe("Mastra staged task workflows", () => {
  beforeEach(async () => {
    mockState.runtimeConfig = null;
    mockState.rssItems = [];
    mockState.dailyReportOutcome = null;
    mockState.aliasPairCalls = 0;
    mockState.understandingOverride = null;
    mockState.understandingCalls = 0;
    await prisma.item.deleteMany();
    await prisma.fetchRun.deleteMany();
    await prisma.backgroundTaskRun.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.taskSchedule.deleteMany();
    await prisma.clusterMergeCleanPairCandidate.deleteMany();
    await prisma.entitySuggestionCandidate.deleteMany();
  });

  it("executes every item-cleanup stage and persists the framework checkpoint", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "queued",
        label: "清理过期条目",
      },
    });

    const result = await triggerTaskWorkflow("item_cleanup", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}");

    expect(result.status).toBe("succeeded");
    expect(stored.status).toBe("succeeded");
    expect(checkpoint.__mastra.step.stepId).toBe("item_cleanup-cluster_finalize");
    expect(checkpoint.__mastra.lifecycle.event).toBe("finish");
    expect(stored.progressLabel).toContain("清理完成：");
    const stageTimings = JSON.parse(stored.stageTimingsJson ?? "[]") as Array<{ key: string; status?: string }>;
    expect(stageTimings).toHaveLength(4);
    expect(stageTimings.every((timing) => timing.status === "succeeded")).toBe(true);
  });

  it("does not resume a terminal task row through a Mastra workflow", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "failed",
        label: "已失败任务",
        progressLabel: "已结束",
        errorSummary: "prior failure",
        finishedAt: new Date(),
      },
    });

    const result = await triggerTaskWorkflow("item_cleanup", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });

    expect(result.status).toBe("failed");
    expect(stored.status).toBe("failed");
    expect(stored.progressLabel).toBe("已结束");
    expect(stored.errorSummary).toBe("prior failure");
    expect(stored.pipelineCheckpointJson).toBeNull();
  });

  it("does not resume a terminal staged daily report task", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "cancelled",
        label: "已取消日报",
        finishedAt: new Date(),
      },
    });

    const result = await triggerTaskWorkflow("daily_report_generate", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });

    expect(result.status).toBe("cancelled");
    expect(stored.status).toBe("cancelled");
    expect(stored.pipelineCheckpointJson).toBeNull();
  });

  it("writes back daily schedule lastRunStatus when a scheduled run succeeds", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "scheduled",
        status: "queued",
        label: "日报生成",
      },
    });

    const result = await triggerTaskWorkflow("daily_report_generate", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const schedule = await prisma.taskSchedule.findFirstOrThrow();

    expect(result.status).toBe("succeeded");
    expect(stored.status).toBe("succeeded");
    expect(schedule.lastRunStatus).toBe("succeeded");
    expect(schedule.lastRunStartedAt).not.toBeNull();
    expect(schedule.lastRunFinishedAt).not.toBeNull();
  });

  it.each([
    { outcome: "partial" as const, reviewStatus: "passed", summary: "日报部分完成" },
    { outcome: "rejected" as const, reviewStatus: "rejected", summary: "审核未通过，已保留草稿" },
    { outcome: "unavailable" as const, reviewStatus: "unavailable", summary: "审核不可用，已保留草稿" },
  ])("projects final daily report $outcome outcome to scheduled partial status", async ({ outcome, reviewStatus, summary }) => {
    mockState.dailyReportOutcome = outcome;
    await ensureDefaultDailyReportSchedule();
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "scheduled",
        status: "queued",
        label: "日报生成",
      },
    });

    const result = await triggerTaskWorkflow("daily_report_generate", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}");
    const schedule = await prisma.taskSchedule.findFirstOrThrow();

    expect(result.status).toBe("partial");
    expect(stored.status).toBe("partial");
    expect(stored.progressLabel).toBe("部分完成");
    expect(stored.errorSummary).toBe(summary);
    expect(checkpoint.reviewStatus).toBe(reviewStatus);
    expect(schedule.lastRunStatus).toBe("partial");
  });

  it("records cancellation on the daily schedule when a scheduled run is cancelled", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "scheduled",
        status: "queued",
        label: "日报生成",
        cancelRequestedAt: new Date(),
      },
    });

    const result = await triggerTaskWorkflow("daily_report_generate", taskRun.id);
    const schedule = await prisma.taskSchedule.findFirstOrThrow();

    expect(result.status).toBe("cancelled");
    expect(schedule.lastRunStatus).toBe("cancelled");
  });

  it("records terminal status on the ingestion schedule for scheduled ingestion runs", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "scheduled",
        status: "queued",
        label: "定时抓取",
        cancelRequestedAt: new Date(),
      },
    });

    const result = await triggerTaskWorkflow("ingestion", taskRun.id);
    const schedule = await prisma.taskSchedule.findFirstOrThrow({ where: { key: "ingestion_default" } });

    expect(result.status).toBe("cancelled");
    expect(schedule.lastRunStatus).toBe("cancelled");
  });

  it("does not write schedule run status for manual daily report runs", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "queued",
        label: "日报生成",
      },
    });

    const result = await triggerTaskWorkflow("daily_report_generate", taskRun.id);
    const schedule = await prisma.taskSchedule.findFirstOrThrow();

    expect(result.status).toBe("succeeded");
    expect(schedule.lastRunStatus).toBeNull();
  });

  it("persists cancellation for a queued staged task before business side effects", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "queued",
        label: "清理过期条目",
        cancelRequestedAt: new Date(),
      },
    });

    const result = await triggerTaskWorkflow("item_cleanup", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}");

    expect(result.status).toBe("cancelled");
    expect(stored.status).toBe("cancelled");
    expect(checkpoint.__mastra.lifecycle.event).toBe("cancel");
  });

  it("runs recovery through batch and persist stages when no candidates are due", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_processing_recovery",
        triggerType: "manual",
        status: "queued",
        label: "抓取失败补偿",
      },
    });

    const result = await triggerTaskWorkflow("item_processing_recovery", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}");

    expect(result.status).toBe("succeeded");
    expect(stored.status).toBe("succeeded");
    expect(checkpoint.__mastra.step.stepId).toBe("item_processing_recovery-recovery_persist");
  });

  it("runs ingestion through the four declared stages with an empty source set", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "queued",
        label: "默认抓取任务",
      },
    });

    const result = await triggerTaskWorkflow("ingestion", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const fetchRun = await prisma.fetchRun.findFirst({ where: { taskRunId: taskRun.id } });

    expect(result.status).toBe("succeeded");
    expect(stored.status).toBe("succeeded");
    expect(fetchRun?.status).toBe("succeeded");
    expect(JSON.parse(stored.pipelineCheckpointJson ?? "{}").__mastra.step.stepId).toBe("ingestion-cluster_finalize");
    const timeline = JSON.parse(stored.taskTimelineJson ?? "[]") as Array<{
      key: string;
      metrics: Array<{ label: string; value: number }>;
    }>;
    expect(timeline.map((node) => node.key)).toEqual([
      "source_fetch",
      "rule_filter",
      "item_understanding",
      "cluster_assignment",
      "cluster_merge",
      "cluster_finalize",
    ]);
    expect(timeline.every((node) => node.metrics.length > 0)).toBe(true);
    expect(stored.progressLabel).not.toContain("步骤 ingestion-");
  });

  it("projects per-node ingestion counters through the Mastra workflow", async () => {
    mockState.runtimeConfig = {
      modelApi: { apiKey: "", baseURL: "https://example.invalid/v1", model: "test-model", customHeaders: {} },
      selectedPromptConfigs: {},
      embedding: null,
      rssSources: [{
        name: "Mastra test source",
        rssUrl: "https://mastra-test.example/rss",
        siteUrl: "https://mastra-test.example",
        enabled: true,
        aiParsingEnabled: false,
        aggregationEnabled: false,
        aggregationDetectionEnabled: false,
      }],
      ingestion: {
        sourceConcurrency: 1,
        itemConcurrency: 1,
        fullTextFetchThreshold: 80,
        perSourceItemLimit: 10,
        maxFeedItemsToScan: 10,
        aggregationSplitMaxEvents: 20,
      },
      contentExtraction: { jinaEnabled: false, jinaBaseUrl: "https://r.jina.ai/", jinaApiKey: null, timeoutMs: 1000, concurrency: 1, rpmLimit: 10, maxPerRun: 10, maxChars: 2000 },
    };
    mockState.rssItems = [{
      title: "Mastra ingestion timeline fixture",
      link: "https://mastra-test.example/story/1",
      pubDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      contentSnippet: "This is a sufficiently long fixture body for the ingestion timeline test. ".repeat(3),
    }];
    const taskRun = await prisma.backgroundTaskRun.create({
      data: { kind: "ingestion", triggerType: "manual", status: "queued", label: "抓取任务" },
    });

    const result = await triggerTaskWorkflow("ingestion", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const timeline = JSON.parse(stored.taskTimelineJson ?? "[]") as Array<{
      key: string;
      metrics: Array<{ label: string; value: number }>;
    }>;
    const sourceFetch = timeline.find((node) => node.key === "source_fetch");

    expect(result.status).toBe("succeeded");
    const [snapshot] = await prisma.$queryRaw<{ source: bigint; processed: bigint; final: bigint }[]>`
      SELECT json_array_length(snapshot, '$.context."ingestion-source_sync".output.payload.preparedItems') AS source,
             json_array_length(snapshot, '$.context."ingestion-item_processing".output.payload.preparedItems') AS processed,
             json_array_length(snapshot, '$.result.payload.preparedItems') AS final
      FROM mastra_workflow_snapshot WHERE workflow_name='ingestion' AND run_id=${result.runId}`;
    expect(snapshot).toEqual({ source: BigInt(1), processed: BigInt(0), final: BigInt(0) });
    expect(sourceFetch?.metrics).toContainEqual({ label: "抓取源", value: 1 });
    expect(sourceFetch?.metrics).toContainEqual({ label: "抓取内容", value: 1 });
    expect(timeline).toHaveLength(6);
    expect(timeline.every((node) => node.metrics.length > 0)).toBe(true);
  });

  it("tracks item reanalysis and regeneration usage with fake providers", async () => {
    const definitions = [
      { definition: createItemReanalyzeWorkflowDefinition(), input: { itemId: "item-1" } },
      {
        definition: createItemRegenerationWorkflowDefinition("item_regenerate_translation", "translation"),
        input: { item: {} },
      },
      {
        definition: createItemRegenerationWorkflowDefinition("item_regenerate_summary", "summary"),
        input: { item: {} },
      },
    ];

    for (const { definition, input } of definitions) {
      const projection = vi.fn(async () => undefined);
      const aiStage = definition.stages.find((stage) => stage.id === "ai_call");
      expect(aiStage).toBeDefined();
      await aiStage!.execute(input, { projectAiUsage: projection } as never);
      expect(projection).toHaveBeenCalledWith(expect.objectContaining({
        actual: 1,
        breakdown: expect.arrayContaining([expect.objectContaining({
          key: "item_understanding",
          actual: 1,
          promptTokens: 310,
          completionTokens: 70,
          totalTokens: 380,
          cachedTokens: 12,
          cachedTokensStatus: "provider",
        })]),
      }));
    }
  });

  it("projects precompute entity-alias AI usage onto its Mastra stage", async () => {
    mockState.runtimeConfig = {
      modelApi: { apiKey: "test-key", baseURL: "https://example.test/v1", model: "test-model" },
      ingestion: { aggregationSplitMaxEvents: 20 },
      embedding: null,
    };
    const taskRun = await prisma.backgroundTaskRun.create({
      data: { kind: "precompute", triggerType: "manual", status: "queued", label: "预计算" },
    });

    const result = await triggerTaskWorkflow("precompute", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const breakdown = JSON.parse(stored.aiCallBreakdownJson ?? "[]") as Array<{
      key: string;
      actual: number;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      cachedTokensStatus?: string;
    }>;
    const timings = JSON.parse(stored.stageTimingsJson ?? "[]") as Array<{ key: string; status?: string; detail?: string }>;

    expect(result.status).toBe("succeeded");
    expect(breakdown.find((entry) => entry.key === "entity_alias_check")).toMatchObject({
      actual: 1,
      promptTokens: 640,
      completionTokens: 90,
      totalTokens: 730,
      cachedTokensStatus: "unavailable",
    });
    expect(timings.find((timing) => timing.key === "entity_alias_check")).toMatchObject({
      status: "succeeded",
      detail: expect.stringContaining("AI 调用 1 次"),
    });
    expect(timings.find((timing) => timing.key === "entity_alias_check")?.detail).toContain("别名候选 1");
  });

  it("preserves valid base usage totals and drops corrupted entries when projecting new AI usage", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "precompute",
        triggerType: "manual",
        status: "queued",
        label: "预计算",
        aiCallCountActual: 4,
        aiCallCountEstimated: 2,
        pipelineCheckpointJson: JSON.stringify({
          __mastra: {
            aiUsageBase: {
              actual: 4,
              estimated: 2,
              breakdown: [
                { key: "item_understanding", actual: 4, estimated: 2 },
                { key: "legacy_unknown_stage", label: "历史阶段", actual: 2, estimated: 0 },
                { key: "corrupted", actual: "9", estimated: -1 },
              ],
            },
            aiUsageByStep: {},
          },
        }),
      },
    });

    const result = await triggerTaskWorkflow("precompute", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const breakdown = JSON.parse(stored.aiCallBreakdownJson ?? "[]") as Array<{ key: string; actual: number }>;

    expect(result.status).toBe("succeeded");
    // base totals 保留，新 step（entity_alias_check=1）在其上累计
    expect(stored.aiCallCountActual).toBe(5);
    expect(stored.aiCallCountEstimated).toBe(3);
    const keys = new Set(breakdown.map((entry) => entry.key));
    expect(keys).toContain("item_understanding");
    expect(keys).toContain("entity_alias_check");
    // 宽松解析：未知历史 key 与合法计数保留
    expect(breakdown.find((entry) => entry.key === "legacy_unknown_stage")).toMatchObject({ actual: 2 });
    // 非法数值归零后无法通过 compact，不进入展示
    expect(keys).not.toContain("corrupted");
  });

  it("projects cluster summary AI usage onto the task run", async () => {
    const clusterId = "staged-cluster-summary-usage";
    const publishedAt = new Date("2026-06-30T00:00:00.000Z");
    await prisma.contentCluster.deleteMany({ where: { id: clusterId } });
    const source = await prisma.source.create({
      data: {
        id: `${clusterId}-source`,
        name: clusterId,
        rssUrl: `https://staged.example.com/${clusterId}/rss`,
        siteUrl: `https://staged.example.com/${clusterId}`,
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: true,
      },
    });
    await prisma.contentCluster.create({
      data: {
        id: clusterId,
        kind: "topic",
        title: "staged 聚类摘要",
        summary: "staged 聚类摘要备选",
        score: 60,
        itemCount: 2,
        latestPublishedAt: publishedAt,
        createdAt: publishedAt,
        updatedAt: publishedAt,
        status: "active",
        fingerprint: `fp-${clusterId}`,
      },
    });
    await prisma.item.createMany({
      data: [0, 1].map((index) => ({
        id: `${clusterId}-item-${index}`,
        sourceId: source.id,
        clusterId,
        originalUrl: `https://staged.example.com/${clusterId}/item-${index}`,
        canonicalUrl: `https://staged.example.com/${clusterId}/item-${index}`,
        urlHash: `${clusterId}-item-${index}-hash`,
        originalTitle: `staged 聚类条目 ${index + 1}`,
        status: "processed",
        moderationStatus: "allowed",
        publishedAt,
        createdAt: publishedAt,
      })),
    });

    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "cluster_regenerate_summary",
        triggerType: "manual",
        status: "queued",
        label: "重新生成聚类摘要",
        entityId: clusterId,
      },
    });

    const result = await triggerTaskWorkflow("cluster_regenerate_summary", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });

    expect(result.status).toBe("succeeded");
    expect(stored.status).toBe("succeeded");
    // mock provider 返回 null 也完成了 summarizeCluster 委派——计数必须在委派前记录
    expect(stored.aiCallCountActual).toBe(1);
    expect(stored.aiCallCountEstimated).toBe(1);
    const breakdown = JSON.parse(stored.aiCallBreakdownJson ?? "[]") as Array<{
      key: string;
      actual: number;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      cachedTokens?: number;
      cachedTokensStatus?: string;
    }>;
    expect(breakdown.find((entry) => entry.key === "cluster_summary")).toMatchObject({
      actual: 1,
      promptTokens: 420,
      completionTokens: 80,
      totalTokens: 500,
      cachedTokens: 0,
      cachedTokensStatus: "unavailable",
    });
    const stageTimings = JSON.parse(stored.stageTimingsJson ?? "[]") as Array<{ key: string; status?: string; detail?: string }>;
    expect(stageTimings.find((timing) => timing.key === "ai_call")).toMatchObject({
      status: "succeeded",
      detail: expect.stringContaining("AI 调用 1 次"),
    });
    expect(stageTimings.find((timing) => timing.key === "read")?.detail).toBeUndefined();
    expect(stageTimings.find((timing) => timing.key === "writeback")?.detail).toBe("聚类摘要已写回");

    await prisma.contentCluster.deleteMany({ where: { id: clusterId } });
  });

  async function createFailureFixtureCluster(storedHash: string | null) {
    const clusterId = "staged-cluster-summary-failure";
    const publishedAt = new Date("2026-06-30T00:00:00.000Z");
    await prisma.contentCluster.deleteMany({ where: { id: clusterId } });
    const source = await prisma.source.create({
      data: {
        id: `${clusterId}-source`,
        name: clusterId,
        rssUrl: `https://staged.example.com/${clusterId}/rss`,
        siteUrl: `https://staged.example.com/${clusterId}`,
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: true,
      },
    });
    await prisma.contentCluster.create({
      data: {
        id: clusterId,
        kind: "topic",
        title: "staged 聚类失败用例",
        summary: "staged 聚类失败用例备选",
        score: 60,
        itemCount: 2,
        latestPublishedAt: publishedAt,
        status: "active",
        fingerprint: `fp-${clusterId}`,
        summaryInputHash: storedHash,
      },
    });
    await prisma.item.createMany({
      data: [0, 1].map((index) => ({
        id: `${clusterId}-item-${index}`,
        sourceId: source.id,
        clusterId,
        originalUrl: `https://staged.example.com/${clusterId}/item-${index}`,
        canonicalUrl: `https://staged.example.com/${clusterId}/item-${index}`,
        urlHash: `${clusterId}-item-${index}-hash`,
        originalTitle: `staged 聚类失败条目 ${index + 1}`,
        status: "processed",
        moderationStatus: "allowed",
        publishedAt,
      })),
    });
    return clusterId;
  }

  // mock provider 的 summarizeCluster 固定返回 null → 走 parse 失败 reason "empty"。
  it("carries the failed summary reason through the staged cluster workflow and keeps a different old hash", async () => {
    const clusterId = await createFailureFixtureCluster("old-success-hash");
    const definition = createClusterSummaryWorkflowDefinition();
    const [readStage, aiStage, writeStage] = definition.stages;

    const payload = await readStage!.execute({ entityId: clusterId } as never, {} as never) as ClusterSummaryWorkflowPayload;
    const generated = await aiStage!.execute(payload as never, {} as never) as ClusterSummaryWorkflowPayload;
    expect(generated.presentation).toMatchObject({
      summaryAttempted: true,
      summarySucceeded: false,
      failureReason: "empty",
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let persisted: { summaryFailureReason?: string };
    let warnLines: string[];
    try {
      persisted = await writeStage!.execute(generated as never, { projectProgress: vi.fn() } as never) as {
        summaryFailureReason?: string;
      };
      warnLines = warnSpy.mock.calls.map((args) => args.join(" "));
    } finally {
      warnSpy.mockRestore();
    }
    expect(persisted.summaryFailureReason).toBe("empty");
    // 旧 hash 与当前 input 不同：失败写回保留旧 hash，缓存未被清除。
    const notAdoptedWarn = warnLines.find((line) => line.includes("presentation_not_adopted"));
    expect(notAdoptedWarn).toMatch(
      /^\[ClusterSummary\] presentation_not_adopted clusterId=staged-cluster-summary-failure reason=empty cacheInvalidated=false$/,
    );

    const cluster = await prisma.contentCluster.findUniqueOrThrow({ where: { id: clusterId } });
    // 失败写回不得把当前 input 固化成成功；不同的旧 hash 原样保留。
    expect(cluster.summaryInputHash).toBe("old-success-hash");
    await prisma.contentCluster.deleteMany({ where: { id: clusterId } });
  });

  it("clears a固化 same-input hash when the staged cluster summary workflow fails end to end", async () => {
    const clusterId = await createFailureFixtureCluster("stale-current-hash");
    const clusterWithItems = await prisma.contentCluster.findUniqueOrThrow({
      where: { id: clusterId },
      include: { items: { orderBy: { publishedAt: "desc" }, include: { source: true } } },
    });
    // 模拟历史上失败被固化：旧 hash 恰等于当前 input hash。
    await prisma.contentCluster.update({
      where: { id: clusterId },
      data: { summaryInputHash: buildClusterSummaryInputHash(clusterWithItems.items as never) },
    });

    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "cluster_regenerate_summary",
        triggerType: "manual",
        status: "queued",
        label: "重新生成聚类摘要",
        entityId: clusterId,
      },
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let result: { status: string };
    let warnLines: string[];
    try {
      result = await triggerTaskWorkflow("cluster_regenerate_summary", taskRun.id);
      warnLines = warnSpy.mock.calls.map((args) => args.join(" "));
    } finally {
      warnSpy.mockRestore();
    }
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const cluster = await prisma.contentCluster.findUniqueOrThrow({ where: { id: clusterId } });
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}") as { __mastra?: { step?: { stepId?: string } } };

    // 摘要失败不等于任务失败，但同 input 固化 hash 必须清除，避免缓存阻断自动重试。
    expect(result.status).toBe("succeeded");
    expect(cluster.summaryInputHash).toBeNull();
    // 同 input 固化 hash 被清除 → 日志必须如实标注 cacheInvalidated=true，且不得携带 secret。
    const notAdoptedWarn = warnLines.find((line) => line.includes("presentation_not_adopted"));
    expect(notAdoptedWarn).toMatch(
      /^\[ClusterSummary\] presentation_not_adopted clusterId=staged-cluster-summary-failure reason=empty cacheInvalidated=true$/,
    );
    expect(checkpoint.__mastra?.step?.stepId).toBe("cluster_regenerate_summary-writeback");
    // 框架 checkpoint 只保留 mastra step 投影，不落 stage payload（presentation.reason
    // 由 persist 返回值与上一条 direct stage 测试覆盖）。
    await prisma.contentCluster.deleteMany({ where: { id: clusterId } });
  });

  function precomputeRuntimeConfig() {
    return {
      modelApi: { apiKey: "test-key", baseURL: "https://example.test/v1", model: "test-model" },
      ingestion: { aggregationSplitMaxEvents: 20 },
      embedding: null,
    };
  }

  type UsageByStep = Record<string, unknown>;

  function readUsageByStep(stored: { pipelineCheckpointJson: string | null }): UsageByStep {
    const checkpoint = JSON.parse(stored.pipelineCheckpointJson ?? "{}") as {
      __mastra?: { aiUsageByStep?: UsageByStep };
    };
    return checkpoint.__mastra?.aiUsageByStep ?? {};
  }

  async function resetTaskForReplay(taskRunId: string) {
    await prisma.backgroundTaskRun.update({
      where: { id: taskRunId },
      data: { status: "queued", cancelRequestedAt: null },
    });
  }

  it("replaying the same workflow identity does not double-count persisted usage", async () => {
    mockState.runtimeConfig = precomputeRuntimeConfig();
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "precompute",
        triggerType: "manual",
        status: "queued",
        label: "预计算",
        aiCallCountActual: 4,
        aiCallCountEstimated: 2,
        pipelineCheckpointJson: JSON.stringify({
          __mastra: {
            aiUsageBase: {
              actual: 4,
              estimated: 2,
              breakdown: [
                { key: "item_understanding", actual: 4, estimated: 2 },
                { key: "corrupted", actual: "9", estimated: -1 },
              ],
            },
            aiUsageByStep: {
              "legacy-run:precompute-entity_alias_check:1:0": {
                actual: -5,
                estimated: "not-a-number",
                breakdown: [{ key: "entity_alias_check", actual: -1, totalTokens: "bad" }],
              },
              "legacy-run2:precompute-entity_alias_check:1:0": {
                actual: 2,
                estimated: 1,
                breakdown: [{ key: "entity_alias_check", actual: 2, promptTokens: 100, completionTokens: 20, totalTokens: 120 }],
              },
              "legacy-run3:ingestion-ai_call:1:0": { actual: 3, estimated: 0, breakdown: [] },
            },
          },
        }),
      },
    });

    const workflow = getAiRuntime().mastra.getWorkflow("precompute");
    const run = await workflow.createRun();
    await run.start({ inputData: { taskRunId: taskRun.id } });
    const afterFirst = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const byStepFirst = readUsageByStep(afterFirst);
    const realKeys = Object.keys(byStepFirst).filter((key) => !key.startsWith("legacy-"));
    const breakdownFirst = JSON.parse(afterFirst.aiCallBreakdownJson ?? "[]") as Array<{
      key: string;
      actual: number;
      estimated?: number;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      label?: string;
    }>;

    // 合法 base totals 保留（不从损坏后的不完整 breakdown 重算），合法 byStep 各自累计
    expect(afterFirst.aiCallCountActual).toBe(10);
    expect(afterFirst.aiCallCountEstimated).toBe(4);
    // 同 workflowRunId/stepId/attempt/retryCount 的真实 identity 恰好落一个 key
    expect(realKeys).toHaveLength(1);
    expect(realKeys[0]).toMatch(/:precompute-entity_alias_check:1:0$/);
    // 损坏 byStep 原样滞留 checkpoint（读取边界归零），但不参与累计；合法 byStep 保留且 tokens 精确
    expect(Object.keys(byStepFirst)).toHaveLength(4);
    expect(byStepFirst["legacy-run:precompute-entity_alias_check:1:0"]).toMatchObject({ actual: -5 });
    expect(byStepFirst["legacy-run2:precompute-entity_alias_check:1:0"]).toMatchObject({
      actual: 2,
      estimated: 1,
    });
    const entity = breakdownFirst.find((entry) => entry.key === "entity_alias_check");
    expect(entity).toMatchObject({
      actual: 3,
      promptTokens: 740,
      completionTokens: 110,
      totalTokens: 850,
    });
    // 空breakdown 的合法 byStep（ingestion-ai_call actual 3）只累计 totals，不产生 breakdown 条目
    expect(breakdownFirst.find((entry) => entry.key === "item_understanding")).toMatchObject({ actual: 4 });
    expect(breakdownFirst.find((entry) => entry.key === "corrupted")).toBeUndefined();

    // 重置任务状态后重放同一 run：identity 相同，不得重复累计
    expect(mockState.aliasPairCalls).toBe(1);
    await resetTaskForReplay(taskRun.id);
    await run.start({ inputData: { taskRunId: taskRun.id } });
    const afterReplay = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });

    // stage 确实真实重放（fake 被再次调用、再次 emit usage），但相同 identity 命中既有 key 被去重
    expect(mockState.aliasPairCalls).toBe(2);
    expect(afterReplay.aiCallCountActual).toBe(10);
    expect(afterReplay.aiCallCountEstimated).toBe(4);
    expect(JSON.parse(afterReplay.aiCallBreakdownJson ?? "[]")).toEqual(breakdownFirst);
    expect(Object.keys(readUsageByStep(afterReplay))).toEqual(Object.keys(byStepFirst));
  });

  it("accumulates usage under a new identity when attempt/retryCount differ for the same run and step", async () => {
    mockState.runtimeConfig = precomputeRuntimeConfig();
    const taskRun = await prisma.backgroundTaskRun.create({
      data: { kind: "precompute", triggerType: "manual", status: "queued", label: "预计算" },
    });

    const workflow = getAiRuntime().mastra.getWorkflow("precompute");
    const run = await workflow.createRun();
    // 同一 workflowRunId + stepId，仅 attempt/retryCount 不同的 identity 预置合法投影
    const seedKey = `${run.runId}:precompute-entity_alias_check:2:3`;
    await prisma.backgroundTaskRun.update({
      where: { id: taskRun.id },
      data: {
        pipelineCheckpointJson: JSON.stringify({
          __mastra: {
            aiUsageByStep: {
              [seedKey]: {
                actual: 1,
                estimated: 1,
                breakdown: [{ key: "entity_alias_check", actual: 1, promptTokens: 640, completionTokens: 90, totalTokens: 730 }],
              },
            },
          },
        }),
      },
    });

    await run.start({ inputData: { taskRunId: taskRun.id } });
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const byStepKeys = Object.keys(readUsageByStep(stored));
    const breakdown = JSON.parse(stored.aiCallBreakdownJson ?? "[]") as Array<{
      key: string;
      actual: number;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
    }>;

    // 真实运行 identity (:1:0) 与预置 attempt/retryCount identity (:2:3) 各自累计
    expect(stored.aiCallCountActual).toBe(2);
    expect(stored.aiCallCountEstimated).toBe(2);
    expect(byStepKeys.filter((key) => key === seedKey)).toHaveLength(1);
    expect(byStepKeys.filter((key) => key === `${run.runId}:precompute-entity_alias_check:1:0`)).toHaveLength(1);
    expect(breakdown.find((entry) => entry.key === "entity_alias_check")).toMatchObject({
      actual: 2,
      promptTokens: 1280,
      completionTokens: 180,
      totalTokens: 1460,
    });
  });

  async function createReanalyzeFixture(aggregationDetectionEnabled: boolean) {
    const source = await prisma.source.create({
      data: {
        id: "staged-reanalyze-source",
        name: "staged-reanalyze",
        rssUrl: "https://staged.example.com/reanalyze/rss",
        siteUrl: "https://staged.example.com/reanalyze",
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: aggregationDetectionEnabled,
        aggregationDetectionEnabled,
      },
    });
    return prisma.item.create({
      data: {
        id: "staged-reanalyze-item",
        sourceId: source.id,
        originalUrl: "https://staged.example.com/reanalyze/item-1",
        canonicalUrl: "https://staged.example.com/reanalyze/item-1",
        urlHash: "staged-reanalyze-item-1-hash",
        originalTitle: "staged 重判定条目",
        // 旧值必须不把本次失败 attempt 洗成成功
        summaryText: "旧摘要保留",
        status: "processed",
        moderationStatus: "allowed",
        publishedAt: new Date("2026-06-30T00:00:00.000Z"),
      },
    });
  }

  it.each([
    {
      name: "聚合关闭且摘要分析双失败 => failed",
      aggregationDetectionEnabled: false,
      override: { diagnostics: { summaryValid: false, analysisValid: false, aggregationValid: false } },
      expectedStatus: "failed",
      expectedError: ["摘要", "分析"],
    },
    {
      name: "仅摘要失败 => partial",
      aggregationDetectionEnabled: false,
      override: { diagnostics: { summaryValid: false, analysisValid: true, aggregationValid: true } },
      expectedStatus: "partial",
      expectedError: ["摘要"],
    },
    {
      name: "全部成功 => succeeded",
      aggregationDetectionEnabled: false,
      override: null,
      expectedStatus: "succeeded",
      expectedError: null,
    },
    {
      name: "诊断有效但被过滤 => 仍 succeeded",
      aggregationDetectionEnabled: false,
      override: { moderationStatus: "filtered", moderationReason: "stale_content", moderationDetail: "时效过时" },
      expectedStatus: "succeeded",
      expectedError: null,
    },
    {
      name: "聚合关闭时 aggregation 失败被忽略 => succeeded",
      aggregationDetectionEnabled: false,
      override: { diagnostics: { summaryValid: true, analysisValid: true, aggregationValid: false } },
      expectedStatus: "succeeded",
      expectedError: null,
    },
    {
      name: "聚合开启且仅聚合失败 => partial",
      aggregationDetectionEnabled: true,
      override: { diagnostics: { summaryValid: true, analysisValid: true, aggregationValid: false } },
      expectedStatus: "partial",
      expectedError: ["聚合"],
    },
    {
      name: "聚合开启且三字段全失败 => failed",
      aggregationDetectionEnabled: true,
      override: { diagnostics: { summaryValid: false, analysisValid: false, aggregationValid: false } },
      expectedStatus: "failed",
      expectedError: ["摘要", "分析", "聚合"],
    },
    {
      name: "聚合开启且聚合成功但摘要分析失败 => partial",
      aggregationDetectionEnabled: true,
      override: { diagnostics: { summaryValid: false, analysisValid: false, aggregationValid: true } },
      expectedStatus: "partial",
      expectedError: ["摘要", "分析"],
    },
  ])("item_reanalyze 终态如实反映字段结果：$name", async ({ aggregationDetectionEnabled, override, expectedStatus, expectedError }) => {
    mockState.understandingOverride = override;
    const item = await createReanalyzeFixture(aggregationDetectionEnabled);
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_reanalyze",
        triggerType: "manual",
        status: "queued",
        label: "重新分析条目",
        entityId: item.id,
      },
    });

    const result = await triggerTaskWorkflow("item_reanalyze", taskRun.id);
    const stored = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const storedItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });

    expect(result.status).toBe(expectedStatus);
    expect(stored.status).toBe(expectedStatus);
    if (expectedError) {
      expect(stored.errorSummary).not.toBeNull();
      for (const fragment of expectedError) {
        expect(stored.errorSummary).toContain(fragment);
      }
      // 写回/清理先于终态失败完成：条目级字段状态必须已落库，
      // 且 service 保留的旧摘要不得把本次失败洗成成功。
      expect(storedItem.summaryStatus).toBe(override?.diagnostics && !(override.diagnostics as { summaryValid: boolean }).summaryValid ? "failed" : storedItem.summaryStatus);
      if (expectedStatus === "failed") {
        expect(storedItem.summaryText).toBe("旧摘要保留");
      }
    } else {
      expect(stored.errorSummary).toBeNull();
    }
    // precomputed understanding 直传 writeback，全程不得有第二次 AI 调用
    expect(mockState.understandingCalls).toBe(1);
  });
});
