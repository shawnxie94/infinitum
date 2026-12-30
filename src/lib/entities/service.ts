import { Prisma } from "@prisma/client";

import { CLUSTER_LOOKBACK_MS } from "@/config/constants";
import { prisma } from "@/lib/db";
import { resetMentionResolverCache } from "@/lib/entities/mention-resolution";
import type { AiProvider } from "@/lib/ai/provider-types";
import { refreshClusterFeedStatsSafely } from "@/lib/clusters/feed-stats";
import { invalidateDailyReportCache } from "@/lib/daily-report/cache";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { invalidateFeedCache } from "@/lib/feed/cache";
import {
  extractEventEntityNames,
  normalizeItemEntities,
  normalizeEntityName,
  type EventEntitySource,
  type NormalizedEntity,
} from "@/lib/entities/normalization";
import {
  calculateEntitySimilarity,
  compactEntitySimilarityText,
  normalizeEntitySimilarityText,
  sortedEntitySimilarityTokenKey,
  tokenizeEntitySimilarityText,
  type EntitySimilarityReason,
} from "@/lib/entities/similarity";

type PrismaTransaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const DEFAULT_ENTITY_PAGE_SIZE = 30;
const MAX_ENTITY_PAGE_SIZE = 100;
const DEFAULT_ENTITY_SUGGESTION_LIMIT = 30;
const MAX_ENTITY_SUGGESTION_LIMIT = 100;
const AUTO_CANONICAL_CONFIDENCE_THRESHOLD = 0.98;
const SUGGESTION_CONFIDENCE_THRESHOLD = 0.82;
const ENTITY_SUGGESTION_CANDIDATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ENTITY_SUGGESTION_CANDIDATE_CREATE_BATCH_SIZE = 500;
const MAX_ENTITY_SUGGESTION_CANDIDATE_PAIRS = 20_000;
const MAX_ENTITY_SUGGESTION_TOKEN_BUCKET_SIZE = 200;
const MAX_ENTITY_SUGGESTION_EDIT_BUCKET_SIZE = 80;

export type AdminEntityAlias = {
  id: string;
  aliasName: string;
  aliasNormalized: string;
  createdBy: string;
  createdAt: string;
};

export type AdminEntity = {
  id: string;
  name: string;
  normalized: string;
  itemCount: number;
  aliasCount: number;
  aliases: AdminEntityAlias[];
  createdAt: string;
  updatedAt: string;
};

export type AdminEntityList = {
  entities: AdminEntity[];
  totalCount: number;
  page: number;
  pageSize: number;
};

export type AdminEntitySort = "usage_desc" | "updated_desc" | "name_asc" | "alias_desc";

export type AdminEntitySuggestion = {
  id: string;
  sourceEntity: Pick<AdminEntity, "id" | "name" | "normalized" | "itemCount" | "aliasCount">;
  targetEntity: Pick<AdminEntity, "id" | "name" | "normalized" | "itemCount" | "aliasCount">;
  confidence: number;
  reasons: string[];
  affectedItemCount: number;
};

export type AdminEntitySuggestionList = {
  suggestions: AdminEntitySuggestion[];
  totalCount: number;
  page: number;
  pageSize: number;
};

export type AdminEntitySuggestionSort = "confidence_desc" | "affected_desc";

export type EntitySuggestionPrecomputeResult = {
  entityCount: number;
  scannedPairs: number;
  candidateCount: number;
  storedCandidates: number;
  durationMs: number;
};

type EntityCandidate = {
  id: string;
  name: string;
  normalized: string;
  createdAt: Date;
  updatedAt: Date;
  aliases?: Array<{
    aliasName: string;
    aliasNormalized: string;
  }>;
  _count: {
    items: number;
    aliases: number;
  };
};

type EntitySuggestionCandidatePair = {
  left: EntityCandidate;
  right: EntityCandidate;
};

type EntitySuggestionDraft = {
  sourceEntity: EntityCandidate;
  targetEntity: EntityCandidate;
  baseConfidence: number;
  reason: EntitySimilarityReason;
};

export type EntitySuggestionCandidateRecord = {
  pairKey: string;
  sourceEntityId: string;
  targetEntityId: string;
  sourceEntityNormalized: string;
  targetEntityNormalized: string;
  confidence: number;
  affectedItemCount: number;
  sharedItemCount: number;
  reason: EntitySimilarityReason;
  status: string;
  expiresAt: Date;
};

function normalizePage(value: number | null | undefined) {
  return Number.isInteger(value) && value && value > 0 ? value : 1;
}

function normalizePageSize(value: number | null | undefined) {
  if (!Number.isInteger(value) || !value || value <= 0) {
    return DEFAULT_ENTITY_PAGE_SIZE;
  }

  return Math.min(value, MAX_ENTITY_PAGE_SIZE);
}

