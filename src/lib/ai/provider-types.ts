import type { RuntimeConfig } from "@/config/runtime";
import type { StepExecutionIdentity } from "@infinitum/ai/provider/types";
import type {
  DailyReportCandidateAssessment,
  DailyReportModelDraft,
  DailyReportPlanSelection,
  DailyReportPlanningCandidate,
  DailyReportPlanningCandidateBrief,
  DailyReportRepairPatchResult,
  DailyReportReviewFeedback,
  DailyReportReviewInput,
  DailyReportReviewResult,
  DailyReportSelectedTopic,
  DailyReportViolation,
  RecentDailyReportTopic,
} from "@/lib/daily-report/types";
import type { NormalizedDailyReportTemplate } from "@/lib/daily-report/template";

export type AiEventSignature = {
  // 可配置事件类型注册表后的规范 key（含历史存量 key 与 other）；
  // null 表示确实无事件类型证据，不得用 other 冒充。
  eventType: string | null;
  // 仅当模型输出未命中启用注册表被映射为 other 时保留原始输出，供诊断。
  eventTypeRaw?: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
};

export type AiEnrichment = {
  translatedTitle: string | null;
  moderationStatus: "allowed" | "filtered" | "restored";
  moderationReason: "marketing" | "low_quality" | "duplicate_noise" | "rule_filter" | "rule_blacklist" | "stale_content" | "other" | null;
  moderationDetail: string | null;
  qualityScore: number;
  qualityRationale: string;
  eventSignature: AiEventSignature;
};

export type ParsedEventSignature = {
  eventType: string | null;
  /** 模型原始 eventType 输出：仅当未命中启用注册表被映射为 other 时非空。 */
  eventTypeRaw?: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
};

export type QualityBreakdownEntry = {
  name: string;
  score: number;
};

export type ParsedEvent = ParsedEventSignature & {
  title: string | null;
  oneLiner: string;
  qualityScore: number;
  qualityBreakdown: QualityBreakdownEntry[];
  sourceUrl: string | null;
};

export type ItemUnderstandingResult = AiEnrichment & {
  summary: string;
  aggregation: {
    isAggregation: boolean;
    mainEvent: ParsedEventSignature | null;
    events: ParsedEvent[];
  };
  diagnostics: {
    summaryValid: boolean;
    analysisValid: boolean;
    aggregationValid: boolean;
  };
};

/**
 * 聚类 pair 的关系语义单字段：关系判断与合并动作分离。
 * 动作由 getClusterMergeRelationAction 派生，不单独持久化 verdict。
 * failed 不是模型可输出的关系，仅作为决策记录状态保留在 DB enum 中。
 */
export type ClusterMergeRelation = "same_event" | "follow_up" | "synthesis" | "unrelated" | "uncertain";

export type ClusterMergeRelationAction = "merge" | "reject" | "review";

export function getClusterMergeRelationAction(relation: ClusterMergeRelation): ClusterMergeRelationAction {
  switch (relation) {
    case "same_event":
      return "merge";
    case "uncertain":
      return "review";
    default:
      return "reject";
  }
}

export const CLUSTER_MERGE_RELATIONS = [
  "same_event",
  "follow_up",
  "synthesis",
  "unrelated",
  "uncertain",
] as const;

export const CLUSTER_MERGE_REASON_CODES = [
  "same_event",
  "insufficient_evidence",
  "different_event",
  "object_conflict",
  "action_conflict",
  "date_conflict",
  "subject_conflict",
  "follow_up_event",
  "synthesis_article",
  "admin_declined",
] as const;

export type ClusterMergeReasonCode = typeof CLUSTER_MERGE_REASON_CODES[number];

/** relation × reasonCode 的合法组合；人工写入额外允许 admin_declined 兜底。 */
export const CLUSTER_MERGE_RELATION_REASON_CODES: Record<ClusterMergeRelation, readonly ClusterMergeReasonCode[]> = {
  same_event: ["same_event"],
  follow_up: ["follow_up_event"],
  synthesis: ["synthesis_article"],
  uncertain: ["insufficient_evidence"],
  unrelated: ["different_event", "object_conflict", "action_conflict", "date_conflict", "subject_conflict", "admin_declined"],
};

