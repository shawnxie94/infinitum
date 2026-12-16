import { jsonrepair } from "jsonrepair";

import { normalizeModelResponseText } from "@/lib/ai/response-format";
import { resolveRubricQualityScore, type QualityRubric } from "@/lib/ai/quality-rubric";
import { requireUsableGeneratedSummary } from "@/lib/ai/summary-quality";
import { resolveEventTypeOutput } from "@/lib/event-types/resolve";
import type { EnabledEventTypeResolver } from "@/lib/event-types/types";
import { normalizeOptionalText } from "@/lib/utils/text";
import { isValidCalendarDateParts } from "@/lib/utils/calendar-date";
import { getJsonParseErrorMessage } from "@/lib/ai/provider-types";
import { InvalidJsonModelResponseError } from "@/lib/ai/provider-types";
import type {
  AiEnrichment,
  AiEventSignature,
  ItemUnderstandingResult,
  ParsedEvent,
  ParsedEventSignature,
  QualityBreakdownEntry,
} from "@/lib/ai/provider-types";

const DEFAULT_PARSED_AGGREGATION_MAX_EVENTS = 20;
// Reject only dates more than 180 days before or after article publication.
const MAX_EVENT_DATE_DISTANCE_MS = 180 * 24 * 60 * 60 * 1000;

export const ITEM_UNDERSTANDING_ATTRIBUTION_GUARDRAIL_RULE =
  "归因规则：输入中的 sourceName 仅代表抓取来源或策展渠道名称，不等于事件主体或原始作者；若输入包含 author 或 originalUrl，请结合正文证据区分“事件主体 / 原作者 / 报道或聚合渠道”。当 sourceName 属于社区、聚合站、转载或转述媒体时，禁止将 sourceName 误写成 eventSubject、发布方或当事方，应以正文明确提及的实体或 author 归因。";

function getFallbackEnrichment(
  metadata: { title: string; translateTitle: boolean },
): AiEnrichment {
  return {
    translatedTitle: metadata.translateTitle ? metadata.title : null,
    moderationStatus: "allowed",
    moderationReason: null,
    moderationDetail: null,
    qualityScore: 50,
    qualityRationale: "AI analysis unavailable",
    eventSignature: {
      eventType: null,
      eventSubject: null,
      eventAction: null,
      eventObject: null,
      eventDate: null,
    },
  };
}

export function getFallbackUnderstanding(
  metadata: { title: string; translateTitle: boolean },
): ItemUnderstandingResult {
  return {
    ...getFallbackEnrichment(metadata),
    summary: "",
    aggregation: { isAggregation: false, mainEvent: null, events: [] },
    diagnostics: {
      summaryValid: false,
      analysisValid: false,
      aggregationValid: false,
    },
  };
}

function isValidQualityScore(value: unknown) {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;

  return Number.isFinite(numeric) && numeric >= 0 && numeric <= 100;
}

function hasCompleteParsedEvent(event: ParsedEvent) {
  return Boolean(
    event.title &&
    event.oneLiner &&
    event.eventSubject &&
    event.eventAction &&
    event.eventObject &&
    isValidQualityScore(event.qualityScore),
  );
}