function serializeAdminEntity(entity: {
  id: string;
  name: string;
  normalized: string;
  createdAt: Date;
  updatedAt: Date;
  aliases: Array<{
    id: string;
    aliasName: string;
    aliasNormalized: string;
    createdBy: string;
    createdAt: Date;
  }>;
  _count: {
    items: number;
    aliases: number;
  };
}): AdminEntity {
  return {
    id: entity.id,
    name: entity.name,
    normalized: entity.normalized,
    itemCount: entity._count.items,
    aliasCount: entity._count.aliases,
    aliases: entity.aliases.map((alias) => ({
      id: alias.id,
      aliasName: alias.aliasName,
      aliasNormalized: alias.aliasNormalized,
      createdBy: alias.createdBy,
      createdAt: alias.createdAt.toISOString(),
    })),
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function normalizeSuggestionLimit(value: number | null | undefined) {
  if (!Number.isInteger(value) || !value || value <= 0) {
    return DEFAULT_ENTITY_SUGGESTION_LIMIT;
  }

  return Math.min(value, MAX_ENTITY_SUGGESTION_LIMIT);
}

function normalizeSuggestionSort(value: string | null | undefined): AdminEntitySuggestionSort {
  return value === "affected_desc" ? "affected_desc" : "confidence_desc";
}

function serializeEntitySummary(entity: EntityCandidate): AdminEntitySuggestion["sourceEntity"] {
  return {
    id: entity.id,
    name: entity.name,
    normalized: entity.normalized,
    itemCount: entity._count.items,
    aliasCount: entity._count.aliases,
  };
}

function getSimilarityReasonLabel(reason: EntitySimilarityReason) {
  switch (reason) {
    case "compact_match":
      return "空格差异，高置信重复";
    case "punctuation_match":
      return "标点差异，高置信重复";
    case "singular_match":
      return "英文单复数或词序差异";
    case "token_overlap":
      return "关键词包含关系，谨慎合并";
    case "edit_distance":
      return "拼写距离接近";
    case "auto_alias_vote":
      return "同聚类共现的 AI 复核候选";
    case "auto_alias_scan":
      return "名称相似，AI 复核通过（无共现证据）";
    default:
      return "实体表达接近";
  }
}

function compareCanonicalPreference(left: EntityCandidate, right: EntityCandidate) {
  if (left._count.items !== right._count.items) {
    return right._count.items - left._count.items;
  }

  if (left._count.aliases !== right._count.aliases) {
    return right._count.aliases - left._count.aliases;
  }

  if (left.name.length !== right.name.length) {
    return left.name.length - right.name.length;
  }

  return left.createdAt.getTime() - right.createdAt.getTime();
}

function resolveSuggestionDirection(left: EntityCandidate, right: EntityCandidate) {
  const [targetEntity, sourceEntity] = [left, right].sort(compareCanonicalPreference);

  return { sourceEntity, targetEntity };
}

type AutoAliasDirection = {
  sourceEntity: EntityCandidate;
  targetEntity: EntityCandidate;
  canonicalNameMatched: boolean;
};

function resolveAutoAliasDirection(
  left: EntityCandidate,
  right: EntityCandidate,
  canonicalName: string | null,
): AutoAliasDirection {
  const fallback = resolveSuggestionDirection(left, right);
  const canonicalText = canonicalName?.trim() ?? "";
  if (!canonicalText) {
    return { ...fallback, canonicalNameMatched: true };
  }

  const normalizedCanonical = normalizeEntityName(canonicalText)?.normalized;
  if (!normalizedCanonical) {
    return { ...fallback, canonicalNameMatched: false };
  }

  const targetEntity = [left, right].find((entity) => entity.normalized === normalizedCanonical);
  if (!targetEntity) {
    return { ...fallback, canonicalNameMatched: false };
  }

  return {
    targetEntity,
    sourceEntity: targetEntity.id === left.id ? right : left,
    canonicalNameMatched: true,
  };
}

function getComparableEntityTexts(entity: EntityCandidate) {
  return [
    entity.name,
    entity.normalized,
    ...((entity.aliases ?? []).flatMap((alias) => [alias.aliasName, alias.aliasNormalized])),
  ].filter((value, index, values) => value && values.indexOf(value) === index);
}

function entityMatchesSuggestionSearch(entity: EntityCandidate, search: string) {
  if (!search) {
    return true;
  }

  return getComparableEntityTexts(entity).some((value) => normalizeEntitySimilarityText(value).includes(search));
}

function addEntityToIndex(index: Map<string, EntityCandidate[]>, key: string, entity: EntityCandidate) {
  if (!key) {
    return;
  }

  const entities = index.get(key) ?? [];
  if (!entities.some((existingEntity) => existingEntity.id === entity.id)) {
    entities.push(entity);
    index.set(key, entities);
  }
}

function addCandidatePair(
  pairs: EntitySuggestionCandidatePair[],
  seenPairIds: Set<string>,
  left: EntityCandidate,
  right: EntityCandidate,
  matchedEntityIds: Set<string> | null,
) {
  if (left.id === right.id || pairs.length >= MAX_ENTITY_SUGGESTION_CANDIDATE_PAIRS) {
    return;
  }

  if (matchedEntityIds && !matchedEntityIds.has(left.id) && !matchedEntityIds.has(right.id)) {
    return;
  }

  const pairId = left.id < right.id ? `${left.id}:${right.id}` : `${right.id}:${left.id}`;
  if (seenPairIds.has(pairId)) {
    return;
  }

  seenPairIds.add(pairId);
  pairs.push({ left, right });
}

function addPairsFromBucket(
  pairs: EntitySuggestionCandidatePair[],
  seenPairIds: Set<string>,
  bucket: EntityCandidate[],
  matchedEntityIds: Set<string> | null,
  maxBucketSize: number,
) {
  if (bucket.length < 2 || bucket.length > maxBucketSize) {
    return;
  }

  for (let leftIndex = 0; leftIndex < bucket.length; leftIndex += 1) {
    const left = bucket[leftIndex];
    if (!left) {
      continue;
    }

    for (let rightIndex = leftIndex + 1; rightIndex < bucket.length; rightIndex += 1) {
      const right = bucket[rightIndex];
      if (!right) {
        continue;
      }

      addCandidatePair(pairs, seenPairIds, left, right, matchedEntityIds);
      if (pairs.length >= MAX_ENTITY_SUGGESTION_CANDIDATE_PAIRS) {
        return;
      }
    }
  }
}

function buildEntitySuggestionCandidatePairs(entities: EntityCandidate[], search: string) {
  const exactIndexes = new Map<string, EntityCandidate[]>();
  const tokenIndexes = new Map<string, EntityCandidate[]>();
  const editIndexes = new Map<string, EntityCandidate[]>();
  const matchedEntityIds = search
    ? new Set(entities.filter((entity) => entityMatchesSuggestionSearch(entity, search)).map((entity) => entity.id))
    : null;

  if (matchedEntityIds && matchedEntityIds.size === 0) {
    return [];
  }

  for (const entity of entities) {
    for (const text of getComparableEntityTexts(entity)) {
      const compact = compactEntitySimilarityText(text);
      const sortedTokenKey = sortedEntitySimilarityTokenKey(text);
      const tokens = tokenizeEntitySimilarityText(text);

      addEntityToIndex(exactIndexes, `compact:${compact}`, entity);
      addEntityToIndex(exactIndexes, `sorted:${sortedTokenKey}`, entity);

      for (const token of tokens) {
        if (token.length >= 2) {
          addEntityToIndex(tokenIndexes, `token:${token}`, entity);
        }
      }

      if (compact.length >= 5) {
        addEntityToIndex(editIndexes, `edit:${compact.slice(0, 3)}:${Math.floor(compact.length / 2)}`, entity);
      }
    }
  }

  const pairs: EntitySuggestionCandidatePair[] = [];
  const seenPairIds = new Set<string>();

  for (const bucket of exactIndexes.values()) {
    addPairsFromBucket(
      pairs,
      seenPairIds,
      bucket,
      matchedEntityIds,
      Number.MAX_SAFE_INTEGER,
    );
  }

  for (const bucket of tokenIndexes.values()) {
    addPairsFromBucket(
      pairs,
      seenPairIds,
      bucket,
      matchedEntityIds,
      MAX_ENTITY_SUGGESTION_TOKEN_BUCKET_SIZE,
    );
  }

  for (const bucket of editIndexes.values()) {
    addPairsFromBucket(
      pairs,
      seenPairIds,
      bucket,
      matchedEntityIds,
      MAX_ENTITY_SUGGESTION_EDIT_BUCKET_SIZE,
    );
  }

  return pairs;
}

function buildSuggestionId(sourceEntity: EntityCandidate, targetEntity: EntityCandidate) {
  return `${sourceEntity.id}:${targetEntity.id}`;
}

function getSuggestionConfidence(baseConfidence: number) {
  return baseConfidence;
}

type PreparedAutoCanonicalAlias = {
  targetNormalized: string;
  aliasName: string;
  aliasNormalized: string;
};

export type PreparedEntityReplacement = {
  entities: NormalizedEntity[];
  autoCanonicalAliases: PreparedAutoCanonicalAlias[];
};

export type PreparedEntityAssignment = {
  itemId: string;
  replacement: PreparedEntityReplacement;
};

export type ItemEntitySource = EventEntitySource;

export function getItemEntityNamesFromEvent(input: ItemEntitySource | null | undefined) {
  return extractEventEntityNames(input).map((entity) => entity.name);
}

export function normalizeItemEntityNames(input: unknown) {
  return normalizeItemEntities(input).map((entity) => entity.name);
}

function findBestCanonicalEntity(entity: NormalizedEntity, candidates: EntityCandidate[]) {
  return candidates
    .map((candidate) => {
      const entitySimilarity = calculateEntitySimilarity(entity.name, candidate.name)
        ?? calculateEntitySimilarity(entity.normalized, candidate.normalized);
      const aliasSimilarity = candidate.aliases
        ?.map((alias) => calculateEntitySimilarity(entity.name, alias.aliasName)
          ?? calculateEntitySimilarity(entity.normalized, alias.aliasNormalized))
        .filter((similarity): similarity is NonNullable<typeof similarity> => Boolean(similarity))
        .sort((left, right) => right.confidence - left.confidence)[0];
      const similarity = [entitySimilarity, aliasSimilarity]
        .filter((value): value is NonNullable<typeof value> => Boolean(value))
        .sort((left, right) => right.confidence - left.confidence)[0];

      return similarity ? { candidate, similarity } : null;
    })
    .filter((match): match is NonNullable<typeof match> => Boolean(match))
    .sort((left, right) => {
      if (left.similarity.confidence !== right.similarity.confidence) {
        return right.similarity.confidence - left.similarity.confidence;
      }

      return compareCanonicalPreference(left.candidate, right.candidate);
    })[0];
}

/**
 * Resolve exact, alias, and fuzzy canonical entities before opening a write
 * transaction. Virtual candidates preserve the old sequential behavior where
 * later items in one aggregation batch can match entities introduced earlier in
 * the same batch.
 */
export async function prepareEntityReplacements(
  entitiesInputs: unknown[],
): Promise<PreparedEntityReplacement[]> {
  const normalizedInputs = entitiesInputs.map(normalizeItemEntities);
  const normalizedKeys = Array.from(new Set(
    normalizedInputs.flatMap((entities) => entities.map((entity) => entity.normalized)),
  ));

  if (normalizedKeys.length === 0) {
    return normalizedInputs.map(() => ({ entities: [], autoCanonicalAliases: [] }));
  }

  const [aliases, exactEntities] = await Promise.all([
    prisma.entityAlias.findMany({
      where: { aliasNormalized: { in: normalizedKeys } },
      include: { entity: true },
    }),
    prisma.entity.findMany({
      where: { normalized: { in: normalizedKeys } },
    }),
  ]);
  const entityByNormalized = new Map(aliases.map((alias) => [alias.aliasNormalized, alias.entity]));
  const exactEntityByNormalized = new Map(exactEntities.map((entity) => [entity.normalized, entity]));
  const hasUnresolvedEntities = normalizedKeys.some(
    (normalized) => !entityByNormalized.has(normalized) && !exactEntityByNormalized.has(normalized),
  );
  const fuzzyCandidates: EntityCandidate[] = hasUnresolvedEntities
    ? await prisma.entity.findMany({
        include: {
          aliases: {
            select: {
              aliasName: true,
              aliasNormalized: true,
            },
          },
          _count: {
            select: {
              items: true,
              aliases: true,
            },
          },
        },
      })
    : [];
  const candidateByNormalized = new Map(
    fuzzyCandidates.map((candidate) => [candidate.normalized, candidate]),
  );
  const resolvedEntityByNormalized = new Map<string, NormalizedEntity>();
  const autoAliasByNormalized = new Map<string, PreparedAutoCanonicalAlias>();
  let virtualCandidateIndex = 0;

  return normalizedInputs.map((entities) => {
    const seen = new Set<string>();
    const canonicalEntities: NormalizedEntity[] = [];
    const autoCanonicalAliases: PreparedAutoCanonicalAlias[] = [];

    for (const entity of entities) {
      let nextEntity = resolvedEntityByNormalized.get(entity.normalized);
      let autoAlias = autoAliasByNormalized.get(entity.normalized);

      if (!nextEntity) {
        const canonicalEntity = entityByNormalized.get(entity.normalized);
        const exactEntity = exactEntityByNormalized.get(entity.normalized);
        nextEntity = canonicalEntity
          ? { name: canonicalEntity.name, normalized: canonicalEntity.normalized }
          : exactEntity
            ? { name: exactEntity.name, normalized: exactEntity.normalized }
            : entity;

        if (!canonicalEntity && !exactEntity && fuzzyCandidates.length > 0) {
          const bestMatch = findBestCanonicalEntity(entity, fuzzyCandidates);
          if (bestMatch && bestMatch.similarity.confidence >= AUTO_CANONICAL_CONFIDENCE_THRESHOLD) {
            nextEntity = {
              name: bestMatch.candidate.name,
              normalized: bestMatch.candidate.normalized,
            };
            autoAlias = {
              targetNormalized: bestMatch.candidate.normalized,
              aliasName: entity.name,
              aliasNormalized: entity.normalized,
            };
            autoAliasByNormalized.set(entity.normalized, autoAlias);
          }
        }

        if (nextEntity.normalized === entity.normalized && !candidateByNormalized.has(entity.normalized)) {
          const virtualCandidate: EntityCandidate = {
            id: `batch:${virtualCandidateIndex}`,
            name: entity.name,
            normalized: entity.normalized,
            createdAt: new Date(virtualCandidateIndex),
            updatedAt: new Date(virtualCandidateIndex),
            aliases: [],
            _count: { items: 0, aliases: 0 },
          };
          virtualCandidateIndex += 1;
          fuzzyCandidates.push(virtualCandidate);
          candidateByNormalized.set(entity.normalized, virtualCandidate);
        }

        resolvedEntityByNormalized.set(entity.normalized, nextEntity);
      }

      if (autoAlias) {
        autoCanonicalAliases.push(autoAlias);
      }
      if (!seen.has(nextEntity.normalized)) {
        seen.add(nextEntity.normalized);
        canonicalEntities.push(nextEntity);
        const candidate = candidateByNormalized.get(nextEntity.normalized);
        if (candidate) {
          candidate._count.items += 1;
        }
      }
    }

    return { entities: canonicalEntities, autoCanonicalAliases };
  });
}

function setsAreEqual(left: Set<string>, right: Set<string>) {
  return left.size === right.size && Array.from(left).every((value) => right.has(value));
}

/**
 * Apply one or more prepared replacements with bounded transaction work:
 * canonical entity upserts, safe alias writes, one current-state read, and at
 * most one batched delete/create pair for changed item relations.
 */
export async function replacePreparedItemEntitiesInTransaction(
  tx: PrismaTransaction,
  assignments: PreparedEntityAssignment[],
) {
  const replacementByItemId = new Map(
    assignments.map((assignment) => [assignment.itemId, assignment.replacement]),
  );
  const entitiesByNormalized = new Map<string, NormalizedEntity>();
  const aliasesByNormalized = new Map<string, PreparedAutoCanonicalAlias>();

  for (const replacement of replacementByItemId.values()) {
    for (const entity of replacement.entities) {
      entitiesByNormalized.set(entity.normalized, entity);
    }
    for (const alias of replacement.autoCanonicalAliases) {
      aliasesByNormalized.set(alias.aliasNormalized, alias);
    }
  }

  const entityIdByNormalized = new Map<string, string>();
  for (const entity of entitiesByNormalized.values()) {
    const storedEntity = await tx.entity.upsert({
      where: { normalized: entity.normalized },
      update: { name: entity.name },
      create: entity,
    });
    entityIdByNormalized.set(storedEntity.normalized, storedEntity.id);
  }

  const aliasesToCheck = Array.from(aliasesByNormalized.values()).filter(
    (alias) => alias.aliasNormalized !== alias.targetNormalized,
  );
  if (aliasesToCheck.length > 0) {
    const aliasKeys = aliasesToCheck.map((alias) => alias.aliasNormalized);
    const conflictingEntities = await tx.entity.findMany({
      where: { normalized: { in: aliasKeys } },
      select: { normalized: true },
    });
    const blockedAliases = new Set(conflictingEntities.map((entity) => entity.normalized));
    const aliasData = aliasesToCheck.flatMap((alias) => {
      const entityId = entityIdByNormalized.get(alias.targetNormalized);
      if (!entityId || blockedAliases.has(alias.aliasNormalized)) {
        return [];
      }

      return [{
        entityId,
        aliasName: alias.aliasName,
        aliasNormalized: alias.aliasNormalized,
        createdBy: "system:auto-canonical",
      }];
    });
    for (const alias of aliasData) {
      // A concurrent item transaction may insert this normalized alias after the
      // conflict precheck. Empty update preserves the first mapping without P2002.
      await tx.entityAlias.upsert({
        where: { aliasNormalized: alias.aliasNormalized },
        create: alias,
        update: {},
      });
    }
  }

  const itemIds = Array.from(replacementByItemId.keys());
  if (itemIds.length === 0) {
    return 0;
  }
  const currentRelations = await tx.itemEntity.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, entityId: true },
  });
  const currentEntityIdsByItemId = new Map<string, Set<string>>();
  for (const relation of currentRelations) {
    const entityIds = currentEntityIdsByItemId.get(relation.itemId) ?? new Set<string>();
    entityIds.add(relation.entityId);
    currentEntityIdsByItemId.set(relation.itemId, entityIds);
  }
  const desiredEntityIdsByItemId = new Map<string, Set<string>>();
  for (const [itemId, replacement] of replacementByItemId) {
    desiredEntityIdsByItemId.set(itemId, new Set(
      replacement.entities.flatMap((entity) => {
        const entityId = entityIdByNormalized.get(entity.normalized);
        return entityId ? [entityId] : [];
      }),
    ));
  }
  const changedItemIds = itemIds.filter((itemId) => !setsAreEqual(
    currentEntityIdsByItemId.get(itemId) ?? new Set(),
    desiredEntityIdsByItemId.get(itemId) ?? new Set(),
  ));

  if (changedItemIds.length === 0) {
    return 0;
  }

  await tx.itemEntity.deleteMany({
    where: { itemId: { in: changedItemIds } },
  });
  const relationData = changedItemIds.flatMap((itemId) => Array.from(
    desiredEntityIdsByItemId.get(itemId) ?? [],
    (entityId) => ({ itemId, entityId }),
  ));
  if (relationData.length > 0) {
    await tx.itemEntity.createMany({ data: relationData });
  }

  return changedItemIds.length;
}

