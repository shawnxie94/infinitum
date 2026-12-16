import { getEventBriefingDateRange } from "@/lib/events/date";
import { EVENT_BRIEFING_DEFAULT_PAGE_SIZE, EVENT_BRIEFING_MAX_PAGE_SIZE } from "@/lib/events/pagination";
import { listEventBriefingCandidates } from "@/lib/events/repository";
import type {
  AllChannelEventBriefingsDTO,
  EventBriefingConfigForRuntime,
  EventBriefingChannelDTO,
  EventBriefingCandidate,
  EventBriefingDTO,
  EventBriefingEntryDTO,
  EventBriefingOptions,
} from "@/lib/events/types";
import { normalizeEventBriefingTag } from "@/lib/events/types";
import { withEventBriefingCache } from "@/lib/events/cache";
import {
  DEFAULT_EVENT_BRIEFING_CHANNEL_ID,
  ensureEventBriefingConfig,
  serializeAdminEventBriefingConfig,
} from "@/lib/settings/event-briefing-service";

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function normalizePositiveInteger(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && value && value > 0 ? value : fallback;
}

type EventBriefingRankContext = {
  historicalSourceCounts: readonly number[];
  historicalItemCounts: readonly number[];
  sameDaySourceCounts: readonly number[];
  sameDayItemCounts: readonly number[];
};

const MIN_CONTEXTUAL_CANDIDATE_COUNT = 3;

function lowerBound(values: readonly number[], value: number) {
  let low = 0;
  let high = values.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle]! < value) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function upperBound(values: readonly number[], value: number) {
  let low = 0;
  let high = values.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle]! <= value) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function calculateRelativeScore(
  value: number,
  sortedValues: readonly number[],
  maxScore: number,
) {
  if (
    sortedValues.length < MIN_CONTEXTUAL_CANDIDATE_COUNT ||
    sortedValues[0] === sortedValues[sortedValues.length - 1]
  ) {
    return null;
  }

  const lowerCount = lowerBound(sortedValues, value);
  const equalCount = upperBound(sortedValues, value) - lowerCount;
  const percentile = (lowerCount + (equalCount - 1) / 2) / (sortedValues.length - 1);
  return Math.round(percentile * maxScore);
}

function blendFixedAndRelativeScore(
  fixedScore: number,
  relativeScore: number | null,
  maxScore: number,
) {
  if (relativeScore === null) {
    return fixedScore;
  }

  return clamp(Math.round((fixedScore + relativeScore) / 2), 0, maxScore);
}

function sortCounts(values: number[]) {
  return values.sort((left, right) => left - right);
}

export function createEventBriefingRankContext(
  candidates: readonly EventBriefingCandidate[],
): EventBriefingRankContext {
  return {
    historicalSourceCounts: sortCounts(candidates.map((candidate) => candidate.sourceCount)),
    historicalItemCounts: sortCounts(candidates.map((candidate) => candidate.itemCount)),
    sameDaySourceCounts: sortCounts(candidates.map((candidate) => candidate.newSourceCountOnDate)),
    sameDayItemCounts: sortCounts(candidates.map((candidate) => candidate.newItemCountOnDate)),
  };
}

function calculateHistoricalEvidenceScore(
  candidate: EventBriefingCandidate,
  context?: EventBriefingRankContext,
) {
  // Historical volume is useful as a confidence signal, but should not
  // overpower today's progress. Keep it deliberately below the combined
  // same-day evidence and momentum budget.
  const sourceScore = candidate.sourceCount >= 4
    ? 7
    : candidate.sourceCount >= 3
      ? 5
      : candidate.sourceCount >= 2
        ? 3
        : 0;
  const itemScore = candidate.itemCount >= 8
    ? 5
    : candidate.itemCount >= 4
      ? 4
      : candidate.itemCount >= 2
        ? 2
        : 0;
  const contextualSourceScore = context
    ? calculateRelativeScore(candidate.sourceCount, context.historicalSourceCounts, 7)
    : null;
  const contextualItemScore = context
    ? calculateRelativeScore(candidate.itemCount, context.historicalItemCounts, 5)
    : null;

  return Math.min(
    10,
    blendFixedAndRelativeScore(sourceScore, contextualSourceScore, 7) +
      blendFixedAndRelativeScore(itemScore, contextualItemScore, 5),
  );
}

