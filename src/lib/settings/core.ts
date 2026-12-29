import { DEFAULT_ITEM_UNDERSTANDING_PROMPT, PREVIOUS_UNDERSTANDING_PROTOCOL } from "@/config/item-understanding";
import { JSDOM } from "jsdom";
import { PromptConfigType } from "@prisma/client";

import {
  DEFAULT_CLUSTER_MERGE_PROMPT,
  DEFAULT_ENTITY_ALIAS_CHECK_PROMPT,
  LEGACY_DEFAULT_CLUSTER_MERGE_PROMPT,
  LEGACY_DEFAULT_ITEM_UNDERSTANDING_PROMPT,
  PREVIOUS_DEFAULT_CLUSTER_MERGE_PROMPT,
  PREVIOUS_DEFAULT_CLUSTER_MERGE_PROMPT_LEGACY_REASON_CODE,
  PREVIOUS_DEFAULT_DAILY_REPORT_REVIEW_PROMPT,
  PREVIOUS_DEFAULT_DAILY_REPORT_REVIEW_USER_PROMPT_TEMPLATE,
  PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS,
  VERDICTS_ARRAY_PROTOCOL_CLUSTER_MERGE_PROMPT,
  VERDICT_PROTOCOL_CLUSTER_MERGE_PROMPT,
} from "@/config/prompts";
import { getRuntimeConfig } from "@/config/runtime";
import type { RuntimeConfig } from "@/config/runtime";
import {
  parseQualityRubricJson,
  stringifyQualityRubric,
} from "@/lib/ai/quality-rubric";
import {
  getAiTaskContract,
  isLegacyDefaultAiUserInstruction,
} from "@/lib/ai/configured-contracts";
import { normalizeAiUserInstruction } from "@/lib/ai/contracts";
import { ensureEventTypesRegistrySeeded } from "@/lib/event-types/registry";
import { prisma } from "@/lib/db";
import {
  compileDailyReportTemplatePrompt,
  classifyDailyReportTemplateMigration,
  DEFAULT_DAILY_REPORT_TEMPLATE_JSON,
  parseDailyReportTemplateJson,
  stringifyDailyReportTemplate,
  upgradeDefaultDailyReportTemplate,
} from "@/lib/daily-report/template";
import type { SourceConfig } from "@/lib/feed/types";
import { getDefaultPromptConfigName, getDefaultPromptSampling, getDefaultPromptTemplate } from "@/lib/settings/ai-config";
import type {
  AdminModelApiConfig,
  AdminPromptConfig,
  ConfigurablePromptType as PromptConfigTypeValue,
  ResolvedSourceMetadata,
} from "@/lib/settings/types";
import { normalizeKeyword, normalizeText, normalizeUrl } from "@/lib/utils/text";

export const DEFAULT_MODEL_CONFIG_NAME = "默认模型配置";
export const DEFAULT_SOURCE_WEIGHT = 100;
export const MIN_SOURCE_WEIGHT = 10;
export const MAX_SOURCE_WEIGHT = 200;
const LEGACY_DAILY_REPORT_PROMPT_MARKER = '"openingSummary":"...","sections":{"今日大事"';

export function normalizeSourceWeight(value: number | null | undefined): number {
  if (value === undefined || value === null) {
    return DEFAULT_SOURCE_WEIGHT;
  }

  if (!Number.isInteger(value) || value < MIN_SOURCE_WEIGHT || value > MAX_SOURCE_WEIGHT) {
    throw new Error(`信源权重必须是 ${MIN_SOURCE_WEIGHT} 到 ${MAX_SOURCE_WEIGHT} 之间的整数。`);
  }

  return value;
}

export type SourceInput = SourceConfig & {
  groupId?: string | null;
  weight?: number;
  isPrimary?: boolean;
};

export type SourceMetadataOptions = {
  parser?: {
    parseURL: (url: string) => Promise<{
      link?: string | null;
      title?: string | null;
      items?: Array<{
        content?: string | null;
        "content:encoded"?: string | null;
        contentSnippet?: string | null;
      }>;
    }>;
  };
};

export type ImportSourcesFromOpmlOptions = {
  parser?: SourceMetadataOptions["parser"];
  resolveMetadata?: (rssUrl: string) => Promise<ResolvedSourceMetadata>;
};

type ParsedOpmlSource = {
  name: string | null;
  rssUrl: string;
  siteUrl: string | null;
  groupName: string | null;
  enabled: boolean | null;
  aiParsingEnabled: boolean | null;
  aggregationEnabled: boolean | null;
  aggregationDetectionEnabled: boolean | null;
  weight: number | null;
  isPrimary: boolean | null;
};

function parseOptionalSourceWeight(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < MIN_SOURCE_WEIGHT || parsed > MAX_SOURCE_WEIGHT) {
    return null;
  }

  return parsed;
}

function parseOptionalBoolean(value: string | null): boolean | null {
  if (value === null) {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "enabled"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "disabled"].includes(normalized)) {
    return false;
  }

  return null;
}

export type ModelApiConfigType = "chat" | "embedding";

