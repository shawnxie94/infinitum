import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getSourceMonitorSnapshot } from "@/lib/source-monitor/service";
import { listAdminEntitySuggestions } from "@/lib/entities/service";
import type { BackgroundTaskRunStatus } from "@/lib/tasks/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIONABLE_MONITOR_RANGE_DAYS = [1, 3, 7] as const;
const AUTO_ENTITY_CONFIDENCE_THRESHOLD = 0.98;
const MIN_ENTITY_SUGGESTION_AFFECTED_COUNT = 3;
const AI_TELEMETRY_STAGE_KINDS = new Set(["item_reanalyze", "item_regenerate_summary", "item_regenerate_translation", "item_processing_recovery", "item_reparse_aggregations", "daily_report_generate"]);

export type ActionableMonitorRangeDays = (typeof ACTIONABLE_MONITOR_RANGE_DAYS)[number];
export type ActionableMonitorSeverity = "critical" | "warning" | "info";
export type ActionableMonitorCategory = "source" | "content" | "entity" | "cluster" | "split" | "task";

export type ActionableMonitorItem = {
  id: string;
  category: ActionableMonitorCategory;
  severity: ActionableMonitorSeverity;
  title: string;
  description: string;
  count: number;
  href: string;
  actionLabel: string;
  details: string[];
};

export type ActionableMonitorSnapshot = {
  generatedAt: string;
  rangeDays: ActionableMonitorRangeDays;
  since: string;
  totalCount: number;
  criticalCount: number;
  warningCount: number;
  items: ActionableMonitorItem[];
};

export function normalizeActionableMonitorRangeDays(value: number | string | null | undefined): ActionableMonitorRangeDays {
  const normalizedValue = typeof value === "string" ? Number(value) : value;
  return ACTIONABLE_MONITOR_RANGE_DAYS.includes(normalizedValue as ActionableMonitorRangeDays)
    ? (normalizedValue as ActionableMonitorRangeDays)
    : 1;
}

function getTaskHref(status: BackgroundTaskRunStatus, rangeDays: ActionableMonitorRangeDays) {
  return `/admin?tab=monitoring&section=tasks&status=${status}&rangeDays=${rangeDays}`;
}

function parseStageKeys(value: string | null) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.flatMap((entry) => (
          entry && typeof entry === "object" && typeof (entry as { key?: unknown }).key === "string"
            ? [(entry as { key: string }).key]
            : []
        ))
      : [];
  } catch {
    return [];
  }
}

export function hasMissingAiTelemetry(task: {
  kind: string;
  progressTotal: number;
  aiCallCountActual: number;
  aiCallCountEstimated: number;
  stageTimingsJson: string | null;
}) {
  if (!AI_TELEMETRY_STAGE_KINDS.has(task.kind) || task.progressTotal <= 0) return false;
  if (task.aiCallCountActual > 0 || task.aiCallCountEstimated > 0) return false;
  const stages = parseStageKeys(task.stageTimingsJson);
  const expectedStages = task.kind === "daily_report_generate"
    ? ["assess", "plan", "write", "review"]
    : ["ai_call"];
  return stages.some((stage) => expectedStages.includes(stage));
}

// Match listClusterReviewCandidates, including its inner joins that exclude orphan decisions.
// The monitor only needs aggregate counts, so avoid loading titles or decision details.
export async function countClusterReviews(db: Prisma.TransactionClient, since?: Date) {
  const createdAtFilter = since
    ? Prisma.sql`AND d."createdAt" >= ${since.getTime()}`
    : Prisma.empty;
  const [row] = await db.$queryRaw<{ total: bigint; pairs: bigint }[]>`
    SELECT COUNT(*) AS total, COUNT(DISTINCT d."pairKey") AS pairs
    FROM "cluster_decisions" d
    INNER JOIN "content_clusters" left_cluster ON left_cluster.id = d."leftClusterId"
    INNER JOIN "content_clusters" right_cluster ON right_cluster.id = d."rightClusterId"
    WHERE d."kind" = ${"cluster_pair"}
      AND d."relation" IN (${Prisma.join(["same_event", "uncertain"])})
      AND d."appliedAt" IS NULL
      AND d."leftClusterId" IS NOT NULL
      AND d."rightClusterId" IS NOT NULL
      ${createdAtFilter}
  `;
  return { total: Number(row.total), distinctPairs: Number(row.pairs) };
}

