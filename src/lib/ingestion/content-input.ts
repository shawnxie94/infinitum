import type { ItemUnderstandingResult } from "@/lib/ai/provider-types";
import { isTerminalTransportError } from "@infinitum/ai/provider/transports";
import { buildAggregationParsingInput } from "@/lib/ingestion/model-input";

export const MISSING_ARTICLE_BODY = "未取得可用正文";

// Recognize extraction artifacts, never infer quality from length or a single keyword.
export function articleEvidence(raw?: string | null) {
  if (!raw) return "";
  const text = buildAggregationParsingInput(raw.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ")).trim();
  const plain = text.replace(/\(link: [^)]+\)/g, "").replace(/\s+/g, " ").trim();
  if (!plain || /^(?:access denied|just a moment[.…]*|enable javascript|sign in|404 not found|登录后查看|请开启JavaScript)$/i.test(plain)) return "";
  if (/^(?:skip to content|navigation menu|toggle navigation|sign in|sign up|github|homepage|search|\s)+$/i.test(plain)) return "";
  if (!plain.replace(/(?:[.#][\w-]+|body|html|table|td|a|p|div|span|\*)\s*\{\s*[\w-]+\s*:[^{}]*\}/gi, "").trim()) return "";
  return text;
}

export function buildItemUnderstandingInput(input: {
  fullText?: string | null;
  rssContent?: string | null;
  rssExcerpt?: string | null;
  originalTitle: string;
}): string {
  const candidates = [
    input.fullText,
    input.rssContent,
    input.rssExcerpt,
    input.originalTitle,
  ];
  for (const candidate of candidates) {
    const text = articleEvidence(candidate);
    if (text) return text;
  }
  return input.originalTitle;
}

// Only an actual summary or analysis can make the item publishable. The
// aggregation flag alone (including "not an aggregation") is insufficient.
export function hasUsableUnderstanding(result: ItemUnderstandingResult) {
  return result.diagnostics.analysisValid || (result.diagnostics.summaryValid && Boolean(result.summary?.trim()));
}

export const UNDERSTANDING_FAILED = "条目理解失败";
export const UNDERSTANDING_BLOCKED = "条目理解停止重试";

export function understandingFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "无有效摘要或分析";
  if (message.startsWith(UNDERSTANDING_BLOCKED)) return message;
  const apiError = error as { code?: unknown; data?: { error?: { code?: unknown } }; error?: { code?: unknown } } | null;
  const code = apiError?.data?.error?.code ?? apiError?.error?.code ?? apiError?.code;
  const refused = String(code) === "1301" || /(?:^|code["'：:=\s]+|错误码[：:\s]*|\()1301\b/i.test(message);
  if (refused || /content_filter|内容安全|敏感内容|内容不安全/i.test(message)) {
    return UNDERSTANDING_BLOCKED + "：内容安全拒绝" + (refused ? " (1301)" : "");
  }
  if (isTerminalTransportError(error)) return UNDERSTANDING_BLOCKED + "：" + message;
  return UNDERSTANDING_FAILED + "：" + message;
}
