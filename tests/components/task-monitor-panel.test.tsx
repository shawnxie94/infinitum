import type { ReactNode } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskMonitorPanel } from "@/components/admin/task-monitor-panel";
import { ToastProvider } from "@/components/ui/toast";
import type { BackgroundTaskMonitorSnapshot } from "@/lib/tasks/types";

function renderWithProviders(node: ReactNode) {
  return render(<ToastProvider>{node}</ToastProvider>);
}

function buildMonitorSnapshot(): BackgroundTaskMonitorSnapshot {
  return {
    schedule: {
      key: "ingestion_default",
      enabled: true,
      cronExpression: "0 * * * *",
      sourceConcurrency: 2,
      fullTextFetchThreshold: 80,
      perSourceItemLimit: 20,
      aggregationSplitMaxEvents: 20,
      dailyReportCandidateLimit: 120,
      dailyReportOffsetDays: 0,
      dailyReportAutoPublish: false,
      timezone: "Asia/Shanghai",
      lastHeartbeatAt: null,
      lastRunStartedAt: null,
      lastRunFinishedAt: null,
      lastRunStatus: "running",
      nextRunAt: "2026-04-21T01:00:00.000Z",
      cleanupRetentionDays: 365,
      isHeartbeatStale: false,
    },
    runningTasks: [
      {
        id: "task-1",
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        entityId: null,
        progressCurrent: 2,
        progressTotal: 10,
        progressLabel: "已处理 2/10 条内容，来自 1 个源，失败 0 项，正文补抓 2 篇",
        itemsAdded: 1,
        fullTextFetchedCount: 2,
        aiCallCountActual: 1,
        aiCallCountEstimated: 5,
        aiCallBreakdown: [
          {
            key: "item_understanding",
            label: "条目理解",
            modelNames: ["gpt-4.1-mini-understanding"],
            actual: 1,
            estimated: 2,
            promptTokens: 1200,
            completionTokens: 300,
            totalTokens: 1500,
            cachedTokens: 120,
            cachedTokensStatus: "provider",
          },
          {
            key: "cluster_match",
            label: "聚合匹配",
            modelNames: ["gpt-4.1-mini-match"],
            cachedTokensStatus: "unavailable",
            actual: 1,
            estimated: 2,
            promptTokens: 50,
            completionTokens: 10,
            totalTokens: 60,
            cachedTokens: 0,
          },
          {
            key: "cluster_summary",
            label: "聚合摘要",
            actual: 0,
            estimated: 1,
          },
        ],
        cancelRequestedAt: null,
        startedAt: "2026-04-21T00:00:00.000Z",
        finishedAt: null,
        errorSummary: null,
        stageTimings: [
          {
            key: "source_sync",
            label: "信息源同步",
            startedAt: "2026-04-21T00:00:00.000Z",
            finishedAt: "2026-04-21T00:00:08.000Z",
            durationMs: 8_000,
          },
          {
            key: "item_processing",
            label: "内容处理",
            startedAt: "2026-04-21T00:00:08.000Z",
            finishedAt: null,
            durationMs: null,
            status: "running",
            detail: "处理 2/10 条",
          },
        ],
        taskTimeline: [
          {
            key: "source_fetch",
            label: "信息抓取",
            status: "succeeded",
            startedAt: "2026-04-21T00:00:00.000Z",
            finishedAt: "2026-04-21T00:00:08.000Z",
            durationMs: 8_000,
            metrics: [
              { label: "抓取源", value: 1 },
              { label: "抓取内容", value: 10 },
              { label: "正文补抓", value: 2 },
            ],
          },
          {
            key: "rule_filter",
            label: "规则过滤",
            status: "running",
            startedAt: "2026-04-21T00:00:08.000Z",
            finishedAt: null,
            durationMs: null,
            metrics: [
              { label: "命中黑名单", value: 2 },
              { label: "复用已有处理", value: 1 },
            ],
          },
          {
            key: "item_understanding",
            label: "条目理解",
            status: "partial",
            startedAt: "2026-04-21T00:00:08.000Z",
            finishedAt: null,
            durationMs: null,
            modelName: "gpt-4.1-mini-understanding",
            metrics: [
              { label: "摘要完成", value: 5 },
              { label: "摘要失败", value: 1 },
              { label: "分析完成", value: 4 },
              { label: "分析失败", value: 0 },
              { label: "拆分成功", value: 1 },
              { label: "拆分失败", value: 0 },
              { label: "子事件", value: 12 },
              { label: "过滤", value: 2 },
              { label: "更新/重处理", value: 1 },
            ],
          },
          {
            key: "cluster_assignment",
            label: "归组决策",
            status: "running",
            startedAt: "2026-04-21T00:00:08.000Z",
            finishedAt: null,
            durationMs: null,
            modelName: "gpt-4.1-mini-match",
            metrics: [
              { label: "指纹命中", value: 1 },
              { label: "本地直连", value: 2 },
              { label: "AI归组", value: 1 },
              { label: "跳过", value: 0 },
              { label: "新建", value: 1 },
            ],
          },
          {
            key: "cluster_merge",
            label: "聚合合并",
            status: "succeeded",
            startedAt: null,
            finishedAt: null,
            durationMs: null,
            modelName: "gpt-4.1-mini-merge",
            metrics: [
              { label: "基础池", value: 120 },
              { label: "本地Pair", value: 240 },
              { label: "对象冲突", value: 30 },
              { label: "日期冲突", value: 10 },
              { label: "无锚点", value: 80 },
              { label: "低分", value: 60 },
              { label: "相关Pair", value: 60 },
              { label: "AI候选Pair", value: 12 },
              { label: "Hash跳过", value: 4 },
              { label: "预计算Pair", value: 0 },
              { label: "预计算限次", value: 0 },
              { label: "预计算失效", value: 0 },
              { label: "Dirty Pair", value: 8 },
              { label: "裁剪前", value: 18 },
              { label: "候选组", value: 12 },
              { label: "Dirty候选", value: 5 },
              { label: "送模Pair", value: 12 },
              { label: "输入字符", value: 84545 },
              { label: "刷新数量ms", value: 120 },
              { label: "加载候选ms", value: 80 },
              { label: "候选计算ms", value: 70000 },
              { label: "构造输入ms", value: 1 },
              { label: "模型调用ms", value: 180000 },
              { label: "执行合并ms", value: 400 },
              { label: "标记Hashms", value: 90 },
              { label: "决策生成合并组", value: 2 },
              { label: "跳过", value: 0 },
              { label: "合并后", value: 9 },
              { label: "移动条目", value: 6 },
              { label: "失败组", value: 1 },
            ],
          },
          {
            key: "cluster_finalize",
            label: "聚合收尾",
            status: "running",
            startedAt: "2026-04-21T00:00:08.000Z",
            finishedAt: null,
            durationMs: null,
            modelName: "gpt-4.1-mini-cluster",
            metrics: [
              { label: "参与重算", value: 2 },
              { label: "完成更新", value: 2 },
              { label: "摘要尝试", value: 2 },
              { label: "摘要完成", value: 1 },
              { label: "摘要未完成", value: 0 },
              { label: "已删除", value: 0 },
            ],
          },
        ],
      },
    ],
    recentTasks: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TaskMonitorPanel", () => {
  it.each([
    [null, null, null, "", "7/10 已精确分类", 2],
    [0, 0, 0, " · 初筛通过 0 · 初筛拦截 0", "7/10 已精确分类", 2],
    [4, 3, 1, " · 初筛通过 4 · 初筛拦截 3 · 故障放行 1", "10", 5],
  ] as const)("shows content filtering with %s passed and %s rejected", async (passed, rejected, failed, suffix, total, ai) => {
    const { runningTasks } = buildMonitorSnapshot();
    runningTasks[0].stageTimings = [];
    const node = runningTasks[0].taskTimeline!.find((entry) => entry.key === "rule_filter")!;
    node.label = "内容过滤";
    if (passed !== null && rejected !== null && failed !== null) {
      node.metrics.push({ label: "初筛通过", value: passed }, { label: "初筛拦截", value: rejected },
        { label: "故障放行", value: failed });
    }
    renderWithProviders(<TaskMonitorPanel runningTasks={runningTasks} recentTasks={[]} initialFocusTaskId="task-1" />);
    const dialog = within(await screen.findByRole("dialog", { name: "任务详情" }));
    expect(dialog.getByText(`复用 1 · 规则过滤 2${suffix}`)).toBeInTheDocument();
    expect(dialog.getByText(`${total} = 1 (最终新增) + ${ai} (AI 过滤) + 1 (更新/重处理) + 1 (重复过滤) + 2 (规则过滤)`)).toBeInTheDocument();
  });

  it("opens the task detail modal from the initial focus task id", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={buildMonitorSnapshot().runningTasks}
        recentTasks={buildMonitorSnapshot().recentTasks}
        initialFocusTaskId="task-1"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("默认抓取任务")).toBeInTheDocument();
    expect(dialog.querySelector(".overflow-y-auto.p-6")).toBeTruthy();
    expect(within(dialog).queryByText("AI 调用")).not.toBeInTheDocument();
    expect(within(dialog).getByText("信息抓取")).toBeInTheDocument();
    expect(within(dialog).queryByText("内容处理")).not.toBeInTheDocument();
    expect(within(dialog).getAllByText(/处理 2\/10 条/).length).toBeGreaterThan(0);
    expect(within(dialog).getByText("耗时 8.0s")).toBeInTheDocument();
    expect(within(dialog).queryByText(/· 进行中/)).not.toBeInTheDocument();
    expect(within(dialog).getAllByText("规则过滤").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("条目理解", { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    expect(within(dialog).getByText("归组决策", { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    expect(within(dialog).getByText("聚合合并", { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    expect(within(dialog).getByText("聚合收尾", { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    expect(within(dialog).queryByText(/· 模型 gpt-4\.1-mini/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText("进度")).not.toBeInTheDocument();
    expect(within(dialog).getByText("摘要")).toBeInTheDocument();
    expect(within(dialog).queryByText("AI 用量")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("协议")).not.toBeInTheDocument();
    expect(within(dialog).getByText("1.2k")).toBeInTheDocument();
    expect(within(dialog).getByText("缓存 tokens")).toBeInTheDocument();
    expect(within(dialog).getByText("120")).toBeInTheDocument();
    const cachedUsageRow = within(dialog).getByRole("row", { name: /聚合匹配/ });
    expect(within(cachedUsageRow).getByText("0")).toBeInTheDocument();
    expect(within(dialog).queryByText("未提供")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("（部分）")).not.toBeInTheDocument();
    expect(within(dialog).getByText("300")).toBeInTheDocument();
    expect(within(dialog).getByText("1.5k")).toBeInTheDocument();
    expect(
      within(dialog).getByText("7/10 已精确分类 = 1 (最终新增) + 2 (AI 过滤) + 1 (更新/重处理) + 1 (重复过滤) + 2 (规则过滤)"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/抓取 1 个源 · 10 篇内容 · 正文补抓 2 篇/)).toBeInTheDocument();
    expect(within(dialog).getByText(/规则过滤 2 · 复用 1/)).toBeInTheDocument();
    expect(within(dialog).getByText(/摘要 5\/1 · 分析 4\/0 · 拆分 1\/0 · 子事件 12 · 过滤 2 · 更新\/重处理 1/)).toBeInTheDocument();
    expect(within(dialog).getByText(/指纹命中 1 · 本地直连 2 · AI归组 1 · 跳过 0 · 新建 1/)).toBeInTheDocument();
    expect(within(dialog).getByText(/候选 12\/18 · Dirty 5 · Hash跳过 4 · AI返回 2 · 移动 6 · 失败 1 · 已合并 · 合并后 9 组/)).toBeInTheDocument();
    expect(within(dialog).getByText("摘要完成 1 · 摘要失败 0")).toBeInTheDocument();
    expect(within(dialog).queryByText(/参与重算|完成更新|摘要尝试|已删除/)).not.toBeInTheDocument();
  });

  it("hides token details from timeline nodes while keeping summary usage", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "stage-timing-token-hidden",
      kind: "precompute" as const,
      status: "succeeded" as const,
      taskTimeline: [],
      stageTimings: [{
        key: "entity_alias_check",
        label: "实体别名判定",
        startedAt: "2026-04-21T00:00:00.000Z",
        finishedAt: "2026-04-21T00:00:01.000Z",
        durationMs: 1_000,
        status: "succeeded" as const,
        detail: "AI 调用 1 次 · 别名候选 8",
      }],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("实体别名判定")).toBeInTheDocument();
    expect(within(dialog).getByText("AI 调用 1 次 · 别名候选 8")).toBeInTheDocument();
    expect(within(dialog).queryByText(/输入 595 tokens/)).not.toBeInTheDocument();
  });

  it("keeps finished ingestion summaries closed when reused items include filtered records", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[
          {
            ...buildMonitorSnapshot().runningTasks[0],
            id: "task-production-regression",
            status: "succeeded",
            progressCurrent: 74,
            progressTotal: 91,
            progressLabel: "已处理 74/91 条内容，来自 113 个源，失败 0 项，正文补抓 18 篇",
            itemsAdded: 10,
            fullTextFetchedCount: 18,
            startedAt: "2026-06-19T09:00:00.909Z",
            finishedAt: "2026-06-19T09:21:21.854Z",
            taskTimeline: [
              {
                key: "source_fetch",
                label: "信息抓取",
                status: "succeeded",
                startedAt: "2026-06-19T09:00:00.950Z",
                finishedAt: "2026-06-19T09:02:15.358Z",
                durationMs: 134_408,
                metrics: [
                  { label: "抓取源", value: 113 },
                  { label: "抓取内容", value: 91 },
                  { label: "正文补抓", value: 18 },
                ],
              },
              {
                key: "rule_filter",
                label: "规则过滤",
                status: "succeeded",
                startedAt: "2026-06-19T09:02:15.456Z",
                finishedAt: "2026-06-19T09:17:06.032Z",
                durationMs: 890_576,
                metrics: [
                  { label: "命中规则过滤", value: 0 },
                  { label: "复用已有处理", value: 57 },
                ],
              },
              {
                key: "item_understanding",
                label: "内容分析",
                status: "succeeded",
                startedAt: "2026-06-19T09:02:15.456Z",
                finishedAt: "2026-06-19T09:17:06.032Z",
                durationMs: 890_576,
                metrics: [
                  { label: "完成", value: 34 },
                  { label: "过滤", value: 5 },
                  { label: "更新/重处理", value: 19 },
                ],
              },
            ],
          },
        ]}
        initialFocusTaskId="task-production-regression"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(
      within(dialog).getByText("91 = 10 (最终新增) + 5 (AI 过滤) + 19 (更新/重处理) + 57 (重复过滤)"),
    ).toBeInTheDocument();
  });

  it("separates source fetch failures from the content processing summary", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[
          {
            ...buildMonitorSnapshot().runningTasks[0],
            id: "task-source-failure-regression",
            status: "partial",
            progressCurrent: 43,
            progressTotal: 55,
            progressLabel: "已处理 43/55 条内容，来自 113 个源，失败 3 项，正文补抓 7 篇",
            itemsAdded: 5,
            fullTextFetchedCount: 7,
            errorSummary: "TLTD: RSS fetch failed with status 502 | AI Breakfast: RSS fetch failed with status 502 | AI Valley: RSS fetch failed with status 502",
            startedAt: "2026-06-19T12:00:00.684Z",
            finishedAt: "2026-06-19T12:12:10.000Z",
            taskTimeline: [
              {
                key: "source_fetch",
                label: "信息抓取",
                status: "succeeded",
                startedAt: "2026-06-19T12:00:00.711Z",
                finishedAt: "2026-06-19T12:05:05.867Z",
                durationMs: 305_156,
                metrics: [
                  { label: "抓取源", value: 113 },
                  { label: "抓取内容", value: 55 },
                  { label: "正文补抓", value: 7 },
                ],
              },
              {
                key: "rule_filter",
                label: "规则过滤",
                status: "succeeded",
                startedAt: "2026-06-19T12:05:05.919Z",
                finishedAt: "2026-06-19T12:08:03.750Z",
                durationMs: 177_831,
                metrics: [
                  { label: "命中规则过滤", value: 0 },
                  { label: "复用已有处理", value: 36 },
                ],
              },
              {
                key: "item_understanding",
                label: "内容分析",
                status: "succeeded",
                startedAt: "2026-06-19T12:05:05.919Z",
                finishedAt: "2026-06-19T12:08:03.750Z",
                durationMs: 177_831,
                metrics: [
                  { label: "完成", value: 19 },
                  { label: "过滤", value: 0 },
                ],
              },
            ],
          },
        ]}
        initialFocusTaskId="task-source-failure-regression"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(
      within(dialog).getByText("41/55 已精确分类 = 5 (最终新增) + 0 (AI 过滤) + 更新/重处理暂无精确数据 + 36 (重复过滤)；源抓取失败 3 个"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/抓取 113 个源 · 失败 3 个源 · 55 篇内容 · 正文补抓 7 篇/),
    ).toBeInTheDocument();
  });

  it("keeps explicit content failures when source failures are also present", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[
          {
            ...buildMonitorSnapshot().runningTasks[0],
            id: "task-mixed-failures",
            status: "partial",
            progressCurrent: 55,
            progressTotal: 55,
            progressLabel: "已处理 55/55 条内容，来自 113 个源，内容失败 2 项，源失败 3 个，正文补抓 7 篇",
            itemsAdded: 5,
            fullTextFetchedCount: 7,
            errorSummary: "TLTD: RSS fetch failed with status 502 | AI Breakfast: RSS fetch failed with status 502 | AI Valley: RSS fetch failed with status 502",
            startedAt: "2026-06-19T12:00:00.684Z",
            finishedAt: "2026-06-19T12:12:10.000Z",
            taskTimeline: [
              {
                key: "source_fetch",
                label: "信息抓取",
                status: "partial",
                startedAt: "2026-06-19T12:00:00.711Z",
                finishedAt: "2026-06-19T12:05:05.867Z",
                durationMs: 305_156,
                metrics: [
                  { label: "抓取源", value: 113 },
                  { label: "失败源", value: 3 },
                  { label: "抓取内容", value: 55 },
                  { label: "正文补抓", value: 7 },
                ],
              },
              {
                key: "rule_filter",
                label: "规则过滤",
                status: "succeeded",
                startedAt: "2026-06-19T12:05:05.919Z",
                finishedAt: "2026-06-19T12:08:03.750Z",
                durationMs: 177_831,
                metrics: [
                  { label: "命中规则过滤", value: 0 },
                  { label: "复用已有处理", value: 36 },
                ],
              },
              {
                key: "item_understanding",
                label: "内容分析",
                status: "partial",
                startedAt: "2026-06-19T12:05:05.919Z",
                finishedAt: "2026-06-19T12:08:03.750Z",
                durationMs: 177_831,
                metrics: [
                  { label: "过滤", value: 0 },
                  { label: "更新/重处理", value: 12 },
                ],
              },
            ],
          },
        ]}
        initialFocusTaskId="task-mixed-failures"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(
      within(dialog).getByText("55 = 5 (最终新增) + 0 (AI 过滤) + 12 (更新/重处理) + 36 (重复过滤) + 2 (处理失败)；源抓取失败 3 个"),
    ).toBeInTheDocument();
  });

  it("shows item or cluster title in regeneration task details", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[
          {
            ...buildMonitorSnapshot().runningTasks[0],
            id: "task-item",
            kind: "item_regenerate_summary",
            label: "重生成摘要",
            entityId: "item-1",
            entityTitle: "单条新闻标题",
            status: "succeeded",
            startedAt: "2026-04-21T00:00:00.000Z",
            finishedAt: "2026-04-21T00:00:10.000Z",
          },
        ]}
        initialFocusTaskId="task-item"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("条目标题:")).toBeInTheDocument();
    expect(within(dialog).getByText("单条新闻标题")).toBeInTheDocument();
  });

  it("shows reanalysis result in the completed task detail node", async () => {
    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[
          {
            ...buildMonitorSnapshot().runningTasks[0],
            id: "task-reanalyze-result",
            kind: "item_reanalyze",
            label: "重新 AI 判定",
            entityId: "item-1",
            entityTitle: "单条新闻标题",
            status: "succeeded",
            progressLabel: "已完成重新 AI 判定（聚合 · 子事件 2 · 处理成功）",
            startedAt: "2026-04-21T00:00:00.000Z",
            finishedAt: "2026-04-21T00:00:10.000Z",
            stageTimings: [],
            taskTimeline: [],
          },
        ]}
        initialFocusTaskId="task-reanalyze-result"
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("已成功")).toBeInTheDocument();
    expect(
      within(dialog).getByText("已完成重新 AI 判定（聚合 · 子事件 2 · 处理成功）"),
    ).toBeInTheDocument();
  });

  it("lists current and historical task kinds in the type filter and filters cleanup tasks precisely", async () => {
    const user = userEvent.setup();
    const baseTask = buildMonitorSnapshot().runningTasks[0];
    const recentTasks: BackgroundTaskMonitorSnapshot["recentTasks"] = [
      { ...baseTask, id: "task-ingestion", kind: "ingestion", label: "默认抓取任务", status: "succeeded" },
      { ...baseTask, id: "task-generic-precompute", kind: "precompute", label: "预计算", status: "succeeded" },
      { ...baseTask, id: "task-reanalyze", kind: "item_reanalyze", label: "内容重分析", status: "succeeded" },
      { ...baseTask, id: "task-summary", kind: "item_regenerate_summary", label: "摘要重生成", status: "succeeded" },
      { ...baseTask, id: "task-translation", kind: "item_regenerate_translation", label: "译文重生成", status: "succeeded" },
      { ...baseTask, id: "task-cluster", kind: "cluster_regenerate_summary", label: "聚合摘要重生成", status: "succeeded" },
      { ...baseTask, id: "task-precompute", kind: "cluster_merge_precompute_clean_pairs", label: "旧版聚合合并缓存预计算", status: "succeeded" },
      { ...baseTask, id: "task-daily", kind: "daily_report_generate", label: "AI 日报生成", status: "succeeded" },
      { ...baseTask, id: "task-cleanup", kind: "item_cleanup", label: "清理历史文章", status: "succeeded" },
      { ...baseTask, id: "task-old-reparse", kind: "item_reparse_aggregations", label: "旧版聚合内容重拆", status: "succeeded" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            ...buildMonitorSnapshot(),
            runningTasks: [],
            recentTasks,
            recentTotal: recentTasks.length,
          }),
        ),
      ),
    );

    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={recentTasks}
      />,
    );

    const kindSelect = screen.getByLabelText("任务类型") as HTMLSelectElement;
    expect(Array.from(kindSelect.options).map((option) => option.textContent)).toEqual([
      "全部",
      "抓取任务",
      "预计算",
      "内容重分析",
      "抓取失败补偿",
      "摘要重生成",
      "译文重生成",
      "聚合摘要重生成",
      "旧版聚合合并缓存预计算",
      "AI 日报生成",
      "文章自动清理",
      "旧版聚合内容重拆",
    ]);

    expect(within(await screen.findByRole("table")).getAllByText("旧版聚合合并缓存预计算")).toHaveLength(2);

    await user.selectOptions(kindSelect, "item_cleanup");

    expect(screen.getByText("清理历史文章")).toBeInTheDocument();
    expect(screen.getAllByText("文章自动清理")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /默认抓取任务/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /内容重分析/ })).not.toBeInTheDocument();
  });

  it("keeps current pagination when opening a task detail route", async () => {
    const user = userEvent.setup();
    const onDetailRouteChange = vi.fn();
    const recentTasks = Array.from({ length: 12 }, (_, index) => ({
      ...buildMonitorSnapshot().runningTasks[0],
      id: `task-${index + 1}`,
      status: "succeeded" as const,
      startedAt: "2026-04-21T00:00:00.000Z",
      finishedAt: "2026-04-21T00:00:10.000Z",
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            ...buildMonitorSnapshot(),
            runningTasks: [],
            recentTasks,
            recentTotal: recentTasks.length,
          }),
        ),
      ),
    );

    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={recentTasks}
        initialPage={2}
        initialPageSize={10}
        onDetailRouteChange={onDetailRouteChange}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /默认抓取任务\s+#task-11/ }));

    expect(onDetailRouteChange).toHaveBeenLastCalledWith("task-11", {
      page: 2,
      pageSize: 10,
    });
  });

  it("issues a single monitor request on mount and exactly one per filter change", async () => {
    const user = userEvent.setup();
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "task-single-request",
      label: "默认抓取任务",
      status: "succeeded" as const,
    };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () => Promise.resolve(new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: [task],
        recentTotal: 1,
        page: 1,
        pageSize: 10,
      }))),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    expect(await screen.findByText("默认抓取任务")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await user.selectOptions(screen.getByLabelText("状态"), "failed");

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/monitor?page=1&pageSize=10&status=failed",
      expect.objectContaining({ signal: expect.anything() }),
    );

    // 筛选结果落盘后不应再触发重复请求
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops a stale monitor response that resolves after a newer page request", async () => {
    const user = userEvent.setup();
    const baseTask = buildMonitorSnapshot().runningTasks[0];
    const buildPageTasks = (prefix: string, marker: number) =>
      Array.from({ length: 10 }, (_, index) => ({
        ...baseTask,
        id: `${prefix}-task-${index + 1}`,
        label: `${prefix}任务 ${index + 1}`,
        status: "succeeded" as const,
        startedAt: `2026-04-${String(21 - marker).padStart(2, "0")}T00:00:00.000Z`,
        finishedAt: `2026-04-${String(21 - marker).padStart(2, "0")}T00:00:10.000Z`,
      }));
    const pendingResponses: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () => new Promise<Response>((resolve) => {
        pendingResponses.push(resolve);
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const buildPayload = (prefix: string, marker: number) => new Response(JSON.stringify({
      ...buildMonitorSnapshot(),
      runningTasks: [],
      recentTasks: buildPageTasks(prefix, marker),
      recentTotal: 30,
      page: marker,
      pageSize: 10,
    }));

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    expect(pendingResponses).toHaveLength(1);
    pendingResponses[0](buildPayload("第一页", 1));
    expect(await screen.findByText("第一页任务 1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(pendingResponses).toHaveLength(2));

    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(pendingResponses).toHaveLength(3));

    // 第三页先返回并落地
    pendingResponses[2](buildPayload("第三页", 3));
    expect(await screen.findByText("第三页任务 1")).toBeInTheDocument();

    // 第二页响应迟到：不得覆盖已落地的第三页
    pendingResponses[1](buildPayload("第二页", 2));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.getByText("第三页任务 1")).toBeInTheDocument();
    expect(screen.queryByText("第二页任务 1")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retrieves a deep-link task by id when it is outside the bounded running collection and current page", async () => {
    const deepLinkTask = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "deep-link-task",
      label: "深链积压任务",
      status: "queued" as const,
      isDetailLoaded: true,
    };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/api/admin/monitor/tasks/deep-link-task")) {
        return Promise.resolve(new Response(JSON.stringify({ task: deepLinkTask })));
      }
      return Promise.resolve(new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: [],
        recentTotal: 0,
        page: 1,
        pageSize: 10,
      })));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[]} initialFocusTaskId="deep-link-task" />,
    );

    // 快照集合不含该任务：详情按单个 ID 回查并打开。
    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("深链积压任务")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/monitor/tasks/deep-link-task");

    // 列表刷新后集合仍不含该任务：回查不重复发起。
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/monitor?page=1&pageSize=10",
        expect.objectContaining({ signal: expect.anything() }),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/tasks/deep-link-task")),
    ).toHaveLength(1);
  });

  it("keeps a selected task open across page changes while showing the new page rows", async () => {
    const user = userEvent.setup();
    const baseTask = buildMonitorSnapshot().runningTasks[0];
    const pageOneTasks = Array.from({ length: 10 }, (_, index) => ({
      ...baseTask,
      id: `page-1-task-${index + 1}`,
      label: `第一页任务 ${index + 1}`,
      status: "succeeded" as const,
    }));
    const pageTwoTasks = Array.from({ length: 10 }, (_, index) => ({
      ...baseTask,
      id: `page-2-task-${index + 1}`,
      label: `第二页任务 ${index + 1}`,
      status: "failed" as const,
    }));
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(String(input), "http://localhost");
      const requestedPage = Number(url.searchParams.get("page")) || 1;
      const tasks = requestedPage === 2 ? pageTwoTasks : pageOneTasks;
      return Promise.resolve(new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: tasks,
        recentTotal: 20,
        page: requestedPage,
        pageSize: 10,
      })));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    await user.click(await screen.findByRole("button", { name: /第一页任务 3/ }));
    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText(/page-1-task-3/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "下一页" }));

    // 新页落地后：跨页已选任务详情保持打开，行内容切换为新页。
    expect(await screen.findByText("第二页任务 1")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "任务详情" })).toBeInTheDocument();
    expect(within(screen.getByRole("dialog", { name: "任务详情" })).getByText(/page-1-task-3/)).toBeInTheDocument();
  });

  it("shows the empty state when the monitor snapshot has no tasks", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: [],
        recentTotal: 0,
        page: 1,
        pageSize: 10,
      }))));
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    expect(await screen.findByText("暂无任务")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("survives an unauthorized monitor payload with an error toast and stays on the empty state", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })));
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    expect(await screen.findByText("Unauthorized")).toBeInTheDocument();
    expect(await screen.findByText("暂无任务")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders the next page returned by the monitor API without carrying running tasks into every page", async () => {
    const user = userEvent.setup();
    const baseTask = buildMonitorSnapshot().runningTasks[0];
    const pageOneTasks = Array.from({ length: 10 }, (_, index) => ({
      ...baseTask,
      id: `page-1-task-${index + 1}`,
      label: `第一页任务 ${index + 1}`,
      status: "succeeded" as const,
      startedAt: "2026-04-21T00:00:00.000Z",
      finishedAt: "2026-04-21T00:00:10.000Z",
    }));
    const pageTwoTasks = [
      {
        ...baseTask,
        id: "page-2-task-1",
        label: "第二页任务 1",
        status: "succeeded" as const,
        startedAt: "2026-04-20T00:00:00.000Z",
        finishedAt: "2026-04-20T00:00:10.000Z",
      },
      {
        ...baseTask,
        id: "page-2-task-2",
        label: "第二页任务 2",
        status: "succeeded" as const,
        startedAt: "2026-04-20T00:00:00.000Z",
        finishedAt: "2026-04-20T00:00:10.000Z",
      },
    ];
    const runningTask = {
      ...baseTask,
      id: "running-task",
      label: "运行中但不属于当前页",
      status: "running" as const,
    };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(String(input), "http://localhost");
      const requestedPage = Number(url.searchParams.get("page")) || 1;

      return Promise.resolve(
        new Response(
          JSON.stringify({
            ...buildMonitorSnapshot(),
            runningTasks: [runningTask],
            recentTasks: requestedPage === 2 ? pageTwoTasks : pageOneTasks,
            recentTotal: 12,
            page: requestedPage,
            pageSize: 10,
          }),
        ),
      );
    });

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[]} />);

    expect(await screen.findByText("第一页任务 1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一页" }));

    expect(await screen.findByText("第二页任务 1")).toBeInTheDocument();
    expect(screen.getByText("第二页任务 2")).toBeInTheDocument();
    expect(screen.queryByText("第一页任务 1")).not.toBeInTheDocument();
    expect(screen.queryByText("运行中但不属于当前页")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/monitor?page=2&pageSize=10",
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("refreshes task progress from the task detail modal", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...buildMonitorSnapshot(),
          runningTasks: [
            {
              ...buildMonitorSnapshot().runningTasks[0],
              progressCurrent: 4,
              progressLabel: "已处理 4/10 条内容，来自 1 个源，失败 0 项，正文补抓 3 篇",
              itemsAdded: 3,
              fullTextFetchedCount: 3,
              taskTimeline: [
                {
                  key: "source_fetch",
                  label: "信息抓取",
                  status: "succeeded",
                  startedAt: "2026-04-21T00:00:00.000Z",
                  finishedAt: "2026-04-21T00:00:08.000Z",
                  durationMs: 8_000,
                  metrics: [
                    { label: "抓取源", value: 1 },
                    { label: "抓取内容", value: 10 },
                    { label: "正文补抓", value: 3 },
                  ],
                },
                {
                  key: "rule_filter",
                  label: "规则过滤",
                  status: "running",
                  startedAt: "2026-04-21T00:00:08.000Z",
                  finishedAt: null,
                  durationMs: null,
                  metrics: [
                    { label: "命中黑名单", value: 2 },
                    { label: "复用已有处理", value: 1 },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={buildMonitorSnapshot().runningTasks}
        recentTasks={buildMonitorSnapshot().recentTasks}
        initialFocusTaskId="task-1"
      />,
    );

    await screen.findByRole("dialog", { name: "任务详情" });
    await user.click(screen.getByTitle("刷新进度"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/admin/monitor?page="),
        expect.objectContaining({ signal: expect.anything() }),
      );
    });

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(
      await within(dialog).findByText(/抓取 1 个源 · 10 篇内容 · 正文补抓 3 篇/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/规则过滤 2 · 复用 1/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("6/10 已精确分类 = 3 (最终新增) + 0 (AI 过滤) + 更新/重处理暂无精确数据 + 1 (重复过滤) + 2 (规则过滤)"),
    ).toBeInTheDocument();
  });

  it("opens daily report recovery choices and submits the selected stage", async () => {
    const user = userEvent.setup();
    const dailyReportTask = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-failed",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成 2026-04-21",
      entityId: "2026-04-21",
      status: "succeeded" as const,
      startedAt: "2026-04-21T00:00:00.000Z",
      finishedAt: "2026-04-21T00:02:00.000Z",
      errorSummary: null,
      pipelineCheckpoint: {
        version: 1 as const,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "validate",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write"],
        inputHash: "input",
        templateSignature: "template",
        candidateSnapshotHash: "candidates",
        resumeEligible: true,
        assessmentBatches: [{ index: 0, candidateIds: [1], status: "succeeded" as const, attempt: 1 }],
        ledger: { schemaVersion: 1 },
        planningCandidateBriefs: [{ candidateId: 1 }],
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "旧草稿", blocks: [] },
        violations: [{ code: "draft_topic_missing", stage: "draft" as const, message: "缺少主题" }],
      },
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: [dailyReportTask],
        recentTotal: 1,
      })),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[dailyReportTask]} />,
    );

    await screen.findByText("AI 日报生成 2026-04-21");
    await user.click(screen.getByTitle("重新生成"));
    const dialog = await screen.findByRole("dialog", { name: "选择日报重试方式" });
    const recoverySelect = within(dialog).getByLabelText("日报重试方式");
    expect(recoverySelect).toHaveValue("write");
    expect(within(dialog).getByRole("option", { name: "全部重试" })).toBeInTheDocument();
    expect(within(dialog).getByRole("option", { name: "从 写作 继续" })).toBeInTheDocument();
    expect(within(dialog).queryByText("从 REPAIR 继续")).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/推荐/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/当前 checkpoint/)).not.toBeInTheDocument();

    await user.selectOptions(recoverySelect, "write");
    await user.click(within(dialog).getByRole("button", { name: "确认重试" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/monitor/tasks/daily-report-failed/retrigger",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ retryFrom: "write" }),
        }),
      );
    });
  });

  it("offers REVIEW recovery for an unavailable reviewer", async () => {
    const user = userEvent.setup();
    const dailyReportTask = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-review-unavailable",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成 2026-04-21",
      entityId: "2026-04-21",
      status: "partial" as const,
      pipelineCheckpoint: {
        version: 1 as const,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "review",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate", "review"],
        inputHash: "input",
        templateSignature: "template",
        candidateSnapshotHash: "candidates",
        resumeEligible: false,
        reviewStatus: "unavailable" as const,
        reviewAttempts: 1,
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "草稿", blocks: [] },
      },
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        ...buildMonitorSnapshot(),
        runningTasks: [],
        recentTasks: [dailyReportTask],
        recentTotal: 1,
      })),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<TaskMonitorPanel runningTasks={[]} recentTasks={[dailyReportTask]} />);

    await screen.findByText("AI 日报生成 2026-04-21");
    await user.click(screen.getByTitle("重新生成"));
    const dialog = await screen.findByRole("dialog", { name: "选择日报重试方式" });
    const recoverySelect = within(dialog).getByLabelText("日报重试方式");

    expect(recoverySelect).toHaveValue("review");
    expect(within(dialog).getByRole("option", { name: "从 审核 继续" })).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "确认重试" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/monitor/tasks/daily-report-review-unavailable/retrigger",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ retryFrom: "review" }),
        }),
      );
    });
  });

  it("shows dedicated Review metrics in the daily report timeline", async () => {
    const baseTask = buildMonitorSnapshot().runningTasks[0];
    const reviewTask: BackgroundTaskMonitorSnapshot["recentTasks"][number] = {
      ...baseTask,
      id: "daily-report-review-detail",
      kind: "daily_report_generate",
      label: "AI 日报生成",
      entityId: "2026-08-20",
      status: "partial",
      progressLabel: "已生成草稿（审核未通过）",
      taskTimeline: [
        {
          key: "daily_report_review",
          label: "审核",
          status: "partial",
          startedAt: "2026-08-20T08:00:00.000Z",
          finishedAt: "2026-08-20T08:00:03.000Z",
          durationMs: 3_000,
          metrics: [
            { label: "审核次数", value: 2 },
            { label: "审核调用重试", value: 1 },
            { label: "审核阻断发布", value: 1 },
          ],
        },
      ],
    };

    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[reviewTask]}
        initialFocusTaskId={reviewTask.id}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("审核 2 次 · 调用重试 1 次 · 已阻断自动发布")).toBeInTheDocument();
  });

  it("keeps Mastra lifecycle details out of the timeline and shows model names", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "mastra-timeline-core-only",
      status: "succeeded" as const,
      progressLabel: "步骤 ingestion-cluster_finalize：已完成",
      startedAt: "2026-04-21T00:00:00.000Z",
      finishedAt: "2026-04-21T00:00:10.000Z",
      aiCallBreakdown: [{
        key: "item_understanding" as const,
        label: "条目理解",
        actual: 1,
        estimated: 1,
        modelNames: ["test-model"],
      }],
      stageTimings: [],
      taskTimeline: [{
        key: "source_fetch" as const,
        label: "信息抓取",
        status: "succeeded" as const,
        startedAt: "2026-04-21T00:00:00.000Z",
        finishedAt: "2026-04-21T00:00:04.000Z",
        durationMs: 4_000,
        metrics: [{ label: "抓取源", value: 2 }, { label: "抓取内容", value: 7 }],
      }],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("信息抓取")).toBeInTheDocument();
    expect(within(dialog).getByText("test-model")).toBeInTheDocument();
    expect(within(dialog).queryByText(/步骤 ingestion-cluster_finalize/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText("开始")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("已完成", { selector: ".text-sm.font-medium" })).not.toBeInTheDocument();
  });

  it("localizes Mastra daily report stage labels when only stage timings exist", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-stage-labels",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成",
      status: "succeeded" as const,
      progressLabel: "日报生成完成",
      taskTimeline: [],
      stageTimings: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate", "repair", "review", "persist_publish"].map((key) => ({
        key,
        label: key,
        startedAt: "2026-04-21T00:00:00.000Z",
        finishedAt: "2026-04-21T00:00:02.000Z",
        durationMs: 2_000,
        status: "succeeded" as const,
      })),
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    for (const title of ["准备候选", "评估", "准备规划输入", "规划", "写作", "审核", "持久化/发布"]) {
      expect(within(dialog).getByText(title, { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    }
    expect(within(dialog).getAllByText("规划", { selector: ".text-sm.font-medium" })).toHaveLength(1);
    expect(within(dialog).getAllByText("写作", { selector: ".text-sm.font-medium" })).toHaveLength(1);
    for (const rawStage of ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate", "repair", "review", "persist_publish"]) {
      expect(within(dialog).queryByText(rawStage, { selector: ".text-sm.font-medium" })).not.toBeInTheDocument();
    }
    expect(within(dialog).queryByText("AI 日报生成", { selector: ".text-sm.font-medium" })).not.toBeInTheDocument();
  });

  it("collapses simple single-AI-call tasks into one processing node", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "task-reanalyze-collapse",
      kind: "item_reanalyze" as const,
      label: "重新 AI 判定",
      status: "succeeded" as const,
      startedAt: "2026-04-21T00:00:00.000Z",
      finishedAt: "2026-04-21T00:00:22.000Z",
      taskTimeline: [],
      stageTimings: [
        {
          key: "read",
          label: "读取数据",
          startedAt: "2026-04-21T00:00:00.000Z",
          finishedAt: "2026-04-21T00:00:00.009Z",
          durationMs: 9,
          status: "succeeded" as const,
        },
        {
          key: "ai_call",
          label: "AI 分析",
          startedAt: "2026-04-21T00:00:00.009Z",
          finishedAt: "2026-04-21T00:00:21.309Z",
          durationMs: 21_300,
          status: "succeeded" as const,
          detail: "AI 调用 1 次",
        },
        {
          key: "validate",
          label: "结果校验",
          startedAt: "2026-04-21T00:00:21.309Z",
          finishedAt: "2026-04-21T00:00:21.314Z",
          durationMs: 5,
          status: "succeeded" as const,
        },
        {
          key: "writeback",
          label: "结果写回",
          startedAt: "2026-04-21T00:00:21.314Z",
          finishedAt: "2026-04-21T00:00:21.343Z",
          durationMs: 29,
          status: "succeeded" as const,
          detail: "重判定：聚合 · 拆分 2 个子事件 · 已写回",
        },
      ],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("处理", { selector: ".text-sm.font-medium" })).toBeInTheDocument();
    expect(within(dialog).queryByText("读取数据", { selector: ".text-sm.font-medium" })).not.toBeInTheDocument();
    expect(within(dialog).queryByText("结果校验", { selector: ".text-sm.font-medium" })).not.toBeInTheDocument();
    expect(
      within(dialog).getByText("AI 调用 1 次 · 重判定：聚合 · 拆分 2 个子事件 · 已写回"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("耗时 21.3s")).toBeInTheDocument();
  });

  it("shows selected item count instead of a generic completion note for daily report persist", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-persist-count",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成",
      status: "succeeded" as const,
      taskTimeline: [
        {
          key: "daily_report_persist_publish" as const,
          label: "持久化/发布",
          status: "succeeded" as const,
          startedAt: "2026-04-21T00:00:00.000Z",
          finishedAt: "2026-04-21T00:00:02.000Z",
          durationMs: 2_000,
          metrics: [{ label: "入选数", value: 12 }],
        },
      ],
      stageTimings: [],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("入选 12 条")).toBeInTheDocument();
    expect(within(dialog).queryByText("持久化/发布完成")).not.toBeInTheDocument();
  });

  it("sums per-stage AI call counts into one segment in the merged node", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "task-reanalyze-ai-sum",
      kind: "item_reanalyze" as const,
      label: "重新 AI 判定",
      status: "succeeded" as const,
      taskTimeline: [],
      stageTimings: [
        {
          key: "ai_call",
          label: "AI 分析",
          startedAt: "2026-04-21T00:00:00.000Z",
          finishedAt: "2026-04-21T00:00:01.000Z",
          durationMs: 1_000,
          status: "succeeded" as const,
          detail: "AI 调用 1 次",
        },
        {
          key: "writeback",
          label: "结果写回",
          startedAt: "2026-04-21T00:00:01.000Z",
          finishedAt: "2026-04-21T00:00:02.000Z",
          durationMs: 1_000,
          status: "succeeded" as const,
          detail: "AI 调用 2 次 · 重判定：聚合 · 拆分 2 个子事件 · 已写回",
        },
      ],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(
      within(dialog).getByText("AI 调用 3 次 · 重判定：聚合 · 拆分 2 个子事件 · 已写回"),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/AI 调用 1 次 · AI 调用 2 次/)).not.toBeInTheDocument();
  });

  it("hides pipeline progress labels and restores checkpoint metrics for failed daily reports", async () => {
    const task = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-plan-shortage",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成 2026-09-23 (重新触发)",
      status: "failed" as const,
      progressLabel: "日报阶段：plan",
      errorSummary: "[business] PLAN 校验失败。可规划候选仅 2 条，无法满足必需栏目最少 5 条，任务不能发布。",
      taskTimeline: [],
      pipelineCheckpoint: {
        version: 1 as const,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "plan",
        completedStages: ["prepare", "assess", "merge"],
        inputHash: "input",
        templateSignature: "template",
        candidateSnapshotHash: "hash",
        resumeEligible: false,
        candidateSnapshot: [
          { id: 1, title: "候选一" },
          { id: 2, title: "候选二" },
        ],
        assessmentBatches: [{ index: 0, candidateIds: [1, 2], status: "succeeded" as const, attempt: 1 }],
        planningCandidateBriefs: [{ candidateId: 1 }, { candidateId: 2 }],
        reviewStatus: "unavailable" as const,
        reviewAttempts: 1,
        draft: {
          headline: "测试草稿",
          blocks: [
            { type: "section", items: [{ title: "a" }, { title: "b" }] },
            { type: "text", text: "结语" },
          ],
        },
      },
      stageTimings: [
        {
          key: "prepare",
          label: "prepare",
          startedAt: "2026-09-23T17:11:53.000Z",
          finishedAt: "2026-09-23T17:11:53.067Z",
          durationMs: 67,
          status: "succeeded" as const,
        },
        {
          key: "merge",
          label: "merge",
          startedAt: "2026-09-23T17:11:55.000Z",
          finishedAt: "2026-09-23T17:11:55.194Z",
          durationMs: 194,
          status: "succeeded" as const,
        },
        {
          key: "review",
          label: "review",
          startedAt: "2026-09-23T17:12:00.000Z",
          finishedAt: "2026-09-23T17:12:26.000Z",
          durationMs: 26_000,
          status: "succeeded" as const,
        },
        {
          key: "persist_publish",
          label: "persist_publish",
          startedAt: "2026-09-23T17:12:26.000Z",
          finishedAt: "2026-09-23T17:12:27.000Z",
          durationMs: 1_000,
          status: "succeeded" as const,
        },
      ],
    };

    renderWithProviders(
      <TaskMonitorPanel runningTasks={[]} recentTasks={[task]} initialFocusTaskId={task.id} />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).queryByText("日报阶段：plan")).not.toBeInTheDocument();
    expect(within(dialog).getByText("候选快照 2")).toBeInTheDocument();
    expect(within(dialog).getByText("准备 2 个候选供全局规划")).toBeInTheDocument();
    expect(within(dialog).getByText("审核 1 次 · 调用重试 0 次 · 已阻断自动发布")).toBeInTheDocument();
    expect(within(dialog).getByText("入选 2 条")).toBeInTheDocument();
  });

  it("shows the review retry failure reason for historical daily report tasks", async () => {
    const dailyReportTask = {
      ...buildMonitorSnapshot().runningTasks[0],
      id: "daily-report-review-retry-failed",
      kind: "daily_report_generate" as const,
      label: "AI 日报生成 2026-08-27",
      entityId: "2026-08-27",
      status: "partial" as const,
      errorSummary: null,
      pipelineCheckpoint: {
        version: 1 as const,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "review",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate", "review"],
        inputHash: "input",
        templateSignature: "template",
        candidateSnapshotHash: "candidates",
        resumeEligible: false,
        reviewStatus: "unavailable" as const,
        reviewAttempts: 1,
        reviewRetryStage: "plan" as const,
        reviewAudit: {
          retryError: "Review 触发的 WRITE 重试未通过校验：安全与风险缺少必填要点 建议。",
        },
      },
    };

    renderWithProviders(
      <TaskMonitorPanel
        runningTasks={[]}
        recentTasks={[dailyReportTask]}
        initialFocusTaskId={dailyReportTask.id}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("错误信息")).toBeInTheDocument();
    expect(within(dialog).getByText("审核触发的 WRITE 重试未通过校验：安全与风险缺少必填要点 建议。")).toBeInTheDocument();
  });
});
