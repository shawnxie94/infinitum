import { beforeEach, describe, expect, it } from "vitest";

import { refreshClusterFeedStats } from "@/lib/clusters/feed-stats";
import { prisma } from "@/lib/db";
import { getIngestionMetrics } from "@/lib/ingestion/metrics-service";

describe("ingestion metrics service", () => {
  beforeEach(async () => {
    await prisma.item.deleteMany();
    await prisma.contentCluster.deleteMany();
    await prisma.source.deleteMany();
  });

  it("uses UTC midnight and reverses multiple changes for enabled sources only", async () => {
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const before = new Date(midnight.getTime() - 1);
    await prisma.source.createMany({ data: [true, false].map((enabled) => ({
      id: `metrics-${enabled}`, enabled, name: "metrics", healthStatus: "healthy",
      rssUrl: `https://metrics.example/${enabled}`, siteUrl: "https://metrics.example",
    })) });
    await prisma.item.createMany({ data: [before, midnight].map((createdAt, i) => ({
      sourceId: "metrics-true", originalUrl: `https://metrics.example/${i}`,
      canonicalUrl: `https://metrics.example/${i}`, originalTitle: "UTC", urlHash: `utc-${i}`,
      createdAt, publishedAt: before,
    })) });
    await prisma.sourceHealthLog.deleteMany();
    await prisma.sourceHealthLog.createMany({ data: [
      { id: "b", sourceId: "metrics-true", fromStatus: "failed", toStatus: "healthy" },
      { id: "a", sourceId: "metrics-true", fromStatus: "unknown", toStatus: "failed" },
      { id: "c", sourceId: "metrics-false", fromStatus: "failed", toStatus: "healthy" },
    ].map((entry) => ({ ...entry, sourceName: "metrics", changedAt: midnight })) });
    const result = await getIngestionMetrics(2);
    expect(result.dailyArticleStats.map((row) => row.count)).toEqual([1, 1]);
    expect(result.dailySourceHealthStats).toMatchObject([
      { healthy: 0, failed: 0, unknown: 1 }, { healthy: 1, failed: 0, unknown: 0 },
    ]);
  });

  it("builds the quality distribution from composite feed scores", async () => {
    const source = await prisma.source.create({
      data: {
        name: "Metrics Feed",
        rssUrl: "https://metrics.example.com/feed.xml",
        siteUrl: "https://metrics.example.com",
        enabled: true,
        aiParsingEnabled: true,
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "metrics-cluster",
        kind: "topic",
        title: "Metrics Cluster",
        summary: "Metrics summary",
        score: 90,
        itemCount: 2,
        latestPublishedAt: new Date("2026-04-29T10:00:00.000Z"),
        status: "active",
        fingerprint: "metrics-cluster",
      },
    });

    await prisma.item.createMany({
      data: [
        {
          id: "metrics-cluster-item-1",
          sourceId: source.id,
          clusterId: "metrics-cluster",
          originalUrl: "https://metrics.example.com/cluster-1",
          canonicalUrl: "https://metrics.example.com/cluster-1",
          urlHash: "hash-metrics-cluster-1",
          originalTitle: "Cluster Item 1",
          publishedAt: new Date("2026-04-29T10:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 92,
          qualityRationale: "高质量",
          language: "en",
        },
        {
          id: "metrics-cluster-item-2",
          sourceId: source.id,
          clusterId: "metrics-cluster",
          originalUrl: "https://metrics.example.com/cluster-2",
          canonicalUrl: "https://metrics.example.com/cluster-2",
          urlHash: "hash-metrics-cluster-2",
          originalTitle: "Cluster Item 2",
          publishedAt: new Date("2026-04-29T09:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 88,
          qualityRationale: "高质量",
          language: "en",
        },
        {
          id: "metrics-single-high",
          sourceId: source.id,
          originalUrl: "https://metrics.example.com/single-high",
          canonicalUrl: "https://metrics.example.com/single-high",
          urlHash: "hash-metrics-single-high",
          originalTitle: "Single High",
          publishedAt: new Date("2026-04-29T08:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 98,
          qualityRationale: "非常高质量",
          language: "en",
        },
        {
          id: "metrics-single-mid",
          sourceId: source.id,
          originalUrl: "https://metrics.example.com/single-mid",
          canonicalUrl: "https://metrics.example.com/single-mid",
          urlHash: "hash-metrics-single-mid",
          originalTitle: "Single Mid",
          publishedAt: new Date("2026-04-29T07:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 75,
          qualityRationale: "中高质量",
          language: "en",
        },
      ],
    });
    await refreshClusterFeedStats(["metrics-cluster"]);

    const metrics = await getIngestionMetrics(1);
    const countByRange = new Map(metrics.qualityScoreDistribution.map((bucket) => [bucket.range, bucket.count]));

    expect(countByRange.get("70-79")).toBe(1);
    expect(countByRange.get("80-89")).toBe(0);
    expect(countByRange.get("90-100")).toBe(2);
  });
});

describe("ingestion metrics service - AI usage aggregation", () => {
  beforeEach(async () => {
    await prisma.backgroundTaskRun.deleteMany();
  });

  function makeTaskRun(overrides: {
    kind: string;
    status?: string;
    createdAt: Date;
    aiCallCountActual: number;
    breakdownKeys?: string[];
  }) {
    const breakdown = (overrides.breakdownKeys ?? []).map((key) => ({
      key,
      label: key,
      actual: 1,
      estimated: 1,
    }));
    return prisma.backgroundTaskRun.create({
      data: {
        kind: overrides.kind as never,
        triggerType: "scheduled",
        status: (overrides.status ?? "succeeded") as never,
        label: overrides.kind,
        aiCallCountActual: overrides.aiCallCountActual,
        aiCallBreakdownJson: JSON.stringify(breakdown),
        createdAt: overrides.createdAt,
      },
    });
  }

  it("keeps independent totals across malformed JSON and a breakdown batch boundary", async () => {
    await prisma.backgroundTaskRun.createMany({ data: Array.from({ length: 257 }, (_, i) => ({
      kind: "ingestion" as const, triggerType: "scheduled" as const, status: "failed" as const,
      label: "invalid JSON", aiCallCountActual: 3,
      aiCallBreakdownJson: i === 0 ? "{" : '[null,{"key":"daily_report","actual":2}]',
    })) });
    expect((await getIngestionMetrics(1)).dailyAiUsageStats[0]).toMatchObject({
      totalCalls: 771, dailyReports: 512,
    });
  });

  it("aggregates AI call counts across ingestion, item, cluster and daily report task kinds", async () => {
    const today = new Date();
    today.setUTCHours(10, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);

    // ingestion task with one unified item understanding + cluster merge
    await makeTaskRun({
      kind: "ingestion",
      createdAt: today,
      aiCallCountActual: 2,
      breakdownKeys: ["item_understanding", "cluster_merge"],
    });
    // daily report task with daily_report
    await makeTaskRun({
      kind: "daily_report_generate",
      createdAt: today,
      aiCallCountActual: 2,
      breakdownKeys: ["daily_report", "daily_report"],
    });
    // cluster summary task with cluster_summary
    await makeTaskRun({
      kind: "cluster_regenerate_summary",
      createdAt: today,
      aiCallCountActual: 1,
      breakdownKeys: ["cluster_summary"],
    });
    // item reanalyze task with unified understanding + cluster match
    await makeTaskRun({
      kind: "item_reanalyze",
      createdAt: yesterday,
      aiCallCountActual: 2,
      breakdownKeys: ["item_understanding", "cluster_match"],
    });
    // item aggregation reparse task with unified understanding
    await makeTaskRun({
      kind: "item_reparse_aggregations",
      createdAt: yesterday,
      aiCallCountActual: 5,
      breakdownKeys: ["item_understanding", "item_understanding", "item_understanding", "item_understanding", "item_understanding"],
    });
    // ingestion task that failed after partial work should still be counted
    await makeTaskRun({
      kind: "ingestion",
      status: "failed",
      createdAt: yesterday,
      aiCallCountActual: 2,
      breakdownKeys: ["item_understanding", "cluster_match"],
    });
    // irrelevant task (no AI calls) should be excluded by the in-list filter
    await makeTaskRun({
      kind: "item_cleanup",
      createdAt: today,
      aiCallCountActual: 0,
      breakdownKeys: [],
    });
    // queued task should be excluded by the status filter
    await makeTaskRun({
      kind: "ingestion",
      status: "queued",
      createdAt: today,
      aiCallCountActual: 0,
      breakdownKeys: [],
    });

    const metrics = await getIngestionMetrics(30);
    const todayKey = today.toISOString().slice(0, 10);
    const yesterdayKey = yesterday.toISOString().slice(0, 10);

    const todayStat = metrics.dailyAiUsageStats.find((s) => s.date === todayKey);
    const yesterdayStat = metrics.dailyAiUsageStats.find((s) => s.date === yesterdayKey);

    expect(todayStat).toBeDefined();
    expect(todayStat).toMatchObject({
      date: todayKey,
      totalCalls: 5, // 2 ingestion + 2 daily report + 1 cluster summary
      itemUnderstandings: 1,
      clusterMatches: 0,
      clusterMerges: 1, // cluster_merge from ingestion
      clusterSummaries: 1, // cluster_summary from cluster regen task
      dailyReports: 2, // daily_report x2
    });

    expect(yesterdayStat).toBeDefined();
    expect(yesterdayStat).toMatchObject({
      date: yesterdayKey,
      totalCalls: 9, // 2 reanalyze + 5 reparse + 2 failed ingestion
      itemUnderstandings: 7,
      clusterMatches: 2, // cluster_match from reanalyze + failed ingestion
      clusterMerges: 0,
      clusterSummaries: 0,
      dailyReports: 0,
    });
  });

  it("does not let corrupted breakdown entries pollute or truncate AI usage counts", async () => {
    const today = new Date();
    today.setUTCHours(10, 0, 0, 0);
    await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "scheduled",
        status: "succeeded",
        label: "损坏 breakdown",
        aiCallCountActual: 3,
        aiCallBreakdownJson: JSON.stringify([
          null,
          { key: "item_understanding" },
          { key: "item_understanding", actual: 1, estimated: 1 },
          { key: "cluster_match", actual: "2", label: 3 },
          { key: "cluster_merge", actual: 2, estimated: 1e309 },
          { key: "daily_report", actual: 1 },
        ]),
        createdAt: today,
      },
    });

    const metrics = await getIngestionMetrics(7);
    const stat = metrics.dailyAiUsageStats.find((s) => s.date === today.toISOString().slice(0, 10));

    expect(stat).toBeDefined();
    expect(stat).toMatchObject({
      itemUnderstandings: 1, // 缺失 actual 的坏项回退 0，不产生 NaN
      clusterMatches: 0, // 非法 actual 字符串回退 0
      clusterMerges: 2, // 坏项不中断循环，后续仍累计
      dailyReports: 1,
    });
  });

  it("returns zero counts for dates with no qualifying task runs", async () => {
    const today = new Date("2026-06-16T10:00:00.000Z");
    // Only an irrelevant task kind, no AI-relevant rows
    await makeTaskRun({
      kind: "item_cleanup",
      createdAt: today,
      aiCallCountActual: 0,
      breakdownKeys: [],
    });

    const metrics = await getIngestionMetrics(7);
    for (const stat of metrics.dailyAiUsageStats) {
      expect(stat.totalCalls).toBe(0);
      expect(stat.itemUnderstandings).toBe(0);
      expect(stat.clusterMatches).toBe(0);
      expect(stat.clusterMerges).toBe(0);
      expect(stat.clusterSummaries).toBe(0);
      expect(stat.dailyReports).toBe(0);
    }
  });
});
