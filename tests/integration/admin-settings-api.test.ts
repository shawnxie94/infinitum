import { afterEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";

const requireAdmin = vi.fn();
const readAdminSettings = vi.fn();
const createModelApiConfig = vi.fn();
const createPromptConfig = vi.fn();
const getModelApiConfig = vi.fn();
const updatePromptConfig = vi.fn();
const createHeaderLink = vi.fn();
const updateEventBriefingConfig = vi.fn();

vi.mock("@/lib/admin/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/admin/session")>();

  return {
    ...actual,
    requireAdmin,
  };
});

vi.mock("@/lib/settings/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/service")>();

  return {
    ...actual,
    createModelApiConfig,
    createPromptConfig,
    createHeaderLink,
    updateEventBriefingConfig,
    getModelApiConfig,
    getModelApiConfigSecret: vi.fn(),
    updatePromptConfig,
  };
});

vi.mock("@/lib/settings/runtime-service", () => ({ readAdminSettings }));

afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

describe("/api/admin/settings", () => {
  it("returns the settings payload for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    readAdminSettings.mockResolvedValue({
      modelApiConfigs: [
        {
          id: "model-1",
          name: "默认模型配置",
          baseUrl: "https://example.com/v1",
          modelName: "gpt-test",
          ingestionItemConcurrency: 3,
          apiKeyMasked: "••••••••••••",
          hasApiKey: true,
          isEnabled: true,
          isDefault: true,
          createdAt: "2026-04-20T10:00:00.000Z",
          updatedAt: "2026-04-20T10:00:00.000Z",
        },
      ],
      promptConfigs: [
        {
          id: "prompt-1",
          name: "默认条目摘要提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          systemPrompt: "摘要内容",
          temperature: null,
          maxTokens: null,
          topP: null,
          modelApiConfigId: "model-1",
          modelApiConfigName: "默认模型配置",
          isUsingDefaultModel: false,
          isEnabled: true,
          isDefault: true,
          createdAt: "2026-04-20T10:00:00.000Z",
          updatedAt: "2026-04-20T10:00:00.000Z",
        },
      ],
      blacklistKeywords: ["layoffs"],
      taskSchedule: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        lastHeartbeatAt: "2026-04-20T10:00:00.000Z",
        lastRunStartedAt: "2026-04-20T10:00:00.000Z",
        lastRunFinishedAt: "2026-04-20T10:05:00.000Z",
        lastRunStatus: "succeeded",
        nextRunAt: "2026-04-20T11:00:00.000Z",
        isHeartbeatStale: false,
      },
      groups: [{ id: "group-1", name: "Core" }],
      sources: [],
    });

    const { GET } = await import("@/app/api/admin/settings/route");
    const response = await GET();
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.modelApiConfigs[0].apiKeyMasked).toBe("••••••••••••");
    expect(json.promptConfigs[0].type).toBe("item_understanding");
    expect(json.taskSchedule.key).toBe("ingestion_default");
  });

  it("never returns the raw api key from the single model config detail endpoint", async () => {
    requireAdmin.mockResolvedValue(undefined);
    getModelApiConfig.mockResolvedValue({
      id: "model-1",
      name: "默认模型配置",
      baseUrl: "https://example.com/v1",
      modelName: "gpt-test",
      ingestionItemConcurrency: 3,
      apiKeyMasked: "••••••••••••",
      hasApiKey: true,
      isEnabled: true,
      isDefault: true,
      createdAt: "2026-04-20T10:00:00.000Z",
      updatedAt: "2026-04-20T10:00:00.000Z",
    });

    const { GET } = await import("@/app/api/admin/settings/model-api-configs/[id]/route");
    const response = await GET(new Request("http://localhost/api/admin/settings/model-api-configs/model-1"), {
      params: Promise.resolve({ id: "model-1" }),
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.apiKeyMasked).toBe("••••••••••••");
    // 明文 key 不经详情接口出库（编辑表单只回显掩码）
    expect(json.apiKeyRaw).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain("sk-test-1234");
  });

  it("serves the stored api key from the dedicated copy endpoint for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    const { getModelApiConfigSecret } = await import("@/lib/settings/service");
    vi.mocked(getModelApiConfigSecret).mockResolvedValue({ apiKey: "sk-test-1234" });

    const { GET } = await import("@/app/api/admin/settings/model-api-configs/[id]/key/route");
    const response = await GET(new Request("http://localhost/api/admin/settings/model-api-configs/model-1/key"), {
      params: Promise.resolve({ id: "model-1" }),
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.apiKey).toBe("sk-test-1234");
    expect(getModelApiConfigSecret).toHaveBeenCalledWith("model-1");
  });

  it("rejects the api key copy endpoint for anonymous visitors", async () => {
    requireAdmin.mockRejectedValue(new Error("Unauthorized"));

    const { GET } = await import("@/app/api/admin/settings/model-api-configs/[id]/key/route");
    const response = await GET(new Request("http://localhost/api/admin/settings/model-api-configs/model-1/key"), {
      params: Promise.resolve({ id: "model-1" }),
    });

    expect(response.status).toBe(401);
  });

  it("creates model api configs for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createModelApiConfig.mockResolvedValue({ id: "model-1" });

    const { POST } = await import("@/app/api/admin/settings/model-api-configs/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/model-api-configs", {
        method: "POST",
        body: JSON.stringify({
          name: "默认模型配置",
          baseUrl: "https://example.com/v1",
          apiKey: "sk-test",
          modelName: "gpt-4.1-mini",
          ingestionItemConcurrency: 4,
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(createModelApiConfig).toHaveBeenCalledWith({
      type: "chat",
      name: "默认模型配置",
      baseUrl: "https://example.com/v1",
      apiKey: "sk-test",
      apiKeyMode: "replace",
      modelName: "gpt-4.1-mini",
      ingestionItemConcurrency: 4,
      customHeaders: {},
      customRequestParams: {},
      dimensions: null,
      batchSize: null,
      timeoutMs: null,
      isEnabled: true,
      isDefault: true,
    });
  });

  it("creates header links for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createHeaderLink.mockResolvedValue({
      id: "header-link-aff",
      label: "AFF",
      url: "https://shawnxie.top/aff/",
      enabled: true,
      sortOrder: 0,
      openInNewTab: true,
      rel: "sponsored noopener noreferrer",
      createdAt: "2026-06-28T00:00:00.000Z",
      updatedAt: "2026-06-28T00:00:00.000Z",
    });

    const { POST } = await import("@/app/api/admin/settings/header-links/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/header-links", {
        method: "POST",
        body: JSON.stringify({
          label: "AFF",
          url: "https://shawnxie.top/aff/",
          enabled: true,
          sortOrder: 0,
          openInNewTab: true,
          rel: "sponsored noopener noreferrer",
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );
    const json = await response.json();

    expect(response.status).toBe(201);
    expect(json.link.label).toBe("AFF");
    expect(createHeaderLink).toHaveBeenCalledWith({
      label: "AFF",
      url: "https://shawnxie.top/aff/",
      enabled: true,
      sortOrder: 0,
      openInNewTab: true,
      rel: "sponsored noopener noreferrer",
    });
  });

  it("updates event briefing settings for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    updateEventBriefingConfig.mockResolvedValue({
      id: "event-briefing-config",
      minRankScore: 10,
      channels: [
        {
          id: "important",
          name: "重点事件",
          sourceGroupIds: [],
          enabled: true,
          sortOrder: 0,
        },
      ],
      createdAt: "2026-06-30T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });

    const { PATCH } = await import("@/app/api/admin/settings/event-briefing/route");
    const response = await PATCH(
      new Request("http://localhost/api/admin/settings/event-briefing", {
        method: "PATCH",
        body: JSON.stringify({
          config: {
            minRankScore: 10,
            channels: [
              {
                id: "important",
                name: "重点事件",
                sourceGroupIds: [],
                enabled: true,
                sortOrder: 0,
              },
            ],
          },
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.eventBriefing.config.minRankScore).toBe(10);
    expect(updateEventBriefingConfig).toHaveBeenCalledWith({
      minRankScore: 10,
      channels: [
        {
          id: "important",
          name: "重点事件",
          sourceGroupIds: [],
          enabled: true,
          sortOrder: 0,
        },
      ],
    });
  });

  it("creates prompt configs for admins", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createPromptConfig.mockResolvedValue({ id: "prompt-1" });

    const { POST } = await import("@/app/api/admin/settings/prompt-configs/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/prompt-configs", {
        method: "POST",
        body: JSON.stringify({
          name: "默认条目摘要提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          systemPrompt: "摘要内容",
          temperature: null,
          maxTokens: null,
          topP: null,
          modelApiConfigId: "model-1",
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(createPromptConfig).toHaveBeenCalledWith({
      name: "默认条目摘要提示词",
      type: "item_understanding",
      prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
      systemPrompt: "摘要内容",
      temperature: null,
      maxTokens: null,
      topP: null,
      modelApiConfigId: "model-1",
      isEnabled: true,
      isDefault: true,
    });
  });

  it("accepts cluster merge prompt configs", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createPromptConfig.mockResolvedValue({ id: "prompt-merge" });

    const { POST } = await import("@/app/api/admin/settings/prompt-configs/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/prompt-configs", {
        method: "POST",
        body: JSON.stringify({
          name: "默认聚合合并提示词",
          type: "cluster_merge",
          prompt: "候选聚合 Pair JSON：{{clustersJson}}",
          systemPrompt: "聚合合并系统提示词",
          temperature: 0,
          maxTokens: 2000,
          topP: null,
          modelApiConfigId: null,
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(createPromptConfig).toHaveBeenCalledWith({
      name: "默认聚合合并提示词",
      type: "cluster_merge",
      prompt: "候选聚合 Pair JSON：{{clustersJson}}",
      systemPrompt: "聚合合并系统提示词",
      temperature: 0,
      maxTokens: 2000,
      topP: null,
      modelApiConfigId: null,
      isEnabled: true,
      isDefault: true,
    });
  });

  it("accepts aggregation split prompt configs", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createPromptConfig.mockResolvedValue({ id: "prompt-aggregation" });

    const { POST } = await import("@/app/api/admin/settings/prompt-configs/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/prompt-configs", {
        method: "POST",
        body: JSON.stringify({
          name: "默认聚合拆分提示词",
          type: "item_understanding",
          prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
          systemPrompt: "聚合拆分系统提示词",
          temperature: 0,
          maxTokens: 8000,
          topP: null,
          modelApiConfigId: null,
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(createPromptConfig).toHaveBeenCalledWith({
      name: "默认聚合拆分提示词",
      type: "item_understanding",
      prompt: "标题：{{title}}\n来源：{{sourceName}}\n正文：{{inputText}}",
      systemPrompt: "聚合拆分系统提示词",
      temperature: 0,
      maxTokens: 8000,
      topP: null,
      modelApiConfigId: null,
      isEnabled: true,
      isDefault: true,
    });
  });

  it("passes daily report templateJson to the prompt config service", async () => {
    requireAdmin.mockResolvedValue(undefined);
    createPromptConfig.mockResolvedValue({ id: "prompt-daily" });

    const { POST } = await import("@/app/api/admin/settings/prompt-configs/route");
    const response = await POST(
      new Request("http://localhost/api/admin/settings/prompt-configs", {
        method: "POST",
        body: JSON.stringify({
          name: "结构化日报提示词",
          type: "daily_report",
          prompt: "日期：{{date}}\n候选内容 JSON：{{articlesJson}}",
          systemPrompt: "编译后的系统提示词",
          templateJson: "{\"opening\":{\"label\":\"摘要\"}}",
          temperature: 0,
          maxTokens: 8000,
          topP: null,
          modelApiConfigId: null,
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    expect(response.status).toBe(201);
    expect(createPromptConfig).toHaveBeenCalledWith({
      name: "结构化日报提示词",
      type: "daily_report",
      prompt: "日期：{{date}}\n候选内容 JSON：{{articlesJson}}",
      systemPrompt: "编译后的系统提示词",
      templateJson: "{\"opening\":{\"label\":\"摘要\"}}",
      temperature: 0,
      maxTokens: 8000,
      topP: null,
      modelApiConfigId: null,
      isEnabled: true,
      isDefault: true,
    });
  });

  it("updates cluster merge prompt configs", async () => {
    requireAdmin.mockResolvedValue(undefined);
    updatePromptConfig.mockResolvedValue({ id: "prompt-merge" });

    const { PUT } = await import("@/app/api/admin/settings/prompt-configs/[id]/route");
    const response = await PUT(
      new Request("http://localhost/api/admin/settings/prompt-configs/prompt-merge", {
        method: "PUT",
        body: JSON.stringify({
          name: "默认聚合合并提示词",
          type: "cluster_merge",
          prompt: "候选聚合 Pair JSON：{{clustersJson}}",
          systemPrompt: "聚合合并系统提示词",
          temperature: 0,
          maxTokens: 2000,
          topP: null,
          modelApiConfigId: null,
          isEnabled: true,
          isDefault: true,
        }),
        headers: {
          "content-type": "application/json",
        },
      }),
      {
        params: Promise.resolve({ id: "prompt-merge" }),
      },
    );

    expect(response.status).toBe(200);
    expect(updatePromptConfig).toHaveBeenCalledWith("prompt-merge", {
      name: "默认聚合合并提示词",
      type: "cluster_merge",
      prompt: "候选聚合 Pair JSON：{{clustersJson}}",
      systemPrompt: "聚合合并系统提示词",
      temperature: 0,
      maxTokens: 2000,
      topP: null,
      modelApiConfigId: null,
      isEnabled: true,
      isDefault: true,
    });
  });
});

describe("/api/admin/settings/sources", () => {
  it("paginates 101 same-name sources by id including the empty final page", async () => {
    requireAdmin.mockResolvedValue(undefined);
    const ids = Array.from({ length: 101 }, (_, i) => `tie-${String(i).padStart(3, "0")}`);
    await prisma.source.createMany({ data: [...ids].reverse().map((id) => ({
      id, name: "OPML-Tie", siteUrl: "https://example.org", rssUrl: `https://example.org/${id}`,
    })) });
    const { GET } = await import("@/app/api/admin/settings/sources/route");
    const pages = await Promise.all([1, 2, 3].map(async (page) => {
      const response = await GET(new Request(`http://localhost/api/admin/settings/sources?search=OPML-Tie&page=${page}&pageSize=100`));
      return response.json();
    }));
    expect(pages.map((page) => page.sources.length)).toEqual([100, 1, 0]);
    expect(pages.flatMap((page) => page.sources.map((source: { id: string }) => source.id))).toEqual(ids);
  });

  it("returns aggregation detection flags in the paginated source list", async () => {
    requireAdmin.mockResolvedValue(undefined);
    await prisma.item.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.source.create({
      data: {
        name: "Aggregation Source",
        rssUrl: "https://aggregation.example.com/feed.xml",
        siteUrl: "https://aggregation.example.com",
        enabled: true,
        aiParsingEnabled: true,
        aggregationEnabled: true,
        aggregationDetectionEnabled: true,
      },
    });

    const { GET } = await import("@/app/api/admin/settings/sources/route");
    const response = await GET(new Request("http://localhost/api/admin/settings/sources?page=1&pageSize=10"));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.sources).toEqual([
      expect.objectContaining({
        name: "Aggregation Source",
        aggregationEnabled: true,
        aggregationDetectionEnabled: true,
        weight: 100,
        isPrimary: false,
      }),
    ]);
  });

  it("validates and persists source weight (10-200) and isPrimary via POST and PATCH", async () => {
    requireAdmin.mockResolvedValue(undefined);
    await prisma.item.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();

    const { POST } = await import("@/app/api/admin/settings/sources/route");
    const { PATCH } = await import("@/app/api/admin/settings/sources/[id]/route");

    // 越界 weight 被拒绝（<10 / >200 / 非整数）
    for (const invalidWeight of [9, 201, 100.5]) {
      const invalidResponse = await POST(
        new Request("http://localhost/api/admin/settings/sources", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "Invalid Weight Source",
            rssUrl: `https://invalid-${invalidWeight}.example.com/feed.xml`,
            siteUrl: "https://invalid.example.com",
            enabled: true,
            weight: invalidWeight,
            isPrimary: false,
          }),
        }),
      );
      expect(invalidResponse.status).toBe(400);
    }

    // 正常创建：带边界值 weight=200 与 isPrimary=true
    const createResponse = await POST(
      new Request("http://localhost/api/admin/settings/sources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Primary Source",
          rssUrl: "https://primary.example.com/feed.xml",
          siteUrl: "https://primary.example.com",
          enabled: true,
          weight: 200,
          isPrimary: true,
        }),
      }),
    );
    const createdJson = await createResponse.json();
    expect(createResponse.status).toBe(201);
    expect(createdJson.source.weight).toBe(200);
    expect(createdJson.source.isPrimary).toBe(true);

    const sourceId = createdJson.source.id as string;

    // PATCH 省略 weight/isPrimary 时保持原值不被重置
    const preserveResponse = await PATCH(
      new Request(`http://localhost/api/admin/settings/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Primary Source Renamed",
          rssUrl: "https://primary.example.com/feed.xml",
          siteUrl: "https://primary.example.com",
          enabled: true,
        }),
      }),
      { params: Promise.resolve({ id: sourceId }) },
    );
    const preservedJson = await preserveResponse.json();
    expect(preserveResponse.status).toBe(200);
    expect(preservedJson.source.weight).toBe(200);
    expect(preservedJson.source.isPrimary).toBe(true);

    // PATCH 更新到下边界 weight=10 与 isPrimary=false
    const updateResponse = await PATCH(
      new Request(`http://localhost/api/admin/settings/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Primary Source Renamed",
          rssUrl: "https://primary.example.com/feed.xml",
          siteUrl: "https://primary.example.com",
          enabled: true,
          weight: 10,
          isPrimary: false,
        }),
      }),
      { params: Promise.resolve({ id: sourceId }) },
    );
    const updatedJson = await updateResponse.json();
    expect(updateResponse.status).toBe(200);
    expect(updatedJson.source.weight).toBe(10);
    expect(updatedJson.source.isPrimary).toBe(false);

    // PATCH 越界 weight 被拒绝
    const invalidPatch = await PATCH(
      new Request(`http://localhost/api/admin/settings/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Primary Source Renamed",
          rssUrl: "https://primary.example.com/feed.xml",
          siteUrl: "https://primary.example.com",
          enabled: true,
          weight: 201,
        }),
      }),
      { params: Promise.resolve({ id: sourceId }) },
    );
    expect(invalidPatch.status).toBe(400);
  });
});

describe("PATCH /api/admin/settings/content-extraction", () => {
  it.each([
    [{ maxChars: 1000 }, 200, 8000],
    [{ minChars: 300, maxChars: 2000 }, 200, 300],
    [{ minChars: 9000, maxChars: 1000 }, 200, 9000],
    [{ minChars: -1 }, 400, 8000],
    [{ maxChars: 999 }, 400, 8000],
    [{ maxChars: 100001 }, 400, 8000],
    [{ maxChars: 1200.5 }, 400, 8000],
    [{ concurrency: 0 }, 400, 8000],
    [{ unknown: true }, 400, 8000],
  ] as const)("validates %j independently of the stored minimum", async (fields, status, minChars) => {
    requireAdmin.mockResolvedValue(undefined);
    const { PATCH } = await import("@/app/api/admin/settings/content-extraction/route");
    await prisma.contentExtractionConfig.deleteMany();
    const { id } = await prisma.contentExtractionConfig.create({ data: { minChars: 8000 } });
    const body = {
      jinaEnabled: false, jinaBaseUrl: "https://r.jina.ai/", timeoutMs: 15000,
      concurrency: 1, rpmLimit: 10, maxPerRun: 20, maxChars: 2500, ...fields,
    };
    const response = await PATCH(new Request("http://localhost/api/admin/settings/content-extraction", {
      method: "PATCH", body: JSON.stringify(body),
    }));
    expect(response.status).toBe(status);
    const expected = { minChars, maxChars: status === 200 ? body.maxChars : 32000 };
    if (status === 200) expect((await response.json()).config).toMatchObject(expected);
    expect(await prisma.contentExtractionConfig.findUniqueOrThrow({ where: { id } })).toMatchObject(expected);
  });
});
