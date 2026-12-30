import { Prisma, type PrismaClient, type Item } from "@prisma/client";

import {
  AGGREGATION_PARSE_STATUS,
  RETRIABLE_AGGREGATION_PARSE_STATUSES,
} from "@/lib/aggregation/status";
import { createAiProvider } from "@/lib/ai/provider-next";
import { type AiCallUsage, type AiEventSignature, type AiProvider, type ItemUnderstandingResult } from "@/lib/ai/provider-types";
import { invalidateDailyReportCache } from "@/lib/daily-report/cache";
import { assignItemToCluster, recomputeCluster } from "@/lib/clusters/service";
import { createClusterAssignmentCoordinator } from "@/lib/clusters/helpers";
import {
  persistAggregationChildItems,
  reassignAggregationChildParentIfLinked,
  retireAggregationChildItems,
} from "@/lib/aggregation/persist";
import { filterStaleAggregationChildren } from "@/lib/aggregation/staleness";
import { prisma } from "@/lib/db";
import { invalidateFeedCache } from "@/lib/feed/cache";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { archiveItemDedupeHistories } from "@/lib/feed/repository";
import { shouldTranslateTitle } from "@/lib/feed/presentation";
import {
  buildItemUnderstandingInput,
  hasUsableUnderstanding,
  MISSING_ARTICLE_BODY,
  UNDERSTANDING_BLOCKED,
  UNDERSTANDING_FAILED,
  understandingFailure,
} from "@/lib/ingestion/content-input";
import { evaluateStaleContent, STALE_CONTENT_MODERATION_REASON } from "@/lib/ingestion/staleness";
import { normalizeStoredEventType } from "@/lib/clusters/normalization";
import { getEventTypeRegistrySnapshot } from "@/lib/event-types/registry";
import { getIngestionRuntimeConfig } from "@/lib/settings/service";
import { getItemEntityNamesFromEvent, replaceItemEntities } from "@/lib/entities/service";
import { classifyItemProcessingRecoveryReasons } from "@/lib/items/processing-recovery";
import {
  clearItemProcessingRetryState,
  scheduleItemProcessingRetry,
} from "@/lib/items/processing-state";
import { createTaskAiUsageTracker, type TaskAiUsageSnapshot } from "@/lib/tasks/ai-usage";
import {
  enqueueTaskRun,
  ensureDefaultItemCleanupSchedule,
} from "@/lib/tasks/service";

export type RegenerationTarget = "translation" | "summary";

export type RegenerationOptions = {
  aiProvider?: AiProvider;
  precomputedUnderstanding?: ItemUnderstandingResult;
};

type AggregationReparseCandidate = {
  id: string;
  sourceId: string;
  originalTitle: string;
  originalUrl: string;
  clusterId: string | null;
  publishedAt: Date;
  publishedAtKnown: boolean;
  fullText: string | null;
  rssContent: string | null;
  rssExcerpt: string | null;
  source: { name: string };
};

type AggregationReparseResult = {
  status: "parsed" | "not_aggregation" | "failed";
  childItemIds: string[];
  affectedClusterIds: Set<string>;
  errorMessage: string | null;
};
async function replaceItemEntitiesSafely(itemId: string, entities: unknown) {
  try {
    await replaceItemEntities(itemId, entities);
  } catch (error) {
    console.error("[Items] Failed to persist item entities:", error);
  }
}

async function resolveItemUnderstanding(
  aiProvider: AiProvider,
  item: Item & { source: { name: string } },
): Promise<ItemUnderstandingResult> {
  if (item.status === "failed" && item.errorMessage === MISSING_ARTICLE_BODY) throw new Error(MISSING_ARTICLE_BODY);
  if (item.errorMessage?.startsWith(UNDERSTANDING_BLOCKED)) throw new Error(item.errorMessage);
  const input = buildItemUnderstandingInput(item);

  try {
    return await aiProvider.understandItem(input, {
      title: item.originalTitle,
      sourceName: item.source.name,
      publishedAt: item.publishedAt.toISOString().slice(0, 10),
      translateTitle: shouldTranslateTitle(item.originalTitle),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const errorMessage = understandingFailure(error);
    await prisma.item.update({ where: { id: item.id }, data: { errorMessage } });
    throw error;
  }
}

function serializeEventSignature(eventSignature?: {
  eventType?: string | null;
  eventSubject?: string | null;
  eventAction?: string | null;
  eventObject?: string | null;
  eventDate?: string | null;
} | null) {
  return {
    eventType: eventSignature?.eventType ?? null,
    eventSubject: eventSignature?.eventSubject ?? null,
    eventAction: eventSignature?.eventAction ?? null,
    eventObject: eventSignature?.eventObject ?? null,
    eventDate: eventSignature?.eventDate ?? null,
  };
}

export async function resolveAiProvider(
  aiProvider?: AiProvider,
  options?: { onUsage?: (usage: AiCallUsage, usageKey?: string) => void },
) {
  if (aiProvider) {
    return aiProvider;
  }

  const runtimeConfig = await getIngestionRuntimeConfig();
  return createAiProvider(runtimeConfig.modelApi, {
    itemUnderstanding: runtimeConfig.selectedPromptConfigs?.itemUnderstanding,
    clusterSummary: runtimeConfig.selectedPromptConfigs?.clusterSummary,
    clusterMatch: runtimeConfig.selectedPromptConfigs?.clusterMatch,
  }, undefined, {
    aggregationSplitMaxEvents: runtimeConfig.ingestion.aggregationSplitMaxEvents,
    embedding: runtimeConfig.embedding,
    eventTypeRegistry: await getEventTypeRegistrySnapshot(),
    ...(options?.onUsage ? { onUsage: options.onUsage } : {}),
  });
}

export async function enqueueItemRegenerationTask(itemId: string, target: RegenerationTarget) {
  return enqueueTaskRun({
    kind: target === "translation" ? "item_regenerate_translation" : "item_regenerate_summary",
    triggerType: "admin_action",
    label: target === "translation" ? "重生成翻译标题" : "重生成摘要",
    entityId: itemId,
  });
}

export async function enqueueItemReanalyzeTask(itemId: string) {
  return enqueueTaskRun({
    kind: "item_reanalyze",
    triggerType: "admin_action",
    label: "重新 AI 判定",
    entityId: itemId,
  });
}

export type ItemRegenerationInput = Awaited<ReturnType<typeof readItemForRegeneration>>;

export async function readItemForRegeneration(itemId: string) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: { source: true },
  });
  if (!item || item.status !== "processed") {
    throw new Error("Item not found");
  }
  return item;
}

