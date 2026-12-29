
import { describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { enqueueItemProcessingRecoveryTask } from "@/lib/items/processing-recovery";
import {
  classifyItemProcessingRecoveryReasons,
  computeItemProcessingRetryAt,
} from "@/lib/items/processing-state";
import {
  ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS,
  ITEM_PROCESSING_RECOVERY_BATCH_SIZE,
  ITEM_PROCESSING_RECOVERY_MAX_DELAY_MS,
  ITEM_PROCESSING_RECOVERY_MAX_ROUNDS,
} from "@/config/constants";

describe("item processing recovery state", () => {
  it("classifies failed summary/analysis and retriable aggregation", () => {
    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "failed",
        analysisStatus: "succeeded",
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: "Toolkit",
        source: { aiParsingEnabled: true, aggregationDetectionEnabled: true },
      }),
    ).toEqual(["summary_failed"]);

    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "succeeded",
        analysisStatus: "failed",
        source: { aiParsingEnabled: true },
      }),
    ).toEqual(["analysis_failed"]);

    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "succeeded",
        analysisStatus: "succeeded",
        aggregationParseStatus: "failed",
        source: { aiParsingEnabled: true, aggregationDetectionEnabled: true },
      }),
    ).toEqual(["aggregation_retriable"]);
  });

  it("keeps aggregation parents with active split children out of re-split recovery", () => {
    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "succeeded",
        analysisStatus: "failed",
        isAggregation: true,
        aggregationParseStatus: "parsed",
        hasActiveSplitChildren: true,
        source: { aiParsingEnabled: true, aggregationDetectionEnabled: true },
      }),
    ).toEqual([]);

    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "succeeded",
        analysisStatus: "succeeded",
        isAggregation: true,
        aggregationParseStatus: "failed",
        hasActiveSplitChildren: true,
        source: { aiParsingEnabled: true, aggregationDetectionEnabled: true },
      }),
    ).toEqual([]);

    // Summary failure still triggers recovery so the summary can be regenerated
    // without re-splitting the parent.
    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "failed",
        analysisStatus: "succeeded",
        isAggregation: true,
        aggregationParseStatus: "parsed",
        hasActiveSplitChildren: true,
        source: { aiParsingEnabled: true, aggregationDetectionEnabled: true },
      }),
    ).toEqual(["summary_failed"]);
  });

  it("classifies incomplete event signatures as recovery candidates", () => {
    expect(
      classifyItemProcessingRecoveryReasons({
        status: "processed",
        moderationStatus: "allowed",
        summaryStatus: "succeeded",
        analysisStatus: "succeeded",
        isAggregation: false,
        eventType: "launch",
        eventSubject: "OpenAI",
        eventAction: "发布",
        eventObject: null,
        source: { aiParsingEnabled: true },
      }),
    ).toEqual(["incomplete_signature"]);
  });

  it("uses a 30-item batch with at most 3 continuation rounds", () => {
    expect(ITEM_PROCESSING_RECOVERY_BATCH_SIZE).toBe(30);
    expect(ITEM_PROCESSING_RECOVERY_MAX_ROUNDS).toBe(3);
  });

  it("shares an automatic scan, releases on error and only throttles after success", async () => {
    const input = { triggerType: "scheduled", now: new Date("2026-05-10T00:00:00Z") } as const;
    const scan = vi.spyOn(prisma.item, "findMany").mockRejectedValueOnce(new Error("scan failed")).mockResolvedValue([]);
    try {
      const first = enqueueItemProcessingRecoveryTask(input);
      expect(enqueueItemProcessingRecoveryTask(input)).toBe(first);
      await expect(first).rejects.toThrow("scan failed");
      await expect(enqueueItemProcessingRecoveryTask(input)).resolves.toBeNull();
      await expect(enqueueItemProcessingRecoveryTask(input)).resolves.toBeNull();
      expect(scan).toHaveBeenCalledTimes(2);
      await enqueueItemProcessingRecoveryTask({ ...input, triggerType: "manual" });
      expect(scan).toHaveBeenCalledTimes(3);
    } finally {
      scan.mockRestore();
    }
  });

  it("computes exponential retry backoff with a cap", () => {
    const now = new Date("2026-04-10T00:00:00.000Z");
    expect(computeItemProcessingRetryAt(1, now).getTime() - now.getTime()).toBe(
      ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS,
    );
    expect(computeItemProcessingRetryAt(2, now).getTime() - now.getTime()).toBe(
      ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS * 2,
    );
    expect(computeItemProcessingRetryAt(10, now).getTime() - now.getTime()).toBe(
      ITEM_PROCESSING_RECOVERY_MAX_DELAY_MS,
    );
  });
});