/** 旧 verdict 协议响应的兼容映射（DB 存量 prompt 仍会让模型输出 verdict）。 */
export const LEGACY_VERDICT_TO_RELATION: Record<"approved" | "declined" | "ambiguous", ClusterMergeRelation> = {
  approved: "same_event",
  declined: "unrelated",
  ambiguous: "uncertain",
};

export type ClusterMergeDecision = {
  leftClusterId: string;
  rightClusterId: string;
  relation: ClusterMergeRelation;
  confidence: number | null;
  reasonCode: ClusterMergeReasonCode | null;
  reasonText: string | null;
};

export type EntityAliasCheckConfidence = "high" | "medium" | "low";

export type EntityAliasCheckDecision = {
  isSameEntity: boolean;
  confidence: EntityAliasCheckConfidence;
  canonicalName: string | null;
};

export type AiProvider = {
  filterPolicyHash?: string;
  filterItem?: import("./protocols/item-filter").ItemFilter;
  understandItem(
    inputText: string,
    metadata: {
      title: string;
      sourceName?: string;
      author?: string | null;
      originalUrl?: string | null;
      publishedAt?: string;
      translateTitle: boolean;
    },
  ): Promise<ItemUnderstandingResult>;
  summarizeCluster(inputText: string, metadata: { title: string }): Promise<string>;
  matchClusterCandidate(
    inputText: string,
    metadata: { title: string; candidates: Array<{ id: string; title: string; summary: string }> },
  ): Promise<string | null>;
  /** 语义向量批量接口；未启用或调用失败时返回 null，调用方降级为纯规则排序。个别文本嵌入失败时对应位为 null。 */
  embedTexts?(texts: string[]): Promise<Array<number[] | null> | null>;
  assessClusterMergePairs(clustersJson: string): Promise<ClusterMergeDecision[]>;
  /** 实体别名判定：批量判断两个实体名称是否指同一现实世界主体；未配置时调用方跳过仲裁 */
  assessEntityAliasPairs?(input: {
    pairs: Array<{ aName: string; bName: string; evidence: string[] }>;
  }): Promise<EntityAliasCheckDecision[]>;
  assessDailyReportCandidates(input: {
    candidates: DailyReportPlanningCandidate[];
    template: NormalizedDailyReportTemplate;
    recentTopics: RecentDailyReportTopic[];
    recentTopicLookbackDays?: number;
    stageContext?: DailyReportStageContext;
    validationFeedback?: DailyReportStageValidationFeedback;
  }): Promise<DailyReportCandidateAssessment[]>;
  planDailyReport(input: {
    candidateBriefs: DailyReportPlanningCandidateBrief[];
    template: NormalizedDailyReportTemplate;
    recentTopics?: RecentDailyReportTopic[];
    recentTopicLookbackDays?: number;
    stageContext?: DailyReportStageContext;
    validationFeedback?: DailyReportStageValidationFeedback;
    reviewFeedback?: DailyReportReviewFeedback;
  }): Promise<DailyReportPlanSelection>;
  writeDailyReport(input: {
    selectedTopics: DailyReportSelectedTopic[];
    template: NormalizedDailyReportTemplate;
    stageContext?: DailyReportStageContext;
    validationFeedback?: DailyReportStageValidationFeedback;
    reviewFeedback?: DailyReportReviewFeedback;
  }): Promise<DailyReportModelDraft>;
  repairDailyReportDraft(input: {
    draft: DailyReportModelDraft;
    violations: DailyReportViolation[];
    selectedTopics: DailyReportSelectedTopic[];
    template: NormalizedDailyReportTemplate;
  }): Promise<DailyReportRepairPatchResult>;
  reviewDailyReport(input: DailyReportReviewInput): Promise<DailyReportReviewResult>;
};

export type DailyReportStage = "assess" | "plan" | "write";