export type SaveModelApiConfigInput = {
  type: ModelApiConfigType;
  name: string;
  baseUrl: string;
  apiKey: string;
  apiKeyMode?: "replace" | "clear" | "keep";
  modelName: string;
  ingestionItemConcurrency: number;
  customHeaders?: Record<string, string>;
  customRequestParams?: Record<string, unknown> | null;
  dimensions: number | null;
  batchSize: number | null;
  timeoutMs: number | null;
  isEnabled: boolean;
  isDefault: boolean;
};

export type FetchModelApiModelsInput = {
  baseUrl: string;
  apiKey?: string;
  configId?: string;
  apiKeyMode?: "replace" | "clear" | "keep";
  customHeaders?: Record<string, string>;
};

export type SavePromptConfigInput = {
  name: string;
  type: PromptConfigTypeValue;
  prompt?: string;
  userPrompt?: string | null;
  systemPrompt?: string | null;
  templateJson?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
  topP?: number | null;
  modelApiConfigId?: string | null;
  isEnabled: boolean;
  isDefault: boolean;
};

export function toIsoString(value: Date): string {
  return value.toISOString();
}

export function buildSiteUrlFromRssUrl(rssUrl: string): string {
  const parsed = new URL(rssUrl);
  return new URL("/", parsed).toString();
}

export function getFallbackSourceName(rssUrl: string): string {
  return new URL(rssUrl).hostname;
}

function getOutlineLabel(node: Element): string | null {
  const label = normalizeText(node.getAttribute("title")) || normalizeText(node.getAttribute("text"));
  return label || null;
}

export function parseOpmlSources(opmlText: string): ParsedOpmlSource[] {
  const trimmed = opmlText.trim();

  if (!trimmed) {
    throw new Error("OPML content is empty.");
  }

  const dom = new JSDOM(trimmed, { contentType: "text/xml" });
  const parserError = dom.window.document.querySelector("parsererror");

  if (parserError) {
    throw new Error("Invalid OPML document.");
  }

  const outlines = Array.from(dom.window.document.querySelectorAll("body > outline"));
  const sources: ParsedOpmlSource[] = [];

  function walk(nodes: Element[], currentGroupName: string | null) {
    for (const node of nodes) {
      const rssUrl = normalizeUrl(node.getAttribute("xmlUrl"));
      const siteUrl = normalizeUrl(node.getAttribute("htmlUrl"));
      const name = getOutlineLabel(node);

      if (rssUrl) {
        sources.push({
          name,
          rssUrl,
          siteUrl,
          groupName: currentGroupName,
          enabled: parseOptionalBoolean(node.getAttribute("infinitum:enabled") ?? node.getAttribute("enabled")),
          aiParsingEnabled: parseOptionalBoolean(
            node.getAttribute("infinitum:aiParsingEnabled") ?? node.getAttribute("aiParsingEnabled"),
          ),
          aggregationEnabled: parseOptionalBoolean(
            node.getAttribute("infinitum:aggregationEnabled") ?? node.getAttribute("aggregationEnabled"),
          ),
          aggregationDetectionEnabled: parseOptionalBoolean(
            node.getAttribute("infinitum:aggregationDetectionEnabled") ?? node.getAttribute("aggregationDetectionEnabled"),
          ),
          weight: parseOptionalSourceWeight(
            node.getAttribute("infinitum:weight") ?? node.getAttribute("weight"),
          ),
          isPrimary: parseOptionalBoolean(
            node.getAttribute("infinitum:isPrimary") ?? node.getAttribute("isPrimary"),
          ),
        });
        continue;
      }

      const nextGroupName = name ?? currentGroupName;
      const children = Array.from(node.children).filter((child): child is Element => child.tagName === "outline");
      walk(children, nextGroupName);
    }
  }

  walk(outlines, null);

  if (sources.length === 0) {
    throw new Error("No valid RSS subscriptions found in OPML.");
  }

  return sources;
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) {
    return "";
  }

  return "•".repeat(Math.min(Math.max(apiKey.length, 8), 24));
}

export function toSourceConfig(source: {
  name: string;
  rssUrl: string;
  siteUrl: string;
  enabled: boolean;
  aiParsingEnabled: boolean;
  aggregationEnabled?: boolean;
  aggregationDetectionEnabled?: boolean;
}): SourceConfig {
  return {
    name: source.name,
    rssUrl: source.rssUrl,
    siteUrl: source.siteUrl,
    enabled: source.enabled,
    aiParsingEnabled: source.aiParsingEnabled,
    aggregationEnabled: source.aggregationEnabled,
    aggregationDetectionEnabled: source.aggregationDetectionEnabled,
  };
}

export function normalizeCustomHeaders(input?: Record<string, string> | null): Record<string, string> {
  return Object.fromEntries(
    Object.entries(input ?? {})
      .map(([key, value]) => [normalizeText(key), value] as const)
      .filter(([key, value]) => key && typeof value === "string"),
  );
}

export function parseCustomHeaders(raw?: string | null): Record<string, string> {
  try {
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizeCustomHeaders(parsed as Record<string, string>);
    }
  } catch {
    // fall through
  }
  return {};
}