function calculateSameDayEvidenceScore(
  candidate: EventBriefingCandidate,
  context?: EventBriefingRankContext,
) {
  const sourceScore = Math.min(6, candidate.newSourceCountOnDate * 2);
  const itemScore = Math.min(3, candidate.newItemCountOnDate);
  const contextualSourceScore = context
    ? calculateRelativeScore(candidate.newSourceCountOnDate, context.sameDaySourceCounts, 6)
    : null;
  const contextualItemScore = context
    ? calculateRelativeScore(candidate.newItemCountOnDate, context.sameDayItemCounts, 3)
    : null;

  return Math.min(
    9,
    blendFixedAndRelativeScore(sourceScore, contextualSourceScore, 6) +
      blendFixedAndRelativeScore(itemScore, contextualItemScore, 3),
  );
}

function calculateFreshnessScore(
  candidate: EventBriefingCandidate,
  range: ReturnType<typeof getEventBriefingDateRange>,
) {
  const rangeDuration = range.end.getTime() - range.start.getTime();
  if (rangeDuration <= 0) return 0;
  const latestEffectiveTime = candidate.items.reduce<number | null>((latest, item) => {
    const effective = item.publishedAtKnown ? item.publishedAt.getTime() : item.createdAt.getTime();
    if (effective < range.start.getTime() || effective >= range.end.getTime()) return latest;
    return latest === null ? effective : Math.max(latest, effective);
  }, null);
  if (latestEffectiveTime === null) return 0;

  const progress = clamp(
    (latestEffectiveTime - range.start.getTime()) / rangeDuration,
    0,
    1,
  );
  return Math.round(progress * 2);
}

function resolveCandidateSourceSignals(candidate: EventBriefingCandidate) {
  const sourceWeights = candidate.sources
    .map((source) => source.weight)
    .filter((weight): weight is number => typeof weight === "number" && Number.isFinite(weight));
  const maxSourceWeight = typeof candidate.maxSourceWeight === "number" && Number.isFinite(candidate.maxSourceWeight)
    ? candidate.maxSourceWeight
    : sourceWeights.length > 0
      ? Math.max(...sourceWeights)
      : 100;
  const hasPrimarySource = typeof candidate.hasPrimarySource === "boolean"
    ? candidate.hasPrimarySource
    : candidate.sources.some((source) => source.isPrimary === true);

  return { maxSourceWeight, hasPrimarySource };
}

export function calculateEventBriefingBaseRankScore(
  candidate: EventBriefingCandidate,
  range: ReturnType<typeof getEventBriefingDateRange>,
  context?: EventBriefingRankContext,
) {
  const qualityComponent = Math.round(candidate.qualityScore * 0.65);
  const historicalEvidenceScore = calculateHistoricalEvidenceScore(candidate, context);
  const sameDayEvidenceScore = calculateSameDayEvidenceScore(candidate, context);
  const freshnessScore = calculateFreshnessScore(candidate, range);
  const hasNewFacts = candidate.newItemCountOnDate > 0 || candidate.newSourceCountOnDate > 0;
  const momentumScore = candidate.isFollowUp ? (hasNewFacts ? 6 : 0) : 3;
  const { maxSourceWeight, hasPrimarySource } = resolveCandidateSourceSignals(candidate);
  const sourceWeightBonus = clamp(Math.round((maxSourceWeight - 100) * 0.08), -8, 8);
  const primarySourceBonus = hasPrimarySource ? 4 : 0;

  return clamp(
    qualityComponent +
      historicalEvidenceScore +
      sameDayEvidenceScore +
      freshnessScore +
      momentumScore +
      sourceWeightBonus +
      primarySourceBonus,
    0,
    100,
  );
}

function formatTime(value: Date) {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Shanghai",
  }).format(value);
}