async function replaceItemEntityRelations(itemId: string, entitiesInput: unknown) {
  const [replacement] = await prepareEntityReplacements([entitiesInput]);
  await prisma.$transaction((tx) => replacePreparedItemEntitiesInTransaction(tx, [{
    itemId,
    replacement: replacement ?? { entities: [], autoCanonicalAliases: [] },
  }]));
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    select: { clusterId: true },
  });
  if (item?.clusterId) {
    await refreshClusterFeedStatsSafely([item.clusterId], "replace item entities");
  }
  invalidateFeedCache();
}

export async function replaceItemEntities(itemId: string, entitiesInput: unknown) {
  return replaceItemEntityRelations(itemId, normalizeItemEntityNames(entitiesInput));
}

export type BackfillItemEntitiesOptions = {
  batchSize?: number;
  dryRun?: boolean;
};

export type BackfillItemEntitiesResult = {
  scannedItems: number;
  changedItems: number;
  affectedClusterCount: number;
  dryRun: boolean;
};

/**
 * Rebuild entity associations from stored event subject/object fields. The
 * operation is idempotent and deliberately uses bounded transactions so it
 * can be resumed safely on a large database.
 */
export async function backfillItemEntities(
  input: BackfillItemEntitiesOptions = {},
): Promise<BackfillItemEntitiesResult> {
  const batchSize = Math.max(1, Math.min(500, Math.floor(input.batchSize ?? 200)));
  const dryRun = input.dryRun === true;
  let lastId: string | undefined;
  let scannedItems = 0;
  let changedItems = 0;
  const affectedClusterIds = new Set<string>();

  while (true) {
    const items = await prisma.item.findMany({
      where: {
        OR: [{ eventSubject: { not: null } }, { eventObject: { not: null } }],
      },
      ...(lastId ? { cursor: { id: lastId }, skip: 1 } : {}),
      take: batchSize,
      orderBy: { id: "asc" },
      select: {
        id: true,
        clusterId: true,
        eventSubject: true,
        eventObject: true,
        entities: {
          select: {
            entity: { select: { name: true } },
          },
        },
      },
    });

    if (items.length === 0) {
      break;
    }

    scannedItems += items.length;
    for (const item of items) {
      if (item.clusterId) {
        affectedClusterIds.add(item.clusterId);
      }
    }

    const entityInputs = items.map((item) => getItemEntityNamesFromEvent(item));
    const replacements = await prepareEntityReplacements(entityInputs);

    if (!dryRun) {
      changedItems += await prisma.$transaction(
        (tx) => replacePreparedItemEntitiesInTransaction(tx, items.map((item, index) => ({
          itemId: item.id,
          replacement: replacements[index] ?? { entities: [], autoCanonicalAliases: [] },
        }))),
        { timeout: 15_000 },
      );
    } else {
      changedItems += items.filter((item, index) => {
        const current = new Set(
          normalizeItemEntities(item.entities.map(({ entity }) => entity.name))
            .map((entity) => entity.normalized),
        );
        const desired = new Set((replacements[index]?.entities ?? []).map((entity) => entity.normalized));
        return desired.size > current.size || [...desired].some((value) => !current.has(value));
      }).length;
    }

    lastId = items[items.length - 1]?.id;
    if (items.length < batchSize) {
      break;
    }
  }

  if (!dryRun && changedItems > 0) {
    const clusterIds = [...affectedClusterIds];
    for (let index = 0; index < clusterIds.length; index += 100) {
      await refreshClusterFeedStatsSafely(clusterIds.slice(index, index + 100), "backfill item entities");
    }
    invalidateFeedCache();
    invalidateEventBriefingCache();
    invalidateDailyReportCache();
  }

  return {
    scannedItems,
    changedItems,
    affectedClusterCount: affectedClusterIds.size,
    dryRun,
  };
}