/** 解析自定义请求参数 JSON；非法/空输入返回 null（比 headers 宽松：由 transport 层 canonicalize 校验）。 */
export function parseCustomRequestParams(raw?: string | null): Record<string, unknown> | null {
  try {
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return null;
}

export function serializeAdminModelApiConfig(config: {
  id: string;
  type: string;
  name: string;
  baseUrl: string;
  modelName: string;
  ingestionItemConcurrency: number;
  customHeaders: string;
  customRequestParams?: string | null;
  apiKey: string;
  dimensions: number | null;
  batchSize: number | null;
  timeoutMs: number | null;
  isEnabled: boolean;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}): AdminModelApiConfig {
  return {
    id: config.id,
    type: config.type === "embedding" ? "embedding" : "chat",
    name: config.name,
    baseUrl: config.baseUrl,
    modelName: config.modelName,
    ingestionItemConcurrency: config.ingestionItemConcurrency,
    customHeaders: parseCustomHeaders(config.customHeaders),
    customRequestParams: parseCustomRequestParams(config.customRequestParams) ?? undefined,
    apiKeyMasked: maskApiKey(config.apiKey),
    hasApiKey: Boolean(config.apiKey),
    dimensions: config.dimensions,
    batchSize: config.batchSize,
    timeoutMs: config.timeoutMs,
    isEnabled: config.isEnabled,
    isDefault: config.isDefault,
    createdAt: toIsoString(config.createdAt),
    updatedAt: toIsoString(config.updatedAt),
  };
}

export function serializeRuntimeModelApi(config: {
  apiKey: string;
  baseUrl: string;
  modelName: string;
  customHeaders?: string;
  customRequestParams?: string | null;
}): RuntimeConfig["modelApi"] {
  const customRequestParams = parseCustomRequestParams(config.customRequestParams ?? "");
  return {
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
    model: config.modelName,
    customHeaders: parseCustomHeaders(config.customHeaders ?? ""),
    ...(customRequestParams ? { customRequestParams } : {}),
  };
}

export function serializeAdminPromptConfig(
  config: {
    id: string;
    name: string;
    type: PromptConfigType;
    prompt: string;
    userPrompt?: string | null;
    systemPrompt: string | null;
    templateJson: string | null;
    temperature: number | null;
    maxTokens: number | null;
    topP: number | null;
    modelApiConfigId: string | null;
    isEnabled: boolean;
    isDefault: boolean;
    createdAt: Date;
    updatedAt: Date;
    modelApiConfig?: {
      name: string;
    } | null;
  },
  defaultModelConfig?: {
    id: string;
    name: string;
  } | null,
): AdminPromptConfig {
  const isUsingDefaultModel = config.modelApiConfigId === null;
  const effectiveModelConfigName = isUsingDefaultModel ? defaultModelConfig?.name : config.modelApiConfig?.name;

  const legacyUserPrompt = config.userPrompt ?? config.prompt;
  const userPrompt = config.type === PromptConfigType.daily_report
    ? null
    : config.isDefault && isLegacyDefaultAiUserInstruction(config.type, legacyUserPrompt)
      ? getDefaultPromptTemplate(config.type)
      : normalizeAiUserInstruction(legacyUserPrompt);

  return {
    id: config.id,
    name: config.name,
    type: config.type,
    // Keep the legacy field name for API compatibility, but never expose the
    // persisted protocol/template value to administrators.
    prompt: userPrompt ?? "",
    userPrompt,
    systemPrompt: resolvePromptSystemPrompt(config),
    contractVersion: getAiTaskContract(config.type).contractVersion,
    contractHash: getAiTaskContract(config.type).contractHash,
    templateJson: config.templateJson,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    topP: config.topP,
    modelApiConfigId: config.modelApiConfigId,
    modelApiConfigName: effectiveModelConfigName ?? null,
    isUsingDefaultModel,
    isEnabled: config.isEnabled,
    isDefault: config.isDefault,
    createdAt: toIsoString(config.createdAt),
    updatedAt: toIsoString(config.updatedAt),
  };
}

export function coerceNullableNumber(value: number | null | undefined) {
  return value == null ? null : value;
}

export function resolvePromptSystemPrompt(config: {
  type: PromptConfigType;
  systemPrompt: string | null;
  prompt: string;
  userPrompt?: string | null;
  templateJson?: string | null;
}) {
  if (config.type === PromptConfigType.daily_report && config.templateJson) {
    try {
      const template = parseDailyReportTemplateJson(config.templateJson);
      if (template) {
        return compileDailyReportTemplatePrompt(template);
      }
    } catch {
      // Legacy or invalid templates are surfaced by the daily-report pipeline.
      // They must not prevent ingestion and unrelated task runtime config from loading.
    }
  }

  return getAiTaskContract(config.type).systemPrompt;
}

export function resolveTemplateJsonForSave(input: SavePromptConfigInput) {
  if (input.type === PromptConfigType.item_understanding) {
    // item_understanding 的 templateJson 存结构化评分规则；留空表示使用
    // 内置默认规则，非空时必须能解析为合法规则，否则拒绝保存。
    const rubricJson = normalizeText(input.templateJson ?? "");
    if (!rubricJson) {
      return null;
    }

    const rubric = parseQualityRubricJson(rubricJson);
    if (!rubric) {
      let pointsTotal: number | null = null;
      try {
        const parsed: unknown = JSON.parse(rubricJson);
        const dimensions = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          && Array.isArray((parsed as { dimensions?: unknown }).dimensions)
          ? (parsed as { dimensions: unknown[] }).dimensions
          : [];
        pointsTotal = dimensions.reduce<number>((total, dimension) => {
          const points = (dimension as { points?: unknown } | null)?.points;
          return total + (typeof points === "number" && Number.isInteger(points) ? points : 0);
        }, 0);
      } catch {
        // JSON 语法错误时无法统计分值合计，保留通用提示即可。
      }
      throw new Error(
        pointsTotal == null
          ? "评分规则无效：不是合法的 JSON，或缺少评分维度配置。"
          : `评分规则无效：请检查维度与档位配置（维度分值合计需为 100，当前合计 ${pointsTotal}）。`,
      );
    }

    return {
      templateJson: stringifyQualityRubric(rubric),
      systemPrompt: null,
    };
  }

  if (input.type !== PromptConfigType.daily_report) {
    return null;
  }

  const templateJson = normalizeText(input.templateJson ?? "");
  if (!templateJson) {
    return null;
  }

  const template = parseDailyReportTemplateJson(templateJson);
  return {
    templateJson: template ? stringifyDailyReportTemplate(template) : templateJson,
    systemPrompt: template ? compileDailyReportTemplatePrompt(template) : null,
  };
}

function validateIngestionConcurrency(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 10) {
    throw new Error("并发数必须是 1 到 10 之间的整数。");
  }
}

