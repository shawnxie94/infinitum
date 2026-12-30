import { type Prisma, PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS,
  ITEM_PROCESSING_RECOVERY_BATCH_SIZE,
  ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS,
} from "@/config/constants";
import { prisma } from "@/lib/db";
import { enqueueItemProcessingRecoveryTask, listRecoveryCandidates } from "@/lib/items/processing-recovery";
import { createTaskRun } from "@/lib/tasks/repository";
import {
  claimNextQueuedTaskRun,
  ensureDefaultDailyReportSchedule,
  getBackgroundTaskMonitorSnapshot,
  ensureDefaultIngestionSchedule,
  enqueueTaskRun,
  getTaskRun,
  listRecentTaskRuns,
  requestTaskRunCancellation,
  resumeTaskRun,
  TASK_RUN_CANCELLED_LABEL,
  TASK_RUN_CANCELLED_MESSAGE,
  updateTaskRun,
  updateDefaultIngestionSchedule,
} from "@/lib/tasks/service";
import {
  dispatchWithDeadline,
  recoverStaleTaskRuns,
  recoverWorkerStartupTasks,
  runWorkerCycle,
  runWorkerWatchdogTick,
} from "@/lib/tasks/worker";

describe("background task persistence", () => {
  beforeEach(async () => {
    await prisma.item.deleteMany();
    await prisma.fetchRun.deleteMany();
    await prisma.backgroundTaskRun.deleteMany();
    await prisma.source.deleteMany();
    await prisma.sourceGroup.deleteMany();
    await prisma.blacklistKeyword.deleteMany();
    await prisma.taskSchedule.deleteMany();
  });

  it("creates the default ingestion schedule once", async () => {
    const schedule = await prisma.taskSchedule.create({
      data: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T01:00:00.000Z"),
      },
    });

    expect(schedule.key).toBe("ingestion_default");
    expect(schedule.cronExpression).toBe("0 * * * *");
    expect(schedule.sourceConcurrency).toBe(2);
    expect(schedule.fullTextFetchThreshold).toBe(80);
  });

  it("links fetch runs to a background task run", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "queued",
        label: "默认抓取任务",
      },
    });

    const fetchRun = await prisma.fetchRun.create({
      data: {
        taskRunId: taskRun.id,
        triggerType: "manual",
        status: "running",
      },
    });

    expect(fetchRun.taskRunId).toBe(taskRun.id);
  });

  it("seeds the default ingestion schedule", async () => {
    const schedule = await ensureDefaultIngestionSchedule();

    expect(schedule.key).toBe("ingestion_default");
    expect(schedule.enabled).toBe(false);
    expect(schedule.cronExpression).toBe("0 * * * *");
    expect(schedule.sourceConcurrency).toBe(2);
    expect(schedule.fullTextFetchThreshold).toBe(80);
  });

  it("claims a queued task only once", async () => {
    const created = await enqueueTaskRun({
      kind: "ingestion",
      triggerType: "manual",
      label: "默认抓取任务",
    });

    const firstClaim = await claimNextQueuedTaskRun();
    const secondClaim = await claimNextQueuedTaskRun();

    expect(firstClaim?.id).toBe(created.id);
    expect(secondClaim).toBeNull();
  });

  it("arbitrates concurrent claims for one queued task", async () => {
    const created = await enqueueTaskRun({
      kind: "ingestion",
      triggerType: "manual",
      label: "默认抓取任务",
    });

    const claims = await Promise.all([claimNextQueuedTaskRun(), claimNextQueuedTaskRun()]);

    expect(claims.filter((claim) => claim?.id === created.id)).toHaveLength(1);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await prisma.backgroundTaskRun.count({ where: { id: created.id, status: "running" } })).toBe(1);
  });

  it.each([true, false])("resolves overlapping monitor task titles once (details=%s)", async (includeDetails) => {
    await ensureDefaultIngestionSchedule();
    const task = await enqueueTaskRun({
      kind: "item_reanalyze", triggerType: "admin_action", label: "分析", entityId: "shared",
    });
    const titles = vi.spyOn(prisma.item, "findMany").mockResolvedValueOnce([
      { id: "shared", originalTitle: "Title", translatedTitle: "标题" },
    ] as Awaited<ReturnType<typeof prisma.item.findMany>>);
    try {
      const snapshot = await getBackgroundTaskMonitorSnapshot(new Date(), { includeDetails });
      expect(titles).toHaveBeenCalledTimes(1);
      for (const list of [snapshot.runningTasks, snapshot.recentTasks]) {
        expect(list).toMatchObject([{ id: task.id, entityTitle: "标题" }]);
      }
    } finally {
      titles.mockRestore();
    }
  });

  it("lists the newest tasks first", async () => {
    await enqueueTaskRun({
      kind: "ingestion",
      triggerType: "manual",
      label: "默认抓取任务",
    });
    await enqueueTaskRun({
      kind: "item_reanalyze",
      triggerType: "admin_action",
      label: "重新 AI 判定",
      entityId: "item-1",
    });

    const tasks = await listRecentTaskRuns({ limit: 20 });

    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.createdAt.getTime()).toBeGreaterThanOrEqual(tasks[1]?.createdAt.getTime() ?? 0);
  });

  it("paginates task monitor runs with a stable order when tasks share a createdAt timestamp", async () => {
    await ensureDefaultIngestionSchedule();
    const createdAt = new Date("2026-04-12T00:00:00.000Z");

    await prisma.backgroundTaskRun.createMany({
      data: Array.from({ length: 12 }, (_, index) => {
        const taskNumber = index + 1;

        return {
          id: `task-${String(taskNumber).padStart(2, "0")}`,
          kind: "item_regenerate_summary",
          triggerType: "admin_action",
          status: "succeeded",
          label: `摘要重生成 ${taskNumber}`,
          createdAt,
        } as const;
      }),
    });

    const pageOne = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 5,
    });
    const pageTwo = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 2,
      pageSize: 5,
    });

    expect(pageOne.recentTasks.map((task) => task.id)).toEqual([
      "task-12",
      "task-11",
      "task-10",
      "task-09",
      "task-08",
    ]);
    expect(pageTwo.recentTasks.map((task) => task.id)).toEqual([
      "task-07",
      "task-06",
      "task-05",
      "task-04",
      "task-03",
    ]);
    expect(new Set([...pageOne.recentTasks, ...pageTwo.recentTasks].map((task) => task.id)).size).toBe(10);
  });

  it("orders task monitor runs by startedAt and falls back to createdAt for queued tasks", async () => {
    await ensureDefaultIngestionSchedule();
    await prisma.backgroundTaskRun.createMany({
      data: [
        {
          id: "created-later-started-earlier",
          kind: "ingestion",
          triggerType: "manual",
          status: "succeeded",
          label: "创建晚但开始早",
          createdAt: new Date("2026-04-12T00:20:00.000Z"),
          startedAt: new Date("2026-04-12T00:10:00.000Z"),
          finishedAt: new Date("2026-04-12T00:11:00.000Z"),
        },
        {
          id: "queued-latest-created",
          kind: "daily_report_generate",
          triggerType: "scheduled",
          status: "queued",
          label: "最新排队任务",
          createdAt: new Date("2026-04-12T00:25:00.000Z"),
        },
        {
          id: "created-earlier-started-later",
          kind: "item_regenerate_summary",
          triggerType: "admin_action",
          status: "running",
          label: "创建早但开始晚",
          createdAt: new Date("2026-04-12T00:00:00.000Z"),
          startedAt: new Date("2026-04-12T00:30:00.000Z"),
        },
      ],
    });

    const snapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 10,
    });

    expect(snapshot.recentTasks.map((task) => task.id)).toEqual([
      "created-earlier-started-later",
      "queued-latest-created",
      "created-later-started-earlier",
    ]);
  });

  it("pushes filtering, ordering and physical pagination down to SQLite with bound parameters", async () => {
    await ensureDefaultIngestionSchedule();
    await prisma.backgroundTaskRun.createMany({
      data: [
        {
          id: "sql-success-ingestion",
          kind: "ingestion",
          triggerType: "manual",
          status: "succeeded",
          label: "成功抓取",
          createdAt: new Date("2026-04-12T00:10:00.000Z"),
          startedAt: new Date("2026-04-12T00:10:00.000Z"),
        },
        {
          id: "sql-failed-ingestion",
          kind: "ingestion",
          triggerType: "manual",
          status: "failed",
          label: "失败抓取",
          createdAt: new Date("2026-04-12T00:09:00.000Z"),
          startedAt: new Date("2026-04-12T00:09:00.000Z"),
        },
        {
          id: "sql-success-report",
          kind: "daily_report_generate",
          triggerType: "scheduled",
          status: "succeeded",
          label: "成功日报",
          createdAt: new Date("2026-04-12T00:08:00.000Z"),
          startedAt: new Date("2026-04-12T00:08:00.000Z"),
        },
      ],
    });

    const queryRawSpy = vi.spyOn(prisma, "$queryRaw");
    try {
      const snapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
        page: 1,
        pageSize: 5,
        status: "succeeded",
        kind: "ingestion",
        rangeDays: 7,
        includeDetails: false,
      });

      expect(snapshot.recentTasks.map((task) => task.id)).toEqual(["sql-success-ingestion"]);
      expect(snapshot.recentTotal).toBe(1);
      expect(snapshot.recentTasks[0]?.taskTimeline).toBeUndefined();
      expect(snapshot.recentTasks[0]?.isDetailLoaded).toBe(false);

      const monitorListQueryCalls = queryRawSpy.mock.calls.filter((calls) => {
        const sqlText = String((calls[0] as { sql?: unknown } | undefined)?.sql ?? "");
        return sqlText.includes('FROM "background_task_runs"');
      });
      // 运行中任务单独一条物理查询 + 当前列表页一条；不再按状态拆成多次全表扫描。
      expect(monitorListQueryCalls).toHaveLength(1);

      const rawSql = monitorListQueryCalls[0]?.[0] as { sql: string; values: unknown[] };
      const normalizedSql = rawSql.sql.replace(/\s+/g, " ");
      expect(normalizedSql).toContain('ORDER BY COALESCE("startedAt", "createdAt") DESC, "id" DESC');
      expect(normalizedSql).toContain("LIMIT");
      expect(normalizedSql).toContain("OFFSET");
      expect(normalizedSql).not.toContain("aiCallBreakdownJson");
      expect(normalizedSql).not.toContain("stageTimingsJson");
      expect(normalizedSql).not.toContain("taskTimelineJson");
      expect(normalizedSql).not.toContain("pipelineCheckpointJson");

      // 参数绑定：筛选值、页大小、偏移量都通过占位符传入，而不是拼接进 SQL。
      expect(rawSql.values).toContain("succeeded");
      expect(rawSql.values).toContain("ingestion");
      expect(rawSql.values).toContain(5);
      expect(rawSql.values).toContain(0);
      expect(rawSql.values).toContainEqual(expect.any(Date));
    } finally {
      queryRawSpy.mockRestore();
    }
  });

  it("returns an empty page with the total intact when requesting past the last page", async () => {
    await ensureDefaultIngestionSchedule();
    const createdAt = new Date("2026-04-12T00:00:00.000Z");
    await prisma.backgroundTaskRun.createMany({
      data: Array.from({ length: 3 }, (_, index) => ({
        id: `edge-task-${index + 1}`,
        kind: "ingestion",
        triggerType: "manual",
        status: "succeeded",
        label: `边界任务 ${index + 1}`,
        createdAt,
      })),
    });

    const pastEnd = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 4,
      pageSize: 2,
    });
    expect(pastEnd.recentTasks).toEqual([]);
    expect(pastEnd.recentTotal).toBe(3);

    const pageSizeBeyondTotal = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 100,
    });
    expect(pageSizeBeyondTotal.recentTasks).toHaveLength(3);
    expect(pageSizeBeyondTotal.recentTotal).toBe(3);

    const smallestPage = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 3,
      pageSize: 1,
    });
    expect(smallestPage.recentTasks.map((task) => task.id)).toEqual(["edge-task-1"]);
  });

  it("walks every page without duplicates or gaps across mixed statuses and tied timestamps", async () => {
    await ensureDefaultIngestionSchedule();
    await prisma.backgroundTaskRun.createMany({
      data: [
        {
          id: "task-tie-a",
          kind: "precompute",
          triggerType: "manual",
          status: "succeeded",
          label: "同刻并列 A",
          createdAt: new Date("2026-04-12T00:00:00.000Z"),
          startedAt: new Date("2026-04-12T00:40:00.000Z"),
          finishedAt: new Date("2026-04-12T00:41:00.000Z"),
        },
        {
          id: "task-tie-b",
          kind: "precompute",
          triggerType: "manual",
          status: "succeeded",
          label: "同刻并列 B",
          createdAt: new Date("2026-04-12T00:00:00.000Z"),
          startedAt: new Date("2026-04-12T00:40:00.000Z"),
          finishedAt: new Date("2026-04-12T00:41:00.000Z"),
        },
        {
          id: "task-running",
          kind: "ingestion",
          triggerType: "scheduled",
          status: "running",
          label: "运行中",
          createdAt: new Date("2026-04-12T00:00:00.000Z"),
          startedAt: new Date("2026-04-12T00:50:00.000Z"),
        },
        {
          id: "task-queued-new",
          kind: "daily_report_generate",
          triggerType: "scheduled",
          status: "queued",
          label: "排队新",
          createdAt: new Date("2026-04-12T00:45:00.000Z"),
        },
        {
          id: "task-done",
          kind: "item_cleanup",
          triggerType: "admin_action",
          status: "partial",
          label: "部分成功",
          createdAt: new Date("2026-04-12T00:00:00.000Z"),
          startedAt: new Date("2026-04-12T00:30:00.000Z"),
          finishedAt: new Date("2026-04-12T00:35:00.000Z"),
        },
        {
          id: "task-queued-old",
          kind: "ingestion",
          triggerType: "manual",
          status: "queued",
          label: "排队旧",
          createdAt: new Date("2026-04-12T00:10:00.000Z"),
        },
      ],
    });

    const expectedOrder = [
      "task-running",
      "task-queued-new",
      "task-tie-b",
      "task-tie-a",
      "task-done",
      "task-queued-old",
    ];

    const collectedIds: string[] = [];
    for (const page of [1, 2, 3]) {
      const snapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
        page,
        pageSize: 2,
      });
      collectedIds.push(...snapshot.recentTasks.map((task) => task.id));
      expect(snapshot.recentTotal).toBe(6);
    }

    expect(collectedIds).toEqual(expectedOrder);
    expect(new Set(collectedIds).size).toBe(expectedOrder.length);

    // 排队任务没有 startedAt：时间窗过滤语义与原实现一致（不进时间窗），排序回退 createdAt。
    const queuedPages = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 2,
      pageSize: 1,
      status: "queued",
    });
    expect(queuedPages.recentTasks.map((task) => task.id)).toEqual(["task-queued-old"]);
    expect(queuedPages.recentTotal).toBe(2);

    const filteredByRange = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 10,
      rangeDays: 7,
      status: "succeeded",
    });
    expect(filteredByRange.recentTasks.map((task) => task.id)).toEqual(["task-tie-b", "task-tie-a"]);
    expect(filteredByRange.recentTotal).toBe(2);
  });

  it("keeps multi-megabyte checkpoint payloads out of the list query and loads them on demand", async () => {
    await ensureDefaultIngestionSchedule();
    const blob = "x".repeat(1_500_000);
    const taskTimelineJson = JSON.stringify([
      {
        key: "source_fetch",
        label: "信息抓取",
        status: "succeeded",
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        metrics: [],
        audit: { blob },
      },
    ]);
    const pipelineCheckpointJson = JSON.stringify({
      version: 1,
      pipelineVersion: "daily-report-v2",
      stage: "write",
      completedStages: ["prepare"],
      inputHash: "input-hash",
      templateSignature: null,
      candidateSnapshotHash: "candidate-hash",
      resumeEligible: true,
      draft: { blob },
    });

    await prisma.backgroundTaskRun.createMany({
      data: [1, 2, 3].map((index) => ({
        id: `json-heavy-${index}`,
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "failed",
        label: `大 JSON 任务 ${index}`,
        createdAt: new Date("2026-04-12T00:0" + index + ":00.000Z"),
        startedAt: new Date("2026-04-12T00:0" + index + ":00.000Z"),
        taskTimelineJson,
        pipelineCheckpointJson,
      })),
    });

    const heapBeforeList = process.memoryUsage().heapUsed;
    const listSnapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 2,
      includeDetails: false,
    });
    const listHeapDelta = process.memoryUsage().heapUsed - heapBeforeList;

    expect(listSnapshot.recentTasks).toHaveLength(2);
    for (const task of listSnapshot.recentTasks) {
      expect(task.taskTimeline).toBeUndefined();
      expect(task.pipelineCheckpoint).toBeUndefined();
      expect(task.workflowCheckpoint).toBeUndefined();
      expect(task.aiCallBreakdown).toBeUndefined();
      expect(task.stageTimings).toEqual([]);
      expect(task.isDetailLoaded).toBe(false);
    }
    // 近似内存证据：库里存有约 9MB 的 JSON，列表页堆增量必须远小于一次性解析全部 payload。
    expect(listHeapDelta).toBeLessThan(24 * 1024 * 1024);
    console.info(
      `[monitor-list] stored JSON ≈ ${(blob.length * 2 * 3 / 1024 / 1024).toFixed(1)} MB, list heap delta = ${(listHeapDelta / 1024 / 1024).toFixed(2)} MB`,
    );

    // 详情路径（默认 includeDetails）仍按需解析大 JSON。
    const detailSnapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
      page: 1,
      pageSize: 1,
    });
    expect(detailSnapshot.recentTasks[0]?.taskTimeline?.[0]?.audit).toEqual({ blob });
    expect(detailSnapshot.recentTasks[0]?.pipelineCheckpoint?.resumeEligible).toBe(true);
    expect(detailSnapshot.recentTasks[0]?.checkpointSummary?.resumeEligible).toBe(true);
  });

  it("caps the running collection in SQL for every snapshot mode and keeps truncated tasks reachable by id", async () => {
    await ensureDefaultIngestionSchedule();
    const base = new Date("2026-04-12T00:00:00.000Z");
    // 210 条积压 queued 超过运行集合上限；最新 200 条应返回，最老任务被截断但不丢失。
    await prisma.backgroundTaskRun.createMany({
      data: Array.from({ length: 210 }, (_, index) => ({
        id: `backlog-${String(index + 1).padStart(4, "0")}`,
        kind: "daily_report_generate",
        triggerType: "scheduled",
        status: "queued",
        label: `积压任务 ${index + 1}`,
        createdAt: new Date(base.getTime() + index * 1000),
        taskTimelineJson: JSON.stringify([
          {
            key: "source_fetch",
            label: "信息抓取",
            status: "succeeded",
            startedAt: null,
            finishedAt: null,
            durationMs: null,
            metrics: [],
          },
        ]),
      })),
    });

    const queryRawSpy = vi.spyOn(prisma, "$queryRaw");
    try {
      // 默认参数（无 opts，tests/内部调用语义）同样受 SQL 上限约束。
      const defaultMode = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"));
      expect(defaultMode.runningTasks).toHaveLength(200);
      expect(defaultMode.runningTasks.some((task) => task.id === "backlog-0001")).toBe(false);
      // 默认模式仍是详情快照：running 行含解析后的 timeline。
      expect(defaultMode.runningTasks[0]?.taskTimeline?.[0]?.key).toBe("source_fetch");

      // API 首屏语义（includeDetails:false）同样有界且只含标量字段。
      const firstScreen = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"), {
        page: 1,
        pageSize: 20,
        includeDetails: false,
      });
      expect(firstScreen.runningTasks).toHaveLength(200);
      expect(firstScreen.runningTasks[0]?.taskTimeline).toBeUndefined();
      expect(firstScreen.runningTasks[0]?.isDetailLoaded).toBe(false);
      expect(firstScreen.recentTotal).toBe(210);

      const runningQueryCalls = queryRawSpy.mock.calls.filter((calls) => {
        const sqlText = String((calls[0] as { sql?: unknown } | undefined)?.sql ?? "");
        return sqlText.includes("background_task_runs") && sqlText.includes('"status" IN');
      });
      expect(runningQueryCalls.length).toBeGreaterThanOrEqual(2);
      for (const calls of runningQueryCalls) {
        const rawSql = calls[0] as { sql: string; values: unknown[] };
        expect(rawSql.sql.replace(/\s+/g, " ")).toContain("LIMIT");
        expect(rawSql.values).toContain(200);
        expect(rawSql.values).toContain(0);
      }

      // 被截断的最老积压任务不丢：按单个 ID 回查详情接口的数据源仍可取回。
      const truncated = await getTaskRun("backlog-0001");
      expect(truncated?.id).toBe("backlog-0001");
      expect(truncated?.status).toBe("queued");
    } finally {
      queryRawSpy.mockRestore();
    }
  });

  it("marks stale running tasks as failed during recovery", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    const fetchRun = await prisma.fetchRun.create({
      data: {
        taskRunId: taskRun.id,
        triggerType: "manual",
        status: "running",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    const recovered = await recoverStaleTaskRuns(new Date("2026-04-12T00:20:00.000Z"));
    const updatedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const updatedFetchRun = await prisma.fetchRun.findUniqueOrThrow({
      where: { id: fetchRun.id },
    });

    expect(recovered).toBe(1);
    expect(updatedTaskRun.status).toBe("failed");
    expect(updatedTaskRun.errorSummary).toContain("Worker exited");
    expect(updatedFetchRun.status).toBe("failed");
    expect(updatedFetchRun.errorSummary).toContain("Worker exited");
    expect(updatedFetchRun.finishedAt).not.toBeNull();
  });

  it("skips this process's active task runs when reclaiming stale runs", async () => {
    const activeTaskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "本进程执行中的抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    const orphanTaskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "崩溃残留的抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    const recovered = await recoverStaleTaskRuns(new Date("2026-04-12T00:20:00.000Z"), {
      excludeIds: [activeTaskRun.id],
    });

    expect(recovered).toBe(1);
    const stillRunning = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: activeTaskRun.id } });
    expect(stillRunning.status).toBe("running");
    const reclaimed = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: orphanTaskRun.id } });
    expect(reclaimed.status).toBe("failed");
    expect(reclaimed.errorSummary).toContain("Worker exited");
  });

  it("marks interrupted running tasks as failed during worker startup recovery", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
      },
    });
    const fetchRun = await prisma.fetchRun.create({
      data: {
        taskRunId: taskRun.id,
        triggerType: "manual",
        status: "running",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
      },
    });

    const recovered = await recoverStaleTaskRuns(new Date("2026-04-12T00:12:00.000Z"), {
      recoverInterruptedRuns: true,
    });
    const updatedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const updatedFetchRun = await prisma.fetchRun.findUniqueOrThrow({
      where: { id: fetchRun.id },
    });

    expect(recovered).toBe(1);
    expect(updatedTaskRun.status).toBe("failed");
    expect(updatedTaskRun.finishedAt).not.toBeNull();
    expect(updatedTaskRun.errorSummary).toContain("Worker exited");
    expect(updatedFetchRun.status).toBe("failed");
    expect(updatedFetchRun.finishedAt).not.toBeNull();
    expect(updatedFetchRun.errorSummary).toContain("Worker exited");
  });

  it("can skip workflow snapshot recovery without invoking the snapshot scanner", async () => {
    const restart = vi.fn(async () => { throw new Error("snapshot scanner must not run"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await recoverWorkerStartupTasks(new Date(), restart, { skipWorkflowResume: true });
      expect(restart).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("resume disabled"));
    } finally {
      warn.mockRestore();
    }
  });

  it("resumes Mastra runs before failing orphaned task rows during startup", async () => {
    const activeRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "running",
        label: "可恢复任务",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
      },
    });
    const orphanedRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "running",
        label: "孤儿任务",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
      },
    });
    const cancellationRequestedRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "item_cleanup",
        triggerType: "manual",
        status: "running",
        label: "待取消任务",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
        cancelRequestedAt: new Date("2026-04-12T00:11:00.000Z"),
      },
    });
    let restartObservedRunningRow = false;
    let restartObservedCancellation = false;

    const recovered = await recoverWorkerStartupTasks(new Date("2026-04-12T00:12:00.000Z"), async () => {
      const [active, cancellationRequested] = await Promise.all([
        prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: activeRun.id } }),
        prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: cancellationRequestedRun.id } }),
      ]);
      restartObservedRunningRow = active.status === "running";
      restartObservedCancellation = cancellationRequested.status === "cancelled";
      await prisma.backgroundTaskRun.update({
        where: { id: activeRun.id },
        data: { status: "succeeded", finishedAt: new Date("2026-04-12T00:12:00.000Z") },
      });
    });

    const [active, orphaned, cancellationRequested] = await Promise.all([
      prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: activeRun.id } }),
      prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: orphanedRun.id } }),
      prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: cancellationRequestedRun.id } }),
    ]);
    expect(restartObservedRunningRow).toBe(true);
    expect(restartObservedCancellation).toBe(true);
    expect(recovered).toBe(1);
    expect(active.status).toBe("succeeded");
    expect(orphaned.status).toBe("failed");
    expect(cancellationRequested.status).toBe("cancelled");
  });

  it("reconciles cancellation-requested running tasks as cancelled during recovery", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
        cancelRequestedAt: new Date("2026-04-12T00:12:00.000Z"),
        errorSummary: TASK_RUN_CANCELLED_MESSAGE,
      },
    });
    const fetchRun = await prisma.fetchRun.create({
      data: {
        taskRunId: taskRun.id,
        triggerType: "manual",
        status: "running",
        startedAt: new Date("2026-04-12T00:10:00.000Z"),
        sourceCount: 1,
        itemCount: 50,
        successCount: 26,
        itemsAdded: 17,
      },
    });

    const recovered = await recoverStaleTaskRuns(new Date("2026-04-12T00:13:00.000Z"));
    const updatedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const updatedFetchRun = await prisma.fetchRun.findUniqueOrThrow({
      where: { id: fetchRun.id },
    });

    expect(recovered).toBe(1);
    expect(updatedTaskRun.status).toBe("cancelled");
    expect(updatedTaskRun.finishedAt).not.toBeNull();
    expect(updatedTaskRun.progressLabel).toBe(TASK_RUN_CANCELLED_LABEL);
    expect(updatedTaskRun.errorSummary).toBe(TASK_RUN_CANCELLED_MESSAGE);
    expect(updatedFetchRun.status).toBe("failed");
    expect(updatedFetchRun.finishedAt).not.toBeNull();
    expect(updatedFetchRun.errorSummary).toBe(TASK_RUN_CANCELLED_MESSAGE);
  });

  it("reconciles running fetch runs whose linked task is already terminal", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "failed",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
        finishedAt: new Date("2026-04-12T00:05:00.000Z"),
        errorSummary: "Worker exited before completing the task.",
      },
    });
    const fetchRun = await prisma.fetchRun.create({
      data: {
        taskRunId: taskRun.id,
        triggerType: "manual",
        status: "running",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    const recovered = await recoverStaleTaskRuns(new Date("2026-04-12T00:20:00.000Z"));
    const updatedFetchRun = await prisma.fetchRun.findUniqueOrThrow({
      where: { id: fetchRun.id },
    });

    expect(recovered).toBe(0);
    expect(updatedFetchRun.status).toBe("failed");
    expect(updatedFetchRun.errorSummary).toContain("Worker exited");
    expect(updatedFetchRun.finishedAt).not.toBeNull();
  });

  it("enqueues a scheduled ingestion task when due", async () => {
    await prisma.taskSchedule.create({
      data: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T01:00:00.000Z"),
      },
    });

    const result = await runWorkerCycle({
      now: new Date("2026-04-12T01:00:00.000Z"),
      executeTaskRun: async () => undefined,
    });
    const ingestionTasks = await prisma.backgroundTaskRun.findMany({
      where: { kind: "ingestion" },
      orderBy: { createdAt: "asc" },
    });

    expect(result.enqueuedScheduledRun).toBe(true);
    expect(ingestionTasks).toHaveLength(1);
    expect(ingestionTasks[0]?.triggerType).toBe("scheduled");
    expect(ingestionTasks[0]?.status).toBe("running");
  });

  it("does not duplicate a scheduled ingestion run when worker cycles race", async () => {
    await prisma.taskSchedule.create({
      data: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T01:00:00.000Z"),
      },
    });

    await Promise.all([
      runWorkerCycle({ now: new Date("2026-04-12T01:00:00.000Z"), executeTaskRun: async () => undefined }),
      runWorkerCycle({ now: new Date("2026-04-12T01:00:00.000Z"), executeTaskRun: async () => undefined }),
    ]);

    const scheduledRuns = await prisma.backgroundTaskRun.findMany({
      where: { kind: "ingestion", triggerType: "scheduled" },
    });
    expect(scheduledRuns).toHaveLength(1);
  });

  it("enqueues a scheduled daily report for the current Shanghai day by default when due", async () => {
    await ensureDefaultDailyReportSchedule();
    await prisma.taskSchedule.update({
      where: { key: "daily_report_default" },
      data: {
        enabled: true,
        cronExpression: "30 8 * * *",
        nextRunAt: new Date("2026-04-25T00:30:00.000Z"),
      },
    });

    const result = await runWorkerCycle({
      now: new Date("2026-04-25T00:30:00.000Z"),
      executeTaskRun: async () => undefined,
    });
    const dailyReportTasks = await prisma.backgroundTaskRun.findMany({
      where: { kind: "daily_report_generate" },
      orderBy: { createdAt: "asc" },
    });

    expect(result.enqueuedScheduledDailyReport).toBe(true);
    expect(dailyReportTasks).toHaveLength(1);
    expect(dailyReportTasks[0]?.triggerType).toBe("scheduled");
    expect(dailyReportTasks[0]?.entityId).toBe("2026-04-25");
    expect(dailyReportTasks[0]?.label).toContain("2026-04-25");
    expect(dailyReportTasks[0]?.status).toBe("running");
  });

  it("enqueues a scheduled daily report for T-minus configured Shanghai days", async () => {
    await ensureDefaultDailyReportSchedule();
    await prisma.taskSchedule.update({
      where: { key: "daily_report_default" },
      data: {
        enabled: true,
        cronExpression: "30 8 * * *",
        dailyReportOffsetDays: 1,
        nextRunAt: new Date("2026-04-25T00:30:00.000Z"),
      },
    });

    const result = await runWorkerCycle({
      now: new Date("2026-04-25T00:30:00.000Z"),
      executeTaskRun: async () => undefined,
    });
    const dailyReportTasks = await prisma.backgroundTaskRun.findMany({
      where: { kind: "daily_report_generate" },
      orderBy: { createdAt: "asc" },
    });

    expect(result.enqueuedScheduledDailyReport).toBe(true);
    expect(dailyReportTasks).toHaveLength(1);
    expect(dailyReportTasks[0]?.triggerType).toBe("scheduled");
    expect(dailyReportTasks[0]?.entityId).toBe("2026-04-24");
    expect(dailyReportTasks[0]?.label).toContain("2026-04-24");
    expect(dailyReportTasks[0]?.status).toBe("running");
  });

  it("updates the default ingestion schedule", async () => {
    await ensureDefaultIngestionSchedule();

    const updated = await updateDefaultIngestionSchedule({
      enabled: false,
      cronExpression: "*/15 * * * *",
      sourceConcurrency: 4,
      fullTextFetchThreshold: 120,
      perSourceItemLimit: 20,
      aggregationSplitMaxEvents: 12,
    });

    expect(updated.enabled).toBe(false);
    expect(updated.cronExpression).toBe("*/15 * * * *");
    expect(updated.sourceConcurrency).toBe(4);
    expect(updated.fullTextFetchThreshold).toBe(120);
    expect(updated.aggregationSplitMaxEvents).toBe(12);
  });

  it("builds a monitor snapshot with schedule and task lists", async () => {
    await ensureDefaultIngestionSchedule();
    const taskRun = await enqueueTaskRun({
      kind: "ingestion",
      triggerType: "manual",
      label: "默认抓取任务",
    });
    await updateTaskRun(taskRun.id, {
      status: "running",
      fullTextFetchedCount: 2,
      aiCallCountActual: 3,
      aiCallCountEstimated: 8,
      aiCallBreakdown: [
        {
          key: "item_understanding",
          label: "条目理解",
          actual: 1,
          estimated: 2,
        },
        {
          key: "cluster_match",
          label: "聚合匹配",
          actual: 2,
          estimated: 4,
        },
        {
          key: "cluster_summary",
          label: "聚合摘要",
          actual: 0,
          estimated: 2,
        },
        {
          key: "entity_alias_check",
          label: "实体别名判定",
          actual: 3,
          estimated: 6,
          promptTokens: 120,
          completionTokens: 40,
          totalTokens: 160,
        },
      ],
      stageTimings: [
        {
          key: "source_sync",
          label: "信息源同步",
          startedAt: "2026-04-12T00:00:00.000Z",
          finishedAt: "2026-04-12T00:00:09.000Z",
          durationMs: 9_000,
        },
      ],
      taskTimeline: [
        {
          key: "source_fetch",
          label: "信息抓取",
          status: "succeeded",
          startedAt: "2026-04-12T00:00:00.000Z",
          finishedAt: "2026-04-12T00:00:09.000Z",
          durationMs: 9_000,
          metrics: [
            { label: "抓取源", value: 2 },
            { label: "抓取内容", value: 20 },
            { label: "正文补抓", value: 3 },
          ],
        },
        {
          key: "item_understanding",
          label: "条目理解",
          status: "succeeded",
          startedAt: "2026-04-12T00:00:10.000Z",
          finishedAt: "2026-04-12T00:00:20.000Z",
          durationMs: 5_000,
          metrics: [
            { label: "完成", value: 4 },
            { label: "过滤", value: 0 },
          ],
        },
      ],
    });

    const storedTaskRun = await prisma.backgroundTaskRun.findUniqueOrThrow({
      where: { id: taskRun.id },
    });
    const snapshot = await getBackgroundTaskMonitorSnapshot(new Date("2026-04-12T01:00:00.000Z"));

    expect(storedTaskRun.stageTimingsJson).not.toBeNull();
    expect(storedTaskRun.stageTimingsJson).toContain("\"source_sync\"");
    expect(storedTaskRun.taskTimelineJson).not.toBeNull();
    expect(storedTaskRun.taskTimelineJson).toContain("\"source_fetch\"");
    expect(storedTaskRun.aiCallBreakdownJson).not.toBeNull();
    expect(snapshot.schedule.key).toBe("ingestion_default");
    expect(snapshot.schedule.sourceConcurrency).toBe(2);
    expect(snapshot.schedule.fullTextFetchThreshold).toBe(80);
    expect(Array.isArray(snapshot.runningTasks)).toBe(true);
    expect(Array.isArray(snapshot.recentTasks)).toBe(true);
    expect(snapshot.recentTasks[0]?.label).toBe("默认抓取任务");
    expect(snapshot.recentTasks[0]?.fullTextFetchedCount).toBe(2);
    expect(snapshot.recentTasks[0]?.aiCallCountActual).toBe(3);
    expect(snapshot.recentTasks[0]?.aiCallCountEstimated).toBe(8);
    expect(snapshot.recentTasks[0]?.aiCallBreakdown).toEqual([
      { key: "item_filter", label: "条目初筛", actual: 0, estimated: 0 },
      {
        key: "item_understanding",
        label: "条目理解",
        actual: 1,
        estimated: 2,
      },
      {
        key: "cluster_match",
        label: "聚合匹配",
        actual: 2,
        estimated: 4,
      },
      {
        key: "cluster_summary",
        label: "聚合摘要",
        actual: 0,
        estimated: 2,
      },
      {
        key: "cluster_merge",
        label: "聚合合并",
        actual: 0,
        estimated: 0,
      },
      {
        key: "entity_alias_check",
        label: "实体别名判定",
        actual: 3,
        estimated: 6,
        promptTokens: 120,
        completionTokens: 40,
        totalTokens: 160,
        cachedTokens: 0,
      },
      {
        key: "daily_report",
        label: "AI 日报",
        actual: 0,
        estimated: 0,
      },
      {
        key: "daily_report_assess",
        label: "评估",
        actual: 0,
        estimated: 0,
      },
      {
        key: "daily_report_plan",
        label: "规划",
        actual: 0,
        estimated: 0,
      },
      {
        key: "daily_report_write",
        label: "写作",
        actual: 0,
        estimated: 0,
      },
      {
        key: "daily_report_repair",
        label: "修复",
        actual: 0,
        estimated: 0,
      },
      {
        key: "daily_report_review",
        label: "审核",
        actual: 0,
        estimated: 0,
      },
    ]);
    expect(snapshot.recentTasks[0]?.stageTimings).toEqual([
      {
        key: "source_sync",
        label: "信息源同步",
        startedAt: "2026-04-12T00:00:00.000Z",
        finishedAt: "2026-04-12T00:00:09.000Z",
        durationMs: 9_000,
      },
    ]);
    expect(snapshot.recentTasks[0]?.taskTimeline).toEqual([
      {
        key: "source_fetch",
        label: "信息抓取",
        status: "succeeded",
        startedAt: "2026-04-12T00:00:00.000Z",
        finishedAt: "2026-04-12T00:00:09.000Z",
        durationMs: 9_000,
        modelName: null,
        metrics: [
          { label: "抓取源", value: 2 },
          { label: "抓取内容", value: 20 },
          { label: "正文补抓", value: 3 },
        ],
      },
      {
        key: "item_understanding",
        label: "条目理解",
        status: "succeeded",
        startedAt: "2026-04-12T00:00:10.000Z",
        finishedAt: "2026-04-12T00:00:20.000Z",
        durationMs: 5_000,
        modelName: null,
        metrics: [
          { label: "完成", value: 4 },
          { label: "过滤", value: 0 },
        ],
      },
    ]);
  });

  it("cancels a queued task immediately", async () => {
    const taskRun = await enqueueTaskRun({
      kind: "ingestion",
      triggerType: "manual",
      label: "默认抓取任务",
    });

    const cancelledTaskRun = await requestTaskRunCancellation(taskRun.id);

    expect(cancelledTaskRun.status).toBe("cancelled");
    expect(cancelledTaskRun.finishedAt).not.toBeNull();
    expect(cancelledTaskRun.cancelRequestedAt).not.toBeNull();
    expect(cancelledTaskRun.progressLabel).toBe("任务已终止");
  });

  it("marks a running task as cancellation requested", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:31:00.000Z"),
      },
    });

    const updatedTaskRun = await requestTaskRunCancellation(taskRun.id);

    expect(updatedTaskRun.status).toBe("running");
    expect(updatedTaskRun.cancelRequestedAt).not.toBeNull();
  });

  it("round-trips a validated daily report pipeline checkpoint", async () => {
    await ensureDefaultIngestionSchedule();
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "running",
        label: "AI 日报生成",
        entityId: "2026-04-12",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-v2",
        stage: "assess",
        completedStages: ["prepare"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: true,
        data: { completedBatchIds: ["batch-0"] },
      },
    });

    const snapshot = await getBackgroundTaskMonitorSnapshot(new Date(), {
      kind: "daily_report_generate",
    });
    const taskSnapshot = snapshot.recentTasks.find((entry) => entry.id === taskRun.id);

    expect(taskSnapshot?.pipelineCheckpoint).toEqual({
      version: 1,
      pipelineVersion: "daily-report-v2",
      stage: "assess",
      completedStages: ["prepare"],
      inputHash: "input-hash",
      templateSignature: "template-signature",
      candidateSnapshotHash: "candidate-hash",
      resumeEligible: true,
      data: { completedBatchIds: ["batch-0"] },
    });
  });

  it("requeues the original daily report task for an eligible checkpoint", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "failed",
        label: "AI 日报生成",
        entityId: "2026-04-12",
        errorSummary: "ASSESS 失败",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-selection-writing-v1",
        stage: "assess",
        completedStages: ["prepare"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: true,
        failedStage: "assess",
        failureCode: "stage_failed",
        stageAttempts: { "ASSESS.batch.0": 1 },
      },
    });

    const resumed = await resumeTaskRun(taskRun.id);
    expect(resumed.id).toBe(taskRun.id);
    expect(resumed.status).toBe("queued");
    expect(resumed.errorSummary).toBeNull();
    expect(resumed.startedAt).toBeNull();
    expect(JSON.parse(resumed.pipelineCheckpointJson ?? "{}")).toMatchObject({
      resumeAttempt: 1,
      failedStage: null,
      failureCode: null,
      stageAttempts: { "ASSESS.batch.0": 1 },
    });
    await expect(prisma.backgroundTaskRun.count()).resolves.toBe(1);
  });

  it("resets the invalid draft when manually continuing from WRITE", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "failed",
        label: "AI 日报生成",
        entityId: "2026-04-12",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "validate",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: false,
        failedStage: "validate",
        failureCode: "stage_failed",
        stageAttempts: { WRITE: 2, VALIDATE: 1 },
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "旧草稿", blocks: [] },
        violations: [{ code: "draft_topic_missing", stage: "draft", message: "缺少主题" }],
      },
    });

    const resumed = await resumeTaskRun(taskRun.id, { retryFrom: "write" });
    const checkpoint = JSON.parse(resumed.pipelineCheckpointJson ?? "{}") as Record<string, unknown>;

    expect(resumed.id).not.toBe(taskRun.id);
    expect(resumed.status).toBe("queued");
    expect(checkpoint).toMatchObject({
      stage: "write",
      resumeEligible: true,
      resumeFrom: "write",
      resumeAttempt: 1,
      completedStages: ["prepare", "assess", "merge", "plan", "plan_validate"],
      data: { manualRetryFrom: "write" },
    });
    expect(checkpoint.plan).toEqual({ schemaVersion: 2, sections: [] });
    expect(checkpoint).not.toHaveProperty("draft");
    expect(checkpoint).not.toHaveProperty("violations");
    expect(checkpoint.stageAttempts).toEqual({});
    await expect(prisma.backgroundTaskRun.count()).resolves.toBe(2);
  });

  it("restarts WRITE when a legacy REPAIR checkpoint is manually continued", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "failed",
        label: "AI 日报生成",
        entityId: "2026-04-12",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "repair",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: false,
        failedStage: "repair",
        failureCode: "stage_failed",
        stageAttempts: { REPAIR: 1 },
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "可修复草稿", blocks: [] },
        violations: [{ code: "draft_required_note_missing", stage: "draft", message: "缺少重点" }],
      },
    });

    const resumed = await resumeTaskRun(taskRun.id, { retryFrom: "write" });
    const checkpoint = JSON.parse(resumed.pipelineCheckpointJson ?? "{}") as Record<string, unknown>;

    expect(checkpoint).toMatchObject({
      stage: "write",
      resumeEligible: true,
      resumeFrom: "write",
      completedStages: ["prepare", "assess", "merge", "plan", "plan_validate"],
      data: { manualRetryFrom: "write" },
    });
    expect(checkpoint).not.toHaveProperty("draft");
    expect(checkpoint).not.toHaveProperty("violations");
    expect(checkpoint.stageAttempts).toEqual({});
    expect(resumed.id).not.toBe(taskRun.id);
    await expect(prisma.backgroundTaskRun.count()).resolves.toBe(2);
  });

  it("creates a separate task when a completed daily report restarts from an intermediate stage", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "succeeded",
        label: "AI 日报生成",
        entityId: "2026-04-12",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "validate",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: true,
        assessmentBatches: [{ index: 0, candidateIds: [1], status: "succeeded" as const, attempt: 1 }],
        ledger: { schemaVersion: 1 },
        planningCandidateBriefs: [{ candidateId: 1 }],
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "已完成日报", blocks: [] },
      },
    });

    const regenerated = await resumeTaskRun(taskRun.id, { retryFrom: "write" });
    const checkpoint = JSON.parse(regenerated.pipelineCheckpointJson ?? "{}");

    expect(regenerated.id).not.toBe(taskRun.id);
    expect(regenerated.status).toBe("queued");
    expect(regenerated.label).toContain("从 写作 重新生成");
    expect(checkpoint).toMatchObject({
      stage: "write",
      resumeEligible: true,
      resumeFrom: "write",
      completedStages: ["prepare", "assess", "merge", "plan", "plan_validate"],
      data: { manualRetryFrom: "write" },
    });
    await expect(prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } })).resolves.toMatchObject({
      status: "succeeded",
    });
    await expect(prisma.backgroundTaskRun.count()).resolves.toBe(2);
  });

  it("creates a separate task when a daily report restarts from REVIEW", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "manual",
        status: "partial",
        label: "AI 日报生成",
        entityId: "2026-04-12",
      },
    });

    await updateTaskRun(taskRun.id, {
      pipelineCheckpoint: {
        version: 1,
        pipelineVersion: "daily-report-topic-first-review-v1",
        stage: "review",
        completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate", "review"],
        inputHash: "input-hash",
        templateSignature: "template-signature",
        candidateSnapshotHash: "candidate-hash",
        resumeEligible: false,
        reviewStatus: "unavailable",
        reviewAttempts: 1,
        reviewViolations: [],
        reviewAudit: { attempts: 1, error: "模型服务暂时不可用" },
        plan: { schemaVersion: 2, sections: [] },
        draft: { headline: "保留草稿", blocks: [] },
      },
    });

    const retried = await resumeTaskRun(taskRun.id, { retryFrom: "review" });
    const checkpoint = JSON.parse(retried.pipelineCheckpointJson ?? "{}");

    expect(retried.id).not.toBe(taskRun.id);
    expect(retried.status).toBe("queued");
    expect(retried.label).toContain("从 审核 重新生成");
    expect(checkpoint).toMatchObject({
      stage: "review",
      resumeEligible: true,
      resumeFrom: "review",
      completedStages: ["prepare", "assess", "merge", "plan", "plan_validate", "write", "validate"],
      data: { manualRetryFrom: "review" },
    });
    expect(checkpoint.plan).toEqual({ schemaVersion: 2, sections: [] });
    expect(checkpoint.draft).toEqual({ headline: "保留草稿", blocks: [] });
    expect(checkpoint).not.toHaveProperty("reviewStatus");
    expect(checkpoint).not.toHaveProperty("reviewAudit");
  });

  it("refreshes the scheduler heartbeat while a task is reporting progress", async () => {
    const schedule = await prisma.taskSchedule.create({
      data: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T01:00:00.000Z"),
        lastHeartbeatAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:31:00.000Z"),
      },
    });

    await updateTaskRun(taskRun.id, {
      status: "running",
      progressCurrent: 1,
      progressTotal: 10,
      progressLabel: "已处理 1/10 条内容",
    });

    const updatedSchedule = await prisma.taskSchedule.findUniqueOrThrow({
      where: { id: schedule.id },
    });

    expect(updatedSchedule.lastHeartbeatAt).not.toBeNull();
    expect(updatedSchedule.lastHeartbeatAt?.getTime()).toBeGreaterThan(schedule.lastHeartbeatAt?.getTime() ?? 0);
  });

  it("refreshes the daily report scheduler heartbeat for daily report task progress", async () => {
    const ingestionSchedule = await prisma.taskSchedule.create({
      data: {
        key: "ingestion_default",
        enabled: true,
        cronExpression: "0 * * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T01:00:00.000Z"),
        lastHeartbeatAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    const dailyReportSchedule = await prisma.taskSchedule.create({
      data: {
        key: "daily_report_default",
        enabled: true,
        cronExpression: "30 8 * * *",
        sourceConcurrency: 2,
        fullTextFetchThreshold: 80,
        perSourceItemLimit: 20,
        dailyReportCandidateLimit: 120,
        dailyReportOffsetDays: 0,
        dailyReportAutoPublish: false,
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-04-12T00:30:00.000Z"),
        lastHeartbeatAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "daily_report_generate",
        triggerType: "scheduled",
        status: "running",
        label: "AI 日报生成",
        entityId: "2026-04-12",
        startedAt: new Date("2026-04-12T00:31:00.000Z"),
      },
    });

    await updateTaskRun(taskRun.id, {
      status: "running",
      progressCurrent: 0,
      progressTotal: 1,
      progressLabel: "正在生成 2026-04-12 AI 日报",
    });

    const [updatedIngestionSchedule, updatedDailyReportSchedule] = await Promise.all([
      prisma.taskSchedule.findUniqueOrThrow({ where: { id: ingestionSchedule.id } }),
      prisma.taskSchedule.findUniqueOrThrow({ where: { id: dailyReportSchedule.id } }),
    ]);

    expect(updatedDailyReportSchedule.lastHeartbeatAt).not.toBeNull();
    expect(updatedDailyReportSchedule.lastHeartbeatAt?.getTime()).toBeGreaterThan(
      dailyReportSchedule.lastHeartbeatAt?.getTime() ?? 0,
    );
    expect(updatedIngestionSchedule.lastHeartbeatAt?.getTime()).toBe(
      ingestionSchedule.lastHeartbeatAt?.getTime(),
    );
  });

  it("requests cancellation when a task exceeds its deadline and waits for the workflow to settle", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "默认抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    let releaseWorkflow: (() => void) | undefined;
    const workflowBlocked = new Promise<void>((resolve) => {
      releaseWorkflow = resolve;
    });
    // deadline 触发后（20ms），workflow 在 50ms 时自行退出：
    // dispatchWithDeadline 会先写入取消标记，再等待 workflow settle 后才返回。
    setTimeout(() => releaseWorkflow?.(), 50);
    const execute = vi.fn().mockImplementation(() => workflowBlocked);

    await dispatchWithDeadline(taskRun, execute, 20);

    expect(execute).toHaveBeenCalledWith(taskRun);
    const updated = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    expect(updated.cancelRequestedAt).not.toBeNull();
    expect(updated.errorSummary).toContain("轮级时限");
  });

  it("does not touch cancellation when the workflow settles before the deadline", async () => {
    const taskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "precompute",
        triggerType: "manual",
        status: "running",
        label: "预计算",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    await dispatchWithDeadline(taskRun, async () => undefined, 60_000);

    const updated = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } });
    expect(updated.cancelRequestedAt).toBeNull();
  });

  describe("item processing recovery queue", () => {
    const manual = { kind: "item_processing_recovery", triggerType: "manual", label: "补偿" } as const;
    const active: Prisma.BackgroundTaskRunWhereInput = { kind: manual.kind, status: { in: ["queued", "running"] } };

    async function makeItem(now: Date) {
      const source = await prisma.source.create({
        data: { name: "RSS", rssUrl: "https://example.org/rss", siteUrl: "https://example.org" },
      });
      return {
        sourceId: source.id,
        originalTitle: "historical item",
        originalUrl: source.siteUrl,
        canonicalUrl: source.siteUrl,
        urlHash: "historical",
        publishedAt: now,
        updatedAt: now,
        status: "processed",
        analysisStatus: "failed",
        nextProcessingRetryAt: now,
      } as const;
    }

    it("checks due items without RSS input and skips intervening watchdog scans", async () => {
      const now = new Date("2026-05-10T10:00:00Z");
      const due = new Date(now.getTime() + ITEM_PROCESSING_RECOVERY_BASE_DELAY_MS / 3);
      await prisma.item.create({ data: { ...await makeItem(now), nextProcessingRetryAt: due } });
      const scans = vi.spyOn(prisma.item, "findMany");
      try {
        await runWorkerWatchdogTick(now);
        await runWorkerWatchdogTick(new Date(due.getTime() - 1));
        expect(scans).toHaveBeenCalledTimes(1);
        expect(await prisma.backgroundTaskRun.count({ where: active })).toBe(0);
        await runWorkerWatchdogTick(due);
        expect(scans).toHaveBeenCalledTimes(2);
        expect(await prisma.backgroundTaskRun.findFirst({ where: active })).toMatchObject({
          status: "queued", triggerType: "scheduled",
        });
        expect(await prisma.fetchRun.count()).toBe(0);
      } finally {
        scans.mockRestore();
      }
    });

    it.each([false, true])("serializes manual and automatic SQLite writers (force=%s) through cancellation", async (force) => {
      const now = new Date("2026-05-11T10:00:00Z");
      if (!force) await prisma.item.create({ data: await makeItem(now) });
      const other = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
      try {
        await other.$connect();
        const runs = await Promise.all([
          createTaskRun(manual, other),
          enqueueItemProcessingRecoveryTask({ triggerType: "scheduled", force, now }),
        ]);
        expect(runs.filter(Boolean)).toHaveLength(1);
        expect(await other.backgroundTaskRun.count({ where: active })).toBe(1);
        const claimed = await claimNextQueuedTaskRun();
        await requestTaskRunCancellation(claimed!.id);
        await expect(enqueueItemProcessingRecoveryTask({ force: true })).resolves.toBeNull();
        await expect(enqueueTaskRun(manual)).rejects.toThrow("已在排队或运行中");
        expect(await other.backgroundTaskRun.count({ where: active })).toBe(1);
        await updateTaskRun(claimed!.id, { status: "cancelled" });
        await expect(enqueueTaskRun(manual)).resolves.toMatchObject({ status: "queued" });
      } finally {
        await other.$disconnect();
      }
    });

    it("bounds lock retries, reports manual contention and immediately retries a failed due scan", async () => {
      const now = new Date("2026-05-12T10:00:00Z");
      const input = { now, triggerType: "scheduled" } as const;
      await prisma.item.create({ data: await makeItem(now) });
      const writer = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
      const [previous] = await prisma.$queryRaw<{ timeout: bigint }[]>`PRAGMA busy_timeout`;
      const transactions = vi.spyOn(prisma, "$transaction");
      try {
        await prisma.$queryRaw`PRAGMA busy_timeout = 1`;
        await writer.$transaction(async () => {
          await expect(enqueueItemProcessingRecoveryTask(input)).resolves.toBeNull();
          expect(transactions).toHaveBeenCalledTimes(3);
          await expect(enqueueItemProcessingRecoveryTask({ force: true })).rejects.toThrow("数据库繁忙");
          expect(transactions).toHaveBeenCalledTimes(6);
        });
        await expect(enqueueItemProcessingRecoveryTask(input)).resolves.toMatchObject({ status: "queued" });
        expect(await writer.backgroundTaskRun.count({ where: active })).toBe(1);
      } finally {
        transactions.mockRestore();
        await prisma.$queryRawUnsafe(`PRAGMA busy_timeout = ${Number(previous.timeout)}`);
        await writer.$disconnect();
      }
    });

    it("caps the batch after excluding filtered, exhausted and already split items", async () => {
      const now = new Date("2026-05-13T10:00:00Z");
      const item = await makeItem(now);
      const parent = await prisma.item.create({ data: { ...item, isAggregation: true } });
      const child = await prisma.item.create({ data: { ...item, urlHash: "child", parentItemId: parent.id } });
      await prisma.aggregationSplitLink.create({
        data: { parentItemId: parent.id, childItemId: child.id, eventIndex: 0, fingerprint: "child", oneLiner: "child" },
      });
      await prisma.item.createMany({ data: [
        { ...item, urlHash: "hidden", moderationStatus: "filtered" },
        { ...item, urlHash: "exhausted", processingAttemptCount: ITEM_PROCESSING_RECOVERY_MAX_ATTEMPTS },
      ] });
      expect(await listRecoveryCandidates(now)).toEqual([]);
      await prisma.item.createMany({
        data: Array.from({ length: ITEM_PROCESSING_RECOVERY_BATCH_SIZE + 1 }, (_, index) => ({
          ...item, urlHash: String(index),
        })),
      });
      expect(await listRecoveryCandidates(now)).toHaveLength(ITEM_PROCESSING_RECOVERY_BATCH_SIZE);
    });
  });

  it("reclaims crash leftovers and refreshes heartbeat during watchdog tick", async () => {
    const orphanTaskRun = await prisma.backgroundTaskRun.create({
      data: {
        kind: "ingestion",
        triggerType: "manual",
        status: "running",
        label: "崩溃残留的抓取任务",
        startedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    });
    await ensureDefaultIngestionSchedule();

    const recovered = await runWorkerWatchdogTick(new Date("2026-04-12T00:20:00.000Z"));

    expect(recovered).toBe(1);
    const reclaimed = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: orphanTaskRun.id } });
    expect(reclaimed.status).toBe("failed");
    const schedule = await prisma.taskSchedule.findFirstOrThrow({ where: { key: "ingestion_default" } });
    expect(schedule.lastHeartbeatAt?.getTime()).toBe(new Date("2026-04-12T00:20:00.000Z").getTime());
  });
});
