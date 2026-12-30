import { DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE } from "@/lib/settings/ai-config";
import type { BackgroundTaskRun } from "@prisma/client";
import type { DomainTaskContext } from "@infinitum/ai/orchestration/task-definition";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { startInterestFilter } from "@/lib/ingestion/interest-filter";
import { parseTaskTimelineJson } from "@/lib/tasks/json-contracts";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import { listDailyReportCandidates } from "@/lib/daily-report/repository";
import { listRecoveryCandidates } from "@/lib/items/processing-recovery";
import { manuallyFilterItem, reanalyzeItem, restoreFilteredItem } from "@/lib/items/service";
import { createInterestFilter } from "@/lib/ai/interest-filter";
import { listFeedItems } from "@/lib/feed/repository";
import { resolveFeedFilters } from "@/lib/feed/range";
import { recomputeCluster } from "@/lib/clusters/service";
import { findRecentActiveClusterCandidates } from "@/lib/clusters/repository";
import { prisma } from "@/lib/db";
import { countDisplayItemsCreatedDuringFetchRun, toFetchRunSnapshot } from "@/lib/feed/repository";
import {
  resolveRunOptions,
  shouldEnqueueProcessingRecoveryFromIngestion,
  startIngestionTask,
} from "@/lib/ingestion/service";
import {
  executeIngestionWorkflowStage,
  findOrCreateIngestionFetchRun,
  mergeIngestionStageAiBreakdown,
  resolveIngestionProcessingStartAt,
  type IngestionWorkflowPayload,
} from "@/lib/ingestion/workflow-stages";
import {
  buildIngestionTaskTimeline,
  createIngestionTimelineCounters,
  createIngestionTimelineModelNames,
} from "@/lib/ingestion/task-timeline";
import type { RunIngestionOptions } from "@/lib/ingestion/types";
import { buildDedupeKeys } from "@/lib/ingestion/dedupe";
import { createRssParser } from "@/lib/ingestion/parser";
import { buildAiProviderMock, buildEventSignature } from "../helpers/ai-provider";

async function runIngestionWorkflowStagesForTest(
  inputOrOptions?: BackgroundTaskRun | Partial<RunIngestionOptions>,
  explicitOptions?: Partial<RunIngestionOptions>,
  controller = new AbortController(),
  payloadOverrides: Partial<IngestionWorkflowPayload> = {},
) {
  const taskRun = inputOrOptions && "id" in inputOrOptions && "triggerType" in inputOrOptions
    ? inputOrOptions as BackgroundTaskRun
    : await prisma.backgroundTaskRun.create({
        data: {
          kind: "ingestion",
          triggerType: (inputOrOptions as Partial<RunIngestionOptions> | undefined)?.trigger ?? "manual",
          status: "queued",
          label: "摄入阶段测试",
        },
      });
  const options = taskRun === inputOrOptions ? explicitOptions : inputOrOptions as Partial<RunIngestionOptions> | undefined;
  const context: DomainTaskContext = {
    signal: controller.signal,
    taskRunId: taskRun.id,
    workflowId: "ingestion-test",
    runId: "ingestion-test-run",
    stepId: "ingestion-test-stage",
    retryCount: 0,
    attempt: 1,
    checkpoint: {
      version: 1,
      taskRunId: taskRun.id,
      workflowId: "ingestion-test",
      workflowRunId: "ingestion-test-run",
      stepId: "ingestion-test-stage",
      attempt: 1,
      retryCount: 0,
      status: "running",
      startedAt: new Date().toISOString(),
    },
    checkCancellation: async () => {
      controller.signal.throwIfAborted();
      const latest = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
      if (!latest.cancelRequestedAt) return;
      await prisma.backgroundTaskRun.update({
        where: { id: taskRun.id },
        data: {
          status: "cancelled",
          progressLabel: "任务已终止",
          errorSummary: "管理员手动终止任务。",
          finishedAt: new Date(),
        },
      });
      controller.abort();
      throw new Error("Task cancellation requested");
    },
  };
  let payload = {
    ...await executeIngestionWorkflowStage("source_sync", taskRun, context, options),
    ...payloadOverrides,
  };
  for (const stage of ["item_processing", "cluster_merge", "cluster_finalize"] as const) {
    try {
      payload = await executeIngestionWorkflowStage(stage, payload, context, options);
    } catch (error) {
      const latest = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
      if (latest.status !== "cancelled") throw error;
      break;
    }
  }
  return prisma.fetchRun.findUniqueOrThrow({ where: { id: payload.fetchRunId } });
}