function validateEmbeddingTuning(input: SaveModelApiConfigInput) {
  if (input.dimensions !== null) {
    if (!Number.isInteger(input.dimensions) || input.dimensions < 16 || input.dimensions > 4096) {
      throw new Error("向量维度需为 16-4096 的整数，留空使用模型默认维度。");
    }
  }
  if (input.batchSize !== null && (!Number.isInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > 128)) {
    throw new Error("批量大小需为 1-128 的整数。");
  }
  if (input.timeoutMs !== null && (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 3000 || input.timeoutMs > 60000)) {
    throw new Error("请求超时需为 3000-60000 毫秒的整数。");
  }
}

export function validateModelApiInput(
  input: SaveModelApiConfigInput,
  options?: {
    isUpdate?: boolean;
    currentHasApiKey?: boolean;
  },
) {
  if (input.type === "embedding" && input.isDefault) {
    throw new Error("向量模型不支持设为默认模型；启用中的向量模型即全局生效。");
  }
  if (!normalizeText(input.name)) {
    throw new Error("请填写配置名称。");
  }
  if (!normalizeText(input.baseUrl)) {
    throw new Error("请填写 API 地址。");
  }
  if (!normalizeText(input.modelName)) {
    throw new Error("请填写模型名称。");
  }
  if (input.type === "chat") {
    validateIngestionConcurrency(input.ingestionItemConcurrency);
  }
  if (input.type === "embedding") {
    validateEmbeddingTuning(input);
  }
  if (!options?.isUpdate && !normalizeText(input.apiKey)) {
    throw new Error("请填写 API Key。");
  }
  if (options?.isUpdate && input.apiKeyMode === "replace" && !normalizeText(input.apiKey)) {
    throw new Error("替换 API Key 时不能为空。");
  }
  if (options?.isUpdate && input.apiKeyMode === "keep" && !options.currentHasApiKey && !normalizeText(input.apiKey)) {
    throw new Error("当前配置没有可保留的 API Key，请填写新的 API Key。");
  }
}

export async function validatePromptConfigInput(
  input: SavePromptConfigInput,
  currentPromptId?: string,
) {
  if (!normalizeText(input.name)) {
    throw new Error("请填写提示词配置名称。");
  }
  if (input.type === "item_filter" && input.isEnabled && !normalizeAiUserInstruction(input.userPrompt ?? input.prompt ?? "")) {
    throw new Error("请填写关注范围。");
  }
  validateClusterMergePromptProtocol(input);

  if (input.temperature != null && (input.temperature < 0 || input.temperature > 2)) {
    throw new Error("温度必须在 0 到 2 之间。");
  }
  if (input.maxTokens != null && input.maxTokens <= 0) {
    throw new Error("最大 Tokens 必须大于 0。");
  }
  if (input.topP != null && (input.topP < 0 || input.topP > 1)) {
    throw new Error("Top P 必须在 0 到 1 之间。");
  }

  if (input.modelApiConfigId) {
    const modelConfig = await prisma.modelApiConfig.findUnique({
      where: { id: input.modelApiConfigId },
    });

    if (!modelConfig) {
      throw new Error("关联的模型配置不存在。");
    }

    if (modelConfig.type === "embedding") {
      throw new Error("提示词不能关联向量模型配置。");
    }
  }

  if (input.isDefault) {
    const existingDefault = await prisma.promptConfig.findFirst({
      where: {
        type: input.type,
        isDefault: true,
        ...(currentPromptId ? { id: { not: currentPromptId } } : {}),
      },
    });

    if (existingDefault && !input.isEnabled && input.type !== PromptConfigType.daily_report_review && input.type !== PromptConfigType.item_filter) {
      throw new Error("默认提示词配置不能被保存为禁用状态。");
    }
  }
}

function validateClusterMergePromptProtocol(input: SavePromptConfigInput) {
  if (input.type !== PromptConfigType.cluster_merge) {
    return;
  }

  const content = `${input.systemPrompt ?? ""}\n${input.userPrompt ?? ""}\n${input.prompt ?? ""}`;
  const usesLegacyOutput = ["approvedPairs", "mergeGroups"].some((marker) => content.includes(marker));

  if (usesLegacyOutput) {
    throw new Error("聚合合并提示词必须使用 decisions/relation 协议，不能继续输出 approvedPairs 或 mergeGroups。");
  }
}

