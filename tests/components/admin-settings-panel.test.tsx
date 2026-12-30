import { DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE } from "@/lib/settings/ai-config";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, waitForElementToBeRemoved, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const { pushMock, refreshMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  refreshMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    refresh: refreshMock,
  }),
}));

import { AdminSettingsPanel } from "@/components/admin/admin-settings-panel";
import { ToastProvider } from "@/components/ui/toast";
import {
  DEFAULT_QUALITY_RUBRIC,
  stringifyQualityRubric,
} from "@/lib/ai/quality-rubric";
import {
  parseDailyReportTemplateJson,
} from "@/lib/daily-report/template";
import type { AdminSettingsSnapshot } from "@/lib/settings/types";

const originalClipboard = navigator.clipboard;
const originalExecCommand = document.execCommand;

function buildInitialSettings(): AdminSettingsSnapshot {
  return {
    modelApiConfigs: [
      {
        id: "model-1",
        type: "chat",
        name: "默认模型配置",
        baseUrl: "https://example.com/v1",
        modelName: "gpt-4.1-mini",
        ingestionItemConcurrency: 3,
        customHeaders: {
          "User-Agent": "KimiCLI/1.44",
        },
        apiKeyMasked: "••••••••••••",
        hasApiKey: true,
        dimensions: null,
        batchSize: null,
        timeoutMs: null,
        isEnabled: true,
        isDefault: true,
        createdAt: "2026-04-20T10:00:00.000Z",
        updatedAt: "2026-04-20T10:00:00.000Z",
      },
    ],
    promptConfigs: [
      {
        id: "prompt-0",
        name: "默认条目理解提示词",
        type: "item_understanding" as const,
        prompt: "标题：{{title}}\n来源：{{sourceName}}\n最多拆分事件数：{{maxEvents}}\n正文：{{inputText}}",
        systemPrompt: "请一次完成条目理解并输出 JSON。",
        templateJson: null,
        temperature: 0,
        maxTokens: 8000,
        topP: null,
        modelApiConfigId: "",
        modelApiConfigName: "默认模型配置",
        isUsingDefaultModel: true,
        isEnabled: true,
        isDefault: true,
        createdAt: "2026-04-20T10:00:00.000Z",
        updatedAt: "2026-04-20T10:00:00.000Z",
      },
    ],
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
    blacklistKeywords: ["layoffs"],
    taskSchedule: {
      key: "ingestion_default",
      enabled: true,
      cronExpression: "0 * * * *",
      sourceConcurrency: 2,
      fullTextFetchThreshold: 80,
      perSourceItemLimit: 20,
      aggregationSplitMaxEvents: 20,
      processingWindowDays: 10,
      dailyReportCandidateLimit: 120,
      dailyReportOffsetDays: 0,
      dailyReportAutoPublish: false,
      dailyReportChannelIds: ["important"],
      timezone: "Asia/Shanghai",
      lastHeartbeatAt: "2026-04-20T10:00:00.000Z",
      lastRunStartedAt: "2026-04-20T10:00:00.000Z",
      lastRunFinishedAt: "2026-04-20T10:05:00.000Z",
      lastRunStatus: "succeeded" as const,
      nextRunAt: "2026-04-20T11:00:00.000Z",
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
      lastHeartbeatAt: "2026-04-20T10:00:00.000Z",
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
    groups: [{ id: "group-1", name: "Core", color: "#3b82f6", sortOrder: 0 }],
    sources: [
      {
        id: "source-1",
        name: "Existing Source",
        rssUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: true, aggregationDetectionEnabled: false,
        groupId: "group-1",
        groupName: "Core",
        lastItemCreatedAt: "2026-04-20T10:00:00.000Z",
      },
    ],
  };
}

afterEach(() => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: originalExecCommand,
  });
  window.history.replaceState(null, "", "/");
  pushMock.mockReset();
  refreshMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderWithProviders(node: ReactNode) {
  return render(<ToastProvider>{node}</ToastProvider>);
}

type AdminSourceFixture = AdminSettingsSnapshot["sources"][number];

function getFetchUrl(input: RequestInfo | URL) {
  if (typeof input === "string") {
    return input;
  }

  if (input instanceof Request) {
    return input.url;
  }

  return input.toString();
}

function filterSourceFixtures(sources: AdminSourceFixture[], searchParams: URLSearchParams) {
  const search = searchParams.get("search")?.trim().toLowerCase() ?? "";
  const groupId = searchParams.get("groupId") ?? "";
  const enabled = searchParams.get("enabled") ?? "";
  const normalizedEnabled =
    enabled === "enabled" ? "true" : enabled === "disabled" ? "false" : enabled;

  return sources.filter((source) => {
    if (
      search &&
      ![
        source.name,
        source.rssUrl,
        source.siteUrl,
        source.groupName ?? "未分组",
      ].some((value) => value.toLowerCase().includes(search))
    ) {
      return false;
    }

    if (groupId === "__ungrouped__" && source.groupId !== null) {
      return false;
    }
    if (groupId && groupId !== "__ungrouped__" && source.groupId !== groupId) {
      return false;
    }
    if (normalizedEnabled === "true" && !source.enabled) {
      return false;
    }
    if (normalizedEnabled === "false" && source.enabled) {
      return false;
    }

    return true;
  });
}

function createSourceSettingsFetchMock(
  sources: AdminSourceFixture[],
  handler?: (url: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined>,
) {
  return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = getFetchUrl(input);
    const method = init?.method ?? "GET";
    const parsedUrl = new URL(url, "http://localhost");

    if (method === "GET" && parsedUrl.pathname === "/api/admin/settings/sources") {
      const page = Math.max(1, Number(parsedUrl.searchParams.get("page")) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(parsedUrl.searchParams.get("pageSize")) || 10));
      const filteredSources = filterSourceFixtures(sources, parsedUrl.searchParams);
      const totalPages = Math.max(1, Math.ceil(filteredSources.length / pageSize));
      const safePage = Math.min(page, totalPages);
      const start = (safePage - 1) * pageSize;

      return new Response(
        JSON.stringify({
          sources: filteredSources.slice(start, start + pageSize),
          total: filteredSources.length,
          totalPages,
          page: safePage,
          pageSize,
        }),
      );
    }

    const handled = await handler?.(url, init);
    return handled ?? new Response(JSON.stringify({ ok: true }));
  });
}

