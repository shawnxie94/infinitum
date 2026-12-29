import fs from "node:fs";

import { prisma } from "../../../src/lib/db";
import { createAiRuntime, restartActiveWorkflowRuns } from "../../../packages/ai/src/orchestration/runtime";
import {
  createDomainTask,
  createDomainTaskRunWorkflow,
} from "../../../packages/ai/src/orchestration/task-definition";
import { workflowTaskSink } from "../../../src/lib/ai-orchestration/runtime";
import { generateItemReanalysisUnderstanding } from "../../../src/lib/items/service";
import { createAiProvider } from "../../../src/lib/ai/provider-next";
import { createTaskAiUsageTracker } from "../../../src/lib/tasks/ai-usage";
import { recoverWorkerStartupTasks } from "../../../src/lib/tasks/worker";

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Crash-recovery test environment is missing ${name}.`);
  return value;
}

const taskRunId = requiredEnvironment("CRASH_TEST_TASK_ID");
const markerPath = requiredEnvironment("CRASH_TEST_MARKER");
const mode = requiredEnvironment("CRASH_TEST_MODE");

function incrementMarker(attempt: number) {
  let marker: { calls: number; attempts: number[] } = { calls: 0, attempts: [] };
  if (fs.existsSync(markerPath)) marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as typeof marker;
  marker.calls += 1;
  marker.attempts.push(attempt);
  fs.writeFileSync(markerPath, JSON.stringify(marker));
  return marker;
}

async function main() {
  if (mode === "start") {
    const url = "https://fixture.invalid/article";
    await prisma.item.create({ data: {
      id: taskRunId, originalUrl: url, canonicalUrl: url, urlHash: taskRunId,
      originalTitle: "测试条目", fullText: "测试正文。", publishedAt: new Date(),
      source: { create: { name: "fixture", siteUrl: url, rssUrl: url } },
    } });
    await prisma.backgroundTaskRun.create({
      data: {
        id: taskRunId,
        entityId: taskRunId,
        kind: "item_reanalyze",
        triggerType: "manual",
        status: "queued",
        label: "Mastra crash recovery fixture",
      },
    });
  }

  const definition = createDomainTask({
    kind: "item_reanalyze",
    stages: [{
      id: "ai_call",
      replayPolicy: "at_least_once",
      execute: async (_input, context) => {
        const tracker = createTaskAiUsageTracker(1);
        const provider = tracker.wrapProvider(createAiProvider({
          apiKey: "fixture-only", model: "fixture", baseURL: "https://fixture.invalid",
        }, undefined, { chat: { completions: { create: async () => {
          fs.appendFileSync(markerPath + ".sends", "send\n");
          return {
            choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
              summary: "恢复后的正确摘要", qualityScore: 83, qualityRationale: "事实明确",
              aggregation: { isAggregation: false, events: [] },
            }) } }],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          };
        } } } }, {
          onUsage: (usage, key) => tracker.addUsageByKey(key, usage),
          onAttempt: event => tracker.recordAttempt(event),
        }), { understandItemEstimated: false });
        const result = await generateItemReanalysisUnderstanding(taskRunId, { aiProvider: provider });
        if (result.summary !== "恢复后的正确摘要" || result.qualityScore !== 83) throw new Error("Invalid replay");
        const usage = tracker.snapshot();
        if (mode === "recover" && (usage.actual || Object.keys(usage.attempts ?? {}).length)) throw new Error("Replay charged");
        if (mode !== "start" || !process.env.CRASH_BEFORE_USAGE) await context.projectAiUsage?.(usage);
        incrementMarker(context.attempt);
        if (mode === "interrupt") fs.writeFileSync(markerPath + ".interrupt", "ready");
        if (mode !== "recover") await new Promise<void>(() => {});
        return { resumed: mode === "recover" };
      },
    }],
  });
  const workflow = createDomainTaskRunWorkflow({ definition, sink: workflowTaskSink });
  const runtime = createAiRuntime({ workflows: { item_reanalyze: workflow } });
  try {
    if (mode === "start") {
      const run = await runtime.mastra.getWorkflow("item_reanalyze").createRun();
      void run.start({ inputData: { taskRunId } }).catch(() => undefined);
      const heartbeat = setInterval(() => process.stdout.write("waiting-for-crash\n"), 1_000);
      heartbeat.unref();
      await new Promise<void>(() => {});
    }
    if (mode === "recover" || mode === "interrupt") {
      await recoverWorkerStartupTasks(new Date(), () => restartActiveWorkflowRuns(runtime));
      const row = await prisma.backgroundTaskRun.findUniqueOrThrow({ where: { id: taskRunId } });
      if (row.status !== "succeeded") throw new Error(`Expected succeeded task, got ${row.status}.`);
      process.stdout.write("recovery-complete\n");
    } else {
      throw new Error(`Unknown crash-recovery mode: ${mode}`);
    }
  } finally {
    await runtime.shutdown();
    await prisma.$disconnect();
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