export async function generateItemRegenerationUnderstanding(
  item: ItemRegenerationInput,
  options?: RegenerationOptions,
) {
  const aiProvider = await resolveAiProvider(options?.aiProvider);
  return resolveItemUnderstanding(aiProvider, item);
}

export async function persistItemRegeneration(
  item: ItemRegenerationInput,
  target: RegenerationTarget,
  understanding: ItemUnderstandingResult,
) {
  if (target === "translation") {
    await prisma.item.update({
      where: { id: item.id },
      data: {
        translatedTitle: shouldTranslateTitle(item.originalTitle)
          ? understanding.translatedTitle?.trim() || item.originalTitle
          : item.translatedTitle,
        errorMessage: null,
      },
    });
  } else {
    if (!understanding.diagnostics.summaryValid || !understanding.summary) {
      throw new Error("Item understanding returned an invalid summary");
    }
    await prisma.item.update({
      where: { id: item.id },
      data: {
        summaryText: understanding.summary || item.summaryText,
        summaryStatus: "succeeded",
        errorMessage: null,
      },
    });
  }
  invalidateFeedCache();
  invalidateEventBriefingCache();
  return prisma.item.findUniqueOrThrow({ where: { id: item.id }, include: { source: true } });
}

export async function regenerateItemContent(
  itemId: string,
  target: RegenerationTarget,
  options?: RegenerationOptions,
): Promise<Item & { source: { name: string } }> {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: { source: true },
  });

  if (!item || item.status !== "processed") {
    throw new Error("Item not found");
  }

  const aiProvider = await resolveAiProvider(options?.aiProvider);
  try {
    const understanding = await resolveItemUnderstanding(aiProvider, item);
    if (target === "translation") {
      await prisma.item.update({
        where: { id: item.id },
        data: {
          translatedTitle:
            shouldTranslateTitle(item.originalTitle) ? understanding.translatedTitle?.trim() || item.originalTitle : item.translatedTitle,
          errorMessage: null,
        },
      });
    } else {
      if (!understanding.diagnostics.summaryValid || !understanding.summary) {
        throw new Error("Item understanding returned an invalid summary");
      }
      await prisma.item.update({
        where: { id: item.id },
        data: {
          summaryText: understanding.summary || item.summaryText,
          summaryStatus: understanding.diagnostics.summaryValid ? "succeeded" : "failed",
          errorMessage: null,
        },
      });
    }

    invalidateFeedCache();
    invalidateEventBriefingCache();
  } catch (error) {
    await prisma.item.update({
      where: { id: item.id },
      data: {
        ...(target === "summary"
          ? {
              summaryStatus: "failed" as const,
            }
          : {}),
        errorMessage: understandingFailure(error),
      },
    });
  }

  const regenerated = await prisma.item.findUniqueOrThrow({
    where: { id: item.id },
    include: { source: true },
  });

  return regenerated;
}

export async function restoreFilteredItem(itemId: string, options?: RegenerationOptions) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: { source: true },
  });

  if (!item) {
    throw new Error("Item not found");
  }

  const restored = await prisma.item.update({
    where: { id: item.id },
    data: {
      moderationStatus: "restored",
      restoredByAdminAt: new Date(),
      status: "processed",
    },
    include: { source: true },
  });

  const assignment = await assignItemToCluster(restored.id, {
    eventSignature: null,
    aiProvider: options?.aiProvider,
  });
  if (assignment.clusterId) {
    await recomputeCluster(assignment.clusterId, options?.aiProvider);
  }
  invalidateFeedCache();
  invalidateEventBriefingCache();

  return prisma.item.findUniqueOrThrow({
    where: { id: restored.id },
    include: { source: true },
  });
}

export async function manuallyFilterItem(itemId: string, options?: RegenerationOptions) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: { source: true },
  });

  if (!item) {
    throw new Error("Item not found");
  }

  const previousClusterId = item.clusterId;
  const filtered = await prisma.item.update({
    where: { id: item.id },
    data: {
      moderationStatus: "filtered",
      moderationReason: "other",
      moderationDetail: "管理员手动过滤",
      status: "filtered",
      clusterId: null,
      manualClusterAssignedAt: null,
      restoredByAdminAt: null,
      errorMessage: item.errorMessage?.startsWith(UNDERSTANDING_BLOCKED) ? item.errorMessage : null,
    },
    include: { source: true },
  });

  if (previousClusterId) {
    await recomputeCluster(previousClusterId, options?.aiProvider);
  }

  invalidateFeedCache();
  invalidateEventBriefingCache();

  return prisma.item.findUniqueOrThrow({
    where: { id: filtered.id },
    include: { source: true },
  });
}

