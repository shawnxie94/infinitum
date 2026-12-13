import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/bot/digest/route";
import { invalidateDailyReportCache } from "@/lib/daily-report/cache";
import { prisma } from "@/lib/db";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { updateEventBriefingConfig } from "@/lib/settings/service";

describe("GET /api/bot/digest", () => {
  beforeEach(async () => {
    vi.unstubAllEnvs();
    invalidateDailyReportCache();
    invalidateEventBriefingCache();
    await prisma.dailyReportRevisionSource.deleteMany();
    await prisma.dailyReportRevision.deleteMany();
    await prisma.dailyReportSource.deleteMany();
    await prisma.dailyReport.deleteMany();
    await prisma.itemEntity.deleteMany();
    await prisma.entity.deleteMany();
    await prisma.item.deleteMany();
    await prisma.contentCluster.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.eventBriefingConfig.deleteMany();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateDailyReportCache();
    invalidateEventBriefingCache();
  });

  it("returns 400 for invalid date format", async () => {
    const response = await GET(new Request("http://localhost:3000/api/bot/digest?date=2026-02-30"));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBeTruthy();
  });

  it("returns 400 for invalid limit or channelLimits query params", async () => {
    for (const invalidLimit of ["0", "-1", "201", "abc", "1.5", "10px"]) {
      const response = await GET(
        new Request(`http://localhost:3000/api/bot/digest?date=2026-06-30&limit=${encodeURIComponent(invalidLimit)}`),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(body.error).toBeTruthy();
    }

    for (const invalidChannelLimits of [
      "important",
      "important:0",
      "important:201",
      "important:abc",
      ":10",
      "important:10,",
      "important:10:20",
      "foo bar:10",
    ]) {
      const response = await GET(
        new Request(
          `http://localhost:3000/api/bot/digest?date=2026-06-30&channelLimits=${encodeURIComponent(invalidChannelLimits)}`,
        ),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(body.error).toBeTruthy();
    }
  });

  it("does not expose draft daily reports and returns published reports with markdown toggle", async () => {
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    await prisma.dailyReport.create({
      data: {
        date: "2026-06-29",
        timezone: "Asia/Shanghai",
        status: "draft",
        title: "06-29日报 | 未发布草稿",
        openingSummary: "不应泄露的草稿摘要",
        closingThought: "草稿观察",
        summaryJson: JSON.stringify({
          headline: "未发布草稿",
          blocks: [{ type: "text", title: "摘要", body: "不应泄露的草稿摘要" }],
        }),
        renderedMarkdown: "# 06-29日报 | 未发布草稿\n",
        inputHash: "draft-hash",
      },
    });

    const draftResponse = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-29"));
    expect(draftResponse.status).toBe(200);
    expect(draftResponse.headers.get("cache-control")).toBe("public, s-maxage=120, stale-while-revalidate=300");
    const draftBody = await draftResponse.json();
    expect(draftBody.dailyReport).toMatchObject({
      exists: false,
      status: null,
      date: "2026-06-29",
      title: null,
      renderedMarkdown: null,
      blocks: [],
      sources: [],
    });

    await prisma.dailyReport.create({
      data: {
        date: "2026-06-30",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-30日报 | OpenAI 发布新模型",
        openingSummary: "2026-06-30 AI 领域呈现多线并进格局。",
        closingThought: "持续关注。",
        summaryJson: JSON.stringify({
          headline: "OpenAI 发布新模型",
          blocks: [
            { type: "text", title: "摘要", body: "2026-06-30 AI 领域呈现多线并进格局。" },
            {
              type: "section",
              blockKey: "hot-topics",
              title: "热点事件",
              items: [
                {
                  title: "OpenAI 发布新模型",
                  body: "OpenAI 正式发布新一代推理模型。",
                  notes: [{ label: "重点", text: "推理性能大幅提升" }],
                  sourceIds: [1],
                },
              ],
            },
          ],
        }),
        renderedMarkdown: "# 06-30日报 | OpenAI 发布新模型\n\n## 摘要\n\n2026-06-30 AI 领域呈现多线并进格局。\n",
        inputHash: "published-hash",
        publishedAt: new Date("2026-06-30T10:00:00.000Z"),
        sources: {
          create: [
            {
              sourceNumber: 1,
              sourceKey: "item:src-1",
              sourceName: "OpenAI Blog",
              title: "Introducing New Model",
              url: "https://openai.example.com/new-model",
              sectionName: "热点事件",
              topic: "OpenAI 发布新模型",
            },
          ],
        },
      },
    });

    const withMarkdownRes = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"));
    expect(withMarkdownRes.status).toBe(200);
    const withMarkdown = await withMarkdownRes.json();
    expect(withMarkdown.siteOrigin).toBe("https://infinitum.example.com");
    expect(withMarkdown.timezone).toBe("Asia/Shanghai");
    expect(withMarkdown.dailyReport).toMatchObject({
      exists: true,
      status: "published",
      date: "2026-06-30",
      title: "06-30日报 | OpenAI 发布新模型",
      url: "https://infinitum.example.com/daily/2026-06-30",
      exportMarkdownUrl: "https://infinitum.example.com/api/daily/2026-06-30/export.md",
      openingSummary: "2026-06-30 AI 领域呈现多线并进格局。",
    });
    expect(withMarkdown.dailyReport.renderedMarkdown).toContain("# 06-30日报 | OpenAI 发布新模型");
    expect(withMarkdown.dailyReport.blocks).toHaveLength(2);
    expect(withMarkdown.dailyReport.sources).toEqual([
      expect.objectContaining({
        sourceNumber: 1,
        sourceName: "OpenAI Blog",
        url: "https://openai.example.com/new-model",
      }),
    ]);

    const withoutMarkdownRes = await GET(
      new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30&includeMarkdown=0"),
    );
    const withoutMarkdown = await withoutMarkdownRes.json();
    expect(withoutMarkdown.dailyReport.exists).toBe(true);
    expect(withoutMarkdown.dailyReport.renderedMarkdown).toBeNull();
  });

  it("supports unrestricted full briefing, global limit, channelLimits overrides, and slim briefing response", async () => {
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    const newsGroup = await prisma.sourceGroup.create({ data: { id: "g-news", name: "重点资讯", sortOrder: 0 } });
    const opinionGroup = await prisma.sourceGroup.create({ data: { id: "g-opinion", name: "观点实践", sortOrder: 1 } });
    const productGroup = await prisma.sourceGroup.create({ data: { id: "g-product", name: "产品资源", sortOrder: 2 } });

    await updateEventBriefingConfig({
      minRankScore: 0,
      channels: [
        { id: "important", name: "重点事件", sourceGroupIds: [newsGroup.id], enabled: true, sortOrder: 0, dailyReportMinQuota: 85 },
        { id: "opinions", name: "观点实践", sourceGroupIds: [opinionGroup.id], enabled: true, sortOrder: 1, dailyReportMinQuota: 25 },
        { id: "products", name: "产品资源", sourceGroupIds: [productGroup.id], enabled: true, sortOrder: 2, dailyReportMinQuota: 10 },
      ],
    });

    const newsSourceA = await prisma.source.create({
      data: { id: "s-news-a", name: "TechCrunch", rssUrl: "https://tc.example/feed", siteUrl: "https://tc.example", groupId: newsGroup.id },
    });
    const newsSourceB = await prisma.source.create({
      data: { id: "s-news-b", name: "The Verge", rssUrl: "https://verge.example/feed", siteUrl: "https://verge.example", groupId: newsGroup.id },
    });
    const opinionSource = await prisma.source.create({
      data: { id: "s-opinion", name: "Engineering Blog", rssUrl: "https://eng.example/feed", siteUrl: "https://eng.example", groupId: opinionGroup.id },
    });
    const productSource = await prisma.source.create({
      data: { id: "s-product", name: "GitHub Trending", rssUrl: "https://gh.example/feed", siteUrl: "https://gh.example", groupId: productGroup.id },
    });

    await prisma.contentCluster.create({
      data: {
        id: "cluster-top",
        title: "Anthropic 发布 Claude 新版本",
        summary: "Anthropic 发布新版本模型。",
        score: 95,
        itemCount: 2,
        latestPublishedAt: new Date("2026-06-30T08:00:00.000Z"),
        fingerprint: "cluster-top-fp",
        eventType: "product_release",
      },
    });

    await prisma.item.createMany({
      data: [
        // Cluster with 2 items in important channel
        {
          id: "news-c-1",
          sourceId: newsSourceA.id,
          clusterId: "cluster-top",
          originalUrl: "https://tc.example/claude-release",
          canonicalUrl: "https://tc.example/claude-release",
          urlHash: "h-news-c-1",
          originalTitle: "Anthropic 发布 Claude 新版本",
          summaryText: "Anthropic 发布新版本模型。",
          qualityScore: 95,
          eventType: "product_release",
          publishedAt: new Date("2026-06-30T08:00:00.000Z"),
          createdAt: new Date("2026-06-30T08:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "news-c-2",
          sourceId: newsSourceB.id,
          clusterId: "cluster-top",
          originalUrl: "https://verge.example/claude-release",
          canonicalUrl: "https://verge.example/claude-release",
          urlHash: "h-news-c-2",
          originalTitle: "Claude 新版本实测",
          summaryText: "外媒实测新版本模型。",
          qualityScore: 88,
          eventType: "product_release",
          publishedAt: new Date("2026-06-30T07:30:00.000Z"),
          createdAt: new Date("2026-06-30T07:35:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        // 3 more single items in important channel (total 4 entries in important)
        ...[1, 2, 3].map((idx) => ({
          id: `news-s-${idx}`,
          sourceId: newsSourceA.id,
          originalUrl: `https://tc.example/news-${idx}`,
          canonicalUrl: `https://tc.example/news-${idx}`,
          urlHash: `h-news-s-${idx}`,
          originalTitle: `重点资讯 ${idx}`,
          summaryText: `重点摘要 ${idx}`,
          qualityScore: 85 - idx * 5,
          eventType: "industry_news",
          publishedAt: new Date(`2026-06-30T0${6 - idx}:00:00.000Z`),
          createdAt: new Date(`2026-06-30T0${6 - idx}:05:00.000Z`),
          status: "processed" as const,
          moderationStatus: "allowed" as const,
        })),
        // Filtered item must NOT be returned
        {
          id: "news-filtered",
          sourceId: newsSourceA.id,
          originalUrl: "https://tc.example/filtered",
          canonicalUrl: "https://tc.example/filtered",
          urlHash: "h-news-filtered",
          originalTitle: "被过滤内容",
          summaryText: "不应出现",
          qualityScore: 99,
          publishedAt: new Date("2026-06-30T09:00:00.000Z"),
          createdAt: new Date("2026-06-30T09:05:00.000Z"),
          status: "processed",
          moderationStatus: "filtered",
        },
        // 3 items in opinions channel
        ...[1, 2, 3].map((idx) => ({
          id: `op-${idx}`,
          sourceId: opinionSource.id,
          originalUrl: `https://eng.example/post-${idx}`,
          canonicalUrl: `https://eng.example/post-${idx}`,
          urlHash: `h-op-${idx}`,
          originalTitle: `工程实践 ${idx}`,
          summaryText: `观点实践摘要 ${idx}`,
          qualityScore: 72 - idx,
          eventType: "engineering_practice",
          publishedAt: new Date(`2026-06-30T0${idx}:00:00.000Z`),
          createdAt: new Date(`2026-06-30T0${idx}:05:00.000Z`),
          status: "processed" as const,
          moderationStatus: "allowed" as const,
        })),
        // 3 items in products channel
        ...[1, 2, 3].map((idx) => ({
          id: `prod-${idx}`,
          sourceId: productSource.id,
          originalUrl: `https://gh.example/repo-${idx}`,
          canonicalUrl: `https://gh.example/repo-${idx}`,
          urlHash: `h-prod-${idx}`,
          originalTitle: `开源工具 ${idx}`,
          summaryText: `产品资源摘要 ${idx}`,
          qualityScore: 70 - idx,
          eventType: "open_source",
          publishedAt: new Date(`2026-06-30T0${idx}:00:00.000Z`),
          createdAt: new Date(`2026-06-30T0${idx}:05:00.000Z`),
          status: "processed" as const,
          moderationStatus: "allowed" as const,
        })),
      ],
    });

    type DigestChannel = {
      id: string;
      name: string;
      sortOrder: number;
      dailyReportMinQuota: number | null;
      limit: number | null;
      totalCount: number;
      returnedCount: number;
      truncated: boolean;
      entries: Array<Record<string, unknown>>;
    };
    const findChannel = (channels: DigestChannel[], id: string) =>
      channels.find((channel) => channel.id === id);

    // 1) Unrestricted full briefing (no limit / channelLimits)
    const fullRes = await GET(
      new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"),
    );
    expect(fullRes.status).toBe(200);
    const fullBody = await fullRes.json();

    expect(Object.keys(fullBody.briefing).sort()).toEqual(["channelLimits", "channels", "defaultLimit"]);
    expect("byChannel" in fullBody.briefing).toBe(false);
    expect("important" in fullBody.briefing).toBe(false);
    expect("importantLimit" in fullBody.briefing).toBe(false);
    expect(fullBody.briefing.defaultLimit).toBeNull();
    expect(fullBody.briefing.channelLimits).toEqual({});
    expect(fullBody.briefing.channels).toHaveLength(3);

    const fullImportant = findChannel(fullBody.briefing.channels, "important")!;
    const fullOpinions = findChannel(fullBody.briefing.channels, "opinions")!;
    const fullProducts = findChannel(fullBody.briefing.channels, "products")!;

    expect(fullImportant).toMatchObject({
      id: "important",
      name: "重点事件",
      sortOrder: 0,
      dailyReportMinQuota: 85,
      limit: null,
      totalCount: 4,
      returnedCount: 4,
      truncated: false,
    });
    expect(fullOpinions).toMatchObject({
      id: "opinions",
      name: "观点实践",
      sortOrder: 1,
      dailyReportMinQuota: 25,
      limit: null,
      totalCount: 3,
      returnedCount: 3,
      truncated: false,
    });
    expect(fullProducts).toMatchObject({
      id: "products",
      name: "产品资源",
      sortOrder: 2,
      dailyReportMinQuota: 10,
      limit: null,
      totalCount: 3,
      returnedCount: 3,
      truncated: false,
    });

    // Verify top cluster entry structure & originalLinks
    const topEntry = fullImportant.entries[0]!;
    expect(topEntry).toMatchObject({
      rank: 1,
      id: "cluster-top",
      type: "cluster",
      title: "Anthropic 发布 Claude 新版本",
      summary: "Anthropic 发布新版本模型。",
      category: "product_release",
      sourceCount: 2,
      itemCount: 2,
      newSourceCountOnDate: 2,
      newItemCountOnDate: 2,
      isFollowUp: false,
      siteUrl: "https://infinitum.example.com/?entryKeys=cluster%3Acluster-top",
    });
    expect(topEntry.updatedAt).toBeTruthy();
    expect(topEntry.originalLinks).toEqual([
      {
        title: "Anthropic 发布 Claude 新版本",
        sourceName: "TechCrunch",
        url: "https://tc.example/claude-release",
        publishedAt: "2026-06-30T08:00:00.000Z",
      },
      {
        title: "Claude 新版本实测",
        sourceName: "The Verge",
        url: "https://verge.example/claude-release",
        publishedAt: "2026-06-30T07:30:00.000Z",
      },
    ]);

    // Ensure filtered item is absent
    const allIds = fullBody.briefing.channels.flatMap((ch: DigestChannel) => ch.entries.map((e) => e.id));
    expect(allIds).not.toContain("news-filtered");

    // 2) Global limit applies uniformly to all channels
    const globalLimitRes = await GET(
      new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30&limit=2"),
    );
    expect(globalLimitRes.status).toBe(200);
    const globalLimitBody = await globalLimitRes.json();

    expect(globalLimitBody.briefing.defaultLimit).toBe(2);
    expect(globalLimitBody.briefing.channelLimits).toEqual({});
    expect(findChannel(globalLimitBody.briefing.channels, "important")).toMatchObject({
      limit: 2,
      totalCount: 4,
      returnedCount: 2,
      truncated: true,
    });
    expect(findChannel(globalLimitBody.briefing.channels, "opinions")).toMatchObject({
      limit: 2,
      totalCount: 3,
      returnedCount: 2,
      truncated: true,
    });
    expect(findChannel(globalLimitBody.briefing.channels, "products")).toMatchObject({
      limit: 2,
      totalCount: 3,
      returnedCount: 2,
      truncated: true,
    });

    // 3) channelLimits overrides a single channel while others stay unrestricted
    const channelOverrideRes = await GET(
      new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30&channelLimits=important:2"),
    );
    expect(channelOverrideRes.status).toBe(200);
    const channelOverrideBody = await channelOverrideRes.json();

    expect(channelOverrideBody.briefing.defaultLimit).toBeNull();
    expect(channelOverrideBody.briefing.channelLimits).toEqual({ important: 2 });
    expect(findChannel(channelOverrideBody.briefing.channels, "important")).toMatchObject({
      limit: 2,
      totalCount: 4,
      returnedCount: 2,
      truncated: true,
    });
    expect(findChannel(channelOverrideBody.briefing.channels, "opinions")).toMatchObject({
      limit: null,
      totalCount: 3,
      returnedCount: 3,
      truncated: false,
    });
    expect(findChannel(channelOverrideBody.briefing.channels, "products")).toMatchObject({
      limit: null,
      totalCount: 3,
      returnedCount: 3,
      truncated: false,
    });

    // 4) Combination of limit + channelLimits (per-channel overrides take precedence over default limit)
    const combinedRes = await GET(
      new Request(
        "https://infinitum.example.com/api/bot/digest?date=2026-06-30&limit=2&channelLimits=important:3,opinions:1",
      ),
    );
    expect(combinedRes.status).toBe(200);
    const combinedBody = await combinedRes.json();

    expect(combinedBody.briefing.defaultLimit).toBe(2);
    expect(combinedBody.briefing.channelLimits).toEqual({ important: 3, opinions: 1 });
    expect(findChannel(combinedBody.briefing.channels, "important")).toMatchObject({
      limit: 3,
      totalCount: 4,
      returnedCount: 3,
      truncated: true,
    });
    expect(findChannel(combinedBody.briefing.channels, "opinions")).toMatchObject({
      limit: 1,
      totalCount: 3,
      returnedCount: 1,
      truncated: true,
    });
    expect(findChannel(combinedBody.briefing.channels, "products")).toMatchObject({
      limit: 2,
      totalCount: 3,
      returnedCount: 2,
      truncated: true,
    });
  });

  it("caches per-date base digest in memory across parameter variants without redundant SQLite queries", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    const group = await prisma.sourceGroup.create({ data: { id: "g-cache", name: "缓存测试组", sortOrder: 0 } });
    await updateEventBriefingConfig({
      minRankScore: 0,
      channels: [
        { id: "important", name: "重点事件", sourceGroupIds: [group.id], enabled: true, sortOrder: 0, dailyReportMinQuota: 50 },
      ],
    });
    const source = await prisma.source.create({
      data: { id: "s-cache", name: "Cache Source", rssUrl: "https://cache.example/feed", siteUrl: "https://cache.example", groupId: group.id },
    });
    await prisma.item.createMany({
      data: [1, 2, 3].map((idx) => ({
        id: `cache-item-${idx}`,
        sourceId: source.id,
        originalUrl: `https://cache.example/item-${idx}`,
        canonicalUrl: `https://cache.example/item-${idx}`,
        urlHash: `h-cache-${idx}`,
        originalTitle: `缓存测试新闻 ${idx}`,
        summaryText: `缓存测试摘要 ${idx}`,
        qualityScore: 90 - idx * 5,
        eventType: "industry_news",
        publishedAt: new Date(`2026-06-30T0${idx}:00:00.000Z`),
        createdAt: new Date(`2026-06-30T0${idx}:05:00.000Z`),
        status: "processed" as const,
        moderationStatus: "allowed" as const,
      })),
    });
    await prisma.dailyReport.create({
      data: {
        date: "2026-06-30",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-30日报 | 缓存测试",
        openingSummary: "缓存测试开篇摘要。",
        closingThought: "结语。",
        summaryJson: JSON.stringify({
          headline: "缓存测试",
          blocks: [{ type: "text", title: "摘要", body: "缓存测试开篇摘要。" }],
        }),
        renderedMarkdown: "# 06-30日报 | 缓存测试\n",
        inputHash: "cache-test-hash",
        publishedAt: new Date("2026-06-30T10:00:00.000Z"),
      },
    });
    // Ensure clean cache before first request
    invalidateDailyReportCache();
    invalidateEventBriefingCache();

    // First request populates cache from SQLite
    const firstRes = await GET(
      new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30&limit=2&includeMarkdown=1"),
    );
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("cache-control")).toBe("public, s-maxage=120, stale-while-revalidate=300");
    const firstBody = await firstRes.json();
    expect(firstBody.dailyReport.renderedMarkdown).toContain("# 06-30日报 | 缓存测试");
    expect(firstBody.briefing.channels[0].returnedCount).toBe(2);
    expect(firstBody.briefing.channels[0].truncated).toBe(true);

    const dailyReportFindSpy = vi.spyOn(prisma.dailyReport, "findUnique");
    const dailyReportFindFirstSpy = vi.spyOn(prisma.dailyReport, "findFirst");
    const itemFindManySpy = vi.spyOn(prisma.item, "findMany");

    try {
      // Second & third requests with different query params must hit in-memory cache with 0 DB queries
      const secondRes = await GET(
        new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30&channelLimits=important:1&includeMarkdown=0"),
      );
      expect(secondRes.status).toBe(200);
      const secondBody = await secondRes.json();
      expect(secondBody.generatedAt).toBe(firstBody.generatedAt);
      expect(secondBody.dailyReport.renderedMarkdown).toBeNull();
      expect(secondBody.briefing.channels[0]).toMatchObject({
        limit: 1,
        totalCount: 3,
        returnedCount: 1,
        truncated: true,
      });

      const thirdRes = await GET(
        new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"),
      );
      expect(thirdRes.status).toBe(200);
      const thirdBody = await thirdRes.json();
      expect(thirdBody.generatedAt).toBe(firstBody.generatedAt);
      expect(thirdBody.dailyReport.renderedMarkdown).toContain("# 06-30日报 | 缓存测试");
      expect(thirdBody.briefing.channels[0]).toMatchObject({
        limit: null,
        totalCount: 3,
        returnedCount: 3,
        truncated: false,
      });

      expect(dailyReportFindSpy).not.toHaveBeenCalled();
      expect(dailyReportFindFirstSpy).not.toHaveBeenCalled();
      expect(itemFindManySpy).not.toHaveBeenCalled();

      // Invalidation clears the cached digest so the next request re-queries SQLite
      invalidateDailyReportCache();
      const afterInvalidateRes = await GET(
        new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"),
      );
      expect(afterInvalidateRes.status).toBe(200);
      expect(dailyReportFindSpy).toHaveBeenCalledTimes(1);
      expect(dailyReportFindFirstSpy).toHaveBeenCalled();
    } finally {
      dailyReportFindSpy.mockRestore();
      dailyReportFindFirstSpy.mockRestore();
      itemFindManySpy.mockRestore();
    }
  });
});