describe("ingestion workflow stages", () => {
  it("persists effective publication reliability from real XML into item rows", async () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>XML dates</title><link>https://xml-dates.example/</link>
      <item><title>No zone plus updated</title><link>https://xml-dates.example/no-zone</link><pubDate>2026-04-24T10:00:00</pubDate><updated>2026-04-24T11:00:00Z</updated></item>
      <item><title>Invalid calendar</title><link>https://xml-dates.example/invalid</link><pubDate>2026-02-31T10:00:00</pubDate></item>
      <item><title>Ambiguous CST</title><link>https://xml-dates.example/cst</link><pubDate>Sat, 07 Nov 2026 10:00:00 CST</pubDate></item>
    </channel></rss>`;
    const atomXml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom dates</title>
      <entry><title>Atom published and updated</title><link href="https://atom-dates.example/published"/><published>2026-04-24T10:00:00+08:00</published><updated>2026-04-24T11:00:00Z</updated></entry>
      <entry><title>Atom updated only</title><link href="https://atom-dates.example/updated"/><updated>2026-04-24T11:00:00Z</updated></entry>
    </feed>`;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => new Response(
      String(input).includes("atom-dates") ? atomXml : xml,
      { status: 200 },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const now = new Date("2026-04-24T12:00:00.000Z");
    try {
      await runIngestionWorkflowStagesForTest({
        parser: createRssParser(),
        articleFetcher: vi.fn(),
        aiProvider: buildAiProviderMock(),
        sourceConfigs: [
          { name: "XML date source", rssUrl: "https://xml-dates.example/feed", siteUrl: "https://xml-dates.example", enabled: true, aiParsingEnabled: false },
          { name: "Atom date source", rssUrl: "https://atom-dates.example/feed", siteUrl: "https://atom-dates.example", enabled: true, aiParsingEnabled: false },
        ],
        blacklist: [],
        itemConcurrency: 1,
        sourceConcurrency: 1,
        perSourceItemLimit: 10,
        fullTextFetchThreshold: 0,
        now,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    const rows = await prisma.item.findMany({ where: { source: { name: { in: ["XML date source", "Atom date source"] } } }, orderBy: { originalUrl: "asc" } });
    expect(rows).toHaveLength(5);
    const noZone = rows.find((item) => item.originalTitle === "No zone plus updated");
    expect(noZone).toMatchObject({ publishedAtKnown: true, publishedAt: new Date("2026-04-24T02:00:00.000Z") });
    const atomPublished = rows.find((item) => item.originalTitle === "Atom published and updated");
    expect(atomPublished).toMatchObject({ publishedAtKnown: true, publishedAt: new Date("2026-04-24T02:00:00.000Z") });
    for (const title of ["Invalid calendar", "Ambiguous CST", "Atom updated only"]) {
      expect(rows.find((item) => item.originalTitle === title)).toMatchObject({ publishedAtKnown: false, publishedAt: now });
    }
  });

  it("recovers missing or invalid processing cutoffs from the persisted run time", () => {
    const referenceAt = new Date("2026-10-08T12:00:00.000Z");
    const expected = new Date("2026-09-28T12:00:00.000Z");

    expect(resolveIngestionProcessingStartAt(undefined, referenceAt, 10)).toEqual(expected);
    expect(resolveIngestionProcessingStartAt("invalid", referenceAt, 10)).toEqual(expected);
    expect(resolveIngestionProcessingStartAt("2026-10-01T12:00:00.000Z", referenceAt, 10)).toEqual(
      new Date("2026-10-01T12:00:00.000Z"),
    );
  });

  it.each([
    ["source fetch failures alone", { summaryFailed: 0, analysisFailed: 0, aggregationParseFailed: 0, skippedIncompleteSignature: 0 }, false],
    ["summary failures", { summaryFailed: 1, analysisFailed: 0, aggregationParseFailed: 0, skippedIncompleteSignature: 0 }, true],
    ["analysis failures", { summaryFailed: 0, analysisFailed: 1, aggregationParseFailed: 0, skippedIncompleteSignature: 0 }, true],
    ["aggregation parse failures", { summaryFailed: 0, analysisFailed: 0, aggregationParseFailed: 1, skippedIncompleteSignature: 0 }, true],
    ["incomplete signatures", { summaryFailed: 0, analysisFailed: 0, aggregationParseFailed: 0, skippedIncompleteSignature: 1 }, true],
  ])("uses recovery criteria for %s", (_label, counters, expected) => {
    expect(shouldEnqueueProcessingRecoveryFromIngestion(counters)).toBe(expected);
  });

  it("surfaces the live candidate source and AI verdict in persisted ingestion task audit", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Merge Audit Feed",
        rssUrl: "https://merge-audit.example.com/feed.xml",
        siteUrl: "https://merge-audit.example.com",
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: true,
      },
    });
    const publishedAt = new Date("2026-09-26T00:00:00.000Z");
    await prisma.contentCluster.createMany({
      data: [
        {
          id: "audit-left-cluster",
          kind: "topic",
          title: "Acme launches Orion satellite",
          summary: "Acme launches the Orion satellite.",
          score: 80,
          itemCount: 1,
          latestPublishedAt: publishedAt,
          status: "active",
          fingerprint: "audit-left",
          eventType: "launch",
          eventSubject: "Acme",
          eventAction: "launches",
          eventObject: "Orion satellite",
        },
        {
          id: "audit-right-cluster",
          kind: "topic",
          title: "Acme launches Orion satellite update",
          summary: "Acme launches an update for the Orion satellite.",
          score: 80,
          itemCount: 1,
          latestPublishedAt: new Date(publishedAt.getTime() + 60 * 60 * 1000),
          status: "active",
          fingerprint: "audit-right",
          eventType: "launch",
          eventSubject: "Acme",
          eventAction: "launches",
          eventObject: "Orion satellite",
        },
      ],
    });
    await prisma.item.createMany({
      data: [
        {
          id: "audit-left-item",
          sourceId: source.id,
          clusterId: "audit-left-cluster",
          originalUrl: "https://merge-audit.example.com/left",
          canonicalUrl: "https://merge-audit.example.com/left",
          urlHash: "audit-left-hash",
          originalTitle: "Acme launches Orion satellite",
          publishedAt,
          summaryText: "Acme launches the Orion satellite.",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          qualityRationale: "test",
        },
        {
          id: "audit-right-item",
          sourceId: source.id,
          clusterId: "audit-right-cluster",
          originalUrl: "https://merge-audit.example.com/right",
          canonicalUrl: "https://merge-audit.example.com/right",
          urlHash: "audit-right-hash",
          originalTitle: "Acme launches Orion satellite update",
          publishedAt: new Date(publishedAt.getTime() + 60 * 60 * 1000),
          summaryText: "Acme launches an update for the Orion satellite.",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          qualityRationale: "test",
        },
      ],
    });
    const assessClusterMergePairs = vi.fn().mockImplementation(async (input: string) => {
      const parsed = JSON.parse(input) as { pairs: Array<{ left: { id: string }; right: { id: string } }> };
      return parsed.pairs.map(({ left, right }) => ({
        leftClusterId: left.id,
        rightClusterId: right.id,
        relation: "unrelated" as const,
        confidence: 83,
        reasonCode: "different_events",
        reasonText: "AI 判断为不同事件",
      }));
    });
    const taskRun = await prisma.backgroundTaskRun.create({
      data: { kind: "ingestion", triggerType: "manual", status: "queued", label: "合并审计测试" },
    });

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser: { parseURL: vi.fn().mockResolvedValue({ items: [] }) },
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({ assessClusterMergePairs }),
      sourceConfigs: [
        {
          name: "Merge Audit Feed",
          rssUrl: "https://merge-audit.example.com/feed.xml",
          siteUrl: "https://merge-audit.example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-09-26T12:00:00.000Z"),
    }, undefined, { affectedClusterIds: ["audit-left-cluster"] });

    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    const timeline = JSON.parse(storedTaskRun.taskTimelineJson ?? "[]") as Array<{
      key: string;
      audit?: { pairs?: Array<Record<string, unknown>> };
    }>;
    const diagnostics = timeline.find((node) => node.key === "cluster_merge")?.audit?.pairs ?? [];

    expect(assessClusterMergePairs).toHaveBeenCalledTimes(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      selectionPaths: ["live"],
      recallChannels: expect.arrayContaining(["bm25"]),
      decision: {
        relation: "unrelated",
        confidence: 83,
        reasonCode: "different_events",
        reasonText: "AI 判断为不同事件",
      },
    });
  });

  it("surfaces per-pair merge diagnostics through the task timeline audit field", () => {
    const pairDiagnostic = {
      pairId: "merge-pair-example",
      leftClusterId: "cluster-left",
      rightClusterId: "cluster-right",
      selectionPaths: ["precomputed_cache"],
      recallChannels: ["unknown"],
      bm25Score: null,
      vectorSimilarity: null,
      signals: { safety: { rejected: false, rejectedReason: null } },
      decision: {
        relation: "unrelated",
        confidence: 91,
        reasonCode: "different_events",
        reasonText: "事件不同",
      },
    };
    const counters = createIngestionTimelineCounters();
    counters.clusterMerge.pairDiagnostics = [pairDiagnostic];
    const now = new Date("2026-09-26T12:00:00.000Z");
    const timeline = buildIngestionTaskTimeline({
      counters,
      stages: {
        sourceSync: null,
        itemProcessing: null,
        clusterMerge: {
          key: "cluster_merge",
          label: "聚合合并",
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
        },
        clusterFinalize: null,
      },
      modelNames: createIngestionTimelineModelNames(),
    });

    expect(timeline.find((node) => node.key === "cluster_merge")?.audit).toEqual({ pairs: [pairDiagnostic] });
  });

  beforeEach(async () => {
    await prisma.ingestionBacklog.deleteMany();
    await prisma.itemDedupeHistory.deleteMany();
    await prisma.item.deleteMany();
    await prisma.entity.deleteMany();
    await prisma.fetchRun.deleteMany();
    await prisma.backgroundTaskRun.deleteMany();
    await prisma.promptConfig.deleteMany();
    await prisma.modelApiConfig.deleteMany();
    // 聚类合并决策/约束/预计算对按 pairKey+inputHash 跨测试存活，
    // 残留的 unrelated/declined 决策会在冷却期内 block 后续测试的候选对，必须一并清理。
    await prisma.clusterDecision.deleteMany();
    await prisma.clusterConstraint.deleteMany();
    await prisma.clusterMergeCleanPairCandidate.deleteMany();
    await prisma.contentCluster.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.blacklistKeyword.deleteMany();
    await prisma.taskSchedule.deleteMany();
  });

  it("uses the saved filter through the SDK, skips disabled sources and stops before understanding", async () => {
    const model = await prisma.modelApiConfig.create({ data: {
      name: "初筛模型", baseUrl: "https://screen.invalid/v1", apiKey: "offline-test", modelName: "screen",
      isEnabled: true, isDefault: false,
    } });
    await prisma.modelApiConfig.create({ data: {
      name: "默认模型", baseUrl: "https://deep.invalid/v1", apiKey: "offline-test", modelName: "deep",
      isEnabled: true, isDefault: true,
    } });
    await prisma.promptConfig.create({ data: {
      type: "item_filter", name: "初筛", modelApiConfigId: model.id, prompt: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE,
      isDefault: true, isEnabled: true,
    } });
    const receiptCount = await prisma.aiRequestReceipt.count({ where: { operation: "item_filter", model: "screen" } });
    const requests: { model: string; messages: { role: string; content: string }[] }[] = [];
    const articleFetcher = vi.fn().mockResolvedValue("新增正文，包含原先标题和摘要中未能确定的详细报道。");
    const unsure = '{"decision":"uncertain","reasonCode":"insufficient_signal"}';
    const http = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      const content = requests.length === 1 ? unsure : '{"decision":"filter","reasonCode":"out_of_scope"}';
      return Response.json({ id: "offline", model: body.model, created: 1,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 } });
    });
    vi.stubGlobal("fetch", http);
    try {
      await runIngestionWorkflowStagesForTest({
        parser: { parseURL: async (url) => ({ items: [{ title: "新消息", link: url + "/article" }] }) },
        sourceConfigs: [true, false].map((enabled) => ({
          name: String(enabled), rssUrl: "https://rss.invalid/" + enabled, siteUrl: "https://rss.invalid",
          enabled: true, aiParsingEnabled: enabled, aggregationEnabled: false,
        })),
        blacklist: [], articleFetcher, fullTextFetchThreshold: 80,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(requests.map((r) => r.model)).toEqual(["screen", "screen"]);
    expect(requests[0].messages.map((m) => m.role)).toEqual(["system", "user"]);
    const instruction = requests[0].messages[1].content;
    expect(instruction).toContain(DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE);
    expect(instruction).toContain("只有全部内容明确无关才按领域过滤");
    expect(instruction).toContain("合集有一项相关就保留");
    expect(instruction).toContain("信息不足时返回不确定");
    expect(instruction).not.toMatch(/重要|复用|热度|热门|最新|新旧|来源数量|入刊|值得|成熟度|质量|价值/);
    expect(requests[1].messages.slice(0, 3)).toEqual([...requests[0].messages, { role: "assistant", content: unsure }]);
    expect(requests[1].messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("新增正文") });
    expect(await prisma.item.findFirst({ where: { originalUrl: { contains: "/false/" } } })).toMatchObject({
      status: "processed", interestFilterJson: null,
    });
    expect(await prisma.item.findFirst({ where: { originalUrl: { contains: "/true/" } } })).toMatchObject({
      status: "filtered", filterReason: "out_of_scope",
    });
    const task = await prisma.backgroundTaskRun.findFirstOrThrow({ where: { kind: "ingestion" } });
    expect(JSON.parse(task.aiCallBreakdownJson!)).toContainEqual(expect.objectContaining({
      key: "item_filter", actual: 2, totalTokens: 88,
    }));
    const receipts = await prisma.aiRequestReceipt.findMany({ where: { operation: "item_filter", model: "screen" } });
    expect(receipts).toHaveLength(receiptCount + 2);
    expect(receipts.every((row) => row.responseRaw === null)).toBe(true);
  });

  it("separates admission, technical failures and legacy understanding on the SDK wire", async () => {
    const fixtures = [
      ["开源仓库", "<nav>Skip to content Sign in</nav>", "uncertain"],
      ["邮件合集", "<style>body { color: red }</style>本周开发工具更新：编译器增加参数检查，能检测越界访问。调试器也加入参数检查并在运行时显示参数类型。", "in_scope"],
      ["早报推广", "订阅推广。数据库发布新版本。", "in_scope"],
      ["工具赞助", "调试工具新增跟踪。感谢赞助商。", "in_scope"],
      ["简短研究", "未复现实验提出一种新压缩法。", "in_scope"],
      ["提案", "语言新增模式匹配提案。", "in_scope"],
      ["教程", "用命令行查看调用栈。", "in_scope"],
      ["同题新事实", "昨日故障新增恢复时间。", "in_scope"],
      ["体育比分", "足球队赢得决赛。", "out_of_scope"],
      ["促销", "现在购买立享折扣，限时下单。", "marketing"],
      ["灌水", "顶顶顶，凑字数，顶顶顶。", "noise"],
      ["尚不明确", "栏目预告，主题待定。", "uncertain"],
      ["无标题", "<style>body{margin:0}</style>", "uncertain"],
      ["技术文章", "编译优化方法。页脚广告。", "invalid"],
    ] as const;
    const screen = await prisma.modelApiConfig.create({ data: {
      name: "初筛", baseUrl: "https://scope.invalid/v1", apiKey: "offline", modelName: "screen", isEnabled: true,
    } });
    await prisma.modelApiConfig.create({ data: {
      name: "理解", baseUrl: "https://deep.invalid/v1", apiKey: "offline", modelName: "deep", isDefault: true, isEnabled: true,
    } });
    const custom = "摘要突出技术事实，低分返回 filtered";
    await prisma.promptConfig.createMany({ data: [
      { type: "item_filter", name: "范围", modelApiConfigId: screen.id, prompt: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE, isDefault: true, isEnabled: true },
      { type: "item_understanding", name: "旧配置", prompt: custom, isDefault: true, isEnabled: true },
    ] });
    const items = fixtures.map(([title, content], i) => ({ title, content, link: "https://sample.invalid/" + i }));
    const articleFetcher = vi.fn(async (url: string) => url.endsWith("/0")
      ? "仓库提供调试工具，能够定位线程之间的锁等待并输出调用栈。"
      : url.endsWith("/12") ? "Skip to content Navigation Menu Toggle navigation Sign in" : null);
    let splitRoundup = false;
    const calls: { model: string; messages: Array<{ role: string; content: string }> }[] = [];
    const http = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      calls.push(request);
      const text = request.messages[1].content;
      const evidence = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
      const code = request.messages.length === 4 ? "in_scope" : fixtures.find(([title]) => title === evidence.title)?.[2];
      const result = request.messages[0].content.includes("内容归组助手") ? { clusterId: null } : request.model === "screen"
        ? { decision: code === "in_scope" ? "pass" : code === "uncertain" ? "uncertain" : "filter",
            reasonCode: code === "uncertain" ? "insufficient_signal" : code }
        : { summary: "整理后的事实摘要：" + evidence.title, qualityScore: 1, qualityRationale: "简短",
            moderationStatus: "filtered", moderationReason: "low_quality",
            eventSignature: {}, aggregation: { isAggregation: splitRoundup, mainEvent: null,
              events: splitRoundup ? ["编译器", "调试器"].map((name) => ({
                title: name + "增加检查", oneLiner: name + "新增参数检查功能", qualityScore: 1,
                eventSubject: name, eventAction: "增加", eventObject: "参数检查", eventType: "update",
              })) : [] } };
      return Response.json({ id: "offline", model: request.model, created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(result) }, finish_reason: "stop" }] });
    });
    vi.stubGlobal("fetch", http);
    try {
      const options = { parser: { parseURL: async () => ({ items }) },
        sourceConfigs: [{ name: "模拟源", rssUrl: "https://sample.invalid/feed", siteUrl: "https://sample.invalid",
          enabled: true, aiParsingEnabled: true, aggregationEnabled: false }],
        blacklist: [], articleFetcher, fullTextFetchThreshold: 80, perSourceItemLimit: 20 };
      await runIngestionWorkflowStagesForTest(options);
      const rows = await prisma.item.findMany();
      for (const [title, , code] of fixtures) {
        const row = rows.find((r) => r.originalTitle === title)!;
        const rejected = ["marketing", "noise", "out_of_scope"].includes(code);
        expect(row.status, title).toBe(rejected ? "filtered" : title === "无标题" ? "failed" : "processed");
        expect(row.filterReason, title).toBe(rejected ? code : null);
        const { rounds } = JSON.parse(row.interestFilterJson!);
        if (rejected) expect(rounds).toEqual([{ decision: "filter", reasonCode: code }]);
        if (code === "invalid") expect(rounds).toEqual([{ failure: "invalid_response" }]);
        if (title === "开源仓库") expect(rounds.map((r: { decision: string }) => r.decision)).toEqual(["uncertain", "pass"]);
        if (row.status === "failed") expect(row).toMatchObject({ errorMessage: "未取得可用正文", moderationStatus: "allowed", clusterId: null });
        if (row.status === "processed") expect(row.qualityScore, title).toBe(1);
      }
      expect(calls.filter((c) => c.model === "screen")).toHaveLength(15);
      expect(calls.filter((c) => c.model === "deep")).toHaveLength(10);
      expect(articleFetcher).toHaveBeenCalledTimes(11);
      expect(calls.filter((c) => c.model === "deep").every(({ messages }) =>
        messages.length === 2 && !/moderation|filtered/.test(messages[0].content) &&
        messages[1].content.includes(custom) && !messages[1].content.includes("Skip to content"))).toBe(true);
      const feed = await listFeedItems(resolveFeedFilters({ range: "7d", sort: "score_desc" }), { page: 1, size: 20 });
      expect(feed.items).toHaveLength(10);
      items.reverse();
      await runIngestionWorkflowStagesForTest(options);
      expect(articleFetcher).toHaveBeenCalledTimes(11);
      expect(calls).toHaveLength(25);
      const id = rows.find((r) => r.originalTitle === "教程")!.id;
      await reanalyzeItem(id);
      expect((await prisma.item.findUniqueOrThrow({ where: { id } })).status).toBe("processed");
      await manuallyFilterItem(id);
      await reanalyzeItem(id);
      expect(await prisma.item.findUnique({ where: { id } })).toMatchObject({
        status: "filtered", moderationDetail: "管理员手动过滤",
      });
      expect(calls.slice(25).map((c) => c.model)).toEqual(["deep", "deep"]);
      splitRoundup = true;
      const parent = rows.find((r) => r.originalTitle === "邮件合集")!;
      await prisma.source.update({ where: { id: parent.sourceId }, data: { aggregationDetectionEnabled: true } });
      await reanalyzeItem(parent.id);
      const children = await prisma.item.findMany({ where: { parentItemId: parent.id } });
      expect(children).toHaveLength(2);
      expect(children.every((child) => child.status === "processed" && child.moderationStatus === "allowed")).toBe(true);
      expect(calls.slice(27).map((c) => c.model)).toEqual(["deep", "deep"]);
      expect(calls[27].messages[0].content).toContain("资讯内容理解助手");
      expect(calls[28].messages[0].content).toContain("内容归组助手");
      expect(articleFetcher).toHaveBeenCalledTimes(11);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [{ decision: "pass", reasonCode: "in_scope" }, "passed"],
    [{ decision: "uncertain", reasonCode: "insufficient_signal" }, "passed"],
    [{ failure: "timeout" }, "failedOpen"],
    [{ failure: "unknown" }, undefined],
    [null, undefined],
  ] as const)("restores only a recognizable final checkpoint round %j", async (last, outcome) => {
    const run = vi.fn().mockResolvedValue({ verdict: { decision: "uncertain", reasonCode: "insufficient_signal" } });
    const input = { run, item: {}, title: "简报", source: "测试", rssContent: null, rssExcerpt: "摘要",
      fullText: null, threshold: 80, policyHash: "test" };
    const first = await startInterestFilter(input);
    const { json } = await first.finish(null, false);
    const saved = JSON.parse(json);
    saved.rounds.push(last);
    const resumed = await startInterestFilter({ ...input, checkpoint: JSON.stringify(saved) });
    expect((await resumed.finish(null, false)).outcome).toBe(outcome);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([true, false])("separates full-text rules from stale analysis with screening=%s", async (enabled) => {
    const filterItem = vi.fn().mockResolvedValue({ verdict: { decision: "uncertain", reasonCode: "insufficient_signal" } });
    const analysisFixture = vi.fn().mockResolvedValue({
      qualityScore: 75, qualityRationale: "报道", eventSignature: buildEventSignature({ eventDate: "2020-01-02" }),
    });
    await runIngestionWorkflowStagesForTest({
      parser: { parseURL: async () => ({ items: ["blocked", "old"].map((title) => ({
        title, link: "https://offline.invalid/" + title, contentSnippet: "简讯",
      })) }) },
      articleFetcher: async (url) => url.endsWith("blocked") ? "全文命中限制词".repeat(10) : "项目于2020年1月2日发布了第一版。",
      sourceConfigs: [{ name: "离线源", rssUrl: "https://offline.invalid/feed", siteUrl: "https://offline.invalid",
        enabled: true, aiParsingEnabled: true }],
      aiProvider: { ...buildAiProviderMock({ analysisFixture }), filterItem: enabled ? filterItem : undefined },
      blacklist: ["限制词"], fullTextFetchThreshold: 80,
    });
    const task = await prisma.backgroundTaskRun.findFirstOrThrow({ where: { kind: "ingestion" } });
    const timeline = parseTaskTimelineJson(task.taskTimelineJson);
    expect(timeline[1].metrics).toContainEqual({ label: "命中规则过滤", value: 1 });
    expect(timeline[1].metrics.filter(({ label }) => /初筛|故障放行/.test(label))).toEqual(enabled ? [
      { label: "初筛通过", value: 1 }, { label: "初筛拦截", value: 0 },
    ] : []);
    expect(timeline[2].metrics).toContainEqual({ label: "过滤", value: 1 });
    expect(analysisFixture).toHaveBeenCalledOnce();
  });

  it("isolates progressive interest checks across concurrent items and reuses fetched evidence", async () => {
    const pass = '{"decision":"pass","reasonCode":"in_scope"}';
    const reject = '{"decision":"filter","reasonCode":"out_of_scope"}';
    const unsure = '{"decision":"uncertain","reasonCode":"insufficient_signal"}';
    const model = { apiKey: "offline", baseURL: "https://model.invalid/v1", model: "screen" };
    const relevant = ["个人维护的小型开源调试工具", "尚未验证的模型训练研究", "季度财报披露云端推理成本", "技术合集"];
    const requests: Array<Array<{ role: string; content: string }>> = [];
    const create = vi.fn(async ({ messages, model }: { messages: typeof requests[number]; model: string }) => {
      expect(model).toBe("screen");
      requests.push(messages);
      const initial = messages[1].content;
      if (initial.includes("超时")) throw new Error("timeout");
      const content = initial.includes("非法") ? '{"decision":"filter","reasonCode":"in_scope"}'
        : initial.includes("体育赛果") ? reject
        : relevant.some((title) => initial.includes(title)) ? pass
        : messages.length === 2 ? unsure
        : initial.includes("谜题甲") ? reject : initial.includes("谜题乙") ? pass : unsure;
      return { choices: [{ message: { content }, finish_reason: "stop" }] };
    });
    const provider = createInterestFilter(
      { systemPrompt: "", userInstruction: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE, modelApi: model },
      { ...model, model: "deep" }, undefined, { chat: { completions: { create } } },
    );
    const aiProvider = { ...provider, ...buildAiProviderMock() };
    const rssBody = "完整报道的正文".repeat(40);
    const titles = ["体育赛果", "谜题甲", "谜题乙", "谜题丙", ...relevant, "原样返回", "抓取失败", "空结果", "抓取超限", "非法", "超时", "已有全文", "黑名单词"];
    const items = titles.map((title, index) => ({
      title, link: "https://offline.invalid/" + index, categories: ["资讯"],
      contentSnippet: title === "技术合集" ? "联赛赛果、电影上映和编译器更新" : "简讯",
      "content:encoded": title === "已有全文" ? rssBody : undefined,
    }));
    const articleFetcher = vi.fn(async (url: string) => {
      const title = titles[Number(url.split("/").pop())];
      if (title === "抓取失败") throw new Error("offline");
      if (title === "空结果") return null;
      if (title === "抓取超限") throw new Error("timeout");
      if (title === "原样返回") return "<p>简讯</p>";
      return title + "新增证据".repeat(30);
    });
    const options = {
      parser: { parseURL: async () => ({ items }) }, articleFetcher, aiProvider,
      sourceConfigs: [{ name: "离线源", rssUrl: "https://offline.invalid/feed", siteUrl: "https://offline.invalid", enabled: true, aiParsingEnabled: true }],
      blacklist: ["黑名单词"], itemConcurrency: 4, perSourceItemLimit: 20, fullTextFetchThreshold: 80,
    };
    await runIngestionWorkflowStagesForTest(options);
    const rows = await prisma.item.findMany();
    const row = (title: string) => rows.find((entry) => entry.originalTitle === title)!;
    expect(rows).toHaveLength(16);
    expect(requests).toHaveLength(18);
    expect(articleFetcher).toHaveBeenCalledTimes(13);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(13);
    for (const title of relevant) {
      expect(row(title).status).toBe("processed");
      expect(JSON.parse(row(title).interestFilterJson!).rounds).toEqual([JSON.parse(pass)]);
    }
    for (const title of ["谜题甲", "谜题乙", "谜题丙"]) {
      const [first, second] = requests.filter((messages) => messages[1].content.includes(title));
      expect(first.map((message) => message.role)).toEqual(["system", "user"]);
      expect(first[1].content).toContain(DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE);
      expect(first[1].content).toContain("资讯");
      expect(second).toEqual([...first, { role: "assistant", content: unsure },
        { role: "user", content: JSON.stringify({ body: title + "新增证据".repeat(30) }) }]);
      expect(row(title).interestFilterJson).not.toContain("新增证据");
    }
    expect(requests.filter((messages) => messages[1].content.includes(rssBody))).toHaveLength(1);
    for (const title of ["体育赛果", "已有全文", "黑名单词"]) {
      expect(articleFetcher.mock.calls.map(([url]) => url)).not.toContain(row(title).originalUrl);
    }
    for (const title of ["原样返回", "抓取失败", "空结果", "抓取超限"]) {
      expect(requests.filter((messages) => messages[1].content.includes(title))).toHaveLength(1);
      expect(aiProvider.understandItem).toHaveBeenCalledWith("简讯", expect.objectContaining({ title }));
    }
    expect(aiProvider.understandItem).toHaveBeenCalledWith(row("谜题乙").fullText, expect.objectContaining({ title: "谜题乙" }));
    for (const title of ["体育赛果", "谜题甲"]) {
      expect(row(title)).toMatchObject({ status: "filtered", filterReason: "out_of_scope", clusterId: null, nextProcessingRetryAt: null });
    }
    expect(row("黑名单词").interestFilterJson).toBeNull();
    expect(row("非法").interestFilterJson).toContain("invalid_response");
    expect(row("超时").interestFilterJson).toContain("timeout");
    for (const title of ["谜题甲", "谜题乙", "谜题丙", "原样返回", "抓取失败", "空结果", "抓取超限", "非法", "超时"]) {
      expect(articleFetcher.mock.calls.filter(([url]) => url === row(title).originalUrl), title).toHaveLength(1);
    }
    for (const title of ["谜题丙", "非法", "超时"]) {
      expect(row(title).fullText).toBe(title + "新增证据".repeat(30));
      expect(aiProvider.understandItem).toHaveBeenCalledWith(row(title).fullText, expect.objectContaining({ title }));
    }
    expect(row("谜题丙").status).toBe("processed");
    const feed = await listFeedItems(resolveFeedFilters({ range: "7d", sort: "score_desc" }), { page: 1, size: 20 });
    expect(feed.items).toHaveLength(13);
    const task = await prisma.backgroundTaskRun.findFirstOrThrow({ where: { kind: "ingestion" } });
    const timeline = parseTaskTimelineJson(task.taskTimelineJson);
    expect(timeline[1].metrics).toEqual(expect.arrayContaining([
      { label: "命中规则过滤", value: 1 }, { label: "初筛通过", value: 11 },
      { label: "初筛拦截", value: 2 }, { label: "故障放行", value: 2 },
    ]));
    expect(timeline[2].metrics).toContainEqual({ label: "过滤", value: 0 });
    expect(JSON.parse(task.aiCallBreakdownJson!)).toContainEqual(expect.objectContaining({ key: "item_filter", actual: 18 }));
    await runIngestionWorkflowStagesForTest(options);
    expect(requests).toHaveLength(18);
    expect(articleFetcher).toHaveBeenCalledTimes(13);

    items.reverse(); // Changed feed, unchanged evidence for each URL.
    await restoreFilteredItem(row("体育赛果").id, { aiProvider });
    await prisma.item.update({ where: { id: row("超时").id }, data: { analysisStatus: "failed" } });
    await runIngestionWorkflowStagesForTest(options);
    expect(requests).toHaveLength(18);
    const resumed = await prisma.backgroundTaskRun.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect(parseTaskTimelineJson(resumed.taskTimelineJson)[1].metrics).toContainEqual({ label: "故障放行", value: 1 });
    expect(articleFetcher).toHaveBeenCalledTimes(14);
    expect(await prisma.item.findUnique({ where: { id: row("体育赛果").id } })).toMatchObject({
      status: "processed", restoredByAdminAt: expect.any(Date),
    });
    expect(await prisma.item.findUnique({ where: { id: row("超时").id } })).toMatchObject({
      analysisStatus: "succeeded", interestFilterJson: row("超时").interestFilterJson,
    });
  });

  it("preserves token usage when later ingestion stages report no token data", () => {
    const tokenEntries = (["item_understanding", "cluster_match", "cluster_merge"] as const).map((key) => ({
      key,
      label: key,
      actual: 1,
      estimated: 0,
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 10,
      cachedTokensStatus: "provider" as const,
      tokenUsageSource: "provider" as const,
    }));
    const merged = mergeIngestionStageAiBreakdown(tokenEntries, [
      { key: "item_understanding", label: "item_understanding", actual: 0, estimated: 0 },
      { key: "cluster_match", label: "cluster_match", actual: 0, estimated: 0 },
      { key: "cluster_merge", label: "cluster_merge", actual: 0, estimated: 0 },
    ]);

    expect(merged).toEqual(tokenEntries);
  });

  it("creates a queued ingestion background task", async () => {
    const taskRun = await startIngestionTask({ triggerType: "manual" });

    expect(taskRun.kind).toBe("ingestion");
    expect(taskRun.status).toBe("queued");
    expect(taskRun.triggerType).toBe("manual");
  });

  it("reuses the active FetchRun when the source-sync stage is replayed", async () => {
    const taskRun = await startIngestionTask({ triggerType: "manual" });
    const first = await findOrCreateIngestionFetchRun(taskRun.id, "manual", new Date("2026-04-10T09:00:00.000Z"));
    const replay = await findOrCreateIngestionFetchRun(taskRun.id, "manual", new Date("2026-04-10T09:01:00.000Z"));

    expect(replay.id).toBe(first.id);
    await expect(prisma.fetchRun.count({ where: { taskRunId: taskRun.id } })).resolves.toBe(1);
  });


  it("derives entity relations from the structured event signature", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships Codex cloud agent",
            link: "https://example.com/posts/openai-codex",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "OpenAI 发布 Codex 云端智能体。",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 发布 Codex 云端智能体，面向开发者自动处理编程任务。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布 Codex 云端智能体",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "产品发布信息明确",
        qualityScore: 90,
        qualityRationale: "具备明确主体和产品对象",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "Codex 云端智能体",
        }),
        entities: ["OpenAI", "Codex", "新闻", "openai", "AI 编程", "开发者工具", "额外标签"],
      }),
    });

    await runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Tagged Feed",
          rssUrl: "https://example.com/tagged-feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow({
      include: {
        entities: {
          include: {
            entity: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    expect(storedItem.status).toBe("processed");
    expect(storedItem.entities.map((entry) => entry.entity.name)).toEqual([
      "OpenAI",
      "Codex 云端智能体",
    ]);
    expect(storedItem.entities.map((entry) => entry.entity.normalized)).toEqual([
      "openai",
      "codex 云端智能体",
    ]);
  });

  it.each([false, true])("stops AI analysis and item writes when article fetching is cancelled (screening=%s)", async (screening) => {
    const controller = new AbortController();
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [{
          title: "A short RSS item",
          link: "https://example.com/posts/cancelled-fetch",
          isoDate: "2026-04-10T09:00:00.000Z",
          "content:encoded": "<p>A short RSS body</p>",
          contentSnippet: "A short excerpt",
        }],
      }),
    };
    const filterItem = vi.fn().mockResolvedValue({ verdict: { decision: "uncertain", reasonCode: "insufficient_signal" } });
    const aiProvider = { ...buildAiProviderMock(), filterItem: screening ? filterItem : undefined };
    const articleFetcher = vi.fn(async (_url: string, context?: { signal?: AbortSignal }) => {
      expect(context?.signal).toBe(controller.signal);
      controller.abort(new DOMException("cancelled", "AbortError"));
      throw controller.signal.reason;
    });

    await expect(runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher,
      aiProvider,
      sourceConfigs: [{
        name: "Cancel Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: true,
      }],
      blacklist: [],
      fullTextFetchThreshold: 1_000,
      now: new Date("2026-04-10T10:30:00.000Z"),
    }, undefined, controller)).rejects.toMatchObject({ name: "AbortError" });

    expect(filterItem).toHaveBeenCalledTimes(screening ? 1 : 0);
    expect(articleFetcher).toHaveBeenCalledOnce();
    expect(aiProvider.understandItem).not.toHaveBeenCalled();
    await expect(prisma.item.count()).resolves.toBe(0);
    expect(await prisma.ingestionBacklog.count()).toBe(1);
    parser.parseURL.mockResolvedValueOnce({ notModified: true, items: [] });
    const retryFetcher = vi.fn().mockResolvedValue("Recovered article text.");
    await runIngestionWorkflowStagesForTest({
      parser, articleFetcher: retryFetcher, aiProvider: buildAiProviderMock(),
      sourceConfigs: [{ name: "Cancel Feed", rssUrl: "https://example.com/feed.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: true }],
      blacklist: [], fullTextFetchThreshold: 1_000, now: new Date("2026-04-10T10:30:00.000Z"),
    });
    expect(retryFetcher).toHaveBeenCalledOnce();
    expect(await prisma.ingestionBacklog.count()).toBe(0);
  });

  it("persists fetched text before an interrupted analysis and reuses it on retry", async () => {
    const controller = new AbortController();
    const url = "https://example.com/posts/text-checkpoint";
    const parser = { parseURL: vi.fn().mockResolvedValue({ items: [{
      title: "Checkpoint article", link: url, isoDate: "2026-04-10T09:00:00.000Z",
      contentSnippet: "short excerpt",
    }] }) };
    const articleFetcher = vi.fn().mockResolvedValue("Fetched full text saved before AI processing.");
    const abortingProvider = buildAiProviderMock({ understandItem: vi.fn(async () => {
      controller.abort(new DOMException("cancelled", "AbortError"));
      throw controller.signal.reason;
    }) });
    const options = {
      parser, articleFetcher, aiProvider: abortingProvider,
      sourceConfigs: [{ name: "Checkpoint Feed", rssUrl: "https://example.com/checkpoint.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: true }],
      blacklist: [], fullTextFetchThreshold: 1_000, now: new Date("2026-04-10T10:30:00.000Z"),
    };
    await expect(runIngestionWorkflowStagesForTest(options, undefined, controller)).rejects.toMatchObject({ name: "AbortError" });
    const checkpoint = await prisma.item.findFirstOrThrow({ where: { originalUrl: url } });
    expect(checkpoint.fullText).toBe("Fetched full text saved before AI processing.");
    expect(checkpoint.status).toBe("fetched");

    // Simulate a fresh source response on the next run.
    await prisma.source.update({ where: { id: checkpoint.sourceId }, data: { feedContentHash: null, feedEtag: null, feedLastModified: null } });
    const retryProvider = buildAiProviderMock();
    await runIngestionWorkflowStagesForTest({ ...options, aiProvider: retryProvider });
    expect(articleFetcher).toHaveBeenCalledOnce();
    expect(retryProvider.understandItem).toHaveBeenCalledWith(checkpoint.fullText, expect.objectContaining({ title: checkpoint.originalTitle }));
    expect(await prisma.item.findUniqueOrThrow({ where: { id: checkpoint.id } })).toMatchObject({
      status: "processed", fullText: checkpoint.fullText, rssExcerpt: "short excerpt",
    });
  });

  it("drains a persisted batch across runs even when the source returns not modified", async () => {
    await prisma.taskSchedule.create({ data: {
      key: "ingestion_default", timezone: "Asia/Shanghai", nextRunAt: new Date("2026-04-11T00:00:00Z"), ingestionBatchLimit: 1,
    } });
    const parser = { parseURL: vi.fn()
      .mockResolvedValueOnce({ items: [1, 2, 3].map((n) => ({ title: `Article ${n}`, link: `https://example.com/batch/${n}`, isoDate: "2026-04-10T09:00:00.000Z", contentSnippet: `Body ${n}` })) })
      .mockResolvedValue({ notModified: true, items: [] }) };
    const options = {
      parser, articleFetcher: vi.fn(), aiProvider: buildAiProviderMock(),
      sourceConfigs: [{ name: "Batch Feed", rssUrl: "https://example.com/batch.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: false }],
      blacklist: [], perSourceItemLimit: 1, fullTextFetchThreshold: 0, now: new Date("2026-04-10T10:30:00.000Z"),
    };
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.item.count()).toBe(1);
    expect(await prisma.ingestionBacklog.count()).toBe(2);
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.item.count()).toBe(2);
    expect(await prisma.ingestionBacklog.count()).toBe(1);
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.item.count()).toBe(3);
    expect(await prisma.ingestionBacklog.count()).toBe(0);
  });

  it("applies per-source and total limits after completed duplicates and rule filtering", async () => {
    await prisma.taskSchedule.create({ data: { key: "ingestion_default", timezone: "Asia/Shanghai", nextRunAt: new Date("2026-04-11T00:00:00Z"), ingestionBatchLimit: 2 } });
    const source = await prisma.source.create({ data: { name: "Eligibility Feed", rssUrl: "https://example.com/eligibility.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: true } });
    const duplicateUrl = "https://example.com/eligibility/existing";
    const keys = buildDedupeKeys({ canonicalUrl: duplicateUrl });
    await prisma.item.create({ data: { sourceId: source.id, originalUrl: duplicateUrl, ...keys, originalTitle: "Existing item", publishedAt: new Date("2026-04-10T09:00:00Z"), status: "processed", summaryStatus: "succeeded", analysisStatus: "succeeded", summaryText: "An existing valid summary with sufficient information." } });
    const entries = [
      { title: "Existing item", link: duplicateUrl },
      { title: "reject-me filtered item", link: "https://example.com/eligibility/filtered" },
      ...[1, 2, 3].map((n) => ({ title: `Eligible item ${n}`, link: `https://example.com/eligibility/${n}` })),
    ].map((item) => ({ ...item, isoDate: "2026-04-10T09:00:00Z", contentSnippet: "RSS body for processing." }));
    const parser = { parseURL: vi.fn().mockResolvedValueOnce({ items: entries }).mockResolvedValue({ notModified: true, items: [] }) };
    const options = { parser, articleFetcher: vi.fn(), aiProvider: buildAiProviderMock(),
      sourceConfigs: [{ name: source.name, rssUrl: source.rssUrl, siteUrl: source.siteUrl, enabled: true, aiParsingEnabled: true }],
      blacklist: ["reject-me"], perSourceItemLimit: 2, fullTextFetchThreshold: 0, now: new Date("2026-04-10T10:30:00Z") };
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.item.count({ where: { status: "filtered" } })).toBe(1);
    expect(await prisma.item.count({ where: { originalUrl: { startsWith: "https://example.com/eligibility/" }, status: "processed" } })).toBe(3);
    expect(await prisma.ingestionBacklog.count()).toBe(1);
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.ingestionBacklog.count()).toBe(0);
    expect(await prisma.item.count({ where: { status: "processed" } })).toBe(4);
  });

  it("persists more than 500 feed candidates for later batches", async () => {
    await prisma.taskSchedule.create({ data: { key: "ingestion_default", timezone: "Asia/Shanghai", nextRunAt: new Date("2026-04-11T00:00:00Z"), ingestionBatchLimit: 1 } });
    const parser = { parseURL: vi.fn().mockResolvedValueOnce({ items: Array.from({ length: 501 }, (_, n) => ({
      title: `Entry ${n}`, link: `https://example.com/large-feed/${n}`, isoDate: "2026-04-10T09:00:00Z", contentSnippet: "RSS content",
    })) }).mockResolvedValue({ notModified: true, items: [] }) };
    const options = { parser, articleFetcher: vi.fn(), aiProvider: buildAiProviderMock(),
      sourceConfigs: [{ name: "Large Feed", rssUrl: "https://example.com/large-feed.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: false }],
      blacklist: [], perSourceItemLimit: 1, fullTextFetchThreshold: 0, now: new Date("2026-04-10T10:30:00Z") };
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.ingestionBacklog.count()).toBe(500);
    await runIngestionWorkflowStagesForTest(options);
    expect(await prisma.ingestionBacklog.count()).toBe(499);
  }, 30_000);

  it("continues prefilter pagination after deleting filtered queue entries", async () => {
    await prisma.taskSchedule.create({ data: { key: "ingestion_default", timezone: "Asia/Shanghai", nextRunAt: new Date("2026-04-11T00:00:00Z"), ingestionBatchLimit: 1 } });
    const items = Array.from({ length: 12 }, (_, n) => ({ title: `reject-me ${n}`, link: `https://example.com/page/${n}`, isoDate: "2026-04-10T09:00:00Z" }));
    items.push({ title: "Eligible item", link: "https://example.com/page/eligible", isoDate: "2026-04-10T09:00:00Z" });
    await runIngestionWorkflowStagesForTest({ parser: { parseURL: vi.fn().mockResolvedValue({ items }) },
      articleFetcher: vi.fn(), aiProvider: buildAiProviderMock(),
      sourceConfigs: [{ name: "Paged Feed", rssUrl: "https://example.com/paged.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: false }],
      blacklist: ["reject-me"], perSourceItemLimit: 1, fullTextFetchThreshold: 0, now: new Date("2026-04-10T10:30:00Z") });
    expect(await prisma.item.count({ where: { status: "filtered" } })).toBe(12);
    expect(await prisma.item.count({ where: { status: "processed" } })).toBe(1);
    expect(await prisma.ingestionBacklog.count()).toBe(0);
  });

  it("records source fetch failures in the ingestion task timeline", async () => {
    const taskRun = await startIngestionTask({ triggerType: "manual" });
    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => {
        if (url === "https://failed.example.com/feed.xml") {
          throw new Error("RSS fetch failed with status 502");
        }

        return {
          items: [
            {
              title: "OpenAI ships a new agent toolkit",
              link: "https://example.com/posts/openai-toolkit",
              isoDate: "2026-04-10T09:00:00.000Z",
              contentSnippet: "Brief summary",
              creator: "Alex",
            },
          ],
        };
      }),
    };

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [
        {
          name: "Healthy Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
        {
          name: "Broken Feed",
          rssUrl: "https://failed.example.com/feed.xml",
          siteUrl: "https://failed.example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const taskTimeline = JSON.parse(
      storedTaskRun.taskTimelineJson ?? "[]",
    ) as Array<{ key: string; status: string; metrics: Array<{ label: string; value: number }> }>;
    const sourceFetchNode = taskTimeline.find((node) => node.key === "source_fetch");

    expect(storedTaskRun.status).toBe("partial");
    expect(storedTaskRun.progressLabel).toBe("抓取完成：1 成功，1 失败");
    expect(storedTaskRun.errorSummary).toBe("Broken Feed: RSS fetch failed with status 502");
    expect(sourceFetchNode?.status).toBe("partial");
    expect(sourceFetchNode?.metrics).toEqual(expect.arrayContaining([
      { label: "抓取源", value: 2 },
      { label: "失败源", value: 1 },
      { label: "抓取内容", value: 1 },
    ]));
  });

  it("cleans and caps item summary input before calling the model", async () => {
    const longHtmlContent = `<style>.hidden{display:none}</style><!-- internal note --><p>${"这是一段很长的正文内容。".repeat(4_000)}</p><script>window.secret=true</script>`;
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Long HTML post",
            link: "https://example.com/posts/long-html",
            isoDate: "2026-04-10T09:00:00.000Z",
            "content:encoded": longHtmlContent,
            contentSnippet: "Short excerpt",
          },
        ],
      }),
    };
    const summaryFixture = vi.fn().mockResolvedValue({summary: "清洗后的摘要", isAggregation: false});
    const aiProvider = buildAiProviderMock({
      summaryFixture,
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: null,
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 82,
        qualityRationale: "内容完整",
        eventSignature: buildEventSignature({
          eventType: "research",
          eventSubject: "Long HTML post",
        }),
      }),
    });

    await runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "HTML Feed",
          rssUrl: "https://example.com/html-feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: false,
        },
      ],
      blacklist: [],
      fullTextFetchThreshold: Number.MAX_SAFE_INTEGER,
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    expect(summaryFixture).toHaveBeenCalledTimes(1);
    const summaryInput = summaryFixture.mock.calls[0]?.[0] as string;
    expect(summaryInput.length).toBe(32_000);
    expect(summaryInput).toContain("这是一段很长的正文内容");
    expect(summaryInput).not.toContain("<p>");
    expect(summaryInput).not.toContain("window.secret");
    expect(summaryInput).not.toContain("internal note");
    expect(summaryInput).toContain("[内容过长，已截断用于摘要。]");
  });

  describe.each([false, true])("article selection with screening=%s", (screening) => {
    it.each([
      // Length after HTML cleanup, threshold, Jina, Weixin, expected fetch reason
      [501, 500, true, false, "rss_html"],
      [501, 500, true, true, null],
      [501, 500, false, false, null],
      [500, 500, false, false, null],
      [499, 500, false, false, "short_content"],
      [499, 500, true, true, "short_content"],
      [499, 0, false, false, null],
      [499, 0, true, false, "rss_html"],
    ] as const)("length=%i threshold=%i Jina=%s Weixin=%s", async (length, threshold, jinaEnabled, weixin, reason) => {
      const rss = "正文".repeat(251).slice(0, length);
      const content = `<p>${rss}</p>`;
      const link = weixin ? "https://mp.weixin.qq.com/s/example" : "https://offline.invalid/article";
      const fetched = "网页全文提供新的编译器测试结果";
      const articleFetcher = vi.fn().mockResolvedValue(fetched);
      const filterItem = vi.fn().mockResolvedValue({ verdict: { decision: "pass", reasonCode: "in_scope" } });
      const aiProvider = { ...buildAiProviderMock(), filterItem: screening ? filterItem : undefined };
      await runIngestionWorkflowStagesForTest({
        parser: { parseURL: async () => ({ items: [{ title: "编译器更新", link, content }] }) },
        sourceConfigs: [{ name: "离线源", rssUrl: "https://offline.invalid/feed", siteUrl: "https://offline.invalid",
          enabled: true, aiParsingEnabled: true, aggregationEnabled: false }],
        blacklist: [], aiProvider, articleFetcher, fullTextFetchThreshold: threshold,
        contentExtraction: {
          jinaEnabled, jinaBaseUrl: "https://jina.invalid/", jinaApiKey: null,
          timeoutMs: 15000, concurrency: 1, rpmLimit: 500, maxPerRun: 20, maxChars: 32000,
        },
      });
      expect(filterItem).toHaveBeenCalledTimes(screening ? 1 : 0);
      if (screening) expect(filterItem.mock.calls[0][0].evidence.body).toBe(length >= threshold ? rss : undefined);
      expect(articleFetcher).toHaveBeenCalledTimes(reason ? 1 : 0);
      if (reason) expect(articleFetcher).toHaveBeenCalledWith(link, expect.objectContaining({ reason }));
      const row = await prisma.item.findFirstOrThrow();
      expect(row).toMatchObject({ rssContent: content, fullText: reason ? fetched : null, status: "processed" });
      expect(aiProvider.understandItem).toHaveBeenCalledOnce();
      expect(aiProvider.understandItem).toHaveBeenCalledWith(reason ? fetched : rss, expect.anything());
    });
  });

  it("does not fetch Weixin RSS HTML through the article fetcher when Jina is enabled", async () => {
    const weixinHtmlContent = `<p>${"这是一段来自微信公众号 RSS 的正文内容。".repeat(40)}</p>`;
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Weixin long HTML post",
            link: "https://mp.weixin.qq.com/s/example",
            isoDate: "2026-04-10T09:00:00.000Z",
            "content:encoded": weixinHtmlContent,
            contentSnippet: "Short excerpt",
          },
        ],
      }),
    };
    const articleFetcher = vi.fn().mockResolvedValue("Jina warning page should not be stored.");
    const summaryFixture = vi.fn().mockResolvedValue({summary: "RSS HTML 摘要", isAggregation: false});
    const aiProvider = buildAiProviderMock({
      summaryFixture,
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: null,
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 82,
        qualityRationale: "内容完整",
        eventSignature: buildEventSignature(),
      }),
    });

    await runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher,
      aiProvider,
      sourceConfigs: [
        {
          name: "Weixin Feed",
          rssUrl: "https://example.com/weixin-feed.xml",
          siteUrl: "https://mp.weixin.qq.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: false,
        },
      ],
      blacklist: [],
      contentExtraction: {
        jinaEnabled: true,
        jinaBaseUrl: "https://r.jina.ai/",
        jinaApiKey: null,
        timeoutMs: 15_000,
        concurrency: 1,
        rpmLimit: 500,
        maxPerRun: 20,
        maxChars: 32_000,
      },
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    expect(articleFetcher).not.toHaveBeenCalled();
    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.fullText).toBeNull();
    expect(storedItem.rssContent).toBe(weixinHtmlContent);
    expect(summaryFixture).toHaveBeenCalledTimes(1);
    expect(summaryFixture.mock.calls[0]?.[0]).toContain("这是一段来自微信公众号 RSS 的正文内容");
  });

  it("counts only processing-start eligible items in task progress and timeline", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Old article before configured processing start",
            link: "https://example.com/posts/old",
            isoDate: "2026-04-10T08:00:00.000Z",
            contentSnippet: "Old summary",
          },
          {
            title: "Fresh article after configured processing start",
            link: "https://example.com/posts/fresh",
            isoDate: "2026-04-10T10:00:00.000Z",
            contentSnippet: "Fresh summary",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "这是一条符合处理时间范围的新内容。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "符合处理时间范围的新内容",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "新闻价值明确",
        qualityScore: 86,
        qualityRationale: "内容完整",
        eventSignature: buildEventSignature({
          eventType: "update",
          eventSubject: "OpenAI",
          eventAction: "更新",
          eventObject: "产品能力",
        }),
      }),
    });
    const taskRun = await startIngestionTask({ triggerType: "manual" });

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      processingStartAt: new Date("2026-04-10T09:00:00.000Z"),
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const [storedTaskRun, storedFetchRun, storedItems] = await Promise.all([
      prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } }),
      prisma.fetchRun.findFirstOrThrow({ where: { taskRunId: taskRun.id } }),
      prisma.item.findMany({ orderBy: { publishedAt: "asc" } }),
    ]);
    const taskTimeline = JSON.parse(
      storedTaskRun.taskTimelineJson ?? "[]",
    ) as Array<{ key: string; metrics: Array<{ label: string; value: number }> }>;

    expect(storedTaskRun.progressCurrent).toBe(1);
    expect(storedTaskRun.progressTotal).toBe(1);
    expect(storedTaskRun.progressLabel).toBe("抓取完成：1 成功，0 失败");
    expect(storedFetchRun.itemCount).toBe(1);
    expect(taskTimeline[0]?.metrics).toEqual(expect.arrayContaining([
      { label: "抓取源", value: 1 },
      { label: "失败源", value: 0 },
      { label: "抓取内容", value: 1 },
      { label: "正文补抓", value: 0 },
    ]));
    expect(storedItems).toHaveLength(1);
    expect(storedItems[0]?.originalUrl).toBe("https://example.com/posts/fresh");
  });

  it("filters known pre-cutoff publications while allowing equality and unknown dates", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Old article before configured processing start",
            link: "https://example.com/posts/old-before-limit",
            isoDate: "2026-04-10T08:00:00.000Z",
            contentSnippet: "Old summary",
          },
          {
            title: "Fresh article at configured processing start",
            link: "https://example.com/posts/fresh-after-limit",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Fresh summary",
          },
          {
            title: "Article with unknown publication date",
            link: "https://example.com/posts/unknown-after-limit",
            contentSnippet: "Unknown summary",
          },
        ],
      }),
    };

    await runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [{
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: false,
      }],
      blacklist: [],
      processingStartAt: new Date("2026-04-10T09:00:00.000Z"),
      perSourceItemLimit: 10,
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const storedItems = await prisma.item.findMany({ orderBy: { createdAt: "asc" } });
    expect(storedItems).toHaveLength(2);
    expect(storedItems.map((item) => item.originalUrl)).toEqual(expect.arrayContaining([
      "https://example.com/posts/fresh-after-limit",
      "https://example.com/posts/unknown-after-limit",
    ]));
  });

  it("applies an independent feed scan cap before the per-source processing limit", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Newest article",
            link: "https://example.com/posts/newest",
            isoDate: "2026-04-10T12:00:00.000Z",
            contentSnippet: "Newest summary",
          },
          {
            title: "Second newest article",
            link: "https://example.com/posts/second-newest",
            isoDate: "2026-04-10T11:00:00.000Z",
            contentSnippet: "Second newest summary",
          },
          {
            title: "Third newest article",
            link: "https://example.com/posts/third-newest",
            isoDate: "2026-04-10T10:00:00.000Z",
            contentSnippet: "Third newest summary",
          },
        ],
      }),
    };

    await runIngestionWorkflowStagesForTest({
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [{
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: false,
      }],
      blacklist: [],
      maxFeedItemsToScan: 2,
      perSourceItemLimit: 10,
      now: new Date("2026-04-10T12:30:00.000Z"),
    });

    const storedItems = await prisma.item.findMany({
      orderBy: { publishedAt: "desc" },
    });
    expect(storedItems.map((item) => item.originalUrl)).toEqual([
      "https://example.com/posts/newest",
      "https://example.com/posts/second-newest",
    ]);
  });

  it("marks items without a feed publication timestamp as unknown", async () => {
    await runIngestionWorkflowStagesForTest({
      parser: {
        parseURL: vi.fn().mockResolvedValue({
          items: [{
            title: "Article without publication date",
            link: "https://example.com/posts/unknown-date",
            contentSnippet: "Unknown date summary",
          }],
        }),
      },
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [{
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: false,
      }],
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.publishedAt.toISOString()).toBe("2026-04-10T10:30:00.000Z");
    expect(storedItem.publishedAtKnown).toBe(false);
  });

  it("preserves a trusted publication timestamp when a later RSS refresh omits it", async () => {
    const sourceConfigs = [{
      name: "Example Feed",
      rssUrl: "https://example.com/feed.xml",
      siteUrl: "https://example.com",
      enabled: true,
      aiParsingEnabled: false,
    }];

    await runIngestionWorkflowStagesForTest({
      parser: {
        parseURL: vi.fn().mockResolvedValue({
          items: [{
            title: "Stable publication date",
            link: "https://example.com/posts/stable-date",
            isoDate: "2026-04-09T10:00:00.000Z",
            contentSnippet: "Initial RSS entry",
          }],
        }),
      },
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    await runIngestionWorkflowStagesForTest({
      parser: {
        parseURL: vi.fn().mockResolvedValue({
          items: [{
            title: "Stable publication date",
            link: "https://example.com/posts/stable-date",
            contentSnippet: "Refreshed RSS entry without a publication date",
          }],
        }),
      },
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T12:30:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.publishedAt.toISOString()).toBe("2026-04-09T10:00:00.000Z");
    expect(storedItem.publishedAtKnown).toBe(true);
  });

  it("normalizes structured RSS authors before storing items", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "3 easy ways to shop for spring with Google",
            link: "https://blog.google/products-and-platforms/products/search/spring-fashion-shopping-tips/",
            isoDate: "2026-04-23T16:00:00.000Z",
            contentSnippet: "Shopping tips",
            author: {
              name: ["Megan Stoner"],
              title: ["Keyword Contributor"],
            },
          },
        ],
      }),
    };
    const articleFetcher = vi.fn().mockResolvedValue("Full article fetched even when AI parsing is disabled.");

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher,
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [
        {
          name: "The Keyword",
          rssUrl: "https://blog.google/rss/",
          siteUrl: "https://blog.google",
          enabled: true,
          aiParsingEnabled: false,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-24T10:30:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow();

    expect(result.status).toBe("succeeded");
    expect(articleFetcher).toHaveBeenCalledWith(
      "https://blog.google/products-and-platforms/products/search/spring-fashion-shopping-tips/",
      expect.objectContaining({ reason: "short_content" }),
    );
    expect(storedItem.author).toBe("Megan Stoner");
    expect(storedItem.fullText).toBe("Full article fetched even when AI parsing is disabled.");
  });

  it("updates the existing item when duplicate feed entries race on the same url hash", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "DeepSeek V4 - almost on the frontier",
            link: "https://simonwillison.net/2026/Apr/24/deepseek-v4/",
            isoDate: "2026-04-24T09:00:00.000Z",
            contentSnippet: "First copy",
          },
          {
            title: "DeepSeek V4 - almost on the frontier",
            link: "https://simonwillison.net/2026/Apr/24/deepseek-v4/",
            isoDate: "2026-04-24T09:00:00.000Z",
            contentSnippet: "Second copy",
          },
        ],
      }),
    };

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock(),
      sourceConfigs: [
        {
          name: "Simon Willison's Weblog",
          rssUrl: "https://simonwillison.net/atom/everything/",
          siteUrl: "https://simonwillison.net",
          enabled: true,
          aiParsingEnabled: false,
        },
      ],
      blacklist: [],
      itemConcurrency: 2,
      now: new Date("2026-04-24T10:30:00.000Z"),
    });

    const storedItems = await prisma.item.findMany();

    expect(result.status).toBe("succeeded");
    expect(result.errorSummary).toBeNull();
    expect(storedItems).toHaveLength(1);
    expect(storedItems[0]?.rssExcerpt).toBe("Second copy");
  });

  it("uses conditional RSS metadata to skip unchanged sources", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Cached Feed",
        rssUrl: "https://cached.example.com/feed.xml",
        siteUrl: "https://cached.example.com",
        enabled: true,
        aiParsingEnabled: true,
        feedEtag: "\"etag-1\"",
        feedLastModified: "Wed, 10 Apr 2026 09:00:00 GMT",
      },
    });
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        notModified: true,
        etag: "\"etag-1\"",
        lastModified: "Wed, 10 Apr 2026 09:00:00 GMT",
        items: [],
      }),
    };
    const aiProvider = buildAiProviderMock();

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Cached Feed",
          rssUrl: "https://cached.example.com/feed.xml",
          siteUrl: "https://cached.example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(result.itemCount).toBe(0);
    expect(parser.parseURL).toHaveBeenCalledWith("https://cached.example.com/feed.xml", {
      headers: {
        "If-None-Match": "\"etag-1\"",
        "If-Modified-Since": "Wed, 10 Apr 2026 09:00:00 GMT",
      },
    });
    expect(aiProvider.understandItem).not.toHaveBeenCalled();
    expect(aiProvider.understandItem).not.toHaveBeenCalled();

    const storedSource = await prisma.source.findUniqueOrThrow({
      where: { id: source.id },
    });
    expect(storedSource.lastFetchedAt?.toISOString()).toBe("2026-04-10T10:00:00.000Z");
  });

  it("commits feed content hashes and skips identical feed payloads on the next run", async () => {
    const feedItems = [
      {
        title: "OpenAI ships a cached toolkit",
        link: "https://example.com/posts/cached-toolkit",
        isoDate: "2026-04-10T09:00:00.000Z",
        contentSnippet: "Brief cached summary",
      },
    ];
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        etag: "\"etag-2\"",
        lastModified: "Wed, 10 Apr 2026 10:00:00 GMT",
        items: feedItems,
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "缓存内容摘要。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布缓存工具包",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 88,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "cached toolkit",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被二次调用"),
    });
    const sourceConfigs = [
      {
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    ];

    const firstRun = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });
    const secondRun = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T11:00:00.000Z"),
    });

    expect(firstRun.itemCount).toBe(1);
    expect(secondRun.itemCount).toBe(0);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(1);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(1);

    const storedSource = await prisma.source.findFirstOrThrow({
      where: { rssUrl: "https://example.com/feed.xml" },
    });
    expect(storedSource.feedContentHash).not.toBeNull();
    expect(storedSource.lastFetchedAt?.toISOString()).toBe("2026-04-10T11:00:00.000Z");
  });

  it("stops ingestion after a cancellation request", async () => {
    let enrichCallCount = 0;
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships a new agent toolkit",
            link: "https://example.com/posts/openai-toolkit",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Brief summary",
            creator: "Alex",
          },
          {
            title: "Another update on the toolkit",
            link: "https://example.com/posts/openai-toolkit-2",
            isoDate: "2026-04-10T10:00:00.000Z",
            contentSnippet: "Another summary",
            creator: "Jamie",
          },
        ],
      }),
    };
    const taskRun = await startIngestionTask({ triggerType: "manual" });
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "这篇文章介绍了 OpenAI 新发布的 agent 工具能力。", isAggregation: false}),
      analysisFixture: vi.fn().mockImplementation(async () => {
        enrichCallCount += 1;

        if (enrichCallCount === 1) {
          await prisma.backgroundTaskRun.update({
            where: { id: taskRun.id },
            data: {
              cancelRequestedAt: new Date("2026-04-10T10:31:00.000Z"),
            },
          });
        }

        return {
          translatedTitle: "OpenAI 发布新的 Agent 工具包",
          moderationStatus: "allowed",
          moderationReason: null,
          moderationDetail: "新闻价值明确",
          qualityScore: 91,
          qualityRationale: "多事实点且时效性强",
          eventSignature: buildEventSignature({
            eventType: "launch",
            eventSubject: "OpenAI",
            eventAction: "发布",
            eventObject: "agent toolkit",
          }),
        };
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会执行到这里"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      itemConcurrency: 1,
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const storedItems = await prisma.item.findMany({
      orderBy: { publishedAt: "asc" },
    });

    expect(storedTaskRun.status).toBe("cancelled");
    expect(storedTaskRun.progressCurrent).toBe(1);
    expect(storedTaskRun.progressTotal).toBe(2);
    expect(storedTaskRun.progressLabel).toBe("任务已终止");
    expect(storedTaskRun.errorSummary).toBe("管理员手动终止任务。");
    expect(storedItems).toHaveLength(1);
  });

  it("stores processed items, preserves filtered items, and records the run", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships a new agent toolkit",
            link: "https://example.com/posts/openai-toolkit?utm_source=rss",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Brief summary",
            creator: "Alex",
          },
          {
            title: "Another report on OpenAI's agent toolkit",
            link: "https://another.example.com/posts/openai-toolkit",
            isoDate: "2026-04-10T09:30:00.000Z",
            contentSnippet: "Second brief summary",
            creator: "Jamie",
          },
          {
            title: "Market wrap",
            link: "https://example.com/posts/market-wrap",
            isoDate: "2026-04-10T08:00:00.000Z",
            content: "This article discusses layoffs in detail.",
            creator: "Sam",
          },
        ],
      }),
    };

    const articleFetcher = vi
      .fn()
      .mockResolvedValue("A complete article body describing the toolkit release in enough detail to summarize.");

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockImplementation(async (_input: string, metadata: { title: string }) => {
        if (metadata.title === "Market wrap") {
          return {summary: "这是一篇低质量市场综述。", isAggregation: false};
        }

        if (metadata.title === "Another report on OpenAI's agent toolkit") {
          return {summary: "这篇文章从开发者工具角度报道 OpenAI 的 agent 新能力。", isAggregation: false};
        }

        return {summary: "这篇文章介绍了 OpenAI 新发布的 agent 工具能力。", isAggregation: false};
      }),
      analysisFixture: vi.fn().mockImplementation(async (input: string, metadata: { title: string }) => {
        if (metadata.title === "Market wrap") {
          return {
            translatedTitle: null,
            moderationStatus: "filtered",
            moderationReason: "low_quality",
            moderationDetail: "内容过于宽泛且信息增量很低",
            qualityScore: 20,
            qualityRationale: "信息密度低",
            eventSignature: buildEventSignature(),
          };
        }

        if (metadata.title === "Another report on OpenAI's agent toolkit") {
          return {
            translatedTitle: "另一篇关于 OpenAI Agent 工具包的报道",
            moderationStatus: "allowed",
            moderationReason: null,
            moderationDetail: "与首条报道语义接近，但表述不同",
            qualityScore: 87,
            qualityRationale: "事实清晰且信息密度较高",
            eventSignature: buildEventSignature({
              eventType: "launch",
              eventSubject: "OpenAI",
              eventAction: "发布",
              eventObject: "agent toolkit",
            }),
          };
        }

        return {
          translatedTitle: "OpenAI 发布新的 Agent 工具包",
          moderationStatus: "allowed",
          moderationReason: null,
          moderationDetail: "新闻价值明确",
          qualityScore: 91,
          qualityRationale: "多事实点且时效性强",
          eventSignature: buildEventSignature({
            eventType: "launch",
            eventSubject: "OpenAI",
            eventAction: "发布",
            eventObject: "agent toolkit",
          }),
        };
      }),
      summarizeCluster: vi.fn().mockResolvedValue("两篇报道都聚焦 OpenAI 新发布的 agent 工具能力，一篇强调发布本身，另一篇补充开发者工具视角。"),
      matchClusterCandidate: vi.fn().mockImplementation(async (_input: string, metadata: { candidates: Array<{ id: string }> }) => {
        return metadata.candidates[0]?.id ?? null;
      }),
    });

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher,
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: ["layoffs"],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(result.status).toBe("succeeded");
    expect(result.successCount).toBe(2);
    expect(result.failureCount).toBe(0);
    expect(parser.parseURL).toHaveBeenCalledWith("https://example.com/feed.xml", { headers: {} });
    expect(articleFetcher).toHaveBeenCalledTimes(2);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(2);
    expect(aiProvider.matchClusterCandidate).not.toHaveBeenCalled();

    const storedItems = await prisma.item.findMany({
      orderBy: { publishedAt: "desc" },
      include: { source: true },
    });
    const primaryToolkitItem = storedItems.find((storedItem) => storedItem.originalTitle === "OpenAI ships a new agent toolkit");
    const secondaryToolkitItem = storedItems.find(
      (storedItem) => storedItem.originalTitle === "Another report on OpenAI's agent toolkit",
    );
    const filteredItem = storedItems.find((storedItem) => storedItem.originalTitle === "Market wrap");

    expect(storedItems).toHaveLength(3);
    expect(primaryToolkitItem?.translatedTitle).toBe("OpenAI 发布新的 Agent 工具包");
    expect(primaryToolkitItem?.summaryText).toBe("这篇文章介绍了 OpenAI 新发布的 agent 工具能力。");
    expect(primaryToolkitItem?.status).toBe("processed");
    expect(primaryToolkitItem?.moderationStatus).toBe("allowed");
    expect(primaryToolkitItem?.qualityScore).toBe(91);
    expect(primaryToolkitItem?.eventType).toBe("launch");
    expect(primaryToolkitItem?.eventSubject).toBe("OpenAI");
    expect(primaryToolkitItem?.eventAction).toBe("发布");
    expect(primaryToolkitItem?.eventObject).toBe("agent toolkit");
    expect(secondaryToolkitItem?.clusterId).toBe(primaryToolkitItem?.clusterId);
    expect(secondaryToolkitItem?.moderationStatus).toBe("allowed");
    expect(filteredItem?.status).toBe("filtered");
    expect(filteredItem?.moderationStatus).toBe("filtered");
    expect(filteredItem?.moderationReason).toBe("rule_filter");

    const storedCluster = await prisma.contentCluster.findUnique({
      where: {
        id: primaryToolkitItem?.clusterId ?? "",
      },
    });

    expect(storedCluster).not.toBeNull();
    expect(storedCluster?.itemCount).toBe(2);
    expect(storedCluster?.status).toBe("active");
    expect(storedCluster?.eventType).toBe("launch");
    expect(storedCluster?.eventSubject).toBe("OpenAI");
    expect(storedCluster?.eventAction).toBe("发布");
    expect(storedCluster?.eventObject).toBe("agent toolkit");

    const latestRun = await prisma.fetchRun.findFirst({ orderBy: { startedAt: "desc" } });
    expect(latestRun?.triggerType).toBe("manual");
    expect(latestRun?.status).toBe("succeeded");
  });

  it("does not cluster items that only share a broad topic but not the same event", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Anthropic launches managed agents",
            link: "https://example.com/posts/managed-agents",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Managed agents launch brief",
            creator: "Alex",
          },
          {
            title: "Microsoft releases agent framework",
            link: "https://example.com/posts/agent-framework",
            isoDate: "2026-04-10T09:30:00.000Z",
            contentSnippet: "Agent framework launch brief",
            creator: "Jamie",
          },
        ],
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockImplementation(async (_input: string, metadata: { title: string }) => {
        if (metadata.title === "Microsoft releases agent framework") {
          return {summary: "这篇文章报道微软发布新的 agent framework。", isAggregation: false};
        }

        return {summary: "这篇文章报道 Anthropic 推出 managed agents。", isAggregation: false};
      }),
      analysisFixture: vi.fn().mockImplementation(async (_input: string, metadata: { title: string }) => {
        if (metadata.title === "Microsoft releases agent framework") {
          return {
            translatedTitle: "微软发布 Agent Framework",
            moderationStatus: "allowed",
            moderationReason: null,
            moderationDetail: "属于 AI 工具新闻，但与另一条不是同一事件",
            qualityScore: 82,
            qualityRationale: "信息完整且有明确发布动作",
            eventSignature: buildEventSignature({
              eventType: "launch",
              eventSubject: "Microsoft",
              eventAction: "发布",
              eventObject: "agent framework",
            }),
          };
        }

        return {
          translatedTitle: "Anthropic 推出 Managed Agents",
          moderationStatus: "allowed",
          moderationReason: null,
          moderationDetail: "属于 AI 工具新闻，但与另一条不是同一事件",
          qualityScore: 84,
          qualityRationale: "信息完整且有明确发布动作",
          eventSignature: buildEventSignature({
            eventType: "launch",
            eventSubject: "Anthropic",
            eventAction: "推出",
            eventObject: "managed agents",
          }),
        };
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });
    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const storedItems = await prisma.item.findMany({
      orderBy: { publishedAt: "asc" },
    });

    expect(storedItems).toHaveLength(2);
    expect(storedItems[0]?.clusterId).not.toBe(storedItems[1]?.clusterId);
    expect(aiProvider.matchClusterCandidate).toHaveBeenCalledTimes(1);

    const clusterCount = await prisma.contentCluster.count();
    expect(clusterCount).toBe(2);
  });

  it("recalls every active cluster within 7 days instead of truncating to five candidates", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Existing Cluster Feed",
        rssUrl: "https://existing.example.com/feed.xml",
        siteUrl: "https://existing.example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });

    for (let index = 0; index < 6; index += 1) {
      const clusterId = `existing-cluster-${index + 1}`;
      await prisma.contentCluster.create({
        data: {
          id: clusterId,
          kind: "topic",
          title: `历史聚合 ${index + 1}`,
          summary: `历史聚合摘要 ${index + 1}`,
          score: 70 + index,
          itemCount: 1,
          latestPublishedAt: new Date(`2026-04-0${index + 4}T09:00:00.000Z`),
          status: "active",
          fingerprint: `existing-fingerprint-${index + 1}`,
        },
      });

      await prisma.item.create({
        data: {
          id: `existing-item-${index + 1}`,
          sourceId: source.id,
          clusterId,
          originalUrl: `https://existing.example.com/posts/${index + 1}`,
          canonicalUrl: `https://existing.example.com/posts/${index + 1}`,
          urlHash: `existing-hash-${index + 1}`,
          originalTitle: `历史事件 ${index + 1}`,
          translatedTitle: `历史事件 ${index + 1}`,
          publishedAt: new Date(`2026-04-0${index + 4}T09:00:00.000Z`),
          summaryText: `历史内容 ${index + 1}`,
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 70 + index,
          qualityRationale: "历史聚合候选",
          language: "zh",
        },
      });
    }

    const candidates = await findRecentActiveClusterCandidates({
      since: new Date("2026-04-03T10:00:00.000Z"),
      until: new Date("2026-04-17T10:00:00.000Z"),
    });

    expect(candidates).toHaveLength(6);
    expect(candidates.map((candidate) => candidate.id)).toContain("existing-cluster-6");
  });

  it("skips cluster match ai when the event signature is incomplete", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Existing Cluster Feed",
        rssUrl: "https://existing.example.com/feed.xml",
        siteUrl: "https://existing.example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "existing-cluster-1",
        kind: "topic",
        title: "历史聚合 1",
        summary: "历史聚合摘要 1",
        score: 70,
        itemCount: 1,
        latestPublishedAt: new Date("2026-04-08T09:00:00.000Z"),
        status: "active",
        fingerprint: "existing-fingerprint-1",
      },
    });

    await prisma.item.create({
      data: {
        id: "existing-item-1",
        sourceId: source.id,
        clusterId: "existing-cluster-1",
        originalUrl: "https://existing.example.com/posts/1",
        canonicalUrl: "https://existing.example.com/posts/1",
        urlHash: "existing-hash-1",
        originalTitle: "历史事件 1",
        translatedTitle: "历史事件 1",
        publishedAt: new Date("2026-04-08T09:00:00.000Z"),
        summaryText: "历史内容 1",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 70,
        qualityRationale: "历史聚合候选",
        language: "zh",
      },
    });

    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => {
        if (url === "https://example.com/feed.xml") {
          return {
            items: [
              {
                title: "A signature-light story",
                link: "https://example.com/posts/signature-light-story",
                isoDate: "2026-04-10T10:00:00.000Z",
                contentSnippet: "Fresh story summary",
                creator: "Alex",
              },
            ],
          };
        }

        return { items: [] };
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "这是一条事件签名不完整的新内容。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "事件签名不完整的新内容",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "缺少稳定关键对象，不应触发归组 AI 猜测。",
        qualityScore: 81,
        qualityRationale: "事实存在但签名不足",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: null,
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue({summary: "existing-cluster-1", isAggregation: false}),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    expect(aiProvider.matchClusterCandidate).not.toHaveBeenCalled();

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { originalTitle: "A signature-light story" },
    });

    expect(storedItem.clusterId).not.toBe("existing-cluster-1");
    expect(storedItem.clusterId).toBeTruthy();

    const pendingCluster = await prisma.contentCluster.findUniqueOrThrow({
      where: { id: storedItem.clusterId! },
    });
    expect(pendingCluster.fingerprint).toBe(`pending-${storedItem.id}`);
    expect(pendingCluster.eventFingerprint).toBeNull();
    expect(pendingCluster.eventBucket).toBeNull();

    const clusterCount = await prisma.contentCluster.count();
    expect(clusterCount).toBe(2);

    expect(storedItem.nextProcessingRetryAt).not.toBeNull();
    expect(storedItem.lastProcessingError).toContain("incomplete_signature");
  });

  it("sends a strong BM25 candidate to AI instead of score-based direct matching", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Existing Cluster Feed",
        rssUrl: "https://existing.example.com/feed.xml",
        siteUrl: "https://existing.example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "strong-cluster",
        kind: "topic",
        title: "OpenAI 发布 toolkit 新版本",
        summary: "OpenAI 发布了 toolkit，并披露上线节奏。",
        score: 90,
        itemCount: 1,
        latestPublishedAt: new Date("2026-04-10T08:00:00.000Z"),
        status: "active",
        fingerprint: "manual-strong-cluster",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "toolkit",
        eventDate: "2026-04-10",
      },
    });

    await prisma.item.create({
      data: {
        id: "strong-cluster-item",
        sourceId: source.id,
        clusterId: "strong-cluster",
        originalUrl: "https://existing.example.com/posts/strong",
        canonicalUrl: "https://existing.example.com/posts/strong",
        urlHash: "strong-cluster-hash",
        originalTitle: "OpenAI toolkit launch",
        translatedTitle: "OpenAI toolkit launch",
        publishedAt: new Date("2026-04-10T08:00:00.000Z"),
        summaryText: "OpenAI 发布 toolkit。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 90,
        qualityRationale: "强匹配候选",
        language: "zh",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "toolkit",
        eventDate: "2026-04-10",
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "weak-cluster",
        kind: "topic",
        title: "OpenAI 发布 pricing",
        summary: "OpenAI 披露 pricing 调整。",
        score: 72,
        itemCount: 1,
        latestPublishedAt: new Date("2026-04-10T07:00:00.000Z"),
        status: "active",
        fingerprint: "manual-weak-cluster",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "披露",
        eventObject: "pricing",
        eventDate: "2026-04-10",
      },
    });

    await prisma.item.create({
      data: {
        id: "weak-cluster-item",
        sourceId: source.id,
        clusterId: "weak-cluster",
        originalUrl: "https://existing.example.com/posts/weak",
        canonicalUrl: "https://existing.example.com/posts/weak",
        urlHash: "weak-cluster-hash",
        originalTitle: "OpenAI pricing update",
        translatedTitle: "OpenAI pricing update",
        publishedAt: new Date("2026-04-10T07:00:00.000Z"),
        summaryText: "OpenAI 披露 pricing 调整。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 72,
        qualityRationale: "弱匹配候选",
        language: "zh",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "披露",
        eventObject: "pricing",
        eventDate: "2026-04-10",
      },
    });

    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => {
        if (url === "https://example.com/feed.xml") {
          return {
            items: [
              {
                title: "OpenAI ships a toolkit",
                link: "https://example.com/posts/openai-toolkit-launch",
                isoDate: "2026-04-10T09:00:00.000Z",
                contentSnippet: "Toolkit launch summary",
                creator: "Alex",
              },
            ],
          };
        }

        return { items: [] };
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 发布 toolkit，并强调当天上线。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布 toolkit",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "与已有 toolkit 事件高度一致。",
        qualityScore: 89,
        qualityRationale: "强匹配",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "toolkit",
          eventDate: "2026-04-10",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue("strong-cluster"),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:30:00.000Z"),
    });

    expect(aiProvider.matchClusterCandidate).toHaveBeenCalledTimes(1);
    expect(aiProvider.matchClusterCandidate).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        candidates: expect.arrayContaining([expect.objectContaining({ id: "strong-cluster" })]),
      }),
    );

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { originalTitle: "OpenAI ships a toolkit" },
    });

    expect(storedItem.clusterId).toBe("strong-cluster");
  });

  it("sends only the top 10 BM25/RRF-ranked candidates to cluster match ai", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Existing Cluster Feed",
        rssUrl: "https://existing.example.com/feed.xml",
        siteUrl: "https://existing.example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });

    for (let index = 0; index < 12; index += 1) {
      const clusterId = `ranked-cluster-${index + 1}`;
      const candidatePublishedAt = new Date(Date.UTC(2026, 3, 12, index, 0, 0));
      await prisma.contentCluster.create({
        data: {
          id: clusterId,
          kind: "topic",
          title: `OpenAI 发布 toolkit variant ${index + 1}`,
          summary: `OpenAI 发布 toolkit variant ${index + 1}，聚焦同类产品线。`,
          score: 70 + index,
          itemCount: 1,
          latestPublishedAt: candidatePublishedAt,
          status: "active",
          fingerprint: `manual-ranked-${index + 1}`,
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "toolkit",
        },
      });

      await prisma.item.create({
        data: {
          id: `ranked-item-${index + 1}`,
          sourceId: source.id,
          clusterId,
          originalUrl: `https://existing.example.com/posts/ranked-${index + 1}`,
          canonicalUrl: `https://existing.example.com/posts/ranked-${index + 1}`,
          urlHash: `ranked-hash-${index + 1}`,
          originalTitle: `历史事件 ranked ${index + 1}`,
          translatedTitle: `历史事件 ranked ${index + 1}`,
          publishedAt: candidatePublishedAt,
          summaryText: `历史内容 ranked ${index + 1}`,
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 70 + index,
          qualityRationale: "BM25 候选",
          language: "zh",
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "toolkit",
        },
      });
    }

    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => {
        if (url === "https://example.com/feed.xml") {
          return {
            items: [
              {
                title: "OpenAI updates toolkit line",
                link: "https://example.com/posts/openai-toolkit-line",
                isoDate: "2026-04-12T10:00:00.000Z",
                contentSnippet: "Toolkit line summary",
                creator: "Alex",
              },
            ],
          };
        }

        return { items: [] };
      }),
    };

    let selectedCandidateId: string | null = null;
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 发布 toolkit 产品线的新成员。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布 toolkit 产品线新成员",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "需要在多个相近候选之间复核。",
        qualityScore: 84,
        qualityRationale: "信息明确",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "toolkit",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockImplementation(async (_input: string, metadata: { candidates: Array<{ id: string }> }) => {
        expect(metadata.candidates).toHaveLength(10);
        selectedCandidateId = metadata.candidates[0]?.id ?? null;
        return selectedCandidateId;
      }),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-12T10:30:00.000Z"),
    });

    expect(aiProvider.matchClusterCandidate).toHaveBeenCalledTimes(1);
    expect(selectedCandidateId).not.toBeNull();

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { originalTitle: "OpenAI updates toolkit line" },
    });

    expect(storedItem.clusterId).toBe(selectedCandidateId);
  });

  it("applies the run's maximum to the default article fetcher", async () => {
    const options = await resolveRunOptions({
      aiProvider: buildAiProviderMock(), sourceConfigs: [], blacklist: [],
      contentExtraction: {
        jinaEnabled: false, jinaBaseUrl: "https://r.jina.ai/", jinaApiKey: null,
        timeoutMs: 15000, concurrency: 1, rpmLimit: 10, maxPerRun: 20, maxChars: 1000,
      },
    });
    const body = "正文".repeat(600);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(`<article><p>${body}</p></article>`));
    try {
      await expect(options.articleFetcher("https://example.com/long")).resolves.toBe(body.slice(0, 1000));
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each([
    { outcome: "short article", result: "Short extracted article.", expected: "Short extracted article." },
    { outcome: "blank article", result: " \n\t ", expected: null },
    { outcome: "no result", result: null, expected: null },
    { outcome: "fetch error", result: new Error("offline"), expected: null },
    { outcome: "timeout", result: new DOMException("timed out", "TimeoutError"), expected: null },
  ])("preserves RSS and understands the best available text after $outcome", async ({ result, expected }) => {
    const title = "Article with a short RSS body";
    const rssContent = "<p>Original RSS body.</p>";
    const rssExcerpt = "Short teaser";
    const articleFetcher = vi.fn(async () => {
      if (typeof result !== "string" && result !== null) throw result;
      return result;
    });
    const aiProvider = buildAiProviderMock();
    await runIngestionWorkflowStagesForTest({
      parser: { parseURL: async () => ({ items: [{
        title, link: "https://example.com/article", "content:encoded": rssContent, contentSnippet: rssExcerpt,
      }] }) },
      sourceConfigs: [{ name: "Example Feed", rssUrl: "https://example.com/feed.xml", siteUrl: "https://example.com", enabled: true, aiParsingEnabled: true }],
      articleFetcher, aiProvider, blacklist: [], fullTextFetchThreshold: 80,
    });

    expect(articleFetcher).toHaveBeenCalledOnce();
    expect(aiProvider.understandItem).toHaveBeenCalledOnce();
    expect(aiProvider.understandItem).toHaveBeenCalledWith(expected ?? "Original RSS body.", expect.objectContaining({ title }));
    expect(await prisma.item.findFirstOrThrow()).toMatchObject({
      status: "processed", moderationStatus: "allowed", filterReason: null, rssContent, rssExcerpt, fullText: expected,
    });
  });

  it.each([
    ["1301 content safety", false],
    ["UnknownTransportOutcomeError", false],
    ["finish_reason=length", true],
    ["Invalid JSON", true],
    ["empty", true],
  ])("isolates unusable understanding %s from publication and repeat RSS requests", async (failure, retryable) => {
    const understandItem = failure === "empty"
      ? vi.fn().mockResolvedValue({
          summary: "", diagnostics: { summaryValid: false, analysisValid: false, aggregationValid: true },
          aggregation: { isAggregation: true, events: [{ oneLiner: "不可拆分" }] },
        })
      : vi.fn().mockRejectedValue(Object.assign(new Error(failure), { name: failure }));
    const options = {
      parser: { parseURL: vi.fn().mockResolvedValue({ items: [
        { title: "短消息", content: "新版本已发布。", link: "https://offline.invalid/update" },
      ] }) },
      aiProvider: buildAiProviderMock({ understandItem }),
      sourceConfigs: [{ name: "技术", rssUrl: "https://offline.invalid/rss", siteUrl: "https://offline.invalid",
        enabled: true, aiParsingEnabled: true, aggregationDetectionEnabled: true }],
      fullTextFetchThreshold: 0, blacklist: [], now: new Date(),
    };
    await runIngestionWorkflowStagesForTest(options);
    const row = await prisma.item.findFirstOrThrow();
    expect(row).toMatchObject({
      status: "failed", summaryStatus: "failed", analysisStatus: "failed", moderationStatus: "allowed",
      summaryText: null, clusterId: null, filterReason: null, isAggregation: false, rssContent: "新版本已发布。",
    });
    expect(row.errorMessage).toContain(failure === "empty" ? "无有效" : failure.split(" ")[0]);
    expect(await prisma.item.count()).toBe(1);
    const feed = () => listFeedItems(resolveFeedFilters({ range: "7d", sort: "score_desc" }), { page: 1, size: 20 });
    const reportDate = getTodayDailyReportDate(row.createdAt);
    expect(await listDailyReportCandidates(reportDate)).toHaveLength(0);
    expect((await feed()).items).toHaveLength(0);
    await runIngestionWorkflowStagesForTest(options);
    expect(understandItem).toHaveBeenCalledOnce();
    expect(await listRecoveryCandidates(new Date(options.now.getTime() + 3600000))).toHaveLength(retryable ? 1 : 0);
    if (retryable) {
      const recovered = buildAiProviderMock({
        analysisFixture: vi.fn().mockResolvedValue({
          qualityScore: 80, qualityRationale: "有效分析",
          eventSignature: buildEventSignature({ eventSubject: "团队", eventAction: "发布", eventObject: "新版本" }),
        }),
      });
      await reanalyzeItem(row.id, { aiProvider: recovered });
      expect(recovered.understandItem).toHaveBeenCalledOnce();
      expect((await feed()).items).toHaveLength(1);
      expect(await listDailyReportCandidates(reportDate)).toHaveLength(1);
      expect(await prisma.item.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        status: "processed", errorMessage: null, nextProcessingRetryAt: null, processingAttemptCount: 0,
      });
    } else {
      await expect(reanalyzeItem(row.id, { aiProvider: options.aiProvider })).rejects.toThrow(failure.split(" ")[0]);
      expect(understandItem).toHaveBeenCalledOnce();
    }
  });

  it("keeps the original and diagnostics when article fetch and ai enrichment fail", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI acquires Example Corp",
            link: "https://example.com/posts/acquisition",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "RSS fallback summary",
            creator: "Alex",
          },
        ],
      }),
    };

    const articleFetcher = vi.fn().mockRejectedValue(new Error("Article fetch failed with status 404"));
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockRejectedValue(new Error("Upstream ai timeout")),
      analysisFixture: vi.fn().mockRejectedValue(new Error("Upstream ai timeout")),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher,
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(result.status).toBe("failed");
    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.errorSummary).toContain("Upstream ai timeout");

    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.status).toBe("failed");
    expect(storedItem.translatedTitle).toBeNull();
    expect(storedItem.rssExcerpt).toBe("RSS fallback summary");
    expect(storedItem.summaryText).toBeNull();
    expect(storedItem.clusterId).toBeNull();
    expect(storedItem.moderationStatus).toBe("allowed");
    expect(storedItem.qualityScore).toBe(50);
    expect(storedItem.qualityRationale).toBe("AI analysis unavailable");
    expect(storedItem.errorMessage).toContain("Article fetch failed with status 404");
    expect(storedItem.errorMessage).toContain("Upstream ai timeout");
  });

  it("does not store fetched full text as summary when item summarization fails", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI publishes a research update",
            link: "https://example.com/posts/research-update",
            isoDate: "2026-04-10T09:00:00.000Z",
            content: "",
          },
        ],
      }),
    };
    const fullText = "Fetched article body that should not be displayed as the item summary. ".repeat(40).trim();
    const articleFetcher = vi.fn().mockResolvedValue(fullText);
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockRejectedValue(new Error("Invalid item summary response: expected JSON")),
      analysisFixture: vi.fn().mockRejectedValue(new Error("Upstream ai timeout")),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher,
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(result.status).toBe("failed");
    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.errorSummary).toContain("Invalid item summary response");
    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.summaryStatus).toBe("failed");
    expect(storedItem.summaryText).toBeNull();
    expect(storedItem.fullText).toBe(fullText);
    expect(storedItem.errorMessage).toContain("Invalid item summary response");
  });

  it("uses source body for enrichment when item summarization fails", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI publishes another research update",
            link: "https://example.com/posts/research-update-body",
            isoDate: "2026-04-10T09:00:00.000Z",
            content: "",
          },
        ],
      }),
    };
    const fullText = "Detailed fetched article body for downstream enrichment and clustering signals.";
    const analysisFixture = vi.fn().mockResolvedValue({
      translatedTitle: "OpenAI 发布研究更新",
      moderationStatus: "allowed",
      moderationReason: null,
      moderationDetail: null,
      qualityScore: 82,
      qualityRationale: "正文可用于分析",
      eventSignature: buildEventSignature({
        eventType: "research",
        eventSubject: "OpenAI",
        eventAction: "publishes",
        eventObject: "research update",
      }),
      entities: [],
    });
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockRejectedValue(new Error("Invalid item summary response: expected JSON")),
      analysisFixture,
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn().mockResolvedValue(fullText),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(analysisFixture).toHaveBeenCalledTimes(1);
    expect(analysisFixture.mock.calls[0]?.[0]).toContain(fullText);
    expect(analysisFixture.mock.calls[0]?.[0]).not.toBe("OpenAI publishes another research update");
  });

  it("marks unified understanding partial when one output field is invalid", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        etag: "etag-ai-failure",
        lastModified: "Tue, 21 Apr 2026 10:00:00 GMT",
        items: [
          {
            title: "OpenAI publishes an unreliable model update",
            link: "https://example.com/posts/unreliable-model-update",
            isoDate: "2026-04-21T09:00:00.000Z",
            content: "Model output quality is being evaluated.",
          },
        ],
      }),
    };
    const taskRun = await startIngestionTask({ triggerType: "manual" });

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({
        understandItem: vi.fn().mockResolvedValue({
          summary: "",
          translatedTitle: "OpenAI 发布模型更新",
          moderationStatus: "allowed",
          moderationReason: null,
          moderationDetail: null,
          qualityScore: 82,
          qualityRationale: "分析字段有效",
          eventSignature: buildEventSignature({
            eventType: "update",
            eventSubject: "OpenAI",
            eventAction: "发布",
            eventObject: "模型更新",
          }),
          entities: ["OpenAI"],
          aggregation: { isAggregation: false, mainEvent: null, events: [] },
          diagnostics: { summaryValid: false, analysisValid: true, aggregationValid: true },
        }),
      }),
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-21T10:00:00.000Z"),
    });

    const [storedSource, storedTaskRun] = await Promise.all([
      prisma.source.findFirstOrThrow(),
      prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } }),
    ]);
    const taskTimeline = JSON.parse(
      storedTaskRun.taskTimelineJson ?? "[]",
    ) as Array<{ key: string; status: string; metrics: Array<{ label: string; value: number }> }>;

    expect(storedSource.feedEtag).toBe("etag-ai-failure");
    expect(storedSource.feedLastModified).toBe("Tue, 21 Apr 2026 10:00:00 GMT");
    expect(storedSource.feedContentHash).toEqual(expect.any(String));
    expect(storedTaskRun.status).toBe("failed");
    expect(storedTaskRun.progressCurrent).toBe(1);
    expect(storedTaskRun.progressTotal).toBe(1);
    expect(storedTaskRun.progressLabel).toBe("抓取完成：0 成功，1 失败");
    const understandingNode = taskTimeline.find((node) => node.key === "item_understanding");
    expect(understandingNode?.status).toBe("partial");
    expect(understandingNode?.metrics).toEqual(expect.arrayContaining([
      { label: "摘要失败", value: 1 },
      { label: "分析完成", value: 1 },
    ]));
  });

  it("limits concurrent item processing to the configured concurrency", async () => {
    let activeCalls = 0;
    let maxConcurrentCalls = 0;

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: Array.from({ length: 4 }, (_, index) => ({
          title: `English Headline ${index + 1}`,
          link: `https://example.com/posts/${index + 1}`,
          isoDate: `2026-04-10T0${index}:00:00.000Z`,
          content: "A".repeat(120),
        })),
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "中文摘要", isAggregation: false}),
      analysisFixture: vi.fn().mockImplementation(async () => {
        activeCalls += 1;
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
        await new Promise((resolve) => setTimeout(resolve, 20));
        activeCalls -= 1;

        return {
          translatedTitle: "中文标题",
          moderationStatus: "allowed",
          moderationReason: null,
          moderationDetail: null,
          qualityScore: 80,
          qualityRationale: "高质量",
          eventSignature: buildEventSignature({
            eventType: "other",
            eventSubject: "English Headline",
            eventAction: "报道",
            eventObject: "cluster",
          }),
        };
      }),
      summarizeCluster: vi.fn().mockResolvedValue("聚合摘要"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
      itemConcurrency: 2,
    });

    expect(maxConcurrentCalls).toBeLessThanOrEqual(2);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(4);
  });

  it("stores sanitized plain-text summaries when rss content contains html", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Token economics guide",
            link: "https://example.com/posts/token-economics",
            isoDate: "2026-04-10T09:00:00.000Z",
            content: "<p>Token economy summary</p>",
            contentSnippet: "Token economy summary",
          },
        ],
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "<p>Token economy summary</p>", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "Token 经济学指南",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 82,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "research",
          eventSubject: "Token economy",
          eventAction: "解读",
          eventObject: "explainer",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("聚合摘要"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow();
    expect(storedItem.summaryText).toBe("Token economy summary");
  });

  it("regenerates an item summary once when the first AI summary is English", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships a new agent toolkit",
            link: "https://example.com/posts/openai-toolkit",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Brief summary",
          },
        ],
      }),
    };
    const summaryFixture = vi
      .fn()
      .mockResolvedValueOnce({summary: "这篇文章介绍了 OpenAI 面向开发者的新 agent 工具包。", isAggregation: false});
    const aiProvider = buildAiProviderMock({
      summaryFixture,
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布新的 agent 工具包",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 90,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "agent toolkit",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("聚合摘要"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const storedItem = await prisma.item.findFirstOrThrow();
    // The Chinese retry lives inside the provider; this mock replaces the
    // provider-level summaryFixture, so the mock only needs to run once.
    expect(summaryFixture).toHaveBeenCalledTimes(1);
    expect(storedItem.summaryText).toBe("这篇文章介绍了 OpenAI 面向开发者的新 agent 工具包。");
  });

  it("does not call cluster summary ai for single-item clusters", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Solo launch coverage",
            link: "https://example.com/posts/solo-launch",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Single item summary",
          },
        ],
      }),
    };

    const summarizeCluster = vi.fn().mockResolvedValue("不应该被调用");
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "这是单条内容的摘要。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "单条发布报道",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 82,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "solo launch",
        }),
      }),
      summarizeCluster,
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(summarizeCluster).not.toHaveBeenCalled();

    const storedCluster = await prisma.contentCluster.findFirstOrThrow();
    expect(storedCluster.itemCount).toBe(1);
    expect(storedCluster.summary).toBe("这是单条内容的摘要。");
    expect(storedCluster.title).toBe("OpenAI 发布 solo launch");
  });

  it("regenerates a cluster summary once when the first AI summary is English", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships a new agent toolkit",
            link: "https://example.com/posts/openai-toolkit",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Brief summary",
          },
          {
            title: "Another report on OpenAI agent toolkit",
            link: "https://example.com/posts/openai-toolkit-2",
            isoDate: "2026-04-10T09:30:00.000Z",
            contentSnippet: "Another brief summary",
          },
        ],
      }),
    };
    const summarizeCluster = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify({
        title: "OpenAI launches agent toolkit",
        summary: "Both reports focus on OpenAI's new agent toolkit for developers.",
      }))
      .mockResolvedValueOnce(JSON.stringify({
        title: "OpenAI 发布 agent toolkit",
        summary: "两篇报道都聚焦 OpenAI 面向开发者发布的新 agent 工具包。",
      }));
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 发布 agent toolkit。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布 agent toolkit",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 90,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "agent toolkit",
        }),
      }),
      summarizeCluster,
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const storedCluster = await prisma.contentCluster.findFirstOrThrow();
    const storedTask = await prisma.backgroundTaskRun.findFirstOrThrow({
      where: { kind: "ingestion" },
      orderBy: { createdAt: "desc" },
    });
    const taskTimeline = JSON.parse(storedTask.taskTimelineJson ?? "[]") as Array<{
      key: string;
      metrics: Array<{ label: string; value: number }>;
    }>;
    expect(summarizeCluster).toHaveBeenCalledTimes(2);
    expect(storedCluster.summary).toBe("两篇报道都聚焦 OpenAI 面向开发者发布的新 agent 工具包。");
    expect(taskTimeline.find((node) => node.key === "cluster_finalize")?.metrics).toEqual(expect.arrayContaining([
      { label: "摘要尝试", value: 1 },
      { label: "摘要完成", value: 1 },
      { label: "摘要未完成", value: 0 },
    ]));
  });

  it("skips cluster summary ai when the cluster summary input hash is unchanged", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI ships a new agent toolkit",
            link: "https://example.com/posts/openai-toolkit",
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Brief summary",
          },
          {
            title: "Another report on OpenAI agent toolkit",
            link: "https://example.com/posts/openai-toolkit-2",
            isoDate: "2026-04-10T09:30:00.000Z",
            contentSnippet: "Another brief summary",
          },
        ],
      }),
    };
    const summarizeCluster = vi.fn().mockResolvedValue(
      JSON.stringify({
        title: "OpenAI 与微软推进 agent toolkit",
        summary: "两篇报道都聚焦 OpenAI agent toolkit。",
      }),
    );
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 发布 agent toolkit。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布 agent toolkit",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 90,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "agent toolkit",
        }),
      }),
      summarizeCluster,
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const storedCluster = await prisma.contentCluster.findFirstOrThrow();
    expect(storedCluster.summaryInputHash).not.toBeNull();
    expect(storedCluster.title).toBe("OpenAI 与微软推进 agent toolkit");
    expect(storedCluster.summary).toBe("两篇报道都聚焦 OpenAI agent toolkit。");
    expect(summarizeCluster).toHaveBeenCalledOnce();

    await recomputeCluster(storedCluster.id, aiProvider);

    expect(summarizeCluster).toHaveBeenCalledOnce();
  });

  it("normalizes noisy event signatures before exact cluster matching", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Existing Cluster Feed",
        rssUrl: "https://existing.example.com/feed.xml",
        siteUrl: "https://existing.example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "normalized-cluster",
        kind: "topic",
        title: "OpenAI 发布 Agents SDK",
        summary: "OpenAI 发布了 Agents SDK。",
        score: 88,
        itemCount: 1,
        latestPublishedAt: new Date("2026-04-10T08:00:00.000Z"),
        status: "active",
        fingerprint: "launch-openai-发布-agents-sdk-2026-04-10",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "Agents SDK",
        eventDate: "2026-04-10",
      },
    });

    await prisma.item.create({
      data: {
        id: "normalized-cluster-item",
        sourceId: source.id,
        clusterId: "normalized-cluster",
        originalUrl: "https://existing.example.com/posts/agents-sdk",
        canonicalUrl: "https://existing.example.com/posts/agents-sdk",
        urlHash: "normalized-cluster-hash",
        originalTitle: "OpenAI launches Agents SDK",
        translatedTitle: "OpenAI launches Agents SDK",
        publishedAt: new Date("2026-04-10T08:00:00.000Z"),
        summaryText: "OpenAI 发布 Agents SDK。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 88,
        qualityRationale: "历史强匹配候选",
        language: "en",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "Agents SDK",
        eventDate: "2026-04-10",
      },
    });

    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => {
        if (url === "https://example.com/feed.xml") {
          return {
            items: [
              {
                title: "OpenAI formally launches a new SDK",
                link: "https://example.com/posts/openai-formal-sdk-launch",
                isoDate: "2026-04-10T09:00:00.000Z",
                contentSnippet: "SDK launch summary",
                creator: "Alex",
              },
            ],
          };
        }

        return { items: [] };
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "OpenAI 正式发布新版 Agents SDK 服务。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 正式发布新版 Agents SDK 服务",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "与已有 SDK 发布事件一致。",
        qualityScore: 89,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI 公司",
          eventAction: "正式发布",
          eventObject: "新版 Agents SDK 服务",
          eventDate: "2026-04-10",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });
    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(aiProvider.matchClusterCandidate).not.toHaveBeenCalled();

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { originalTitle: "OpenAI formally launches a new SDK" },
    });
    const storedCluster = await prisma.contentCluster.findUniqueOrThrow({
      where: { id: "normalized-cluster" },
    });

    expect(storedItem.clusterId).toBe("normalized-cluster");
    expect(storedCluster.eventSubject).toBe("OpenAI");
    expect(storedCluster.eventAction).toBe("发布");
    expect(storedCluster.eventObject).toBe("Agents SDK");
  });

  it("reuses a completed existing item by URL even when RSS metadata changes", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });
    const publishedAt = new Date("2026-04-10T09:00:00.000Z");
    const originalUrl = "https://example.com/posts/openai-toolkit";
    const originalTitle = "OpenAI ships a new agent toolkit";
    const rssContent = "Brief summary";
    const rssExcerpt = "Brief summary";
    const dedupeKeys = buildDedupeKeys({
      canonicalUrl: originalUrl,
    });
    const existingItem = await prisma.item.create({
      data: {
        sourceId: source.id,
        originalUrl,
        canonicalUrl: dedupeKeys.canonicalUrl,
        urlHash: dedupeKeys.urlHash,
        originalTitle,
        translatedTitle: "OpenAI 发布新的 Agent 工具包",
        author: "Alex",
        publishedAt,
        rssExcerpt,
        rssContent,
        summaryText: "保留已有摘要",
        status: "processed",
        summaryStatus: "succeeded",
        analysisStatus: "succeeded",
        moderationStatus: "allowed",
        qualityScore: 91,
        qualityRationale: "多事实点且时效性强",
        aiProcessedAt: new Date("2026-04-10T09:05:00.000Z"),
      },
    });

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "OpenAI formally launches an updated agent toolkit",
            link: originalUrl,
            isoDate: "2026-04-10T09:30:00.000Z",
            contentSnippet: "Updated RSS summary with new facts",
            creator: "Alex",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "不应该被调用", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "不应该被调用",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 99,
        qualityRationale: "不应该被调用",
        eventSignature: buildEventSignature(),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });
    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(aiProvider.understandItem).not.toHaveBeenCalled();

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { sourceId: source.id },
    });
    expect(storedItem.summaryText).toBe("保留已有摘要");
    expect(storedItem.qualityScore).toBe(91);
    expect(storedItem.updatedAt.getTime()).toBe(existingItem.updatedAt.getTime());
  });

  it("skips feed items whose dedupe keys were archived by item cleanup", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    });
    const publishedAt = new Date("2026-04-10T09:00:00.000Z");
    const originalUrl = "https://example.com/posts/old-but-still-in-rss";
    const originalTitle = "Old story still present in RSS";
    const dedupeKeys = buildDedupeKeys({
      canonicalUrl: originalUrl,
    });

    await prisma.itemDedupeHistory.create({
      data: {
        sourceId: source.id,
        sourceName: source.name,
        originalUrl,
        canonicalUrl: dedupeKeys.canonicalUrl,
        urlHash: dedupeKeys.urlHash,
        originalTitle,
        publishedAt,
        firstSeenAt: new Date("2026-04-10T09:01:00.000Z"),
        lastSeenAt: new Date("2026-04-10T09:02:00.000Z"),
        archivedAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    });

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: originalTitle,
            link: originalUrl,
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "This old item is still inside the fixed RSS window.",
            creator: "Alex",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "不应该被调用", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "不应该被调用",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 99,
        qualityRationale: "不应该被调用",
        eventSignature: buildEventSignature(),
      }),
    });

    const run = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-06-30T10:00:00.000Z"),
    });

    expect(run.itemCount).toBe(0);
    expect(run.itemsAdded).toBe(0);
    expect(await prisma.item.count()).toBe(0);
    expect(aiProvider.understandItem).not.toHaveBeenCalled();
    expect(aiProvider.understandItem).not.toHaveBeenCalled();
  });

  it("reruns unified understanding when any field group previously failed", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Example Feed",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: false,
      },
    });
    const publishedAt = new Date("2026-04-10T09:00:00.000Z");
    const originalUrl = "https://example.com/posts/openai-toolkit";
    const originalTitle = "OpenAI ships a new agent toolkit";
    const rssContent = "Brief summary";
    const dedupeKeys = buildDedupeKeys({
      canonicalUrl: originalUrl,
    });

    await prisma.item.create({
      data: {
        sourceId: source.id,
        originalUrl,
        canonicalUrl: dedupeKeys.canonicalUrl,
        urlHash: dedupeKeys.urlHash,
        originalTitle,
        translatedTitle: null,
        author: "Alex",
        publishedAt,
        rssExcerpt: rssContent,
        rssContent,
        summaryText: "保留已有摘要",
        status: "processed",
        summaryStatus: "succeeded",
        analysisStatus: "failed",
        moderationStatus: "allowed",
        qualityScore: 50,
        qualityRationale: "AI analysis unavailable",
        aiProcessedAt: null,
        errorMessage: "Invalid AI enrichment response after retry.",
      },
    });

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: originalTitle,
            link: originalUrl,
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: rssContent,
            creator: "Alex",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "新的统一摘要", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "OpenAI 发布新的 Agent 工具包",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: "信息充足",
        qualityScore: 92,
        qualityRationale: "分析补齐成功",
        eventSignature: buildEventSignature({
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "agent toolkit",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });
    const taskRun = await startIngestionTask({ triggerType: "manual" });

    await runIngestionWorkflowStagesForTest(taskRun, {
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Example Feed",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(aiProvider.understandItem).toHaveBeenCalledOnce();
    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const latestAiBreakdown = JSON.parse(storedTaskRun.aiCallBreakdownJson ?? "[]") as Array<{
      key: string;
      actual: number;
      estimated: number;
    }>;
    expect(latestAiBreakdown.find((entry) => entry.key === "item_understanding")).toMatchObject({
      actual: 1,
    });

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { sourceId: source.id },
    });
    expect(storedItem.summaryText).toBe("新的统一摘要");
    expect(storedItem.summaryStatus).toBe("succeeded");
    expect(storedItem.analysisStatus).toBe("succeeded");
    expect(storedItem.qualityScore).toBe(92);
    expect(storedItem.errorMessage).toBeNull();
  });

  it("preserves a manual cluster assignment when the source disables automatic aggregation", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Manual Feed",
        rssUrl: "https://manual.example.com/feed.xml",
        siteUrl: "https://manual.example.com",
        enabled: true,
        aiParsingEnabled: false,
        aggregationEnabled: false,
      },
    });
    const manualCluster = await prisma.contentCluster.create({
      data: {
        id: "manual-target-cluster",
        kind: "topic",
        title: "管理员指定聚合",
        summary: "管理员指定聚合摘要",
        score: 75,
        itemCount: 1,
        latestPublishedAt: new Date("2026-04-10T09:00:00.000Z"),
        status: "active",
        fingerprint: "manual-target-cluster",
      },
    });
    const publishedAt = new Date("2026-04-10T09:00:00.000Z");
    const originalUrl = "https://manual.example.com/posts/manual";
    const originalTitle = "Manually grouped story";
    const dedupeKeys = buildDedupeKeys({
      canonicalUrl: originalUrl,
    });

    await prisma.item.create({
      data: {
        sourceId: source.id,
        clusterId: manualCluster.id,
        manualClusterAssignedAt: new Date("2026-04-10T09:10:00.000Z"),
        originalUrl,
        canonicalUrl: dedupeKeys.canonicalUrl,
        urlHash: dedupeKeys.urlHash,
        originalTitle,
        translatedTitle: null,
        author: "Alex",
        publishedAt,
        rssExcerpt: "Old manual summary",
        rssContent: "Old manual summary",
        summaryText: "Old manual summary",
        status: "processed",
        summaryStatus: "pending",
        analysisStatus: "pending",
        moderationStatus: "allowed",
        qualityScore: 50,
        qualityRationale: "AI parsing disabled for this source",
      },
    });

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: originalTitle,
            link: originalUrl,
            isoDate: "2026-04-10T09:00:00.000Z",
            contentSnippet: "Updated manual summary",
            creator: "Alex",
          },
        ],
      }),
    };
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "不应该被调用", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "不应该被调用",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 99,
        qualityRationale: "不应该被调用",
        eventSignature: buildEventSignature(),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("不会被使用"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: source.name,
          rssUrl: source.rssUrl,
          siteUrl: source.siteUrl,
          enabled: true,
          aiParsingEnabled: false,
          aggregationEnabled: false,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(aiProvider.matchClusterCandidate).not.toHaveBeenCalled();

    const storedItem = await prisma.item.findFirstOrThrow({
      where: { sourceId: source.id },
    });
    const clusterCount = await prisma.contentCluster.count();

    expect(storedItem.clusterId).toBe(manualCluster.id);
    expect(storedItem.manualClusterAssignedAt).toBeInstanceOf(Date);
    expect(storedItem.rssExcerpt).toBe("Updated manual summary");
    expect(clusterCount).toBe(1);
  });

  it("uses database-backed runtime settings when explicit ingestion options are omitted", async () => {
    const modelConfig = await prisma.modelApiConfig.create({
      data: {
        name: "数据库默认模型",
        baseUrl: "https://db.example.com/v1",
        apiKey: "sk-db",
        modelName: "gpt-db",
        ingestionItemConcurrency: 5,
        isEnabled: true,
        isDefault: true,
      },
    });

    await prisma.promptConfig.createMany({
      data: [
        {
          name: "数据库默认条目摘要提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          systemPrompt: "数据库条目摘要提示词",
          isEnabled: true,
          isDefault: true,
        },
        {
          name: "数据库默认内容分析提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n正文：{{inputText}}",
          systemPrompt: "数据库内容分析提示词",
          modelApiConfigId: modelConfig.id,
          isEnabled: true,
          isDefault: true,
        },
        {
          name: "数据库默认聚合摘要提示词",
          type: "cluster_summary",
          prompt: "主题：{{title}}\n候选内容：{{inputText}}",
          systemPrompt: "数据库聚合摘要提示词",
          isEnabled: true,
          isDefault: true,
        },
        {
          name: "数据库默认归组判定提示词",
          type: "cluster_match",
          prompt: "当前内容标题：{{title}}\n候选聚合组：{{candidatesJson}}",
          systemPrompt: "数据库归组判定提示词",
          isEnabled: true,
          isDefault: true,
        },
      ],
    });

    await prisma.blacklistKeyword.create({
      data: {
        keyword: "blocked",
      },
    });

    await prisma.source.create({
      data: {
        name: "Database Feed",
        rssUrl: "https://db.example.com/feed.xml",
        siteUrl: "https://db.example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    });

    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Database-configured story",
            link: "https://db.example.com/posts/1",
            isoDate: "2026-04-10T09:00:00.000Z",
            content: "Body from database-driven ingestion settings",
          },
        ],
      }),
    };

    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({summary: "数据库中的运行时配置已生效。", isAggregation: false}),
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "数据库驱动的标题",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 80,
        qualityRationale: "高质量",
        eventSignature: buildEventSignature({
          eventType: "other",
          eventSubject: "Database configured story",
          eventAction: "报道",
          eventObject: "story",
        }),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("聚合摘要"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });

    const result = await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    expect(result.status).toBe("succeeded");
    expect(parser.parseURL).toHaveBeenCalledWith("https://db.example.com/feed.xml", { headers: {} });
    expect(aiProvider.understandItem).toHaveBeenCalledOnce();
  });

  it("persists parsed aggregation events without moving duplicate fingerprints across items", async () => {
    const parser = {
      parseURL: vi.fn().mockImplementation(async (url: string) => ({
        items: [
          {
            title: url.includes("source-b") ? "AI funding and product roundup" : "AI weekly launch roundup",
            link: url.includes("source-b") ? "https://source-b.example.com/roundup" : "https://source-a.example.com/roundup",
            isoDate: url.includes("source-b") ? "2026-04-10T09:05:00.000Z" : "2026-04-10T09:00:00.000Z",
            content: url.includes("source-b")
              ? "A market roundup covers the same OpenAI Toolkit launch and Anthropic Console update from another source."
              : `A developer roundup covers
                <a href="https://tracking.tldrnewsletter.com/CL0/https:%2F%2Fopenai.com%2Ftoolkit%3Futm_source=tldrdev/1/test">OpenAI Toolkit launch</a>
                and Anthropic Console update.`,
          },
        ],
      })),
    };
    const aggregationFixture = vi.fn().mockResolvedValue({
      mainEvent: {
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "Toolkit",
        eventDate: "2026-04-10",
      },
      events: [
        {
          eventType: "launch",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "Toolkit",
          eventDate: "2026-04-10",
          title: "OpenAI 推出 Toolkit",
          oneLiner: "OpenAI 发布 Toolkit",
          qualityScore: 92,
          sourceUrl: null,
        },
        {
          eventType: "update",
          eventSubject: "Anthropic",
          eventAction: "更新",
          eventObject: "Console",
          eventDate: "2026-04-10",
          title: "Anthropic 更新 Console",
          oneLiner: "Anthropic 更新 Console",
          qualityScore: 84,
          sourceUrl: "https://source.example.com/",
        },
      ],
    });
    const aiProvider = buildAiProviderMock({
      summaryFixture: vi.fn().mockResolvedValue({ summary: "这是一篇聚合简报。", isAggregation: true }),
      aggregationFixture,
      analysisFixture: vi.fn().mockResolvedValue({
        translatedTitle: "不应调用",
        moderationStatus: "allowed",
        moderationReason: null,
        moderationDetail: null,
        qualityScore: 50,
        qualityRationale: "不应调用",
        eventSignature: buildEventSignature(),
      }),
      summarizeCluster: vi.fn().mockResolvedValue("聚合事件摘要"),
      matchClusterCandidate: vi.fn().mockResolvedValue(null),
    });
    const createItemSpy = vi.spyOn(prisma.item, "create");

    const taskRun = await startIngestionTask({ triggerType: "manual" });
    await runIngestionWorkflowStagesForTest(taskRun, {
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider,
      sourceConfigs: [
        {
          name: "Aggregation Feed A",
          rssUrl: "https://source-a.example.com/feed.xml",
          siteUrl: "https://source-a.example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: false,
          aggregationDetectionEnabled: true,
        },
        {
          name: "Aggregation Feed B",
          rssUrl: "https://source-b.example.com/feed.xml",
          siteUrl: "https://source-b.example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: false,
          aggregationDetectionEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    // Parents (isAggregation=true) + 2 child items per parent = 2 + 4 = 6 rows.
    const items = await prisma.item.findMany({
      orderBy: [{ isAggregation: "desc" }, { originalUrl: "asc" }],
    });
    const parents = items.filter((item) => item.isAggregation);
    const children = items.filter((item) => !item.isAggregation);
    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const storedFetchRun = await prisma.fetchRun.findFirstOrThrow({
      where: { taskRunId: taskRun.id },
    });
    const displayItemsAdded = await countDisplayItemsCreatedDuringFetchRun(storedFetchRun);
    const runSnapshot = toFetchRunSnapshot(storedFetchRun, { itemsAdded: displayItemsAdded });
    const taskTimeline = JSON.parse(
      storedTaskRun.taskTimelineJson ?? "[]",
    ) as Array<{ key: string; metrics: Array<{ label: string; value: number }> }>;

    expect(parents).toHaveLength(2);
    expect(parents.every((item) => item.aggregationParseStatus === "parsed")).toBe(true);
    expect(parents.every((item) => item.clusterId === null)).toBe(true);
    expect(children).toHaveLength(4);
    expect(children.every((child) => child.parentItemId !== null)).toBe(true);
    expect(new Set(children.map((child) => child.parentItemId)).size).toBe(2);
    expect(children.some((child) => child.originalTitle === "OpenAI 推出 Toolkit")).toBe(true);
    expect(children.some((child) => child.originalUrl === "https://source-a.example.com/roundup")).toBe(true);
    // Each parent produced 2 children sharing the same fingerprint namespace.
    expect(children.every((child) => Boolean(child.summaryText && child.summaryText.length > 0))).toBe(true);
    expect(children.every((child) => child.status === "processed")).toBe(true);
    expect(new Set(children.map((child) => child.clusterId)).size).toBe(2);
    const toolkitClusterIds = new Set(
      children.filter((child) => child.originalTitle === "OpenAI 推出 Toolkit").map((child) => child.clusterId),
    );
    const consoleClusterIds = new Set(
      children.filter((child) => child.originalTitle === "Anthropic 更新 Console").map((child) => child.clusterId),
    );
    expect(toolkitClusterIds.size).toBe(1);
    expect(consoleClusterIds.size).toBe(1);
    expect(displayItemsAdded).toBe(4);
    expect(runSnapshot.itemsAdded).toBe(4);
    expect(taskTimeline.find((node) => node.key === "item_understanding")?.metrics).toEqual(expect.arrayContaining([
      { label: "拆分成功", value: 2 },
      { label: "拆分失败", value: 0 },
      { label: "子事件", value: 4 },
    ]));
    expect(taskTimeline.find((node) => node.key === "cluster_assignment")?.metrics).toEqual(expect.arrayContaining([
      { label: "指纹命中", value: 2 },
      { label: "AI归组", value: 0 },
      { label: "新建", value: 2 },
    ]));
    expect(taskTimeline.find((node) => node.key === "cluster_finalize")?.metrics).toEqual(expect.arrayContaining([
      { label: "参与重算", value: 2 },
      { label: "摘要尝试", value: 2 },
      { label: "摘要完成", value: 0 },
      { label: "摘要未完成", value: 2 },
    ]));
    expect(aggregationFixture.mock.calls.map((call) => call[0]).join("\n")).toContain(
      "OpenAI Toolkit launch (link: https://openai.com/toolkit?utm_source=tldrdev)",
    );
    expect(createItemSpy).toHaveBeenCalledTimes(2);
    expect(aiProvider.understandItem).toHaveBeenCalledTimes(2);
    expect(aiProvider.summarizeCluster).toHaveBeenCalledTimes(2);
    expect(aiProvider.matchClusterCandidate).not.toHaveBeenCalled();
  });

  it("falls back to normal enrichment when aggregation parsing returns no events", async () => {
    const parser = {
      parseURL: vi.fn().mockResolvedValue({
        items: [
          {
            title: "Empty aggregation parse",
            link: "https://agg.example.com/empty",
            isoDate: "2026-04-10T09:00:00.000Z",
            content: "The model may fail to split this roundup.",
          },
        ],
      }),
    };
    const analysisFixture = vi.fn().mockResolvedValue({
      translatedTitle: "空拆条兜底",
      moderationStatus: "allowed",
      moderationReason: null,
      moderationDetail: null,
      qualityScore: 77,
      qualityRationale: "兜底分析成功",
      eventSignature: buildEventSignature({
        eventType: "other",
        eventSubject: "Roundup",
        eventAction: "分析",
        eventObject: "fallback",
      }),
    });

    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({
        summaryFixture: vi.fn().mockResolvedValue({ summary: "这是一篇聚合简报。", isAggregation: true }),
        aggregationFixture: vi.fn().mockResolvedValue({ mainEvent: null, events: [] }),
        analysisFixture,
      }),
      sourceConfigs: [
        {
          name: "Aggregation Feed",
          rssUrl: "https://agg.example.com/feed.xml",
          siteUrl: "https://agg.example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationDetectionEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const item = await prisma.item.findFirstOrThrow();

    expect(analysisFixture).toHaveBeenCalledOnce();
    // Empty parse failure degrades the parent to a regular item.
    expect(item.isAggregation).toBe(false);
    expect(item.aggregationParseStatus).toBe("failed");
    expect(item.analysisStatus).toBe("succeeded");
    expect(await prisma.item.count({ where: { parentItemId: item.id } })).toBe(0);
  });

  it("retries aggregation parsing on a later ingestion when a previous run failed", async () => {
    // First parser run returns the roundup, aggregationFixture fails.
    // Second parser run returns the same roundup, aggregationFixture now succeeds.
    // The follow-up ingestion must NOT be dedupe-filtered by urlHash; it must
    // re-enter the aggregation branch and persist child items.
    const buildRoundupItem = (contentBody: string) => ({
      title: "Weekly AI roundup",
      link: "https://agg.example.com/roundup-retry",
      isoDate: "2026-04-10T09:00:00.000Z",
      content: contentBody,
    });
    // First run sees a shorter excerpt; the second run fetches the same URL with
    // updated content so the feedContentHash differs (avoiding the
    // unchanged-source short-circuit) and the item is routed to the processor.
    const parser = {
      parseURL: vi
        .fn()
        .mockResolvedValueOnce({ items: [buildRoundupItem("Roundup body.")] })
        .mockResolvedValueOnce({ items: [buildRoundupItem("Roundup body with multiple events to split.")] }),
    };
    const aggregationFixtureSuccess = vi.fn().mockResolvedValue({
      mainEvent: {
        eventType: "release",
        eventSubject: "OpenAI",
        eventAction: "汇总发布",
        eventObject: "Toolkit",
        eventDate: "2026-04-10",
      },
      events: [
        {
          eventType: "release",
          eventSubject: "OpenAI",
          eventAction: "发布",
          eventObject: "Toolkit",
          eventDate: "2026-04-10",
          oneLiner: "OpenAI 推出 Toolkit",
          qualityScore: 80,
          fingerprint: "toolkit-2026-04-10",
        },
        {
          eventType: "update",
          eventSubject: "Anthropic",
          eventAction: "更新",
          eventObject: "Claude",
          eventDate: "2026-04-10",
          oneLiner: "Anthropic 更新 Claude",
          qualityScore: 75,
          fingerprint: "claude-2026-04-10",
        },
      ],
    });
    const aggregationFixtureFailure = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient model error"));

    const sourceConfigs = [
      {
        name: "Aggregation Retry Feed",
        rssUrl: "https://agg.example.com/feed.xml",
        siteUrl: "https://agg.example.com",
        enabled: true,
        aiParsingEnabled: true,
        aggregationDetectionEnabled: true,
      },
    ];

    // First run: aggregationFixture fails, item should be left in failed state.
    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({
        summaryFixture: vi.fn().mockResolvedValue({ summary: "这是一篇聚合简报。", isAggregation: true }),
        aggregationFixture: aggregationFixtureFailure,
      }),
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T10:00:00.000Z"),
    });

    const firstRunParent = await prisma.item.findFirstOrThrow({
      where: { originalUrl: "https://agg.example.com/roundup-retry" },
    });
    expect(firstRunParent.isAggregation).toBe(false);
    expect(firstRunParent.aggregationParseStatus).toBe("failed");
    expect(await prisma.item.count({ where: { parentItemId: firstRunParent.id } })).toBe(0);

    // Second run on the same feed: aggregationFixture now succeeds, and the item
    // must not be silently dropped by the urlHash dedupe gate.
    await runIngestionWorkflowStagesForTest({
      trigger: "manual",
      parser,
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({
        summaryFixture: vi.fn().mockResolvedValue({ summary: "这是一篇聚合简报。", isAggregation: true }),
        aggregationFixture: aggregationFixtureSuccess,
      }),
      sourceConfigs,
      blacklist: [],
      now: new Date("2026-04-10T10:00:01.000Z"),
    });

    const secondRunParent = await prisma.item.findFirstOrThrow({
      where: { originalUrl: "https://agg.example.com/roundup-retry" },
    });
    expect(secondRunParent.aggregationParseStatus).toBe("parsed");
    expect(secondRunParent.isAggregation).toBe(true);
    expect(aggregationFixtureSuccess).toHaveBeenCalledTimes(1);
    const children = await prisma.item.findMany({
      where: { parentItemId: secondRunParent.id },
    });
    expect(children).toHaveLength(2);
    expect(children.map((child) => child.originalTitle).sort()).toEqual([
      "Anthropic 更新 Claude",
      "OpenAI 推出 Toolkit",
    ]);
  });

  it("records deferred summary retries in cluster_finalize audit without raw provider errors", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Finalize Audit Feed",
        rssUrl: "https://finalize-audit.example.com/feed.xml",
        siteUrl: "https://finalize-audit.example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    });
    const clusterId = "finalize-audit-cluster";
    await prisma.contentCluster.create({
      data: {
        id: clusterId,
        kind: "topic",
        title: "旧的成功标题",
        summary: "旧的成功摘要。",
        score: 80,
        itemCount: 2,
        latestPublishedAt: new Date("2026-04-20T11:00:00.000Z"),
        status: "active",
        fingerprint: "finalize-audit",
        summaryInputHash: "old-success-hash",
      },
    });
    await prisma.item.createMany({
      data: [0, 1].map((index) => ({
        id: `${clusterId}-item-${index}`,
        sourceId: source.id,
        clusterId,
        originalUrl: `https://finalize-audit.example.com/p${index}`,
        canonicalUrl: `https://finalize-audit.example.com/p${index}`,
        urlHash: `${clusterId}-hash-${index}`,
        originalTitle: `Acme 发布 Widget ${index}`,
        publishedAt: new Date(index === 0 ? "2026-04-20T11:00:00.000Z" : "2026-04-20T10:00:00.000Z"),
        summaryText: `Acme 发布 Widget ${index} 的详细报道。`,
        language: "zh",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 80,
        qualityRationale: "relevant",
      })),
    });
    const assessClusterMergePairs = vi.fn().mockResolvedValue([]);

    const workflowOptions = {
      trigger: "manual" as const,
      parser: { parseURL: vi.fn().mockResolvedValue({ items: [] }) },
      articleFetcher: vi.fn(),
      aiProvider: buildAiProviderMock({
        summarizeCluster: vi.fn().mockRejectedValue(new Error("provider exploded with secret detail")),
        assessClusterMergePairs,
      }),
      sourceConfigs: [
        {
          name: "Finalize Audit Feed",
          rssUrl: "https://finalize-audit.example.com/feed.xml",
          siteUrl: "https://finalize-audit.example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      ],
      blacklist: [],
      now: new Date("2026-09-27T12:00:00.000Z"),
    };
    const payloadOverrides = { affectedClusterIds: [clusterId] };

    // 第一轮：真实尝试并失败，hash 不推进；第二轮：guard 冷却拦截为 deferred。
    await runIngestionWorkflowStagesForTest({ ...workflowOptions }, undefined, new AbortController(), payloadOverrides);
    await runIngestionWorkflowStagesForTest({ ...workflowOptions }, undefined, new AbortController(), payloadOverrides);

    const storedTaskRuns = await prisma.backgroundTaskRun.findMany({
      where: { kind: "ingestion", label: "摄入阶段测试" },
      orderBy: { createdAt: "asc" },
    });
    const parseTimeline = (taskTimelineJson: string | null) =>
      JSON.parse(taskTimelineJson ?? "[]") as Array<{
        key: string;
        audit?: { summaryFailures?: Array<Record<string, unknown>> };
        metrics?: Array<{ label: string; value: number }>;
      }>;
    const metric = (node: ReturnType<typeof parseTimeline>[number] | undefined, label: string) =>
      node?.metrics?.find((entry) => entry.label === label)?.value;

    const firstFinalize = parseTimeline(storedTaskRuns[0]!.taskTimelineJson ?? "[]")
      .find((node) => node.key === "cluster_finalize");
    expect(metric(firstFinalize, "摘要尝试")).toBe(1);
    expect(metric(firstFinalize, "摘要未完成")).toBe(1);
    expect(metric(firstFinalize, "摘要延后")).toBe(0);
    const firstDiagnostics = firstFinalize?.audit?.summaryFailures ?? [];
    expect(firstDiagnostics).toHaveLength(1);
    expect(firstDiagnostics[0]).toMatchObject({
      clusterId,
      reason: "provider_error",
      retryAfterMs: null,
      attempts: 1,
    });

    const secondFinalize = parseTimeline(storedTaskRuns[1]!.taskTimelineJson ?? "[]")
      .find((node) => node.key === "cluster_finalize");
    expect(metric(secondFinalize, "摘要尝试")).toBe(0);
    expect(metric(secondFinalize, "摘要未完成")).toBe(0);
    expect(metric(secondFinalize, "摘要延后")).toBe(1);
    const deferredDiagnostics = secondFinalize?.audit?.summaryFailures ?? [];
    expect(deferredDiagnostics).toHaveLength(1);
    // 延后是 guard 冷却拦截，不是真实尝试失败：reason 用独立的 retry_deferred。
    expect(deferredDiagnostics[0]).toMatchObject({
      clusterId,
      reason: "retry_deferred",
      attempts: 1,
    });
    expect((deferredDiagnostics[0].retryAfterMs as number | null) ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(parseTimeline(storedTaskRuns[1]!.taskTimelineJson))).not.toContain("secret detail");

    const storedCluster = await prisma.contentCluster.findUniqueOrThrow({ where: { id: clusterId } });
    expect(storedCluster.summaryInputHash).toBe("old-success-hash");
  });
});