function toEntryDTO(input: {
  candidate: EventBriefingCandidate;
  range: ReturnType<typeof getEventBriefingDateRange>;
  rankContext?: EventBriefingRankContext;
  channel?: Pick<EventBriefingChannelDTO, "id" | "name" | "dailyReportMinQuota">;
}): EventBriefingEntryDTO {
  const rankScore = calculateEventBriefingBaseRankScore(
    input.candidate,
    input.range,
    input.rankContext,
  );

  return {
    id: input.candidate.id,
    type: input.candidate.type,
    title: input.candidate.title,
    summary: input.candidate.summary,
    qualityScore: input.candidate.qualityScore,
    rankScore,
    isFollowUp: input.candidate.isFollowUp,
    sourceCount: input.candidate.sourceCount,
    itemCount: input.candidate.itemCount,
    newItemCountOnDate: input.candidate.newItemCountOnDate,
    newSourceCountOnDate: input.candidate.newSourceCountOnDate,
    latestCreatedAt: input.candidate.latestCreatedAt.toISOString(),
    latestPublishedAt: input.candidate.latestPublishedAt.toISOString(),
    latestEffectiveAt: getLatestBriefingEffectiveTime(input.candidate.items, input.range).toISOString(),
    eventType: input.candidate.eventType,
    eventSubject: input.candidate.eventSubject,
    eventAction: input.candidate.eventAction,
    eventObject: input.candidate.eventObject,
    eventDate: input.candidate.eventDate,
    detailHref: `/?entryKeys=${encodeURIComponent(`${input.candidate.type}:${input.candidate.id}`)}`,
    ...(input.channel
      ? {
          channelId: input.channel.id,
          channelName: input.channel.name,
          channelDailyReportMinQuota: input.channel.dailyReportMinQuota ?? null,
        }
      : {}),
    items: input.candidate.items.map((item) => ({
      id: item.id,
      ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
      title: item.title,
      summary: item.summary,
      sourceName: item.sourceName,
      author: item.author ?? null,
      originalUrl: item.originalUrl,
      publishedAt: item.publishedAt.toISOString(),
      publishedAtKnown: item.publishedAtKnown,
      createdAt: item.createdAt.toISOString(),
      qualityScore: item.qualityScore,
    })),
  };
}

function getLatestBriefingEffectiveTime(items: EventBriefingCandidate["items"], range: ReturnType<typeof getEventBriefingDateRange>) {
  const times = items.map((item) => item.publishedAtKnown ? item.publishedAt : item.createdAt)
    .filter((time) => time >= range.start && time < range.end)
    .map((time) => time.getTime());
  return new Date(times.length ? Math.max(...times) : range.start.getTime());
}

export function sortEventBriefingEntries(left: EventBriefingEntryDTO, right: EventBriefingEntryDTO) {
  if (right.rankScore !== left.rankScore) {
    return right.rankScore - left.rankScore;
  }

  const effectiveAtOrder = new Date(right.latestEffectiveAt ?? right.latestCreatedAt).getTime() - new Date(left.latestEffectiveAt ?? left.latestCreatedAt).getTime();
  if (effectiveAtOrder !== 0) {
    return effectiveAtOrder;
  }

  return `${left.type}:${left.id}`.localeCompare(`${right.type}:${right.id}`);
}

const sortEntries = sortEventBriefingEntries;

function toChannelDTO(channel: {
  id: string;
  name: string;
  sourceGroupIds: string[];
  enabled: boolean;
  sortOrder: number;
  dailyReportMinQuota?: number | null;
}, count = 0): EventBriefingChannelDTO {
  return {
    id: channel.id,
    name: channel.name,
    sourceGroupIds: channel.sourceGroupIds,
    enabled: channel.enabled,
    sortOrder: channel.sortOrder,
    dailyReportMinQuota: channel.dailyReportMinQuota ?? null,
    count,
  };
}

function resolveSelectedChannel(
  channels: EventBriefingChannelDTO[],
  channelId: string | null | undefined,
) {
  return channels.find((channel) => channel.id === channelId)
    ?? channels.find((channel) => channel.id === DEFAULT_EVENT_BRIEFING_CHANNEL_ID)
    ?? channels[0]!;
}

function getActiveChannels(config: EventBriefingConfigForRuntime) {
  return (config.channels.some((channel) => channel.enabled)
    ? config.channels.filter((channel) => channel.enabled)
    : config.channels)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name))
    .map((channel) => toChannelDTO(channel));
}

async function loadEventBriefingRuntime() {
  const configRow = await ensureEventBriefingConfig();
  const config = serializeAdminEventBriefingConfig(configRow);

  return {
    config,
    activeChannels: getActiveChannels(config),
  };
}

async function loadEntriesForChannel(input: {
  channel: EventBriefingChannelDTO;
  range: ReturnType<typeof getEventBriefingDateRange>;
  minRankScore: number;
  tag: EventBriefingOptions["tag"];
}) {
  const candidateResult = await listEventBriefingCandidates(input.range, {
    groupIds: input.channel.sourceGroupIds,
    tag: normalizeEventBriefingTag(input.tag),
  });
  const rankContext = createEventBriefingRankContext(candidateResult.candidates);

  return candidateResult.candidates
    .map((candidate) => toEntryDTO({
      candidate,
      range: input.range,
      rankContext,
      channel: input.channel,
    }))
    .filter((entry) => entry.rankScore >= input.minRankScore)
    .sort(sortEntries);
}