export const priorityEntityWhere = {
  status: "active",
  confidence: { gte: AUTO_ENTITY_CONFIDENCE_THRESHOLD },
  affectedItemCount: { gte: MIN_ENTITY_SUGGESTION_AFFECTED_COUNT },
};

export const splitReviewWhere = {
  isAggregation: true,
  aggregationParseStatus: { in: ["detected", "parsed", "failed"] },
};

export const issueTaskStatuses = ["failed", "partial"] as const;

export async function getActionableMonitorSnapshot(
  now = new Date(),
  options?: { rangeDays?: number | string | null },
): Promise<ActionableMonitorSnapshot> {
  const rangeDays = normalizeActionableMonitorRangeDays(options?.rangeDays);
  const since = new Date(now.getTime() - rangeDays * DAY_MS);
  const [
    sourceSnapshot,
    filteredItemCount,
    entitySuggestions,
    autoMergeableEntityCount,
    clusterReview,
    aggregationSplitCounts,
    recentIssueTaskCount,
    recentFailedTaskCount,
    telemetryCandidates,
  ] = await Promise.all([
    getSourceMonitorSnapshot(now, { page: 1, pageSize: 1 }),
    prisma.item.count({
      where: {
        moderationStatus: "filtered",
        updatedAt: { gte: since },
      },
    }),
    listAdminEntitySuggestions({ page: 1, pageSize: 1, sort: "confidence_desc" }),
    prisma.entitySuggestionCandidate.count({
      where: priorityEntityWhere,
    }),
    countClusterReviews(prisma, since),
    prisma.item.groupBy({
      by: ["aggregationParseStatus"],
      where: {
        ...splitReviewWhere,
        updatedAt: { gte: since },
      },
      _count: { id: true },
    }),
    prisma.backgroundTaskRun.count({
      where: {
        status: { in: [...issueTaskStatuses] },
        startedAt: { gte: since },
      },
    }),
    prisma.backgroundTaskRun.count({
      where: {
        status: "failed",
        startedAt: { gte: since },
      },
    }),
    prisma.backgroundTaskRun.findMany({
      where: {
        status: { in: ["succeeded", "partial"] },
        startedAt: { gte: since },
      },
      select: {
        id: true,
        kind: true,
        progressTotal: true,
        aiCallCountActual: true,
        aiCallCountEstimated: true,
        stageTimingsJson: true,
      },
      orderBy: { startedAt: "desc" },
      take: 100,
    }),
  ]);

  const sourceAttentionCount = sourceSnapshot.health.attentionSources?.length ?? 0;
  const sourceDetails = (sourceSnapshot.health.attentionSources ?? []).slice(0, 3).map((source) => {
    const reasons = source.attentionReasons?.join("、") || "需要巡检";
    return `${source.name}：${reasons}`;
  });
  const items: ActionableMonitorItem[] = [];

  if (sourceAttentionCount > 0) {
    items.push({
      id: "sources",
      category: "source",
      severity: sourceSnapshot.health.failedCount > 0 ? "critical" : "warning",
      title: "异常信息源",
      description: `${sourceAttentionCount} 个启用信息源当前需要处理，优先看抓取失败、未巡检和长期无新增。`,
      count: sourceAttentionCount,
      href: "/admin?tab=monitoring&section=dashboard&sourceSummary=open",
      actionLabel: "查看",
      details: sourceDetails,
    });
  }

  if (filteredItemCount > 0) {
    items.push({
      id: "filtered-content",
      category: "content",
      severity: "info",
      title: "过滤内容复核",
      description: `近 ${rangeDays} 天有 ${filteredItemCount} 条过滤内容可复核，重点看是否误伤。`,
      count: filteredItemCount,
      href: `/admin?tab=monitoring&section=content&view=filtered&rangeDays=${rangeDays}`,
      actionLabel: "查看",
      details: [],
    });
  }

  if (entitySuggestions.totalCount > 0) {
    items.push({
      id: "entities",
      category: "entity",
      severity: autoMergeableEntityCount > 0 ? "warning" : "info",
      title: "实体治理建议",
      description:
        autoMergeableEntityCount > 0
          ? `当前有 ${entitySuggestions.totalCount} 条实体建议，其中 ${autoMergeableEntityCount} 条可优先合并。`
          : `当前有 ${entitySuggestions.totalCount} 条实体建议等待复核。`,
      count: entitySuggestions.totalCount,
      href: "/admin?tab=monitoring&section=content&view=entities&suggestions=open",
      actionLabel: "查看",
      details: [],
    });
  }

  const aggregationSplitTotal = aggregationSplitCounts.reduce((sum, entry) => sum + entry._count.id, 0);
  const aggregationSplitCountByStatus = new Map(
    aggregationSplitCounts.map((entry) => [entry.aggregationParseStatus ?? "", entry._count.id]),
  );
  if (aggregationSplitTotal > 0) {
    const failedCount = aggregationSplitCountByStatus.get("failed") ?? 0;
    const detectedCount = aggregationSplitCountByStatus.get("detected") ?? 0;
    items.push({
      id: "aggregation-splits",
      category: "split",
      severity: failedCount > 0 ? "warning" : "info",
      title: "聚合拆分复核",
      description: `近 ${rangeDays} 天有 ${aggregationSplitTotal} 条聚合拆分记录，失败 ${failedCount} 条、待拆分 ${detectedCount} 条。`,
      count: aggregationSplitTotal,
      href: `/admin?tab=monitoring&section=content&view=splits&rangeDays=${rangeDays}`,
      actionLabel: "查看",
      details: [],
    });
  }

  if (clusterReview.total > 0) {
    items.push({
      id: "clusters",
      category: "cluster",
      severity: "warning",
      title: "聚合待定",
      description: `近 ${rangeDays} 天有 ${clusterReview.total} 组聚合合并候选需要确认。`,
      count: clusterReview.total,
      href: `/admin?tab=monitoring&section=content&view=clusters&review=pending&rangeDays=${rangeDays}`,
      actionLabel: "查看",
      details: [],
    });
  }

  const telemetryIssues = telemetryCandidates.filter(hasMissingAiTelemetry);
  if (telemetryIssues.length > 0) {
    items.push({
      id: "ai-telemetry",
      category: "task",
      severity: "critical",
      title: "AI 遥测缺失",
      description: `${telemetryIssues.length} 个已完成任务包含 AI 阶段，但调用数为 0，需要确认 provider 调用或 usage 投影是否丢失。`,
      count: telemetryIssues.length,
      href: getTaskHref("succeeded", rangeDays),
      actionLabel: "查看",
      details: telemetryIssues.slice(0, 5).map((task) => `${task.kind}：${task.id}`),
    });
  }

  if (recentIssueTaskCount > 0) {
    items.push({
      id: "tasks",
      category: "task",
      severity: "critical",
      title: "近期失败任务",
      description: `近 ${rangeDays} 天有 ${recentIssueTaskCount} 个失败或部分成功任务，需要查看错误后决定是否重跑。`,
      count: recentIssueTaskCount,
      href: getTaskHref(recentFailedTaskCount > 0 ? "failed" : "partial", rangeDays),
      actionLabel: "查看",
      details: [],
    });
  }

  const criticalCount = items.filter((item) => item.severity === "critical").length;
  const warningCount = items.filter((item) => item.severity === "warning").length;

  return {
    generatedAt: now.toISOString(),
    rangeDays,
    since: since.toISOString(),
    totalCount: items.reduce((sum, item) => sum + item.count, 0),
    criticalCount,
    warningCount,
    items,
  };
}
