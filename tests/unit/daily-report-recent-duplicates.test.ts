import { describe, expect, it } from "vitest";

import {
  filterRecentDailyReportDuplicates,
  findMatchingRecentDailyReportSource,
} from "@/lib/daily-report/recent-duplicates";
import { buildDailyReportExcludedRecentDuplicateSnapshots } from "@/lib/daily-report/recovery-snapshot";
import type { RecentDailyReportSourceSnapshot } from "@/lib/daily-report/repository";
import type { DailyReportCandidate } from "@/lib/daily-report/types";

function makeCandidate(overrides: Partial<DailyReportCandidate> = {}): DailyReportCandidate {
  return {
    id: 1,
    sourceKey: "item:cand-1",
    itemId: "cand-1",
    clusterId: "cluster-1",
    title: "OpenAI API 定价引发开发者广泛讨论",
    itemTitle: "OpenAI API 定价引发开发者广泛讨论",
    sourceName: "TechCrunch",
    url: "https://tc.example/openai-api-pricing-discussion",
    summary: "开发者围绕 OpenAI 新 API 定价展开讨论。",
    qualityScore: 88,
    candidateScore: 85,
    sourceCount: 3,
    itemCount: 4,
    createdAt: "2026-06-30T08:00:00.000Z",
    publishedAt: "2026-06-30T08:00:00.000Z",
    publishedAtKnown: true,
    eventType: "product_release",
    eventSubject: "OpenAI",
    eventAction: "发布",
    eventObject: "API 定价",
    eventDate: "2026-06-29",
    isFollowUp: true,
    newItemCountOnDate: 1,
    newSourceCountOnDate: 1,
    ...overrides,
  };
}

function makeRecentSource(
  overrides: Partial<RecentDailyReportSourceSnapshot> = {},
): RecentDailyReportSourceSnapshot {
  return {
    date: "2026-06-29",
    sourceNumber: 1,
    sectionName: "热点事件",
    topic: "OpenAI 推出新 API 定价",
    sourceKey: "item:recent-1",
    itemId: "recent-1",
    clusterId: "cluster-1",
    url: "https://openai.example/api-pricing",
    eventType: "product_release",
    eventSubject: "OpenAI",
    eventAction: "发布",
    eventObject: "API 定价",
    eventDate: "2026-06-29",
    title: "OpenAI 推出新 API 定价",
    sourceSummary: "OpenAI 宣布调整 API 定价。",
    ...overrides,
  };
}

