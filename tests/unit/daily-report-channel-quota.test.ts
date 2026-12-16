import { describe, expect, it } from "vitest";

import {
  buildDailyReportCandidateCoverage,
  eventBriefingEntryToDailyReportCandidate,
  sampleDailyReportCandidatesByChannelQuota,
} from "@/lib/daily-report/candidates";
import {
  compactDailyReportModelCandidate,
  compactDailyReportWritingCandidate,
} from "@/lib/ai/protocols/daily-report";
import { buildDailyReportCandidateBriefs, toDailyReportPlanningCandidate } from "@/lib/daily-report/planning";
import { filterRecentDailyReportDuplicates } from "@/lib/daily-report/recent-duplicates";
import type { DailyReportCandidate, DailyReportContent } from "@/lib/daily-report/types";
import { mergeDailyReportChannelEntries } from "@/lib/events/service";
import type { EventBriefingChannelDTO, EventBriefingEntryDTO } from "@/lib/events/types";

function makeCandidate(
  id: number,
  overrides: Partial<DailyReportCandidate> = {},
): DailyReportCandidate {
  return {
    id,
    sourceKey: `item:cand-${id}`,
    itemId: `cand-${id}`,
    clusterId: null,
    title: `候选标题 ${id}`,
    itemTitle: `候选标题 ${id}`,
    sourceName: `来源 ${id}`,
    url: `https://example.com/item-${id}`,
    summary: `候选摘要 ${id}`,
    qualityScore: 80,
    candidateScore: 80,
    sourceCount: 1,
    itemCount: 1,
    createdAt: "2026-06-30T08:00:00.000Z",
    publishedAt: "2026-06-30T08:00:00.000Z",
    publishedAtKnown: true,
    eventType: "launch",
    eventSubject: `主体 ${id}`,
    eventAction: "发布",
    eventObject: `产品 ${id}`,
    eventDate: "2026-06-30",
    ...overrides,
  };
}