async function loadAllRankedEventBriefingChannels(
  options: Pick<EventBriefingOptions, "date" | "tag" | "now">,
): Promise<AllChannelEventBriefingsDTO> {
  const range = getEventBriefingDateRange(options.date, options.now);
  const tag = normalizeEventBriefingTag(options.tag);
  const { config, activeChannels } = await loadEventBriefingRuntime();
  const channelEntries = await Promise.all(
    activeChannels.map(async (channel) => {
      const entries = await loadEntriesForChannel({
        channel,
        range,
        minRankScore: config.minRankScore,
        tag,
      });

      return {
        channel: {
          ...channel,
          count: entries.length,
        },
        entries,
      };
    }),
  );

  return {
    date: range.date,
    tag,
    timezone: range.timezone,
    generatedAt: new Date().toISOString(),
    channels: channelEntries,
  };
}

function serializeAllChannelOptions(options: Pick<EventBriefingOptions, "date" | "tag" | "now">) {
  return JSON.stringify({
    date: options.date ?? null,
    tag: normalizeEventBriefingTag(options.tag),
    now: options.now?.toISOString() ?? null,
  });
}

export async function getAllChannelEventBriefings(
  options: Pick<EventBriefingOptions, "date" | "tag" | "now"> = {},
): Promise<AllChannelEventBriefingsDTO> {
  return withEventBriefingCache(
    `event-briefing-all-channels:${serializeAllChannelOptions(options)}`,
    () => loadAllRankedEventBriefingChannels(options),
  );
}

async function loadEventBriefing(options: EventBriefingOptions): Promise<EventBriefingDTO> {
  const allRanked = await getAllChannelEventBriefings({
    date: options.date,
    tag: options.tag,
    now: options.now,
  });
  const channels = allRanked.channels.map(({ channel }) => channel);
  const selectedChannel = resolveSelectedChannel(channels, options.channelId);
  const allEntries = allRanked.channels.find(({ channel }) => channel.id === selectedChannel.id)?.entries ?? [];
  const pageSize = clamp(
    normalizePositiveInteger(options.pageSize, EVENT_BRIEFING_DEFAULT_PAGE_SIZE),
    1,
    EVENT_BRIEFING_MAX_PAGE_SIZE,
  );
  const page = normalizePositiveInteger(options.page, 1);
  const total = allEntries.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const normalizedPage = clamp(page, 1, totalPages);
  const start = (normalizedPage - 1) * pageSize;
  const entries = allEntries.slice(start, start + pageSize);

  return {
    date: allRanked.date,
    tag: allRanked.tag,
    channel: selectedChannel,
    channels,
    timezone: allRanked.timezone,
    generatedAt: allRanked.generatedAt,
    summary: {
      eventCount: total,
    },
    pagination: {
      page: normalizedPage,
      pageSize,
      total,
      totalPages,
    },
    entries,
  };
}

export async function getEventBriefing(options: EventBriefingOptions = {}) {
  return loadEventBriefing(options);
}

export async function listEventBriefingEntriesForDailyReport(options: {
  date: string;
  channelIds?: string[];
}) {
  const ranked = await withEventBriefingCache(
    `event-briefing-daily:v3:${JSON.stringify({
      date: options.date,
      channelIds: [...new Set((options.channelIds ?? []).filter(Boolean))].sort(),
    })}`,
    () => loadDailyReportRankedEntries(options),
  );

  // Daily reports apply duplicate filtering after the shared ranking. Return
  // the full ranked set so lower-ranked candidates can fill removed slots.
  return ranked;
}

function resolveSelectedChannelIds(
  channels: EventBriefingChannelDTO[],
  channelIds: string[] | undefined,
) {
  const activeIds = new Set(channels.map((channel) => channel.id));
  const normalized = [...new Set((channelIds ?? []).map((channelId) => channelId.trim()).filter(Boolean))]
    .filter((channelId) => activeIds.has(channelId));

  if (normalized.length > 0) {
    return normalized;
  }

  const fallback = resolveSelectedChannel(channels, DEFAULT_EVENT_BRIEFING_CHANNEL_ID);
  return [fallback.id];
}

function hasPositiveDailyReportMinQuota(channel: EventBriefingChannelDTO | undefined) {
  return (
    typeof channel?.dailyReportMinQuota === "number" &&
    Number.isInteger(channel.dailyReportMinQuota) &&
    channel.dailyReportMinQuota > 0
  );
}

