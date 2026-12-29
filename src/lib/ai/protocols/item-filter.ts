import { z } from "zod";

const verdict = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("pass"), reasonCode: z.literal("in_scope") }).strict(),
  z.object({ decision: z.literal("filter"), reasonCode: z.enum(["out_of_scope", "marketing", "noise"]) }).strict(),
  z.object({ decision: z.literal("uncertain"), reasonCode: z.literal("insufficient_signal") }).strict(),
]);

export type Verdict = z.infer<typeof verdict>;
export type ItemFilter = (input: {
  evidence: { title: string; source: string; categories: string[]; summary: string; body?: string };
  followUp?: { previous: string; body: string };
  signal?: AbortSignal;
}) => Promise<{ verdict: Verdict; response: string }>;

export class InvalidFilterResponse extends Error {
  constructor(message: string, readonly failure: "invalid_response" | "truncated" | "empty_response" = "invalid_response") {
    super(message);
  }
}

export function parseFilterResponse(response: string) {
  if (!response.trim()) throw new InvalidFilterResponse("条目初筛响应为空", "empty_response");
  try {
    if (response.length <= 512) return { verdict: verdict.parse(JSON.parse(response)), response };
  } catch {
    // Never include untrusted model output in diagnostics.
  }
  throw new InvalidFilterResponse("条目初筛响应无效");
}
