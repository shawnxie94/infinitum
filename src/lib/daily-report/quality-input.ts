import { buildDailyReportCandidateIdentity, type listDailyReportGenerationCandidates } from "./candidates";
import { suggestDailyReportCounts } from "./quotas";
import type { RecentDailyReportSourceSnapshot } from "./repository";
import type { NormalizedDailyReportTemplate } from "./template";
import type { DailyReportCandidate, DailyReportPlanningCandidateBrief, DailyReportExcludedCandidateSnapshotEntry } from "./types";

export function observeQuality<T>(date: string, read: () => T) {
  try {
    return read();
  } catch {
    console.warn("[daily-quality] capture unavailable", date);
    return null;
  }
}

export function capturePool(
  input: Awaited<ReturnType<typeof listDailyReportGenerationCandidates>>,
  duplicates: DailyReportCandidate[],
  recent: DailyReportExcludedCandidateSnapshotEntry[],
  sampled: DailyReportCandidate[],
  history: RecentDailyReportSourceSnapshot[],
) {
  // Map before compaction. A discarded sibling can share both cluster and item with a survivor.
  const duplicateSet = new Set(duplicates);
  const blocked = new Map(recent.map(c => [c.id, c]));
  const numbers = new Map(sampled.map(c => [buildDailyReportCandidateIdentity(c), c.id]));
  return {
    rejected: input.rejected ?? [],
    entries: input.candidates.map(c => {
      const match = blocked.get(c.id);
      const stage = duplicateSet.has(c) ? "current_duplicate" : match ? "recent_duplicate" : null;
      const number = stage ? null : numbers.get(buildDailyReportCandidateIdentity(c)) ?? null;
      return {
        rank: c.id, number, stage: stage ?? (number ? null : "unsampled"),
        itemId: c.itemId, clusterId: c.clusterId, title: c.title, candidateScore: c.candidateScore,
        channelId: c.channelId, quota: c.channelDailyReportMinQuota, qualityScore: c.qualityScore,
        sourceCount: c.sourceCount, itemCount: c.itemCount,
        sourceName: c.sourceName, newSourceCountOnDate: c.newSourceCountOnDate,
        eventType: c.eventType, eventSubject: c.eventSubject, eventAction: c.eventAction,
        eventObject: c.eventObject, eventDate: c.eventDate, publishedAt: c.publishedAt,
        summary: c.summary?.slice(0, 480), isFollowUp: c.isFollowUp, newItemCountOnDate: c.newItemCountOnDate,
        evidence: c.evidenceItems?.map(({ sourceName, title, publishedAt, summary }) =>
          ({ sourceName, title, publishedAt, summary: summary?.slice(0, 480) })),
        matchedRecentDate: match?.matchedRecentDate, matchedRecentTitle: match?.matchedRecentTitle,
      };
    }),
    history: history.map(({ date, topic, sectionName, title, sourceName, itemId, clusterId,
      eventType, eventSubject, eventAction, eventObject, eventDate }) =>
      ({ date, topic, sectionName, title, sourceName, itemId, clusterId,
        eventType, eventSubject, eventAction, eventObject, eventDate })),
  };
}

export type QualityPool = ReturnType<typeof capturePool>;

export function captureLimits(template: NormalizedDailyReportTemplate, briefs: DailyReportPlanningCandidateBrief[]) {
  const counts = suggestDailyReportCounts(template, briefs);
  return template.blocks.filter(b => b.type === "section").map(b => ({
    key: b.key, title: b.title, min: b.minItems ?? null, max: b.maxItems ?? null,
    recommended: b.recommendedItems ?? null, suggested: counts?.get(b.key!) ?? null,
    supply: briefs.filter(c => c.suggestedBlockKey === b.key).length,
  }));
}
