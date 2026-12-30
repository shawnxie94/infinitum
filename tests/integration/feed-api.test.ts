import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { refreshAllClusterFeedStats, refreshClusterFeedStats } from "@/lib/clusters/feed-stats";
import { resolveFeedFilters } from "@/lib/feed/range";
import { listFeedItems, listFilteredItems, listNewsSitemapItems } from "@/lib/feed/repository";

describe("/api/feed", () => {
  beforeEach(async () => {
    await prisma.item.deleteMany();
    await prisma.entity.deleteMany();
    await prisma.contentCluster.deleteMany();
    await prisma.fetchRun.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();

    const source = await prisma.source.create({
      data: {
        name: "API Feed",
        rssUrl: "https://api.example.com/feed.xml",
        siteUrl: "https://api.example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    });

    await prisma.contentCluster.createMany({
      data: [
        {
          id: "cluster-a",
          kind: "topic",
          title: "OpenAI Agent 发布",
          summary: "聚合摘要 A",
          score: 90,
          itemCount: 2,
          latestPublishedAt: new Date("2026-04-10T09:00:00.000Z"),
          status: "active",
          fingerprint: "openai-agent",
        },
        {
          id: "cluster-b",
          kind: "topic",
          title: "独立内容",
          summary: "单条摘要",
          score: 62,
          itemCount: 1,
          latestPublishedAt: new Date("2026-04-09T09:00:00.000Z"),
          status: "active",
          fingerprint: "single-story",
        },
        {
          id: "cluster-c",
          kind: "topic",
          title: "高分旧内容",
          summary: "高分摘要",
          score: 98,
          itemCount: 1,
          latestPublishedAt: new Date("2026-04-08T09:00:00.000Z"),
          status: "active",
          fingerprint: "high-score-story",
        },
      ],
    });

    await prisma.item.createMany({
      data: [
        {
          id: "item-a1",
          sourceId: source.id,
          clusterId: "cluster-a",
          originalUrl: "https://api.example.com/a",
          canonicalUrl: "https://api.example.com/a",
          urlHash: "hash-a",
          originalTitle: "Story A",
          translatedTitle: "故事 A",
          author: "Author A",
          publishedAt: new Date("2026-04-10T09:00:00.000Z"),
          summaryText: "摘要 A",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 92,
          qualityRationale: "高质量",
          language: "en",
          createdAt: new Date("2026-04-10T09:05:00.000Z"),
        },
        {
          id: "item-a2",
          sourceId: source.id,
          clusterId: "cluster-a",
          originalUrl: "https://api.example.com/a-2",
          canonicalUrl: "https://api.example.com/a-2",
          urlHash: "hash-a2",
          originalTitle: "Story A 2",
          translatedTitle: "故事 A2",
          author: "Author A2",
          publishedAt: new Date("2026-04-10T08:30:00.000Z"),
          summaryText: "摘要 A2",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 88,
          qualityRationale: "高质量",
          language: "en",
          createdAt: new Date("2026-04-10T08:35:00.000Z"),
        },
        {
          id: "item-b1",
          sourceId: source.id,
          clusterId: "cluster-b",
          originalUrl: "https://api.example.com/b",
          canonicalUrl: "https://api.example.com/b",
          urlHash: "hash-b",
          originalTitle: "Story B",
          translatedTitle: "故事 B",
          author: "Author B",
          publishedAt: new Date("2026-04-09T09:00:00.000Z"),
          summaryText: "摘要 B",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 62,
          qualityRationale: "一般质量",
          language: "en",
          createdAt: new Date("2026-04-09T09:05:00.000Z"),
        },
        {
          id: "item-c1",
          sourceId: source.id,
          clusterId: "cluster-c",
          originalUrl: "https://api.example.com/c1",
          canonicalUrl: "https://api.example.com/c1",
          urlHash: "hash-c1",
          originalTitle: "Story C1",
          translatedTitle: "故事 C1",
          author: "Author C1",
          publishedAt: new Date("2026-04-08T09:00:00.000Z"),
          summaryText: "摘要 C1",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 98,
          qualityRationale: "非常高质量",
          language: "en",
          createdAt: new Date("2026-04-08T09:05:00.000Z"),
        },
        {
          id: "item-d1",
          sourceId: source.id,
          originalUrl: "https://api.example.com/c",
          canonicalUrl: "https://api.example.com/c",
          urlHash: "hash-c",
          originalTitle: "Story C",
          publishedAt: new Date("2026-04-10T08:00:00.000Z"),
          summaryText: "摘要 C",
          status: "filtered",
          moderationStatus: "filtered",
          moderationReason: "low_quality",
          qualityScore: 20,
          qualityRationale: "低质量",
          language: "en",
          createdAt: new Date("2026-04-10T08:05:00.000Z"),
        },
        {
          id: "item-timezone-created",
          sourceId: source.id,
          originalUrl: "https://api.example.com/timezone-created",
          canonicalUrl: "https://api.example.com/timezone-created",
          urlHash: "hash-timezone-created",
          originalTitle: "Timezone Created",
          translatedTitle: "按创建时间归档",
          author: "Author TZ",
          publishedAt: new Date("2026-04-01T00:00:00.000Z"),
          summaryText: "创建时间落在东八区当天",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 75,
          qualityRationale: "测试创建时间筛选",
          language: "en",
          createdAt: new Date("2026-04-09T18:00:00.000Z"),
        },
        {
          id: "item-created-too-old",
          sourceId: source.id,
          originalUrl: "https://api.example.com/created-too-old",
          canonicalUrl: "https://api.example.com/created-too-old",
          urlHash: "hash-created-too-old",
          originalTitle: "Created Too Old",
          translatedTitle: "发布时间新但创建时间旧",
          author: "Author Old",
          publishedAt: new Date("2026-04-10T11:00:00.000Z"),
          summaryText: "应该被创建时间筛掉",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 66,
          qualityRationale: "测试创建时间优先",
          language: "en",
          createdAt: new Date("2026-04-01T11:00:00.000Z"),
        },
      ],
    });
    await refreshAllClusterFeedStats();
  });

  it("paginates filtered items by publishedAt, createdAt and id descending after a restore", async () => {
    const { sourceId } = await prisma.item.findUniqueOrThrow({ where: { id: "item-d1" }, select: { sourceId: true } });
    const time = new Date("2026-04-10T08:00:00Z");
    const later = new Date("2026-04-10T09:00:00Z");
    await prisma.item.createMany({
      data: ["a", "b", "d", "e", "c"].map((id) => ({
        id,
        sourceId,
        originalUrl: `https://api.example.com/review/${id}`,
        canonicalUrl: `https://api.example.com/review/${id}`,
        urlHash: `review-${id}`,
        originalTitle: `Review ${id}`,
        moderationStatus: "filtered" as const,
        moderationReason: "marketing" as const,
        publishedAt: id === "a" ? later : time,
        createdAt: id === "b" ? later : time,
      })),
    });

    async function readPage(page: number) {
      const { items, total } = await listFilteredItems(page, 3, { moderationReason: "marketing" });
      return { ids: items.map((item) => item.id), total };
    }

    expect(await readPage(1)).toEqual({ ids: ["a", "b", "e"], total: 5 });
    expect(await readPage(2)).toEqual({ ids: ["d", "c"], total: 5 });

    await prisma.item.update({ where: { id: "e" }, data: { moderationStatus: "restored" } });
    expect(await readPage(1)).toEqual({ ids: ["a", "b", "d"], total: 4 });
    expect(await readPage(2)).toEqual({ ids: ["c"], total: 4 });
    expect(await readPage(3)).toEqual({ ids: [], total: 4 });
  });

  it("lists news sitemap items by createdAt with publishability, order, and limit constraints", async () => {
    const since = new Date("2026-04-09T00:00:00.000Z");
    const limited = await listNewsSitemapItems(since, 2);
    const allRecent = await listNewsSitemapItems(since, 100);

    expect(limited.map((item) => item.originalUrl)).toEqual([
      "https://api.example.com/a",
      "https://api.example.com/a-2",
    ]);
    expect(allRecent.map((item) => item.originalUrl)).toEqual([
      "https://api.example.com/a",
      "https://api.example.com/a-2",
      "https://api.example.com/timezone-created",
      "https://api.example.com/b",
    ]);
    expect(allRecent[0]).toMatchObject({
      translatedTitle: "故事 A",
      originalUrl: "https://api.example.com/a",
      source: { name: "API Feed" },
    });
  });

  it("returns a mixed feed with clusters and single items for the selected range", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const { GET } = await import("@/app/api/feed/route");
    const response = await GET(
      new Request("http://localhost/api/feed?range=7d"),
    );

    const json = await response.json();

    expect(response.headers.get("cache-control")).toBe("public, s-maxage=30, stale-while-revalidate=300");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(json.items).toHaveLength(4);
    expect(json.items[0]).toMatchObject({
      type: "cluster",
      id: "cluster-a",
      title: "OpenAI Agent 发布",
      itemsPreview: [{ id: "item-a1", summary: "摘要 A" }, { id: "item-a2", summary: "摘要 A2" }],
      itemCount: 2,
      score: 90,
    });
    expect(json.items[1]).toMatchObject({
      type: "single",
      id: "item-timezone-created",
      title: "按创建时间归档",
      itemCount: 1,
      score: 75,
    });
    expect(json.items[2]).toMatchObject({
      type: "single",
      id: "item-b1",
      title: "故事 B",
      itemCount: 1,
      score: 62,
    });
    expect(json.items[3]).toMatchObject({
      type: "single",
      id: "item-c1",
      title: "故事 C1",
      itemCount: 1,
      score: 98,
    });
    expect(json.pagination).toMatchObject({
      page: 1,
      size: 50,
      total: 4,
      totalPages: 1,
    });
    expect(json.sort).toBe("time_desc");

    vi.useRealTimers();
  });

  it("returns an explicitly requested singleton cluster by entry key", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const { GET } = await import("@/app/api/feed/route");
    const response = await GET(
      new Request("http://localhost/api/feed?entryKeys=cluster:cluster-b"),
    );

    const json = await response.json();

    expect(json.range).toBe("all");
    expect(json.items).toHaveLength(1);
    expect(json.items[0]).toMatchObject({
      type: "cluster",
      id: "cluster-b",
      title: "独立内容",
      itemCount: 1,
    });
    expect(json.pagination).toMatchObject({
      page: 1,
      size: 50,
      total: 1,
      totalPages: 1,
    });

    vi.useRealTimers();
  });

  it("omits aggregation parent metadata from the public feed list", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const source = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });
      const parent = await prisma.item.create({
        data: {
          id: "aggregation-parent-feed",
          sourceId: source.id,
          originalUrl: "https://api.example.com/roundup",
          canonicalUrl: "https://api.example.com/roundup",
          urlHash: "aggregation-parent-feed",
          originalTitle: "AI Roundup Parent",
          translatedTitle: "AI 简报父条目",
          publishedAt: new Date("2026-04-10T09:00:00.000Z"),
          summaryText: "父聚合摘要",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          qualityRationale: "聚合父条目",
          isAggregation: true,
          aggregationParseStatus: "parsed",
          createdAt: new Date("2026-04-10T09:00:00.000Z"),
        },
      });
      await prisma.item.create({
        data: {
          id: "aggregation-child-feed",
          sourceId: source.id,
          parentItemId: parent.id,
          originalUrl: "https://api.example.com/roundup#event-child",
          canonicalUrl: "https://api.example.com/roundup",
          urlHash: "aggregation-child-feed",
          originalTitle: "Split Child Feed Story",
          translatedTitle: "拆条子事件",
          publishedAt: new Date("2026-04-10T09:00:00.000Z"),
          summaryText: "拆条子事件摘要",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 85,
          qualityRationale: "由聚合内容拆出",
          isAggregation: false,
          createdAt: new Date("2026-04-10T09:01:00.000Z"),
        },
      });

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(
        new Request("http://localhost/api/feed?range=7d&title=Split%20Child"),
      );
      const json = await response.json();

      expect(json.items).toHaveLength(1);
      expect(json.items[0]).toMatchObject({
        id: "aggregation-child-feed",
      });
      expect(json.items[0]).not.toHaveProperty("aggregationParent");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a multi-item cluster when one filtered member matches and limits its preview", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const source = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });

      await prisma.contentCluster.create({
        data: {
          id: "cluster-temporal",
          kind: "topic",
          title: "Temporal Cluster",
          summary: "Temporal cluster summary",
          score: 82,
          itemCount: 2,
          latestPublishedAt: new Date("2026-04-10T11:00:00.000Z"),
          status: "active",
          fingerprint: "temporal-cluster",
        },
      });

      await prisma.item.createMany({
        data: [
          {
            id: "item-temporal-today",
            sourceId: source.id,
            clusterId: "cluster-temporal",
            originalUrl: "https://api.example.com/temporal-today",
            canonicalUrl: "https://api.example.com/temporal-today",
            urlHash: "hash-temporal-today",
            originalTitle: "Temporal Story Today",
            translatedTitle: "时间范围内事件",
            publishedAt: new Date("2026-04-10T11:00:00.000Z"),
            summaryText: "今天命中的摘要",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 82,
            qualityRationale: "时间范围测试",
            language: "en",
            createdAt: new Date("2026-04-10T11:05:00.000Z"),
          },
          {
            id: "item-temporal-old",
            sourceId: source.id,
            clusterId: "cluster-temporal",
            originalUrl: "https://api.example.com/temporal-old",
            canonicalUrl: "https://api.example.com/temporal-old",
            urlHash: "hash-temporal-old",
            originalTitle: "Temporal Story Old",
            translatedTitle: "时间范围外事件",
            publishedAt: new Date("2026-04-08T11:00:00.000Z"),
            summaryText: "旧摘要",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 50,
            qualityRationale: "时间范围测试",
            language: "en",
            createdAt: new Date("2026-04-08T11:05:00.000Z"),
          },
        ],
      });
      await refreshClusterFeedStats(["cluster-temporal"]);

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=today&title=Temporal"));
      const json = await response.json();

      expect(json.items).toHaveLength(1);
      expect(json.items[0]).toMatchObject({
        type: "cluster",
        id: "cluster-temporal",
        title: "Temporal Cluster",
        itemCount: 1,
        score: 66,
        hasMoreItems: false,
      });
      expect(json.items[0].itemsPreview).toHaveLength(1);
      expect(json.items[0].itemsPreview[0]).toMatchObject({
        id: "item-temporal-today",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores disabled sources when computing visible cluster stats", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const enabledSource = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });
      const disabledSource = await prisma.source.create({
        data: {
          name: "Disabled Feed",
          rssUrl: "https://disabled.example.com/feed.xml",
          siteUrl: "https://disabled.example.com",
          enabled: false,
          aiParsingEnabled: true,
        },
      });

      await prisma.contentCluster.create({
        data: {
          id: "cluster-disabled-source",
          kind: "topic",
          title: "Disabled Source Cluster",
          summary: "Disabled source summary",
          score: 50,
          itemCount: 3,
          latestPublishedAt: new Date("2026-04-10T12:00:00.000Z"),
          status: "active",
          fingerprint: "disabled-source-cluster",
        },
      });

      await prisma.item.createMany({
        data: [
          {
            id: "item-enabled-visible-1",
            sourceId: enabledSource.id,
            clusterId: "cluster-disabled-source",
            originalUrl: "https://api.example.com/enabled-visible-1",
            canonicalUrl: "https://api.example.com/enabled-visible-1",
            urlHash: "hash-enabled-visible-1",
            originalTitle: "Enabled Visible 1",
            translatedTitle: "启用来源 1",
            publishedAt: new Date("2026-04-10T12:00:00.000Z"),
            summaryText: "启用来源摘要 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 50,
            qualityRationale: "可见统计测试",
            language: "en",
            createdAt: new Date("2026-04-10T12:00:00.000Z"),
          },
          {
            id: "item-enabled-visible-2",
            sourceId: enabledSource.id,
            clusterId: "cluster-disabled-source",
            originalUrl: "https://api.example.com/enabled-visible-2",
            canonicalUrl: "https://api.example.com/enabled-visible-2",
            urlHash: "hash-enabled-visible-2",
            originalTitle: "Enabled Visible 2",
            translatedTitle: "启用来源 2",
            publishedAt: new Date("2026-04-10T11:00:00.000Z"),
            summaryText: "启用来源摘要 2",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 50,
            qualityRationale: "可见统计测试",
            language: "en",
            createdAt: new Date("2026-04-10T11:00:00.000Z"),
          },
          {
            id: "item-disabled-hidden",
            sourceId: disabledSource.id,
            clusterId: "cluster-disabled-source",
            originalUrl: "https://disabled.example.com/hidden",
            canonicalUrl: "https://disabled.example.com/hidden",
            urlHash: "hash-disabled-hidden",
            originalTitle: "Disabled Hidden",
            translatedTitle: "禁用来源",
            publishedAt: new Date("2026-04-10T10:00:00.000Z"),
            summaryText: "禁用来源摘要",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 100,
            qualityRationale: "不应参与前台统计",
            language: "en",
            createdAt: new Date("2026-04-10T10:00:00.000Z"),
          },
        ],
      });
      await refreshClusterFeedStats(["cluster-disabled-source"]);

      const filters = resolveFeedFilters(
        {
          range: "7d",
          sort: "score_desc",
          start: null,
          end: null,
          groupId: null,
          sourceId: null,
          title: null,
        },
        new Date("2026-04-10T12:00:00.000Z"),
      );
      const result = await listFeedItems(filters, { page: 1, size: 20 });
      const entry = result.items.find((item) => item.id === "cluster-disabled-source");

      expect(entry).toMatchObject({
        type: "cluster",
        itemCount: 2,
        sourceCount: 1,
        score: 50,
      });
      expect(entry?.type === "cluster" ? entry.itemsPreview.map((item) => item.id) : []).toEqual([
        "item-enabled-visible-1",
        "item-enabled-visible-2",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures real candidate, page, group-count, and fallback SQL plans in both filtering modes", async () => {
    const filters = resolveFeedFilters({ range: "all", sort: "time_desc", start: null, end: null, groupId: null, sourceId: null, title: null }, new Date("2026-04-10T12:00:00Z"));
    const originalMode = process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
    const allPlans: Array<{ mode: string; sql: string; values: unknown[]; details: string[] }> = [];
    try {
      for (const mode of ["enabled", "legacy"]) {
        if (mode === "legacy") process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED = "false";
        else delete process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
        const querySpy = vi.spyOn(prisma, "$queryRaw");
        await listFeedItems(filters, { page: 1, size: 2 });
        const queries = querySpy.mock.calls.map(([query]) => query as Prisma.Sql);
        querySpy.mockRestore();
        expect(queries.length).toBeGreaterThanOrEqual(3);
        expect(queries.some((query) => query.sql.includes("LIMIT") && query.sql.includes("OFFSET"))).toBe(true);
        expect(queries.some((query) => query.sql.includes("grouped_entries"))).toBe(true);
        expect(queries.some((query) => query.sql.includes("SELECT COUNT(*) AS total"))).toBe(true);
        for (const [index, query] of queries.entries()) {
          const plan = await prisma.$queryRaw<Array<{ detail: string }>>(Prisma.sql`EXPLAIN QUERY PLAN ${query}`);
          allPlans.push({
            mode,
            sql: query.sql.replace(/\s+/g, " ").trim(),
            values: query.values.map((value) => value instanceof Date ? value.toISOString() : value),
            details: plan.map(({ detail }) => detail),
          });
          expect(index).toBeLessThan(4);
        }
      }
    } finally {
      vi.restoreAllMocks();
      if (originalMode === undefined) delete process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
      else process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED = originalMode;
    }
    const sqliteVersion = await prisma.$queryRaw<Array<{ version: string }>>(Prisma.sql`SELECT sqlite_version() AS version`);
    expect({ sqliteVersion: sqliteVersion[0]?.version, plans: allPlans }).toMatchInlineSnapshot(`
      {
        "plans": [
          {
            "details": [
              "CO-ROUTINE all_entry_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "SEARCH cc USING INDEX content_clusters_status_latestCreatedAt_idx (status=? AND latestCreatedAt>?)",
              "CORRELATED SCALAR SUBQUERY 1",
              "SEARCH vm USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH vs USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN all_entry_candidates",
              "USE TEMP B-TREE FOR ORDER BY",
            ],
            "mode": "enabled",
            "sql": "WITH cluster_entries AS ( SELECT cc.id AS id, 'cluster' AS type, cc.id AS "clusterId", cc."latestPublishedAt" AS "latestPublishedAt", cc."latestCreatedAt" AS "createdAt", cc."displayAverageScore" AS score, cc."displaySourceCount" AS "sourceCount", cc."displayItemCount" AS "itemCount", cc."displayItemCount" AS "totalItemCount", cc."dominantGroupId" AS "entryGroupId", cc."displayQualityScore" AS "qualityScore" FROM "content_clusters" cc WHERE cc.status = ? AND cc."displayItemCount" > 1 AND cc."latestCreatedAt" IS NOT NULL AND EXISTS ( SELECT 1 FROM "items" vm INNER JOIN "sources" vs ON vs.id = vm."sourceId" WHERE vm."clusterId" = cc.id AND vm.status = ? AND vm."moderationStatus" IN (?,?) AND vm."isAggregation" = ? AND vs.enabled = ? ) ), single_entries AS ( SELECT i.id AS id, 'single' AS type, i."clusterId" AS "clusterId", i."publishedAt" AS "latestPublishedAt", i."createdAt" AS "createdAt", i."qualityScore" AS score, 1 AS "sourceCount", 1 AS "itemCount", s."groupId" AS "entryGroupId", CASE WHEN CAST(ROUND(i."qualityScore") AS INTEGER) > 100 THEN 100 WHEN CAST(ROUND(i."qualityScore") AS INTEGER) < 0 THEN 0 ELSE CAST(ROUND(i."qualityScore") AS INTEGER) END AS "qualityScore" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND (i."clusterId" IS NULL OR COALESCE(c."displayItemCount", 0) <= 1) AND i."isAggregation" = ? ), all_entry_candidates AS ( SELECT id, type, NULL AS "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", "totalItemCount", "entryGroupId", "qualityScore" FROM cluster_entries UNION ALL SELECT id, type, "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", CAST(1 AS INTEGER) AS "totalItemCount", "entryGroupId", "qualityScore" FROM single_entries ), entry_candidates AS ( SELECT * FROM all_entry_candidates ) SELECT id, type AS "entryType", "clusterId", "latestPublishedAt", "createdAt", "qualityScore" AS score, "sourceCount", "itemCount", "totalItemCount", "qualityScore" FROM entry_candidates ORDER BY "createdAt" DESC, "qualityScore" DESC, "itemCount" DESC, id DESC LIMIT ? OFFSET ?",
            "values": [
              "active",
              "processed",
              "allowed",
              "restored",
              false,
              true,
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
              2,
              0,
            ],
          },
          {
            "details": [
              "CO-ROUTINE grouped_entries",
              "MATERIALIZE all_entry_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "SEARCH cc USING INDEX content_clusters_status_latestCreatedAt_idx (status=? AND latestCreatedAt>?)",
              "CORRELATED SCALAR SUBQUERY 1",
              "SEARCH vm USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH vs USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN all_entry_candidates",
              "USE TEMP B-TREE FOR GROUP BY",
              "MATERIALIZE total_entries",
              "SCAN all_entry_candidates",
              "SCAN ge",
              "SEARCH g USING INDEX sqlite_autoindex_source_groups_1 (id=?)",
              "SCAN te",
              "USE TEMP B-TREE FOR ORDER BY",
            ],
            "mode": "enabled",
            "sql": "WITH cluster_entries AS ( SELECT cc.id AS id, 'cluster' AS type, cc.id AS "clusterId", cc."latestPublishedAt" AS "latestPublishedAt", cc."latestCreatedAt" AS "createdAt", cc."displayAverageScore" AS score, cc."displaySourceCount" AS "sourceCount", cc."displayItemCount" AS "itemCount", cc."displayItemCount" AS "totalItemCount", cc."dominantGroupId" AS "entryGroupId", cc."displayQualityScore" AS "qualityScore" FROM "content_clusters" cc WHERE cc.status = ? AND cc."displayItemCount" > 1 AND cc."latestCreatedAt" IS NOT NULL AND EXISTS ( SELECT 1 FROM "items" vm INNER JOIN "sources" vs ON vs.id = vm."sourceId" WHERE vm."clusterId" = cc.id AND vm.status = ? AND vm."moderationStatus" IN (?,?) AND vm."isAggregation" = ? AND vs.enabled = ? ) ), single_entries AS ( SELECT i.id AS id, 'single' AS type, i."clusterId" AS "clusterId", i."publishedAt" AS "latestPublishedAt", i."createdAt" AS "createdAt", i."qualityScore" AS score, 1 AS "sourceCount", 1 AS "itemCount", s."groupId" AS "entryGroupId", CASE WHEN CAST(ROUND(i."qualityScore") AS INTEGER) > 100 THEN 100 WHEN CAST(ROUND(i."qualityScore") AS INTEGER) < 0 THEN 0 ELSE CAST(ROUND(i."qualityScore") AS INTEGER) END AS "qualityScore" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND (i."clusterId" IS NULL OR COALESCE(c."displayItemCount", 0) <= 1) AND i."isAggregation" = ? ), all_entry_candidates AS ( SELECT id, type, NULL AS "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", "totalItemCount", "entryGroupId", "qualityScore" FROM cluster_entries UNION ALL SELECT id, type, "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", CAST(1 AS INTEGER) AS "totalItemCount", "entryGroupId", "qualityScore" FROM single_entries ), entry_candidates AS ( SELECT * FROM all_entry_candidates ) , entry_count_candidates AS ( SELECT id, "entryGroupId" FROM entry_candidates ) , grouped_entries AS ( SELECT ecc."entryGroupId" AS id, COUNT(*) AS count FROM entry_count_candidates ecc WHERE ecc."entryGroupId" IS NOT NULL GROUP BY ecc."entryGroupId" ), total_entries AS ( SELECT COUNT(*) AS total FROM entry_count_candidates ) SELECT ge.id AS id, g.name AS name, g."sortOrder" AS "sortOrder", ge.count AS count, te.total AS total FROM grouped_entries ge INNER JOIN "source_groups" g ON g.id = ge.id CROSS JOIN total_entries te ORDER BY g."sortOrder" ASC, g.name ASC",
            "values": [
              "active",
              "processed",
              "allowed",
              "restored",
              false,
              true,
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
            ],
          },
          {
            "details": [
              "CO-ROUTINE all_entry_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "SEARCH cc USING INDEX content_clusters_status_latestCreatedAt_idx (status=? AND latestCreatedAt>?)",
              "CORRELATED SCALAR SUBQUERY 1",
              "SEARCH vm USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH vs USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN all_entry_candidates",
            ],
            "mode": "enabled",
            "sql": "WITH cluster_entries AS ( SELECT cc.id AS id, 'cluster' AS type, cc.id AS "clusterId", cc."latestPublishedAt" AS "latestPublishedAt", cc."latestCreatedAt" AS "createdAt", cc."displayAverageScore" AS score, cc."displaySourceCount" AS "sourceCount", cc."displayItemCount" AS "itemCount", cc."displayItemCount" AS "totalItemCount", cc."dominantGroupId" AS "entryGroupId", cc."displayQualityScore" AS "qualityScore" FROM "content_clusters" cc WHERE cc.status = ? AND cc."displayItemCount" > 1 AND cc."latestCreatedAt" IS NOT NULL AND EXISTS ( SELECT 1 FROM "items" vm INNER JOIN "sources" vs ON vs.id = vm."sourceId" WHERE vm."clusterId" = cc.id AND vm.status = ? AND vm."moderationStatus" IN (?,?) AND vm."isAggregation" = ? AND vs.enabled = ? ) ), single_entries AS ( SELECT i.id AS id, 'single' AS type, i."clusterId" AS "clusterId", i."publishedAt" AS "latestPublishedAt", i."createdAt" AS "createdAt", i."qualityScore" AS score, 1 AS "sourceCount", 1 AS "itemCount", s."groupId" AS "entryGroupId", CASE WHEN CAST(ROUND(i."qualityScore") AS INTEGER) > 100 THEN 100 WHEN CAST(ROUND(i."qualityScore") AS INTEGER) < 0 THEN 0 ELSE CAST(ROUND(i."qualityScore") AS INTEGER) END AS "qualityScore" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND (i."clusterId" IS NULL OR COALESCE(c."displayItemCount", 0) <= 1) AND i."isAggregation" = ? ), all_entry_candidates AS ( SELECT id, type, NULL AS "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", "totalItemCount", "entryGroupId", "qualityScore" FROM cluster_entries UNION ALL SELECT id, type, "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", CAST(1 AS INTEGER) AS "totalItemCount", "entryGroupId", "qualityScore" FROM single_entries ), entry_candidates AS ( SELECT * FROM all_entry_candidates ) , entry_count_candidates AS ( SELECT id, "entryGroupId" FROM entry_candidates ) SELECT COUNT(*) AS total FROM entry_count_candidates",
            "values": [
              "active",
              "processed",
              "allowed",
              "restored",
              false,
              true,
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
            ],
          },
          {
            "details": [
              "CO-ROUTINE all_entry_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "CO-ROUTINE cluster_groups",
              "MATERIALIZE cluster_match_counts",
              "MATERIALIZE relevant_clusters",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR DISTINCT",
              "SCAN rc",
              "SEARCH i USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "MATERIALIZE cluster_score_groups",
              "SEARCH i USING INDEX items_status_moderationStatus_updatedAt_idx (status=? AND moderationStatus=?)",
              "SEARCH rc USING AUTOMATIC COVERING INDEX (id=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH cc USING COVERING INDEX sqlite_autoindex_content_clusters_1 (id=?)",
              "USE TEMP B-TREE FOR GROUP BY",
              "USE TEMP B-TREE FOR count(DISTINCT)",
              "MATERIALIZE (subquery-8)",
              "CO-ROUTINE (subquery-18)",
              "CO-ROUTINE cluster_match_group_counts",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH rc USING AUTOMATIC COVERING INDEX (id=?)",
              "USE TEMP B-TREE FOR GROUP BY",
              "SCAN cmgc",
              "USE TEMP B-TREE FOR ORDER BY",
              "SCAN (subquery-18)",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?)",
              "SEARCH cmc USING AUTOMATIC COVERING INDEX (id=?) LEFT-JOIN",
              "SEARCH csg USING AUTOMATIC COVERING INDEX (id=?) LEFT-JOIN",
              "BLOOM FILTER ON (subquery-8) (rn=? AND clusterId=?)",
              "SEARCH (subquery-8) USING AUTOMATIC PARTIAL COVERING INDEX (rn=? AND clusterId=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "USE TEMP B-TREE FOR count(DISTINCT)",
              "SCAN cg",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cmc USING AUTOMATIC COVERING INDEX (id=?) LEFT-JOIN",
              "SEARCH csg USING AUTOMATIC COVERING INDEX (id=?) LEFT-JOIN",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN all_entry_candidates",
              "USE TEMP B-TREE FOR ORDER BY",
            ],
            "mode": "legacy",
            "sql": "WITH matched_items AS ( SELECT i.id AS "itemId", i."clusterId" AS "clusterId", i."sourceId" AS "sourceId", i."publishedAt" AS "publishedAt", i."createdAt" AS "createdAt", i."qualityScore" AS "qualityScore", s."groupId" AS "sourceGroupId", NULL AS "originalTitle", NULL AS "translatedTitle", NULL AS "clusterTitle", NULL AS "clusterSummary" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND i."isAggregation" = ? ), base_filtered_items AS ( SELECT mi."itemId", mi."clusterId", mi."sourceId", mi."publishedAt", mi."createdAt", mi."qualityScore", mi."originalTitle", mi."translatedTitle", mi."sourceGroupId", mi."clusterTitle", mi."clusterSummary" FROM matched_items mi ), filtered_items AS ( SELECT * FROM base_filtered_items ), relevant_clusters AS ( SELECT DISTINCT fi."clusterId" AS id FROM filtered_items fi WHERE fi."clusterId" IS NOT NULL ), cluster_score_items AS ( SELECT i."clusterId" AS "clusterId", i."sourceId" AS "sourceId", i."qualityScore" AS "qualityScore" FROM "items" i INNER JOIN relevant_clusters rc ON rc.id = i."clusterId" INNER JOIN "sources" s ON s.id = i."sourceId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? ), cluster_score_groups AS ( SELECT csi."clusterId" AS id, CAST(ROUND(AVG(csi."qualityScore")) AS INTEGER) AS score, COUNT(*) AS "totalItemCount", COUNT(DISTINCT csi."sourceId") AS "sourceCount", -- 公开信息流评分 = 内容质量分 CASE WHEN CAST(ROUND(CAST(ROUND(AVG(csi."qualityScore")) AS INTEGER)) AS INTEGER) > 100 THEN 100 WHEN CAST(ROUND(CAST(ROUND(AVG(csi."qualityScore")) AS INTEGER)) AS INTEGER) < 0 THEN 0 ELSE CAST(ROUND(CAST(ROUND(AVG(csi."qualityScore")) AS INTEGER)) AS INTEGER) END AS "qualityScore" FROM cluster_score_items csi INNER JOIN "content_clusters" cc ON cc.id = csi."clusterId" GROUP BY csi."clusterId" ), cluster_match_group_counts AS ( SELECT mi."clusterId", mi."sourceGroupId" AS "groupId", COUNT(*) AS count, MIN(mi."createdAt") AS "firstCreatedAt" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" WHERE mi."sourceGroupId" IS NOT NULL GROUP BY mi."clusterId", mi."sourceGroupId" ), cluster_dominant_groups AS ( SELECT "clusterId", "groupId" FROM ( SELECT cmgc."clusterId", cmgc."groupId", ROW_NUMBER() OVER ( PARTITION BY cmgc."clusterId" ORDER BY cmgc.count DESC, cmgc."firstCreatedAt" ASC, cmgc."groupId" ASC ) AS rn FROM cluster_match_group_counts cmgc ) WHERE rn = 1 ), cluster_match_counts AS ( SELECT mi."clusterId" AS id, COUNT(*) AS "matchedItemCount" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" GROUP BY mi."clusterId" ), cluster_groups AS ( SELECT fi."clusterId" AS id, MAX(fi."publishedAt") AS "latestPublishedAt", MAX(fi."createdAt") AS "createdAt", MAX(COALESCE(csg.score, cc."displayAverageScore", cc.score, 0)) AS score, COUNT(*) AS "itemCount", COUNT(*) AS "matchedItemCount", COUNT(DISTINCT fi."sourceId") AS "sourceCount", COUNT(*) AS "totalItemCount", MAX(cc."displayItemCount") AS "displayItemCount", MIN(cdg."groupId") AS "entryGroupId", MAX(COALESCE(csg."qualityScore", cc."displayQualityScore", cc.score, 0)) AS "qualityScore" FROM filtered_items fi INNER JOIN "content_clusters" cc ON cc.id = fi."clusterId" LEFT JOIN cluster_match_counts cmc ON cmc.id = fi."clusterId" LEFT JOIN cluster_score_groups csg ON csg.id = fi."clusterId" LEFT JOIN cluster_dominant_groups cdg ON cdg."clusterId" = fi."clusterId" WHERE fi."clusterId" IS NOT NULL GROUP BY fi."clusterId" ), single_entries AS ( SELECT fi."itemId" AS id, 'single' AS type, fi."clusterId" AS "clusterId", fi."publishedAt" AS "latestPublishedAt", fi."createdAt" AS "createdAt", fi."qualityScore" AS score, 1 AS "sourceCount", 1 AS "itemCount", fi."sourceGroupId" AS "entryGroupId", -- 公开信息流评分 = 内容质量分 CASE WHEN CAST(ROUND(fi."qualityScore") AS INTEGER) > 100 THEN 100 WHEN CAST(ROUND(fi."qualityScore") AS INTEGER) < 0 THEN 0 ELSE CAST(ROUND(fi."qualityScore") AS INTEGER) END AS "qualityScore" FROM filtered_items fi LEFT JOIN cluster_match_counts cmc ON cmc.id = fi."clusterId" LEFT JOIN cluster_score_groups csg ON csg.id = fi."clusterId" LEFT JOIN "content_clusters" cc ON cc.id = fi."clusterId" WHERE fi."clusterId" IS NULL OR COALESCE(cc."displayItemCount", 0) <= 1 ), cluster_entries AS ( SELECT cg.id AS id, 'cluster' AS type, cg.id AS "clusterId", cg."latestPublishedAt" AS "latestPublishedAt", cg."createdAt" AS "createdAt", cg.score AS score, cg."sourceCount" AS "sourceCount", cg."itemCount" AS "itemCount", cg."totalItemCount" AS "totalItemCount", cg."entryGroupId" AS "entryGroupId", cg."qualityScore" AS "qualityScore" FROM cluster_groups cg WHERE cg."displayItemCount" > 1 ), all_entry_candidates AS ( SELECT id, type, NULL AS "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", "totalItemCount", "entryGroupId", "qualityScore" FROM cluster_entries UNION ALL SELECT id, type, "clusterId", "latestPublishedAt", "createdAt", score, "sourceCount", "itemCount", CAST(1 AS INTEGER) AS "totalItemCount", "entryGroupId", "qualityScore" FROM single_entries ), entry_candidates AS ( SELECT * FROM all_entry_candidates ) SELECT id, type AS "entryType", "clusterId", "latestPublishedAt", "createdAt", "qualityScore" AS score, "sourceCount", "itemCount", "totalItemCount", "qualityScore" FROM entry_candidates ORDER BY "createdAt" DESC, "qualityScore" DESC, "itemCount" DESC, id DESC LIMIT ? OFFSET ?",
            "values": [
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
              "processed",
              "allowed",
              "restored",
              true,
              2,
              0,
            ],
          },
          {
            "details": [
              "CO-ROUTINE grouped_entries",
              "MATERIALIZE entry_count_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "MATERIALIZE cluster_count_entries",
              "MATERIALIZE cluster_match_counts",
              "MATERIALIZE relevant_clusters",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR DISTINCT",
              "SCAN rc",
              "SEARCH i USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "MATERIALIZE (subquery-7)",
              "CO-ROUTINE (subquery-16)",
              "MATERIALIZE cluster_match_group_counts",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH rc USING AUTOMATIC COVERING INDEX (id=?)",
              "USE TEMP B-TREE FOR GROUP BY",
              "SCAN cmgc",
              "USE TEMP B-TREE FOR ORDER BY",
              "SCAN (subquery-16)",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cmc USING AUTOMATIC COVERING INDEX (id=?)",
              "BLOOM FILTER ON (subquery-7) (rn=? AND clusterId=?)",
              "SEARCH (subquery-7) USING AUTOMATIC PARTIAL COVERING INDEX (rn=? AND clusterId=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "SCAN cluster_count_entries",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN ecc",
              "USE TEMP B-TREE FOR GROUP BY",
              "MATERIALIZE total_entries",
              "SCAN entry_count_candidates",
              "SCAN ge",
              "SEARCH g USING INDEX sqlite_autoindex_source_groups_1 (id=?)",
              "SCAN te",
              "USE TEMP B-TREE FOR ORDER BY",
            ],
            "mode": "legacy",
            "sql": "WITH matched_items AS ( SELECT i.id AS "itemId", i."clusterId" AS "clusterId", i."publishedAt" AS "publishedAt", i."createdAt" AS "createdAt", i."originalTitle" AS "originalTitle", i."translatedTitle" AS "translatedTitle", i.author AS author, s."groupId" AS "sourceGroupId", c.title AS "clusterTitle" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND i."isAggregation" = ? ), base_filtered_items AS ( SELECT mi."itemId", mi."clusterId", mi."publishedAt", mi."createdAt", mi."sourceGroupId" FROM matched_items mi ), filtered_items AS ( SELECT * FROM base_filtered_items ), relevant_clusters AS ( SELECT DISTINCT fi."clusterId" AS id FROM filtered_items fi WHERE fi."clusterId" IS NOT NULL ), cluster_match_counts AS ( SELECT mi."clusterId" AS id, COUNT(*) AS "matchedItemCount" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" GROUP BY mi."clusterId" ), cluster_match_group_counts AS ( SELECT mi."clusterId", mi."sourceGroupId" AS "groupId", COUNT(*) AS count, MIN(mi."createdAt") AS "firstCreatedAt" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" WHERE mi."sourceGroupId" IS NOT NULL GROUP BY mi."clusterId", mi."sourceGroupId" ), cluster_dominant_groups AS ( SELECT "clusterId", "groupId" FROM ( SELECT cmgc."clusterId", cmgc."groupId", ROW_NUMBER() OVER ( PARTITION BY cmgc."clusterId" ORDER BY cmgc.count DESC, cmgc."firstCreatedAt" ASC, cmgc."groupId" ASC ) AS rn FROM cluster_match_group_counts cmgc ) WHERE rn = 1 ), cluster_count_entries AS ( SELECT fi."clusterId" AS id, MIN(cdg."groupId") AS "entryGroupId" FROM filtered_items fi INNER JOIN cluster_match_counts cmc ON cmc.id = fi."clusterId" INNER JOIN "content_clusters" cc ON cc.id = fi."clusterId" LEFT JOIN cluster_dominant_groups cdg ON cdg."clusterId" = fi."clusterId" WHERE fi."clusterId" IS NOT NULL AND (cc."displayItemCount" > 1) GROUP BY fi."clusterId" ), single_count_entries AS ( SELECT fi."itemId" AS id, fi."sourceGroupId" AS "entryGroupId" FROM filtered_items fi LEFT JOIN "content_clusters" cc ON cc.id = fi."clusterId" WHERE fi."clusterId" IS NULL OR COALESCE(cc."displayItemCount", 0) <= 1 ), entry_count_candidates AS ( SELECT id, "entryGroupId" FROM cluster_count_entries UNION ALL SELECT id, "entryGroupId" FROM single_count_entries ) , grouped_entries AS ( SELECT ecc."entryGroupId" AS id, COUNT(*) AS count FROM entry_count_candidates ecc WHERE ecc."entryGroupId" IS NOT NULL GROUP BY ecc."entryGroupId" ), total_entries AS ( SELECT COUNT(*) AS total FROM entry_count_candidates ) SELECT ge.id AS id, g.name AS name, g."sortOrder" AS "sortOrder", ge.count AS count, te.total AS total FROM grouped_entries ge INNER JOIN "source_groups" g ON g.id = ge.id CROSS JOIN total_entries te ORDER BY g."sortOrder" ASC, g.name ASC",
            "values": [
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
            ],
          },
          {
            "details": [
              "CO-ROUTINE entry_count_candidates",
              "COMPOUND QUERY",
              "LEFT-MOST SUBQUERY",
              "CO-ROUTINE cluster_count_entries",
              "MATERIALIZE cluster_match_counts",
              "MATERIALIZE relevant_clusters",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR DISTINCT",
              "SCAN rc",
              "SEARCH i USING INDEX items_clusterId_status_moderationStatus_updatedAt_idx (clusterId=? AND status=? AND moderationStatus=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "MATERIALIZE (subquery-7)",
              "CO-ROUTINE (subquery-14)",
              "CO-ROUTINE cluster_match_group_counts",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH rc USING AUTOMATIC COVERING INDEX (id=?)",
              "USE TEMP B-TREE FOR GROUP BY",
              "SCAN cmgc",
              "USE TEMP B-TREE FOR ORDER BY",
              "SCAN (subquery-14)",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cmc USING AUTOMATIC COVERING INDEX (id=?)",
              "BLOOM FILTER ON (subquery-7) (rn=? AND clusterId=?)",
              "SEARCH (subquery-7) USING AUTOMATIC PARTIAL COVERING INDEX (rn=? AND clusterId=?) LEFT-JOIN",
              "USE TEMP B-TREE FOR GROUP BY",
              "SCAN cluster_count_entries",
              "UNION ALL",
              "SEARCH i USING INDEX items_status_moderationStatus_isAggregation_createdAt_idx (status=? AND moderationStatus=? AND isAggregation=?)",
              "SEARCH s USING INDEX sqlite_autoindex_sources_1 (id=?)",
              "SEARCH c USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SEARCH cc USING INDEX sqlite_autoindex_content_clusters_1 (id=?) LEFT-JOIN",
              "SCAN entry_count_candidates",
            ],
            "mode": "legacy",
            "sql": "WITH matched_items AS ( SELECT i.id AS "itemId", i."clusterId" AS "clusterId", i."publishedAt" AS "publishedAt", i."createdAt" AS "createdAt", i."originalTitle" AS "originalTitle", i."translatedTitle" AS "translatedTitle", i.author AS author, s."groupId" AS "sourceGroupId", c.title AS "clusterTitle" FROM "items" i INNER JOIN "sources" s ON s.id = i."sourceId" LEFT JOIN "content_clusters" c ON c.id = i."clusterId" WHERE i.status = ? AND i."moderationStatus" IN (?,?) AND s.enabled = ? AND (i."clusterId" IS NULL OR c.status = ?) AND i."isAggregation" = ? ), base_filtered_items AS ( SELECT mi."itemId", mi."clusterId", mi."publishedAt", mi."createdAt", mi."sourceGroupId" FROM matched_items mi ), filtered_items AS ( SELECT * FROM base_filtered_items ), relevant_clusters AS ( SELECT DISTINCT fi."clusterId" AS id FROM filtered_items fi WHERE fi."clusterId" IS NOT NULL ), cluster_match_counts AS ( SELECT mi."clusterId" AS id, COUNT(*) AS "matchedItemCount" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" GROUP BY mi."clusterId" ), cluster_match_group_counts AS ( SELECT mi."clusterId", mi."sourceGroupId" AS "groupId", COUNT(*) AS count, MIN(mi."createdAt") AS "firstCreatedAt" FROM filtered_items mi INNER JOIN relevant_clusters rc ON rc.id = mi."clusterId" WHERE mi."sourceGroupId" IS NOT NULL GROUP BY mi."clusterId", mi."sourceGroupId" ), cluster_dominant_groups AS ( SELECT "clusterId", "groupId" FROM ( SELECT cmgc."clusterId", cmgc."groupId", ROW_NUMBER() OVER ( PARTITION BY cmgc."clusterId" ORDER BY cmgc.count DESC, cmgc."firstCreatedAt" ASC, cmgc."groupId" ASC ) AS rn FROM cluster_match_group_counts cmgc ) WHERE rn = 1 ), cluster_count_entries AS ( SELECT fi."clusterId" AS id, MIN(cdg."groupId") AS "entryGroupId" FROM filtered_items fi INNER JOIN cluster_match_counts cmc ON cmc.id = fi."clusterId" INNER JOIN "content_clusters" cc ON cc.id = fi."clusterId" LEFT JOIN cluster_dominant_groups cdg ON cdg."clusterId" = fi."clusterId" WHERE fi."clusterId" IS NOT NULL AND (cc."displayItemCount" > 1) GROUP BY fi."clusterId" ), single_count_entries AS ( SELECT fi."itemId" AS id, fi."sourceGroupId" AS "entryGroupId" FROM filtered_items fi LEFT JOIN "content_clusters" cc ON cc.id = fi."clusterId" WHERE fi."clusterId" IS NULL OR COALESCE(cc."displayItemCount", 0) <= 1 ), entry_count_candidates AS ( SELECT id, "entryGroupId" FROM cluster_count_entries UNION ALL SELECT id, "entryGroupId" FROM single_count_entries ) SELECT COUNT(*) AS total FROM entry_count_candidates",
            "values": [
              "processed",
              "allowed",
              "restored",
              true,
              "active",
              false,
            ],
          },
        ],
        "sqliteVersion": "3.46.0",
      }
    `);
  });

  it("supports page and size parameters for feed pagination", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=7d&page=2&size=2"));

      const json = await response.json();

      expect(json.items).toHaveLength(2);
      expect(json.items[0]).toMatchObject({
        type: "single",
        id: "item-b1",
      });
      expect(json.items[1]).toMatchObject({
        type: "single",
        id: "item-c1",
      });
      expect(json.pagination).toMatchObject({
        page: 2,
        size: 2,
        total: 4,
        totalPages: 2,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("paginates aggregated entries without materializing the full feed item set", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const findManySpy = vi.spyOn(prisma.item, "findMany");

    try {
      const filters = resolveFeedFilters(
        {
          range: "7d",
          sort: "time_desc",
          start: null,
          end: null,
          groupId: null,
          sourceId: null,
          title: null,
        },
        new Date("2026-04-10T12:00:00.000Z"),
      );

      const result = await listFeedItems(filters, { page: 1, size: 2 });

      expect(result.pagination).toMatchObject({
        page: 1,
        size: 2,
        total: 4,
        totalPages: 2,
      });
      expect(result.items).toHaveLength(2);
      expect(findManySpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            cluster: true,
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["time_desc", "score_desc"] as const)("keeps mixed entry ordering stable across pages for %s", async (sort) => {
    const source = await prisma.source.findFirstOrThrow({ where: { rssUrl: "https://api.example.com/feed.xml" } });
    await prisma.contentCluster.create({ data: {
      id: "tie-cluster-z", kind: "topic", title: "Tied cluster", summary: "tie", score: 77, itemCount: 2,
      latestPublishedAt: new Date("2026-04-10T10:00:00Z"), status: "active", fingerprint: "tie-cluster",
    } });
    await prisma.item.createMany({ data: ["tie-single-a", "tie-single-z", "tie-cluster-item-a", "tie-cluster-item-z"].map((id) => ({
      id, sourceId: source.id, clusterId: id.startsWith("tie-cluster-item") ? "tie-cluster-z" : null,
      originalUrl: `https://api.example.com/${id}`, canonicalUrl: `https://api.example.com/${id}`, urlHash: id,
      originalTitle: id, translatedTitle: id, publishedAt: new Date("2026-04-10T10:00:00Z"), summaryText: "tie",
      status: "processed", moderationStatus: "allowed", qualityScore: 77, qualityRationale: "tie", language: "en",
      createdAt: new Date("2026-04-10T10:00:00Z"),
    })) });
    await refreshClusterFeedStats(["tie-cluster-z"]);
    const filters = resolveFeedFilters({ range: "all", sort, start: null, end: null, groupId: null, sourceId: null, title: null }, new Date("2026-04-10T12:00:00.000Z"));
    const firstPage = await listFeedItems(filters, { page: 1, size: 2 });
    const pageNumbers = Array.from({ length: firstPage.pagination.totalPages }, (_, index) => index + 1);
    const pages = await Promise.all(pageNumbers.map((page) => listFeedItems(filters, { page, size: 2 })));
    const repeatedPages = await Promise.all(pageNumbers.map((page) => listFeedItems(filters, { page, size: 2 })));
    const ids = pages.flatMap(({ items }) => items.map(({ id }) => id));
    if (sort === "time_desc") {
      expect(ids).toMatchInlineSnapshot(`
        [
          "tie-cluster-z",
          "tie-single-z",
          "tie-single-a",
          "cluster-a",
          "item-timezone-created",
          "item-b1",
          "item-c1",
          "item-created-too-old",
        ]
      `);
    } else {
      expect(ids).toMatchInlineSnapshot(`
        [
          "item-c1",
          "cluster-a",
          "tie-cluster-z",
          "tie-single-z",
          "tie-single-a",
          "item-timezone-created",
          "item-created-too-old",
          "item-b1",
        ]
      `);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith("tie-") || id === "tie-cluster-z")).toEqual([
      "tie-cluster-z", "tie-single-z", "tie-single-a",
    ]);
    expect(repeatedPages.flatMap(({ items }) => items.map(({ id }) => id))).toEqual(ids);
  });

  it("filters the mixed feed by a custom start and end date range", async () => {
    const { GET } = await import("@/app/api/feed/route");
    const response = await GET(new Request("http://localhost/api/feed?range=7d&start=2026-04-10&end=2026-04-10"));

    const json = await response.json();

    expect(json.items).toHaveLength(2);
    expect(json.items[0]).toMatchObject({
      type: "cluster",
      id: "cluster-a",
      itemCount: 2,
    });
    expect(json.items[1]).toMatchObject({
      type: "single",
      id: "item-timezone-created",
    });
    expect(json.start).toBe("2026-04-10");
    expect(json.end).toBe("2026-04-10");
    expect(json.items.map((item: { id: string }) => item.id)).toEqual(["cluster-a", "item-timezone-created"]);
  });

  it("includes exact Shanghai custom-day createdAt boundaries for singles and clusters", async () => {
    const source = await prisma.source.findFirstOrThrow({ where: { rssUrl: "https://api.example.com/feed.xml" } });
    const start = new Date("2026-04-09T16:00:00.000Z");
    const end = new Date("2026-04-10T15:59:59.999Z");
    await prisma.contentCluster.createMany({ data: [
      { id: "cluster-boundary-start", kind: "topic", title: "Start boundary", summary: "boundary", score: 80, itemCount: 2, latestPublishedAt: new Date("2025-01-01T00:00:00Z"), status: "active", fingerprint: "cluster-start" },
      { id: "cluster-boundary-end", kind: "topic", title: "End boundary", summary: "boundary", score: 80, itemCount: 2, latestPublishedAt: new Date("2025-01-01T00:00:00Z"), status: "active", fingerprint: "cluster-end" },
      { id: "cluster-boundary-before", kind: "topic", title: "Before boundary", summary: "boundary", score: 80, itemCount: 2, latestPublishedAt: new Date("2025-01-01T00:00:00Z"), status: "active", fingerprint: "cluster-before" },
      { id: "cluster-boundary-after", kind: "topic", title: "After boundary", summary: "boundary", score: 80, itemCount: 2, latestPublishedAt: new Date("2025-01-01T00:00:00Z"), status: "active", fingerprint: "cluster-after" },
    ] });
    const rows = [
      ["single-boundary-start", null, start], ["single-boundary-end", null, end],
      ["single-boundary-before", null, new Date(start.getTime() - 1)], ["single-boundary-after", null, new Date(end.getTime() + 1)],
      ["cluster-start-item-a", "cluster-boundary-start", start], ["cluster-start-item-b", "cluster-boundary-start", start],
      ["cluster-end-item-a", "cluster-boundary-end", end], ["cluster-end-item-b", "cluster-boundary-end", end],
      ["cluster-before-item-a", "cluster-boundary-before", new Date(start.getTime() - 1)], ["cluster-before-item-b", "cluster-boundary-before", new Date(start.getTime() - 1)],
      ["cluster-after-item-a", "cluster-boundary-after", new Date(end.getTime() + 1)], ["cluster-after-item-b", "cluster-boundary-after", new Date(end.getTime() + 1)],
    ] as const;
    await prisma.item.createMany({ data: rows.map(([id, clusterId, createdAt]) => ({
      id, sourceId: source.id, clusterId, originalUrl: `https://api.example.com/${id}`, canonicalUrl: `https://api.example.com/${id}`,
      urlHash: id, originalTitle: id, translatedTitle: id, publishedAt: new Date("2030-01-01T00:00:00Z"),
      summaryText: id, status: "processed", moderationStatus: "allowed", qualityScore: 80, qualityRationale: "boundary",
      language: "en", createdAt,
    })) });
    await refreshClusterFeedStats(["cluster-boundary-start", "cluster-boundary-end", "cluster-boundary-before", "cluster-boundary-after"]);
    const originalMode = process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
    try {
      const { GET } = await import("@/app/api/feed/route");
      for (const mode of ["default", "legacy"] as const) {
        if (mode === "legacy") process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED = "false";
        else delete process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
        const response = await GET(new Request("http://localhost/api/feed?range=7d&start=2026-04-10&end=2026-04-10"));
        const json = await response.json();
        const ids = json.items.map((item: { id: string }) => item.id);
        expect([...ids].sort()).toEqual([
          "cluster-a", "cluster-boundary-end", "cluster-boundary-start", "item-timezone-created",
          "single-boundary-end", "single-boundary-start",
        ].sort());
        for (const id of [
          "single-boundary-before", "single-boundary-after",
          "cluster-boundary-before", "cluster-boundary-after",
          "cluster-before-item-a", "cluster-before-item-b", "cluster-after-item-a", "cluster-after-item-b",
        ]) expect(ids).not.toContain(id);
        expect(json.items.find((item: { id: string }) => item.id === "cluster-boundary-start")).toMatchObject({ type: "cluster", itemCount: 2 });
        expect(json.items.find((item: { id: string }) => item.id === "cluster-boundary-end")).toMatchObject({ type: "cluster", itemCount: 2 });
      }
    } finally {
      if (originalMode === undefined) delete process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED;
      else process.env.FEED_CLUSTER_ENTITY_FILTERING_ENABLED = originalMode;
    }
  });

  it("filters by item createdAt using the default Asia/Shanghai day boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=today"));

      const json = await response.json();
      const itemIds = json.items.map((item: { id: string }) => item.id);

      expect(itemIds).toContain("cluster-a");
      expect(itemIds).toContain("item-timezone-created");
      expect(itemIds).not.toContain("item-created-too-old");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns group badges for single entries and cluster majority groups", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const [aiGroup, researchGroup] = await Promise.all([
        prisma.sourceGroup.create({ data: { id: "group-ai", name: "AI", sortOrder: 1 } }),
        prisma.sourceGroup.create({ data: { id: "group-research", name: "研究", sortOrder: 2 } }),
      ]);
      const baseSource = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });
      await prisma.source.update({
        where: { id: baseSource.id },
        data: { groupId: aiGroup.id },
      });
      const researchSource = await prisma.source.create({
        data: {
          id: "source-research",
          name: "Research Feed",
          rssUrl: "https://research.example.com/feed.xml",
          siteUrl: "https://research.example.com",
          groupId: researchGroup.id,
          enabled: true,
          aiParsingEnabled: true,
        },
      });
      await prisma.contentCluster.create({
        data: {
          id: "cluster-dominant-group",
          kind: "topic",
          title: "Dominant Group Cluster",
          summary: "Dominant group summary",
          score: 80,
          itemCount: 5,
          latestPublishedAt: new Date("2026-04-10T11:00:00.000Z"),
          status: "active",
          fingerprint: "dominant-group-cluster",
        },
      });
      await prisma.item.createMany({
        data: [
          {
            id: "dominant-ai-1",
            sourceId: baseSource.id,
            clusterId: "cluster-dominant-group",
            originalUrl: "https://api.example.com/dominant-ai-1",
            canonicalUrl: "https://api.example.com/dominant-ai-1",
            urlHash: "hash-dominant-ai-1",
            originalTitle: "Dominant AI 1",
            publishedAt: new Date("2026-04-10T11:00:00.000Z"),
            summaryText: "AI 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 81,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T11:00:00.000Z"),
          },
          {
            id: "dominant-ai-2",
            sourceId: baseSource.id,
            clusterId: "cluster-dominant-group",
            originalUrl: "https://api.example.com/dominant-ai-2",
            canonicalUrl: "https://api.example.com/dominant-ai-2",
            urlHash: "hash-dominant-ai-2",
            originalTitle: "Dominant AI 2",
            publishedAt: new Date("2026-04-10T10:59:00.000Z"),
            summaryText: "AI 2",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 80,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:59:00.000Z"),
          },
          {
            id: "dominant-research-1",
            sourceId: researchSource.id,
            clusterId: "cluster-dominant-group",
            originalUrl: "https://research.example.com/dominant-1",
            canonicalUrl: "https://research.example.com/dominant-1",
            urlHash: "hash-dominant-research-1",
            originalTitle: "Dominant Research 1",
            publishedAt: new Date("2026-04-10T10:58:00.000Z"),
            summaryText: "Research 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 82,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:58:00.000Z"),
          },
          {
            id: "dominant-research-2",
            sourceId: researchSource.id,
            clusterId: "cluster-dominant-group",
            originalUrl: "https://research.example.com/dominant-2",
            canonicalUrl: "https://research.example.com/dominant-2",
            urlHash: "hash-dominant-research-2",
            originalTitle: "Dominant Research 2",
            publishedAt: new Date("2026-04-10T10:57:00.000Z"),
            summaryText: "Research 2",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 83,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:57:00.000Z"),
          },
          {
            id: "dominant-research-3",
            sourceId: researchSource.id,
            clusterId: "cluster-dominant-group",
            originalUrl: "https://research.example.com/dominant-3",
            canonicalUrl: "https://research.example.com/dominant-3",
            urlHash: "hash-dominant-research-3",
            originalTitle: "Dominant Research 3",
            publishedAt: new Date("2026-04-10T10:56:00.000Z"),
            summaryText: "Research 3",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 84,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:56:00.000Z"),
          },
        ],
      });
      await refreshClusterFeedStats(["cluster-dominant-group", "cluster-a", "cluster-b", "cluster-c"]);

      const { GET } = await import("@/app/api/feed/route");
      const [defaultResponse, aiResponse, researchResponse] = await Promise.all([
        GET(new Request("http://localhost/api/feed?range=all")),
        GET(new Request(`http://localhost/api/feed?range=all&groupId=${aiGroup.id}`)),
        GET(new Request(`http://localhost/api/feed?range=all&groupId=${researchGroup.id}`)),
      ]);
      const defaultJson = await defaultResponse.json();
      const aiJson = await aiResponse.json();
      const researchJson = await researchResponse.json();
      const defaultCluster = defaultJson.items.find((item: { id: string }) => item.id === "cluster-dominant-group");
      const aiFilteredCluster = aiJson.items.find((item: { id: string }) => item.id === "cluster-dominant-group");
      const researchFilteredCluster = researchJson.items.find(
        (item: { id: string }) => item.id === "cluster-dominant-group",
      );

      expect(defaultCluster).toMatchObject({
        type: "cluster",
        group: {
          id: researchGroup.id,
          name: "研究",
        },
      });
      expect(aiFilteredCluster).toBeUndefined();
      expect(researchFilteredCluster).toMatchObject({
        type: "cluster",
        group: {
          id: researchGroup.id,
          name: "研究",
        },
      });
      expect(defaultJson.items.find((item: { id: string }) => item.id === "item-timezone-created")).toMatchObject({
        group: {
          id: aiGroup.id,
          name: "AI",
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts cross-group clusters only under their dominant group", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const [aiGroup, researchGroup] = await Promise.all([
        prisma.sourceGroup.create({ data: { id: "group-count-ai", name: "AI", sortOrder: 1 } }),
        prisma.sourceGroup.create({ data: { id: "group-count-research", name: "研究", sortOrder: 2 } }),
      ]);
      const baseSource = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });
      await prisma.source.update({
        where: { id: baseSource.id },
        data: { groupId: aiGroup.id },
      });
      const researchSource = await prisma.source.create({
        data: {
          id: "source-count-research",
          name: "Research Count Feed",
          rssUrl: "https://research-count.example.com/feed.xml",
          siteUrl: "https://research-count.example.com",
          groupId: researchGroup.id,
          enabled: true,
          aiParsingEnabled: true,
        },
      });
      await prisma.contentCluster.create({
        data: {
          id: "cluster-cross-group-count",
          kind: "topic",
          title: "Cross Group Count Cluster",
          summary: "Cross group count summary",
          score: 80,
          itemCount: 3,
          latestPublishedAt: new Date("2026-04-10T11:00:00.000Z"),
          status: "active",
          fingerprint: "cross-group-count-cluster",
        },
      });
      await prisma.item.createMany({
        data: [
          {
            id: "cross-count-ai-1",
            sourceId: baseSource.id,
            clusterId: "cluster-cross-group-count",
            originalUrl: "https://api.example.com/cross-count-ai-1",
            canonicalUrl: "https://api.example.com/cross-count-ai-1",
            urlHash: "hash-cross-count-ai-1",
            originalTitle: "Cross Count AI 1",
            publishedAt: new Date("2026-04-10T11:00:00.000Z"),
            summaryText: "AI 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 81,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T11:00:00.000Z"),
          },
          {
            id: "cross-count-ai-2",
            sourceId: baseSource.id,
            clusterId: "cluster-cross-group-count",
            originalUrl: "https://api.example.com/cross-count-ai-2",
            canonicalUrl: "https://api.example.com/cross-count-ai-2",
            urlHash: "hash-cross-count-ai-2",
            originalTitle: "Cross Count AI 2",
            publishedAt: new Date("2026-04-10T10:59:00.000Z"),
            summaryText: "AI 2",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 80,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:59:00.000Z"),
          },
          {
            id: "cross-count-research-1",
            sourceId: researchSource.id,
            clusterId: "cluster-cross-group-count",
            originalUrl: "https://research-count.example.com/cross-count-research-1",
            canonicalUrl: "https://research-count.example.com/cross-count-research-1",
            urlHash: "hash-cross-count-research-1",
            originalTitle: "Cross Count Research 1",
            publishedAt: new Date("2026-04-10T10:58:00.000Z"),
            summaryText: "Research 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 82,
            qualityRationale: "测试",
            language: "en",
            createdAt: new Date("2026-04-10T10:58:00.000Z"),
          },
        ],
      });
      await refreshClusterFeedStats(["cluster-cross-group-count", "cluster-a", "cluster-b", "cluster-c"]);

      const { GET } = await import("@/app/api/feed/route");
      const [defaultResponse, aiResponse, researchResponse] = await Promise.all([
        GET(new Request("http://localhost/api/feed?range=today&title=Cross%20Group%20Count")),
        GET(new Request(`http://localhost/api/feed?range=today&title=Cross%20Group%20Count&groupId=${aiGroup.id}`)),
        GET(new Request(`http://localhost/api/feed?range=today&title=Cross%20Group%20Count&groupId=${researchGroup.id}`)),
      ]);
      const defaultJson = await defaultResponse.json();
      const aiJson = await aiResponse.json();
      const researchJson = await researchResponse.json();
      const aiOption = defaultJson.groups.find((group: { id: string }) => group.id === aiGroup.id);
      const researchOption = defaultJson.groups.find((group: { id: string }) => group.id === researchGroup.id);

      expect(defaultJson.pagination.total).toBe(1);
      expect(defaultJson.groupTotalCount).toBe(1);
      expect(defaultJson.items.map((item: { id: string }) => item.id)).toEqual(["cluster-cross-group-count"]);
      expect(aiJson.pagination.total).toBe(1);
      expect(aiJson.groupTotalCount).toBe(defaultJson.groupTotalCount);
      expect(aiJson.groups).toEqual(defaultJson.groups);
      expect(researchJson.pagination.total).toBe(0);
      expect(researchJson.groupTotalCount).toBe(defaultJson.groupTotalCount);
      expect(researchJson.groups).toEqual(defaultJson.groups);
      expect(aiOption).toMatchObject({
        id: aiGroup.id,
        count: 1,
      });
      expect(researchOption).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults rss to the latest items without a time filter", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/rss/route");
      const response = await GET(new Request("http://localhost/api/feed/rss"));

      const xml = await response.text();

      expect(xml).toContain("<title>OpenAI Agent 发布</title>");
      expect(xml).toContain("<title>按创建时间归档</title>");
      expect(xml).toContain("<title>发布时间新但创建时间旧</title>");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses 100 entries as the default rss page size", async () => {
    const { DEFAULT_RSS_FEED_PAGE_SIZE } = await import("@/lib/feed/rss");

    expect(DEFAULT_RSS_FEED_PAGE_SIZE).toBe(100);
  });

  it("sorts the mixed feed by score when requested", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=7d&sort=score_desc"));

      const json = await response.json();

      expect(json.items).toHaveLength(4);
      expect(json.items[0]).toMatchObject({
        type: "single",
        id: "item-c1",
        score: 98,
      });
      expect(json.items[1]).toMatchObject({
        type: "cluster",
        id: "cluster-a",
        score: 90,
      });
      expect(json.items[2]).toMatchObject({
        type: "single",
        id: "item-timezone-created",
        score: 75,
      });
      expect(json.items[3]).toMatchObject({
        type: "single",
        id: "item-b1",
        score: 62,
      });
      expect(json.sort).toBe("score_desc");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps score sorting tied to content quality instead of multi-source boosts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const [firstSource, secondSource, thirdSource] = await Promise.all([
        prisma.source.create({
          data: {
            name: "Boost Feed 1",
            rssUrl: "https://boost-1.example.com/feed.xml",
            siteUrl: "https://boost-1.example.com",
            enabled: true,
            aiParsingEnabled: true,
          },
        }),
        prisma.source.create({
          data: {
            name: "Boost Feed 2",
            rssUrl: "https://boost-2.example.com/feed.xml",
            siteUrl: "https://boost-2.example.com",
            enabled: true,
            aiParsingEnabled: true,
          },
        }),
        prisma.source.create({
          data: {
            name: "Boost Feed 3",
            rssUrl: "https://boost-3.example.com/feed.xml",
            siteUrl: "https://boost-3.example.com",
            enabled: true,
            aiParsingEnabled: true,
          },
        }),
      ]);

      await prisma.contentCluster.create({
        data: {
          id: "cluster-boosted",
          kind: "topic",
          title: "多来源聚合内容",
          summary: "多来源聚合摘要",
          score: 93,
          itemCount: 3,
          latestPublishedAt: new Date("2026-04-07T09:00:00.000Z"),
          status: "active",
          fingerprint: "boosted-cluster",
        },
      });

      await prisma.item.createMany({
        data: [firstSource, secondSource, thirdSource].map((source, index) => ({
          id: `item-boosted-${index + 1}`,
          sourceId: source.id,
          clusterId: "cluster-boosted",
          originalUrl: `https://boost-${index + 1}.example.com/story`,
          canonicalUrl: `https://boost-${index + 1}.example.com/story`,
          urlHash: `hash-boosted-${index + 1}`,
          originalTitle: `Boosted Story ${index + 1}`,
          translatedTitle: `加权内容 ${index + 1}`,
          publishedAt: new Date(`2026-04-07T09:0${index}:00.000Z`),
          summaryText: `加权摘要 ${index + 1}`,
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 93,
          qualityRationale: "多来源高质量",
          language: "zh",
          createdAt: new Date(`2026-04-07T09:1${index}:00.000Z`),
        })),
      });
      await refreshClusterFeedStats(["cluster-boosted"]);

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=7d&sort=score_desc"));
      const json = await response.json();

      expect(json.items[0]).toMatchObject({
        type: "single",
        id: "item-c1",
        score: 98,
      });
      expect(json.items[1]).toMatchObject({
        type: "cluster",
        id: "cluster-boosted",
        score: 93,
        sourceCount: 3,
        itemCount: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a cluster when a child item title matches search and previews only matching items", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const childOnlyResponse = await GET(new Request("http://localhost/api/feed?range=7d&title=Story"));
      const response = await GET(new Request("http://localhost/api/feed?range=7d&title=OpenAI"));

      const childOnlyJson = await childOnlyResponse.json();
      const json = await response.json();

      expect(json.items.length).toBeGreaterThan(0);
      expect(json.items.some((item: { type: string; id: string }) => item.type === "cluster" && item.id === "cluster-a")).toBe(true);
      const childMatchedCluster = childOnlyJson.items.find((item: { id: string }) => item.id === "cluster-a");
      expect(childMatchedCluster).toMatchObject({ type: "cluster", itemCount: 2 });
      expect(childMatchedCluster.itemsPreview.map((item: { id: string }) => item.id)).toEqual(["item-a1", "item-a2"]);
      expect(json.title).toBe("OpenAI");
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds items by searching summary body text", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      // timezone-item has summaryText="创建时间落在东八区当天", search for "东八区" (3 chars)
      const response = await GET(new Request("http://localhost/api/feed?range=7d&title=东八区"));

      const json = await response.json();

      expect(json.items.length).toBeGreaterThan(0);
      // timezone-item has translatedTitle "按创建时间归档", should appear as single entry
      expect(json.items.some((item: { title: string }) => item.title === "按创建时间归档")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["fullText", "rssContent"])("matches quoted phrases in clustered and single %s bodies", async field => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      await prisma.item.update({
        where: { id: "item-a1" },
        data: { [field]: 'A unique "bodyneedle" phrase.' },
      });
      const { GET } = await import("@/app/api/feed/route");
      await prisma.item.update({
        where: { id: "item-timezone-created" },
        data: { [field]: 'Another unique "bodyneedle" phrase.' },
      });
      const phrase = encodeURIComponent('unique "bodyneedle"');
      const response = await GET(new Request(`http://localhost/api/feed?range=7d&title=${phrase}`));
      const json = await response.json();
      const cluster = json.items.find((item: { id: string }) => item.id === "cluster-a");

      expect(json.pagination.total).toBe(2);
      expect(json.items.some((item: { id: string }) => item.id === "item-timezone-created")).toBe(true);
      expect(cluster).toMatchObject({ type: "cluster", itemCount: 1, hasMoreItems: false });
      expect(cluster.itemsPreview.map((item: { id: string }) => item.id)).toEqual(["item-a1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches CJK text with trigram tokenizer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      // timezone-item has translatedTitle="按创建时间归档", search for substring "创建时间"
      const response = await GET(new Request("http://localhost/api/feed?range=7d&title=创建时间"));

      const json = await response.json();
      expect(json.items.length).toBeGreaterThan(0);
      expect(json.items.some((item: { title: string }) => item.title === "按创建时间归档")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches short CJK keywords that are below the trigram token length", async () => {
    const source = await prisma.source.findFirstOrThrow({
      where: { rssUrl: "https://api.example.com/feed.xml" },
    });

    await prisma.item.create({
      data: {
        id: "item-ant-group",
        sourceId: source.id,
        originalUrl: "https://api.example.com/ant-group",
        canonicalUrl: "https://api.example.com/ant-group",
        urlHash: "hash-ant-group",
        originalTitle: "Ant Group AI update",
        translatedTitle: "蚂蚁集团发布 AI 助手",
        author: "Author Ant",
        publishedAt: new Date("2026-04-10T10:00:00.000Z"),
        summaryText: "蚂蚁集团发布新的企业 AI 助手。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 80,
        qualityRationale: "高质量",
        language: "en",
        createdAt: new Date("2026-04-10T10:05:00.000Z"),
      },
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=7d&title=蚂蚁"));

      const json = await response.json();

      expect(json.items.some((item: { title: string }) => item.title === "蚂蚁集团发布 AI 助手")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns unfiltered results when search term is empty", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      const withSearch = await GET(new Request("http://localhost/api/feed?range=7d&title=Story"));
      const withoutSearch = await GET(new Request("http://localhost/api/feed?range=7d&title="));

      const filtered = await withSearch.json();
      const unfiltered = await withoutSearch.json();

      // Empty search should return more (or equal) results than filtered search
      expect(unfiltered.items.length).toBeGreaterThanOrEqual(filtered.items.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats FTS5 operators as literal search text", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const { GET } = await import("@/app/api/feed/route");
      // "AND" is an FTS5 operator; should be treated as literal text, not cause errors
      const response = await GET(new Request("http://localhost/api/feed?range=7d&title=AND"));

      const json = await response.json();
      // Should return a valid response without FTS5 syntax errors
      expect(json.items).toBeDefined();
      expect(json.pagination).toBeDefined();
      // "AND" likely doesn't match any test data, but shouldn't error
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters feed entries by group and only returns matching content", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const group = await prisma.sourceGroup.create({
        data: {
          name: "Infra",
        },
      });

      const groupedSource = await prisma.source.create({
        data: {
          name: "Grouped Feed",
          rssUrl: "https://grouped.example.com/feed.xml",
          siteUrl: "https://grouped.example.com",
          enabled: true,
          aiParsingEnabled: true,
          groupId: group.id,
        },
      });

      await prisma.contentCluster.create({
        data: {
          id: "cluster-grouped",
          kind: "topic",
          title: "Infra Launch",
          summary: "Infra summary",
          score: 85,
          itemCount: 1,
          latestPublishedAt: new Date("2026-04-10T10:00:00.000Z"),
          status: "active",
          fingerprint: "infra-launch",
        },
      });

      await prisma.item.create({
        data: {
          id: "item-grouped-1",
          sourceId: groupedSource.id,
          clusterId: "cluster-grouped",
          originalUrl: "https://grouped.example.com/post-1",
          canonicalUrl: "https://grouped.example.com/post-1",
          urlHash: "hash-grouped-1",
          originalTitle: "Infra story",
          translatedTitle: "基础设施动态",
          publishedAt: new Date("2026-04-10T10:00:00.000Z"),
          summaryText: "Infra item summary",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 85,
          qualityRationale: "高质量",
          language: "en",
        },
      });

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(
        new Request(`http://localhost/api/feed?range=7d&groupId=${group.id}`),
      );

      const json = await response.json();

      expect(json.items).toHaveLength(1);
      expect(json.items[0]).toMatchObject({
        type: "single",
        id: "item-grouped-1",
        title: "基础设施动态",
        sourceName: "Grouped Feed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns dynamic group counts for the current filter range while ignoring the selected group filter", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const infra = await prisma.sourceGroup.create({
        data: {
          name: "Infra",
        },
      });

      const ai = await prisma.sourceGroup.create({
        data: {
          name: "AI",
        },
      });

      const infraSource = await prisma.source.create({
        data: {
          name: "Infra Feed",
          rssUrl: "https://infra.example.com/feed.xml",
          siteUrl: "https://infra.example.com",
          enabled: true,
          aiParsingEnabled: true,
          groupId: infra.id,
        },
      });

      const aiSource = await prisma.source.create({
        data: {
          name: "AI Feed",
          rssUrl: "https://ai.example.com/feed.xml",
          siteUrl: "https://ai.example.com",
          enabled: true,
          aiParsingEnabled: true,
          groupId: ai.id,
        },
      });

      await prisma.item.createMany({
        data: [
          {
            id: "item-group-count-infra",
            sourceId: infraSource.id,
            originalUrl: "https://infra.example.com/post-1",
            canonicalUrl: "https://infra.example.com/post-1",
            urlHash: "hash-group-count-infra",
            originalTitle: "Infra count story",
            translatedTitle: "基础设施统计",
            publishedAt: new Date("2026-04-10T08:00:00.000Z"),
            summaryText: "Infra summary",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 80,
            qualityRationale: "高质量",
            language: "en",
          },
          {
            id: "item-group-count-ai",
            sourceId: aiSource.id,
            originalUrl: "https://ai.example.com/post-1",
            canonicalUrl: "https://ai.example.com/post-1",
            urlHash: "hash-group-count-ai",
            originalTitle: "AI count story",
            translatedTitle: "AI 统计",
            publishedAt: new Date("2026-04-10T09:00:00.000Z"),
            summaryText: "AI summary",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 81,
            qualityRationale: "高质量",
            language: "en",
          },
        ],
      });

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(
        new Request(`http://localhost/api/feed?range=7d&groupId=${infra.id}`),
      );

      const json = await response.json();

      expect(json.items).toHaveLength(1);
      expect(json.groupTotalCount).toBe(6);
      expect(json.groups).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: infra.id, name: "Infra", count: 1 }),
          expect.objectContaining({ id: ai.id, name: "AI", count: 1 }),
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the all-groups total for ungrouped items", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const ungroupedSource = await prisma.source.create({
        data: {
          name: "Ungrouped Feed",
          rssUrl: "https://ungrouped.example.com/feed.xml",
          siteUrl: "https://ungrouped.example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      });

      await prisma.item.createMany({
        data: [
          {
            id: "item-ungrouped-total-1",
            sourceId: ungroupedSource.id,
            originalUrl: "https://ungrouped.example.com/post-1",
            canonicalUrl: "https://ungrouped.example.com/post-1",
            urlHash: "hash-ungrouped-total-1",
            originalTitle: "Ungrouped story one",
            translatedTitle: "未分组内容一",
            publishedAt: new Date("2026-04-10T08:00:00.000Z"),
            summaryText: "summary 1",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 70,
            qualityRationale: "ok",
            language: "en",
          },
          {
            id: "item-ungrouped-total-2",
            sourceId: ungroupedSource.id,
            originalUrl: "https://ungrouped.example.com/post-2",
            canonicalUrl: "https://ungrouped.example.com/post-2",
            urlHash: "hash-ungrouped-total-2",
            originalTitle: "Ungrouped story two",
            translatedTitle: "未分组内容二",
            publishedAt: new Date("2026-04-10T09:00:00.000Z"),
            summaryText: "summary 2",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 71,
            qualityRationale: "ok",
            language: "en",
          },
        ],
      });

      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(new Request("http://localhost/api/feed?range=7d"));
      const json = await response.json();

      expect(json.groupTotalCount).toBe(6);
      expect(json.pagination.total).toBe(6);
      expect(json.groups).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns all cluster child items regardless of feed time filters", async () => {
    const source = await prisma.source.findFirstOrThrow({
      where: { rssUrl: "https://api.example.com/feed.xml" },
    });
    const parent = await prisma.item.create({
      data: {
        id: "aggregation-parent-cluster-detail",
        sourceId: source.id,
        originalUrl: "https://api.example.com/roundup-detail",
        canonicalUrl: "https://api.example.com/roundup-detail",
        urlHash: "aggregation-parent-cluster-detail",
        originalTitle: "Cluster Detail Parent",
        translatedTitle: "聚类详情父条目",
        publishedAt: new Date("2026-04-10T10:00:00.000Z"),
        summaryText: "父聚合摘要",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 80,
        qualityRationale: "聚合父条目",
        isAggregation: true,
        aggregationParseStatus: "parsed",
        createdAt: new Date("2026-04-10T10:00:00.000Z"),
      },
    });
    await prisma.item.create({
      data: {
        id: "aggregation-child-cluster-detail",
        sourceId: source.id,
        clusterId: "cluster-a",
        parentItemId: parent.id,
        originalUrl: "https://api.example.com/roundup-detail#child",
        canonicalUrl: "https://api.example.com/roundup-detail",
        urlHash: "aggregation-child-cluster-detail",
        originalTitle: "Cluster Detail Child",
        translatedTitle: "聚类详情子事件",
        publishedAt: new Date("2026-04-10T10:00:00.000Z"),
        summaryText: "子事件摘要",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 82,
        qualityRationale: "聚类详情 parent 元数据",
        isAggregation: false,
        createdAt: new Date("2026-04-10T10:00:00.000Z"),
      },
    });

    const { GET } = await import("@/app/api/feed/clusters/[id]/route");
    const response = await GET(
      new Request("http://localhost/api/feed/clusters/cluster-a?range=all&start=2026-04-11&end=2026-04-11"),
      { params: Promise.resolve({ id: "cluster-a" }) },
    );

    const json = await response.json();

    expect(json.items.map((item: { id: string }) => item.id)).toEqual([
      "aggregation-child-cluster-detail",
      "item-a1",
      "item-a2",
    ]);
    expect(json.items[0]).toMatchObject({
      aggregationParent: {
        id: parent.id,
        title: "聚类详情父条目",
        originalUrl: "https://api.example.com/roundup-detail",
      },
    });
  });

  it("filters cluster members by source and keeps their matching cluster visible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    try {
      const otherSource = await prisma.source.create({
        data: {
          name: "Other Feed",
          rssUrl: "https://other.example.com/feed.xml",
          siteUrl: "https://other.example.com",
          enabled: true,
          aiParsingEnabled: true,
        },
      });

      await prisma.contentCluster.create({
        data: {
          id: "cluster-mixed",
          kind: "topic",
          title: "Mixed Cluster",
          summary: "Mixed summary",
          score: 77,
          itemCount: 2,
          latestPublishedAt: new Date("2026-04-10T11:00:00.000Z"),
          status: "active",
          fingerprint: "mixed-cluster",
        },
      });

      const baseSource = await prisma.source.findFirstOrThrow({
        where: { rssUrl: "https://api.example.com/feed.xml" },
      });

      await prisma.item.createMany({
        data: [
          {
            id: "item-mixed-source-a",
            sourceId: baseSource.id,
            clusterId: "cluster-mixed",
            originalUrl: "https://api.example.com/mixed-a",
            canonicalUrl: "https://api.example.com/mixed-a",
            urlHash: "hash-mixed-a",
            originalTitle: "Mixed Story A",
            translatedTitle: "混合来源 A",
            publishedAt: new Date("2026-04-10T11:00:00.000Z"),
            summaryText: "摘要 A",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 75,
            qualityRationale: "质量稳定",
            language: "en",
          },
          {
            id: "item-mixed-source-b",
            sourceId: otherSource.id,
            clusterId: "cluster-mixed",
            originalUrl: "https://other.example.com/mixed-b",
            canonicalUrl: "https://other.example.com/mixed-b",
            urlHash: "hash-mixed-b",
            originalTitle: "Mixed Story B",
            translatedTitle: "混合来源 B",
            publishedAt: new Date("2026-04-10T10:30:00.000Z"),
            summaryText: "摘要 B",
            status: "processed",
            moderationStatus: "allowed",
            qualityScore: 71,
            qualityRationale: "质量稳定",
            language: "en",
          },
        ],
      });
      await refreshClusterFeedStats(["cluster-mixed"]);

      const querySpy = vi.spyOn(prisma, "$queryRaw");
      await listFeedItems(
        resolveFeedFilters({ range: "7d", sort: "time_desc", start: null, end: null, groupId: null, sourceId: baseSource.id, title: null }, new Date("2026-04-10T12:00:00.000Z")),
        { page: 1, size: 20 },
      );
      const { GET } = await import("@/app/api/feed/route");
      const response = await GET(
        new Request(`http://localhost/api/feed?range=7d&sourceId=${baseSource.id}`),
      );

      const candidateQuery = querySpy.mock.calls
        .map(([query]) => query as Prisma.Sql)
        .find((query) => query.sql.includes("matched_items AS") && query.values.includes(baseSource.id));
      expect(candidateQuery).toBeDefined();
      const queryPlan = await prisma.$queryRaw<Array<{ detail: string }>>(Prisma.sql`
        EXPLAIN QUERY PLAN ${candidateQuery}
      `);
      expect(queryPlan.some(({ detail }) => detail.includes("items_sourceId_status_moderationStatus_isAggregation_createdAt_idx"))).toBe(true);
      querySpy.mockRestore();

      const json = await response.json();
      const filteredCluster = json.items.find((entry: { id: string }) => entry.id === "cluster-mixed");

      expect(filteredCluster).toMatchObject({ type: "cluster", itemCount: 1, sourceCount: 1 });
      expect(filteredCluster.itemsPreview.map((item: { id: string }) => item.id)).toEqual(["item-mixed-source-a"]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
