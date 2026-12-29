import { MAX_ITEM_SUMMARY_CHARS } from "@/lib/ai/summary-quality";
import { prisma } from "@/lib/db";
import { normalizeEntityName } from "@/lib/entities/normalization";
import type {
  EventBriefingCandidate,
  EventBriefingDateRange,
  EventBriefingTag,
  EventCandidateEntity,
  EventCandidateItem,
  EventCandidateSource,
} from "@/lib/events/types";
import { getDisplaySummary, getDisplayTitle, stripHtmlTags } from "@/lib/feed/presentation";

const DISPLAYABLE_MODERATION_STATUSES = ["allowed", "restored"] as const;

type PublicItemRow = Awaited<ReturnType<typeof listDailyPublicItems>>[number];

type ListEventBriefingCandidateOptions = {
  groupIds?: string[];
  tag?: EventBriefingTag;
};

function uniqueBy<T>(values: T[], getKey: (value: T) => string) {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const value of values) {
    const key = getKey(value);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(value);
  }

  return result;
}

function entitiesFromItem(item: PublicItemRow): EventCandidateEntity[] {
  return item.entities.map(({ entity }) => ({
    name: entity.name,
    normalized: entity.normalized,
  }));
}

function getItemSummary(item: PublicItemRow) {
  return getDisplaySummary(item.summaryText, item.rssExcerpt, item.fullText ?? item.rssContent);
}

function summarizeCandidateSources(sources: EventCandidateSource[]) {
  if (sources.length === 0) {
    return {
      maxSourceWeight: 100,
      hasPrimarySource: false,
    };
  }

  let maxSourceWeight = Number.NEGATIVE_INFINITY;
  let hasPrimarySource = false;

  for (const source of sources) {
    const weight = typeof source.weight === "number" && Number.isFinite(source.weight) ? source.weight : 100;
    if (weight > maxSourceWeight) {
      maxSourceWeight = weight;
    }
    if (source.isPrimary === true) {
      hasPrimarySource = true;
    }
  }

  return {
    maxSourceWeight: Number.isFinite(maxSourceWeight) ? maxSourceWeight : 100,
    hasPrimarySource,
  };
}

function toCandidateItem(item: PublicItemRow): EventCandidateItem {
  return {
    id: item.id,
    parentItemId: item.parentItemId,
    title: getDisplayTitle(item.originalTitle, item.translatedTitle),
    summary: getItemSummary(item),
    sourceName: item.source.name,
    author: item.author ?? null,
    originalUrl: item.originalUrl,
    publishedAt: item.publishedAt,
    publishedAtKnown: item.publishedAtKnown,
    createdAt: item.createdAt,
    qualityScore: item.qualityScore,
  };
}

