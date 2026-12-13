import { describe, expect, it } from "vitest";

import { sampleDailyReportCandidatesByChannelQuota } from "@/lib/daily-report/candidates";
import { buildDailyReportCandidateBriefs, toDailyReportPlanningCandidate } from "@/lib/daily-report/planning";
import { filterRecentDailyReportDuplicates } from "@/lib/daily-report/recent-duplicates";
import type { DailyReportCandidate } from "@/lib/daily-report/types";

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
});