export async function cancelAggregationSplit(parentItemId: string, options?: RegenerationOptions) {
  const parent = await prisma.item.findUnique({
    where: { id: parentItemId },
    include: {
      source: true,
      children: {
        select: {
          id: true,
          clusterId: true,
        },
      },
      aggregationSplitChildren: {
        select: {
          childItemId: true,
          child: {
            select: {
              id: true,
              clusterId: true,
            },
          },
        },
      },
    },
  });

  if (!parent || !parent.isAggregation) {
    throw new Error("Aggregation parent not found");
  }

  const affectedClusterIds = new Set<string>();
  if (parent.clusterId) {
    affectedClusterIds.add(parent.clusterId);
  }
  for (const child of parent.children) {
    if (child.clusterId) {
      affectedClusterIds.add(child.clusterId);
    }
  }
  for (const link of parent.aggregationSplitChildren) {
    if (link.child.clusterId) {
      affectedClusterIds.add(link.child.clusterId);
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.item.update({
      where: { id: parent.id },
      data: {
        isAggregation: false,
        aggregationParseStatus: AGGREGATION_PARSE_STATUS.manualCancelled,
        status: "processed",
        moderationStatus:
          parent.moderationStatus === "filtered" ? "restored" : parent.moderationStatus,
        restoredByAdminAt: parent.moderationStatus === "filtered" ? new Date() : parent.restoredByAdminAt,
        clusterId: null,
        manualClusterAssignedAt: null,
        errorMessage: null,
      },
    });

    const linkedChildIds = parent.aggregationSplitChildren.map((link) => link.childItemId);
    await tx.aggregationSplitLink.deleteMany({
      where: { parentItemId: parent.id },
    });

    for (const childId of linkedChildIds) {
      const hasRemainingParent = await reassignAggregationChildParentIfLinked(
        tx,
        childId,
        parent.id,
      );
      if (hasRemainingParent) {
        continue;
      }
      await tx.item.updateMany({
        where: { id: childId },
        data: {
          status: "filtered",
          moderationStatus: "filtered",
          moderationReason: "other",
          moderationDetail: "管理员取消聚合拆分",
          filterReason: "aggregation_split_cancelled",
          clusterId: null,
          manualClusterAssignedAt: null,
          errorMessage: null,
        },
      });
    }

    await tx.item.updateMany({
      where: {
        parentItemId: parent.id,
        aggregationSplitParents: { none: {} },
      },
      data: {
        status: "filtered",
        moderationStatus: "filtered",
        moderationReason: "other",
        moderationDetail: "管理员取消聚合拆分",
        filterReason: "aggregation_split_cancelled",
        clusterId: null,
        manualClusterAssignedAt: null,
        errorMessage: null,
      },
    });
  });

  const aiProvider = options?.aiProvider;
  const assignment = await assignItemToCluster(parent.id, {
    eventSignature: null,
    aiProvider,
  });

  if (assignment.clusterId) {
    affectedClusterIds.add(assignment.clusterId);
  }

  for (const clusterId of affectedClusterIds) {
    await recomputeCluster(clusterId, aiProvider);
  }

  invalidateFeedCache();
  invalidateEventBriefingCache();
  invalidateDailyReportCache();

  return prisma.item.findUniqueOrThrow({
    where: { id: parent.id },
    include: { source: true },
  });
}

export async function deleteItem(itemId: string, options?: RegenerationOptions) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: { source: true },
  });

  if (!item) {
    throw new Error("Item not found");
  }

  const previousClusterId = item.clusterId;

  await prisma.item.delete({
    where: { id: item.id },
  });

  if (previousClusterId) {
    await recomputeCluster(previousClusterId, options?.aiProvider);
  }

  invalidateFeedCache();
  invalidateEventBriefingCache();

  return {
    id: item.id,
    previousClusterId,
  };
}

type ItemReanalyzeOutcome = {
  item: Item & { source: { name: string } };
  failedFields: Array<"summary" | "analysis" | "aggregation">;
};


async function syncItemProcessingRetryState(itemId: string) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: {
      _count: {
        select: {
          aggregationSplitChildren: true,
        },
      },
      source: {
        select: {
          aiParsingEnabled: true,
          aggregationDetectionEnabled: true,
        },
      },
    },
  });
  if (!item) {
    return;
  }

  const reasons = classifyItemProcessingRecoveryReasons({
    ...item,
    hasActiveSplitChildren: item._count.aggregationSplitChildren > 0,
  });
  if (reasons.length === 0) {
    await clearItemProcessingRetryState(itemId);
    return;
  }

  await scheduleItemProcessingRetry({
    itemId,
    reasons,
    attemptCount: item.processingAttemptCount,
  });
}

export async function generateItemReanalysisUnderstanding(itemId: string, options?: RegenerationOptions) {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: {
      _count: { select: { aggregationSplitChildren: true } },
      source: true,
    },
  });
  if (!item) throw new Error("Item not found");
  const aiProvider = await resolveAiProvider(options?.aiProvider);
  return resolveItemUnderstanding(aiProvider, item);
}

