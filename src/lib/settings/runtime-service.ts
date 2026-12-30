import { PromptConfigType } from "@prisma/client";
import { DAILY_REPORT_NEUTRAL_REVIEW_PROMPT } from "@/lib/daily-report/protocol-prompts";

import type { RuntimeConfig } from "@/config/runtime";
import { prisma } from "@/lib/db";
import {
  ensureContentExtractionConfig,
  serializeAdminContentExtractionConfig,
  serializeRuntimeContentExtractionConfig,
} from "@/lib/settings/content-extraction-service";
import { getAiRequestsSettings } from "@/lib/settings/ai-requests-service";
import {
  ensureEventBriefingConfig,
  serializeAdminEventBriefingConfig,
} from "@/lib/settings/event-briefing-service";
import { listAdminHeaderLinks } from "@/lib/settings/header-link-service";
import {
  ensureRuntimeConfigSeeded,
  type RuntimeConfigSeedOptions,
  pickPromptConfigByType,
  resolvePromptSystemPrompt,
  serializeAdminModelApiConfig,
  serializeAdminPromptConfig,
  serializeRuntimeModelApi,
  serializeSelectedPromptConfig,
  toSourceConfig,
} from "@/lib/settings/core";
import type { AdminSettingsSnapshot, ModelApiConfigRow } from "@/lib/settings/types";
import { ensureDefaultDailyReportSchedule, ensureDefaultIngestionSchedule, ensureDefaultItemCleanupSchedule, toTaskScheduleSnapshot } from "@/lib/tasks/service";
import { DEFAULT_INGESTION_SCHEDULE_KEY, DEFAULT_DAILY_REPORT_SCHEDULE_KEY, DEFAULT_ITEM_CLEANUP_SCHEDULE_KEY } from "@/lib/tasks/types";

// 向量模型从模型 API 配置解析：启用中的向量模型行即全局生效（默认标记优先，其次最新创建）
function serializeRuntimeEmbeddingFromModelConfig(
  config: ModelApiConfigRow | null,
): RuntimeConfig["embedding"] {
  if (!config) {
    return {
      enabled: false,
      baseUrl: "",
      apiKey: null,
      modelName: "",
      dimensions: null,
      batchSize: 32,
      timeoutMs: 15_000,
    };
  }

  return {
    enabled: true,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey || null,
    modelName: config.modelName,
    dimensions: config.dimensions,
    batchSize: config.batchSize ?? 32,
    timeoutMs: config.timeoutMs ?? 15_000,
  };
}

