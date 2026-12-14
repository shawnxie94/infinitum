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
      excludedRecentDuplicates: [],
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

  it("exposes excludedRecentDuplicates with 8 public fields, degrades safely on legacy snapshots/drafts, and ignores stale v1 cache", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    // Draft with excludedRecentDuplicates must not leak
    await prisma.dailyReport.create({
      data: {
        date: "2026-06-27",
        timezone: "Asia/Shanghai",
        status: "draft",
        title: "06-27日报 | 草稿",
        openingSummary: "草稿摘要",
        closingThought: "草稿结语",
        summaryJson: JSON.stringify({ headline: "草稿", blocks: [] }),
        renderedMarkdown: "# 草稿\n",
        inputHash: "draft-excl-hash",
        candidateSnapshot: JSON.stringify({
          candidates: [],
          excludedRecentDuplicates: [
            {
              id: 1,
              sourceKey: "item:draft-1",
              itemId: "draft-1",
              clusterId: "cluster-draft",
              title: "不应泄露的草稿重复项",
              itemTitle: "不应泄露的草稿重复项",
              sourceName: "Draft Source",
              url: "https://draft.example/1",
              candidateScore: 88,
              sourceCount: 1,
              itemCount: 1,
              excludedReason: "近 7 天日报已覆盖相同或高度相似事件",
              matchedRecentDate: "2026-06-26",
              matchedRecentTitle: "草稿旧话题",
              isFollowUp: false,
              newItemCountOnDate: 1,
              newSourceCountOnDate: 1,
            },
          ],
        }),
      },
    });

    const draftRes = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-27"));
    expect(draftRes.status).toBe(200);
    const draftBody = await draftRes.json();
    expect(draftBody.dailyReport.exists).toBe(false);
    expect(draftBody.dailyReport.excludedRecentDuplicates).toEqual([]);

    // Historical published snapshot missing excludedRecentDuplicates degrades to []
    await prisma.dailyReport.create({
      data: {
        date: "2026-06-28",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-28日报 | 历史快照",
        openingSummary: "历史摘要",
        closingThought: "历史结语",
        summaryJson: JSON.stringify({ headline: "历史快照", blocks: [] }),
        renderedMarkdown: "# 历史快照\n",
        inputHash: "legacy-hash",
        publishedAt: new Date("2026-06-28T10:00:00.000Z"),
        candidateSnapshot: JSON.stringify({ candidates: [] }),
      },
    });

    const legacyRes = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-28"));
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json();
    expect(legacyBody.dailyReport.exists).toBe(true);
    expect(legacyBody.dailyReport.excludedRecentDuplicates).toEqual([]);

    // Published report with excludedRecentDuplicates and extra internal fields
    await prisma.dailyReport.create({
      data: {
        date: "2026-06-30",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-30日报 | 正式发布",
        openingSummary: "正式摘要",
        closingThought: "正式结语",
        summaryJson: JSON.stringify({ headline: "正式发布", blocks: [] }),
        renderedMarkdown: "# 正式发布\n",
        inputHash: "published-excl-hash",
        publishedAt: new Date("2026-06-30T10:00:00.000Z"),
        candidateSnapshot: JSON.stringify({
          candidates: [{ id: 1, title: "内部候选" }],
          excludedAssessDuplicates: [{ id: 2, title: "内部评估重复" }],
          excludedRecentDuplicates: [
            {
              id: 3,
              sourceKey: "item:internal-3",
              itemId: "internal-3",
              clusterId: "cluster-dup-1",
              title: "重复事件标题",
              itemTitle: "重复条目原标题",
              sourceName: "TechCrunch",
              url: "https://tc.example/dup",
              candidateScore: 91,
              sourceCount: 3,
              itemCount: 4,
              excludedReason: "近 7 天日报已覆盖相同或高度相似事件",
              matchedRecentDate: "2026-06-29",
              matchedRecentTitle: "昨日同主题事件",
              isFollowUp: true,
              newItemCountOnDate: 2,
              newSourceCountOnDate: 1,
            },
            {
              title: "历史精简重复项",
              excludedReason: "近 7 天日报已覆盖相同或高度相似事件",
            },
          ],
        }),
      },
    });

    // Inject a stale v1 cache entry to verify v2 key does not hit v1 cache
    const cacheGlobal = globalThis as typeof globalThis & {
      __infinitumEventBriefingCache__?: Map<string, { expiresAt: number; value: unknown }>;
    };
    cacheGlobal.__infinitumEventBriefingCache__ ??= new Map();
    cacheGlobal.__infinitumEventBriefingCache__.set("bot-digest:v1:2026-06-30", {
      expiresAt: Date.now() + 60_000,
      value: {
        report: null,
        renderedMarkdown: null,
        blocks: [],
        allBriefings: { date: "2026-06-30", tag: "all", timezone: "Asia/Shanghai", generatedAt: "stale", channels: [] },
        generatedAt: "stale-v1",
      },
    });

    const publishedRes = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"));
    expect(publishedRes.status).toBe(200);
    const publishedBody = await publishedRes.json();
    expect(publishedBody.generatedAt).not.toBe("stale-v1");
    expect(publishedBody.dailyReport.exists).toBe(true);
    expect("candidateReview" in publishedBody.dailyReport).toBe(false);
    expect("excludedAssessDuplicates" in publishedBody.dailyReport).toBe(false);
    expect(publishedBody.dailyReport.excludedRecentDuplicates).toEqual([
      {
        title: "重复事件标题",
        excludedReason: "近 7 天日报已覆盖相同或高度相似事件",
        matchedRecentDate: "2026-06-29",
        matchedRecentTitle: "昨日同主题事件",
        clusterId: "cluster-dup-1",
        isFollowUp: true,
        newItemCountOnDate: 2,
        newSourceCountOnDate: 1,
      },
      {
        title: "历史精简重复项",
        excludedReason: "近 7 天日报已覆盖相同或高度相似事件",
        matchedRecentDate: null,
        matchedRecentTitle: null,
        clusterId: null,
        isFollowUp: false,
        newItemCountOnDate: 0,
        newSourceCountOnDate: 0,
      },
    ]);
  });

  it("marks originalLinks inherited from aggregation parent URLs via one batch query and keeps independent URLs unchanged", async () => {
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    const group = await prisma.sourceGroup.create({ data: { id: "g-agg", name: "聚合测试组", sortOrder: 0 } });
    await updateEventBriefingConfig({
      minRankScore: 0,
      channels: [
        { id: "important", name: "重点事件", sourceGroupIds: [group.id], enabled: true, sortOrder: 0, dailyReportMinQuota: 50 },
      ],
    });
    const source = await prisma.source.create({
      data: { id: "s-agg", name: "AI Roundup", rssUrl: "https://roundup.example/feed", siteUrl: "https://roundup.example", groupId: group.id },
    });

    await prisma.item.createMany({
      data: [
        {
          id: "agg-parent-1",
          sourceId: source.id,
          originalUrl: "https://roundup.example/daily-2026-06-30/",
          canonicalUrl: "https://roundup.example/daily-2026-06-30",
          urlHash: "h-agg-parent-1",
          originalTitle: "2026-06-30 AI 资讯合集",
          summaryText: "每日合集",
          qualityScore: 80,
          publishedAt: new Date("2026-06-30T06:00:00.000Z"),
          createdAt: new Date("2026-06-30T06:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: true,
        },
        {
          id: "agg-parent-2",
          sourceId: source.id,
          originalUrl: "https://weekly.example/issue-42",
          canonicalUrl: "https://weekly.example/issue-42",
          urlHash: "h-agg-parent-2",
          originalTitle: "AI 周刊第 42 期",
          summaryText: "每周合集",
          qualityScore: 80,
          publishedAt: new Date("2026-06-30T05:00:00.000Z"),
          createdAt: new Date("2026-06-30T05:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: true,
        },
      ],
    });

    await prisma.item.createMany({
      data: [
        {
          id: "agg-child-inherited-1",
          sourceId: source.id,
          parentItemId: "agg-parent-1",
          originalUrl: "https://roundup.example/daily-2026-06-30",
          canonicalUrl: "https://roundup.example/daily-2026-06-30",
          urlHash: "h-agg-child-inherited-1",
          originalTitle: "子事件 A（继承父 URL）",
          summaryText: "无独立原文 URL，回退至父通稿 URL。",
          qualityScore: 92,
          publishedAt: new Date("2026-06-30T08:00:00.000Z"),
          createdAt: new Date("2026-06-30T08:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: false,
        },
        {
          id: "agg-child-independent",
          sourceId: source.id,
          parentItemId: "agg-parent-1",
          originalUrl: "https://openai.example/blog/independent-post",
          canonicalUrl: "https://openai.example/blog/independent-post",
          urlHash: "h-agg-child-independent",
          originalTitle: "子事件 B（独立原文 URL）",
          summaryText: "拥有独立原文 URL。",
          qualityScore: 90,
          publishedAt: new Date("2026-06-30T07:30:00.000Z"),
          createdAt: new Date("2026-06-30T07:35:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: false,
        },
        {
          id: "agg-child-inherited-2",
          sourceId: source.id,
          parentItemId: "agg-parent-2",
          originalUrl: "https://WEEKLY.EXAMPLE/issue-42#event-2",
          canonicalUrl: "https://weekly.example/issue-42",
          urlHash: "h-agg-child-inherited-2",
          originalTitle: "子事件 C（继承父 URL 带 hash/大小写差异）",
          summaryText: "等价于父通稿 URL。",
          qualityScore: 88,
          publishedAt: new Date("2026-06-30T07:00:00.000Z"),
          createdAt: new Date("2026-06-30T07:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: false,
        },
        {
          id: "standalone-item",
          sourceId: source.id,
          originalUrl: "https://standalone.example/news-1",
          canonicalUrl: "https://standalone.example/news-1",
          urlHash: "h-standalone-item",
          originalTitle: "普通独立新闻",
          summaryText: "非聚合拆分条目。",
          qualityScore: 85,
          publishedAt: new Date("2026-06-30T06:30:00.000Z"),
          createdAt: new Date("2026-06-30T06:35:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          isAggregation: false,
        },
      ],
    });

    const itemFindManySpy = vi.spyOn(prisma.item, "findMany");
    try {
      const response = await GET(new Request("https://infinitum.example.com/api/bot/digest?date=2026-06-30"));
      expect(response.status).toBe(200);
      const body = await response.json();
      const entries = body.briefing.channels[0].entries as Array<{
        id: string;
        originalLinks: Array<Record<string, unknown>>;
      }>;

      const byId = new Map(entries.map((entry) => [entry.id, entry]));

      expect(byId.get("agg-child-inherited-1")?.originalLinks).toEqual([
        {
          title: "子事件 A（继承父 URL）",
          sourceName: "AI Roundup",
          url: "https://roundup.example/daily-2026-06-30",
          publishedAt: "2026-06-30T08:00:00.000Z",
          inheritedFromParent: true,
        },
      ]);

      expect(byId.get("agg-child-independent")?.originalLinks).toEqual([
        {
          title: "子事件 B（独立原文 URL）",
          sourceName: "AI Roundup",
          url: "https://openai.example/blog/independent-post",
          publishedAt: "2026-06-30T07:30:00.000Z",
        },
      ]);
      expect("inheritedFromParent" in (byId.get("agg-child-independent")?.originalLinks[0] ?? {})).toBe(false);

      expect(byId.get("agg-child-inherited-2")?.originalLinks).toEqual([
        {
          title: "子事件 C（继承父 URL 带 hash/大小写差异）",
          sourceName: "AI Roundup",
          url: "https://WEEKLY.EXAMPLE/issue-42#event-2",
          publishedAt: "2026-06-30T07:00:00.000Z",
          inheritedFromParent: true,
        },
      ]);

      expect(byId.get("standalone-item")?.originalLinks).toEqual([
        {
          title: "普通独立新闻",
          sourceName: "AI Roundup",
          url: "https://standalone.example/news-1",
          publishedAt: "2026-06-30T06:30:00.000Z",
        },
      ]);

      // Verify parent URL lookup was executed as a single batch query (not N+1)
      const parentLookupCalls = itemFindManySpy.mock.calls.filter(([args]) => {
        const where = args?.where as { id?: { in?: string[] } } | undefined;
        return Array.isArray(where?.id?.in);
      });
      expect(parentLookupCalls).toHaveLength(1);
      expect((parentLookupCalls[0]?.[0]?.where as { id: { in: string[] } }).id.in.sort()).toEqual([
        "agg-parent-1",
        "agg-parent-2",
      ]);
    } finally {
      itemFindManySpy.mockRestore();
    }
  });
});