function buildSearchText(input: {
  title: string;
  summary: string;
  eventType: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  sources: EventCandidateSource[];
  entities: EventCandidateEntity[];
}) {
  return [
    input.title,
    input.summary,
    input.eventType,
    input.eventSubject,
    input.eventAction,
    input.eventObject,
    ...input.sources.map((source) => source.name),
    ...input.entities.flatMap((entity) => [entity.name, entity.normalized]),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function normalizeGroupIds(groupIds: string[] | undefined) {
  return [...new Set((groupIds ?? []).filter(Boolean))];
}

function buildSourceFilter(groupIds: string[] = []) {
  return {
    source: {
      is: {
        enabled: true,
        ...(groupIds.length > 0 ? { groupId: { in: groupIds } } : {}),
      },
    },
  };
}

async function listDailyPublicItems(range: EventBriefingDateRange, options: ListEventBriefingCandidateOptions = {}) {
  const groupIds = normalizeGroupIds(options.groupIds);
  return prisma.item.findMany({
    where: {
      OR: [
        { publishedAtKnown: true, publishedAt: { gte: range.start, lt: range.end } },
        { publishedAtKnown: false, createdAt: { gte: range.start, lt: range.end } },
      ],
      status: "processed",
      moderationStatus: { in: [...DISPLAYABLE_MODERATION_STATUSES] },
      isAggregation: false,
      ...buildSourceFilter(groupIds),
      AND: [
        {
          OR: [
            { clusterId: null },
            { cluster: { is: { status: "active" } } },
          ],
        },
      ],
    },
    select: {
      id: true,
      parentItemId: true,
      clusterId: true,
      originalUrl: true,
      originalTitle: true,
      translatedTitle: true,
      author: true,
      rssExcerpt: true,
      rssContent: true,
      fullText: true,
      summaryText: true,
      qualityScore: true,
      createdAt: true,
      publishedAt: true,
      publishedAtKnown: true,
      eventType: true,
      eventSubject: true,
      eventAction: true,
      eventObject: true,
      eventDate: true,
      source: {
        select: {
          id: true,
          name: true,
          groupId: true,
          weight: true,
          isPrimary: true,
        },
      },
      parent: {
        select: {
          clusterId: true,
        },
      },
      aggregationSplitParents: {
        select: {
          parent: {
            select: {
              clusterId: true,
            },
          },
        },
      },
      entities: {
        select: {
          entity: {
            select: {
              name: true,
              normalized: true,
            },
          },
        },
      },
      cluster: {
        select: {
          id: true,
          title: true,
          summary: true,
          score: true,
          eventType: true,
          eventSubject: true,
          eventAction: true,
          eventObject: true,
          eventDate: true,
          displayItemCount: true,
          displaySourceCount: true,
          displayAverageScore: true,
          displayQualityScore: true,
          earliestCreatedAt: true,
          latestCreatedAt: true,
          latestPublishedAt: true,
          feedEntitiesJson: true,
          createdAt: true,
        },
      },
    },
    orderBy: [{ qualityScore: "desc" }, { createdAt: "desc" }],
  });
}

async function listClusterPublicMembers(clusterIds: string[], range: EventBriefingDateRange, options: ListEventBriefingCandidateOptions = {}) {
  if (clusterIds.length === 0) {
    return [];
  }

  const groupIds = normalizeGroupIds(options.groupIds);

  return prisma.item.findMany({
    where: {
      clusterId: { in: clusterIds },
      OR: [
        { publishedAtKnown: true, publishedAt: { lt: range.end } },
        { publishedAtKnown: false, createdAt: { lt: range.end } },
      ],
      status: "processed",
      moderationStatus: { in: [...DISPLAYABLE_MODERATION_STATUSES] },
      isAggregation: false,
      ...buildSourceFilter(groupIds),
    },
    select: {
      id: true,
      parentItemId: true,
      clusterId: true,
      originalUrl: true,
      originalTitle: true,
      translatedTitle: true,
      author: true,
      rssExcerpt: true,
      rssContent: true,
      fullText: true,
      summaryText: true,
      qualityScore: true,
      createdAt: true,
      publishedAt: true,
      publishedAtKnown: true,
      eventType: true,
      eventSubject: true,
      eventAction: true,
      eventObject: true,
      eventDate: true,
      source: {
        select: {
          id: true,
          name: true,
          groupId: true,
          weight: true,
          isPrimary: true,
        },
      },
      parent: {
        select: {
          clusterId: true,
        },
      },
      aggregationSplitParents: {
        select: {
          parent: {
            select: {
              clusterId: true,
            },
          },
        },
      },
      entities: {
        select: {
          entity: {
            select: {
              name: true,
              normalized: true,
            },
          },
        },
      },
      cluster: {
        select: {
          id: true,
          title: true,
          summary: true,
          score: true,
          eventType: true,
          eventSubject: true,
          eventAction: true,
          eventObject: true,
          eventDate: true,
          displayItemCount: true,
          displaySourceCount: true,
          displayAverageScore: true,
          displayQualityScore: true,
          earliestCreatedAt: true,
          latestCreatedAt: true,
          latestPublishedAt: true,
          feedEntitiesJson: true,
          createdAt: true,
        },
      },
    },
    orderBy: [{ qualityScore: "desc" }, { createdAt: "desc" }],
  });
}

const emptySummary = getDisplaySummary(null, null, null);

function hasRepresentativeContent(item: PublicItemRow) {
  if (!stripHtmlTags(getDisplayTitle(item.originalTitle, item.translatedTitle))) return false;
  if ([item.summaryText, item.rssExcerpt].some((value) => getDisplaySummary(value, null, null) !== emptySummary)) {
    return true;
  }
  // 正文可能超过展示摘要的长度上限。
  return [item.fullText, item.rssContent].some((value) => {
    const text = stripHtmlTags(value);
    return text.length > MAX_ITEM_SUMMARY_CHARS || getDisplaySummary(text, null, null) !== emptySummary;
  });
}

function pickRepresentative(items: PublicItemRow[]) {
  const ranked = [...items].sort((left, right) => {
    if (right.qualityScore !== left.qualityScore) {
      return right.qualityScore - left.qualityScore;
    }
    return effectiveTime(right).getTime() - effectiveTime(left).getTime()
      || left.id.localeCompare(right.id);
  });
  const first = ranked[0]!;
  if (ranked[1]?.qualityScore !== first.qualityScore) return first;

  // 聚类主体和其他当日稿件只能排除冲突，不能替候选稿补全缺失的主体。
  const subjects = new Set([first.cluster?.eventSubject, ...items.map((item) => item.eventSubject)]
    .filter((value) => value?.trim())
    .map((value) => normalizeEntityName(value ?? "")?.normalized));
  if (subjects.size !== 1 || subjects.has(undefined)) return first;

  return ranked.find((item) =>
    item.qualityScore === first.qualityScore
    && item.source.isPrimary
    && subjects.has(normalizeEntityName(item.eventSubject ?? "")?.normalized)
    && subjects.has(normalizeEntityName(item.source.name)?.normalized)
    && hasRepresentativeContent(item)
  ) ?? first;
}

function effectiveTime(item: PublicItemRow) {
  return item.publishedAtKnown ? item.publishedAt : item.createdAt;
}

function isInRange(item: PublicItemRow, range: EventBriefingDateRange) {
  const time = effectiveTime(item).getTime();
  return time >= range.start.getTime() && time < range.end.getTime();
}

function buildClusterCandidate(
  clusterId: string,
  dailyItems: PublicItemRow[],
  allMembers: PublicItemRow[],
  range: EventBriefingDateRange,
): EventBriefingCandidate | null {
  allMembers = allMembers.filter((item) => effectiveTime(item) < range.end);
  dailyItems = dailyItems.filter((item) => isInRange(item, range));
  if (!dailyItems.length) return null;
  const representative = pickRepresentative(dailyItems);
  const cluster = representative.cluster;

  if (!cluster) {
    return null;
  }

  if (allMembers.length <= 1) {
    return buildSingleCandidate(representative);
  }

  const sources = uniqueBy(
    allMembers.map((item) => ({
      id: item.source.id,
      name: item.source.name,
      groupId: item.source.groupId,
      weight: item.source.weight,
      isPrimary: item.source.isPrimary,
    })),
    (source) => source.id,
  );
  const { maxSourceWeight, hasPrimarySource } = summarizeCandidateSources(sources);
  const dailySources = uniqueBy(
    dailyItems.map((item) => ({
      id: item.source.id,
      name: item.source.name,
      groupId: item.source.groupId,
    })),
    (source) => source.id,
  );
  const entities = uniqueBy(
    allMembers.flatMap(entitiesFromItem),
    (entity) => entity.normalized.toLowerCase(),
  );
  const latestCreatedAt = allMembers.reduce(
    (latest, item) => item.createdAt.getTime() > latest.getTime() ? item.createdAt : latest,
    representative.createdAt,
  );
  const latestPublishedAt = allMembers.reduce(
    (latest, item) => item.publishedAt.getTime() > latest.getTime() ? item.publishedAt : latest,
    representative.publishedAt,
  );
  const earliestCreatedAt = allMembers.reduce(
    (earliest, item) => item.createdAt.getTime() < earliest.getTime() ? item.createdAt : earliest,
    representative.createdAt,
  );
  const title = getDisplayTitle(representative.originalTitle, representative.translatedTitle);
  const summary = getItemSummary(representative);
  const qualityScore = Math.round(allMembers.reduce((sum, item) => sum + item.qualityScore, 0) / allMembers.length);
  const sourceCount = sources.length;
  const itemCount = allMembers.length;
  const items = [...allMembers].sort((left, right) =>
    effectiveTime(right).getTime() - effectiveTime(left).getTime() || right.id.localeCompare(left.id),
  ).map(toCandidateItem);

  return {
    id: clusterId,
    type: "cluster",
    title,
    summary,
    qualityScore,
    sourceCount,
    itemCount,
    newItemCountOnDate: dailyItems.length,
    newSourceCountOnDate: dailySources.length,
    latestCreatedAt,
    latestPublishedAt,
    earliestCreatedAt,
    representativeUrl: representative.originalUrl,
    eventType: representative.eventType,
    eventSubject: representative.eventSubject,
    eventAction: representative.eventAction,
    eventObject: representative.eventObject,
    eventDate: representative.eventDate,
    isFollowUp: allMembers.some((item) => effectiveTime(item) < range.start),
    maxSourceWeight,
    hasPrimarySource,
    entities,
    sources,
    items,
    searchText: buildSearchText({
      title,
      summary,
      eventType: representative.eventType,
      eventSubject: representative.eventSubject,
      eventAction: representative.eventAction,
      eventObject: representative.eventObject,
      sources,
      entities,
    }),
  };
}

function buildSingleCandidate(item: PublicItemRow): EventBriefingCandidate {
  const entities = uniqueBy(entitiesFromItem(item), (entity) => entity.normalized.toLowerCase());
  const sources = [{
    id: item.source.id,
    name: item.source.name,
    groupId: item.source.groupId,
    weight: item.source.weight,
    isPrimary: item.source.isPrimary,
  }];
  const { maxSourceWeight, hasPrimarySource } = summarizeCandidateSources(sources);
  const title = getDisplayTitle(item.originalTitle, item.translatedTitle);
  const summary = getItemSummary(item);

  return {
    id: item.id,
    type: "single",
    title,
    summary,
    qualityScore: item.qualityScore,
    sourceCount: 1,
    itemCount: 1,
    newItemCountOnDate: 1,
    newSourceCountOnDate: 1,
    latestCreatedAt: item.createdAt,
    latestPublishedAt: item.publishedAt,
    earliestCreatedAt: item.createdAt,
    representativeUrl: item.originalUrl,
    eventType: item.eventType,
    eventSubject: item.eventSubject,
    eventAction: item.eventAction,
    eventObject: item.eventObject,
    eventDate: item.eventDate,
    isFollowUp: false,
    maxSourceWeight,
    hasPrimarySource,
    entities,
    sources,
    items: [toCandidateItem(item)],
    searchText: buildSearchText({
      title,
      summary,
      eventType: item.eventType,
      eventSubject: item.eventSubject,
      eventAction: item.eventAction,
      eventObject: item.eventObject,
      sources,
      entities,
    }),
  };
}

function getAggregationParentClusterIds(item: PublicItemRow) {
  return [
    item.parent?.clusterId,
    ...item.aggregationSplitParents.map((link) => link.parent.clusterId),
  ].filter((clusterId): clusterId is string => Boolean(clusterId));
}

function matchesEventBriefingTag(candidate: EventBriefingCandidate, tag: EventBriefingTag | undefined) {
  if (!tag || tag === "all") {
    return true;
  }

  return tag === "follow_up" ? candidate.isFollowUp : !candidate.isFollowUp;
}

export async function listEventBriefingCandidates(
  range: EventBriefingDateRange,
  options: ListEventBriefingCandidateOptions = {},
) {
  const dailyItems = await listDailyPublicItems(range, options);
  const clusterIds = uniqueBy(
    dailyItems
      .map((item) => item.clusterId)
      .filter((clusterId): clusterId is string => Boolean(clusterId)),
    (clusterId) => clusterId,
  );
  const clusterMembers = await listClusterPublicMembers(clusterIds, range, options);
  const dailyItemsByClusterId = new Map<string, PublicItemRow[]>();
  const clusterMembersByClusterId = new Map<string, PublicItemRow[]>();

  for (const item of dailyItems) {
    if (!item.clusterId) {
      continue;
    }
    dailyItemsByClusterId.set(item.clusterId, [...(dailyItemsByClusterId.get(item.clusterId) ?? []), item]);
  }

  for (const item of clusterMembers) {
    if (!item.clusterId) {
      continue;
    }
    clusterMembersByClusterId.set(item.clusterId, [...(clusterMembersByClusterId.get(item.clusterId) ?? []), item]);
  }

  const clusterCandidates = clusterIds
    .map((clusterId) => buildClusterCandidate(
      clusterId,
      dailyItemsByClusterId.get(clusterId) ?? [],
      clusterMembersByClusterId.get(clusterId) ?? [],
      range,
    ))
    .filter((candidate): candidate is EventBriefingCandidate => Boolean(candidate))
    .filter((candidate) => matchesEventBriefingTag(candidate, options.tag));
  const visibleClusterIds = new Set(
    clusterCandidates
      .filter((candidate) => candidate.type === "cluster")
      .map((candidate) => candidate.id),
  );
  const clusteredItemIds = new Set(
    clusterCandidates
      .filter((candidate) => candidate.type === "cluster")
      .flatMap((candidate) => candidate.items.map((item) => item.id)),
  );
  const singleCandidates = dailyItems
    .filter((item) => {
      if (item.clusterId || clusteredItemIds.has(item.id)) {
        return false;
      }

      return !getAggregationParentClusterIds(item).some((clusterId) => visibleClusterIds.has(clusterId));
    })
    .map(buildSingleCandidate)
    .filter((candidate) => matchesEventBriefingTag(candidate, options.tag));

  return {
    candidates: [...clusterCandidates, ...singleCandidates],
  };
}

export async function listItemOriginalUrlsByIds(itemIds: string[]): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(itemIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const rows = await prisma.item.findMany({
    where: {
      id: { in: uniqueIds },
    },
    select: {
      id: true,
      originalUrl: true,
    },
  });

  return new Map(rows.map((row) => [row.id, row.originalUrl]));
}
