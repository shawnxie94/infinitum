import {
  ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS,
  ITEM_PROCESSING_RECOVERY_BATCH_SIZE,
  ITEM_PROCESSING_RECOVERY_LOOKBACK_MS,
  ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS,
} from "@/config/constants";
import { RETRIABLE_AGGREGATION_PARSE_STATUSES } from "@/lib/aggregation/status";
import { prisma } from "@/lib/db";
import {
  classifyItemProcessingRecoveryReasons as classifyProcessedItem,
  type ItemProcessingRecoveryReason,
} from "@/lib/items/processing-state";
import { RecoveryQueueBusyError } from "@/lib/tasks/repository";
import { enqueueRecoveryTaskRunIfIdle } from "@/lib/tasks/service";
import { UNDERSTANDING_FAILED, UNDERSTANDING_BLOCKED } from "@/lib/ingestion/content-input";

export function classifyItemProcessingRecoveryReasons(
  item: Parameters<typeof classifyProcessedItem>[0] & { errorMessage?: string | null },
): ItemProcessingRecoveryReason[] {
  if (item.errorMessage?.startsWith(UNDERSTANDING_BLOCKED)) return [];
  if (item.status === "failed" && item.errorMessage?.startsWith(UNDERSTANDING_FAILED) &&
      item.moderationStatus === "allowed" && item.source?.aiParsingEnabled && !item.hasActiveSplitChildren) {
    // Never degrade a failed first understanding into a regular aggregation.
    return ["summary_failed", "analysis_failed"];
  }
  return classifyProcessedItem(item);
}

export type RecoveryCandidate = {
  id: string;
  originalTitle: string;
  clusterId: string | null;
  isAggregation: boolean;
  aggregationParseStatus: string | null;
  hasActiveSplitChildren?: boolean;
  processingAttemptCount: number;
  summaryStatus: string;
  analysisStatus: string;
  eventType: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
  source: {
    aiParsingEnabled: boolean;
    aggregationDetectionEnabled: boolean;
    aggregationEnabled: boolean;
  };
  reasons: ItemProcessingRecoveryReason[];
};

export async function listRecoveryCandidates(now: Date): Promise<RecoveryCandidate[]> {
  const since = new Date(now.getTime() - ITEM_PROCESSING_RECOVERY_LOOKBACK_MS);
  const rows = await prisma.item.findMany({
    where: {
      NOT: { AND: [{ errorMessage: { not: null } }, { errorMessage: { startsWith: UNDERSTANDING_BLOCKED } }] },
      moderationStatus: { in: ["allowed", "restored"] },
      parentItemId: null,
      updatedAt: { gte: since },
      processingAttemptCount: { lt: ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS },
      OR: [
        { nextProcessingRetryAt: null },
        { nextProcessingRetryAt: { lte: now } },
      ],
      AND: [
        { OR: [
          { status: "processed" },
          { status: "failed", errorMessage: { startsWith: UNDERSTANDING_FAILED } },
        ] },
        {
          OR: [
            { summaryStatus: "failed" },
            { analysisStatus: "failed" },
            {
              aggregationParseStatus: {
                in: [...RETRIABLE_AGGREGATION_PARSE_STATUSES],
              },
            },
            {
              AND: [
                { analysisStatus: "succeeded" },
                { isAggregation: false },
                {
                  OR: [
                    { eventSubject: null },
                    { eventObject: null },
                    {
                      AND: [
                        { eventAction: null },
                        { eventType: null },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      source: {
        is: {
          enabled: true,
          aiParsingEnabled: true,
        },
      },
    },
    select: {
      id: true,
      originalTitle: true,
      clusterId: true,
      status: true,
      errorMessage: true,
      moderationStatus: true,
      isAggregation: true,
      aggregationParseStatus: true,
      processingAttemptCount: true,
      nextProcessingRetryAt: true,
      summaryStatus: true,
      analysisStatus: true,
      eventType: true,
      eventSubject: true,
      eventAction: true,
      eventObject: true,
      eventDate: true,
      _count: {
        select: {
          aggregationSplitChildren: true,
        },
      },
      source: {
        select: {
          aiParsingEnabled: true,
          aggregationDetectionEnabled: true,
          aggregationEnabled: true,
        },
      },
    },
    orderBy: [
      { updatedAt: "desc" },
      { nextProcessingRetryAt: "asc" },
    ],
    take: ITEM_PROCESSING_RECOVERY_BATCH_SIZE * 3,
  });

  return rows
    .map((row) => {
      const hasActiveSplitChildren = row._count.aggregationSplitChildren > 0;
      return {
        ...row,
        hasActiveSplitChildren,
        reasons: classifyItemProcessingRecoveryReasons({
          ...row,
          hasActiveSplitChildren,
        }),
      };
    })
    .filter((row) => row.reasons.length > 0)
    .slice(0, ITEM_PROCESSING_RECOVERY_BATCH_SIZE);
}

type RecoveryRequest = {
  triggerType?: "scheduled" | "manual" | "admin_action";
  force?: boolean;
  now?: Date;
};

async function enqueueRecovery({ triggerType = "manual", force, now = new Date() }: RecoveryRequest) {
  if (!force && (await listRecoveryCandidates(now)).length === 0) return null;
  return enqueueRecoveryTaskRunIfIdle(triggerType);
}

const DUE_RECOVERY_INTERVAL_MS = ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS / 3;
let lastCheckAt: number | undefined;
let inFlight: ReturnType<typeof enqueueRecovery> | undefined;

// Only automatic due scans share the throttle. Force skips candidate selection,
// never the database check for an existing queued or running task.
export function enqueueItemProcessingRecoveryTask(input: RecoveryRequest = {}) {
  if (input.triggerType !== "scheduled") return enqueueRecovery(input);
  if (input.force) return enqueueRecovery(input).catch(handleQueueContention);
  if (inFlight) return inFlight;

  const now = input.now ?? new Date();
  const timestamp = now.getTime();
  if (lastCheckAt !== undefined && timestamp >= lastCheckAt && timestamp - lastCheckAt < DUE_RECOVERY_INTERVAL_MS) {
    return Promise.resolve(null);
  }

  inFlight = enqueueRecovery({ ...input, now })
    .then((run) => {
      lastCheckAt = timestamp;
      return run;
    })
    .catch(handleQueueContention)
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}

function handleQueueContention(error: unknown) {
  if (error instanceof RecoveryQueueBusyError) return null;
  throw error;
}