export async function getIngestionRuntimeConfig(): Promise<RuntimeConfig> {
  // Runtime reads are the reliable startup path for the standalone Docker
  // server and worker. Keep the migration itself idempotent and restricted to
  // untouched official defaults, but do not skip it here or persisted default
  // templates will remain stale when the instrumentation hook is unavailable.
  await ensureRuntimeConfigSeeded({ migrateDailyReportTemplates: true });

  const [sources, blacklist, defaultModelConfig, embeddingModelConfig, promptConfigs, taskSchedule, contentExtractionConfig] = await Promise.all([
    prisma.source.findMany({
      where: { enabled: true },
      orderBy: { name: "asc" },
    }),
    prisma.blacklistKeyword.findMany({
      orderBy: { keyword: "asc" },
    }),
    prisma.modelApiConfig.findFirst({
      where: {
        type: "chat",
        isEnabled: true,
        isDefault: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.modelApiConfig.findFirst({
      where: {
        type: "embedding",
        isEnabled: true,
      },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    }),
    prisma.promptConfig.findMany({
      where: {
        isDefault: true,
      },
      include: {
        modelApiConfig: true,
      },
      orderBy: [{ createdAt: "asc" }],
    }),
    ensureDefaultIngestionSchedule(),
    ensureContentExtractionConfig(),
  ]);

  if (!defaultModelConfig) {
    throw new Error("缺少启用中的默认模型配置。");
  }

  const enabledPromptConfigs = promptConfigs.filter((config) => config.isEnabled);
  const itemFilterConfig = enabledPromptConfigs.find((config) =>
    config.type === PromptConfigType.item_filter && (!config.modelApiConfigId || config.modelApiConfig?.isEnabled),
  );
  const itemUnderstandingConfig = pickPromptConfigByType(enabledPromptConfigs, PromptConfigType.item_understanding);
  const clusterSummaryConfig = pickPromptConfigByType(enabledPromptConfigs, PromptConfigType.cluster_summary);
  const clusterMatchConfig = pickPromptConfigByType(enabledPromptConfigs, PromptConfigType.cluster_match);
  const clusterMergeConfig = pickPromptConfigByType(enabledPromptConfigs, PromptConfigType.cluster_merge);
  const dailyReportConfig = pickPromptConfigByType(enabledPromptConfigs, PromptConfigType.daily_report);
  const dailyReportReviewConfig = promptConfigs.find(
    (config) => config.type === PromptConfigType.daily_report_review,
  ) ?? null;

  return {
    rssSources: sources.map((source) => toSourceConfig(source)),
    blacklistKeywords: blacklist.map((entry) => entry.keyword),
    ingestion: {
      itemConcurrency: defaultModelConfig.ingestionItemConcurrency,
      sourceConcurrency: taskSchedule.sourceConcurrency,
      fullTextFetchThreshold: taskSchedule.fullTextFetchThreshold,
      perSourceItemLimit: taskSchedule.perSourceItemLimit,
      aggregationSplitMaxEvents: taskSchedule.aggregationSplitMaxEvents,
      processingStartAt: taskSchedule.processingStartAt,
    },
    contentExtraction: serializeRuntimeContentExtractionConfig(contentExtractionConfig),
    embedding: serializeRuntimeEmbeddingFromModelConfig(embeddingModelConfig),
    modelApi: serializeRuntimeModelApi(defaultModelConfig),
    prompts: {
      itemUnderstanding: resolvePromptSystemPrompt(itemUnderstandingConfig),
      clusterSummary: resolvePromptSystemPrompt(clusterSummaryConfig),
      clusterMatch: resolvePromptSystemPrompt(clusterMatchConfig),
      clusterMerge: resolvePromptSystemPrompt(clusterMergeConfig),
      dailyReport: resolvePromptSystemPrompt(dailyReportConfig),
    dailyReportReview: dailyReportReviewConfig
        ? DAILY_REPORT_NEUTRAL_REVIEW_PROMPT
        : "",
    },
    selectedPromptConfigs: {
      itemFilter: itemFilterConfig ? serializeSelectedPromptConfig(itemFilterConfig) : undefined,
      itemUnderstanding: serializeSelectedPromptConfig(itemUnderstandingConfig),
      clusterSummary: serializeSelectedPromptConfig(clusterSummaryConfig),
      clusterMatch: serializeSelectedPromptConfig(clusterMatchConfig),
      clusterMerge: serializeSelectedPromptConfig(clusterMergeConfig),
      dailyReport: serializeSelectedPromptConfig(dailyReportConfig),
      dailyReportReview: dailyReportReviewConfig
        ? {
            ...serializeSelectedPromptConfig(dailyReportReviewConfig),
            systemPrompt: DAILY_REPORT_NEUTRAL_REVIEW_PROMPT,
          }
        : null,
    },
  };
}

export async function initializeRuntime(options: RuntimeConfigSeedOptions = {}) {
  await ensureRuntimeConfigSeeded(options);
  await ensureDefaultIngestionSchedule();
  await ensureDefaultDailyReportSchedule();
  await ensureDefaultItemCleanupSchedule();
  await ensureContentExtractionConfig();
  await ensureEventBriefingConfig();
}

// 内部兼容入口保留自愈，管理预览不持久化日报模板迁移。
export async function getAdminSettings(): Promise<AdminSettingsSnapshot> {
  await initializeRuntime({ migrateDailyReportTemplates: false });
  return readAdminSettings();
}

export async function readAdminSettings({ includeSources = true } = {}): Promise<AdminSettingsSnapshot> {
  const [
    modelApiConfigs,
    promptConfigs,
    blacklist,
    groups,
    sources,
    taskSchedule,
    dailyReportSchedule,
    cleanupSchedule,
    contentExtractionConfig,
    eventBriefingConfig,
    headerLinks,
  ] = await Promise.all([
    prisma.modelApiConfig.findMany({
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    }),
    prisma.promptConfig.findMany({
      include: {
        modelApiConfig: {
          select: {
            name: true,
          },
        },
      },
      orderBy: [{ type: "asc" }, { isDefault: "desc" }, { createdAt: "desc" }],
    }),
    prisma.blacklistKeyword.findMany({
      orderBy: { keyword: "asc" },
    }),
    prisma.sourceGroup.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    !includeSources ? [] : prisma.source.findMany({
      include: { group: true },
      orderBy: [{ name: "asc" }],
    }),
    prisma.taskSchedule.findUnique({ where: { key: DEFAULT_INGESTION_SCHEDULE_KEY } }),
    prisma.taskSchedule.findUnique({ where: { key: DEFAULT_DAILY_REPORT_SCHEDULE_KEY } }),
    prisma.taskSchedule.findUnique({ where: { key: DEFAULT_ITEM_CLEANUP_SCHEDULE_KEY } }),
    prisma.contentExtractionConfig.findFirst({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.eventBriefingConfig.findFirst({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    listAdminHeaderLinks(),
  ]);

  if (!taskSchedule || !dailyReportSchedule || !cleanupSchedule || !contentExtractionConfig || !eventBriefingConfig) {
    throw Object.assign(new Error("运行时配置尚未初始化"), { status: 503 });
  }

  const defaultModelConfig = modelApiConfigs.find((config) => config.isDefault && config.type === "chat");
  const latestItemsBySource = sources.length > 0
    ? await prisma.item.groupBy({
      by: ["sourceId"],
      where: { sourceId: { in: sources.map((source) => source.id) } },
      _max: { createdAt: true },
    })
    : [];
  const latestItemCreatedAtBySourceId = new Map(
    latestItemsBySource.map((entry) => [entry.sourceId, entry._max.createdAt]),
  );

  return {
    modelApiConfigs: modelApiConfigs.map(serializeAdminModelApiConfig),
    promptConfigs: promptConfigs
      .filter((config) => config.type !== "entity_alias_check")
      .map((config) => serializeAdminPromptConfig(config, defaultModelConfig)),
    headerLinks,
    eventBriefing: {
      config: serializeAdminEventBriefingConfig(eventBriefingConfig),
    },
    contentExtraction: serializeAdminContentExtractionConfig(contentExtractionConfig),
    aiRequests: await getAiRequestsSettings(),
    blacklistKeywords: blacklist.map((entry) => entry.keyword),
    taskSchedule: toTaskScheduleSnapshot(taskSchedule) as AdminSettingsSnapshot["taskSchedule"],
    dailyReportSchedule: toTaskScheduleSnapshot(dailyReportSchedule) as AdminSettingsSnapshot["dailyReportSchedule"],
    itemCleanupSchedule: toTaskScheduleSnapshot(cleanupSchedule) as AdminSettingsSnapshot["itemCleanupSchedule"],
    groups: groups.map((group) => ({
      id: group.id,
      name: group.name,
      color: group.color,
      sortOrder: group.sortOrder,
    })),
    sources: sources.map((source) => ({
      id: source.id,
      name: source.name,
      rssUrl: source.rssUrl,
      siteUrl: source.siteUrl,
      enabled: source.enabled,
      aiParsingEnabled: source.aiParsingEnabled,
      aggregationEnabled: source.aggregationEnabled,
      aggregationDetectionEnabled: source.aggregationDetectionEnabled,
      weight: source.weight,
      isPrimary: source.isPrimary,
      groupId: source.groupId,
      groupName: source.group?.name ?? null,
      lastItemCreatedAt: latestItemCreatedAtBySourceId.get(source.id)?.toISOString() ?? null,
    })),
  };
}