export async function reanalyzeItem(itemId: string, options?: RegenerationOptions): Promise<ItemReanalyzeOutcome> {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    include: {
      _count: {
        select: {
          aggregationSplitChildren: true,
        },
      },
      source: true,
    },
  });

  if (!item) {
    throw new Error("Item not found");
  }

  const hasActiveSplitChildren = item._count.aggregationSplitChildren > 0;
  const aiProvider = await resolveAiProvider(options?.aiProvider);
  if (item.errorMessage?.startsWith(UNDERSTANDING_BLOCKED)) throw new Error(item.errorMessage);
  const understanding = options?.precomputedUnderstanding
    ?? await resolveItemUnderstanding(aiProvider, item);
  const summaryText = understanding.diagnostics.summaryValid
    ? understanding.summary
    : item.summaryText;
  const previousClusterId = item.clusterId;
  const aggregationDetectionEnabled = item.source.aggregationDetectionEnabled === true;
  const failedFields: ItemReanalyzeOutcome["failedFields"] = [
    ...(!understanding.diagnostics.summaryValid ? ["summary" as const] : []),
    ...(!understanding.diagnostics.analysisValid ? ["analysis" as const] : []),
    ...(aggregationDetectionEnabled && !understanding.diagnostics.aggregationValid
      ? ["aggregation" as const]
      : []),
  ];
  if (!hasUsableUnderstanding(understanding)) {
    const updated = await prisma.item.update({
      where: { id: item.id },
      data: {
        errorMessage: UNDERSTANDING_FAILED + "：无有效摘要或分析",
        ...(item.summaryStatus === "pending" ? { summaryStatus: "failed" as const } : {}),
        ...(item.analysisStatus === "pending" ? { analysisStatus: "failed" as const } : {}),
      },
      include: { source: true },
    });
    if (item.status === "failed" || item.processingAttemptCount > 0) {
      await syncItemProcessingRetryState(item.id);
    }
    return { item: updated, failedFields };
  }
  const candidate: AggregationReparseCandidate = {
    id: item.id,
    sourceId: item.sourceId,
    originalTitle: item.originalTitle,
    originalUrl: item.originalUrl,
    clusterId: item.clusterId,
    publishedAt: item.publishedAt,
    publishedAtKnown: item.publishedAtKnown,
    fullText: item.fullText,
    rssContent: item.rssContent,
    rssExcerpt: item.rssExcerpt,
    source: { name: item.source.name },
  };
  const affectedClusterIds = new Set<string>();
  if (previousClusterId) {
    affectedClusterIds.add(previousClusterId);
  }

  // 时效过时判定与入库主路径保持一致；管理员已恢复的条目不再次打回。
  const staleness = item.moderationStatus !== "filtered" && item.status !== "filtered" && understanding.diagnostics.analysisValid
    ? evaluateStaleContent({
        eventDate: understanding.eventSignature?.eventDate,
        publishedAt: item.publishedAt,
        publishedAtKnown: item.publishedAtKnown,
        restoredByAdminAt: item.restoredByAdminAt,
        referenceAt: new Date(),
        contentText: [item.originalTitle, item.rssContent, item.rssExcerpt, item.fullText]
          .filter(Boolean)
          .join("\n"),
      })
    : null;
  const moderationStatus = staleness?.stale ? "filtered" : item.status === "filtered" ? "filtered" : item.moderationStatus;
  const moderationReason = staleness?.stale
    ? STALE_CONTENT_MODERATION_REASON
    : item.moderationReason;
  const moderationDetail = staleness?.stale ? staleness.detail : item.moderationDetail;
  const stalenessFilterReason = staleness?.stale ? staleness.reason : null;
  const analysisStatus = understanding.diagnostics.analysisValid ? "succeeded" : "failed";
  const summaryStatus = understanding.diagnostics.summaryValid || item.summaryStatus === "succeeded" ? "succeeded" : "failed";
  const aggregationIsValid = aggregationDetectionEnabled && understanding.diagnostics.aggregationValid;

  if (!understanding.diagnostics.analysisValid ||
      (item.status !== "failed" && aggregationDetectionEnabled && !understanding.diagnostics.aggregationValid)) {
    const aggregationInvalid =
      aggregationDetectionEnabled && !understanding.diagnostics.aggregationValid;
    // An aggregation parent with live split children keeps its split even when
    // this understanding attempt fails to confirm the aggregation.
    const preserveSplit = aggregationInvalid && hasActiveSplitChildren;
    const updated = await prisma.item.update({
      where: { id: item.id },
      data: {
        summaryText,
        summaryStatus,
        ...(item.status === "failed" ? { status: "processed" as const } : {}),
        ...(!understanding.diagnostics.analysisValid && item.analysisStatus !== "succeeded"
          ? { analysisStatus: "failed" as const, aiProcessedAt: null }
          : {}),
        ...(aggregationInvalid
          ? {
              aggregationCheckedAt: new Date(),
              ...(preserveSplit
                ? {}
                : { aggregationParseStatus: AGGREGATION_PARSE_STATUS.failed }),
            }
          : {}),
        errorMessage: preserveSplit
          ? `统一条目理解部分字段无效：${failedFields.join(", ")}（聚合解析未确认，保留现有拆分）`
          : `统一条目理解部分字段无效：${failedFields.join(", ")}`,
      },
      include: { source: true },
    });

    if (preserveSplit) {
      const staleChildren = await filterStaleAggregationChildren({ parentItemId: item.id });
      for (const clusterId of staleChildren.clusterIds) await recomputeCluster(clusterId, aiProvider);
      if (staleChildren.filteredCount > 0) invalidateDailyReportCache();
    }
    if (previousClusterId && understanding.diagnostics.summaryValid) {
      await recomputeCluster(previousClusterId, aiProvider);
    }
    invalidateFeedCache();
    invalidateEventBriefingCache();
    await syncItemProcessingRetryState(item.id);

    return { item: updated, failedFields };
  }

  const isAggregation = Boolean(
    aggregationIsValid &&
    moderationStatus !== "filtered" &&
    understanding.aggregation.isAggregation,
  );
  let regularAggregationParseStatus = aggregationIsValid
    ? AGGREGATION_PARSE_STATUS.notAggregation
    : AGGREGATION_PARSE_STATUS.failed;

  if (isAggregation) {
    await prisma.item.update({
      where: { id: item.id },
      data: {
        translatedTitle:
          shouldTranslateTitle(item.originalTitle)
            ? understanding.translatedTitle?.trim() || item.originalTitle
            : item.translatedTitle,
        summaryText,
        summaryStatus,
        analysisStatus,
        status: "processed",
        moderationStatus,
        moderationReason,
        moderationDetail,
        filterReason: stalenessFilterReason ?? item.filterReason,
        qualityScore: understanding.qualityScore,
        qualityRationale: understanding.qualityRationale,
        ...serializeEventSignature(understanding.eventSignature),
        isAggregation: true,
        aggregationCheckedAt: new Date(),
        aggregationParseStatus: AGGREGATION_PARSE_STATUS.detected,
        aiProcessedAt: analysisStatus === "succeeded" ? new Date() : null,
        clusterId: null,
        manualClusterAssignedAt: null,
        errorMessage: null,
      },
    });
    await replaceItemEntitiesSafely(item.id, []);

    const reparseResult = await reparseAggregationCandidate(candidate, {
      aiProvider,
      retireExistingChildrenOnNotAggregation: false,
      retireExistingChildrenOnFailure: false,
      trackRetiredChildClusters: true,
      understanding,
    });

    if (reparseResult.status === "parsed") {
      const staleChildren = await filterStaleAggregationChildren({ parentItemId: item.id });
      for (const clusterId of staleChildren.clusterIds) {
        reparseResult.affectedClusterIds.add(clusterId);
      }
      for (const clusterId of reparseResult.affectedClusterIds) {
        await recomputeCluster(clusterId, aiProvider);
      }

      invalidateFeedCache();
      invalidateEventBriefingCache();
      invalidateDailyReportCache();

      const updated = await prisma.item.findUniqueOrThrow({
        where: { id: item.id },
        include: { source: true },
      });
      await syncItemProcessingRetryState(item.id);
      return { item: updated, failedFields };
    }

    if (reparseResult.status === "failed") {
      if (hasActiveSplitChildren) {
        // The pre-reparse update marked the parent "detected"; when the re-split
        // itself fails, the existing children are still the active split, so
        // keep the parse state truthful instead of leaving it stuck retriable.
        await prisma.item.update({
          where: { id: item.id },
          data: {
            aggregationParseStatus: AGGREGATION_PARSE_STATUS.parsed,
          },
        });
        const staleChildren = await filterStaleAggregationChildren({ parentItemId: item.id });
        for (const clusterId of staleChildren.clusterIds) await recomputeCluster(clusterId, aiProvider);
      }
      invalidateFeedCache();
      invalidateEventBriefingCache();
      invalidateDailyReportCache();
      const updated = await prisma.item.findUniqueOrThrow({
        where: { id: item.id },
        include: { source: true },
      });
      await syncItemProcessingRetryState(item.id);
      return { item: updated, failedFields: [...failedFields, "aggregation"] };
    }

    for (const clusterId of reparseResult.affectedClusterIds) {
      affectedClusterIds.add(clusterId);
    }
    regularAggregationParseStatus = AGGREGATION_PARSE_STATUS.notAggregation;
  }

  if (hasActiveSplitChildren && !isAggregation) {
    // New understanding did not confirm aggregation: keep the existing split
    // children and parse state instead of retiring them, and only refresh the
    // content fields that are still valid.
    const nextStatus = moderationStatus === "filtered" ? "filtered" : "processed";
    const updated = await prisma.item.update({
      where: { id: item.id },
      data: {
        translatedTitle:
          shouldTranslateTitle(item.originalTitle)
            ? understanding.translatedTitle?.trim() || item.originalTitle
            : item.translatedTitle,
        summaryText,
        summaryStatus,
        analysisStatus,
        moderationStatus,
        moderationReason,
        moderationDetail,
        filterReason: stalenessFilterReason ?? item.filterReason,
        qualityScore: understanding.qualityScore,
        qualityRationale: understanding.qualityRationale,
        ...serializeEventSignature(understanding.eventSignature),
        aiProcessedAt: analysisStatus === "succeeded" ? new Date() : null,
        status: nextStatus,
        aggregationCheckedAt: aggregationDetectionEnabled ? new Date() : null,
        errorMessage: "统一条目理解未确认聚合，保留现有拆分",
      },
      include: { source: true },
    });
    await replaceItemEntitiesSafely(updated.id, []);
    const staleChildren = await filterStaleAggregationChildren({ parentItemId: item.id });
    for (const clusterId of staleChildren.clusterIds) await recomputeCluster(clusterId, aiProvider);
    invalidateFeedCache();
    invalidateEventBriefingCache();
    if (staleChildren.filteredCount > 0) invalidateDailyReportCache();
    await syncItemProcessingRetryState(item.id);

    return { item: updated, failedFields };
  }

  const nextStatus = moderationStatus === "filtered" ? "filtered" : "processed";
  const regularAggregationFields = aggregationDetectionEnabled
    ? {
        isAggregation: false,
        aggregationCheckedAt: new Date(),
        aggregationParseStatus: regularAggregationParseStatus,
      }
    : {
        isAggregation: false,
        aggregationCheckedAt: null,
        aggregationParseStatus: null,
      };

  const updated = await prisma.item.update({
    where: { id: item.id },
    data: {
      translatedTitle:
        shouldTranslateTitle(item.originalTitle)
          ? understanding.translatedTitle?.trim() || item.originalTitle
          : item.translatedTitle,
      summaryText,
      summaryStatus,
      analysisStatus,
      moderationStatus,
      moderationReason,
      moderationDetail,
      filterReason: stalenessFilterReason ?? item.filterReason,
      qualityScore: understanding.qualityScore,
      qualityRationale: understanding.qualityRationale,
      ...serializeEventSignature(understanding.eventSignature),
      aiProcessedAt: analysisStatus === "succeeded" ? new Date() : null,
      status: nextStatus,
      clusterId: null,
      manualClusterAssignedAt: null,
      errorMessage: null,
      ...regularAggregationFields,
    },
    include: { source: true },
  });
  await replaceItemEntitiesSafely(
    updated.id,
    nextStatus === "processed" && analysisStatus === "succeeded"
      ? getItemEntityNamesFromEvent(understanding.eventSignature)
      : [],
  );

  if (aggregationDetectionEnabled || item.isAggregation) {
    for (const clusterId of await collectAggregationChildClusterIds(item.id)) {
      affectedClusterIds.add(clusterId);
    }
    await retireAggregationChildItems(item.id);
  }

  if (moderationStatus === "filtered") {
    if (previousClusterId) {
      affectedClusterIds.add(previousClusterId);
    }
  } else {
    const assignment = await assignItemToCluster(updated.id, {
      eventSignature: understanding.eventSignature,
      aiProvider,
    });
    if (assignment.clusterId) {
      affectedClusterIds.add(assignment.clusterId);
    }
  }

  for (const clusterId of affectedClusterIds) {
    await recomputeCluster(clusterId, aiProvider);
  }

  invalidateFeedCache();
  invalidateEventBriefingCache();
  if (aggregationDetectionEnabled || item.isAggregation) {
    invalidateDailyReportCache();
  }

  const result = await prisma.item.findUniqueOrThrow({
    where: { id: updated.id },
    include: { source: true },
  });
  await syncItemProcessingRetryState(result.id);
  return { item: result, failedFields };
}

