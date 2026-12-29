import {
  DEFAULT_CLUSTER_MATCH_USER_PROMPT_TEMPLATE,
  DEFAULT_CLUSTER_MERGE_USER_PROMPT_TEMPLATE,
  DEFAULT_CLUSTER_SUMMARY_USER_PROMPT_TEMPLATE,
  DEFAULT_DAILY_REPORT_REVIEW_USER_PROMPT_TEMPLATE,
  DEFAULT_ENTITY_ALIAS_CHECK_USER_PROMPT_TEMPLATE,
  DEFAULT_ITEM_UNDERSTANDING_USER_PROMPT_TEMPLATE,
} from "@/config/prompts";
import type { ConfigurablePromptType } from "@/lib/settings/types";

export const PROMPT_TYPE_OPTIONS: Array<{
  value: ConfigurablePromptType;
  label: string;
}> = [
  { value: "item_understanding", label: "条目理解" },
  { value: "item_filter", label: "兴趣初筛" },
  { value: "cluster_summary", label: "聚合摘要" },
  { value: "cluster_match", label: "归组判定" },
  { value: "cluster_merge", label: "聚合合并" },
  { value: "daily_report", label: "AI 日报" },
  { value: "daily_report_review", label: "AI 日报审核" },
];

export function getPromptTypeLabel(type: ConfigurablePromptType): string {
  return PROMPT_TYPE_OPTIONS.find((option) => option.value === type)?.label ?? type;
}

export function getDefaultPromptConfigName(type: ConfigurablePromptType): string {
  switch (type) {
    case "item_filter":
      return "默认兴趣初筛提示词";
    case "item_understanding":
      return "默认条目理解提示词";
    case "cluster_summary":
      return "默认聚合摘要提示词";
    case "cluster_match":
      return "默认归组判定提示词";
    case "cluster_merge":
      return "默认聚合合并提示词";
    case "daily_report":
      return "默认 AI 日报模板";
    case "daily_report_review":
      return "默认 AI 日报审核提示词";
    case "entity_alias_check":
      return "默认实体别名判定提示词";
  }
}

export function getDefaultPromptTemplate(type: ConfigurablePromptType): string {
  switch (type) {
    case "item_filter":
      return "";
    case "item_understanding":
      return DEFAULT_ITEM_UNDERSTANDING_USER_PROMPT_TEMPLATE;
    case "cluster_summary":
      return DEFAULT_CLUSTER_SUMMARY_USER_PROMPT_TEMPLATE;
    case "cluster_match":
      return DEFAULT_CLUSTER_MATCH_USER_PROMPT_TEMPLATE;
    case "cluster_merge":
      return DEFAULT_CLUSTER_MERGE_USER_PROMPT_TEMPLATE;
    case "daily_report":
      return "";
    case "daily_report_review":
      return DEFAULT_DAILY_REPORT_REVIEW_USER_PROMPT_TEMPLATE;
    case "entity_alias_check":
      return DEFAULT_ENTITY_ALIAS_CHECK_USER_PROMPT_TEMPLATE;
  }
}

export function getDefaultPromptSampling(type: ConfigurablePromptType): {
  temperature: number | null;
  maxTokens: number | null;
  topP: number | null;
} {
  switch (type) {
    case "item_filter":
      return { temperature: 0, maxTokens: 128, topP: null };
    case "item_understanding":
      return {
        temperature: 0,
        maxTokens: 8000,
        topP: null,
      };
    case "cluster_summary":
      return {
        temperature: 0.2,
        maxTokens: 2000,
        topP: null,
      };
    case "cluster_match":
      return {
        temperature: 0,
        maxTokens: 80,
        topP: null,
      };
    case "cluster_merge":
      return {
        temperature: 0,
        maxTokens: 2000,
        topP: null,
      };
    case "daily_report":
      return {
        temperature: 0.2,
        maxTokens: 4096,
        topP: null,
      };
    case "daily_report_review":
      return {
        temperature: 0,
        maxTokens: 2048,
        topP: null,
      };
    case "entity_alias_check":
      return {
        temperature: 0,
        maxTokens: 2000,
        topP: null,
      };
  }
}
