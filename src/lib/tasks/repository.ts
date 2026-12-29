import { setTimeout as delay } from "node:timers/promises";

import { prisma } from "@/lib/db";
import {
  computeNextRunAt,
  DEFAULT_CLEANUP_RETENTION_DAYS,
  DEFAULT_SCHEDULE_CRON_EXPRESSION,
  DEFAULT_FULL_TEXT_FETCH_THRESHOLD,
  DEFAULT_AGGREGATION_SPLIT_MAX_EVENTS,
  DEFAULT_DAILY_REPORT_CANDIDATE_LIMIT,
  DEFAULT_DAILY_REPORT_OFFSET_DAYS,
  DEFAULT_DAILY_REPORT_RECENT_TOPIC_LOOKBACK_DAYS,
  DEFAULT_SCHEDULE_TIMEZONE,
  DEFAULT_SOURCE_CONCURRENCY,
  DEFAULT_PER_SOURCE_ITEM_LIMIT,
} from "@/lib/tasks/scheduler";
import {
  DEFAULT_DAILY_REPORT_SCHEDULE_KEY,
  DEFAULT_INGESTION_SCHEDULE_KEY,
  DEFAULT_ITEM_CLEANUP_SCHEDULE_KEY,
  type BackgroundTaskRunKind,
  type EnqueueTaskRunInput,
} from "@/lib/tasks/types";

export async function upsertDefaultIngestionSchedule() {
  const now = new Date();

  return prisma.taskSchedule.upsert({
    where: { key: DEFAULT_INGESTION_SCHEDULE_KEY },
    update: {},
    create: {
      key: DEFAULT_INGESTION_SCHEDULE_KEY,
      enabled: false,
      cronExpression: DEFAULT_SCHEDULE_CRON_EXPRESSION,
      sourceConcurrency: DEFAULT_SOURCE_CONCURRENCY,
      fullTextFetchThreshold: DEFAULT_FULL_TEXT_FETCH_THRESHOLD,
      perSourceItemLimit: DEFAULT_PER_SOURCE_ITEM_LIMIT,
      aggregationSplitMaxEvents: DEFAULT_AGGREGATION_SPLIT_MAX_EVENTS,
      dailyReportCandidateLimit: DEFAULT_DAILY_REPORT_CANDIDATE_LIMIT,
      dailyReportPlanningBatchSize: null,
      dailyReportOffsetDays: DEFAULT_DAILY_REPORT_OFFSET_DAYS,
      dailyReportRecentTopicLookbackDays: DEFAULT_DAILY_REPORT_RECENT_TOPIC_LOOKBACK_DAYS,
      dailyReportAutoPublish: false,
      dailyReportChannelIdsJson: JSON.stringify(["important"]),
      timezone: DEFAULT_SCHEDULE_TIMEZONE,
      nextRunAt: computeNextRunAt({
        cronExpression: DEFAULT_SCHEDULE_CRON_EXPRESSION,
        now,
        timezone: DEFAULT_SCHEDULE_TIMEZONE,
      }),
    },
  });
}

export async function upsertDefaultDailyReportSchedule() {
  const now = new Date();

  return prisma.taskSchedule.upsert({
    where: { key: DEFAULT_DAILY_REPORT_SCHEDULE_KEY },
    update: {},
    create: {
      key: DEFAULT_DAILY_REPORT_SCHEDULE_KEY,
      enabled: false,
      cronExpression: "30 8 * * *",
      sourceConcurrency: DEFAULT_SOURCE_CONCURRENCY,
      fullTextFetchThreshold: DEFAULT_FULL_TEXT_FETCH_THRESHOLD,
      perSourceItemLimit: DEFAULT_PER_SOURCE_ITEM_LIMIT,
      aggregationSplitMaxEvents: DEFAULT_AGGREGATION_SPLIT_MAX_EVENTS,
      dailyReportCandidateLimit: DEFAULT_DAILY_REPORT_CANDIDATE_LIMIT,
      dailyReportPlanningBatchSize: null,
      dailyReportOffsetDays: DEFAULT_DAILY_REPORT_OFFSET_DAYS,
      dailyReportRecentTopicLookbackDays: DEFAULT_DAILY_REPORT_RECENT_TOPIC_LOOKBACK_DAYS,
      dailyReportAutoPublish: false,
      dailyReportChannelIdsJson: JSON.stringify(["important"]),
      timezone: DEFAULT_SCHEDULE_TIMEZONE,
      nextRunAt: computeNextRunAt({
        cronExpression: "30 8 * * *",
        now,
        timezone: DEFAULT_SCHEDULE_TIMEZONE,
      }),
    },
  });
}