export function parseItemUnderstandingOutput(
  rawContent: string,
  inputText: string,
  fallback: ItemUnderstandingResult,
  translateTitle: boolean,
  maxEvents: number,
  qualityRubric: QualityRubric | null = null,
  publishedAt?: string | null,
  eventTypeResolver?: EnabledEventTypeResolver | null,
): ItemUnderstandingResult {
  const normalized = normalizeModelResponseText(rawContent);
  let parsed: Record<string, unknown>;

  try {
    parsed = JSON.parse(normalized) as Record<string, unknown>;
  } catch (initialError) {
    try {
      parsed = JSON.parse(jsonrepair(normalized)) as Record<string, unknown>;
      console.warn(
        `[AI Provider] Repaired invalid item understanding JSON (length=${normalized.length}, initialError=${getJsonParseErrorMessage(initialError)})`,
      );
    } catch (repairError) {
      throw new InvalidJsonModelResponseError(
        `统一条目理解模型返回了无法解析的 JSON（长度 ${normalized.length}）：${getJsonParseErrorMessage(initialError)}；本地修复失败：${getJsonParseErrorMessage(repairError)}`,
      );
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidJsonModelResponseError("统一条目理解 JSON 顶层必须是对象。");
  }

  let summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  let summaryValid = false;
  if (summary) {
    try {
      summary = requireUsableGeneratedSummary(summary, inputText);
      summaryValid = true;
    } catch {
      summary = "";
    }
  }

  const analysisValid =
    (parsed.moderationStatus === "allowed" || parsed.moderationStatus === "filtered") &&
    isValidQualityScore(parsed.qualityScore) &&
    typeof parsed.qualityRationale === "string" &&
    parsed.qualityRationale.trim().length > 0;
  const enrichment = buildEnrichmentFromParsed(
    parsed as Parameters<typeof buildEnrichmentFromParsed>[0],
    fallback,
    translateTitle,
    qualityRubric,
    eventTypeResolver,
  );
  const rawAggregation = parsed.aggregation && typeof parsed.aggregation === "object"
    ? parsed.aggregation as Record<string, unknown>
    : null;
  const isAggregation = rawAggregation?.isAggregation === true;
  const events = Array.isArray(rawAggregation?.events)
    ? rawAggregation.events
        .map((event) => normalizeParsedEvent(event as Partial<ParsedEvent>, qualityRubric, eventTypeResolver))
        .filter((event): event is ParsedEvent => event !== null)
        .filter(hasCompleteParsedEvent)
        .slice(0, maxEvents)
    : [];
  const mainEvent = normalizeParsedEventSignature(
    rawAggregation?.mainEvent as Partial<ParsedEventSignature> | null | undefined,
    eventTypeResolver,
  );
  const aggregationValid = Boolean(
    rawAggregation &&
    typeof rawAggregation.isAggregation === "boolean" &&
    (!isAggregation || events.length > 0),
  );
  return {
    ...enrichment,
    eventSignature: sanitizeSignatureDate(enrichment.eventSignature, publishedAt),
    summary,
    aggregation: aggregationValid
      ? sanitizeAggregationDates({ isAggregation, mainEvent, events: isAggregation ? events : [] }, publishedAt)
      : sanitizeAggregationDates(fallback.aggregation, publishedAt),
    diagnostics: {
      summaryValid,
      analysisValid,
      aggregationValid,
    },
  };
}

export function normalizeAggregationSplitMaxEvents(value: number | null | undefined) {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_PARSED_AGGREGATION_MAX_EVENTS;
}

function sanitizeSignatureDate<T extends AiEventSignature | ParsedEventSignature>(
  signature: T,
  publishedAt?: string | null,
): T {
  let eventDate = normalizeEventDate(signature.eventDate);
  const publicationDate = normalizeEventDate(publishedAt);
  if (eventDate && publicationDate) {
    const distanceMs = Math.abs(
      Date.parse(`${eventDate}T00:00:00Z`) - Date.parse(`${publicationDate}T00:00:00Z`),
    );
    if (distanceMs > MAX_EVENT_DATE_DISTANCE_MS) eventDate = null;
  }
  return { ...signature, eventDate };
}

function sanitizeAggregationDates(
  aggregation: ItemUnderstandingResult["aggregation"],
  publishedAt?: string | null,
): ItemUnderstandingResult["aggregation"] {
  return {
    ...aggregation,
    mainEvent: aggregation.mainEvent ? sanitizeSignatureDate(aggregation.mainEvent, publishedAt) : null,
    events: aggregation.events.map((event) => sanitizeSignatureDate(event, publishedAt)),
  };
}

function normalizeParsedEventSignature(
  raw: Partial<ParsedEventSignature> | null | undefined,
  eventTypeResolver?: EnabledEventTypeResolver | null,
): ParsedEventSignature | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const resolution = resolveEventTypeOutput(raw.eventType ?? null, eventTypeResolver ?? null);

  return {
    eventType: resolution?.key ?? null,
    ...(resolution?.rawValue ? { eventTypeRaw: resolution.rawValue } : {}),
    eventSubject: typeof raw.eventSubject === "string" ? raw.eventSubject.trim() || null : null,
    eventAction: typeof raw.eventAction === "string" ? raw.eventAction.trim() || null : null,
    eventObject: typeof raw.eventObject === "string" ? raw.eventObject.trim() || null : null,
    eventDate: normalizeEventDate(raw.eventDate ?? null),
  };
}