const CLEANUP_BATCH_SIZE = 5000;
const REPARSE_AGGREGATIONS_BATCH_SIZE = 200;
const REPARSE_AGGREGATIONS_MIN_TEXT_CHARS = 40;

export type ItemCleanupPlan = {
  cutoff: Date;
  estimatedTotal: number;
  affectedClusterIds: string[];
};

export async function prepareItemCleanup(): Promise<ItemCleanupPlan> {
  const schedule = await ensureDefaultItemCleanupSchedule();
  const cutoff = new Date(Date.now() - schedule.cleanupRetentionDays * 24 * 60 * 60 * 1000);
  const itemsToClean = await prisma.item.findMany({
    where: { createdAt: { lt: cutoff } },
    select: { clusterId: true },
  });
  return {
    cutoff,
    estimatedTotal: itemsToClean.length,
    affectedClusterIds: [...new Set(itemsToClean.map((item) => item.clusterId).filter(Boolean))] as string[],
  };
}

export async function deleteExpiredItems(
  plan: ItemCleanupPlan,
  options?: { checkCancellation?: () => Promise<void>; onProgress?: (deleted: number, total: number) => Promise<void> },
) {
  let totalDeleted = 0;
  while (true) {
    await options?.checkCancellation?.();
    const batchItems = await prisma.item.findMany({
      where: { createdAt: { lt: plan.cutoff } },
      include: { source: { select: { name: true } } },
      take: CLEANUP_BATCH_SIZE,
    });
    if (batchItems.length === 0) break;
    await archiveItemDedupeHistories(batchItems, plan.cutoff);
    const deleted = await prisma.item.deleteMany({ where: { id: { in: batchItems.map((item) => item.id) } } });
    totalDeleted += deleted.count;
    await options?.onProgress?.(totalDeleted, plan.estimatedTotal);
  }
  return totalDeleted;
}

