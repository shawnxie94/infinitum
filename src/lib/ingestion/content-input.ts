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