/**
 * Resolve deterministic channel ownership when the same event matches multiple
 * channels. Priority order:
 * 1. Channel with a positive dailyReportMinQuota beats a non-quota channel.
 * 2. Specific channel (explicit sourceGroupIds) beats a catch-all channel.
 * 3. Lower sortOrder (higher configured priority) wins.
 * 4. Narrower sourceGroupIds scope beats a broader channel.
 * 5. Lexical channel id tie-break.
 */
export function shouldPreferIncomingDailyReportChannel(
  currentChannel: EventBriefingChannelDTO | undefined,
  incomingChannel: EventBriefingChannelDTO | undefined,
): boolean {
  if (!incomingChannel) return false;
  if (!currentChannel) return true;

  const currentHasQuota = hasPositiveDailyReportMinQuota(currentChannel);
  const incomingHasQuota = hasPositiveDailyReportMinQuota(incomingChannel);
  if (incomingHasQuota !== currentHasQuota) {
    return incomingHasQuota;
  }

  const currentIsSpecific = currentChannel.sourceGroupIds.length > 0;
  const incomingIsSpecific = incomingChannel.sourceGroupIds.length > 0;
  if (incomingIsSpecific !== currentIsSpecific) {
    return incomingIsSpecific;
  }

  if (incomingChannel.sortOrder !== currentChannel.sortOrder) {
    return incomingChannel.sortOrder < currentChannel.sortOrder;
  }

  if (
    currentIsSpecific &&
    incomingIsSpecific &&
    incomingChannel.sourceGroupIds.length !== currentChannel.sourceGroupIds.length
  ) {
    return incomingChannel.sourceGroupIds.length < currentChannel.sourceGroupIds.length;
  }

  return incomingChannel.id.localeCompare(currentChannel.id) < 0;
}

export function mergeDailyReportChannelEntries(
  channelEntries: EventBriefingEntryDTO[][],
  channels: EventBriefingChannelDTO[],
): EventBriefingEntryDTO[] {
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const entriesByKey = new Map<string, EventBriefingEntryDTO>();

  for (const entry of channelEntries.flat()) {
    const key = `${entry.type}:${entry.id}`;
    const current = entriesByKey.get(key);
    if (!current) {
      entriesByKey.set(key, entry);
      continue;
    }

    const currentChannel = channelById.get(current.channelId ?? "");
    const incomingChannel = channelById.get(entry.channelId ?? "");
    const preferIncomingChannel = shouldPreferIncomingDailyReportChannel(currentChannel, incomingChannel);
    const baseEntry = entry.rankScore > current.rankScore ? entry : current;
    const ownerEntry = preferIncomingChannel ? entry : current;

    entriesByKey.set(key, {
      ...baseEntry,
      channelId: ownerEntry.channelId,
      channelName: ownerEntry.channelName,
      channelDailyReportMinQuota: ownerEntry.channelDailyReportMinQuota,
    });
  }

  return [...entriesByKey.values()].sort(sortEntries);
}

async function loadDailyReportRankedEntries(options: {
  date: string;
  channelIds?: string[];
}) {
  const range = getEventBriefingDateRange(options.date);
  const { config, activeChannels } = await loadEventBriefingRuntime();
  const selectedChannelIds = resolveSelectedChannelIds(activeChannels, options.channelIds);
  const selectedChannels = activeChannels.filter((channel) => selectedChannelIds.includes(channel.id));
  const channelEntries = await Promise.all(
    selectedChannels.map((channel) => loadEntriesForChannel({
      channel,
      range,
      minRankScore: config.minRankScore,
      tag: "all",
    })),
  );

  return mergeDailyReportChannelEntries(channelEntries, selectedChannels);
}

export async function resolveDailyReportChannelSourceGroupIds(channelIds?: string[]) {
  const configRow = await ensureEventBriefingConfig();
  const config = serializeAdminEventBriefingConfig(configRow);
  const activeChannels = getActiveChannels(config);
  const selectedChannelIds = resolveSelectedChannelIds(activeChannels, channelIds);
  const selectedChannels = activeChannels.filter((channel) => selectedChannelIds.includes(channel.id));

  if (selectedChannels.some((channel) => channel.sourceGroupIds.length === 0)) {
    return [];
  }

  return [...new Set(selectedChannels.flatMap((channel) => channel.sourceGroupIds))];
}

export { formatTime as formatEventBriefingTime };