describe("daily report recent duplicate filtering", () => {
  it("exempts null-clusterId sibling recentSource in the same (date, topic) group for meaningful same-cluster follow-ups", () => {
    const candidate = makeCandidate();
    const recentSources: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        sourceNumber: 1,
        sourceKey: "item:recent-cluster-1",
        itemId: "recent-cluster-1",
        clusterId: "cluster-1",
        title: "OpenAI 推出新 API 定价",
      }),
      makeRecentSource({
        sourceNumber: 2,
        sourceKey: "item:recent-sibling-null",
        itemId: "recent-sibling-null",
        clusterId: null,
        url: "https://verge.example/openai-api-pricing",
        title: "OpenAI API 定价细节曝光",
      }),
    ];

    expect(findMatchingRecentDailyReportSource(candidate, recentSources)).toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], recentSources)).toHaveLength(1);
    expect(buildDailyReportExcludedRecentDuplicateSnapshots([candidate], recentSources)).toEqual([]);
  });

  it("still excludes non-follow-up candidates that only introduce new numbers without follow-up title keywords", () => {
    const candidate = makeCandidate({
      clusterId: null,
      isFollowUp: false,
      newItemCountOnDate: 1,
      newSourceCountOnDate: 1,
      title: "OpenAI API 降价 50% 覆盖 200 万开发者",
      itemTitle: "OpenAI API 降价 50% 覆盖 200 万开发者",
    });
    const recentSources: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        clusterId: null,
        title: "OpenAI API 降价 30% 覆盖 100 万开发者",
      }),
    ];

    expect(findMatchingRecentDailyReportSource(candidate, recentSources)).not.toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], recentSources)).toEqual([]);
    expect(buildDailyReportExcludedRecentDuplicateSnapshots([candidate], recentSources)).toHaveLength(1);
  });

  it("delegates suspected follow-up candidates with new items to ASSESS even when recent source has null or different clusterId", () => {
    const candidate = makeCandidate();
    const independentNullClusterRecent: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        date: "2026-06-29",
        topic: "OpenAI 推出新 API 定价",
        clusterId: "cluster-1",
      }),
      makeRecentSource({
        date: "2026-06-28",
        topic: "独立近期话题：API 定价调整",
        sourceKey: "item:other-topic-1",
        itemId: "other-topic-1",
        clusterId: null,
        url: "https://other.example/api-pricing",
        title: "OpenAI API 定价细节曝光",
      }),
    ];
    expect(findMatchingRecentDailyReportSource(candidate, independentNullClusterRecent)).toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], independentNullClusterRecent)).toHaveLength(1);

    const differentClusterRecent: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        sourceNumber: 2,
        sourceKey: "item:recent-other-cluster",
        itemId: "recent-other-cluster",
        clusterId: "cluster-2",
        url: "https://verge.example/openai-api-pricing",
        title: "OpenAI API 定价细节曝光",
      }),
    ];
    expect(filterRecentDailyReportDuplicates([candidate], differentClusterRecent)).toHaveLength(1);

    const singleItemFollowUp = makeCandidate({
      clusterId: null,
      isFollowUp: true,
      newItemCountOnDate: 1,
      newSourceCountOnDate: 1,
    });
    expect(filterRecentDailyReportDuplicates([singleItemFollowUp], differentClusterRecent)).toHaveLength(1);
  });

  it("still hard-blocks exact same item/sourceKey even when isFollowUp is true", () => {
    const candidate = makeCandidate({
      sourceKey: "item:same-article-1",
      itemId: "same-article-1",
      clusterId: "cluster-1",
      isFollowUp: true,
      newItemCountOnDate: 1,
      newSourceCountOnDate: 1,
    });
    const recentSources: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        sourceKey: "item:same-article-1",
        itemId: "same-article-1",
        clusterId: "cluster-1",
      }),
    ];

    expect(findMatchingRecentDailyReportSource(candidate, recentSources)).not.toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], recentSources)).toEqual([]);
  });

  it("does not soft-kill multi-source candidates with a distinct eventDate", () => {
    const candidate = makeCandidate({
      clusterId: null,
      isFollowUp: false,
      newItemCountOnDate: 2,
      newSourceCountOnDate: 2,
      eventDate: "2026-06-30",
      title: "OpenAI API 定价政策发酵",
      itemTitle: "OpenAI API 定价政策发酵",
    });
    const recentSources: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({
        clusterId: null,
        eventDate: "2026-06-29",
        title: "OpenAI API 定价政策公布",
      }),
    ];

    expect(findMatchingRecentDailyReportSource(candidate, recentSources)).toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], recentSources)).toHaveLength(1);
  });

  it("does not exempt follow-up candidates that have no new items or sources on date", () => {
    const candidate = makeCandidate({
      isFollowUp: true,
      newItemCountOnDate: 0,
      newSourceCountOnDate: 0,
    });
    const recentSources: RecentDailyReportSourceSnapshot[] = [
      makeRecentSource({ clusterId: "cluster-1" }),
      makeRecentSource({
        sourceNumber: 2,
        sourceKey: "item:recent-sibling-null",
        itemId: "recent-sibling-null",
        clusterId: null,
        url: "https://verge.example/openai-api-pricing",
        title: "OpenAI API 定价细节曝光",
      }),
    ];

    expect(findMatchingRecentDailyReportSource(candidate, recentSources)).not.toBeNull();
    expect(filterRecentDailyReportDuplicates([candidate], recentSources)).toEqual([]);
  });
});