// LibSQL persists JSONB, older stores may contain JSON text. Strict validation
// before extraction keeps malformed rows out of both maintenance paths.
const validSnapshot = Prisma.sql`CASE WHEN json_valid(snapshot, 9) THEN snapshot END`;
const terminalSnapshot = Prisma.sql`
  json_extract(${validSnapshot}, '$.status') IN ('success', 'failed', 'canceled', 'tripwire', 'bailed')
  AND EXISTS (
    SELECT 1 FROM background_task_runs AS task
    WHERE task.id = json_extract(${validSnapshot}, '$.context.input.taskRunId')
      AND task.kind = workflow_name AND task.finishedAt IS NOT NULL
      AND task.status IN ('succeeded', 'partial', 'failed', 'cancelled')
      AND CASE WHEN json_valid(task.pipelineCheckpointJson) THEN
        json_extract(task.pipelineCheckpointJson, '$.__mastra.step.taskRunId') = task.id
        AND json_extract(task.pipelineCheckpointJson, '$.__mastra.step.workflowRunId') = run_id
        AND json_extract(task.pipelineCheckpointJson, '$.__mastra.step.workflowId') = workflow_name
      END
  )`;

export function snapshotRetention(now = new Date()) {
  const days = Number(process.env.WORKFLOW_SNAPSHOT_RETENTION_DAYS ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error("WORKFLOW_SNAPSHOT_RETENTION_DAYS must be between 1 and 365");
  }
  return { days, cutoff: new Date(now.getTime() - days * 86400000).toISOString() };
}

export async function summarizeWorkflowSnapshots(db: PrismaClient, now: Date) {
  const { cutoff } = snapshotRetention(now);
  return db.$queryRaw`
    SELECT workflow_name, typeof(snapshot) AS storage,
      CASE WHEN NOT json_valid(snapshot, 9) THEN 'invalid'
           WHEN json_extract(snapshot, '$.status') IN ('success','failed','canceled','tripwire','bailed',
             'running','waiting','suspended','pending','paused','skipped') THEN json_extract(snapshot, '$.status')
           ELSE 'unknown' END AS status,
      CASE WHEN julianday(updatedAt) IS NULL THEN 'unknown'
           WHEN julianday(updatedAt) < julianday(${cutoff}) THEN 'expired' ELSE 'recent' END AS age,
      count(*) AS records, sum(length(CAST(snapshot AS BLOB))) AS bytes,
      max(length(CAST(snapshot AS BLOB))) AS largest,
      sum(CASE WHEN julianday(updatedAt) < julianday(${cutoff}) AND ${terminalSnapshot} THEN 1 ELSE 0 END) AS eligible
    FROM mastra_workflow_snapshot GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`;
}

export async function pruneTerminalWorkflowSnapshots(options: {
  db?: PrismaClient;
  now?: Date;
  checkCancellation?: () => Promise<void>;
} = {}) {
  const db = options.db ?? prisma;
  const { days, cutoff } = snapshotRetention(options.now);
  const result = { deleted: 0, bytes: 0, days };
  const tables = await db.$queryRaw<unknown[]>`SELECT 1 FROM sqlite_master WHERE type='table' AND name='mastra_workflow_snapshot'`;
  if (!tables.length) return result;

  const eligible = Prisma.sql`julianday(updatedAt) < julianday(${cutoff}) AND ${terminalSnapshot}`;
  let cursor = BigInt(0);
  for (;;) {
    await options.checkCancellation?.();
    const rows = await db.$queryRaw<{
      cursor: bigint; workflow_name: string; run_id: string; stamp: string; removable: bigint;
    }[]>`SELECT rowid AS cursor, workflow_name, run_id, CAST(updatedAt AS TEXT) AS stamp,
               CASE WHEN ${eligible} THEN 1 ELSE 0 END AS removable
        FROM mastra_workflow_snapshot WHERE rowid > ${cursor}
        ORDER BY rowid LIMIT 16`;
    if (!rows.length) return result;
    cursor = rows[rows.length - 1].cursor;
    const candidates = rows.filter(row => Number(row.removable) === 1);
    if (!candidates.length) continue;
    await options.checkCancellation?.();
    // One atomic write per page. Recheck both lifecycles and the exact
    // observed revision inside the write, counting only rows actually removed.
    const keys = candidates.map(row => Prisma.sql`(${row.workflow_name}, ${row.run_id}, ${row.stamp})`);
    const removed = await db.$queryRaw<{ bytes: bigint }[]>`
      DELETE FROM mastra_workflow_snapshot
      WHERE rowid IN (${Prisma.join(candidates.map(row => row.cursor))})
        AND (workflow_name, run_id, updatedAt) IN (VALUES ${Prisma.join(keys)})
        AND ${eligible}
      RETURNING length(CAST(snapshot AS BLOB)) AS bytes`;
    result.deleted += removed.length;
    for (const row of removed) result.bytes += Number(row.bytes);
  }
}

export async function finalizeItemCleanup(
  plan: ItemCleanupPlan,
  totalDeleted: number,
  prunedSnapshots = 0,
) {
  for (const clusterId of plan.affectedClusterIds) {
    await recomputeCluster(clusterId);
  }
  invalidateFeedCache();
  invalidateEventBriefingCache();
  return { totalDeleted, affectedClusterCount: plan.affectedClusterIds.length, prunedSnapshots };
}