const ALL_PROMPT_TYPES = [
  PromptConfigType.item_understanding,
  PromptConfigType.cluster_summary,
  PromptConfigType.cluster_match,
  PromptConfigType.cluster_merge,
  PromptConfigType.daily_report,
  PromptConfigType.daily_report_review,
] as const;

const REMOVED_PROMPT_CONFIG_TYPES = [
  "daily_report_refinement_chat",
  "daily_report_refinement_generate",
  "item_summary",
  "item_analysis",
  "item_aggregation",
  // 实体别名判定是内部机制提示词：运行时由契约常量固化，admin 覆盖不生效，不再暴露
  "entity_alias_check",
] as const;

const LEGACY_ITEM_UNDERSTANDING_TAG_MARKER = '"tags":';
const LEGACY_ITEM_UNDERSTANDING_TAG_RULE_MARKER = "tags 返回 0-5 个具体";

async function deleteRemovedPromptConfigTypes() {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "prompt_configs" WHERE "type" IN (${REMOVED_PROMPT_CONFIG_TYPES.map(() => "?").join(", ")})`,
    ...REMOVED_PROMPT_CONFIG_TYPES,
  );
}

function resolveSystemPromptByType(type: PromptConfigType, fileConfig: RuntimeConfig): string {
  switch (type) {
    case PromptConfigType.item_filter:
      return getAiTaskContract(type).systemPrompt;
    case PromptConfigType.item_understanding:
      return fileConfig.prompts.itemUnderstanding;
    case PromptConfigType.cluster_summary:
      return fileConfig.prompts.clusterSummary;
    case PromptConfigType.cluster_match:
      return fileConfig.prompts.clusterMatch;
    case PromptConfigType.cluster_merge:
      return fileConfig.prompts.clusterMerge;
    case PromptConfigType.daily_report:
      return fileConfig.prompts.dailyReport;
    case PromptConfigType.daily_report_review:
      return fileConfig.prompts.dailyReportReview;
    case PromptConfigType.entity_alias_check:
      // 实体别名判定的默认提示词不进运行时配置：默认行为由常量定义，
      // admin 可在提示词配置里覆盖。
      return DEFAULT_ENTITY_ALIAS_CHECK_PROMPT;
  }
}

export type RuntimeConfigSeedOptions = {
  migrateDailyReportTemplates?: boolean;
};

async function upgradePromptUserInstructions() {
  const legacyConfigs = await prisma.promptConfig.findMany({
    select: { id: true, type: true, isDefault: true, prompt: true, userPrompt: true },
  });

  for (const config of legacyConfigs) {
    const legacyUserPrompt = config.userPrompt ?? config.prompt;
    const userPrompt = config.type === PromptConfigType.daily_report
      ? ""
      : config.isDefault && isLegacyDefaultAiUserInstruction(config.type, legacyUserPrompt)
        ? getDefaultPromptTemplate(config.type)
        : normalizeAiUserInstruction(legacyUserPrompt);
    const persistedUserPrompt = config.type === PromptConfigType.daily_report ? null : userPrompt;

    if (config.userPrompt === persistedUserPrompt && config.prompt === userPrompt) {
      continue;
    }

    await prisma.promptConfig.update({
      where: { id: config.id },
      data: { prompt: userPrompt, userPrompt: persistedUserPrompt },
    });
  }
}

async function ensureModelAndPromptConfigsSeeded(options: RuntimeConfigSeedOptions = {}) {
  await deleteRemovedPromptConfigTypes();

  const fileConfig = getRuntimeConfig();
  const [modelConfigCount, promptConfigCount, sourceCount, blacklistCount] = await Promise.all([
    prisma.modelApiConfig.count(),
    prisma.promptConfig.count(),
    prisma.source.count(),
    prisma.blacklistKeyword.count(),
  ]);

  await upgradeLegacyItemUnderstandingPrompt();
  await upgradePreviousDefaultItemUnderstandingPrompt();
  await upgradeLegacyClusterMergePrompt();
  await upgradePreviousDefaultDailyReportReviewPrompt();
  await upgradePromptUserInstructions();
  if (options.migrateDailyReportTemplates !== false) {
    await upgradeLegacyDailyReportPrompt(fileConfig);
  }
  await upgradeLegacyClusterSummaryTokenBudget();

  if (
    modelConfigCount > 0 &&
    promptConfigCount > 0 &&
    (sourceCount > 0 || fileConfig.rssSources.length === 0) &&
    (blacklistCount > 0 || fileConfig.blacklistKeywords.length === 0)
  ) {
    const existingTypes = await prisma.promptConfig.findMany({
      where: { type: { in: ALL_PROMPT_TYPES as unknown as PromptConfigType[] } },
      select: { type: true },
    });

    if (ALL_PROMPT_TYPES.every((type) => existingTypes.some((row) => row.type === type))) {
      return;
    }
  }

  await prisma.$transaction(async (tx) => {
    const shouldSeedDefaultSources = sourceCount === 0 && modelConfigCount === 0 && promptConfigCount === 0;

    if (modelConfigCount === 0) {
      await tx.modelApiConfig.create({
        data: {
          name: DEFAULT_MODEL_CONFIG_NAME,
          baseUrl: fileConfig.modelApi.baseURL,
          apiKey: fileConfig.modelApi.apiKey,
          modelName: fileConfig.modelApi.model,
          ingestionItemConcurrency: fileConfig.ingestion.itemConcurrency,
          isEnabled: true,
          isDefault: true,
        },
      });
    }

    if (promptConfigCount === 0) {
      await tx.promptConfig.createMany({
        data: ALL_PROMPT_TYPES.map((type) => {
          const sampling = getDefaultPromptSampling(type);
          return {
            name: getDefaultPromptConfigName(type),
            type,
            prompt: getDefaultPromptTemplate(type),
            userPrompt: getDefaultPromptTemplate(type) || null,
            systemPrompt: resolveSystemPromptByType(type, fileConfig),
            templateJson: type === PromptConfigType.daily_report ? DEFAULT_DAILY_REPORT_TEMPLATE_JSON : null,
            temperature: sampling.temperature,
            maxTokens: sampling.maxTokens,
            topP: sampling.topP,
            modelApiConfigId: null,
            isEnabled: type !== PromptConfigType.daily_report_review,
            isDefault: true,
          };
        }),
      });
    }

    // Backfill any missing prompt config types (e.g. added in a newer version)
    const existingTypes = (
      await tx.promptConfig.findMany({
        where: { type: { in: ALL_PROMPT_TYPES as unknown as PromptConfigType[] } },
        select: { type: true },
      })
    ).map((row) => row.type);
    const missingTypes = ALL_PROMPT_TYPES.filter((type) => !existingTypes.includes(type));

    for (const type of missingTypes) {
      const sampling = getDefaultPromptSampling(type);
      await tx.promptConfig.create({
        data: {
          name: getDefaultPromptConfigName(type),
          type,
          prompt: getDefaultPromptTemplate(type),
          userPrompt: getDefaultPromptTemplate(type) || null,
          systemPrompt: resolveSystemPromptByType(type, fileConfig),
          templateJson: type === PromptConfigType.daily_report ? DEFAULT_DAILY_REPORT_TEMPLATE_JSON : null,
          temperature: sampling.temperature,
          maxTokens: sampling.maxTokens,
          topP: sampling.topP,
          modelApiConfigId: null,
          isEnabled: type !== PromptConfigType.daily_report_review,
          isDefault: true,
        },
      });
    }

    if (shouldSeedDefaultSources && fileConfig.rssSources.length > 0) {
      await tx.source.createMany({
        data: fileConfig.rssSources.map((source) => ({
          name: source.name,
          rssUrl: source.rssUrl,
          siteUrl: source.siteUrl,
          enabled: source.enabled,
          aiParsingEnabled: source.aiParsingEnabled,
          aggregationEnabled: source.aggregationEnabled ?? true,
          aggregationDetectionEnabled: source.aggregationDetectionEnabled ?? false,
        })),
      });
    }

    if (blacklistCount === 0 && fileConfig.blacklistKeywords.length > 0) {
      await tx.blacklistKeyword.createMany({
        data: fileConfig.blacklistKeywords
          .map(normalizeKeyword)
          .filter(Boolean)
          .map((keyword) => ({ keyword })),
      });
    }
  });
}

async function upgradeLegacyClusterSummaryTokenBudget() {
  await prisma.promptConfig.updateMany({
    where: {
      type: PromptConfigType.cluster_summary,
      isDefault: true,
      maxTokens: 450,
    },
    data: {
      maxTokens: getDefaultPromptSampling("cluster_summary").maxTokens,
    },
  });
}

async function upgradeLegacyItemUnderstandingPrompt() {
  const configs = await prisma.promptConfig.findMany({
    where: {
      type: PromptConfigType.item_understanding,
      isDefault: true,
    },
    select: {
      id: true,
      systemPrompt: true,
    },
  });

  for (const config of configs) {
    const systemPrompt = config.systemPrompt ?? "";
    const isLegacyPrompt =
      systemPrompt === LEGACY_DEFAULT_ITEM_UNDERSTANDING_PROMPT ||
      (systemPrompt.includes(LEGACY_ITEM_UNDERSTANDING_TAG_MARKER) &&
        systemPrompt.includes(LEGACY_ITEM_UNDERSTANDING_TAG_RULE_MARKER) &&
        systemPrompt.includes('"eventSignature"') &&
        systemPrompt.includes('"aggregation"'));

    if (!isLegacyPrompt) continue;

    await prisma.promptConfig.update({
      where: { id: config.id },
      data: {
        systemPrompt: DEFAULT_ITEM_UNDERSTANDING_PROMPT,
      },
    });
  }
}

async function upgradePreviousDefaultItemUnderstandingPrompt() {
  // Environments initialized before the wording change keep the previous
  // default text in prompt_configs. Upgrade only untouched default rows
  // (exact match), so administrator-edited prompts are never overwritten.
  // v4 之前存在 v3/v2 两种存量措辞，一并升级。
  await prisma.promptConfig.updateMany({
    where: {
      type: PromptConfigType.item_understanding,
      isDefault: true,
      systemPrompt: { in: [PREVIOUS_UNDERSTANDING_PROTOCOL, ...PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS] },
    },
    data: {
      systemPrompt: DEFAULT_ITEM_UNDERSTANDING_PROMPT,
    },
  });
}

const LEGACY_CLUSTER_MERGE_PROMPT_VARIANTS = [
  LEGACY_DEFAULT_CLUSTER_MERGE_PROMPT,
  PREVIOUS_DEFAULT_CLUSTER_MERGE_PROMPT,
  PREVIOUS_DEFAULT_CLUSTER_MERGE_PROMPT_LEGACY_REASON_CODE,
  VERDICTS_ARRAY_PROTOCOL_CLUSTER_MERGE_PROMPT,
  VERDICT_PROTOCOL_CLUSTER_MERGE_PROMPT,
] as const;

function isLegacyClusterMergePrompt(systemPrompt: string | null) {
  // 已知历史默认逐字匹配（含 verdicts 数组代际）优先判定，不受下方
  // '"verdicts"' 排除影响；其余含 verdicts 的自定义仍视为身份不明，不覆盖。
  if (LEGACY_CLUSTER_MERGE_PROMPT_VARIANTS.includes(systemPrompt as (typeof LEGACY_CLUSTER_MERGE_PROMPT_VARIANTS)[number])) {
    return true;
  }

  if (!systemPrompt || systemPrompt.includes('"verdicts"')) {
    return false;
  }

  return (
    systemPrompt.includes('"decisions"') &&
    systemPrompt.includes('"leftClusterId"') &&
    systemPrompt.includes('"rightClusterId"') &&
    systemPrompt.includes("每个输入 Pair")
  );
}

async function upgradeLegacyClusterMergePrompt() {
  const configs = await prisma.promptConfig.findMany({
    where: {
      type: PromptConfigType.cluster_merge,
      isDefault: true,
    },
    select: { id: true, systemPrompt: true },
  });

  for (const config of configs) {
    if (!isLegacyClusterMergePrompt(config.systemPrompt)) {
      continue;
    }

    await prisma.promptConfig.update({
      where: { id: config.id },
      data: { systemPrompt: DEFAULT_CLUSTER_MERGE_PROMPT },
    });
  }
}

async function upgradePreviousDefaultDailyReportReviewPrompt() {
  await prisma.promptConfig.updateMany({
    where: {
      type: PromptConfigType.daily_report_review,
      isDefault: true,
      prompt: PREVIOUS_DEFAULT_DAILY_REPORT_REVIEW_USER_PROMPT_TEMPLATE,
      systemPrompt: PREVIOUS_DEFAULT_DAILY_REPORT_REVIEW_PROMPT,
    },
    data: {
      prompt: getDefaultPromptTemplate(PromptConfigType.daily_report_review),
      systemPrompt: getRuntimeConfig().prompts.dailyReportReview,
    },
  });
}

async function upgradeLegacyDailyReportPrompt(fileConfig: RuntimeConfig) {
  const hasMigrationAudit = (
    auditJson: string | null,
    expected: { from: string; mode: string },
  ) => {
    if (!auditJson) return false;
    try {
      const audit = JSON.parse(auditJson) as Record<string, unknown>;
      return audit.from === expected.from && audit.mode === expected.mode && (audit.to === 2 || audit.to === 3);
    } catch {
      return false;
    }
  };

  const defaultDailyReportPrompts = await prisma.promptConfig.findMany({
    where: {
      type: PromptConfigType.daily_report,
      isDefault: true,
    },
    select: {
      id: true,
      systemPrompt: true,
      templateJson: true,
      templateMigrationAuditJson: true,
    },
  });

  for (const config of defaultDailyReportPrompts) {
    if (!config.templateJson) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(config.templateJson) as unknown;
    } catch {
      // Invalid JSON remains untouched and is surfaced when the daily report pipeline runs.
      continue;
    }

    const migrationStatus = classifyDailyReportTemplateMigration(parsed, config.systemPrompt);
    if (migrationStatus === "v2") {
      let normalizedTemplate;
      try {
        normalizedTemplate = upgradeDefaultDailyReportTemplate(parseDailyReportTemplateJson(config.templateJson)!);
      } catch {
        // Invalid v2 templates remain untouched and must be fixed in Admin.
        continue;
      }
      const normalizedJson = stringifyDailyReportTemplate(normalizedTemplate);
      if (normalizedJson !== config.templateJson) {
        try {
          await prisma.promptConfig.update({
            where: { id: config.id },
            data: {
              templateJson: normalizedJson,
              systemPrompt: compileDailyReportTemplatePrompt(normalizedTemplate),
              templateMigrationAuditJson: JSON.stringify({
                from: "v2-default-wording",
                to: 3,
                mode: "silent",
                migratedAt: new Date().toISOString(),
              }),
            },
          });
        } catch (error) {
          console.error("[settings] 日报模板静默迁移写入失败", { configId: config.id, migrationStatus, error });
          throw error;
        }
      }
    } else if (migrationStatus === "official_default_legacy") {
      try {
        await prisma.promptConfig.update({
          where: { id: config.id },
          data: {
            systemPrompt: resolveSystemPromptByType(PromptConfigType.daily_report, fileConfig),
            templateJson: DEFAULT_DAILY_REPORT_TEMPLATE_JSON,
            templateMigrationAuditJson: JSON.stringify({
              from: "legacy-opening-sections-closing",
              to: 3,
              mode: "silent",
              migratedAt: new Date().toISOString(),
            }),
          },
        });
      } catch (error) {
        console.error("[settings] 日报旧模板静默迁移写入失败", { configId: config.id, migrationStatus, error });
        throw error;
      }
    } else if (migrationStatus === "custom_legacy_requires_migration") {
      if (hasMigrationAudit(config.templateMigrationAuditJson, {
        from: "legacy-opening-sections-closing",
        mode: "admin_required",
      })) continue;
      await prisma.promptConfig.update({
        where: { id: config.id },
        data: {
          templateMigrationAuditJson: JSON.stringify({
            from: "legacy-opening-sections-closing",
            to: 3,
            mode: "admin_required",
            migratedAt: new Date().toISOString(),
          }),
        },
      });
    } else if (migrationStatus === "invalid") {
      if (hasMigrationAudit(config.templateMigrationAuditJson, {
        from: "unknown",
        mode: "invalid_requires_admin",
      })) continue;
      await prisma.promptConfig.update({
        where: { id: config.id },
        data: {
          templateMigrationAuditJson: JSON.stringify({
            from: "unknown",
            to: 3,
            mode: "invalid_requires_admin",
            migratedAt: new Date().toISOString(),
          }),
        },
      });
    }
  }

  await prisma.promptConfig.updateMany({
    where: {
      type: PromptConfigType.daily_report,
      isDefault: true,
      templateJson: null,
      systemPrompt: {
        contains: LEGACY_DAILY_REPORT_PROMPT_MARKER,
      },
    },
    data: {
      systemPrompt: resolveSystemPromptByType(PromptConfigType.daily_report, fileConfig),
      templateJson: DEFAULT_DAILY_REPORT_TEMPLATE_JSON,
      templateMigrationAuditJson: JSON.stringify({
        from: "legacy-daily-report-prompt-marker",
        to: 3,
        mode: "silent",
        migratedAt: new Date().toISOString(),
      }),
    },
  });
}

export async function ensureRuntimeConfigSeeded(options: RuntimeConfigSeedOptions = {}) {
  await ensureModelAndPromptConfigsSeeded(options);
  // 事件类型注册表与运行时配置同批播种：空表时用引导配置或内置默认。
  await ensureEventTypesRegistrySeeded();
}

export function serializeSelectedPromptConfig(
  config: {
    type: PromptConfigType;
    name: string;
    systemPrompt: string | null;
    templateJson?: string | null;
    prompt: string;
    userPrompt?: string | null;
    temperature: number | null;
    maxTokens: number | null;
    topP: number | null;
    modelApiConfig: {
      apiKey: string;
      baseUrl: string;
      modelName: string;
      customHeaders?: string;
      isEnabled: boolean;
    } | null;
    isEnabled: boolean;
    isDefault?: boolean;
  },
) {
  const legacyUserPrompt = config.userPrompt ?? config.prompt;
  const userPrompt = config.type === PromptConfigType.daily_report
    ? ""
    : config.isDefault && isLegacyDefaultAiUserInstruction(config.type, legacyUserPrompt)
      ? getDefaultPromptTemplate(config.type)
      : normalizeAiUserInstruction(legacyUserPrompt);

  return {
    name: config.name,
    userPrompt,
    systemPrompt: resolvePromptSystemPrompt(config),
    // Keep this alias for old callers while the API/UI migrate to userPrompt.
    promptTemplate: userPrompt,
    templateJson: config.templateJson ?? null,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    topP: config.topP,
    modelApi:
      config.modelApiConfig && config.modelApiConfig.isEnabled
        ? serializeRuntimeModelApi(config.modelApiConfig)
        : null,
    enabled: config.isEnabled,
  };
}

export function pickPromptConfigByType(
  promptConfigs: Array<{
    type: PromptConfigType;
    name: string;
    systemPrompt: string | null;
    templateJson?: string | null;
    prompt: string;
    userPrompt?: string | null;
    temperature: number | null;
    maxTokens: number | null;
    topP: number | null;
    modelApiConfig: {
      apiKey: string;
      baseUrl: string;
      modelName: string;
      isEnabled: boolean;
    } | null;
    isEnabled: boolean;
  }>,
  type: PromptConfigType,
) {
  const config = promptConfigs.find((entry) => entry.type === type);

  if (!config) {
    throw new Error(`缺少启用中的默认提示词配置：${type}`);
  }

  return config;
}

export function shouldEnableAiParsing(
  items: Array<{ content?: string | null; "content:encoded"?: string | null; contentSnippet?: string | null }>,
): boolean {
  if (items.length === 0) {
    return true;
  }

  let wellFormattedCount = 0;
  const sampleSize = Math.min(items.length, 5);

  for (let index = 0; index < sampleSize; index += 1) {
    const item = items[index];
    const hasFullContent = Boolean(item?.["content:encoded"]?.trim() || item?.content?.trim());
    const contentLength = (item?.contentSnippet ?? "").length;
    const hasGoodSnippet = contentLength >= 100;

    if (hasFullContent || hasGoodSnippet) {
      wellFormattedCount += 1;
    }
  }

  return wellFormattedCount / sampleSize < 0.6;
}
