import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AdminSettingsSnapshot } from "@/lib/settings/types";

const {
  openMock,
  pathnameMock,
  searchParamsState,
} = vi.hoisted(() => ({
  openMock: vi.fn(),
  pathnameMock: "/admin",
  searchParamsState: {
    value: "",
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameMock,
  useSearchParams: () => new URLSearchParams(searchParamsState.value),
}));

vi.mock("@/components/ui/global-header", () => ({
  GlobalHeader: () => <div>Global Header</div>,
}));

vi.mock("@/components/admin/content-review-panel", () => ({
  ContentReviewPanel: ({
    activeTab,
    initialPage,
    initialPageSize,
  }: {
    activeTab: string;
    initialPage?: number | null;
    initialPageSize?: number | null;
  }) => (
    <div>{`内容审核:${activeTab}:${initialPage ?? "none"}:${initialPageSize ?? "none"}`}</div>
  ),
}));

vi.mock("@/components/admin/task-monitor-panel", () => ({
  TaskMonitorPanel: ({
    initialFocusTaskId,
  }: {
    initialFocusTaskId?: string | null;
  }) => <div>{`任务监控面板:${initialFocusTaskId ?? "none"}`}</div>,
}));

vi.mock("@/components/admin/ingestion-dashboard", () => ({
  IngestionDashboard: ({
    initialOpenSourceAttentionSummary,
  }: {
    initialOpenSourceAttentionSummary?: boolean;
  }) => (
    <div>
      数据监控面板
      {initialOpenSourceAttentionSummary ? <span>打开信息源异常摘要</span> : null}
    </div>
  ),
}));

vi.mock("@/components/admin/action-items-panel", () => ({
  ActionItemsPanel: () => <div>待办事项面板</div>,
}));

vi.mock("@/components/admin/admin-settings-panel", () => ({
  AdminSettingsPanel: ({
    activeSection,
  }: {
    activeSection: string;
  }) => (
    <div>
      {`设置面板:${activeSection}`}
    </div>
  ),
}));

vi.mock("@/components/admin/service-access-tokens-panel", () => ({
  ServiceAccessTokensPanel: () => <div>服务访问令牌面板</div>,
}));

import { AdminPageClient } from "@/components/admin/admin-page-client";

function buildInitialSettings(): AdminSettingsSnapshot {
  return {
    modelApiConfigs: [],
    promptConfigs: [],
    eventBriefing: {
      config: {
        id: "event-briefing-config",
        minRankScore: 0,
        channels: [
          {
            id: "important",
            name: "重点事件",
            sourceGroupIds: [],
            enabled: true,
            sortOrder: 0,
          },
        ],
        createdAt: "2026-04-20T10:00:00.000Z",
        updatedAt: "2026-04-20T10:00:00.000Z",
      },
    },
    contentExtraction: {
      id: "content-extraction-1",
      jinaEnabled: false,
      jinaBaseUrl: "https://r.jina.ai/",
      jinaApiKeyMasked: "",
      hasJinaApiKey: false,
      timeoutMs: 15000,
      concurrency: 1,
      rpmLimit: 10,
      maxPerRun: 20,
      minChars: 500,
      maxChars: 32000,
      createdAt: "2026-04-20T10:00:00.000Z",
      updatedAt: "2026-04-20T10:00:00.000Z",
    },
    blacklistKeywords: [],
    taskSchedule: {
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
      dailyReportChannelIds: ["important"],
      timezone: "Asia/Shanghai",
      lastHeartbeatAt: null,
      lastRunStartedAt: null,
      lastRunFinishedAt: null,
      lastRunStatus: null,
      nextRunAt: "2026-04-21T00:00:00.000Z",
      cleanupRetentionDays: 365,
      isHeartbeatStale: false,
    },
    dailyReportSchedule: {
      key: "daily_report_default",
      enabled: false,
      cronExpression: "30 8 * * *",
      sourceConcurrency: 2,
      fullTextFetchThreshold: 80,
      perSourceItemLimit: 20,
      aggregationSplitMaxEvents: 20,
      dailyReportCandidateLimit: 120,
      dailyReportOffsetDays: 0,
      dailyReportAutoPublish: false,
      dailyReportChannelIds: ["important"],
      timezone: "Asia/Shanghai",
      lastHeartbeatAt: null,
      lastRunStartedAt: null,
      lastRunFinishedAt: null,
      lastRunStatus: null,
      nextRunAt: "2026-04-21T00:30:00.000Z",
      cleanupRetentionDays: 365,
      isHeartbeatStale: false,
    },
    itemCleanupSchedule: {
      key: "item_cleanup_default",
      enabled: false,
      cronExpression: "0 3 * * *",
      cleanupRetentionDays: 365,
      timezone: "Asia/Shanghai",
      lastHeartbeatAt: null,
      lastRunStartedAt: null,
      lastRunFinishedAt: null,
      lastRunStatus: null,
      nextRunAt: "2026-04-22T03:00:00.000Z",
      isHeartbeatStale: false,
    },
    groups: [],
    sources: [],
  };
}

function renderAdminPageClient() {
  // Stub the settings API fetch that AdminPageClient calls on mount.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
    new Response(JSON.stringify(buildInitialSettings())),
  ));

  return render(<AdminPageClient />);
}

let replaceStateSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  replaceStateSpy = vi.fn();
  vi.stubGlobal("history", {
    ...window.history,
    replaceState: replaceStateSpy,
  });
});

afterEach(() => {
  openMock.mockReset();
  searchParamsState.value = "";
  vi.unstubAllGlobals();
});

describe("AdminPageClient", () => {
  it("restores the current settings tab from the url query", async () => {
    searchParamsState.value = "tab=settings&section=tasks";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置模块")).toBeInTheDocument();
    });
    expect(screen.getByText("设置面板:task-ingestion")).toBeInTheDocument();
  });

  it("restores and navigates to the access-tokens settings section", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=settings&section=access-tokens";

    const { unmount } = renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("服务访问令牌面板")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "访问令牌" })).toBeInTheDocument();
    unmount();

    searchParamsState.value = "tab=settings&section=ai&view=model-api";
    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:ai-model-api")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "访问令牌" }));
    expect(screen.getByText("服务访问令牌面板")).toBeInTheDocument();
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=settings&section=access-tokens",
    );
  });

  it("restores the content extraction settings section from the url query", async () => {
    searchParamsState.value = "tab=settings&section=content&view=content-extraction";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置模块")).toBeInTheDocument();
    });
    expect(screen.getByText("设置面板:content-extraction")).toBeInTheDocument();
  });

  it("keeps the event briefing settings route free of preference query params", async () => {
    searchParamsState.value = "tab=settings&section=content&view=event-briefing";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:event-briefing")).toBeInTheDocument();
    });
    expect(screen.queryByText("打开偏好建议")).not.toBeInTheDocument();
  });

  it("restores task subsections from the url query", async () => {
    searchParamsState.value = "tab=settings&section=tasks&view=daily-report";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置模块")).toBeInTheDocument();
    });
    expect(screen.getByText("设置面板:task-daily-report")).toBeInTheDocument();
  });

  it("restores the current monitoring sub tab from the url query", () => {
    searchParamsState.value = "tab=monitoring&section=content&view=clusters";

    renderAdminPageClient();

    expect(screen.getByText("内容审核:clusters:none:none")).toBeInTheDocument();
  });

  it("defaults monitoring to action items", () => {
    searchParamsState.value = "tab=monitoring";

    renderAdminPageClient();

    expect(screen.getByText("待办事项面板")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "待办事项" })).toBeInTheDocument();
  });

  it("shows a desktop-first notice for mobile admin browsing", () => {
    searchParamsState.value = "tab=monitoring";

    renderAdminPageClient();

    expect(
      screen.getByText("管理后台优先适配桌面端。移动端主要用于内容查看；复杂配置与批量操作建议在电脑上完成。"),
    ).toBeInTheDocument();
  });

  it("restores entity management as a monitoring content sub tab", async () => {
    searchParamsState.value = "tab=monitoring&section=content&view=entities";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:entities")).toBeInTheDocument();
    });
  });

  it("passes content pagination from the url into the content review panel", () => {
    searchParamsState.value = "tab=monitoring&section=content&view=clusters&contentPage=3&contentPageSize=20";

    renderAdminPageClient();

    expect(screen.getByText("内容审核:clusters:3:20")).toBeInTheDocument();
  });

  it("passes the task id from the url query into the task monitor panel", () => {
    searchParamsState.value = "tab=monitoring&section=tasks&task=task-123";

    renderAdminPageClient();

    expect(screen.getByText("任务监控面板:task-123")).toBeInTheDocument();
  });

  it("pushes the selected settings tab into the url", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=settings&section=ai&view=model-api";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:ai-model-api")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "任务配置" }));

    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=settings&section=tasks&view=ingestion",
    );
  });

  it("shows content extraction in the settings menu and updates the url when selected", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=settings&section=ai&view=model-api";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:ai-model-api")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "内容管理" }));
    await user.click(screen.getByRole("button", { name: "正文解析" }));

    expect(screen.getByText("设置面板:content-extraction")).toBeInTheDocument();
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=settings&section=content&view=content-extraction",
    );
  });

  it("collapses an expanded settings group when clicking it again", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=settings&section=ai&view=model-api";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:ai-model-api")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "模型API" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "AI配置" }));

    expect(screen.queryByRole("button", { name: "模型API" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "提示词" })).not.toBeInTheDocument();
  });

  it("collapses unrelated settings groups when switching sections", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=settings&section=content&view=content-extraction";

    renderAdminPageClient();

    await waitFor(() => {
      expect(screen.getByText("设置面板:content-extraction")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "黑名单" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "正文解析" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "任务配置" }));

    expect(screen.queryByRole("button", { name: "黑名单" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "正文解析" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "采集任务" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "日报任务" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清理任务" })).toBeInTheDocument();
  });

  it("collapses monitoring content review when clicking it again", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=monitoring&section=content&view=filtered";

    renderAdminPageClient();

    expect(screen.getByText("内容审核:filtered:none:none")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "过滤内容" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "聚合管理" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "实体管理" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "内容审核" }));

    expect(screen.queryByRole("button", { name: "过滤内容" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "聚合管理" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "聚合拆分" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "实体管理" })).not.toBeInTheDocument();
  });

  it("collapses monitoring content review when switching to task monitoring", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=monitoring&section=content&view=clusters";

    renderAdminPageClient();

    expect(screen.getByText("内容审核:clusters:none:none")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "聚合管理" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "任务监控" }));

    expect(screen.getByText("任务监控面板:none")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "过滤内容" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "聚合管理" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "聚合拆分" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "实体管理" })).not.toBeInTheDocument();
  });

  it("updates the url when selecting a monitoring sub tab", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=monitoring&section=content";

    renderAdminPageClient();

    await user.click(screen.getByRole("button", { name: "聚合管理" }));

    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=monitoring&section=content&view=clusters",
    );
  });

  it("updates the url when selecting action items", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=monitoring&section=dashboard";

    renderAdminPageClient();

    await user.click(screen.getByRole("button", { name: "待办事项" }));

    expect(screen.getByText("待办事项面板")).toBeInTheDocument();
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=monitoring&section=action-items",
    );
  });

  it("opens source attention summary from the dashboard route", () => {
    searchParamsState.value = "tab=monitoring&section=dashboard&sourceSummary=open";

    renderAdminPageClient();

    expect(screen.getByText("数据监控面板")).toBeInTheDocument();
    expect(screen.getByText("打开信息源异常摘要")).toBeInTheDocument();
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=monitoring&section=dashboard&sourceSummary=open",
    );
  });

  it("updates the url when selecting entity management", async () => {
    const user = userEvent.setup();
    searchParamsState.value = "tab=monitoring&section=content";

    renderAdminPageClient();

    await user.click(screen.getByRole("button", { name: "实体管理" }));

    await waitFor(() => {
      expect(screen.getByText("设置面板:entities")).toBeInTheDocument();
    });
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      null,
      "",
      "/admin?tab=monitoring&section=content&view=entities",
    );
  });

  it("defaults to action items when an unknown monitoring section is in the url", () => {
    searchParamsState.value = "tab=monitoring&section=sources";

    renderAdminPageClient();

    expect(screen.getByText("待办事项面板")).toBeInTheDocument();
  });
});