describe("AdminSettingsPanel", () => {
  it("renders new AI tabs and defaults to model api without the basic tab", () => {
    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    const settingsNav = screen.getByRole("complementary", { name: "设置导航" });

    expect(within(settingsNav).queryByRole("tab", { name: "基础配置" })).not.toBeInTheDocument();
    expect(within(settingsNav).getByRole("tab", { name: "模型API" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(settingsNav).getByRole("tab", { name: "提示词" })).toBeInTheDocument();
    expect(within(settingsNav).getByRole("tab", { name: "采集任务" })).toBeInTheDocument();
    expect(screen.getByText("模型API配置")).toBeInTheDocument();
    expect(screen.getAllByText("默认模型配置").length).toBeGreaterThan(0);
    expect(screen.getByText("抓取并发：")).toBeInTheDocument();
  });

  it("不再渲染 AI 请求预算卡片，其余模型设置保持完整", () => {
    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    // 预算只通过环境变量 AI_DAILY_CHAT_REQUEST_LIMIT 配置，界面不再提供编辑入口。
    expect(screen.queryByText("AI 请求预算")).not.toBeInTheDocument();
    expect(screen.queryByText("每日业务聊天请求上限（UTC 日）")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存预算" })).not.toBeInTheDocument();

    // 既有设置未受影响。
    expect(screen.getByText("模型API配置")).toBeInTheDocument();
    expect(screen.getAllByText("默认模型配置").length).toBeGreaterThan(0);
    expect(screen.getByText("User-Agent: ••••••••")).toBeInTheDocument();
  });

  it("creates a configured header link from the navigation settings section", async () => {
    const user = userEvent.setup();
    const fetchMock = createSourceSettingsFetchMock(buildInitialSettings().sources, (url, init) => {
      const parsedUrl = new URL(url, "http://localhost");

      if (init?.method === "POST" && parsedUrl.pathname === "/api/admin/settings/header-links") {
        return new Response(
          JSON.stringify({
            link: {
              id: "header-link-aff",
              label: "AFF",
              url: "https://shawnxie.top/aff/",
              enabled: true,
              sortOrder: 0,
              openInNewTab: true,
              rel: "sponsored noopener noreferrer",
              createdAt: "2026-06-28T00:00:00.000Z",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
          }),
          { status: 201 },
        );
      }

      return undefined;
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={{ ...buildInitialSettings(), headerLinks: [] }}
        activeSection="header-links"
        embedMode
      />,
    );

    await user.click(screen.getAllByRole("button", { name: /新增链接/ })[0]);
    await user.type(screen.getByLabelText("名称"), "AFF");
    await user.type(screen.getByLabelText("URL"), "https://shawnxie.top/aff/");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("AFF")).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "https://shawnxie.top/aff/" })).toHaveAttribute(
      "href",
      "https://shawnxie.top/aff/",
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/header-links", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        label: "AFF",
        url: "https://shawnxie.top/aff/",
        enabled: true,
        sortOrder: 0,
        openInNewTab: true,
        rel: "sponsored noopener noreferrer",
      }),
    });
  });

  it("renders header link cards with drag handles instead of move buttons", () => {
    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={{
          ...buildInitialSettings(),
          headerLinks: [
            {
              id: "header-link-aff",
              label: "AFF",
              url: "https://shawnxie.top/aff/",
              enabled: true,
              sortOrder: 0,
              openInNewTab: true,
              rel: "sponsored noopener noreferrer",
              createdAt: "2026-06-28T00:00:00.000Z",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
          ],
        }}
        activeSection="header-links"
        embedMode
      />,
    );

    expect(screen.getByText("导航栏配置")).toBeInTheDocument();
    expect(screen.getByText("新窗口")).toBeInTheDocument();
    expect(screen.getByText("AFF/赞助")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拖动排序" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "上移" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "下移" })).not.toBeInTheDocument();
    expect(screen.queryByText(/rel="/)).not.toBeInTheDocument();
  });

  it("switches to prompt settings from the sidebar tabs", async () => {
    const user = userEvent.setup();

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "提示词" }));

    expect(screen.getByText("提示词配置")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "条目理解" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "条目理解" }));

    expect(screen.getByText("默认条目理解提示词")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });

  it("disables deleting default model and prompt configs", async () => {
    const user = userEvent.setup();

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    const modelDeleteButton = screen.getByRole("button", { name: "默认配置不可删除" });
    expect(modelDeleteButton).toBeDisabled();

    await user.click(screen.getByRole("tab", { name: "提示词" }));
    await user.click(screen.getByRole("button", { name: "条目理解" }));

    const promptDeleteButton = screen.getByRole("button", { name: "默认配置不可删除" });
    expect(promptDeleteButton).toBeDisabled();
  });

  it("creates a model config with ingestion concurrency from the model api page", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            id: "model-2",
            name: "新的模型配置",
            baseUrl: "https://example.com/v1",
            modelName: "gpt-4.1",
            ingestionItemConcurrency: 4,
            apiKeyMasked: "••••••••••••",
            hasApiKey: true,
            isEnabled: true,
            isDefault: false,
            createdAt: "2026-04-20T11:00:00.000Z",
            updatedAt: "2026-04-20T11:00:00.000Z",
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("button", { name: /\+ 创建配置/i }));
    await user.clear(screen.getByLabelText(/配置名称/));
    await user.type(screen.getByLabelText(/配置名称/), "新的模型配置");
    await user.clear(screen.getByLabelText(/API密钥/));
    await user.type(screen.getByLabelText(/API密钥/), "sk-test-9876");
    await user.clear(screen.getByLabelText(/抓取并发数/));
    await user.type(screen.getByLabelText(/抓取并发数/), "4");
    await user.click(screen.getByRole("button", { name: "添加请求头" }));
    await user.type(screen.getByLabelText("请求头名称 1"), "User-Agent");
    await user.type(screen.getByLabelText("请求头值 1"), "KimiCLI/1.44");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/model-api-configs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "chat",
          name: "新的模型配置",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test-9876",
          apiKeyMode: "replace",
          modelName: "gpt-4.1-mini",
          ingestionItemConcurrency: 4,
          customHeaders: {
            "User-Agent": "KimiCLI/1.44",
          },
          customRequestParams: {},
          dimensions: null,
          batchSize: 32,
          timeoutMs: 15000,
          isEnabled: true,
          isDefault: false,
        }),
      });
    });
  });

  it("applies the OrcaRouter provider preset to a new model config", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            id: "model-orca",
            name: "OrcaRouter",
            baseUrl: "https://api.orcarouter.ai/v1",
            modelName: "orcarouter/auto",
            ingestionItemConcurrency: 3,
            customHeaders: {},
            apiKeyMasked: "••••••••••••",
            hasApiKey: true,
            isEnabled: true,
            isDefault: false,
            createdAt: "2026-04-20T11:00:00.000Z",
            updatedAt: "2026-04-20T11:00:00.000Z",
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("button", { name: /\+ 创建配置/i }));
    expect(screen.getByRole("option", { name: "自定义（OpenAI 兼容）" })).toBeInTheDocument();
    expect(screen.getByLabelText(/API地址/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("服务商"), "orcarouter");
    expect(screen.queryByLabelText(/API地址/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/配置名称/)).toHaveValue("OrcaRouter");
    expect(screen.getByLabelText(/模型名称/)).toHaveValue("orcarouter/auto");
    await user.clear(screen.getByLabelText(/API密钥/));
    await user.type(screen.getByLabelText(/API密钥/), "sk-orca-test");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/model-api-configs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "chat",
          name: "OrcaRouter",
          baseUrl: "https://api.orcarouter.ai/v1",
          apiKey: "sk-orca-test",
          apiKeyMode: "replace",
          modelName: "orcarouter/auto",
          ingestionItemConcurrency: 3,
          customHeaders: {},
          customRequestParams: {},
          dimensions: null,
          batchSize: 32,
          timeoutMs: 15000,
          isEnabled: true,
          isDefault: false,
        }),
      });
    });
  });

  it("creates an embedding model config with tuning fields and no default flag", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            id: "model-embed",
            type: "embedding",
            name: "语义向量",
            baseUrl: "http://sarvismac-mini:3000/v1",
            modelName: "BAAI/bge-m3",
            ingestionItemConcurrency: 3,
            customHeaders: {},
            apiKeyMasked: "••••••••••••",
            hasApiKey: true,
            dimensions: null,
            batchSize: 64,
            timeoutMs: 15000,
            isEnabled: true,
            isDefault: false,
            createdAt: "2026-04-20T11:00:00.000Z",
            updatedAt: "2026-04-20T11:00:00.000Z",
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("button", { name: "向量" }));
    await user.click(screen.getByRole("button", { name: /\+ 创建配置/i }));
    await user.clear(screen.getByLabelText(/配置名称/));
    await user.type(screen.getByLabelText(/配置名称/), "语义向量");
    await user.clear(screen.getByLabelText(/API地址/));
    await user.type(screen.getByLabelText(/API地址/), "http://sarvismac-mini:3000/v1");
    await user.clear(screen.getByLabelText(/API密钥/));
    await user.type(screen.getByLabelText(/API密钥/), "sk-embed");
    await user.clear(screen.getByLabelText(/批量大小/));
    await user.type(screen.getByLabelText(/批量大小/), "64");

    // 向量 tab 下弹窗不出现默认开关与抓取并发字段，也不再有类型选择
    expect(screen.queryByText("设为默认配置")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/抓取并发数/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("模型类型")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "创建" }));

    // 向量卡片不标注默认（启用即唯一生效），只保留启用/禁用标签
    await waitFor(() => {
      expect(screen.getByText("语义向量")).toBeInTheDocument();
    });
    expect(screen.queryByText("默认")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/model-api-configs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "embedding",
          name: "语义向量",
          baseUrl: "http://sarvismac-mini:3000/v1",
          apiKey: "sk-embed",
          apiKeyMode: "replace",
          modelName: "gpt-4.1-mini",
          ingestionItemConcurrency: 3,
          customHeaders: {},
          customRequestParams: {},
          dimensions: null,
          batchSize: 64,
          timeoutMs: 15000,
          isEnabled: true,
          isDefault: false,
        }),
      });
    });
  });

  it("preserves a manually entered model config name when selecting a provider", async () => {
    const user = userEvent.setup();

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("button", { name: /\+ 创建配置/i }));
    await user.type(screen.getByLabelText(/配置名称/), "我的模型配置");
    await user.selectOptions(screen.getByLabelText("服务商"), "orcarouter");

    expect(screen.getByLabelText(/配置名称/)).toHaveValue("我的模型配置");
  });

  it("fetches model options with unsaved custom headers", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          models: ["moonshot-v1"],
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("button", { name: /\+ 创建配置/i }));
    await user.clear(screen.getByLabelText(/API密钥/));
    await user.type(screen.getByLabelText(/API密钥/), "sk-test-9876");
    await user.click(screen.getByRole("button", { name: "添加请求头" }));
    await user.type(screen.getByLabelText("请求头名称 1"), "User-Agent");
    await user.type(screen.getByLabelText("请求头值 1"), "KimiCLI/1.44");
    await user.click(screen.getByTitle("拉取模型"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/model-api-configs/models", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test-9876",
          apiKeyMode: "replace",
          customHeaders: {
            "User-Agent": "KimiCLI/1.44",
          },
        }),
      });
    });
  });

  it("edits model config concurrency from the model api modal", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            config: {
              ...buildInitialSettings().modelApiConfigs[0],
              ingestionItemConcurrency: 5,
            },
          }),
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByTitle("编辑"));
    await user.clear(screen.getByLabelText(/抓取并发数/));
    await user.type(screen.getByLabelText(/抓取并发数/), "5");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/admin/settings/model-api-configs/model-1", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "chat",
          name: "默认模型配置",
          baseUrl: "https://example.com/v1",
          apiKey: "",
          apiKeyMode: "keep",
          modelName: "gpt-4.1-mini",
          ingestionItemConcurrency: 5,
          customHeaders: {
            "User-Agent": "KimiCLI/1.44",
          },
          customRequestParams: {},
          dimensions: null,
          batchSize: null,
          timeoutMs: null,
          isEnabled: true,
          isDefault: true,
        }),
      });
    });
  });

  it("masks custom header values in the model config list", () => {
    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    expect(screen.getByText("User-Agent: ••••••••")).toBeInTheDocument();
    expect(screen.queryByText("KimiCLI/1.44")).not.toBeInTheDocument();
  });

  it("copies the stored model api key on demand from the edit modal", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ apiKey: "sk-test-1234" })),
    );

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByTitle("编辑"));
    expect(screen.getByDisplayValue("••••••••••••")).toBeInTheDocument();

    // 明文不预取：编辑态不拉详情，点击复制时才按需请求专用端点
    await user.click(screen.getByTitle("复制"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/model-api-configs/model-1/key", {
        method: "GET",
      });
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("sk-test-1234");
    });
    // 复制后表单里仍只有掩码，明文不进表单状态
    expect(screen.getByDisplayValue("••••••••••••")).toBeInTheDocument();
  });

  it("falls back when the clipboard api cannot copy the model api key", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn<Clipboard["writeText"]>().mockRejectedValue(new Error("denied"));
    const execCommand = vi.fn<(commandId: string) => boolean>(() => {
      expect(document.querySelector("textarea")).toHaveValue("sk-brand-new-key");
      return true;
    });
    const fetchMock = vi.fn<typeof fetch>();

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByTitle("编辑"));
    const keyInput = screen.getByDisplayValue("••••••••••••");
    await user.type(keyInput, "sk-brand-new-key");

    await waitFor(() => {
      expect(screen.getByTitle("复制")).not.toBeDisabled();
    });

    await user.click(screen.getByTitle("复制"));

    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledWith("copy");
    });
  });

  it("creates a prompt config from the prompt section", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            id: "prompt-2",
            name: "新的聚合摘要提示词",
            type: "cluster_summary",
            prompt: "主题：{{title}}",
            systemPrompt: "总结多条内容",
            templateJson: null,
            temperature: null,
            maxTokens: null,
            topP: null,
            modelApiConfigId: null,
            modelApiConfigName: null,
            isEnabled: true,
            isDefault: false,
            createdAt: "2026-04-20T11:00:00.000Z",
            updatedAt: "2026-04-20T11:00:00.000Z",
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "提示词" }));
    await user.click(screen.getByRole("button", { name: "条目理解" }));
    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    await user.clear(screen.getByLabelText(/配置名称/));
    await user.type(screen.getByLabelText(/配置名称/), "新的条目摘要提示词");
    const userPromptInput = screen.getByRole("textbox", { name: /用户提示词/ });
    await user.clear(userPromptInput);
    await user.type(userPromptInput, "总结单条内容");
    fireEvent.change(userPromptInput, {
      target: { value: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}" },
    });
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/prompt-configs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "新的条目摘要提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          userPrompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          // 条目理解表单预填内置默认评分规则，创建时随配置一起提交。
          templateJson: stringifyQualityRubric(DEFAULT_QUALITY_RUBRIC),
          temperature: null,
          maxTokens: null,
          topP: null,
          modelApiConfigId: null,
          isEnabled: true,
          isDefault: false,
        }),
      });
    });
  });

  it("places item filtering before understanding and submits the editable scope under its stable key", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: "未保存" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);
    await user.click(screen.getByRole("tab", { name: "提示词" }));
    const filter = screen.getByRole("button", { name: "条目初筛" });
    expect(filter.nextElementSibling).toBe(screen.getByRole("button", { name: "条目理解" }));
    await user.click(filter);
    await user.click(screen.getAllByRole("button", { name: /创建配置/ })[0]);
    const scope = screen.getByRole("textbox", { name: "关注范围" });
    expect(scope).toHaveValue(DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE);
    expect(scope).not.toHaveAttribute("readonly");
    await user.type(screen.getByLabelText(/配置名称/), "测试范围");
    await user.click(screen.getByRole("button", { name: "创建" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      type: "item_filter", userPrompt: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE,
      prompt: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE, isDefault: false, modelApiConfigId: null,
    });
  });

  it("hides internal input placeholders from prompt configuration", async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={buildInitialSettings()}
        activeSection="ai-prompt"
        initialPromptType="cluster_merge"
      />,
    );

    expect(screen.queryByText(/内部协议|协议版本/)).not.toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    let dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });
    expect(within(dialog).queryByText(/可使用占位符/)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    await user.click(screen.getByRole("button", { name: "条目理解" }));
    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });
    expect(within(dialog).queryByText(/\{\{maxEvents\}\}/)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    await user.click(screen.getByRole("button", { name: "AI 日报" }));
    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });
    expect(within(dialog).queryByLabelText("系统提示词")).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText("提示词模板")).not.toBeInTheDocument();
    expect(within(dialog).getByText("日报模板")).toBeInTheDocument();
    expect(within(dialog).queryByRole("textbox", { name: /用户提示词/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/这里配置日报的选题/)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("标题规则")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("历史主题识别策略")).toBeInTheDocument();
    expect(within(dialog).queryByText(/不需要填写 candidateId、clusterId、topicId/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/栏目要求用自然语言描述关注范围/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/建议同时说明“关注什么”/)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    await user.click(screen.getByRole("button", { name: "AI 日报审核" }));
    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });
    expect(within(dialog).queryByLabelText("系统提示词")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: /用户提示词/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "查看用户提示词说明" })).toBeInTheDocument();
    expect(within(dialog).getByRole("tooltip")).toHaveTextContent(/事实准确性|重要进展遗漏/);
    expect(within(dialog).getByRole("tooltip")).not.toHaveTextContent(/系统自动准备|判定方式/);
    expect(within(dialog).queryByText(/violation|输入数据|输出格式/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/可使用占位符/)).not.toBeInTheDocument();
  });

  it("keeps prompt advanced settings collapsed and reorders daily report blocks by drag", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            id: "prompt-daily",
            name: "日报拖拽测试",
            type: "daily_report",
            prompt: "日期：{{date}}\n候选内容 JSON：{{articlesJson}}",
            systemPrompt: "compiled",
            templateJson: "{}",
            temperature: null,
            maxTokens: null,
            topP: null,
            modelApiConfigId: null,
            modelApiConfigName: null,
            isUsingDefaultModel: true,
            isEnabled: true,
            isDefault: false,
            createdAt: "2026-04-20T11:00:00.000Z",
            updatedAt: "2026-04-20T11:00:00.000Z",
          },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={buildInitialSettings()}
        activeSection="ai-prompt"
        initialPromptType="daily_report"
      />,
    );

    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    const dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });

    expect(within(dialog).queryByLabelText("温度")).not.toBeInTheDocument();

    const total = within(dialog).getByLabelText("日报推荐总量");
    const maximum = within(dialog).getByLabelText("日报最大总量");
    expect(total).toHaveValue("30");
    expect(maximum).toHaveValue("35");
    fireEvent.change(maximum, { target: { value: "29" } });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("不能超过");
    expect(within(dialog).getByRole("button", { name: "创建" })).toBeDisabled();
    fireEvent.change(maximum, { target: { value: "35" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("其他值得看 推荐条数"), { target: { value: "0" } });
    const dragHandles = within(dialog).getAllByTitle("拖动调整顺序");
    const dataTransfer = {
      effectAllowed: "",
      setData: vi.fn(),
    };
    fireEvent.dragStart(dragHandles[dragHandles.length - 1], { dataTransfer });
    fireEvent.dragOver(dragHandles[0], { dataTransfer });
    fireEvent.drop(dragHandles[0], { dataTransfer });

    await user.clear(within(dialog).getByLabelText(/配置名称/));
    await user.type(within(dialog).getByLabelText(/配置名称/), "日报拖拽测试");
    await user.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/prompt-configs", expect.any(Object));
    });
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const payload = JSON.parse(String(request.body)) as {
      prompt: string;
      userPrompt: string;
      templateJson: string;
    };
    expect(payload.prompt).toBe("");
    expect(payload.userPrompt).toBeNull();
    const template = parseDailyReportTemplateJson(payload.templateJson);
    expect(template).not.toBeNull();
    if (!template) throw new Error("日报模板 JSON 无法解析");
    expect(template.headlineInstruction).toContain("热点事件");
    expect(template.recentTopicRules[0]).toContain("历史主题召回窗口");
    expect(template).toMatchObject({ recommendedTotal: 30, maxTotal: 35 });
    expect(template.blocks[0]).toMatchObject({ title: "其他值得看", recommendedItems: 0 });
  });

  it("confirms before deleting a daily report content block", async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={buildInitialSettings()}
        activeSection="ai-prompt"
        initialPromptType="daily_report"
      />,
    );

    await user.click(screen.getAllByRole("button", { name: /创建配置/i })[0]);
    const dialog = screen.getByRole("dialog", { name: "创建新提示词配置" });

    expect(within(dialog).getByRole("button", { name: "摘要展开" })).toBeInTheDocument();

    await user.click(within(dialog).getAllByTitle("删除内容块")[0]);
    const confirmDialog = screen.getByRole("dialog", { name: "删除内容块" });
    expect(within(confirmDialog).getByText("确定要删除「摘要」吗？删除后需要重新添加并配置。")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "摘要展开" })).toBeInTheDocument();

    await user.click(within(confirmDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "删除内容块" })).not.toBeInTheDocument();

    await user.click(within(dialog).getAllByTitle("删除内容块")[0]);
    await user.click(within(screen.getByRole("dialog", { name: "删除内容块" })).getByRole("button", { name: "删除" }));

    expect(within(dialog).queryByRole("button", { name: "摘要展开" })).not.toBeInTheDocument();
  });

  it("shows the daily report template structure in cards and preview", async () => {
    const user = userEvent.setup();
    const dailyReportConfig = {
      id: "prompt-daily-preview",
      name: "日报模板预览测试",
      type: "daily_report" as const,
      prompt: "日期：{{date}}",
      systemPrompt: "内部编译提示词",
      templateJson: JSON.stringify({
        schemaVersion: 2,
        headlineInstruction: "生成标题",
        recentTopicRules: ["避免重复"],
        globalRules: ["只写事实"],
        blocks: [
          { type: "text", title: "摘要", bodyInstruction: "写摘要" },
          {
            type: "section",
            key: "hot-topics",
            title: "热点事件",
            description: "选择热点",
            required: true,
            minItems: 1,
            maxItems: 3,
            item: {
              bodyInstruction: "写正文",
              notes: [{ label: "重点", required: true, instruction: "说明重点" }],
            },
          },
        ],
      }),
      temperature: null,
      maxTokens: null,
      topP: null,
      modelApiConfigId: null,
      modelApiConfigName: null,
      isUsingDefaultModel: true,
      isEnabled: true,
      isDefault: false,
      createdAt: "2026-04-20T11:00:00.000Z",
      updatedAt: "2026-04-20T11:00:00.000Z",
    };

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={{
          ...buildInitialSettings(),
          promptConfigs: [...buildInitialSettings().promptConfigs, dailyReportConfig],
        }}
        activeSection="ai-prompt"
        initialPromptType="daily_report"
      />,
    );

    expect(screen.getByText("日报模板：")).toBeInTheDocument();
    const blockTitleList = screen.getByRole("list", { name: "内容块标题" });
    expect(within(blockTitleList).getByText("摘要")).toBeInTheDocument();
    expect(within(blockTitleList).getByText("热点事件")).toBeInTheDocument();
    expect(screen.queryByText(/模板 v2/)).not.toBeInTheDocument();
    expect(screen.queryByText("2 个内容块")).not.toBeInTheDocument();

    await user.click(screen.getByTitle("预览"));
    const dialog = screen.getByRole("dialog", { name: "提示词预览 - 日报模板预览测试" });
    expect(within(dialog).queryByText("日报模板预览")).not.toBeInTheDocument();
    expect(within(dialog).getByText("标题规则")).toBeInTheDocument();
    expect(within(dialog).getByText("正文通用规则")).toBeInTheDocument();
    expect(within(dialog).getByText("栏目要求")).toBeInTheDocument();
    expect(within(dialog).getAllByText("正文要求")).toHaveLength(2);
    expect(within(dialog).getByText("重点")).toBeInTheDocument();
    expect(within(dialog).queryByText("固定输出格式")).not.toBeInTheDocument();
  });

  it("keeps prompt advanced settings collapsed when editing existing configs", async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={buildInitialSettings()}
        activeSection="ai-prompt"
        initialPromptType="item_understanding"
      />,
    );

    await user.click(screen.getByTitle("编辑"));
    const dialog = screen.getByRole("dialog", { name: "编辑提示词配置" });

    expect(within(dialog).queryByLabelText("温度")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /高级设置（可选）/ })).toBeInTheDocument();
  });

  it("uses the normalized RSS URL returned by resolve when creating a source", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const fetchMock = createSourceSettingsFetchMock([], (url) => {
      if (url === "/api/admin/settings/sources/resolve") {
        return new Response(
          JSON.stringify({
            source: {
              name: "Resolved Feed",
              rssUrl: "https://feeds.example.com/normalized.xml",
              siteUrl: "https://feeds.example.com",
              suggestedAiParsingEnabled: false,
            },
          }),
        );
      }

      return undefined;
    });

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        onRefresh={refreshSpy}
        initialSettings={{ ...buildInitialSettings(), blacklistKeywords: [], sources: [] }}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "信息源" }));
    await user.click(screen.getByRole("button", { name: "新建信息源" }));
    await user.type(screen.getByLabelText("RSS URL"), "https://feeds.example.com/feed.xml?raw=1");
    await user.click(screen.getByRole("button", { name: "自动填充" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources/resolve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rssUrl: "https://feeds.example.com/feed.xml?raw=1",
        }),
      });
    });

    await user.selectOptions(screen.getByLabelText("所属分组"), "group-1");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Resolved Feed",
          rssUrl: "https://feeds.example.com/normalized.xml",
          siteUrl: "https://feeds.example.com",
          enabled: true,
          aiParsingEnabled: false,
          aggregationEnabled: true, aggregationDetectionEnabled: false,
          weight: 100,
          isPrimary: false,
          groupId: "group-1",
        }),
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "新建信息源" })).not.toBeInTheDocument();
    });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("filters the source list by name, group and enabled status", async () => {
    const user = userEvent.setup();
    const sources = [
      buildInitialSettings().sources[0],
      {
        id: "source-2",
        name: "Infra Feed",
        rssUrl: "https://infra.example.com/rss.xml",
        siteUrl: "https://infra.example.com",
        enabled: false,
        aiParsingEnabled: false,
        aggregationEnabled: false, aggregationDetectionEnabled: false,
        groupId: null,
        groupName: null,
        lastItemCreatedAt: null,
      },
    ];
    const fetchMock = createSourceSettingsFetchMock(sources);
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        initialSettings={{
          ...buildInitialSettings(),
          sources,
        }}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "信息源" }));
    const sourcesPanel = screen.getByRole("tabpanel");

    expect(await screen.findByText("Existing Source")).toBeInTheDocument();
    expect(screen.getByText("Infra Feed")).toBeInTheDocument();
    expect(screen.queryByText("https://example.com/feed.xml")).not.toBeInTheDocument();
    expect(screen.queryByText("ID：source-1")).not.toBeInTheDocument();
    expect(within(sourcesPanel).getByText("站点信息")).toBeInTheDocument();

    await user.type(within(sourcesPanel).getByLabelText("RSS源名称"), "Infra");
    await waitFor(() => {
      expect(screen.queryByText("Existing Source")).not.toBeInTheDocument();
      expect(screen.getByText("Infra Feed")).toBeInTheDocument();
    });

    await user.clear(within(sourcesPanel).getByLabelText("RSS源名称"));
    await user.selectOptions(within(sourcesPanel).getByLabelText("是否启用"), "true");
    await waitFor(() => {
      expect(screen.getByText("Existing Source")).toBeInTheDocument();
      expect(screen.queryByText("Infra Feed")).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/settings/sources?page=1&pageSize=10&enabled=true",
    );

    await user.selectOptions(within(sourcesPanel).getByLabelText("分组"), "__ungrouped__");
    await waitFor(() => {
      expect(screen.queryByText("Existing Source")).not.toBeInTheDocument();
    });
  });

  it("refreshes the current source query after editing a source", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const sources = [
      buildInitialSettings().sources[0],
      {
        id: "source-2",
        name: "Infra Feed",
        rssUrl: "https://infra.example.com/rss.xml",
        siteUrl: "https://infra.example.com",
        enabled: false,
        aiParsingEnabled: false,
        aggregationEnabled: false, aggregationDetectionEnabled: false,
        groupId: null,
        groupName: null,
        lastItemCreatedAt: null,
      },
    ];
    const fetchMock = createSourceSettingsFetchMock(sources);
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        onRefresh={refreshSpy}
        initialSettings={{
          ...buildInitialSettings(),
          sources,
        }}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "信息源" }));
    const sourcesPanel = screen.getByRole("tabpanel");
    await user.type(within(sourcesPanel).getByLabelText("RSS源名称"), "Infra");
    await user.selectOptions(within(sourcesPanel).getByLabelText("是否启用"), "false");

    await waitFor(() => {
      expect(screen.getByText("Infra Feed")).toBeInTheDocument();
      expect(screen.queryByText("Existing Source")).not.toBeInTheDocument();
    });

    await user.click(within(sourcesPanel).getByTitle("编辑"));
    const dialog = screen.getByRole("dialog", { name: "编辑信息源" });
    await user.clear(within(dialog).getByLabelText("名称"));
    await user.type(within(dialog).getByLabelText("名称"), "Infra Feed Updated");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources/source-2", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Infra Feed Updated",
          rssUrl: "https://infra.example.com/rss.xml",
          siteUrl: "https://infra.example.com",
          enabled: false,
          aiParsingEnabled: false,
          aggregationEnabled: false, aggregationDetectionEnabled: false,
          weight: 100,
          isPrimary: false,
          groupId: null,
        }),
      });
    });

    await waitFor(() => {
      const sourceListFetchUrls = fetchMock.mock.calls
        .filter(([input, init]) => {
          const parsedUrl = new URL(getFetchUrl(input), "http://localhost");
          return (init?.method ?? "GET") === "GET" && parsedUrl.pathname === "/api/admin/settings/sources";
        })
        .map(([input]) => getFetchUrl(input));
      expect(sourceListFetchUrls[sourceListFetchUrls.length - 1]).toBe(
        "/api/admin/settings/sources?page=1&pageSize=10&search=Infra&enabled=false",
      );
    });
    expect(screen.queryByRole("dialog", { name: "编辑信息源" })).not.toBeInTheDocument();
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it.each([0, 100, 101, 1001])("exports all %i sources with OPML metadata", async (count) => {
    const user = userEvent.setup();
    const createObjectUrl = vi.fn<(object: Blob | MediaSource) => string>(() => "blob:opml");
    const revokeObjectUrl = vi.fn();
    const click = vi.fn();
    const appendChild = vi.spyOn(document.body, "appendChild");

    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrl,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    });

    const sources = Array.from({ length: count }, (_, i) => ({
      ...buildInitialSettings().sources[0], id: String(i), name: "A & B", rssUrl: `https://example.com/rss?id=${i}&type=rss`,
      groupId: i % 2 ? null : "group-1", enabled: i % 2 === 0, weight: 123, isPrimary: true,
    }));
    const fetchMock = createSourceSettingsFetchMock(sources);
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    const createElement = vi.spyOn(document, "createElement");
    createElement.mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const element = document.createElementNS("http://www.w3.org/1999/xhtml", tagName) as HTMLElement;
      if (tagName === "a") {
        Object.defineProperty(element, "click", { value: click });
      }
      return options ? (document.createElementNS("http://www.w3.org/1999/xhtml", tagName, options) as HTMLElement) : element;
    });

    await user.click(screen.getByRole("tab", { name: "信息源" }));
    if (!count) {
      expect(screen.getByRole("button", { name: "导出 OPML" })).toBeDisabled();
      expect(createObjectUrl).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "导出 OPML" })).not.toBeDisabled();
    });
    await user.click(screen.getByRole("button", { name: "导出 OPML" }));

    await waitFor(() => expect(createObjectUrl).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("pageSize=100"))).toHaveLength(
      Math.max(1, Math.ceil(count / 100)),
    );
    const blob = createObjectUrl.mock.calls[0][0] as Blob;
    const text = await blob.text();

    expect(text).toContain('xmlns:infinitum="https://infinitum.app/opml"');
    const xml = new DOMParser().parseFromString(text, "application/xml");
    expect(xml.querySelector("parsererror")).toBeNull();
    expect(xml.querySelectorAll("outline[xmlUrl]")).toHaveLength(count);
    expect(xml.querySelectorAll('outline[text="Core"] > outline')).toHaveLength(Math.ceil(count / 2));
    expect(xml.querySelectorAll('body > outline[xmlUrl]')).toHaveLength(Math.floor(count / 2));
    expect(text).toContain('text="A &amp; B"');
    expect(text).toContain('infinitum:enabled="false"');
    expect(text).toContain('infinitum:aiParsingEnabled="true"');
    expect(text).toContain('infinitum:aggregationEnabled="true"');
    expect(text).toContain('infinitum:weight="123"');
    expect(text).toContain('infinitum:isPrimary="true"');
    expect(appendChild).toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:opml");
  });

  it.each(["http", "empty", "duplicate", "total", "page", "group", "structure"])(
    "aborts OPML before download on invalid second page (%s)", async (failure) => {
      const sources = Array.from({ length: 201 }, (_, i) => ({ ...buildInitialSettings().sources[0], id: String(i) }));
      const base = createSourceSettingsFetchMock(sources);
      const create = vi.fn();
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: create });
      vi.stubGlobal("fetch", async (url: string) => {
        const response = await base(url);
        if (!url.endsWith("page=2&pageSize=100")) return response;
        if (failure === "http") return new Response(null, { status: 500 });
        const data = await response.json();
        if (failure === "empty") data.sources = [];
        if (failure === "duplicate") data.sources[0].id = "0";
        if (failure === "total") data.total++;
        if (failure === "page") data.page--;
        if (failure === "group") data.sources[0].groupId = "missing";
        if (failure === "structure") data.sources = null;
        return Response.json(data);
      });
      renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);
      fireEvent.click(screen.getByRole("tab", { name: "信息源" }));
      const button = screen.getByRole("button", { name: "导出 OPML" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      expect(await screen.findByText("OPML 导出失败，请刷新后重试")).toBeInTheDocument();
      expect(create).not.toHaveBeenCalled();
      expect(base.mock.calls.some(([url]) => String(url).includes("page=3&"))).toBe(false);
    },
  );

  it("requires confirmation before deleting a source", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const fetchMock = createSourceSettingsFetchMock(buildInitialSettings().sources);

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel onRefresh={refreshSpy} initialSettings={buildInitialSettings()} />,
    );

    await user.click(screen.getByRole("tab", { name: "信息源" }));

    const sourcesPanel = screen.getByRole("tabpanel");
    await user.click(within(sourcesPanel).getByTitle("删除"));

    const deleteDialog = screen.getByRole("dialog", { name: "确认删除信息源" });
    expect(within(deleteDialog).getByText(/Existing Source/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/admin/settings/sources/source-1",
      expect.objectContaining({ method: "DELETE" }),
    );

    await user.click(within(deleteDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "确认删除信息源" })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/admin/settings/sources/source-1",
      expect.objectContaining({ method: "DELETE" }),
    );

    await user.click(within(sourcesPanel).getByTitle("删除"));
    await user.click(
      within(screen.getByRole("dialog", { name: "确认删除信息源" })).getByRole("button", {
        name: "确认删除",
      }),
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources/source-1", {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "确认删除信息源" })).not.toBeInTheDocument();
    });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("renders the Lumina-like group management list and creates a group from the header action", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ok: true })));

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel onRefresh={refreshSpy} initialSettings={buildInitialSettings()} />,
    );

    await user.click(screen.getByRole("tab", { name: "分组" }));

    const groupsPanel = screen.getByRole("tabpanel");

    expect(within(groupsPanel).getByText("分组列表")).toBeInTheDocument();
    expect(within(groupsPanel).getByRole("button", { name: "+ 新增分组" })).toBeInTheDocument();
    expect(within(groupsPanel).getByText("Core")).toBeInTheDocument();
    expect(
      within(groupsPanel).queryByText("用于组织信息源与 OPML 导入结果"),
    ).not.toBeInTheDocument();

    await user.click(within(groupsPanel).getByRole("button", { name: "+ 新增分组" }));
    await user.type(screen.getByPlaceholderText("新分组名称"), "Infra");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/groups", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Infra",
        }),
      });
    });

    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("links a source to a group from the group management row", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const initialSettings = buildInitialSettings();
    const targetSource = {
      id: "source-2",
      name: "Other Source",
      rssUrl: "https://other.example.com/feed.xml",
      siteUrl: "https://other.example.com",
      enabled: true,
      aiParsingEnabled: true,
      aggregationEnabled: false, aggregationDetectionEnabled: false,
      groupId: null,
      groupName: null,
      lastItemCreatedAt: null,
    };
    const fetchMock = createSourceSettingsFetchMock([...initialSettings.sources, targetSource]);

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel
        onRefresh={refreshSpy}
        initialSettings={{
          ...initialSettings,
          sources: [...initialSettings.sources, targetSource],
        }}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "分组" }));
    await user.click(screen.getByRole("button", { name: "关联信息源：Core" }));

    const dialog = await screen.findByRole("dialog", { name: "关联信息源：Core" });
    await user.type(within(dialog).getByLabelText("搜索信息源"), "Other");

    await waitFor(() => {
      expect(within(dialog).getByText("Other Source")).toBeInTheDocument();
      expect(within(dialog).getByText("当前分组：未分组")).toBeInTheDocument();
    });

    await user.click(within(dialog).getByRole("button", { name: "关联到 Core" }));

    const confirmDialog = await screen.findByRole("dialog", { name: "确认关联信息源" });
    expect(
      within(confirmDialog).getByText("确认将「Other Source」关联到「Core」？"),
    ).toBeInTheDocument();
    await user.click(within(confirmDialog).getByRole("button", { name: "确认" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources/source-2", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Other Source",
          rssUrl: "https://other.example.com/feed.xml",
          siteUrl: "https://other.example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: false, aggregationDetectionEnabled: false,
          weight: 100,
          isPrimary: false,
          groupId: "group-1",
        }),
      });
    });

    await waitFor(() => {
      expect(within(dialog).getByText("当前分组：Core")).toBeInTheDocument();
    });
    expect(within(dialog).getByRole("button", { name: "取消关联" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "确认关联信息源" })).not.toBeInTheDocument();
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("unlinks an already associated source from the group management dialog", async () => {
    const user = userEvent.setup();
    const refreshSpy = vi.fn();
    const initialSettings = buildInitialSettings();
    const fetchMock = createSourceSettingsFetchMock(initialSettings.sources);

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <AdminSettingsPanel onRefresh={refreshSpy} initialSettings={initialSettings} />,
    );

    await user.click(screen.getByRole("tab", { name: "分组" }));
    await user.click(screen.getByRole("button", { name: "关联信息源：Core" }));

    const dialog = await screen.findByRole("dialog", { name: "关联信息源：Core" });
    expect(within(dialog).getByText("Existing Source")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "取消关联" }));

    const confirmDialog = await screen.findByRole("dialog", { name: "确认取消关联" });
    expect(
      within(confirmDialog).getByText("确认取消「Existing Source」与「Core」的分组关联？"),
    ).toBeInTheDocument();
    await user.click(within(confirmDialog).getByRole("button", { name: "确认" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/sources/source-1", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Existing Source",
          rssUrl: "https://example.com/feed.xml",
          siteUrl: "https://example.com",
          enabled: true,
          aiParsingEnabled: true,
          aggregationEnabled: true, aggregationDetectionEnabled: false,
          weight: 100,
          isPrimary: false,
          groupId: null,
        }),
      });
    });

    await waitFor(() => {
      expect(within(dialog).getByText("当前分组：未分组")).toBeInTheDocument();
    });
    expect(within(dialog).getByRole("button", { name: "关联到 Core" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "确认取消关联" })).not.toBeInTheDocument();
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("renders the Lumina-like blacklist layout and keeps the original save payload", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ok: true })));

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "黑名单" }));

    const blacklistPanel = screen.getByRole("tabpanel");

    expect(within(blacklistPanel).getAllByText("黑名单").length).toBeGreaterThan(0);
    expect(within(blacklistPanel).getByText("配置关键词黑名单过滤规则")).toBeInTheDocument();
    expect(within(blacklistPanel).queryByText("规则黑名单")).not.toBeInTheDocument();
    expect(within(blacklistPanel).queryByText("已生效")).not.toBeInTheDocument();

    const editorRegion = screen.getByRole("region", { name: "黑名单关键词编辑区" });
    const textarea = within(editorRegion).getByLabelText("关键词列表");

    expect(textarea).toHaveValue("layoffs");
    expect(textarea).toHaveAttribute("placeholder", "每行一个黑名单关键词");
    expect(within(editorRegion).getByText("?")).toBeInTheDocument();

    await user.clear(textarea);
    await user.type(textarea, " layoffs \n\n funding ");
    await user.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/blacklist", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          keywords: ["layoffs", "funding"],
        }),
      });
    });
  });

  it("loads and saves the dynamic ingestion window through the schedule API", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          schedule: {
            ...buildInitialSettings().taskSchedule,
            enabled: false,
            cronExpression: "*/15 * * * *",
            sourceConcurrency: 4,
            fullTextFetchThreshold: 120,
            aggregationSplitMaxEvents: 12,
            processingWindowDays: 30,
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    expect(screen.getByRole("tab", { name: "正文解析" })).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.at(-3)).toHaveAccessibleName("采集任务");
    expect(tabs.at(-2)).toHaveAccessibleName("日报任务");
    expect(tabs.at(-1)).toHaveAccessibleName("清理任务");

    await user.click(screen.getByRole("tab", { name: "采集任务" }));

    const taskPanel = screen.getByRole("tabpanel");

    expect(within(taskPanel).getByText("采集任务")).toBeInTheDocument();
    expect(within(taskPanel).queryByText("默认抓取任务")).not.toBeInTheDocument();
    expect(within(taskPanel).queryByText("调度状态")).not.toBeInTheDocument();
    expect(within(taskPanel).queryByDisplayValue("调度器在线")).not.toBeInTheDocument();
    expect(within(taskPanel).queryByDisplayValue("已成功")).not.toBeInTheDocument();
    expect(within(taskPanel).getByLabelText("采集 Cron 表达式")).toHaveValue("0 * * * *");
    expect(within(taskPanel).getByLabelText("源抓取并发")).toHaveValue(2);
    expect(within(taskPanel).getByLabelText("正文补抓阈值")).toHaveValue(80);
    expect(within(taskPanel).getByLabelText("单条聚合拆分上限")).toHaveValue(20);
    expect(within(taskPanel).getByLabelText("处理时间窗（天）")).toHaveValue(10);

    await user.clear(within(taskPanel).getByLabelText("采集 Cron 表达式"));
    await user.type(within(taskPanel).getByLabelText("采集 Cron 表达式"), "*/15 * * * *");
    await user.clear(within(taskPanel).getByLabelText("源抓取并发"));
    await user.type(within(taskPanel).getByLabelText("源抓取并发"), "4");
    await user.clear(within(taskPanel).getByLabelText("正文补抓阈值"));
    await user.type(within(taskPanel).getByLabelText("正文补抓阈值"), "120");
    await user.clear(within(taskPanel).getByLabelText("单条聚合拆分上限"));
    await user.type(within(taskPanel).getByLabelText("单条聚合拆分上限"), "12");
    await user.clear(within(taskPanel).getByLabelText("处理时间窗（天）"));
    await user.type(within(taskPanel).getByLabelText("处理时间窗（天）"), "30");
    await user.click(within(taskPanel).getByLabelText("启用默认抓取任务"));
    await user.click(within(taskPanel).getAllByRole("button", { name: "保存配置" })[0]!);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/monitor/schedule/ingestion-default", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          enabled: false,
          cronExpression: "*/15 * * * *",
          sourceConcurrency: 4,
          fullTextFetchThreshold: 120,
          perSourceItemLimit: 20,
          ingestionBatchLimit: 100,
          aggregationSplitMaxEvents: 12,
          processingWindowDays: 30,
        }),
      });
    });
    expect(within(taskPanel).getByLabelText("处理时间窗（天）")).toHaveValue(30);
  });

  it("submits content extraction settings from the dedicated section", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            ...buildInitialSettings().contentExtraction,
            jinaEnabled: true,
            timeoutMs: 20000,
            maxChars: 1200,
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "正文解析" }));

    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText("正文解析")).toBeInTheDocument();

    expect(within(panel).queryByLabelText("最小有效字符数")).not.toBeInTheDocument();
    const maximum = within(panel).getByLabelText("最大保留字符数");
    const save = within(panel).getByRole("button", { name: "保存配置" });
    expect(save).toBeDisabled();
    await user.clear(maximum);
    await user.type(maximum, "1200");
    expect(save).toBeEnabled();
    await user.selectOptions(within(panel).getByLabelText("解析策略"), "jina");
    await user.type(within(panel).getByLabelText("API Key"), "jina_test_key");
    await user.clear(within(panel).getByLabelText("请求超时"));
    await user.type(within(panel).getByLabelText("请求超时"), "20000");
    await user.click(within(panel).getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/content-extraction", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jinaEnabled: true,
          jinaBaseUrl: "https://r.jina.ai/",
          jinaApiKey: "jina_test_key",
          jinaApiKeyMode: "replace",
          timeoutMs: 20000,
          concurrency: 1,
          rpmLimit: 10,
          maxPerRun: 20,
          maxChars: 1200,
        }),
      });
    });
    await screen.findByText("正文解析设置已保存。");
    expect(maximum).toHaveValue(1200);
    expect(save).toBeDisabled();
    await waitForElementToBeRemoved(() => screen.queryByText("正文解析设置已保存。"), { timeout: 4000 });
  });

  it("submits event briefing display settings without preference fields", async () => {
    const user = userEvent.setup();
    const savedEventBriefing = {
      config: {
        ...buildInitialSettings().eventBriefing.config,
        minRankScore: 20,
        channels: [
          {
            id: "important",
            name: "重点事件",
            sourceGroupIds: [],
            enabled: true,
            sortOrder: 0,
          },
          {
            id: "channel-test",
            name: "观点实践",
            sourceGroupIds: ["group-1"],
            enabled: true,
            sortOrder: 1,
          },
        ],
      },
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);

      if (url === "/api/admin/settings/event-briefing" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ eventBriefing: savedEventBriefing }));
      }

      return new Response(JSON.stringify({ error: "unexpected request" }), { status: 500 });
    });

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "速览配置" }));

    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText("配置速览的展示规则和频道。")).toBeInTheDocument();
    expect(within(panel).queryByText("事件偏好")).not.toBeInTheDocument();
    expect(within(panel).getByText("速览频道")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "偏好建议" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "新增规则" })).not.toBeInTheDocument();
    expect(within(panel).queryByLabelText("加权上限")).not.toBeInTheDocument();
    expect(within(panel).queryByLabelText("降权上限")).not.toBeInTheDocument();

    await user.clear(within(panel).getByLabelText("最低入选分"));
    await user.type(within(panel).getByLabelText("最低入选分"), "20");
    vi.stubGlobal("crypto", { randomUUID: () => "test-channel-id" });
    expect(within(panel).getByRole("columnheader", { name: "日报配额" })).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "新增频道" }));
    const dialog = screen.getByRole("dialog", { name: "新增频道" });
    const newChannelNameInput = within(dialog).getByLabelText("频道名称");
    await user.clear(newChannelNameInput);
    await user.type(newChannelNameInput, "观点实践");
    await user.selectOptions(within(dialog).getByLabelText("候选来源组"), ["group-1"]);
    const quotaInput = within(dialog).getByLabelText("日报配额");
    expect(quotaInput).toHaveAttribute("placeholder", "留空自动分配");
    await user.type(quotaInput, "25");
    await user.click(within(dialog).getByRole("button", { name: "添加" }));
    expect(within(panel).getByText("观点实践")).toBeInTheDocument();
    expect(within(panel).getByText("Core")).toBeInTheDocument();
    expect(within(panel).getByText("25")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/settings/event-briefing", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          config: {
            minRankScore: 20,
            channels: [
              {
                id: "important",
                name: "重点事件",
                sourceGroupIds: [],
                enabled: true,
                sortOrder: 0,
                dailyReportMinQuota: null,
              },
              {
                id: "channel-test-cha",
                name: "观点实践",
                sourceGroupIds: ["group-1"],
                enabled: true,
                sortOrder: 1,
                dailyReportMinQuota: 25,
              },
            ],
          },
        }),
      });
    });
    await screen.findByText("速览配置已保存。");
  });

  it("submits the daily report schedule candidate limit", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          schedule: {
            ...buildInitialSettings().dailyReportSchedule,
            enabled: true,
            cronExpression: "0 9 * * *",
            dailyReportCandidateLimit: 80,
            dailyReportOffsetDays: 1,
            dailyReportAutoPublish: true,
            dailyReportChannelIds: ["important"],
          },
        }),
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<AdminSettingsPanel initialSettings={buildInitialSettings()} />);

    await user.click(screen.getByRole("tab", { name: "日报任务" }));

    const taskPanel = screen.getByRole("tabpanel");

    expect(within(taskPanel).queryByText("下次运行")).not.toBeInTheDocument();
    expect(within(taskPanel).getByLabelText("T-")).toHaveValue(0);
    expect(within(taskPanel).getByLabelText("候选内容上限")).toHaveValue(120);
    expect(within(taskPanel).getByLabelText("历史主题召回天数")).toHaveValue(7);
    expect(within(taskPanel).getByLabelText("日报候选频道")).toHaveValue(["important"]);

    await user.click(within(taskPanel).getByLabelText("启用 AI 日报任务"));
    await user.clear(within(taskPanel).getByLabelText("日报 Cron 表达式"));
    await user.type(within(taskPanel).getByLabelText("日报 Cron 表达式"), "0 9 * * *");
    await user.clear(within(taskPanel).getByLabelText("T-"));
    await user.type(within(taskPanel).getByLabelText("T-"), "1");
    await user.clear(within(taskPanel).getByLabelText("候选内容上限"));
    await user.type(within(taskPanel).getByLabelText("候选内容上限"), "80");
    await user.click(within(taskPanel).getByLabelText("生成后自动发布 AI 日报"));
    await user.selectOptions(within(taskPanel).getByLabelText("日报候选频道"), ["important"]);
    await user.click(within(taskPanel).getAllByRole("button", { name: "保存配置" })[1]!);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/monitor/schedule/daily-report-default", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          cronExpression: "0 9 * * *",
          dailyReportCandidateLimit: 80,
          dailyReportPlanningBatchSize: null,
          dailyReportOffsetDays: 1,
          dailyReportRecentTopicLookbackDays: 7,
          dailyReportAutoPublish: true,
          dailyReportChannelIds: ["important"],
        }),
      });
    });
  });
});
