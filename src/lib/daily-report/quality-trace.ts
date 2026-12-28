import type { Prisma } from "@prisma/client";
import type { TaskPipelineCheckpoint } from "@/lib/tasks/types";
import { getDailyReportSectionBlocks, normalizeDailyReportContent } from "./content";
import type { QualityPool, captureLimits } from "./quality-input";
import type { DailyReportCandidateAssessment, DailyReportCandidateSnapshotEntry, DailyReportExcludedCandidateSnapshotEntry, DailyReportPlanningAudit } from "./types";

type Snapshot = {
  candidateSource?: string;
  candidates?: DailyReportCandidateSnapshotEntry[];
  excludedCurrentDuplicates?: DailyReportExcludedCandidateSnapshotEntry[];
  excludedRecentDuplicates?: DailyReportExcludedCandidateSnapshotEntry[];
  excludedAssessDuplicates?: Array<{ id: number; matchedRecentTopicTitle?: string; relevanceScore: number; suggestedBlockKey: string | null }>;
  omittedRepairTopics?: string[];
  review?: { status?: string; attempts?: number; retryStage?: string; violations?: { code: string; candidateIds?: number[]; topicIds?: string[] }[] };
  quality?: {
    pool?: QualityPool | null;
    assessments?: DailyReportCandidateAssessment[];
    audit?: DailyReportPlanningAudit;
    limits?: ReturnType<typeof captureLimits>;
    config?: Record<string, unknown>;
    write?: { repairCount: number; writeRetryCount: number; partial: boolean };
    attempts?: Record<string, number>;
    usage?: unknown;
    omitted?: string[];
    reviewRetryStage?: string;
  };
};

export function readSnapshot(raw: string | null): Snapshot {
  if (!raw) return {};
  const value = JSON.parse(raw);
  return Array.isArray(value) ? { candidates: value } : value ?? {};
}

type Source = { sourceNumber: number | null; sourceName: string; title: string; itemId: string | null; clusterId: string | null };
type Entry = Partial<Omit<DailyReportExcludedCandidateSnapshotEntry, "itemId">> & { title: string; itemId?: string | null };
type PoolEntry = QualityPool["entries"][number];

function compareHistory(c: Entry, history: QualityPool["history"] | undefined, original: PoolEntry | undefined, matchedTitle?: string | null) {
  const title = original?.matchedRecentTitle ?? c.matchedRecentTitle ?? matchedTitle;
  const date = original?.matchedRecentDate ?? c.matchedRecentDate;
  const matches = history?.flatMap(h => {
    const by = [];
    if (title && (!date || h.date === date) && (h.topic === title || h.title === title)) by.push("title");
    if (c.clusterId && h.clusterId === c.clusterId) by.push("cluster");
    if (c.itemId && h.itemId === c.itemId) by.push("item");
    return by.length ? [{ ...h, by }] : [];
  }) ?? [];
  const today = [...new Set(original?.evidence?.map(e => e.sourceName) ?? [])];
  const previous = new Set(matches.map(h => h.sourceName));
  return {
    matchedTitle: title ?? null, matchedDate: date ?? null, matches,
    todayDistinct: original ? original.newSourceCountOnDate ?? null : c.newSourceCountOnDate ?? null,
    todayItems: original ? original.newItemCountOnDate ?? null : c.newItemCountOnDate ?? null,
    isFollowUp: original ? original.isFollowUp ?? null : c.isFollowUp ?? null,
    evidence: original?.evidence ?? null,
    addedEvidenceSources: today.length && matches.length && !previous.has(undefined)
      ? today.filter(name => !previous.has(name)) : null,
    factIncrement: null,
  };
}

export type QualityEvidence = Partial<Omit<PoolEntry, "evidence">> & {
  channelRank?: number;
  assessment?: DailyReportCandidateAssessment;
  nomination?: { block: string; topicId: string; priority: number; retained: boolean };
  history: ReturnType<typeof compareHistory>;
  final: { block: string; title: string; sourceIds: number[] }[];
  sources: Source[];
};