export type DailyReportStageMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type DailyReportStageValidationFeedback = {
  type: "VALIDATION_FEEDBACK";
  stage: DailyReportStage;
  violations: DailyReportViolation[];
  missingNotes?: Array<{
    topicId: string;
    noteLabel: string;
    blockKey?: string;
    noteInstruction?: string;
  }>;
  instruction: string;
};

export type DailyReportStageContext = {
  stage: DailyReportStage;
  messages: DailyReportStageMessage[];
  repairRound: number;
  cleanRetryAttempt: number;
  lastOutput: string | null;
  lastViolations: DailyReportViolation[];
  inputHash?: string;
  contextTokenEstimate?: number;
  contextOverflow?: boolean;
};

export function createDailyReportStageContext(stage: DailyReportStage, inputHash?: string): DailyReportStageContext {
  return {
    stage,
    messages: [],
    repairRound: 0,
    cleanRetryAttempt: 0,
    lastOutput: null,
    lastViolations: [],
    ...(inputHash ? { inputHash } : {}),
  };
}

export type CompletionResponse = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
};

export type OpenAICompatibleClient = {
  chat: {
    completions: {
      create: (payload: Record<string, unknown>) => Promise<CompletionResponse>;
    };
  };
};

export type PromptRuntimeConfig = {
  systemPrompt: string;
  /** User-configurable business instruction. Legacy promptTemplate is accepted only for compatibility. */
  userInstruction?: string;
  promptTemplate?: string;
  /** 结构化配置载荷（item_understanding 存评分规则 JSON），由 settings 序列化层透传。 */
  templateJson?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
  topP?: number | null;
  modelApi?: RuntimeConfig["modelApi"] | null;
};

export type PromptOverrides = {
  itemUnderstanding?: PromptRuntimeConfig;
  clusterSummary?: PromptRuntimeConfig;
  clusterMatch?: PromptRuntimeConfig;
  clusterMerge?: PromptRuntimeConfig;
  dailyReport?: PromptRuntimeConfig;
  dailyReportReview?: PromptRuntimeConfig | null;
};

export type AiProviderOptions = {
  aggregationSplitMaxEvents?: number;
  /** 每次底层模型调用返回时回调实际（或估算）的 token 用量，用于任务上下文消耗统计。 */
  onUsage?: (usage: AiCallUsage, usageKey?: string) => void;
  /** 当前 Mastra 持久 stage 的身份；不会创建额外 step，只用于调用归因。 */
  step?: StepExecutionIdentity;
  /** 通用编排层 attempt 分类；不替代业务调用计数。 */
  onAttempt?: (event: {
    usageKey?: string;
    attemptType: "initial" | "json_retry" | "transient_retry" | "structured_fallback" | "business_repair" | "model_fallback";
    step?: { stepId: string; workflowId?: string; workflowRunId?: string; taskRunId?: string };
  }) => void;
  /** Embedding 召回配置；缺省或未启用时 provider 不具备 embedTexts 能力。 */
  embedding?: RuntimeConfig["embedding"] | null;
  /** 请求审计（回执 + UTC 日硬上限）。缺省时使用默认 DB 审计；显式传 null 关闭（仅测试）。 */
  requestAudit?: import("@/lib/ai/request-audit").RequestAudit | null;
  /**
   * 可配置事件类型注册表快照：参与 item_understanding 系统提示（含 fingerprint，
   * 进入回执/缓存身份）与输出解析；缺省时按降级语义只认 other。
   */
  eventTypeRegistry?: import("@/lib/event-types/types").EventTypeRegistrySnapshot | null;
};

export type CompletionResponseFormat = {
  type: "json_object";
};

export type AiCallUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cachedTokensReported?: boolean;
  tokenUsageSource?: "provider" | "estimated" | "mixed";
  model?: string;
  attemptType?: "initial" | "transient_retry" | "json_retry" | "model_fallback";
  step?: StepExecutionIdentity;
};

export class InvalidJsonModelResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJsonModelResponseError";
  }
}

export function getJsonParseErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unknown JSON parse error";
}

export function isInvalidJsonModelResponseError(error: unknown): error is InvalidJsonModelResponseError {
  return error instanceof InvalidJsonModelResponseError;
}
