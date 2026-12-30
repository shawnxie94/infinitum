import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { getEventBriefing } from "@/lib/events/service";
import { updateEventBriefingConfig } from "@/lib/settings/service";

describe("event briefing service", () => {
  beforeEach(async () => {
    await prisma.itemEntity.deleteMany();
    await prisma.entity.deleteMany();
    await prisma.item.deleteMany();
    await prisma.contentCluster.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.eventBriefingConfig.deleteMany();
  });

  it("isolates a historical cluster to visible effective-time members and ranks delayed reports by publication time", async () => {
    const sourceOld = await prisma.source.create({ data: { id: "hist-old-source", name: "Old", rssUrl: "https://old.example/feed", siteUrl: "https://old.example" } });
    const sourceToday = await prisma.source.create({ data: { id: "hist-today-source", name: "Today", rssUrl: "https://today.example/feed", siteUrl: "https://today.example" } });
    const sourceFuture = await prisma.source.create({ data: { id: "hist-future-source", name: "Future", rssUrl: "https://future.example/feed", siteUrl: "https://future.example" } });
    await prisma.contentCluster.create({ data: {
      id: "hist-cluster", title: "未來聚類標題", summary: "未來聚類摘要", score: 100, itemCount: 3,
      latestPublishedAt: new Date("2026-07-01T08:00:00.000Z"), fingerprint: "hist-cluster",
      eventType: "future-type", eventSubject: "未来主体", eventAction: "未来动作",
    } });
    await prisma.item.createMany({ data: [
      { id: "hist-old-item", sourceId: sourceOld.id, clusterId: "hist-cluster", originalUrl: "https://old.example/a", canonicalUrl: "https://old.example/a", urlHash: "hist-old-hash", originalTitle: "旧条目", publishedAt: new Date("2026-06-29T08:00:00.000Z"), createdAt: new Date("2026-06-29T08:00:00.000Z"), summaryText: "旧摘要", qualityScore: 70, status: "processed", moderationStatus: "allowed" },
      { id: "hist-today-item", sourceId: sourceToday.id, clusterId: "hist-cluster", originalUrl: "https://today.example/a", canonicalUrl: "https://today.example/a", urlHash: "hist-today-hash", originalTitle: "当天代表标题", publishedAt: new Date("2026-06-30T08:00:00.000Z"), createdAt: new Date("2026-07-02T08:00:00.000Z"), summaryText: "当天代表摘要", qualityScore: 80, eventType: "today-type", eventSubject: "当天主体", eventAction: "当天动作", status: "processed", moderationStatus: "allowed" },
      { id: "hist-future-item", sourceId: sourceFuture.id, clusterId: "hist-cluster", originalUrl: "https://future.example/a", canonicalUrl: "https://future.example/a", urlHash: "hist-future-hash", originalTitle: "未来条目", publishedAt: new Date("2026-07-01T08:00:00.000Z"), createdAt: new Date("2026-07-01T08:00:00.000Z"), summaryText: "未来摘要", qualityScore: 99, status: "processed", moderationStatus: "allowed" },
    ] });

    const all = await getEventBriefing({ date: "2026-06-30" });
    expect(await prisma.eventBriefingConfig.count()).toBe(0);
    const followUps = await getEventBriefing({ date: "2026-06-30", tag: "follow_up" });
    const cluster = all.entries.find((entry) => entry.id === "hist-cluster");
    expect(cluster).toMatchObject({ title: "当天代表标题", summary: "当天代表摘要", itemCount: 2, sourceCount: 2, newItemCountOnDate: 1, newSourceCountOnDate: 1, isFollowUp: true, eventType: "today-type", eventSubject: "当天主体" });
    expect(cluster?.items.map((item) => item.id)).toEqual(["hist-today-item", "hist-old-item"]);
    expect(cluster?.latestEffectiveAt).toBe("2026-06-30T08:00:00.000Z");
    expect(followUps.entries.some((entry) => entry.id === "hist-cluster")).toBe(true);
  });

  it("keeps a quality-tied representative stable when capture times change", async () => {
    const source = await prisma.source.create({ data: {
      id: "rep-tie-source", name: "Tie source", rssUrl: "https://rep-tie.example/feed", siteUrl: "https://rep-tie.example",
    } });
    await prisma.contentCluster.create({ data: {
      id: "rep-tie-cluster", title: "Cluster title", summary: "Cluster summary", score: 80, itemCount: 2,
      latestPublishedAt: new Date("2026-06-30T08:00:00.000Z"), fingerprint: "rep-tie-cluster",
    } });
    await prisma.item.createMany({ data: [
      { id: "rep-tie-a", sourceId: source.id, clusterId: "rep-tie-cluster", originalUrl: "https://rep-tie.example/a", canonicalUrl: "https://rep-tie.example/a", urlHash: "rep-tie-a", originalTitle: "Stable representative", publishedAt: new Date("2026-06-30T08:00:00.000Z"), createdAt: new Date("2026-06-30T09:00:00.000Z"), summaryText: "Stable summary", qualityScore: 80, status: "processed", moderationStatus: "allowed" },
      { id: "rep-tie-z", sourceId: source.id, clusterId: "rep-tie-cluster", originalUrl: "https://rep-tie.example/z", canonicalUrl: "https://rep-tie.example/z", urlHash: "rep-tie-z", originalTitle: "Capture-time winner", publishedAt: new Date("2026-06-30T08:00:00.000Z"), createdAt: new Date("2026-07-02T09:00:00.000Z"), summaryText: "Unstable summary", qualityScore: 80, status: "processed", moderationStatus: "allowed" },
    ] });

    const first = await getEventBriefing({ date: "2026-06-30" });
    expect(first.entries.find((entry) => entry.id === "rep-tie-cluster")?.title).toBe("Stable representative");
    await prisma.item.update({ where: { id: "rep-tie-z" }, data: { createdAt: new Date("2026-06-30T07:00:00.000Z") } });
    invalidateEventBriefingCache();
    const afterCaptureTimeChange = await getEventBriefing({ date: "2026-06-30" });
    expect(afterCaptureTimeChange.entries.find((entry) => entry.id === "rep-tie-cluster")?.title).toBe("Stable representative");
  });

  it("breaks quality ties only for usable first-party reports about their own subject in two item batches", async () => {
    const subject = "Orbit Labs";
    const cases = [
      { id: "announcement", wins: true },
      { id: "body", summary: null, body: "发布说明".repeat(300), wins: true },
      { id: "comment", subject: "Nova", cluster: "Nova" },
      { id: "missing", subject: null },
      { id: "conflict", cluster: "Nova" },
      { id: "disagreement", peer: "Nova", cluster: null },
      { id: "short", subject: "Orbit", cluster: "Orbit" },
      { id: "mention", subject: "Orbit Labs 与 Nova", cluster: null },
      { id: "self-declared", primary: false },
      { id: "placeholder", summary: "<p>摘要：暂无摘要</p>" },
      { id: "empty", summary: null },
      { id: "body-placeholder", summary: null, body: "摘要：暂无摘要" },
      { id: "lower", quality: 79 },
    ];
    const publishedAt = new Date("2026-07-03T08:00:00Z");
    await prisma.source.createMany({ data: ["media-a", "media-b", "publisher", "unverified"].map((id) => ({
      id, name: id === "publisher" ? " ORBIT  labs " : id === "unverified" ? subject : id,
      isPrimary: id === "publisher", rssUrl: `https://${id}.example/feed`, siteUrl: `https://${id}.example`,
    })) });
    await prisma.contentCluster.createMany({ data: cases.map((row) => ({
      id: row.id, title: row.id, summary: row.id, score: 80, itemCount: 3, fingerprint: row.id,
      latestPublishedAt: publishedAt, eventSubject: row.cluster === undefined ? subject : row.cluster,
    })) });
    await prisma.item.createMany({ data: cases.flatMap((row) => {
      const eventSubject = row.subject === undefined ? subject : row.subject;
      return ["media-b", "media-a", row.primary === false ? "unverified" : "publisher"].map((sourceId, index) => {
        const own = index === 2;
        const id = `${row.id}-${sourceId}`;
        const url = `https://${sourceId}.example/${id}`;
        return {
          id, sourceId, clusterId: row.id, originalTitle: own ? "Orbit Labs 官方公告" : id,
          originalUrl: url, canonicalUrl: url, urlHash: id,
          eventSubject: own ? eventSubject : row.peer ?? eventSubject,
          summaryText: own && row.summary !== undefined ? row.summary : "Orbit Labs 发布产品更新",
          fullText: own ? row.body : null, qualityScore: own ? row.quality ?? 80 : 80,
          publishedAt: own ? new Date("2026-07-03T07:00:00Z") : publishedAt,
          status: "processed" as const, moderationStatus: "allowed" as const,
        };
      });
    }) });

    const options = { date: "2026-07-03", pageSize: 30 };
    const reads = vi.spyOn(prisma.item, "findMany");
    try {
      const { entries } = await getEventBriefing(options);
      expect(reads).toHaveBeenCalledTimes(2);
      for (const row of cases) {
        expect(entries.find((entry) => entry.id === row.id)?.title, row.id)
          .toBe(row.wins ? "Orbit Labs 官方公告" : `${row.id}-media-a`);
      }

      await prisma.source.update({ where: { id: "publisher" }, data: { name: "Orbit Labs 官方" } });
      invalidateEventBriefingCache();
      const unmatched = await getEventBriefing(options);
      expect(unmatched.entries.every((entry) => entry.title === `${entry.id}-media-a`)).toBe(true);
      expect(unmatched.entries.map(({ id, rankScore }) => [id, rankScore]))
        .toEqual(entries.map(({ id, rankScore }) => [id, rankScore]));
    } finally {
      reads.mockRestore();
    }
  });

  it("ranks public daily clusters and singles on the universal score regardless of stale preference config", async () => {
    const group = await prisma.sourceGroup.create({
      data: { id: "group-ai", name: "AI", sortOrder: 0 },
    });
    const sourceA = await prisma.source.create({
      data: {
        id: "source-a",
        name: "OpenAI Blog",
        rssUrl: "https://openai.example.com/feed.xml",
        siteUrl: "https://openai.example.com",
        groupId: group.id,
      },
    });
    const sourceB = await prisma.source.create({
      data: {
        id: "source-b",
        name: "Tech Media",
        rssUrl: "https://media.example.com/feed.xml",
        siteUrl: "https://media.example.com",
      },
    });
    const entity = await prisma.entity.create({
      data: { id: "entity-ai-coding", name: "AI Coding", normalized: "ai-coding" },
    });

    await prisma.contentCluster.create({
      data: {
        id: "cluster-openai",
        title: "OpenAI 发布 Agent 工具链能力",
        summary: "OpenAI 更新了面向开发者的 Agent 工具链。",
        score: 82,
        itemCount: 2,
        latestPublishedAt: new Date("2026-06-30T07:30:00.000Z"),
        fingerprint: "cluster-openai",
        eventType: "launch",
        displayItemCount: 2,
        displaySourceCount: 2,
        displayAverageScore: 84,
        earliestCreatedAt: new Date("2026-06-29T08:00:00.000Z"),
        latestCreatedAt: new Date("2026-06-30T08:20:00.000Z"),
        feedEntitiesJson: JSON.stringify([{ name: "AI Coding", normalized: "ai-coding" }]),
      },
    });

    await prisma.item.createMany({
      data: [
        {
          id: "item-openai-old",
          sourceId: sourceA.id,
          clusterId: "cluster-openai",
          originalUrl: "https://openai.example.com/old",
          canonicalUrl: "https://openai.example.com/old",
          urlHash: "hash-openai-old",
          originalTitle: "Old OpenAI Agent news",
          translatedTitle: "OpenAI Agent 旧进展",
          publishedAt: new Date("2026-06-29T07:00:00.000Z"),
          summaryText: "旧进展摘要",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          createdAt: new Date("2026-06-29T08:00:00.000Z"),
        },
        {
          id: "item-openai-new-a",
          sourceId: sourceA.id,
          clusterId: "cluster-openai",
          originalUrl: "https://openai.example.com/new",
          canonicalUrl: "https://openai.example.com/new",
          urlHash: "hash-openai-new-a",
          originalTitle: "OpenAI Agent tools",
          translatedTitle: "OpenAI 发布 Agent 工具链能力",
          publishedAt: new Date("2026-06-30T07:30:00.000Z"),
          summaryText: "OpenAI 更新了 Agent 工具链。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 88,
          eventType: "launch",
          createdAt: new Date("2026-06-30T08:00:00.000Z"),
        },
        {
          id: "item-openai-new-b",
          sourceId: sourceB.id,
          clusterId: "cluster-openai",
          originalUrl: "https://media.example.com/openai",
          canonicalUrl: "https://media.example.com/openai",
          urlHash: "hash-openai-new-b",
          originalTitle: "Media covers OpenAI tools",
          translatedTitle: "媒体报道 OpenAI 工具链",
          publishedAt: new Date("2026-06-30T07:40:00.000Z"),
          summaryText: "媒体报道 OpenAI 工具链更新。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 82,
          eventType: "launch",
          createdAt: new Date("2026-06-30T08:20:00.000Z"),
        },
        {
          id: "item-single",
          sourceId: sourceB.id,
          originalUrl: "https://media.example.com/single",
          canonicalUrl: "https://media.example.com/single",
          urlHash: "hash-single",
          originalTitle: "Independent high quality story",
          translatedTitle: "单源高质量内容",
          publishedAt: new Date("2026-06-30T09:00:00.000Z"),
          summaryText: "一条单源但质量较高的内容。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 91,
          createdAt: new Date("2026-06-30T09:05:00.000Z"),
        },
        {
          id: "item-filtered",
          sourceId: sourceB.id,
          originalUrl: "https://media.example.com/filtered",
          canonicalUrl: "https://media.example.com/filtered",
          urlHash: "hash-filtered",
          originalTitle: "Filtered",
          publishedAt: new Date("2026-06-30T09:00:00.000Z"),
          status: "filtered",
          moderationStatus: "filtered",
          qualityScore: 99,
          createdAt: new Date("2026-06-30T09:10:00.000Z"),
        },
      ],
    });
    await prisma.itemEntity.create({
      data: { itemId: "item-openai-new-a", entityId: entity.id },
    });

    await updateEventBriefingConfig({
      minRankScore: 0,
      channels: [
        {
          id: "important",
          name: "重点事件",
          sourceGroupIds: [],
          enabled: true,
          sortOrder: 0,
        },
        {
          id: "ai-channel",
          name: "AI 频道",
          sourceGroupIds: [group.id],
          enabled: true,
          sortOrder: 1,
        },
      ],
    });

    const firstPage = await getEventBriefing({ date: "2026-06-30", page: 1, pageSize: 1 });

    expect(firstPage.summary.eventCount).toBe(2);
    expect(firstPage.entries).toHaveLength(1);
    expect(firstPage.entries[0]).toMatchObject({
      id: "cluster-openai",
      type: "cluster",
      sourceCount: 2,
      itemCount: 3,
      newItemCountOnDate: 2,
      detailHref: "/?entryKeys=cluster%3Acluster-openai",
    });
    expect(firstPage.entries[0]?.sourceCount).toBe(2);
    expect(firstPage.entries[0]?.isFollowUp).toBe(true);

    const followUpOnly = await getEventBriefing({ date: "2026-06-30", tag: "follow_up" });
    expect(followUpOnly.entries.map((entry) => entry.id)).toEqual(["cluster-openai"]);
    expect(followUpOnly.summary.eventCount).toBe(1);

    const newContentOnly = await getEventBriefing({ date: "2026-06-30", tag: "new_content" });
    expect(newContentOnly.entries.map((entry) => entry.id)).toEqual(["item-single"]);
    expect(newContentOnly.summary.eventCount).toBe(1);

    const secondPage = await getEventBriefing({ date: "2026-06-30", page: 2, pageSize: 1 });

    expect(secondPage.entries[0]?.id).toBe("item-single");
    expect(secondPage.entries[0]?.detailHref).toBe("/?entryKeys=single%3Aitem-single");
    expect(secondPage.pagination.totalPages).toBe(2);

    const aiChannel = await getEventBriefing({ date: "2026-06-30", channelId: "ai-channel" });

    expect(aiChannel.channel).toMatchObject({ id: "ai-channel", name: "AI 频道" });
    expect(aiChannel.channels.map((channel) => [channel.id, channel.count])).toEqual([
      ["important", 2],
      ["ai-channel", 1],
    ]);
    expect(aiChannel.entries.map((entry) => entry.id)).toEqual(["cluster-openai"]);
  });

  it("keeps ranking, counts and pagination stable when no preference config exists", async () => {
    const source = await prisma.source.create({
      data: {
        id: "source-stable-a",
        name: "Stable A",
        rssUrl: "https://stable-a.example.com/feed.xml",
        siteUrl: "https://stable-a.example.com",
      },
    });
    await prisma.contentCluster.create({
      data: {
        id: "cluster-tie-a",
        title: "Tie A",
        summary: "Tie A",
        score: 80,
        itemCount: 2,
        latestPublishedAt: new Date("2026-06-30T07:30:00.000Z"),
        fingerprint: "cluster-tie-a",
        displayItemCount: 2,
        displaySourceCount: 1,
        displayAverageScore: 80,
        latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
      },
    });
    await prisma.contentCluster.create({
      data: {
        id: "cluster-tie-b",
        title: "Tie B",
        summary: "Tie B",
        score: 80,
        itemCount: 2,
        latestPublishedAt: new Date("2026-06-30T07:30:00.000Z"),
        fingerprint: "cluster-tie-b",
        displayItemCount: 2,
        displaySourceCount: 1,
        displayAverageScore: 80,
        latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
      },
    });
    await prisma.item.createMany({
      data: [
        {
          id: "item-tie-a-1",
          sourceId: source.id,
          clusterId: "cluster-tie-a",
          originalUrl: "https://stable-a.example.com/a1",
          canonicalUrl: "https://stable-a.example.com/a1",
          urlHash: "hash-tie-a-1",
          originalTitle: "Tie A item 1",
          publishedAt: new Date("2026-06-30T07:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          createdAt: new Date("2026-06-30T07:50:00.000Z"),
        },
        {
          id: "item-tie-a-2",
          sourceId: source.id,
          clusterId: "cluster-tie-a",
          originalUrl: "https://stable-a.example.com/a2",
          canonicalUrl: "https://stable-a.example.com/a2",
          urlHash: "hash-tie-a-2",
          originalTitle: "Tie A item 2",
          publishedAt: new Date("2026-06-30T07:10:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          createdAt: new Date("2026-06-30T08:00:00.000Z"),
        },
        {
          id: "item-tie-b-1",
          sourceId: source.id,
          clusterId: "cluster-tie-b",
          originalUrl: "https://stable-a.example.com/b1",
          canonicalUrl: "https://stable-a.example.com/b1",
          urlHash: "hash-tie-b-1",
          originalTitle: "Tie B item 1",
          publishedAt: new Date("2026-06-30T07:00:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          createdAt: new Date("2026-06-30T07:55:00.000Z"),
        },
        {
          id: "item-tie-b-2",
          sourceId: source.id,
          clusterId: "cluster-tie-b",
          originalUrl: "https://stable-a.example.com/b2",
          canonicalUrl: "https://stable-a.example.com/b2",
          urlHash: "hash-tie-b-2",
          originalTitle: "Tie B item 2",
          publishedAt: new Date("2026-06-30T07:10:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 80,
          createdAt: new Date("2026-06-30T08:00:00.000Z"),
        },
      ],
    });
    await updateEventBriefingConfig({ minRankScore: 0 });

    const firstRun = await getEventBriefing({ date: "2026-06-30", page: 1, pageSize: 1 });

    expect(firstRun.entries[0]?.rankScore).toBeGreaterThan(0);
    expect(firstRun.entries[0]).not.toHaveProperty("curatorBoost");
    expect(firstRun.entries[0]).not.toHaveProperty("curatorPenalty");
    expect(firstRun.pagination.total).toBe(2);
  });

  it("degrades singleton clusters to single entries in event briefing", async () => {
    const source = await prisma.source.create({
      data: {
        id: "source-singleton",
        name: "Singleton Source",
        rssUrl: "https://singleton.example.com/feed.xml",
        siteUrl: "https://singleton.example.com",
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "cluster-singleton",
        title: "Cluster level title should not be used",
        summary: "Cluster level summary should not be used.",
        score: 88,
        itemCount: 1,
        latestPublishedAt: new Date("2026-06-30T07:30:00.000Z"),
        fingerprint: "cluster-singleton",
        displayItemCount: 1,
        displaySourceCount: 1,
        displayAverageScore: 88,
        latestCreatedAt: new Date("2026-06-30T08:10:00.000Z"),
      },
    });

    await prisma.item.create({
      data: {
        id: "item-singleton-cluster",
        sourceId: source.id,
        clusterId: "cluster-singleton",
        originalUrl: "https://singleton.example.com/item",
        canonicalUrl: "https://singleton.example.com/item",
        urlHash: "hash-singleton-cluster",
        originalTitle: "Original singleton title",
        translatedTitle: "单条聚合应退化为单篇",
        publishedAt: new Date("2026-06-30T07:30:00.000Z"),
        summaryText: "单条聚合事件应使用单篇摘要并跳转到 single entry。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 88,
        createdAt: new Date("2026-06-30T08:10:00.000Z"),
      },
    });

    const briefing = await getEventBriefing({ date: "2026-06-30" });

    expect(briefing.summary.eventCount).toBe(1);
    expect(briefing.entries[0]).toMatchObject({
      id: "item-singleton-cluster",
      type: "single",
      title: "单条聚合应退化为单篇",
      sourceCount: 1,
      itemCount: 1,
      detailHref: "/?entryKeys=single%3Aitem-singleton-cluster",
    });
    expect(briefing.entries[0]?.summary).toBe("单条聚合事件应使用单篇摘要并跳转到 single entry。");
  });

  it("hides aggregation child singles when their parent cluster is already shown", async () => {
    const source = await prisma.source.create({
      data: {
        id: "source-aggregation",
        name: "Aggregation Source",
        rssUrl: "https://aggregation.example.com/feed.xml",
        siteUrl: "https://aggregation.example.com",
      },
    });

    await prisma.contentCluster.create({
      data: {
        id: "cluster-aggregation",
        title: "Anthropic 发布 Claude 新模型",
        summary: "Anthropic 发布 Claude 新模型并更新代理能力。",
        score: 88,
        itemCount: 2,
        latestPublishedAt: new Date("2026-06-30T07:30:00.000Z"),
        fingerprint: "cluster-aggregation",
        displayItemCount: 2,
        displaySourceCount: 1,
        displayAverageScore: 88,
        earliestCreatedAt: new Date("2026-06-30T07:50:00.000Z"),
        latestCreatedAt: new Date("2026-06-30T08:10:00.000Z"),
      },
    });

    await prisma.item.create({
      data: {
        id: "aggregation-parent",
        sourceId: source.id,
        clusterId: "cluster-aggregation",
        originalUrl: "https://aggregation.example.com/parent",
        canonicalUrl: "https://aggregation.example.com/parent",
        urlHash: "hash-aggregation-parent",
        originalTitle: "Anthropic 发布多项 Claude 更新",
        publishedAt: new Date("2026-06-30T07:30:00.000Z"),
        summaryText: "聚合父条目。",
        status: "processed",
        moderationStatus: "allowed",
        qualityScore: 88,
        isAggregation: true,
        createdAt: new Date("2026-06-30T07:40:00.000Z"),
      },
    });

    await prisma.item.createMany({
      data: [
        {
          id: "clustered-child-a",
          sourceId: source.id,
          clusterId: "cluster-aggregation",
          originalUrl: "https://aggregation.example.com/clustered-a",
          canonicalUrl: "https://aggregation.example.com/clustered-a",
          urlHash: "hash-clustered-a",
          originalTitle: "Claude Sonnet 5 发布",
          translatedTitle: "Anthropic 发布 Claude Sonnet 5",
          publishedAt: new Date("2026-06-30T07:50:00.000Z"),
          summaryText: "Claude Sonnet 5 发布。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 88,
          createdAt: new Date("2026-06-30T07:55:00.000Z"),
        },
        {
          id: "clustered-child-b",
          sourceId: source.id,
          clusterId: "cluster-aggregation",
          originalUrl: "https://aggregation.example.com/clustered-b",
          canonicalUrl: "https://aggregation.example.com/clustered-b",
          urlHash: "hash-clustered-b",
          originalTitle: "Claude 代理能力更新",
          translatedTitle: "Anthropic 更新 Claude 代理能力",
          publishedAt: new Date("2026-06-30T08:00:00.000Z"),
          summaryText: "Claude 代理能力更新。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 86,
          createdAt: new Date("2026-06-30T08:10:00.000Z"),
        },
        {
          id: "split-child-single",
          sourceId: source.id,
          parentItemId: "aggregation-parent",
          originalUrl: "https://aggregation.example.com/split-child",
          canonicalUrl: "https://aggregation.example.com/split-child",
          urlHash: "hash-split-child",
          originalTitle: "Claude Science 同步发布",
          translatedTitle: "Anthropic 发布 Claude Science",
          publishedAt: new Date("2026-06-30T08:05:00.000Z"),
          summaryText: "这条聚合子条目不应在聚合事件之外重复展示。",
          status: "processed",
          moderationStatus: "allowed",
          qualityScore: 90,
          createdAt: new Date("2026-06-30T08:15:00.000Z"),
        },
      ],
    });

    const briefing = await getEventBriefing({ date: "2026-06-30" });

    expect(briefing.summary.eventCount).toBe(1);
    expect(briefing.entries.map((entry) => `${entry.type}:${entry.id}`)).toEqual(["cluster:cluster-aggregation"]);
    expect(briefing.entries[0]?.items.map((item) => item.id)).not.toContain("split-child-single");
  });

  it("propagates source weight and isPrimary from DB into event briefing rankScore", async () => {
    const primaryHighSource = await prisma.source.create({
      data: {
        id: "source-primary-high",
        name: "Primary High Source",
        rssUrl: "https://primary-high.example.com/feed.xml",
        siteUrl: "https://primary-high.example.com",
        weight: 200,
        isPrimary: true,
      },
    });
    const neutralSource = await prisma.source.create({
      data: {
        id: "source-neutral",
        name: "Neutral Source",
        rssUrl: "https://neutral.example.com/feed.xml",
        siteUrl: "https://neutral.example.com",
        weight: 100,
        isPrimary: false,
      },
    });
    const lowWeightSource = await prisma.source.create({
      data: {
        id: "source-low-weight",
        name: "Low Weight Source",
        rssUrl: "https://low-weight.example.com/feed.xml",
        siteUrl: "https://low-weight.example.com",
        weight: 10,
        isPrimary: false,
      },
    });

    const timestamp = new Date("2026-06-30T08:00:00.000Z");
    await prisma.item.createMany({
      data: [
        {
          id: "item-primary-high",
          sourceId: primaryHighSource.id,
          originalUrl: "https://primary-high.example.com/post",
          canonicalUrl: "https://primary-high.example.com/post",
          urlHash: "hash-primary-high",
          originalTitle: "Primary High Event",
          publishedAt: timestamp,
          createdAt: timestamp,
          summaryText: "Primary high summary.",
          qualityScore: 70,
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-neutral",
          sourceId: neutralSource.id,
          originalUrl: "https://neutral.example.com/post",
          canonicalUrl: "https://neutral.example.com/post",
          urlHash: "hash-neutral",
          originalTitle: "Neutral Event",
          publishedAt: timestamp,
          createdAt: timestamp,
          summaryText: "Neutral summary.",
          qualityScore: 70,
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-low-weight",
          sourceId: lowWeightSource.id,
          originalUrl: "https://low-weight.example.com/post",
          canonicalUrl: "https://low-weight.example.com/post",
          urlHash: "hash-low-weight",
          originalTitle: "Low Weight Event",
          publishedAt: timestamp,
          createdAt: timestamp,
          summaryText: "Low weight summary.",
          qualityScore: 70,
          status: "processed",
          moderationStatus: "allowed",
        },
      ],
    });

    invalidateEventBriefingCache();
    const briefing = await getEventBriefing({ date: "2026-06-30" });
    const scoreById = new Map(briefing.entries.map((entry) => [entry.id, entry.rankScore]));

    const neutralScore = scoreById.get("item-neutral")!;
    expect(scoreById.get("item-primary-high")! - neutralScore).toBe(12);
    expect(scoreById.get("item-low-weight")! - neutralScore).toBe(-7);
    expect(briefing.entries.map((entry) => entry.id)).toEqual([
      "item-primary-high",
      "item-neutral",
      "item-low-weight",
    ]);
  });
});