describe("日报质量", () => {
  it("does not substitute today's draft when no edition is published", async () => {
    searchParamsState.value = "tab=monitoring&section=quality";
    const fetchMock = vi.fn(async (url: string) =>
      Response.json(url.includes("quality") ? { latest: null } : buildInitialSettings()));
    vi.stubGlobal("fetch", fetchMock);
    render(<AdminPageClient />);
    expect(await screen.findByText("暂无已刊日报")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("view=day"))).toBe(false);
  });

  it.each([
    [[1, 3], [6, 10], "hot=1&citation=not_cited", "热点未选 · 2 条", "没有待复核的候选"],
    [[2, 2], [6, 10], "top=1&citation=not_cited", "前十未选 · 4 条", "没有待复核的候选"],
    [null, null, "page=1&pageSize=10", "全部候选", "没有匹配的候选"],
  ] as const)("opens the latest published day with evidence-based filtering %j", async (hot, top, expected, scope, empty) => {
    searchParamsState.value = "tab=monitoring&section=quality";
    const fetchMock = vi.fn(async (url: string) => {
      const view = new URL(url, "http://localhost").searchParams.get("view");
      const date = "2026-08-01";
      if (view === "latest") return Response.json({ latest: date });
      if (view === "day") return Response.json({ date, id: "legacy:old", effective: true,
        totals: { hot, top, counts: {}, breakdown: [] }, metadata: {} });
      if (view === "runs" || view === "candidates") return Response.json({ items: [], total: 0, page: 1, pageSize: 10 });
      return Response.json(buildInitialSettings());
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AdminPageClient />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("view=candidates"), expect.anything()));
    const request = fetchMock.mock.calls.find(([url]) => url.includes("view=candidates"))![0];
    expect(request).toContain("date=2026-08-01&id=legacy%3Aold");
    expect(request.endsWith(expected)).toBe(true);
    expect(screen.getByLabelText("日报日期")).toHaveValue("2026-08-01");
    expect(screen.getByLabelText("候选范围")).toHaveDisplayValue(scope);
    // All six review fields stay visible without a "more filters" toggle.
    expect(screen.queryByRole("button", { name: /^更多筛选/ })).toBeNull();
    expect(screen.getByLabelText("候选去向")).toHaveDisplayValue("不限");
    expect(screen.getByLabelText("搜索候选标题")).toHaveValue("");
    expect(screen.getByLabelText("候选编号")).toHaveValue(null);
    expect(screen.getByLabelText("候选排序")).toHaveDisplayValue("追踪顺序");
    expect(screen.getByRole("button", { name: "清空筛选" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "生成详情" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: "刷新" })).toHaveLength(1);
    const header = document.querySelector("#daily-quality > div:first-child");
    expect(Array.from(header?.querySelectorAll("button") ?? []).map((b) => b.textContent?.trim())).toEqual([
      "生成详情",
      "修订记录",
      "清空筛选",
      "刷新",
    ]);
    // No jump to the whole published edition from the review page.
    expect(screen.queryByRole("link", { name: /已刊正文/ })).toBeNull();
    expect(await screen.findByText(empty)).toBeInTheDocument();
    // Only an emptied review scope offers the way back to the full list; never a guessed cause.
    expect(!!screen.queryByRole("button", { name: "查看全部" })).toBe(!!hot);
    expect(fetchMock.mock.calls.some(([url]) => url.includes("view=runs"))).toBe(false);
  });

  it("marks a pinned revision and returns to the current version", async () => {
    searchParamsState.value = "tab=monitoring&section=quality&date=2026-08-01&id=revision%3Aold&filter=all";
    const fetchMock = vi.fn(async (url: string) => {
      const view = new URL(url, "http://localhost").searchParams.get("view");
      if (view === "day") return Response.json({ date: "2026-08-01", id: "revision:old", effective: false,
        totals: { hot: null, top: null, counts: {}, breakdown: [] }, metadata: {} });
      if (view === "runs") return Response.json({ current: "revision:new", total: 2, page: 1, pageSize: 10, items: [
        { id: "revision:new", revisionNo: 2, outcome: "generated" },
        { id: "revision:old", revisionNo: 1, outcome: "generated" },
      ] });
      if (view === "candidates") return Response.json({ items: [], total: 0, page: 1, pageSize: 10 });
      return Response.json(buildInitialSettings());
    });
    vi.stubGlobal("fetch", fetchMock);
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    expect(await screen.findByText("非当前版本")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "修订记录" }));
    const dialog = await screen.findByRole("dialog", { name: "修订记录" });
    expect(await screen.findByRole("button", { name: /修订 1/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /修订 2/ })).toHaveTextContent("当前");
    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(dialog).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "返回当前版本" }));
    const url = String(pushState.mock.calls.at(-1)?.[2]);
    expect(url).toContain("date=2026-08-01");
    expect(url).not.toContain("id=");
    expect(url).not.toContain("filter=");
  });

  it("lands old cross-day links on 单日复核 in the sidebar and keeps the review context across scopes", async () => {
    searchParamsState.value = "tab=monitoring&section=quality&view=crossDay&date=2026-08-01&id=revision%3Aold&page=2";
    const fetchMock = vi.fn(async (url: string) => {
      const view = new URL(url, "http://localhost").searchParams.get("view");
      if (view === "day") return Response.json({ date: "2026-08-01", id: "revision:old", effective: true,
        totals: { hot: [1, 3], top: [6, 10], counts: {}, breakdown: [], referencesKnown: true }, metadata: {} });
      if (view === "crossDay") return Response.json({ id: "revision:old", date: "2026-08-01", total: 11, page: 2, pageSize: 10,
        items: [{ title: "关联新闻", ordinal: 11, stage: "cited", cited: true, citation: "linked", crossDay: true,
          evidence: { history: { matches: [{ date: "2026-07-31", by: ["item"], title: "旧报道" }] }, final: [], sources: [] } }] });
      return Response.json(buildInitialSettings());
    });
    vi.stubGlobal("fetch", fetchMock);
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    // The two views live in the sidebar under 日报质量; the content area has no second navigation.
    expect(await screen.findByRole("button", { name: "单日复核" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "质量趋势" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("heading", { name: "单日复核" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "日报质量视图" })).toBeNull();
    const row = await screen.findByRole("button", { name: /关联新闻/ });
    expect(row).toHaveTextContent("上次 07-31 · 同条");
    expect(row).toHaveTextContent("正文引用");
    expect(screen.getByLabelText("候选范围")).toHaveDisplayValue("跨日关联");
    // The cross-day set and its paging come from the server, not from a client-side subset.
    const request = fetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes("view=crossDay"))!;
    expect(request).toContain("date=2026-08-01&id=revision%3Aold&page=2&pageSize=10");
    expect(request).not.toContain("hot=1");
    await userEvent.selectOptions(screen.getByLabelText("候选范围"), "hotMiss");
    const url = new URLSearchParams(String(pushState.mock.calls.at(-1)?.[2]).slice(1));
    expect(url.get("view")).toBeNull();
    expect(url.get("filter")).toBe("hotMiss");
    expect(url.get("date")).toBe("2026-08-01");
    expect(url.get("id")).toBe("revision:old");
    expect(url.get("page")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "单日复核" }));
    expect(pushState).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "质量趋势" }));
    const trend = new URLSearchParams(String(pushState.mock.calls.at(-1)?.[2]).split("?")[1]);
    expect(trend.get("view")).toBe("trend");
    expect(trend.get("date")).toBe("2026-08-01");
  });

  it("opens the quality group from another module and highlights the trend view from the url", async () => {
    searchParamsState.value = "tab=monitoring&section=tasks";
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("quality") ? Response.json({}, { status: 500 }) : Response.json(buildInitialSettings())));
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState, replaceState: vi.fn() });
    const { unmount } = render(<AdminPageClient />);
    expect(screen.queryByRole("button", { name: "单日复核" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "日报质量" }));
    expect(String(pushState.mock.calls.at(-1)?.[2])).toBe("/admin?tab=monitoring&section=quality");
    expect(screen.getByRole("button", { name: "单日复核" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "质量趋势" })).toBeInTheDocument();
    unmount();

    searchParamsState.value = "tab=monitoring&section=quality&view=trend&days=30&metric=hot";
    render(<AdminPageClient />);
    expect(screen.getByRole("button", { name: "质量趋势" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: "质量趋势" })).toBeInTheDocument();
    // Collapsing the active group keeps the page; expanding brings the items back.
    const toggle = screen.getAllByRole("button", { name: "收起" })[0];
    await userEvent.click(toggle);
    expect(screen.queryByRole("button", { name: "质量趋势" })).toBeNull();
    await userEvent.click(screen.getAllByRole("button", { name: "展开" })[0]);
    expect(screen.getByRole("button", { name: "质量趋势" })).toHaveAttribute("aria-current", "page");
  });

  it.each([false, true])("keeps the selected candidate in place after closing evidence (cross=%s)", async (cross) => {
    const { Candidates } = await import("@/components/admin/daily-quality/candidates");
    const date = "2026-08-01";
    const data = { date, id: "legacy:old", effective: true, totals: { breakdown: [] }, metadata: {} };
    const fetchMock = vi.fn(async () => Response.json({
      items: [{ title: "长标题新闻", ordinal: 11, number: 8, snapshotRank: 8, relevance: 92, stage: "retained", citation: "unknown", crossDay: cross,
        evidence: { history: { matches: [] }, final: [], sources: [] } }],
      total: 11, page: 2, pageSize: 10,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const go = vi.fn();
    render(<Candidates data={data as unknown as import("@/lib/daily-report/quality-query").QualityDay}
      params={new URLSearchParams("filter=all&page=2")} go={go} cross={cross} />);
    const news = await screen.findByRole("button", { name: /长标题新闻/ });
    news.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "长标题新闻" });
    expect(dialog).toHaveTextContent("保留 · 引用未知");
    expect(news).not.toHaveTextContent("92");
    expect(dialog).not.toHaveTextContent("快照第 8 位");
    await userEvent.click(screen.getByRole("button", { name: "编号与名次" }));
    expect(dialog).toHaveTextContent("编号 8 · 快照第 8 位");
    // Unrelated news gets no empty comparison block.
    expect(!!screen.queryByText("跨日对照")).toBe(cross);
    if (cross) expect(screen.getByText("未留存历史事实")).toBeInTheDocument();
    expect(document.body.style.overflow).toBe("hidden");
    await userEvent.keyboard("{Escape}");
    expect(news).toHaveFocus();
    expect(document.body.style.overflow).not.toBe("hidden");
    expect(go).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["filter=plan_unselected&q=%E6%A8%A1%E5%9E%8B", { filter: null, q: null }],
    ["filter=all&sort=relevance", { filter: "all", sort: null }],
  ] as const)("shows active filters and clears them in one step (%s)", async (search, cleared) => {
    searchParamsState.value = "tab=monitoring&section=quality&date=2026-08-01&" + search;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const view = new URL(url, "http://localhost").searchParams.get("view");
      if (view === "day") return Response.json({ date: "2026-08-01", id: "legacy:old", effective: true,
        totals: { hot: [1, 3], top: [6, 10], counts: {}, breakdown: [], referencesKnown: true }, metadata: {} });
      if (view === "candidates") return Response.json({ items: [], total: 0, page: 1, pageSize: 10 });
      return Response.json(buildInitialSettings());
    }));
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    const clearButton = await screen.findByRole("button", { name: "清空筛选" });
    await waitFor(() => expect(clearButton).toBeEnabled());
    expect(screen.queryByRole("button", { name: /^更多筛选/ })).toBeNull();
    expect(screen.getByLabelText("搜索候选标题")).toBeInTheDocument();
    expect(screen.getByLabelText("候选编号")).toBeInTheDocument();
    expect(screen.getByLabelText("候选去向")).toBeInTheDocument();
    expect(screen.getByLabelText("候选排序")).toBeInTheDocument();
    await userEvent.click(clearButton);
    const url = new URLSearchParams(String(pushState.mock.calls.at(-1)?.[2]).slice(1));
    for (const [key, value] of Object.entries(cleared)) expect(url.get(key)).toBe(value);
    expect(url.get("number")).toBeNull();
    expect(url.get("date")).toBe("2026-08-01");
  });

  it("refreshes the review page with real GET requests, keeps all state, and prevents duplicate clicks", async () => {
    searchParamsState.value =
      "tab=monitoring&section=quality&date=2026-08-01&id=revision%3Aold&filter=all&q=%E6%A8%A1%E5%9E%8B&number=12&sort=relevance&page=2&size=20";
    let candidateCalls = 0;
    let releaseRefresh: (() => void) | null = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      const view = new URL(url, "http://localhost").searchParams.get("view");
      if (view === "day") {
        return Response.json({
          date: "2026-08-01",
          id: "revision:old",
          effective: false,
          totals: { hot: [1, 3], top: [6, 10], counts: {}, breakdown: [], referencesKnown: true },
          metadata: {},
        });
      }
      if (view === "candidates") {
        candidateCalls += 1;
        if (candidateCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return Response.json({
          items: [
            {
              title: candidateCalls === 1 ? "初始模型新闻" : "刷新后模型新闻",
              ordinal: 21,
              stage: "cited",
              cited: true,
              citation: "linked",
              crossDay: false,
              evidence: { history: { matches: [] }, final: [], sources: [] },
            },
          ],
          total: 25,
          page: 2,
          pageSize: 20,
        });
      }
      return Response.json(buildInitialSettings());
    });
    vi.stubGlobal("fetch", fetchMock);
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    expect(await screen.findByRole("button", { name: /初始模型新闻/ })).toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "刷新" });
    await waitFor(() => expect(refresh).toBeEnabled());
    const qualityCallsBefore = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/admin/quality/daily")).length;

    await userEvent.click(refresh);
    expect(refresh).toBeDisabled();
    await userEvent.click(refresh);
    await waitFor(() => expect(releaseRefresh).not.toBeNull());
    releaseRefresh!();

    expect(await screen.findByRole("button", { name: /刷新后模型新闻/ })).toBeInTheDocument();
    await waitFor(() => expect(refresh).toBeEnabled());
    const qualityCallsAfter = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/api/admin/quality/daily"))
      .slice(qualityCallsBefore)
      .map(([url]) => String(url));
    expect(qualityCallsAfter.some((url) => url.includes("view=day") && url.includes("date=2026-08-01") && url.includes("id=revision%3Aold"))).toBe(true);
    expect(
      qualityCallsAfter.some(
        (url) =>
          url.includes("view=candidates") &&
          url.includes("id=revision%3Aold") &&
          url.includes("page=2&pageSize=20") &&
          url.includes("q=%E6%A8%A1%E5%9E%8B") &&
          url.includes("number=12") &&
          url.includes("sort=relevance"),
      ),
    ).toBe(true);
    expect(candidateCalls).toBe(2);
    expect(pushState).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "published" }, "本期已刊，暂无追踪记录"],
    [null, "当日暂无已刊日报"],
  ] as const)("keeps the review header usable without tracking data (%j)", async (report, expectedText) => {
    searchParamsState.value = "tab=monitoring&section=quality&date=2026-08-01";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const view = new URL(url, "http://localhost").searchParams.get("view");
      if (view === "day") return Response.json({ date: "2026-08-01", missing: true, report });
      return Response.json(buildInitialSettings());
    }));
    render(<AdminPageClient />);
    expect(await screen.findByText(expectedText)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成详情" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "修订记录" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "清空筛选" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
    expect(document.querySelector("#daily-quality a")).toBeNull();
    expect(screen.getByLabelText("日报日期")).toHaveValue("2026-08-01");
  });

  it.each([[true, "保留未引用"], [false, "保留 · 引用未知"]] as const)(
    "labels retained candidates according to citation evidence (%s)", async (known, expected) => {
      const { stageName } = await import("@/components/admin/daily-quality/shared");
      expect(stageName("retained", known)).toBe(expected);
    },
  );

  it.each([
    [null, "未知"],
    [[0, 0], "不适用"],
    [[0, 5], "0%"],
  ] as const)("preserves the distinction between missing, empty and zero coverage %j", async (hot, text) => {
    searchParamsState.value = "tab=monitoring&section=quality&view=trend&from=2026-08-01&to=2026-08-01";
    const fetchMock = vi.fn(async (url: string) => Response.json(url.includes("quality") ? {
      from: "2026-08-01", to: "2026-08-01", days: 1, published: 1, missing: 0,
      sums: hot ? {
        hotNumerator: hot[0], hotDenominator: hot[1], duplicateNumerator: hot[0], duplicateDenominator: hot[1],
      } : {},
      knownDays: {}, runs: [], outcomes: [],
      points: [{ date: "2026-08-01", totals: { hot, counts: {}, breakdown: [] } }],
    } : buildInitialSettings()));
    vi.stubGlobal("fetch", fetchMock);
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    const metric = await screen.findByLabelText("趋势指标");
    await userEvent.selectOptions(metric, "hot");
    expect(pushState).toHaveBeenCalledWith(null,"",expect.stringContaining("metric=hot"));
    const details = screen.getByRole("button", { name: "统计明细" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(details);
    expect(screen.getByRole("dialog")).toHaveAccessibleName("统计明细");
    expect(screen.getByText("评估判重率").parentElement).toHaveTextContent(text);
    await userEvent.click(screen.getByRole("button", { name: "审核与变更" }));
    expect(screen.getByText("写作重试").parentElement).toHaveTextContent("写作重试未知");
    await userEvent.keyboard("{Escape}");
    expect(details).toHaveFocus();
    await userEvent.click(details);
    await userEvent.click(screen.getByRole("button", { name: "运行与用量" }));
    expect(screen.getByText("Token 用量").parentElement).toHaveTextContent("Token 用量未知");
    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // No separate "查看日期" header action; clicking the day column or its date label opens the day directly.
    expect(screen.queryByRole("button", { name: /^查看\s*/ })).toBeNull();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
    await userEvent.click(screen.getByText("08-01"));
    expect(pushState).toHaveBeenLastCalledWith(null, "", expect.stringContaining("view=day&from=2026-08-01&to=2026-08-01&date=2026-08-01"));
  });

  it("handles trend chart interaction for tracked, missing-tracking, and unpublished days plus refresh", async () => {
    searchParamsState.value = "tab=monitoring&section=quality&view=trend&from=2026-08-01&to=2026-08-03&metric=hot";
    let trendCalls = 0;
    let releaseRefresh: (() => void) | null = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      if (!url.includes("quality")) return Response.json(buildInitialSettings());
      trendCalls += 1;
      if (trendCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
      }
      return Response.json({
        from: "2026-08-01",
        to: "2026-08-03",
        days: 3,
        published: 2,
        missing: 1,
        sums: { hotNumerator: trendCalls === 1 ? 1 : 2, hotDenominator: 2 },
        knownDays: { hotDenominator: 1 },
        runs: [],
        outcomes: [],
        points: [
          { date: "2026-08-01", totals: { hot: [trendCalls === 1 ? 1 : 2, 2], counts: {}, breakdown: [] } },
          { date: "2026-08-02", totals: null },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const pushState = vi.fn();
    vi.stubGlobal("history", { ...window.history, pushState });
    render(<AdminPageClient />);
    const trackedDay = await screen.findByRole("button", { name: /2026-08-01.*50%/ });
    expect(screen.queryByRole("button", { name: /^查看/ })).toBeNull();
    const missingTrackingDay = screen.getByRole("button", { name: /2026-08-02.*缺追踪/ });
    const unpublishedDay = screen.getByRole("button", { name: /2026-08-03.*无已刊/ });
    expect(trackedDay).toBeEnabled();
    expect(missingTrackingDay).toBeEnabled();
    expect(unpublishedDay).toBeDisabled();

    // Refresh re-fetches current trend with duplicate-click protection and preserves range/metric.
    const refresh = screen.getByRole("button", { name: "刷新" });
    await userEvent.click(refresh);
    expect(refresh).toBeDisabled();
    await userEvent.click(refresh);
    await waitFor(() => expect(releaseRefresh).not.toBeNull());
    releaseRefresh!();
    expect(await screen.findByRole("button", { name: /2026-08-01.*100%/ })).toBeInTheDocument();
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(trendCalls).toBe(2);

    // Keyboard activation on tracked day and click on missing-tracking day keep range and metric.
    trackedDay.focus();
    await userEvent.keyboard("{Enter}");
    expect(String(pushState.mock.calls.at(-1)?.[2])).toContain("view=day&from=2026-08-01&to=2026-08-03&metric=hot&date=2026-08-01");
    await userEvent.click(missingTrackingDay);
    expect(String(pushState.mock.calls.at(-1)?.[2])).toContain("view=day&from=2026-08-01&to=2026-08-03&metric=hot&date=2026-08-02");
  });
});
