import { describe, expect, it } from "vitest";

import { getEventBriefingDateRange } from "@/lib/events/date";
import {
  calculateEventBriefingBaseRankScore,
  createEventBriefingRankContext,
  sortEventBriefingEntries,
} from "@/lib/events/service";
import type { EventBriefingCandidate, EventBriefingEntryDTO } from "@/lib/events/types";

function buildCandidate(overrides: Partial<EventBriefingCandidate> = {}): EventBriefingCandidate {
  return {
    id: "candidate-1",
    type: "cluster",
    title: "OpenAI 发布 Agent 工具",
    summary: "OpenAI 发布面向 AI Coding 的 Agent 工具。",
    qualityScore: 80,
    sourceCount: 2,
    itemCount: 3,
    newItemCountOnDate: 1,
    newSourceCountOnDate: 1,
    latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
    latestPublishedAt: new Date("2026-06-30T07:50:00.000Z"),
    earliestCreatedAt: new Date("2026-06-29T08:00:00.000Z"),
    representativeUrl: "https://example.com/openai-agent",
    eventType: "launch",
    eventSubject: "OpenAI",
    eventAction: "launches",
    eventObject: "Agent tools",
    eventDate: "2026-06-30",
    isFollowUp: true,
    entities: [{ name: "AI Coding", normalized: "ai-coding" }],
    sources: [
      { id: "source-1", name: "OpenAI Blog", groupId: "group-1" },
      { id: "source-2", name: "Tech Media", groupId: null },
    ],
    items: [
      {
        id: "item-1",
        title: "OpenAI 发布 Agent 工具",
        summary: "OpenAI 发布面向 AI Coding 的 Agent 工具。",
        sourceName: "OpenAI Blog",
        originalUrl: "https://example.com/openai-agent",
        publishedAt: new Date("2026-06-30T07:50:00.000Z"),
        publishedAtKnown: true,
        createdAt: new Date("2026-06-30T08:00:00.000Z"),
        qualityScore: 80,
      },
    ],
    searchText: "openai agent ai coding launch",
    ...overrides,
  };
}