describe("daily report config-driven multi-channel quota sampling", () => {
  it("reserves each channel's configured dailyReportMinQuota and fills remaining slots by rankScore", () => {
    const channelA = Array.from({ length: 130 }, (_, index) =>
      makeCandidate(index + 1, {
        channelId: "custom-main",
        channelName: "自定义主频道",
        channelDailyReportMinQuota: null,
        candidateScore: 95 - index * 0.1,
      }),
    );
    const channelB = Array.from({ length: 35 }, (_, index) =>
      makeCandidate(200 + index, {
        channelId: "custom-essays",
        channelName: "深度专栏",
        channelDailyReportMinQuota: 25,
        candidateScore: 65 - index * 0.1,
      }),
    );
    const channelC = Array.from({ length: 18 }, (_, index) =>
      makeCandidate(300 + index, {
        channelId: "custom-tools",
        channelName: "工具库",
        channelDailyReportMinQuota: 10,
        candidateScore: 60 - index * 0.1,
      }),
    );

    const combined = [...channelA, ...channelB, ...channelC].sort(
      (left, right) => right.candidateScore - left.candidateScore,
    );

    const sampled = sampleDailyReportCandidatesByChannelQuota(combined, 120);

    expect(sampled).toHaveLength(120);
    expect(sampled.filter((c) => c.channelId === "custom-essays")).toHaveLength(25);
    expect(sampled.filter((c) => c.channelId === "custom-tools")).toHaveLength(10);
    expect(sampled.filter((c) => c.channelId === "custom-main")).toHaveLength(85);
  });

  it("scales configured quotas proportionally when total dailyReportMinQuota exceeds limit", () => {
    const channelA = Array.from({ length: 120 }, (_, index) =>
      makeCandidate(index + 1, {
        channelId: "ch-a",
        channelName: "频道 A",
        channelDailyReportMinQuota: 100,
        candidateScore: 95 - index * 0.1,
      }),
    );
    const channelB = Array.from({ length: 80 }, (_, index) =>
      makeCandidate(200 + index, {
        channelId: "ch-b",
        channelName: "频道 B",
        channelDailyReportMinQuota: 40,
        candidateScore: 70 - index * 0.1,
      }),
    );
    const channelC = Array.from({ length: 40 }, (_, index) =>
      makeCandidate(300 + index, {
        channelId: "ch-c",
        channelName: "频道 C",
        channelDailyReportMinQuota: 20,
        candidateScore: 60 - index * 0.1,
      }),
    );

    const combined = [...channelA, ...channelB, ...channelC].sort(
      (left, right) => right.candidateScore - left.candidateScore,
    );

    // Total configured quota = 160 > limit 120 -> scaled to 75 / 30 / 15
    const sampled = sampleDailyReportCandidatesByChannelQuota(combined, 120);

    expect(sampled).toHaveLength(120);
    expect(sampled.filter((c) => c.channelId === "ch-a")).toHaveLength(75);
    expect(sampled.filter((c) => c.channelId === "ch-b")).toHaveLength(30);
    expect(sampled.filter((c) => c.channelId === "ch-c")).toHaveLength(15);
  });

  it("backfills vacated slots from highest-ranked remaining candidates when a channel has fewer items than quota", () => {
    const channelA = Array.from({ length: 120 }, (_, index) =>
      makeCandidate(index + 1, {
        channelId: "ch-a",
        channelName: "重点事件",
        channelDailyReportMinQuota: 85,
        candidateScore: 95 - index * 0.1,
      }),
    );
    const channelB = Array.from({ length: 30 }, (_, index) =>
      makeCandidate(200 + index, {
        channelId: "ch-b",
        channelName: "观点实践",
        channelDailyReportMinQuota: 25,
        candidateScore: 65 - index * 0.1,
      }),
    );
    // Only 4 candidates (< quota 10), leaving 6 slots to backfill by rankScore
    const channelC = Array.from({ length: 4 }, (_, index) =>
      makeCandidate(300 + index, {
        channelId: "ch-c",
        channelName: "产品资源",
        channelDailyReportMinQuota: 10,
        candidateScore: 60 - index * 0.1,
      }),
    );

    const combined = [...channelA, ...channelB, ...channelC].sort(
      (left, right) => right.candidateScore - left.candidateScore,
    );

    const sampled = sampleDailyReportCandidatesByChannelQuota(combined, 120);

    expect(sampled).toHaveLength(120);
    expect(sampled.filter((c) => c.channelId === "ch-c")).toHaveLength(4);
    expect(sampled.filter((c) => c.channelId === "ch-b")).toHaveLength(25);
    expect(sampled.filter((c) => c.channelId === "ch-a")).toHaveLength(91);
  });

  it("falls back to pure rankScore truncation when no channel configures dailyReportMinQuota", () => {
    const channelA = Array.from({ length: 130 }, (_, index) =>
      makeCandidate(index + 1, {
        channelId: "ch-a",
        channelName: "重点事件",
        channelDailyReportMinQuota: null,
        candidateScore: 95 - index * 0.1,
      }),
    );
    const channelB = Array.from({ length: 20 }, (_, index) =>
      makeCandidate(200 + index, {
        channelId: "ch-b",
        channelName: "观点实践",
        channelDailyReportMinQuota: null,
        candidateScore: 50 - index * 0.1,
      }),
    );

    const combined = [...channelA, ...channelB].sort(
      (left, right) => right.candidateScore - left.candidateScore,
    );

    const sampled = sampleDailyReportCandidatesByChannelQuota(combined, 120);
    expect(sampled).toHaveLength(120);
    expect(sampled.every((c) => c.channelId === "ch-a")).toBe(true);
  });

  it("filters recent duplicates before applying configured channel quotas", () => {
    const main = Array.from({ length: 40 }, (_, index) =>
      makeCandidate(index + 1, {
        channelId: "main",
        channelName: "重点事件",
        channelDailyReportMinQuota: null,
        candidateScore: 95 - index * 0.1,
      }),
    );
    const tools = Array.from({ length: 10 }, (_, index) =>
      makeCandidate(300 + index, {
        channelId: "tools",
        channelName: "产品资源",
        channelDailyReportMinQuota: 5,
        candidateScore: 60 - index * 0.1,
      }),
    );

    const recentSources = [
      {
        date: "2026-06-29",
        sourceNumber: 1,
        sectionName: "开源与工具",
        topic: "旧工具",
        sourceKey: "item:cand-300",
        itemId: "cand-300",
        clusterId: null,
        url: "https://example.com/item-300",
        eventType: "launch",
        eventSubject: "主体 300",
        eventAction: "发布",
        eventObject: "产品 300",
        eventDate: "2026-06-29",
        title: "候选标题 300",
        sourceSummary: "摘要",
      },
    ];

    const filtered = filterRecentDailyReportDuplicates([...main, ...tools], recentSources, 20);
    expect(filtered).toHaveLength(20);
    expect(filtered.some((c) => c.itemId === "cand-300")).toBe(false);
    expect(filtered.filter((c) => c.channelId === "tools")).toHaveLength(5);
  });

  it("passes channelName through to DailyReportPlanningCandidateBrief", () => {
    const candidates = [
      toDailyReportPlanningCandidate(
        makeCandidate(1, { channelId: "products", channelName: "产品资源", channelDailyReportMinQuota: 10 }),
      ),
      toDailyReportPlanningCandidate(
        makeCandidate(2, { channelId: "opinions", channelName: "观点实践", channelDailyReportMinQuota: 25 }),
      ),
    ];

    const briefs = buildDailyReportCandidateBriefs(candidates, [
      {
        candidateId: 1,
        relevanceScore: 85,
        isWorthReading: true,
        suggestedBlockKey: "open-source-tools",
        historyDecision: "new",
        matchedRecentTopicTitle: null,
      },
      {
        candidateId: 2,
        relevanceScore: 80,
        isWorthReading: true,
        suggestedBlockKey: "changes-practice",
        historyDecision: "new",
        matchedRecentTopicTitle: null,
      },
    ]);

    expect(briefs).toHaveLength(2);
    expect(briefs[0]?.channelName).toBe("产品资源");
    expect(briefs[1]?.channelName).toBe("观点实践");
  });

  it("preserves quota-guaranteed channel ownership when an event overlaps with a generic or non-quota channel", () => {
    const genericChannel: EventBriefingChannelDTO = {
      id: "ch-generic",
      name: "综合频道",
      sourceGroupIds: [],
      enabled: true,
      sortOrder: 0,
      dailyReportMinQuota: null,
      count: 1,
    };
    const broadNonQuotaChannel: EventBriefingChannelDTO = {
      id: "ch-broad",
      name: "宽泛分组频道",
      sourceGroupIds: ["g1", "g2"],
      enabled: true,
      sortOrder: 1,
      dailyReportMinQuota: null,
      count: 1,
    };
    const quotaChannel: EventBriefingChannelDTO = {
      id: "ch-quota",
      name: "保底专题频道",
      sourceGroupIds: ["g1"],
      enabled: true,
      sortOrder: 2,
      dailyReportMinQuota: 5,
      count: 1,
    };
    const makeEntry = (channel: EventBriefingChannelDTO, rankScore: number): EventBriefingEntryDTO => ({
      id: "evt-1",
      type: "cluster",
      title: "跨频道重叠事件",
      summary: "事件摘要",
      qualityScore: 85,
      rankScore,
      isFollowUp: false,
      sourceCount: 2,
      itemCount: 2,
      newItemCountOnDate: 2,
      newSourceCountOnDate: 2,
      latestCreatedAt: "2026-06-30T08:00:00.000Z",
      latestPublishedAt: "2026-06-30T08:00:00.000Z",
      eventType: "launch",
      eventSubject: "主体",
      eventAction: "发布",
      eventObject: "对象",
      eventDate: "2026-06-30",
      detailHref: "/?entryKeys=cluster%3Aevt-1",
      channelId: channel.id,
      channelName: channel.name,
      channelDailyReportMinQuota: channel.dailyReportMinQuota ?? null,
      items: [],
    });

    // Even when generic / broad non-quota channels have higher rankScore,
    // ownership stays with the quota-guaranteed channel while keeping max rankScore.
    const merged = mergeDailyReportChannelEntries(
      [
        [makeEntry(genericChannel, 92)],
        [makeEntry(broadNonQuotaChannel, 90)],
        [makeEntry(quotaChannel, 75)],
      ],
      [genericChannel, broadNonQuotaChannel, quotaChannel],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.channelId).toBe("ch-quota");
    expect(merged[0]?.channelDailyReportMinQuota).toBe(5);
    expect(merged[0]?.rankScore).toBe(92);
  });

  it("records sampledByChannel counts in buildDailyReportCandidateCoverage", () => {
    const candidates: DailyReportCandidate[] = [
      makeCandidate(1, { channelId: "ch-a", channelName: "频道 A", channelDailyReportMinQuota: null, candidateScore: 90 }),
      makeCandidate(2, { channelId: "ch-a", channelName: "频道 A", channelDailyReportMinQuota: null, candidateScore: 85 }),
      makeCandidate(3, { channelId: "ch-b", channelName: "频道 B", channelDailyReportMinQuota: 5, candidateScore: 70 }),
    ];
    const content: DailyReportContent = {
      blocks: [
        {
          type: "section",
          blockKey: "hot-topics",
          title: "热点",
          items: [
            { title: "条目 1", body: "正文 1", sourceIds: [1] },
            { title: "条目 3", body: "正文 3", sourceIds: [3] },
          ],
        },
      ],
    };

    const coverage = buildDailyReportCandidateCoverage(content, candidates);
    expect(coverage.sampledByChannel).toEqual([
      { channelId: "ch-a", channelName: "频道 A", configuredMinQuota: null, sampledCount: 2, selectedCount: 1 },
      { channelId: "ch-b", channelName: "频道 B", configuredMinQuota: 5, sampledCount: 1, selectedCount: 1 },
    ]);
  });

  it("propagates author and url through candidate mapping and ASSESS/WRITE protocol compaction", () => {
    const entry: EventBriefingEntryDTO = {
      id: "item-1",
      type: "single",
      title: "发布新能力",
      summary: "摘要内容",
      qualityScore: 88,
      rankScore: 86,
      isFollowUp: false,
      sourceCount: 1,
      itemCount: 1,
      newItemCountOnDate: 1,
      newSourceCountOnDate: 1,
      latestCreatedAt: "2026-06-30T08:00:00.000Z",
      latestPublishedAt: "2026-06-30T08:00:00.000Z",
      eventType: "launch",
      eventSubject: "主体 A",
      eventAction: "发布",
      eventObject: "工具 B",
      eventDate: "2026-06-30",
      detailHref: "/?entryKeys=single%3Aitem-1",
      items: [
        {
          id: "item-1",
          title: "发布新能力",
          summary: "摘要内容",
          sourceName: "策展渠道",
          author: "真实作者",
          originalUrl: "https://author.example/blog/release",
          publishedAt: "2026-06-30T08:00:00.000Z",
          publishedAtKnown: true,
          createdAt: "2026-06-30T08:00:00.000Z",
          qualityScore: 88,
        },
      ],
    };

    const candidate = eventBriefingEntryToDailyReportCandidate(entry, 0, "2026-06-30")!;
    expect(candidate.author).toBe("真实作者");
    expect(candidate.url).toBe("https://author.example/blog/release");
    expect(candidate.evidenceItems?.[0]?.author).toBe("真实作者");
    expect(candidate.evidenceItems?.[0]?.url).toBe("https://author.example/blog/release");

    const modelCandidate = compactDailyReportModelCandidate(candidate) as Record<string, unknown>;
    expect(modelCandidate.author).toBe("真实作者");
    expect(modelCandidate.url).toBe("https://author.example/blog/release");
    expect((modelCandidate.evidenceItems as Array<Record<string, unknown>>)[0]).toMatchObject({
      author: "真实作者",
      url: "https://author.example/blog/release",
    });

    const writeCandidate = compactDailyReportWritingCandidate(candidate) as Record<string, unknown>;
    expect(writeCandidate.author).toBe("真实作者");
    expect(writeCandidate.url).toBe("https://author.example/blog/release");
    expect((writeCandidate.evidenceItems as Array<Record<string, unknown>>)[0]).toMatchObject({
      author: "真实作者",
      url: "https://author.example/blog/release",
    });
  });
});