export async function listAdminEntities(input?: {
  search?: string | null;
  page?: number | null;
  pageSize?: number | null;
  sort?: string | null;
}): Promise<AdminEntityList> {
  const page = normalizePage(input?.page);
  const pageSize = normalizePageSize(input?.pageSize);
  const search = input?.search?.trim() ?? "";
  const sort = normalizeAdminEntitySort(input?.sort);
  const where: Prisma.EntityWhereInput = search
    ? {
        OR: [
          { name: { contains: search } },
          { normalized: { contains: search.toLocaleLowerCase() } },
          { aliases: { some: { aliasName: { contains: search } } } },
          { aliases: { some: { aliasNormalized: { contains: search.toLocaleLowerCase() } } } },
        ],
      }
    : {};

  const [totalCount, entities] = await Promise.all([
    prisma.entity.count({ where }),
    prisma.entity.findMany({
      where,
      include: {
        aliases: {
          orderBy: [{ aliasName: "asc" }],
        },
        _count: {
          select: {
            items: true,
            aliases: true,
          },
        },
      },
      orderBy: getAdminEntityOrderBy(sort),
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const serializedEntities = entities.map(serializeAdminEntity);
  return {
    entities: serializedEntities,
    totalCount,
    page,
    pageSize,
  };
}

function normalizeAdminEntitySort(value: string | null | undefined): AdminEntitySort {
  if (value === "updated_desc" || value === "name_asc" || value === "alias_desc") {
    return value;
  }
  return "usage_desc";
}

function getAdminEntityOrderBy(sort: AdminEntitySort): Prisma.EntityOrderByWithRelationInput[] {
  if (sort === "updated_desc") {
    return [{ updatedAt: "desc" }, { name: "asc" }, { id: "asc" }];
  }
  if (sort === "name_asc") {
    return [{ name: "asc" }, { id: "asc" }];
  }
  if (sort === "alias_desc") {
    return [{ aliases: { _count: "desc" } }, { name: "asc" }, { id: "asc" }];
  }
  return [{ items: { _count: "desc" } }, { name: "asc" }, { id: "asc" }];
}

function getBestEntitySimilarity(left: EntityCandidate, right: EntityCandidate) {
  const values = [
    calculateEntitySimilarity(left.name, right.name),
    calculateEntitySimilarity(left.normalized, right.normalized),
    ...((left.aliases ?? []).flatMap((leftAlias) => [
      calculateEntitySimilarity(leftAlias.aliasName, right.name),
      calculateEntitySimilarity(leftAlias.aliasNormalized, right.normalized),
    ])),
    ...((right.aliases ?? []).flatMap((rightAlias) => [
      calculateEntitySimilarity(left.name, rightAlias.aliasName),
      calculateEntitySimilarity(left.normalized, rightAlias.aliasNormalized),
    ])),
  ].filter((similarity): similarity is NonNullable<typeof similarity> => Boolean(similarity));

  return values.sort((leftSimilarity, rightSimilarity) => rightSimilarity.confidence - leftSimilarity.confidence)[0]
    ?? null;
}

function buildItemEntitySets(itemEntities: Array<{ itemId: string; entityId: string }>) {
  const itemIdsByEntityId = new Map<string, Set<string>>();

  for (const itemEntity of itemEntities) {
    const itemIds = itemIdsByEntityId.get(itemEntity.entityId) ?? new Set<string>();
    itemIds.add(itemEntity.itemId);
    itemIdsByEntityId.set(itemEntity.entityId, itemIds);
  }

  return itemIdsByEntityId;
}

function countSharedItems(left: Set<string> | undefined, right: Set<string> | undefined) {
  if (!left || !right) {
    return 0;
  }

  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let count = 0;

  for (const itemId of smaller) {
    if (larger.has(itemId)) {
      count += 1;
    }
  }

  return count;
}

function buildSuppressedPairKey(sourceEntityNormalized: string, targetEntityNormalized: string) {
  return `${sourceEntityNormalized}\u0000${targetEntityNormalized}`;
}

async function loadSuppressedEntitySuggestionPairs() {
  const suppressedDecisions = await prisma.entitySuggestionDecision.findMany({
    select: {
      sourceEntityNormalized: true,
      targetEntityNormalized: true,
    },
  });

  return new Set(
    suppressedDecisions.map((decision) => buildSuppressedPairKey(
      decision.sourceEntityNormalized,
      decision.targetEntityNormalized,
    )),
  );
}

function buildEntitySuggestionSearchWhere(rawSearch: string, normalizedSearch: string): Prisma.EntityWhereInput {
  return {
    OR: [
      { name: { contains: rawSearch } },
      { normalized: { contains: normalizedSearch } },
      {
        aliases: {
          some: {
            OR: [
              { aliasName: { contains: rawSearch } },
              { aliasNormalized: { contains: normalizedSearch } },
            ],
          },
        },
      },
    ],
  };
}

function serializeEntitySuggestionCandidate(candidate: {
  id: string;
  confidence: number;
  reason: string;
  affectedItemCount: number;
  sharedItemCount: number;
  sourceEntity: EntityCandidate;
  targetEntity: EntityCandidate;
}): AdminEntitySuggestion {
  const reasons = [getSimilarityReasonLabel(candidate.reason as EntitySimilarityReason)];

  if (candidate.sharedItemCount > 0) {
    reasons.push(`同文共现 ${candidate.sharedItemCount} 条，需谨慎确认是否为同一实体`);
  }

  if (candidate.affectedItemCount <= 2) {
    reasons.push("来源实体使用量较低，适合优先治理");
  }

  return {
    id: candidate.id,
    sourceEntity: serializeEntitySummary(candidate.sourceEntity),
    targetEntity: serializeEntitySummary(candidate.targetEntity),
    confidence: candidate.confidence,
    reasons,
    affectedItemCount: candidate.affectedItemCount,
  };
}

async function deleteEntitySuggestionCandidatesForEntityIds(tx: PrismaTransaction, entityIds: string[]) {
  const uniqueEntityIds = [...new Set(entityIds.filter(Boolean))];

  if (uniqueEntityIds.length === 0) {
    return;
  }

  await tx.entitySuggestionCandidate.deleteMany({
    where: {
      OR: [
        { sourceEntityId: { in: uniqueEntityIds } },
        { targetEntityId: { in: uniqueEntityIds } },
      ],
    },
  });
}

async function loadEntitySuggestionPrecomputeInputs() {
  const entities: EntityCandidate[] = await prisma.entity.findMany({
    include: {
      aliases: {
        select: {
          aliasName: true,
          aliasNormalized: true,
        },
      },
      _count: {
        select: {
          items: true,
          aliases: true,
        },
      },
    },
  });

  return entities;
}

async function buildEntitySuggestionCandidateRecords(now: Date): Promise<{
  entities: EntityCandidate[];
  scannedPairs: number;
  records: EntitySuggestionCandidateRecord[];
}> {
  const entities = await loadEntitySuggestionPrecomputeInputs();
  const suppressedPairs = await loadSuppressedEntitySuggestionPairs();
  const suggestionDrafts: EntitySuggestionDraft[] = [];
  const seenPairs = new Set<string>();
  const pairs = buildEntitySuggestionCandidatePairs(entities, "");

  for (const { left, right } of pairs) {
    const similarity = getBestEntitySimilarity(left, right);
    if (!similarity || similarity.confidence < SUGGESTION_CONFIDENCE_THRESHOLD) {
      continue;
    }

    const { sourceEntity, targetEntity } = resolveSuggestionDirection(left, right);
    const pairKey = buildSuggestionId(sourceEntity, targetEntity);
    const suppressedPairKey = buildSuppressedPairKey(sourceEntity.normalized, targetEntity.normalized);

    if (seenPairs.has(pairKey) || suppressedPairs.has(suppressedPairKey)) {
      continue;
    }

    seenPairs.add(pairKey);
    suggestionDrafts.push({
      sourceEntity,
      targetEntity,
      baseConfidence: similarity.confidence,
      reason: similarity.reason,
    });
  }

  const entityIds = [...new Set(suggestionDrafts.flatMap((suggestion) => [
    suggestion.sourceEntity.id,
    suggestion.targetEntity.id,
  ]))];
  const itemEntities = entityIds.length > 0
    ? await prisma.itemEntity.findMany({
        where: {
          entityId: {
            in: entityIds,
          },
        },
        select: {
          itemId: true,
          entityId: true,
        },
      })
    : [];
  const itemIdsByEntityId = buildItemEntitySets(itemEntities);
  const expiresAt = new Date(now.getTime() + ENTITY_SUGGESTION_CANDIDATE_TTL_MS);
  const records = suggestionDrafts.map((suggestion) => {
    const sharedItemCount = countSharedItems(
      itemIdsByEntityId.get(suggestion.sourceEntity.id),
      itemIdsByEntityId.get(suggestion.targetEntity.id),
    );
    const confidence = getSuggestionConfidence(suggestion.baseConfidence);

    return {
      pairKey: buildSuggestionId(suggestion.sourceEntity, suggestion.targetEntity),
      sourceEntityId: suggestion.sourceEntity.id,
      targetEntityId: suggestion.targetEntity.id,
      sourceEntityNormalized: suggestion.sourceEntity.normalized,
      targetEntityNormalized: suggestion.targetEntity.normalized,
      confidence,
      affectedItemCount: suggestion.sourceEntity._count.items,
      sharedItemCount,
      reason: suggestion.reason,
      status: "active",
      expiresAt,
    };
  });

  return {
    entities,
    scannedPairs: pairs.length,
    records,
  };
}

async function persistEntitySuggestionCandidateRecords(now: Date, records: EntitySuggestionCandidateRecord[]) {
  const suppressedPairs = await loadSuppressedEntitySuggestionPairs();

  await prisma.$transaction(async (tx) => {
    for (let start = 0; start < records.length; start += ENTITY_SUGGESTION_CANDIDATE_CREATE_BATCH_SIZE) {
      for (const record of records.slice(start, start + ENTITY_SUGGESTION_CANDIDATE_CREATE_BATCH_SIZE)) {
        await tx.entitySuggestionCandidate.upsert({
          where: { pairKey: record.pairKey },
          create: { ...record },
          update: {
            sourceEntityId: record.sourceEntityId,
            targetEntityId: record.targetEntityId,
            sourceEntityNormalized: record.sourceEntityNormalized,
            targetEntityNormalized: record.targetEntityNormalized,
            confidence: record.confidence,
            affectedItemCount: record.affectedItemCount,
            sharedItemCount: record.sharedItemCount,
            reason: record.reason,
            status: "active",
            expiresAt: record.expiresAt,
          },
        });
      }
    }

    await tx.entitySuggestionCandidate.deleteMany({ where: { expiresAt: { lte: now } } });
    if (suppressedPairs.size > 0) {
      await tx.entitySuggestionCandidate.deleteMany({
        where: {
          status: "active",
          OR: [...suppressedPairs].map((suppressedKey) => {
            const [sourceEntityNormalized, targetEntityNormalized] = suppressedKey.split("\u0000");
            return { sourceEntityNormalized: sourceEntityNormalized!, targetEntityNormalized: targetEntityNormalized! };
          }),
        },
      });
    }
  });
}

/**
 * 预计算工作流的建议落库：只写入上游 AI 仲裁产出的中置信记录并做
 * 过期/否决清理，不做相似度直通扫描（扫描通道必须先过 LLM 仲裁）。
 */
export async function persistEntitySuggestionCandidates(
  now = new Date(),
  records: EntitySuggestionCandidateRecord[] = [],
): Promise<{ storedCandidates: number }> {
  await persistEntitySuggestionCandidateRecords(now, records);
  return { storedCandidates: records.length };
}

export async function precomputeEntitySuggestionCandidates(
  now = new Date(),
  options?: { additionalRecords?: EntitySuggestionCandidateRecord[] },
): Promise<EntitySuggestionPrecomputeResult> {
  const startedAt = Date.now();
  const { entities, scannedPairs, records } = await buildEntitySuggestionCandidateRecords(now);

  // 非破坏性重建：相似度草稿 + 外部来源草稿（如自动别名闭环的中置信候选）按 pairKey
  // upsert；只清除过期与被 admin 否决的候选，未被再产出的历史建议保留至过期。
  const additionalRecords = (options?.additionalRecords ?? []).filter(
    (draft) => !records.some((record) => record.pairKey === draft.pairKey),
  );
  const allRecords = [...records, ...additionalRecords];
  await persistEntitySuggestionCandidateRecords(now, allRecords);

  return {
    entityCount: entities.length,
    scannedPairs,
    candidateCount: allRecords.length,
    storedCandidates: allRecords.length,
    durationMs: Date.now() - startedAt,
  };
}

export type AutoAliasNormalizationResult = {
  candidatePairs: number;
  adjudicatedPairs: number;
  autoMergedAliases: number;
  mediumSuggestions: number;
  scanCandidates: number;
  scanSuggestions: number;
  scanRejected: number;
};

type AliasArbitrationSource = "cooccurrence" | "similarity_scan";

type AliasArbitrationCandidate = {
  left: EntityCandidate;
  right: EntityCandidate;
  evidence: string[];
  source: AliasArbitrationSource;
  /** 扫描通道的名称相似度；共现通道不使用。 */
  baseConfidence: number;
};

type AliasEvidencePair = {
  key: string;
  mentionA: string;
  mentionB: string;
  evidence: string[];
  votes: number;
};

function appendAliasEvidence(
  pairs: Map<string, AliasEvidencePair>,
  mentionA: string,
  mentionB: string,
  context: string,
) {
  const normalizedA = normalizeEntityName(mentionA)?.normalized;
  const normalizedB = normalizeEntityName(mentionB)?.normalized;
  if (!normalizedA || !normalizedB || normalizedA === normalizedB) return;

  const [minKey, maxKey] = [normalizedA, normalizedB].sort();
  const key = `${minKey}\u0000${maxKey}`;
  const existing = pairs.get(key);
  if (existing) {
    existing.votes += 1;
    if (context && existing.evidence.length < 3) existing.evidence.push(context);
    return;
  }

  pairs.set(key, { key, mentionA, mentionB, evidence: context ? [context] : [], votes: 1 });
}

/**
 * LLM 仲裁的自动别名闭环（无人值守）：
 * 1. 挖掘候选：同一多 item 聚类内的主体变体（合并判定已锚定同事件）+ approved 反馈标签的主体差异对；
 * 2. 过滤：两侧都存在不同 Entity 行、未互为别名、未被 admin 否决，按共现票数取前 N；
 * 3. LLM 仲裁：assessEntityAliasPairs 判定是否同一现实主体；
 * 4. 分级写路径：high 且 canonicalName 命中 A/B → 直接写 entity_aliases（createdBy=auto-llm，可撤销）；
 *    medium 或 canonicalName 不属于 A/B → 生成治理建议候选；low/不同主体 → 放弃。
 * 只写别名不搬 item_entities——错误别名的影响半径限于评分层，由 LLM 终审兜底。
 */
export async function autoNormalizeEntityAliases(
  now: Date,
  aiProvider: AiProvider | undefined,
  options?: { maxPairsPerRound?: number },
): Promise<{ result: AutoAliasNormalizationResult; mediumRecords: EntitySuggestionCandidateRecord[] }> {
  const maxPairs = options?.maxPairsPerRound ?? 30;
  const empty = {
    result: {
      candidatePairs: 0,
      adjudicatedPairs: 0,
      autoMergedAliases: 0,
      mediumSuggestions: 0,
      scanCandidates: 0,
      scanSuggestions: 0,
      scanRejected: 0,
    },
    mediumRecords: [] as EntitySuggestionCandidateRecord[],
  };

  if (!aiProvider?.assessEntityAliasPairs) {
    return empty;
  }

  const windowSince = new Date(now.getTime() - CLUSTER_LOOKBACK_MS);
  const pairs = new Map<string, AliasEvidencePair>();

  // 源 1：同聚类主体变体（itemCount ≥ 2 的多 item 聚类，事件归属已被合并判定锚定）
  const windowClusters = await prisma.contentCluster.findMany({
    where: { status: "active", latestPublishedAt: { gte: windowSince }, itemCount: { gte: 2 } },
    select: { id: true },
    take: 1000,
  });
  if (windowClusters.length > 0) {
    const items = await prisma.item.findMany({
      where: {
        clusterId: { in: windowClusters.map((cluster) => cluster.id) },
        eventSubject: { not: null },
        status: "processed",
        moderationStatus: { in: ["allowed", "restored"] },
      },
      select: { clusterId: true, eventSubject: true, originalTitle: true },
    });
    const subjectsByCluster = new Map<string, Set<string>>();
    const titleBySubject = new Map<string, string>();
    for (const item of items) {
      if (!item.clusterId || !item.eventSubject) continue;
      const normalized = normalizeEntityName(item.eventSubject)?.normalized;
      if (!normalized) continue;
      const set = subjectsByCluster.get(item.clusterId) ?? new Set<string>();
      set.add(normalized);
      subjectsByCluster.set(item.clusterId, set);
      if (!titleBySubject.has(normalized) && item.originalTitle) {
        titleBySubject.set(normalized, item.originalTitle);
      }
    }
    for (const subjects of subjectsByCluster.values()) {
      const list = [...subjects];
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          appendAliasEvidence(
            pairs,
            list[i]!,
            list[j]!,
            titleBySubject.get(list[j]!) ?? titleBySubject.get(list[i]!) ?? "",
          );
        }
      }
    }
  }

  // 源 2：approved 反馈标签的主体差异对
  const approvedLabels = await prisma.clusterPairLabel.findMany({
    where: { verdict: "approved" },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: { subjectA: true, subjectB: true, titleA: true },
  });
  for (const label of approvedLabels) {
    if (label.subjectA && label.subjectB) {
      appendAliasEvidence(pairs, label.subjectA, label.subjectB, label.titleA ?? "");
    }
  }

  // 过滤：两侧实体都存在且不同、未互为别名、未被 admin 否决；按票数排序取前 N
  const suppressed = await loadSuppressedEntitySuggestionPairs();
  const allKeys = [...new Set([...pairs.values()].flatMap((pair) => pair.key.split("\u0000")))];
  const entityRows = allKeys.length > 0
    ? await prisma.entity.findMany({
        where: { normalized: { in: allKeys } },
        include: {
          aliases: { select: { aliasName: true, aliasNormalized: true } },
          _count: { select: { items: true, aliases: true } },
        },
      })
    : [];
  const entityByNormalized = new Map(entityRows.map((row) => [row.normalized, row]));

  const cooccurrenceCandidates = [...pairs.values()]
    .map((pair) => {
      const [minKey, maxKey] = pair.key.split("\u0000");
      const left = entityByNormalized.get(minKey!);
      const right = entityByNormalized.get(maxKey!);
      if (!left || !right || left.id === right.id) return null;
      if (isAlreadyAliased(left, right)) return null;
      if (
        suppressed.has(buildSuppressedPairKey(left.normalized, right.normalized)) ||
        suppressed.has(buildSuppressedPairKey(right.normalized, left.normalized))
      ) {
        return null;
      }
      return { left, right, votes: pair.votes, evidence: pair.evidence };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
    .sort((a, b) => b.votes - a.votes || a.left.normalized.localeCompare(b.left.normalized))
    .slice(0, maxPairs);

  // 源 3：全量名字相似度扫描（无共现证据）。与共现候选合并进同一轮 LLM 仲裁；
  // 共现通道优先占预算，扫描对填剩余名额，裁决结果封顶 medium（保守闸门，
  // 不自动合并），AI 否决则持久化压制避免每轮重复提名。
  const remainingSlots = maxPairs - cooccurrenceCandidates.length;
  const cooccurrencePairIds = new Set(
    cooccurrenceCandidates.map((candidate) => canonicalEntityPairId(candidate.left, candidate.right)),
  );
  const scanCandidates: AliasArbitrationCandidate[] = [];
  if (remainingSlots > 0) {
    const scanEntities = await loadEntitySuggestionPrecomputeInputs();
    const passingDrafts = buildEntitySuggestionCandidatePairs(scanEntities, "")
      .flatMap(({ left, right }) => {
        if (cooccurrencePairIds.has(canonicalEntityPairId(left, right))) return [];
        if (isAlreadyAliased(left, right)) return [];
        if (
          suppressed.has(buildSuppressedPairKey(left.normalized, right.normalized)) ||
          suppressed.has(buildSuppressedPairKey(right.normalized, left.normalized))
        ) {
          return [];
        }
        const similarity = getBestEntitySimilarity(left, right);
        if (!similarity || similarity.confidence < SUGGESTION_CONFIDENCE_THRESHOLD) return [];
        return [{ left, right, similarity }];
      })
      .sort((a, b) =>
        b.similarity.confidence - a.similarity.confidence
        || canonicalEntityPairId(a.left, a.right).localeCompare(canonicalEntityPairId(b.left, b.right)),
      )
      .slice(0, remainingSlots);
    for (const { left, right, similarity } of passingDrafts) {
      scanCandidates.push({
        left,
        right,
        evidence: [getSimilarityReasonLabel(similarity.reason)],
        source: "similarity_scan",
        baseConfidence: similarity.confidence,
      });
    }
  }

  const candidates: AliasArbitrationCandidate[] = [
    ...cooccurrenceCandidates.map((candidate) => ({
      left: candidate.left,
      right: candidate.right,
      evidence: candidate.evidence,
      source: "cooccurrence" as const,
      baseConfidence: 0,
    })),
    ...scanCandidates,
  ];

  if (candidates.length === 0) {
    return empty;
  }

  const decisions = await aiProvider.assessEntityAliasPairs({
    pairs: candidates.map(({ left, right, evidence }) => ({
      aName: left.name,
      bName: right.name,
      evidence,
    })),
  });

  let autoMergedAliases = 0;
  let scanSuggestions = 0;
  let scanRejected = 0;
  const mediumRecords: EntitySuggestionCandidateRecord[] = [];
  for (let index = 0; index < decisions.length; index += 1) {
    const decision = decisions[index]!;
    const candidate = candidates[index]!;
    if (!decision.isSameEntity) {
      // 扫描对被 AI 判为不同主体：持久化否决，后续轮次不再重复提名与仲裁
      if (candidate.source === "similarity_scan") {
        await suppressScanPairAfterAiRejection(candidate.left, candidate.right);
        scanRejected += 1;
      }
      continue;
    }

    const { targetEntity, sourceEntity, canonicalNameMatched } = resolveAutoAliasDirection(
      candidate.left,
      candidate.right,
      decision.canonicalName,
    );

    // 保守闸门：扫描通道没有共现证据，即使 AI 高置信也不自动合并，
    // 一律降级为治理建议交给人工裁决。
    if (candidate.source === "similarity_scan") {
      mediumRecords.push({
        pairKey: buildSuggestionId(sourceEntity, targetEntity),
        sourceEntityId: sourceEntity.id,
        targetEntityId: targetEntity.id,
        sourceEntityNormalized: sourceEntity.normalized,
        targetEntityNormalized: targetEntity.normalized,
        confidence: getSuggestionConfidence(candidate.baseConfidence),
        affectedItemCount: sourceEntity._count.items,
        sharedItemCount: 0,
        reason: "auto_alias_scan",
        status: "active",
        expiresAt: new Date(now.getTime() + ENTITY_SUGGESTION_CANDIDATE_TTL_MS),
      });
      scanSuggestions += 1;
      continue;
    }

    const shouldAutoAlias = decision.confidence === "high" && canonicalNameMatched;
    if (shouldAutoAlias) {
      const aliasWhere = { aliasNormalized: sourceEntity.normalized };
      const existingAlias = await prisma.entityAlias.findUnique({
        where: aliasWhere,
        select: { id: true },
      });
      if (!existingAlias) {
        await prisma.entityAlias.upsert({
          where: aliasWhere,
          create: {
            entityId: targetEntity.id,
            aliasName: sourceEntity.name,
            aliasNormalized: sourceEntity.normalized,
            createdBy: "auto-llm",
          },
          // Another precompute round may win after the lookup; keep its mapping.
          update: {},
        });
        autoMergedAliases += 1;
      }
      continue;
    }

    // 高置信度但 canonicalName 不属于 A/B 时，禁止自动创建第三个实体或
    // 擅自改名；降级为现有治理建议路径，交给人工选择 target。
    if (decision.confidence === "medium" || (decision.confidence === "high" && !canonicalNameMatched)) {
      mediumRecords.push({
        pairKey: buildSuggestionId(sourceEntity, targetEntity),
        sourceEntityId: sourceEntity.id,
        targetEntityId: targetEntity.id,
        sourceEntityNormalized: sourceEntity.normalized,
        targetEntityNormalized: targetEntity.normalized,
        confidence: getSuggestionConfidence(0.85),
        affectedItemCount: sourceEntity._count.items,
        sharedItemCount: 0,
        reason: "auto_alias_vote",
        status: "active",
        expiresAt: new Date(now.getTime() + ENTITY_SUGGESTION_CANDIDATE_TTL_MS),
      });
    }
  }

  if (autoMergedAliases > 0) {
    resetMentionResolverCache();
  }

  return {
    result: {
      candidatePairs: pairs.size,
      adjudicatedPairs: decisions.length,
      autoMergedAliases,
      mediumSuggestions: mediumRecords.length,
      scanCandidates: scanCandidates.length,
      scanSuggestions,
      scanRejected,
    },
    mediumRecords,
  };
}

function canonicalEntityPairId(left: EntityCandidate, right: EntityCandidate) {
  return left.id < right.id ? `${left.id}:${right.id}` : `${right.id}:${left.id}`;
}

function isAlreadyAliased(left: EntityCandidate, right: EntityCandidate) {
  return (left.aliases ?? []).some((alias) => alias.aliasNormalized === right.normalized) ||
    (right.aliases ?? []).some((alias) => alias.aliasNormalized === left.normalized);
}

async function suppressScanPairAfterAiRejection(left: EntityCandidate, right: EntityCandidate) {
  const { sourceEntity, targetEntity } = resolveSuggestionDirection(left, right);
  await prisma.entitySuggestionDecision.upsert({
    where: {
      sourceEntityNormalized_targetEntityNormalized: {
        sourceEntityNormalized: sourceEntity.normalized,
        targetEntityNormalized: targetEntity.normalized,
      },
    },
    update: { decision: "kept", decidedBy: "auto-llm" },
    create: {
      sourceEntityNormalized: sourceEntity.normalized,
      targetEntityNormalized: targetEntity.normalized,
      decision: "kept",
      decidedBy: "auto-llm",
    },
  });
  await prisma.entitySuggestionCandidate.deleteMany({
    where: {
      sourceEntityNormalized: sourceEntity.normalized,
      targetEntityNormalized: targetEntity.normalized,
    },
  });
}

export const activeEntitySuggestionWhere = {
  status: "active",
  reason: { not: "token_overlap" },
} satisfies Prisma.EntitySuggestionCandidateWhereInput;

export async function listAdminEntitySuggestions(input?: {
  limit?: number | null;
  search?: string | null;
  page?: number | null;
  pageSize?: number | null;
  sort?: string | null;
  since?: Date | null;
}): Promise<AdminEntitySuggestionList> {
  const page = normalizePage(input?.page);
  const pageSize = normalizeSuggestionLimit(input?.pageSize ?? input?.limit);
  const sort = normalizeSuggestionSort(input?.sort);
  const rawSearch = input?.search?.trim() ?? "";
  const search = normalizeEntitySimilarityText(rawSearch);
  const entitySearchWhere = search ? buildEntitySuggestionSearchWhere(rawSearch, search) : null;
  const where: Prisma.EntitySuggestionCandidateWhereInput = {
    ...activeEntitySuggestionWhere,
    ...(entitySearchWhere
      ? {
          OR: [
            { sourceEntity: { is: entitySearchWhere } },
            { targetEntity: { is: entitySearchWhere } },
          ],
        }
      : {}),
    ...(input?.since ? { updatedAt: { gte: input.since } } : {}),
  };
  const orderBy: Prisma.EntitySuggestionCandidateOrderByWithRelationInput[] = sort === "affected_desc"
    ? [
        { affectedItemCount: "desc" },
        { confidence: "desc" },
        { sourceEntityNormalized: "asc" },
        { id: "asc" },
      ]
    : [
        { confidence: "desc" },
        { affectedItemCount: "desc" },
        { sourceEntityNormalized: "asc" },
        { id: "asc" },
      ];
  const skip = (page - 1) * pageSize;
  const [totalCount, candidates] = await Promise.all([
    prisma.entitySuggestionCandidate.count({ where }),
    prisma.entitySuggestionCandidate.findMany({
      where,
      include: {
        sourceEntity: {
          include: {
            _count: {
              select: {
                items: true,
                aliases: true,
              },
            },
          },
        },
        targetEntity: {
          include: {
            _count: {
              select: {
                items: true,
                aliases: true,
              },
            },
          },
        },
      },
      orderBy,
      skip,
      take: pageSize,
    }),
  ]);

  return {
    suggestions: candidates.map(serializeEntitySuggestionCandidate),
    totalCount,
    page,
    pageSize,
  };
}

export async function dismissEntitySuggestion(input: {
  sourceEntityId: string;
  targetEntityId: string;
  decision: "ignored" | "kept";
  decidedBy?: string;
}) {
  if (input.sourceEntityId === input.targetEntityId) {
    throw new Error("来源实体和目标实体不能相同。");
  }

  const [sourceEntity, targetEntity] = await Promise.all([
    prisma.entity.findUnique({
      where: { id: input.sourceEntityId },
    }),
    prisma.entity.findUnique({
      where: { id: input.targetEntityId },
    }),
  ]);

  if (!sourceEntity || !targetEntity) {
    throw new Error("实体建议对应的实体不存在。");
  }

  await prisma.entitySuggestionDecision.upsert({
    where: {
      sourceEntityNormalized_targetEntityNormalized: {
        sourceEntityNormalized: sourceEntity.normalized,
        targetEntityNormalized: targetEntity.normalized,
      },
    },
    update: {
      decision: input.decision,
      decidedBy: input.decidedBy ?? "admin",
    },
    create: {
      sourceEntityNormalized: sourceEntity.normalized,
      targetEntityNormalized: targetEntity.normalized,
      decision: input.decision,
      decidedBy: input.decidedBy ?? "admin",
    },
  });
  await prisma.entitySuggestionCandidate.deleteMany({
    where: {
      sourceEntityNormalized: sourceEntity.normalized,
      targetEntityNormalized: targetEntity.normalized,
    },
  });

  return { ok: true };
}

async function upsertEntityAliasInTransaction(
  tx: PrismaTransaction,
  input: {
    entityId: string;
    aliasName: string;
    aliasNormalized: string;
    createdBy?: string;
    allowReassign?: boolean;
  },
) {
  const existing = await tx.entityAlias.findUnique({
    where: { aliasNormalized: input.aliasNormalized },
  });

  if (existing && existing.entityId !== input.entityId && !input.allowReassign) {
    throw new Error("该别名已指向其他实体。");
  }

  return tx.entityAlias.upsert({
    where: { aliasNormalized: input.aliasNormalized },
    update: {
      entityId: input.entityId,
      aliasName: input.aliasName,
      createdBy: input.createdBy ?? "admin",
    },
    create: {
      entityId: input.entityId,
      aliasName: input.aliasName,
      aliasNormalized: input.aliasNormalized,
      createdBy: input.createdBy ?? "admin",
    },
  });
}

export async function addEntityAlias(input: {
  entityId: string;
  aliasName: string;
  createdBy?: string;
}): Promise<AdminEntityAlias> {
  const alias = normalizeEntityName(input.aliasName);
  if (!alias) {
    throw new Error("别名不能为空、过长或属于泛词。");
  }

  const created = await prisma.$transaction(async (tx) => {
    const targetEntity = await tx.entity.findUnique({
      where: { id: input.entityId },
    });

    if (!targetEntity) {
      throw new Error("目标实体不存在。");
    }

    if (alias.normalized === targetEntity.normalized) {
      throw new Error("别名与规范实体相同，无需添加。");
    }

    const conflictingEntity = await tx.entity.findUnique({
      where: { normalized: alias.normalized },
    });

    if (conflictingEntity && conflictingEntity.id !== targetEntity.id) {
      throw new Error("该表达已是独立实体，请使用实体合并。");
    }

    return upsertEntityAliasInTransaction(tx, {
      entityId: targetEntity.id,
      aliasName: alias.name,
      aliasNormalized: alias.normalized,
      createdBy: input.createdBy,
    });
  });
  await prisma.entitySuggestionCandidate.deleteMany({
    where: {
      OR: [
        { sourceEntityId: input.entityId },
        { targetEntityId: input.entityId },
      ],
    },
  });

  return {
    id: created.id,
    aliasName: created.aliasName,
    aliasNormalized: created.aliasNormalized,
    createdBy: created.createdBy,
    createdAt: created.createdAt.toISOString(),
  };
}

export async function deleteEntityAlias(aliasId: string): Promise<void> {
  const deleted = await prisma.entityAlias.delete({
    where: { id: aliasId },
  });
  await prisma.entitySuggestionCandidate.deleteMany({
    where: {
      OR: [
        { sourceEntityId: deleted.entityId },
        { targetEntityId: deleted.entityId },
      ],
    },
  });
}

export async function mergeEntities(input: {
  targetEntityId: string;
  sourceEntityIds: string[];
  createdBy?: string;
}): Promise<{ mergedCount: number; affectedClusterCount: number }> {
  const sourceEntityIds = [...new Set(input.sourceEntityIds.map((id) => id.trim()).filter(Boolean))]
    .filter((id) => id !== input.targetEntityId);

  if (!input.targetEntityId.trim()) {
    throw new Error("请选择规范实体。");
  }

  if (sourceEntityIds.length === 0) {
    throw new Error("请选择至少一个需要合并的来源实体。");
  }

  const affectedClusterIds = await prisma.$transaction(async (tx) => {
    const targetEntity = await tx.entity.findUnique({
      where: { id: input.targetEntityId },
    });

    if (!targetEntity) {
      throw new Error("规范实体不存在。");
    }

    const sourceEntities = await tx.entity.findMany({
      where: { id: { in: sourceEntityIds } },
      include: { aliases: true },
    });

    if (sourceEntities.length !== sourceEntityIds.length) {
      throw new Error("部分来源实体不存在。");
    }

    const affectedItems = await tx.item.findMany({
      where: {
        entities: {
          some: {
            entityId: {
              in: sourceEntityIds,
            },
          },
        },
      },
      select: {
        clusterId: true,
      },
    });

    for (const sourceEntity of sourceEntities) {
      const aliasesToPreserve = [
        {
          aliasName: sourceEntity.name,
          aliasNormalized: sourceEntity.normalized,
        },
        ...sourceEntity.aliases.map((alias) => ({
          aliasName: alias.aliasName,
          aliasNormalized: alias.aliasNormalized,
        })),
      ].filter((alias) => alias.aliasNormalized !== targetEntity.normalized);

      for (const alias of aliasesToPreserve) {
        await upsertEntityAliasInTransaction(tx, {
          entityId: targetEntity.id,
          aliasName: alias.aliasName,
          aliasNormalized: alias.aliasNormalized,
          createdBy: input.createdBy,
          allowReassign: true,
        });
      }

      await tx.$executeRaw`
        DELETE FROM "item_entities"
        WHERE "entityId" = ${sourceEntity.id}
          AND EXISTS (
            SELECT 1
            FROM "item_entities" existing
            WHERE existing."itemId" = "item_entities"."itemId"
              AND existing."entityId" = ${targetEntity.id}
          )
      `;
      await tx.itemEntity.updateMany({
        where: { entityId: sourceEntity.id },
        data: { entityId: targetEntity.id },
      });
      await tx.entity.delete({
        where: { id: sourceEntity.id },
      });
    }
    await deleteEntitySuggestionCandidatesForEntityIds(tx, [targetEntity.id, ...sourceEntityIds]);

    return [...new Set(
      affectedItems
        .map((item) => item.clusterId)
        .filter((clusterId): clusterId is string => Boolean(clusterId)),
    )];
  });

  if (affectedClusterIds.length > 0) {
    await refreshClusterFeedStatsSafely(affectedClusterIds, "merge entities");
  }
  invalidateFeedCache();
  // 新别名立即可被合并预筛的 Mention 规范化解析，不必等进程内缓存淘汰
  resetMentionResolverCache();

  return {
    mergedCount: sourceEntityIds.length,
    affectedClusterCount: affectedClusterIds.length,
  };
}