function normalizeQualityBreakdown(value: unknown): QualityBreakdownEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: QualityBreakdownEntry[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }

    const name = typeof (entry as { name?: unknown }).name === "string"
      ? (entry as { name: string }).name.trim()
      : "";
    const rawScore = (entry as { score?: unknown }).score;
    const score = typeof rawScore === "number"
      ? rawScore
      : typeof rawScore === "string" && rawScore.trim()
        ? Number(rawScore)
        : Number.NaN;

    if (!name || !Number.isFinite(score)) {
      return [];
    }

    normalized.push({ name, score: Math.round(score) });
  }

  return normalized;
}

function normalizeParsedEvent(
  raw: Partial<ParsedEvent>,
  qualityRubric: QualityRubric | null,
  eventTypeResolver?: EnabledEventTypeResolver | null,
): ParsedEvent | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const signature = normalizeParsedEventSignature(raw, eventTypeResolver);
  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 120) || null : null;
  const oneLiner = typeof raw.oneLiner === "string" ? raw.oneLiner.trim() : "";
  const qualityBreakdown = normalizeQualityBreakdown(raw.qualityBreakdown);
  const rubricScore = resolveRubricQualityScore(qualityRubric, qualityBreakdown);
  const legacyScore = isValidQualityScore(raw.qualityScore)
    ? normalizeScore(raw.qualityScore, 50)
    : null;
  const qualityScore = rubricScore.matched ? rubricScore.score : legacyScore;

  if (!title || !oneLiner || qualityScore === null) {
    return null;
  }

  return {
    eventType: signature?.eventType ?? null,
    ...(signature?.eventTypeRaw ? { eventTypeRaw: signature.eventTypeRaw } : {}),
    eventSubject: signature?.eventSubject ?? null,
    eventAction: signature?.eventAction ?? null,
    eventObject: signature?.eventObject ?? null,
    eventDate: signature?.eventDate ?? null,
    title,
    oneLiner,
    qualityScore,
    qualityBreakdown,
    sourceUrl: normalizeSourceUrl(raw.sourceUrl ?? null),
  };
}

function normalizeModerationStatus(value: string | null | undefined): AiEnrichment["moderationStatus"] {
  return value === "filtered" || value === "restored" ? value : "allowed";
}

function normalizeModerationReason(value: string | null | undefined): AiEnrichment["moderationReason"] {
  return value === "marketing" ||
    value === "low_quality" ||
    value === "duplicate_noise" ||
    value === "rule_filter" ||
    value === "rule_blacklist" ||
    value === "other"
    ? value
    : null;
}

function normalizeScore(value: number | string | null | undefined, fallback: number): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;

  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  return Math.max(0, Math.min(100, Math.round(numeric)));
}

/**
 * 旧版封闭枚举校验已由注册表解析（resolveEventTypeOutput）取代，见
 * normalizeParsedEventSignature / buildEventSignatureFromParsed。
 */

function normalizeEventDate(value: unknown): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const [, year, month, day] = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/)!;
  return isValidCalendarDateParts({ year: Number(year), month: Number(month), day: Number(day) })
    ? trimmed
    : null;
}

function normalizeSourceUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function buildEventSignatureFromParsed(
  parsed: {
    eventType?: string | null;
    eventSubject?: string | null;
    eventAction?: string | null;
    eventObject?: string | null;
    eventDate?: string | null;
    eventSignature?: {
      eventType?: string | null;
      eventSubject?: string | null;
      eventAction?: string | null;
      eventObject?: string | null;
      eventDate?: string | null;
    } | null;
  },
  fallback: AiEventSignature,
  eventTypeResolver?: EnabledEventTypeResolver | null,
): AiEventSignature {
  const parsedSignature = parsed.eventSignature ?? {};
  const explicit = (key: "eventDate" | "eventObject") => {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) return parsed[key];
    return Object.prototype.hasOwnProperty.call(parsedSignature, key) ? parsedSignature[key] : undefined;
  };
  const dateValue = explicit("eventDate");
  const objectValue = explicit("eventObject");
  const resolution = resolveEventTypeOutput(parsed.eventType ?? parsedSignature.eventType, eventTypeResolver ?? null);

  return {
    eventType: resolution?.key ?? fallback.eventType,
    ...(resolution?.rawValue
      ? { eventTypeRaw: resolution.rawValue }
      : fallback.eventTypeRaw
        ? { eventTypeRaw: fallback.eventTypeRaw }
        : {}),
    eventSubject: normalizeOptionalText(parsed.eventSubject ?? parsedSignature.eventSubject, fallback.eventSubject),
    eventAction: normalizeOptionalText(parsed.eventAction ?? parsedSignature.eventAction, fallback.eventAction),
    eventObject: objectValue === undefined
      ? fallback.eventObject
      : normalizeOptionalText(typeof objectValue === "string" ? objectValue : null, null),
    eventDate: normalizeEventDate(dateValue === undefined ? fallback.eventDate : dateValue),
  };
}

function buildEnrichmentFromParsed(
  parsed: {
    translatedTitle?: string | null;
    moderationStatus?: string | null;
    moderationReason?: string | null;
    moderationDetail?: string | null;
    qualityScore?: number | string | null;
    qualityBreakdown?: unknown;
    qualityRationale?: string | null;
    eventType?: string | null;
    eventSubject?: string | null;
    eventAction?: string | null;
    eventObject?: string | null;
    eventDate?: string | null;
    eventSignature?: {
      eventType?: string | null;
      eventSubject?: string | null;
      eventAction?: string | null;
      eventObject?: string | null;
      eventDate?: string | null;
    } | null;
  },
  fallback: AiEnrichment,
  translateTitle: boolean,
  qualityRubric: QualityRubric | null = null,
  eventTypeResolver?: EnabledEventTypeResolver | null,
): AiEnrichment {
  // 总分以代码计算为准：qualityBreakdown 逐维度校验通过时做档位吸附求和；
  // 子分缺失或非法时回退到模型输出的单字段 qualityScore（兼容旧提示词与
  // 自定义提示词）；两者都不可用才是 fallback。
  const rubricScore = resolveRubricQualityScore(qualityRubric, parsed.qualityBreakdown);
  return {
    translatedTitle: translateTitle ? parsed.translatedTitle?.trim() || fallback.translatedTitle : null,
    moderationStatus: normalizeModerationStatus(parsed.moderationStatus),
    moderationReason: normalizeModerationReason(parsed.moderationReason),
    moderationDetail: parsed.moderationDetail?.trim() || fallback.moderationDetail,
    qualityScore: rubricScore.matched
      ? rubricScore.score
      : normalizeScore(parsed.qualityScore, fallback.qualityScore),
    qualityRationale: parsed.qualityRationale?.trim() || fallback.qualityRationale,
    eventSignature: buildEventSignatureFromParsed(parsed, fallback.eventSignature, eventTypeResolver),
  };
}