export async function upsertDefaultItemCleanupSchedule() {
  const now = new Date();

  return prisma.taskSchedule.upsert({
    where: { key: DEFAULT_ITEM_CLEANUP_SCHEDULE_KEY },
    update: {},
    create: {
      key: DEFAULT_ITEM_CLEANUP_SCHEDULE_KEY,
      enabled: false,
      cronExpression: "0 3 * * *",
      sourceConcurrency: DEFAULT_SOURCE_CONCURRENCY,
      fullTextFetchThreshold: DEFAULT_FULL_TEXT_FETCH_THRESHOLD,
      perSourceItemLimit: DEFAULT_PER_SOURCE_ITEM_LIMIT,
      aggregationSplitMaxEvents: DEFAULT_AGGREGATION_SPLIT_MAX_EVENTS,
      dailyReportCandidateLimit: DEFAULT_DAILY_REPORT_CANDIDATE_LIMIT,
      dailyReportPlanningBatchSize: null,
      dailyReportOffsetDays: DEFAULT_DAILY_REPORT_OFFSET_DAYS,
      dailyReportRecentTopicLookbackDays: DEFAULT_DAILY_REPORT_RECENT_TOPIC_LOOKBACK_DAYS,
      dailyReportAutoPublish: false,
      dailyReportChannelIdsJson: JSON.stringify(["important"]),
      cleanupRetentionDays: DEFAULT_CLEANUP_RETENTION_DAYS,
      timezone: DEFAULT_SCHEDULE_TIMEZONE,
      nextRunAt: computeNextRunAt({
        cronExpression: "0 3 * * *",
        now,
        timezone: DEFAULT_SCHEDULE_TIMEZONE,
      }),
    },
  });
}

export class RecoveryQueueBusyError extends Error {
  constructor(cause: unknown) {
    super("数据库繁忙，抓取失败补偿暂未确认入队，请稍后重试。", { cause });
  }
}

export async function createTaskRun(input: EnqueueTaskRunInput, db = prisma) {
  const data = {
    kind: input.kind,
    triggerType: input.triggerType,
    status: "queued" as const,
    label: input.label,
    entityId: input.entityId ?? null,
  };
  if (input.kind !== "item_processing_recovery") {
    return db.backgroundTaskRun.create({ data });
  }

  // Prisma SQLite starts interactive transactions with BEGIN IMMEDIATE.
  // Acquire the writer lock before checking, including across app/worker connections.
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const active = await tx.backgroundTaskRun.findFirst({
          where: { kind: data.kind, status: { in: ["queued", "running"] } },
          select: { id: true },
        });
        return active ? null : tx.backgroundTaskRun.create({ data });
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "P1008" && code !== "P2034") throw error;
      if (attempt >= 3) throw new RecoveryQueueBusyError(error);
      await delay(10 * attempt);
    }
  }
}

export async function createScheduledTaskRunIfDue(input: {
  scheduleId: string;
  expectedNextRunAt: Date;
  nextRunAt: Date;
  kind: EnqueueTaskRunInput["kind"];
  label: string;
  entityId?: string | null;
}) {
  return prisma.$transaction(async (tx) => {
    const claimedSchedule = await tx.taskSchedule.updateMany({
      where: {
        id: input.scheduleId,
        enabled: true,
        nextRunAt: input.expectedNextRunAt,
      },
      data: { nextRunAt: input.nextRunAt },
    });
    if (claimedSchedule.count !== 1) return false;

    const activeRunCount = await tx.backgroundTaskRun.count({
      where: {
        kind: input.kind,
        status: { in: ["queued", "running"] },
      },
    });
    if (activeRunCount > 0) {
      await tx.taskSchedule.update({
        where: { id: input.scheduleId },
        data: { nextRunAt: input.expectedNextRunAt },
      });
      return false;
    }

    await tx.backgroundTaskRun.create({
      data: {
        kind: input.kind,
        triggerType: "scheduled",
        label: input.label,
        entityId: input.entityId ?? null,
      },
    });
    return true;
  });
}

export async function findNextQueuedTaskRun(excludedKinds: string[] = []) {
  return prisma.backgroundTaskRun.findFirst({
    where: {
      status: "queued",
      ...(excludedKinds.length > 0 ? { kind: { notIn: excludedKinds as BackgroundTaskRunKind[] } } : {}),
    },
    orderBy: { createdAt: "asc" },
  });
}

export async function claimTaskRun(id: string) {
  return prisma.$transaction(async (tx) => {
    const candidate = await tx.backgroundTaskRun.findUnique({
      where: { id },
      select: { id: true, kind: true, status: true },
    });
    if (!candidate || candidate.status !== "queued") return null;

    // P8-D single-flight: the database is the arbitration source across app
    // and worker processes. The conditional update below closes the claim race;
    // callers may retry another queued row when this returns null.
    const activeSameKind = await tx.backgroundTaskRun.count({
      where: {
        kind: candidate.kind,
        status: "running",
        id: { not: id },
      },
    });
    if (activeSameKind > 0) return null;

    const claimed = await tx.backgroundTaskRun.updateMany({
      where: { id, status: "queued" },
      data: { status: "running", startedAt: new Date() },
    });
    if (claimed.count !== 1) return null;

    return tx.backgroundTaskRun.findUniqueOrThrow({ where: { id } });
  });
}

export async function findRecentTaskRuns(limit: number) {
  return prisma.backgroundTaskRun.findMany({
    take: limit,
    orderBy: { createdAt: "desc" },
  });
}