function serializeParsedEventSignature(input: {
  eventType?: string | null;
  eventSubject?: string | null;
  eventAction?: string | null;
  eventObject?: string | null;
  eventDate?: string | null;
} | null | undefined): AiEventSignature | null {
  if (!input) {
    return null;
  }
  return {
    eventType: normalizeStoredEventType(input.eventType ?? null),
    eventSubject: input.eventSubject ?? null,
    eventAction: input.eventAction ?? null,
    eventObject: input.eventObject ?? null,
    eventDate: input.eventDate ?? null,
  };
}

function isCompleteParsedAggregation(
  parsed: ItemUnderstandingResult["aggregation"] | null | undefined,
): parsed is ItemUnderstandingResult["aggregation"] & {
  events: Array<AiEventSignature & { oneLiner: string; qualityScore: number }>;
} {
  return Boolean(parsed && parsed.events && parsed.events.length > 0);
}

async function collectAggregationChildClusterIds(parentItemId: string) {
  const [linkedChildren, legacyChildren] = await Promise.all([
    prisma.aggregationSplitLink.findMany({
      where: { parentItemId },
      select: {
        child: {
          select: {
            clusterId: true,
          },
        },
      },
    }),
    prisma.item.findMany({
      where: { parentItemId },
      select: { clusterId: true },
    }),
  ]);

  return [
    ...linkedChildren.map((link) => link.child.clusterId),
    ...legacyChildren.map((child) => child.clusterId),
  ].filter((clusterId): clusterId is string => Boolean(clusterId));
}

async function markAggregationCandidateNotAggregation(
  candidate: AggregationReparseCandidate,
  options?: { retireExistingChildren?: boolean },
) {
  const affectedClusterIds = new Set<string>();
  if (candidate.clusterId) {
    affectedClusterIds.add(candidate.clusterId);
  }

  if (options?.retireExistingChildren) {
    for (const clusterId of await collectAggregationChildClusterIds(candidate.id)) {
      affectedClusterIds.add(clusterId);
    }
    await retireAggregationChildItems(candidate.id);
  }

  await prisma.item.update({
    where: { id: candidate.id },
    data: {
      isAggregation: false,
      aggregationCheckedAt: new Date(),
      aggregationParseStatus: AGGREGATION_PARSE_STATUS.notAggregation,
    },
  });

  return affectedClusterIds;
}

