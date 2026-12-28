import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { parseTaskPipelineCheckpointJson } from "@/lib/tasks/checkpoint";
import type { TaskPipelineCheckpoint } from "@/lib/tasks/types";
import { DAILY_REPORT_TIMEZONE, type DailyReportCandidateSnapshotEntry } from "./types";
import { buildQualityTrace, readSnapshot } from "./quality-trace";
import type { QualityPool } from "./quality-input";

type Trace = ReturnType<typeof buildQualityTrace>;
type Identity = { id: string; date: string; reportId?: string; revisionId?: string; taskRunId?: string | null; outcome: string };

async function save(identity: Identity, trace: Trace) {
  const record = { ...identity, totals: JSON.stringify(trace.totals), metadata: JSON.stringify(trace.metadata) };
  await prisma.$transaction(async tx => {
    await tx.dailyQuality.upsert({ where: { id: identity.id }, create: record, update: record });
    await tx.dailyQualityCandidate.deleteMany({ where: { qualityId: identity.id } });
    if (trace.rows.length) await tx.dailyQualityCandidate.createMany({
      data: trace.rows.map(row => ({ ...row, qualityId: identity.id })),
    });
  }, { timeout: 15000 });
}

export async function trackQuality(date: string, action: () => Promise<unknown>) {
  try {
    await action();
  } catch {
    console.warn("[daily-quality] projection unavailable, backfill required", date);
  }
}

export async function recordUnfinished(date: string, taskRunId: string | null | undefined, outcome: string,
  checkpoint: TaskPipelineCheckpoint | null, pool?: QualityPool | null, reason?: string, snapshot?: unknown) {
  if (checkpoint?.failureCode === "checkpoint_mismatch") pool = null;
  const candidates = (checkpoint?.candidateSnapshot ?? snapshot) as DailyReportCandidateSnapshotEntry[] | undefined;
  const trace = buildQualityTrace({
    candidates: Array.isArray(candidates) ? candidates : undefined,
    quality: { pool },
  }, null, [], checkpoint);
  await save({ id: `run:${taskRunId ?? randomUUID()}`, date, taskRunId, outcome },
    { ...trace, metadata: { ...trace.metadata, ...reason && { reason } } });
}

const fields = {
  candidateSnapshot: true, inputHash: true, taskRunId: true, summaryJson: true, modelName: true,
  sources: { select: { sourceNumber: true, sourceName: true, title: true, itemId: true, clusterId: true } },
} as const;

export async function projectReport(date: string, write = false, revisionId?: string) {
  const report = await prisma.dailyReport.findUnique({
    where: { date_timezone: { date, timezone: DAILY_REPORT_TIMEZONE } },
    select: { id: true, currentRevisionId: true, generatedAt: true },
  });
  if (!report) return null;
  const revision = revisionId ?? report.currentRevisionId;
  const version = revision ? await prisma.dailyReportRevision.findFirstOrThrow({
    where: { id: revision, dailyReportId: report.id },
    select: { ...fields, createdAt: true, templateSignature: true, pipelineVersion: true, action: true, restoredFromRevisionId: true },
  }) : null;
  const row = version ?? await prisma.dailyReport.findUniqueOrThrow({ where: { id: report.id }, select: fields });
  const origin = version?.restoredFromRevisionId ? await prisma.dailyReportRevision.findFirst({
    where: { id: version.restoredFromRevisionId, dailyReportId: report.id, inputHash: row.inputHash },
    select: { taskRunId: true },
  }) : null;
  const taskRunId = row.taskRunId ?? origin?.taskRunId;
  const task = taskRunId ? await prisma.backgroundTaskRun.findUnique({
    where: { id: taskRunId }, select: { pipelineCheckpointJson: true },
  }) : null;
  const checkpoint = parseTaskPipelineCheckpointJson(task?.pipelineCheckpointJson);
  const verified = checkpoint?.inputHash === row.inputHash ? checkpoint : null;
  const snapshot = readSnapshot(row.candidateSnapshot);
  // Only compare earlier publications still verifiable at the original generation cutoff.
  // A baseline/restore timestamp is not proof of the original publication time.
  const cutoff = version ? version.action === "generated" ? version.createdAt : null : report.generatedAt;
  const previous = !snapshot.quality?.pool && cutoff ? await previousPublications(date, cutoff) : undefined;
  const trace = buildQualityTrace(snapshot, JSON.parse(row.summaryJson), row.sources, verified, previous);
  const id = revision ? `revision:${revision}` : `legacy:${report.id}`;
  const metadata = {
    ...trace.metadata, model: row.modelName, template: verified?.templateSignature, pipeline: verified?.pipelineVersion,
    ...(version && { template: version.templateSignature ?? verified?.templateSignature, pipeline: version.pipelineVersion ?? verified?.pipelineVersion,
      action: version.action, restoredFrom: version.restoredFromRevisionId }),
  };
  if (write) await save({ id, date, reportId: report.id, revisionId: revision ?? undefined,
    taskRunId, outcome: trace.totals.partial ? "partial" : "generated" }, { ...trace, metadata });
  return { date, id, totals: trace.totals };
}

async function previousPublications(date: string, cutoff: Date): Promise<QualityPool["history"]> {
  const from = new Date(Date.parse(date) - 7 * 86400000).toISOString().slice(0, 10);
  const rows = await prisma.dailyReportSource.findMany({
    where: { dailyReport: { timezone: DAILY_REPORT_TIMEZONE, date: { gte: from, lt: date },
      status: "published", publishedAt: { lte: cutoff }, generatedAt: { lte: cutoff } } },
    orderBy: [{ dailyReport: { date: "desc" } }, { id: "asc" }],
    select: { dailyReport: { select: { date: true } }, topic: true, sectionName: true,
      sourceName: true, title: true, clusterId: true, itemId: true, eventType: true, eventSubject: true,
      eventAction: true, eventObject: true, eventDate: true },
  });
  return rows.map(({ dailyReport, ...source }) => ({ ...source, date: dailyReport.date }));
}

// Old tasks can prove failure or cancellation. Success alone cannot prove a skip.
export async function backfillUnfinished(date: string, write: boolean) {
  let cursor = "";
  let missing = 0;
  for (;;) {
    const tasks = await prisma.backgroundTaskRun.findMany({
      where: { kind: "daily_report_generate", entityId: date, status: { in: ["failed", "cancelled"] }, id: { gt: cursor } },
      orderBy: { id: "asc" }, take: 20, select: { id: true, status: true },
    });
    for (const task of tasks) {
      cursor = task.id;
      if (await prisma.dailyQuality.findFirst({ where: { taskRunId: task.id }, select: { id: true } })) continue;
      missing++;
      if (!write) continue;
      const row = await prisma.backgroundTaskRun.findUniqueOrThrow({
        where: { id: task.id }, select: { pipelineCheckpointJson: true },
      });
      await recordUnfinished(date, task.id, task.status, parseTaskPipelineCheckpointJson(row.pipelineCheckpointJson));
    }
    if (tasks.length < 20) return missing;
  }
}
