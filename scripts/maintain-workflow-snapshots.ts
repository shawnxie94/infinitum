// Offline maintenance. Stop the worker and verify a backup before --apply.
// npx tsx scripts/maintain-workflow-snapshots.ts /absolute/path.db [--apply]
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

import { pruneTerminalWorkflowSnapshots, summarizeWorkflowSnapshots } from "../src/lib/items/service";

async function main() {
  const [file, mode, ...extra] = process.argv.slice(2);
  if (!file || !path.isAbsolute(file) || /[?#%]/.test(file) || extra.length ||
      (mode !== undefined && mode !== "--apply") || realpathSync(file) !== file || !statSync(file).isFile()) {
    throw new Error("Expected an existing absolute SQLite file path and optional --apply");
  }
  const db = new PrismaClient({ datasourceUrl: `file:${file}?connection_limit=1&socket_timeout=20` });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    if (!mode) await db.$executeRawUnsafe("PRAGMA query_only = ON");
    const [target] = await db.$queryRaw<{ file: string }[]>`SELECT file FROM pragma_database_list WHERE name='main'`;
    const tables = await db.$queryRaw<unknown[]>`
      SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('items','background_task_runs','mastra_workflow_snapshot')`;
    if (target.file !== file || tables.length !== 3) throw new Error("Unexpected database or missing workflow tables");
    const now = new Date();
    const summary = await summarizeWorkflowSnapshots(db, now);
    console.log(JSON.stringify({ mode: mode ? "apply" : "dry-run", summary },
      (_, value) => typeof value === "bigint" ? Number(value) : value));
    if (mode) {
      const options = { db, now, checkCancellation: async () => controller.signal.throwIfAborted() };
      const result = await pruneTerminalWorkflowSnapshots(options);
      const verification = await pruneTerminalWorkflowSnapshots(options);
      console.log({ ...result, repeatDeleted: verification.deleted });
      if (verification.deleted) throw new Error("Snapshot set changed during verification");
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await db.$disconnect();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Snapshot maintenance failed");
  process.exitCode = 1;
});