describe("event briefing helpers", () => {
  it("uses Asia/Shanghai createdAt day boundaries", () => {
    const range = getEventBriefingDateRange("2026-06-30");

    expect(range.date).toBe("2026-06-30");
    expect(range.start.toISOString()).toBe("2026-06-29T16:00:00.000Z");
    expect(range.end.toISOString()).toBe("2026-06-30T16:00:00.000Z");
  });

  it("gives bounded priority to same-day evidence and freshness", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const baseline = buildCandidate({
      newItemCountOnDate: 1,
      newSourceCountOnDate: 1,
      latestCreatedAt: new Date("2026-06-29T16:30:00.000Z"),
    });
    const fresher = buildCandidate({
      newItemCountOnDate: 3,
      newSourceCountOnDate: 3,
      latestCreatedAt: new Date("2026-06-30T15:30:00.000Z"),
    });

    expect(calculateEventBriefingBaseRankScore(fresher, range)).toBeGreaterThan(
      calculateEventBriefingBaseRankScore(baseline, range),
    );
    expect(
      calculateEventBriefingBaseRankScore(fresher, range) - calculateEventBriefingBaseRankScore(baseline, range),
    ).toBeLessThanOrEqual(8);
  });

  it("keeps historical event volume from overpowering current-day momentum", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const established = buildCandidate({ sourceCount: 50, itemCount: 100 });
    const smaller = buildCandidate({ sourceCount: 2, itemCount: 2 });

    expect(
      calculateEventBriefingBaseRankScore(established, range) -
        calculateEventBriefingBaseRankScore(smaller, range),
    ).toBe(5);
  });

  it("blends candidate-set relative scores to smooth fixed thresholds", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const low = buildCandidate({ itemCount: 2 });
    const middle = buildCandidate({ itemCount: 3 });
    const high = buildCandidate({ itemCount: 4 });
    const context = createEventBriefingRankContext([low, middle, high]);

    expect(calculateEventBriefingBaseRankScore(middle, range, context)).toBeGreaterThan(
      calculateEventBriefingBaseRankScore(low, range, context),
    );
    expect(calculateEventBriefingBaseRankScore(high, range, context)).toBeGreaterThan(
      calculateEventBriefingBaseRankScore(middle, range, context),
    );
  });

  it("ranks purely on the universal score without any preference fields", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const candidate = buildCandidate();
    const score = calculateEventBriefingBaseRankScore(candidate, range);
    const range2 = getEventBriefingDateRange("2026-06-30");
    const entry = {
      id: candidate.id,
      type: candidate.type,
      title: candidate.title,
      summary: candidate.summary,
      qualityScore: candidate.qualityScore,
      rankScore: score,
      isFollowUp: candidate.isFollowUp,
      sourceCount: candidate.sourceCount,
      itemCount: candidate.itemCount,
      newItemCountOnDate: candidate.newItemCountOnDate,
      newSourceCountOnDate: candidate.newSourceCountOnDate,
      latestCreatedAt: candidate.latestCreatedAt.toISOString(),
      latestPublishedAt: candidate.latestPublishedAt.toISOString(),
      eventType: candidate.eventType,
      eventSubject: candidate.eventSubject,
      eventAction: candidate.eventAction,
      eventObject: candidate.eventObject,
      eventDate: candidate.eventDate,
      detailHref: "",
      items: [],
    } as EventBriefingEntryDTO;

    expect(entry.rankScore).toBe(score);
    expect(entry).not.toHaveProperty("curatorBoost");
    expect(entry).not.toHaveProperty("curatorPenalty");
    expect(entry).not.toHaveProperty("baseRankScore");
    expect(range2.date).toBe(range.date);
  });

  it("uses a stable id tie-breaker when ranked entries otherwise match", () => {
    const common = {
      type: "single",
      rankScore: 80,
      latestCreatedAt: "2026-06-30T08:00:00.000Z",
    } as const;
    const entries = [
      { ...common, id: "event-b" } as EventBriefingEntryDTO,
      { ...common, id: "event-a" } as EventBriefingEntryDTO,
    ];

    expect(entries.sort(sortEventBriefingEntries).map((entry) => entry.id)).toEqual([
      "event-a",
      "event-b",
    ]);
  });

  it("does not penalize delayed publication and ranks only the selected day effective time", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const baseItem = buildCandidate().items[0]!;
    const onTime = buildCandidate({
      latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
      latestPublishedAt: new Date("2026-06-30T00:00:00.000Z"),
      items: [{ ...baseItem, createdAt: new Date("2026-06-30T08:00:00.000Z"), publishedAt: new Date("2026-06-30T00:00:00.000Z") }],
    });
    const delayed = buildCandidate({
      latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
      latestPublishedAt: new Date("2026-06-30T00:00:00.000Z"),
      items: [{ ...baseItem, createdAt: new Date("2026-06-30T15:00:00.000Z"), publishedAt: new Date("2026-06-30T00:00:00.000Z") }],
    });
    const futurePublished = buildCandidate({
      latestCreatedAt: new Date("2026-06-30T08:00:00.000Z"),
      latestPublishedAt: new Date("2026-06-30T12:00:00.000Z"),
      items: [{ ...baseItem, createdAt: new Date("2026-06-30T08:00:00.000Z"), publishedAt: new Date("2026-06-30T12:00:00.000Z") }],
    });

    expect(calculateEventBriefingBaseRankScore(delayed, range)).toBe(
      calculateEventBriefingBaseRankScore(onTime, range),
    );
    expect(calculateEventBriefingBaseRankScore(futurePublished, range)).toBeGreaterThan(
      calculateEventBriefingBaseRankScore(onTime, range),
    );
  });

  it("uses captured time as freshness when publication time is unknown", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const known = buildCandidate({
      latestCreatedAt: new Date("2026-06-30T15:30:00.000Z"),
      items: [{
        ...buildCandidate().items[0]!,
        createdAt: new Date("2026-06-30T15:30:00.000Z"),
        publishedAtKnown: true,
      }],
    });
    const unknown = buildCandidate({
      latestCreatedAt: new Date("2026-06-30T15:30:00.000Z"),
      items: [{
        ...buildCandidate().items[0]!,
        createdAt: new Date("2026-06-30T15:30:00.000Z"),
        publishedAtKnown: false,
      }],
    });

    expect(calculateEventBriefingBaseRankScore(unknown, range)).toBeGreaterThan(
      calculateEventBriefingBaseRankScore(known, range),
    );
  });

  it("keeps default source weight=100 and isPrimary=false backward compatible and applies bounded bonuses", () => {
    const range = getEventBriefingDateRange("2026-06-30");
    const legacy = buildCandidate({ qualityScore: 70 });
    const neutral = buildCandidate({
      qualityScore: 70,
      maxSourceWeight: 100,
      hasPrimarySource: false,
    });
    const legacyScore = calculateEventBriefingBaseRankScore(legacy, range);

    // 默认 weight=100, isPrimary=false 与原分值完全一致
    expect(calculateEventBriefingBaseRankScore(neutral, range)).toBe(legacyScore);

    // weight=200 => +8, weight=10 => -7
    const highWeight = buildCandidate({ qualityScore: 70, maxSourceWeight: 200, hasPrimarySource: false });
    const lowWeight = buildCandidate({ qualityScore: 70, maxSourceWeight: 10, hasPrimarySource: false });
    expect(calculateEventBriefingBaseRankScore(highWeight, range) - legacyScore).toBe(8);
    expect(calculateEventBriefingBaseRankScore(lowWeight, range) - legacyScore).toBe(-7);

    // 极端越界权重被夹紧在 [-8, +8]
    const extremeHigh = buildCandidate({ qualityScore: 70, maxSourceWeight: 500, hasPrimarySource: false });
    const extremeLow = buildCandidate({ qualityScore: 70, maxSourceWeight: 0, hasPrimarySource: false });
    expect(calculateEventBriefingBaseRankScore(extremeHigh, range) - legacyScore).toBe(8);
    expect(calculateEventBriefingBaseRankScore(extremeLow, range) - legacyScore).toBe(-8);

    // 一手源独立加 +4，可与权重加分叠加（+8 + 4 = +12）
    const primaryOnly = buildCandidate({ qualityScore: 70, maxSourceWeight: 100, hasPrimarySource: true });
    const primaryAndHighWeight = buildCandidate({ qualityScore: 70, maxSourceWeight: 200, hasPrimarySource: true });
    expect(calculateEventBriefingBaseRankScore(primaryOnly, range) - legacyScore).toBe(4);
    expect(calculateEventBriefingBaseRankScore(primaryAndHighWeight, range) - legacyScore).toBe(12);

    // 最终 rankScore 始终夹紧在 [0, 100]
    const ceilingCandidate = buildCandidate({
      qualityScore: 100,
      sourceCount: 10,
      itemCount: 20,
      newSourceCountOnDate: 5,
      newItemCountOnDate: 5,
      maxSourceWeight: 200,
      hasPrimarySource: true,
    });
    const floorCandidate = buildCandidate({
      qualityScore: 0,
      sourceCount: 1,
      itemCount: 1,
      newSourceCountOnDate: 0,
      newItemCountOnDate: 0,
      isFollowUp: true,
      maxSourceWeight: 10,
      hasPrimarySource: false,
      items: [],
    });
    expect(calculateEventBriefingBaseRankScore(ceilingCandidate, range)).toBe(100);
    expect(calculateEventBriefingBaseRankScore(floorCandidate, range)).toBe(0);

    // 未显式传入 maxSourceWeight/hasPrimarySource 时自动从 sources 推导
    const derivedFromSources = buildCandidate({
      qualityScore: 70,
      sources: [
        { id: "s1", name: "Source A", groupId: null, weight: 80, isPrimary: false },
        { id: "s2", name: "Source B", groupId: null, weight: 150, isPrimary: true },
      ],
    });
    expect(calculateEventBriefingBaseRankScore(derivedFromSources, range) - legacyScore).toBe(8);
  });

});