export function buildQualityTrace(snapshot: Snapshot, body: unknown, sources: Source[], checkpoint: TaskPipelineCheckpoint | null,
  previous?: QualityPool["history"]) {
  const quality = snapshot.quality;
  const pool = quality?.pool;
  const candidates = snapshot.candidates ?? [];
  const numbers = new Set(candidates.map(c => c.id));
  if (numbers.size !== candidates.length || candidates.some(c => !Number.isInteger(c.id) || c.id < 1)) {
    throw new Error("Invalid snapshot numbering");
  }
  const sections = getDailyReportSectionBlocks(normalizeDailyReportContent(body));
  const topics = sections.flatMap(s => s.items.map(({ title, topicId, sourceIds }) =>
    ({ block: s.blockKey ?? s.title, title, topicId, sourceIds })));
  const cited = new Set(topics.flatMap(t => t.sourceIds));
  const sourcesByNumber = new Map<number, Source[]>();
  for (const source of sources) {
    if (source.sourceNumber == null) continue;
    const group = sourcesByNumber.get(source.sourceNumber) ?? [];
    group.push(source);
    sourcesByNumber.set(source.sourceNumber, group);
  }
  const linked = [...cited].filter(n => sourcesByNumber.has(n)).length;
  const referencesKnown = topics.length > 0 && topics.every(t => t.sourceIds.length > 0)
    && [...cited].every(id => numbers.has(id));
  const assessments = new Map((quality?.assessments ?? checkpoint?.assessmentBatches?.flatMap(b =>
    b.assessments as DailyReportCandidateAssessment[] ?? []) ?? []).map(a => [a.candidateId, a]));
  for (const a of snapshot.excludedAssessDuplicates ?? []) {
    if (!assessments.has(a.id)) assessments.set(a.id, {
      candidateId: a.id, isWorthReading: false, historyDecision: "duplicate",
      relevanceScore: a.relevanceScore, suggestedBlockKey: a.suggestedBlockKey,
      matchedRecentTopicTitle: a.matchedRecentTopicTitle ?? null,
    });
  }
  const audit = quality?.audit ?? checkpoint?.planningAudit as DailyReportPlanningAudit | undefined;
  const omitted = new Set([...(snapshot.omittedRepairTopics ?? []), ...(quality?.omitted ?? [])]);
  const nominations = audit?.sections?.flatMap(s => s.topics.map((t, i) => ({
    block: s.blockKey, priority: t.topicPriority, components: t.priorityComponents, candidates: t.candidateIds, topicId: t.topicId, retained: t.retained,
    cut: t.retained ? null : s.maxItems != null && i >= s.maxItems ? "section_cut"
      : quality?.config?.maxTotal != null ? "global_cut" : "cut_unknown",
  })));
  const limits = quality?.limits ?? [];
  const nominationByNumber = new Map(nominations?.flatMap(n => n.candidates.map(id => [id, n] as const)));
  const byNumber = new Map(pool?.entries.filter(e => e.number != null).map(e => [e.number, e]));
  // Only the recorded pool preserves channel order before sampling.
  const channelCounts = new Map<string, number>();
  const channelRanks = new Map<PoolEntry, number>();
  for (const entry of pool?.entries ?? []) {
    if (!entry.channelId) continue;
    const rank = (channelCounts.get(entry.channelId) ?? 0) + 1;
    channelCounts.set(entry.channelId, rank);
    channelRanks.set(entry, rank);
  }
  const rows: Prisma.DailyQualityCandidateCreateWithoutQualityInput[] = [];
  function add(c: Entry, stage: string, original?: PoolEntry, snapshotRank?: number) {
    const number = snapshotRank ? c.id! : null;
    const assessment = number ? assessments.get(number) : undefined;
    const nomination = number ? nominationByNumber.get(number) : undefined;
    const final = number ? topics.filter(t => t.sourceIds.includes(number)) : [];
    const history = compareHistory(c, pool?.history ?? previous, original, assessment?.matchedRecentTopicTitle);
    const links = number ? sourcesByNumber.get(number) ?? [] : [];
    const citation = final.length ? links.length ? "linked" : "missing_source"
      : referencesKnown ? "not_cited" : "unknown";
    if (number) {
      stage = assessment?.historyDecision === "duplicate" ? "assess_duplicate"
        : assessment?.isWorthReading === false ? "assess_rejected"
        : nomination?.cut ?? (nomination?.topicId && omitted.has(nomination.topicId)
          ? "write_omitted" : final.length ? "cited" : nomination ? "retained"
            : nominations && assessment?.isWorthReading ? "plan_unselected" : "unknown");
    }
    const rank = original?.rank;
    rows.push({
      ordinal: rows.length + 1, poolRank: rank ?? null, snapshotRank: snapshotRank ?? null, number,
      itemId: c.itemId ?? null, clusterId: c.clusterId ?? null, title: c.title,
      score: c.candidateScore ?? null, relevance: assessment?.relevanceScore ?? null,
      suggested: assessment?.suggestedBlockKey ?? null, stage, cited: final.length > 0,
      crossDay: Boolean(history.matches.length || history.matchedTitle || history.matchedDate || c.isFollowUp
        || ["duplicate", "follow_up", "uncertain"].includes(assessment?.historyDecision ?? "") || stage === "recent_duplicate"),
      citation, evidence: JSON.stringify({
        ...original, channelRank: original && channelRanks.get(original), evidence: undefined, sourceName: c.sourceName, eventDate: c.eventDate, eventSubject: c.eventSubject,
        eventType: c.eventType, eventAction: c.eventAction, eventObject: c.eventObject,
        sourceCount: c.sourceCount, itemCount: c.itemCount, assessment, nomination, final, history,
        sources: links,
      }),
    });
  }
  candidates.forEach((c, index) => add(c, "unknown", byNumber.get(c.id), index + 1));
  if (pool) {
    for (const c of pool.entries) if (c.stage) add(c, c.stage, c);
    for (const c of pool.rejected) {
      add(c, "no_daily_evidence");
      rows[rows.length - 1].poolRank = c.rank;
    }
  } else {
    for (const c of snapshot.excludedCurrentDuplicates ?? []) add(c, "current_duplicate");
    for (const c of snapshot.excludedRecentDuplicates ?? []) add(c, "recent_duplicate");
  }
  const sampled = rows.filter(r => r.number != null);
  const passed = sampled.filter(r => assessments.get(r.number!)?.isWorthReading && r.stage !== "assess_duplicate");
  const top = sampled.filter(r => r.snapshotRank! <= 10);
  const knownHotInput = passed.filter(r => r.relevance != null && assessments.get(r.number!)?.suggestedBlockKey !== undefined);
  const hot = knownHotInput.filter(r => r.suggested === "hot-topics" && (r.relevance ?? -1) >= 90);
  const scored = sampled.filter(r => r.cited && r.relevance != null);
  const counts: Record<string, number> = {};
  const known = (stages: string[]) => { for (const stage of stages) counts[stage] = 0; };
  if (pool) known(["no_daily_evidence", "current_duplicate", "recent_duplicate", "unsampled"]);
  if (snapshot.excludedRecentDuplicates) known(["recent_duplicate"]);
  if (snapshot.excludedCurrentDuplicates) known(["current_duplicate"]);
  if (snapshot.excludedAssessDuplicates) known(["assess_duplicate"]);
  if (assessments.size && assessments.size === candidates.length) known(["assess_duplicate", "assess_rejected"]);
  if (nominations) known(["section_cut", "retained"]);
  if (nominations && assessments.size === candidates.length) known(["plan_unselected"]);
  if (nominations && quality?.config) known(["global_cut"]);
  if (snapshot.omittedRepairTopics) known(["write_omitted"]);
  for (const row of rows) counts[row.stage] = (counts[row.stage] ?? 0) + 1;
  const selected = (list: typeof rows) => list.filter(r => r.cited).length;
  const assessed = sampled.filter(r => typeof assessments.get(r.number!)?.isWorthReading === "boolean").length;
  const review = snapshot.review;
  const blocks = new Set([
    ...limits.map(b => b.key ?? b.title), ...sections.map(s => s.blockKey ?? s.title),
    ...(audit?.sections?.map(s => s.blockKey) ?? []),
  ]);
  const breakdown = Array.from(blocks, key => {
    const limit = limits.find(b => (b.key ?? b.title) === key);
    const plan = audit?.sections?.find(s => s.blockKey === key);
    return { key, ...limit, max: limit?.max ?? plan?.maxItems ?? null,
      supply: limit?.supply ?? (assessed === sampled.length && assessed ? passed.filter(r => r.suggested === key).length : null),
      nominated: plan?.inputTopicCount ?? null, retained: plan?.outputTopicCount ?? null,
      actual: topics.filter(t => t.block === key).length };
  });
  return {
    rows,
    totals: {
      pool: pool?.entries.length ?? null, sampled: snapshot.candidates ? sampled.length : null,
      beforeSampling: pool?.entries.filter(c => c.stage === "unsampled" || c.number).length ?? null,
      assessed: assessments.size ? assessed : null,
      passed: assessed && assessed === sampled.length ? passed.length : null,
      nominated: nominations ? sampled.filter(r =>
        nominationByNumber.has(r.number!)).length : null,
      counts, topics: body ? topics.length : null, cited: referencesKnown ? cited.size : null,
      linked: referencesKnown ? linked : null, missingSource: referencesKnown ? cited.size - linked : null,
      unresolvedNumbers: [...cited].filter(n => !numbers.has(n)).length,
      topicsWithoutReferences: topics.filter(t => !t.sourceIds.length).length,
      sources: body ? sources.length : null, referencesKnown, hasAudit: Boolean(nominations),
      top: referencesKnown ? [selected(top), top.length] : null,
      hot: referencesKnown && assessed === sampled.length && knownHotInput.length === passed.length ? [selected(hot), hot.length] : null,
      low: referencesKnown && scored.length ? [scored.filter(r => r.relevance! < 60).length, scored.length] : null,
      review: review?.status ?? checkpoint?.reviewStatus ?? null, partial: quality?.write?.partial ?? null,
      breakdown,
    },
    metadata: {
      source: snapshot.candidateSource, config: quality?.config, attempts: quality?.attempts ?? checkpoint?.stageAttempts,
      write: quality?.write ?? { repairCount: checkpoint?.data?.writeRepairRound, writeRetryCount: checkpoint?.data?.writeRetryCount },
      usage: quality?.usage, reviewAttempts: review?.attempts ?? checkpoint?.reviewAttempts,
      retryStage: quality?.reviewRetryStage ?? review?.retryStage ?? checkpoint?.reviewRetryStage,
      violations: review?.violations?.map(({ code, candidateIds, topicIds }) => ({ code, candidateIds, topicIds })),
      failedStage: checkpoint?.failedStage, historyScope: pool ? "generation" : previous ? "published_subset" : "snapshot_only",
    },
  };
}
