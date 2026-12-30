import { createHash } from "node:crypto";
import { TransportAdmissionError } from "@infinitum/ai/provider/transports";
import { InvalidFilterResponse, type ItemFilter, type Verdict } from "@/lib/ai/protocols/item-filter";
import { articleEvidence } from "./content-input";
import type { ParsedFeedItem } from "./types";

const BODY_LIMIT = 28_000;

type Round = Verdict | { failure: InvalidFilterResponse["failure"] | "request_failed" | "timeout" };

function screeningOutcome(round: Round | undefined) {
  if (!round || typeof round !== "object") return;
  if ("failure" in round) {
    if (["invalid_response", "truncated", "empty_response", "request_failed", "timeout"].includes(round.failure)) {
      return "failedOpen" as const;
    }
    return;
  }
  if (round.decision === "pass" || round.decision === "uncertain") return "passed" as const;
  if (round.decision === "filter") return "rejected" as const;
}

function prismaErrorCode(error: unknown) {
  // TransportAdmissionError → RequestAuditStorageError → Prisma error.
  for (let depth = 0; depth < 3 && error && typeof error === "object"; depth++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && /^P[0-9]{4}$/.test(code)) return code;
    error = cause;
  }
}

function clean(text?: string | null) {
  return articleEvidence(text).replace(/\s+/g, " ").trim();
}

function hasNewEvidence(body: string, known: string[]) {
  const compact = (text: string) => text.replace(/https?:\/\/\S+/gi, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
  let novel = compact(body);
  for (const text of known) {
    const previous = compact(text);
    if (!previous) continue;
    if (previous.includes(novel)) return false;
    novel = novel.replaceAll(previous, "");
  }
  return novel.length >= 20;
}

// A transcript belongs only to this invocation. The checkpoint stores codes
// and an identity, never the messages or the model's free-form output.
export async function startInterestFilter(input: {
  run: ItemFilter;
  policyHash?: string;
  item: ParsedFeedItem;
  title: string;
  source: string;
  rssContent: string | null;
  rssExcerpt: string | null;
  fullText: string | null;
  threshold: number;
  checkpoint?: string | null;
  signal?: AbortSignal;
}) {
  const rss = clean(input.rssContent);
  const excerpt = clean(input.rssExcerpt);
  const summary = excerpt || rss;
  const cachedBody = clean(input.fullText);
  const encoded = input.item["content:encoded"];
  const hasBody = Boolean(cachedBody || (rss && (input.item.content || encoded) &&
    (rss.length >= input.threshold || (encoded && hasNewEvidence(rss, [excerpt, input.title])))));
  const evidence: Parameters<ItemFilter>[0]["evidence"] = {
    title: input.title.slice(0, 512),
    source: input.source.slice(0, 160),
    categories: Array.isArray(input.item.categories)
      ? input.item.categories.slice(0, 12).filter((value): value is string => typeof value === "string")
        .map((value) => value.slice(0, 80))
      : [],
    summary: summary.slice(0, 2000),
    body: hasBody ? (cachedBody || rss).slice(0, BODY_LIMIT) : undefined,
  };
  if (evidence.body?.startsWith(evidence.summary)) evidence.summary = "";

  const identity = (body: string) => createHash("sha256").update(JSON.stringify([
    input.policyHash, evidence.title, evidence.source, evidence.categories, summary, rss, body, input.threshold,
  ])).digest("hex");
  if (input.policyHash && input.checkpoint) {
    try {
      const previous = JSON.parse(input.checkpoint);
      if (previous?.identity === identity(cachedBody) && previous.completed === true) {
        const json = input.checkpoint;
        const last = Array.isArray(previous.rounds) ? previous.rounds.at(-1) : undefined;
        const outcome = screeningOutcome(last);
        // Completed checkpoints can only represent items allowed through.
        return { rejected: false, needsEvidence: false, finish: async () => ({
          json, rejection: null, outcome: outcome === "rejected" ? undefined : outcome,
        }) };
      }
    } catch {
      // Ignore an unreadable checkpoint.
    }
  }
  const rounds: Round[] = [];
  async function ask(followUp?: Parameters<ItemFilter>[0]["followUp"]) {
    input.signal?.throwIfAborted();
    try {
      const result = await input.run({ evidence, followUp, signal: input.signal });
      // A title alone cannot establish what the entire article covers.
      if (result.verdict.decision === "filter" &&
          !followUp && ![evidence.body, evidence.summary].some((text) => text && text !== evidence.title)) {
        throw new InvalidFilterResponse("缺少主体证据");
      }
      rounds.push(result.verdict);
      return result;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof InvalidFilterResponse) {
        rounds.push({ failure: error.failure });
        return;
      }
      const failure = error instanceof Error && /timeout|timed out/i.test(error.name + error.message)
        ? "timeout" : "request_failed";
      rounds.push({ failure });
      const admission = error instanceof TransportAdmissionError ? error : undefined;
      console.warn(JSON.stringify({
        round: rounds.length,
        failure,
        errorName: admission ? "TransportAdmissionError" : error instanceof Error ? "Error" : "Unknown",
        admissionReason: admission && ["audit_storage", "budget_exhausted", "unresolved_outcome"].includes(admission.reason)
          ? admission.reason : undefined,
        errorCode: prismaErrorCode(error),
      }));
    }
  }
  const first = await ask();
  const needsEvidence = !hasBody && first?.verdict.decision === "uncertain";
  return {
    rejected: first?.verdict.decision === "filter",
    needsEvidence,
    async finish(fullText: string | null, blocked: boolean) {
      let verdict = first?.verdict;
      const body = fullText === input.fullText ? cachedBody : clean(fullText);
      const supplement = body.slice(0, BODY_LIMIT);
      if (!blocked && needsEvidence && hasNewEvidence(supplement, [summary, rss, input.title])) {
        const second = await ask({ previous: first.response, body: supplement });
        verdict = second?.verdict;
      }
      const rejection = verdict?.decision === "filter" ? verdict.reasonCode : null;
      const json = JSON.stringify({ identity: identity(body), rounds, completed: !blocked && !rejection });
      return { json, rejection, outcome: screeningOutcome(rounds.at(-1)) };
    },
  };
}