async function reparseAggregationCandidate(
  candidate: AggregationReparseCandidate,
  options: {
    aiProvider: AiProvider;
    retireExistingChildrenOnNotAggregation?: boolean;
    retireExistingChildrenOnFailure?: boolean;
    trackRetiredChildClusters?: boolean;
    understanding?: ItemUnderstandingResult;
  },
): Promise<AggregationReparseResult> {
  const affectedClusterIds = new Set<string>();
  if (candidate.clusterId) {
    affectedClusterIds.add(candidate.clusterId);
  }

  const understandingInput = buildItemUnderstandingInput({
    fullText: candidate.fullText,
    rssContent: candidate.rssContent,
    rssExcerpt: candidate.rssExcerpt,
    originalTitle: candidate.originalTitle,
  });

  if (understandingInput.length < REPARSE_AGGREGATIONS_MIN_TEXT_CHARS) {
    const retiredClusterIds = await markAggregationCandidateNotAggregation(candidate, {
      retireExistingChildren: options.retireExistingChildrenOnNotAggregation,
    });
    for (const clusterId of retiredClusterIds) {
      affectedClusterIds.add(clusterId);
    }
    return {
      status: "not_aggregation",
      childItemIds: [],
      affectedClusterIds,
      errorMessage: null,
    };
  }

  try {
    const understanding = options.understanding ?? await options.aiProvider.understandItem(
      understandingInput,
      {
        title: candidate.originalTitle,
        sourceName: candidate.source.name,
        publishedAt: candidate.publishedAt.toISOString().slice(0, 10),
        translateTitle: shouldTranslateTitle(candidate.originalTitle),
      },
    );
    if (!hasUsableUnderstanding(understanding) || !understanding.diagnostics.aggregationValid) {
      throw new Error("Unified item understanding returned an invalid aggregation result");
    }
    const parsedAggregation = understanding.aggregation;

    if (!isCompleteParsedAggregation(parsedAggregation)) {
      const retiredClusterIds = await markAggregationCandidateNotAggregation(candidate, {
        retireExistingChildren: options.retireExistingChildrenOnNotAggregation,
      });
      for (const clusterId of retiredClusterIds) {
        affectedClusterIds.add(clusterId);
      }
      return {
        status: "not_aggregation",
        childItemIds: [],
        affectedClusterIds,
        errorMessage: null,
      };
    }

    if (options.trackRetiredChildClusters) {
      for (const clusterId of await collectAggregationChildClusterIds(candidate.id)) {
        affectedClusterIds.add(clusterId);
      }
    }
    await retireAggregationChildItems(candidate.id);

    const { childItemIds } = await persistAggregationChildItems({
      sourceId: candidate.sourceId,
      parent: {
        id: candidate.id,
        originalUrl: candidate.originalUrl,
        originalTitle: candidate.originalTitle,
      },
      publishedAt: candidate.publishedAt,
      publishedAtKnown: candidate.publishedAtKnown,
      events: parsedAggregation.events.map((event) => ({
        eventType: event.eventType,
        eventTypeRaw: event.eventTypeRaw ?? null,
        eventSubject: event.eventSubject,
        eventAction: event.eventAction,
        eventObject: event.eventObject,
        eventDate: event.eventDate,
        title: event.title,
        oneLiner: event.oneLiner,
        qualityScore: event.qualityScore,
        sourceUrl: event.sourceUrl,
      })),
    });

    const assignmentCoordinator = createClusterAssignmentCoordinator();
    const failedChildIds: string[] = [];
    for (const childId of childItemIds) {
      try {
        const assignment = await assignItemToCluster(childId, {
          aiProvider: options.aiProvider,
          coordinator: assignmentCoordinator,
          aggregationEnabled: true,
        });
        if (assignment.clusterId) {
          affectedClusterIds.add(assignment.clusterId);
        }
      } catch (assignError) {
        failedChildIds.push(childId);
        console.error(`[Item Reparse] cluster assignment failed for ${childId}:`, assignError);
      }
    }
    if (failedChildIds.length > 0) {
      throw new Error(`Aggregation child cluster assignment failed: ${failedChildIds.join(",")}`);
    }

    const mainEvent = serializeParsedEventSignature(parsedAggregation.mainEvent);
    await prisma.item.update({
      where: { id: candidate.id },
      data: {
        isAggregation: true,
        aggregationCheckedAt: new Date(),
        aggregationParseStatus: AGGREGATION_PARSE_STATUS.parsed,
        eventType: mainEvent?.eventType ?? null,
        eventSubject: mainEvent?.eventSubject ?? null,
        eventAction: mainEvent?.eventAction ?? null,
        eventObject: mainEvent?.eventObject ?? null,
        eventDate: mainEvent?.eventDate ?? null,
        clusterId: null,
        manualClusterAssignedAt: null,
        qualityScore: Math.max(...parsedAggregation.events.map((event) => event.qualityScore)),
        qualityRationale: "聚合内容重拆后取主事件签名",
        aiProcessedAt: new Date(),
      },
    });

    return {
      status: "parsed",
      childItemIds,
      affectedClusterIds,
      errorMessage: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown reparse error";
    const diagnosis = understandingFailure(error);

    if (options.retireExistingChildrenOnFailure) {
      for (const clusterId of await collectAggregationChildClusterIds(candidate.id)) {
        affectedClusterIds.add(clusterId);
      }
      await retireAggregationChildItems(candidate.id);
    }

    await prisma.item.update({
      where: { id: candidate.id },
      data: {
        aggregationCheckedAt: new Date(),
        aggregationParseStatus: AGGREGATION_PARSE_STATUS.failed,
        ...(diagnosis.startsWith(UNDERSTANDING_BLOCKED) ? { errorMessage: diagnosis } : {}),
      },
    });

    return {
      status: "failed",
      childItemIds: [],
      affectedClusterIds,
      errorMessage: message,
    };
  }
}

/**
 * Backfill task that re-runs unified item understanding for items from sources
 * opted into aggregation detection. Selects items where the source has
 * aggregationDetectionEnabled=true, the item has not been checked or is in a
 * retriable parse state, and useful source text is available.
 */
export type ItemReparseWorkflowPayload = {
  candidateIds: string[];
  affectedClusterIds: string[];
  processedCount: number;
  reparsedCount: number;
};

async function listItemReparseCandidates(candidateIds?: string[]) {
  return prisma.item.findMany({
    where: {
      ...(candidateIds ? { id: { in: candidateIds } } : {}),
      status: "processed",
      OR: [
        { isAggregation: false, aggregationParseStatus: null },
        { aggregationParseStatus: { in: RETRIABLE_AGGREGATION_PARSE_STATUSES } },
      ],
      NOT: { AND: [{ errorMessage: { not: null } }, { errorMessage: { startsWith: UNDERSTANDING_BLOCKED } }] },
      AND: [{ OR: [{ fullText: { not: null } }, { rssContent: { not: null } }, { rssExcerpt: { not: null } }] }],
      source: { is: { aggregationDetectionEnabled: true, enabled: true } },
    },
    select: {
      id: true,
      sourceId: true,
      originalTitle: true,
      originalUrl: true,
      clusterId: true,
      publishedAt: true,
      publishedAtKnown: true,
      fullText: true,
      rssContent: true,
      rssExcerpt: true,
      source: { select: { name: true } },
    },
    orderBy: { publishedAt: "desc" },
    take: REPARSE_AGGREGATIONS_BATCH_SIZE,
  });
}

function isItemReparseWorkflowPayload(value: unknown): value is ItemReparseWorkflowPayload {
  return Boolean(
    value
    && typeof value === "object"
    && Array.isArray((value as Partial<ItemReparseWorkflowPayload>).candidateIds)
    && Array.isArray((value as Partial<ItemReparseWorkflowPayload>).affectedClusterIds)
    && typeof (value as Partial<ItemReparseWorkflowPayload>).processedCount === "number"
    && typeof (value as Partial<ItemReparseWorkflowPayload>).reparsedCount === "number",
  );
}

export async function executeItemReparseWorkflowStage(
  stage: "read" | "ai_call" | "cluster_finalize",
  payload?: unknown,
  options?: {
    onAiUsage?: (usage: TaskAiUsageSnapshot) => Promise<void>;
  },
): Promise<ItemReparseWorkflowPayload> {
  const currentPayload = isItemReparseWorkflowPayload(payload)
    ? payload
    : { candidateIds: [], affectedClusterIds: [], processedCount: 0, reparsedCount: 0 };
  if (stage === "read") {
    const candidates = await listItemReparseCandidates();
    return { ...currentPayload, candidateIds: candidates.map((candidate) => candidate.id) };
  }
  if (stage === "cluster_finalize") {
    for (const clusterId of currentPayload.affectedClusterIds) await recomputeCluster(clusterId);
    invalidateFeedCache();
    invalidateEventBriefingCache();
    return currentPayload;
  }
  const runtimeConfig = await getIngestionRuntimeConfig();
  const aiUsage = createTaskAiUsageTracker(currentPayload.candidateIds.length, "item_understanding");
  const baseAiProvider = createAiProvider(runtimeConfig.modelApi, {
    itemUnderstanding: runtimeConfig.selectedPromptConfigs?.itemUnderstanding,
  }, undefined, {
    aggregationSplitMaxEvents: runtimeConfig.ingestion.aggregationSplitMaxEvents,
    onUsage: (usage, usageKey) => aiUsage.addUsageByKey(usageKey, usage),
  });
  const aiProvider = aiUsage.wrapProvider(baseAiProvider);
  const candidates = await listItemReparseCandidates(currentPayload.candidateIds);
  const affectedClusterIds = new Set(currentPayload.affectedClusterIds);
  let reparsedCount = currentPayload.reparsedCount;
  for (const candidate of candidates) {
    const result = await reparseAggregationCandidate(candidate, { aiProvider });
    for (const clusterId of result.affectedClusterIds) affectedClusterIds.add(clusterId);
    if (result.status === "parsed") reparsedCount += 1;
  }
  const result = {
    candidateIds: currentPayload.candidateIds,
    affectedClusterIds: [...affectedClusterIds],
    processedCount: candidates.length,
    reparsedCount,
  };
  await options?.onAiUsage?.(aiUsage.snapshot());
  return result;
}
