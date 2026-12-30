// @vitest-environment node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
// @ts-expect-error node:sqlite ships with Node 22, but @types/node@20 lacks declarations.
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

function runSqlite(dbPath: string, sql: string) {
  // 每个 sqlite3 连接独立进程，必须逐连接打开 FK，
  // 否则 legacy drop 顺序不会被真实约束校验。
  return execFileSync("sqlite3", [dbPath], {
    input: `PRAGMA foreign_keys=ON;\n${sql.trim().replace(/;?$/, ";")}\n`,
    encoding: "utf8",
  }).trim();
}

const tempDirs: string[] = [];

// 受保护行内容快照：只取 setup 升级不会重写的语义字段（允许 setup 正常
// 升级派生字段如 display* / feed*，但不允许删数据或改这些核心语义）。
function snapshotProtectedData(dbPath: string) {
  return runSqlite(
    dbPath,
    `
    SELECT 'source' || '|' || "id" || '|' || "name" || '|' || "rssUrl" FROM "sources" WHERE "id" = 'source-legacy';
    SELECT 'item' || '|' || "id" || '|' || "originalTitle" || '|' || "status" || '|' || "moderationStatus" FROM "items" WHERE "id" = 'item-legacy';
    SELECT 'cluster' || '|' || "id" || '|' || "title" || '|' || "summary" || '|' || "status" || '|' || "fingerprint" FROM "content_clusters" WHERE "id" = 'cluster-legacy';
    SELECT 'hidden-cluster' || '|' || "id" || '|' || "title" || '|' || "status" FROM "content_clusters" WHERE "id" = 'cluster-legacy-hidden';
    SELECT 'decision' || '|' || "id" || '|' || "source" || '|' || "pairKey" FROM "cluster_decisions" WHERE "id" = 'decision-legacy';
    SELECT 'constraint' || '|' || "id" || '|' || "kind" || '|' || "scope" || '|' || "pairKey" FROM "cluster_constraints" WHERE "id" = 'constraint-legacy';
    SELECT 'feedback' || '|' || "id" || '|' || "clusterId" || '|' || "status" || '|' || "note" FROM "cluster_feedback" WHERE "id" = 'feedback-legacy';
    SELECT 'entity' || '|' || "id" || '|' || "name" || '|' || "normalized" FROM "entities" WHERE "id" = 'entity-legacy';
    SELECT 'alias' || '|' || "id" || '|' || "entityId" || '|' || "aliasNormalized" FROM "entity_aliases" WHERE "id" = 'alias-legacy';
    SELECT 'item-entity' || '|' || "itemId" || '|' || "entityId" FROM "item_entities" WHERE "id" = 'item-entity-legacy';
    SELECT 'report' || '|' || "id" || '|' || "title" || '|' || "status" || '|' || "renderedMarkdown" || '|' || "currentRevisionId" FROM "daily_reports" WHERE "id" = 'report-legacy';
    SELECT 'revision' || '|' || "id" || '|' || "dailyReportId" || '|' || "action" || '|' || "renderedMarkdown" FROM "daily_report_revisions" WHERE "id" = 'revision-legacy';
    SELECT 'fetchrun' || '|' || "id" || '|' || "status" || '|' || "itemCount" || '|' || "itemsAdded" || '|' || "successCount" || '|' || "failureCount" FROM "fetch_runs" WHERE "id" = 'fetchrun-legacy';
    SELECT 'pageview' || '|' || "path" || '|' || "visitorId" || '|' || "date" FROM "page_views" WHERE "id" = 'pageview-legacy';
    `,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop();

    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

const pipelineIndexes = [
  "background_task_runs_monitor_idx", "entities_updatedAt_name_id_idx",
  "entity_suggestion_candidates_rank_idx", "ai_request_receipts_createdAt_id_idx",
  "background_task_runs_startedAt_idx", "items_moderationStatus_updatedAt_idx",
  "items_aggregationParseStatus_updatedAt_idx", "cluster_decisions_kind_createdAt_idx",
];

function expectPipelineIndexes(dbPath: string) {
  for (const index of pipelineIndexes) {
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='${index}'`)).toBe("1");
  }
}

describe("sqlite setup", () => {
  it("upgrades monitor indexes twice and serializes two cold runtime processes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "infinitum-monitor-"));
    tempDirs.push(dir);
    const db = path.join(dir, "runtime.db");
    const setup = () => execFileSync(process.execPath, ["scripts/setup-sqlite.mjs", db]);
    setup();
    runSqlite(db, "DROP INDEX items_sourceId_createdAt_idx; DROP INDEX items_createdAt_idx");
    for (let i = 0; i < 2; i++) {
      setup();
      for (const [query, index] of [
        ["SELECT createdAt FROM items WHERE sourceId = ? ORDER BY createdAt DESC LIMIT 1", "sourceId_createdAt"],
        ["SELECT date(createdAt / 1000, 'unixepoch'), COUNT(*) FROM items WHERE createdAt >= ? GROUP BY 1", "createdAt"],
      ]) {
        expect(runSqlite(db, `EXPLAIN QUERY PLAN ${query}`)).toContain(`SEARCH items USING COVERING INDEX items_${index}_idx`);
      }
    }
    for (const query of [
      "SELECT id FROM background_task_runs ORDER BY COALESCE(startedAt, createdAt) DESC, id DESC",
      "SELECT id FROM entities ORDER BY updatedAt DESC, name, id",
      "SELECT id FROM entity_suggestion_candidates WHERE status='active' AND reason!='token_overlap' ORDER BY confidence DESC, affectedItemCount DESC, sourceEntityNormalized, id",
      "SELECT requestId FROM ai_request_receipts ORDER BY createdAt DESC, id DESC",
    ]) {
      expect(runSqlite(db, `EXPLAIN QUERY PLAN ${query} LIMIT 20 OFFSET 40`)).not.toContain("TEMP B-TREE");
    }
    const seed = () => promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/seed-defaults.ts"], {
      env: { ...process.env, DATABASE_URL: `file:${db}` },
    });
    await Promise.all([seed(), seed()]);
    const counts = () => runSqlite(db, `SELECT
      (SELECT count(*) FROM model_api_configs), (SELECT count(*) FROM task_schedules),
      (SELECT count(*) FROM content_extraction_configs), (SELECT count(*) FROM event_briefing_configs),
      (SELECT count(*) FROM event_types WHERE key='other' AND enabled),
      (SELECT count(*) - count(DISTINCT type) FROM prompt_configs)`);
    expect(counts()).toBe("1|3|1|1|1|0");
    runSqlite(db, "DELETE FROM sources");
    await seed();
    expect(counts()).toBe("1|3|1|1|1|0");
    expect(runSqlite(db, "SELECT count(*) FROM sources")).toBe("0");
  }, 30000);

  it("adds nullable recovery columns before creating the receipt index on legacy databases", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "infinitum-receipt-"));
    tempDirs.push(dir);
    const db = path.join(dir, "legacy.db");
    const setup = () => execFileSync("node", ["scripts/setup-sqlite.mjs", db]);
    setup();
    const expiryIndex = "ai_request_receipts_responseExpiresAt_idx";
    function checkExpiryPlan() {
      const plan = runSqlite(db, `EXPLAIN QUERY PLAN UPDATE ai_request_receipts SET responseRaw=NULL
        WHERE responseExpiresAt < ? AND responseRaw IS NOT NULL`);
      expect(plan).toContain(`USING INDEX ${expiryIndex}`);
      expect(plan).not.toContain("SCAN ai_request_receipts");
    }
    checkExpiryPlan();
    setup();
    checkExpiryPlan();
    const index = "ai_request_receipts_taskRunId_stepId_logicalCallSlot_status_idx";
    const columns = ["logicalCallSlot", "reuseFingerprint", "stepAttempt", "eligibleAttempt",
      "claimedAttempt", "responseDigest", "parseSucceeded"];
    runSqlite(db, `
      DROP INDEX "${expiryIndex}";
      DROP INDEX "${index}";
      ${columns.map(key => `ALTER TABLE ai_request_receipts DROP COLUMN "${key}";`).join("\n")}
      INSERT INTO ai_request_receipts
        (id,requestId,operation,attemptType,model,configFingerprint,promptFingerprint,status,responseRaw,updatedAt)
        VALUES ('old','old','item_understanding','initial','m','c','p','succeeded','{}',CURRENT_TIMESTAMP);
    `);
    for (let i = 0; i < 2; i++) {
      setup();
      checkExpiryPlan();
      expect(runSqlite(db, `SELECT count(*) FROM ai_request_receipts WHERE responseRaw='{}'
        AND ${columns.map(key => `${key} IS NULL`).join(" AND ")}`)).toBe("1");
      expect(runSqlite(db, `SELECT count(*) FROM sqlite_master WHERE name='${index}'`)).toBe("1");
    }
  }, 30_000);

  it("initializes the current schema and runtime objects from the Prisma snapshot", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-snapshot-"));
    const dbPath = path.join(tempDir, "fresh.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath, "--reset"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expectPipelineIndexes(dbPath);
    for (let pass = 0; pass < 2; pass++) {
      execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath]);
      expectPipelineIndexes(dbPath);
    }
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = 'items'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = 'items_fts'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = '_prisma_migrations'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name IN ('briefing_preference_configs', 'briefing_preference_suggestions', 'curator_behavior_events', 'curator_behavior_dimensions')`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('model_api_configs') WHERE "name" IN ('type', 'dimensions', 'batchSize', 'timeoutMs')`)).toBe("4");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_merge_clean_pair_candidates') WHERE "name" IN ('recallSource', 'bm25Score', 'vectorSimilarity')`)).toBe("3");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('sources') WHERE "name" IN ('weight', 'isPrimary')`)).toBe("2");
  }, 30_000);

  it("creates feed version probe indexes and keeps probe queries free of temp B-tree sorts", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-feed-indexes-"));
    const dbPath = path.join(tempDir, "feed-indexes.db");
    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath, "--reset"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name IN ('items_status_updatedAt_id_idx', 'sources_updatedAt_id_idx', 'source_groups_updatedAt_id_idx')`)).toBe("3");

    const itemProbePlan = runSqlite(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "items" WHERE "status" = 'processed' AND "moderationStatus" IN ('allowed', 'restored') AND "sourceId" IN (SELECT "id" FROM "sources" WHERE "enabled" = 1) ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`,
    );
    expect(itemProbePlan).toContain("items_status_updatedAt_id_idx");
    expect(itemProbePlan).not.toContain("TEMP B-TREE");

    const sourceProbePlan = runSqlite(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "sources" ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`,
    );
    expect(sourceProbePlan).toContain("sources_updatedAt_id_idx");
    expect(sourceProbePlan).not.toContain("TEMP B-TREE");

    const sourceGroupProbePlan = runSqlite(
      dbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "source_groups" ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`,
    );
    expect(sourceGroupProbePlan).toContain("source_groups_updatedAt_id_idx");
    expect(sourceGroupProbePlan).not.toContain("TEMP B-TREE");

    // 模拟升级前无这些索引的旧库；重复 setup 应幂等补建且不改业务数据。
    runSqlite(dbPath, `
      DROP INDEX "items_status_updatedAt_id_idx";
      DROP INDEX "sources_updatedAt_id_idx";
      DROP INDEX "source_groups_updatedAt_id_idx";
      INSERT INTO "sources" ("id", "name", "rssUrl", "siteUrl", "enabled", "createdAt", "updatedAt")
        VALUES ('source-index', 'Index Source', 'https://index.example.com/feed.xml', 'https://index.example.com', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "source_groups" ("id", "name", "color", "sortOrder", "createdAt", "updatedAt")
        VALUES ('group-index', 'Index Group', '', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name IN ('items_status_updatedAt_id_idx', 'sources_updatedAt_id_idx', 'source_groups_updatedAt_id_idx')`)).toBe("3");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sources" WHERE "id" = 'source-index'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "source_groups" WHERE "id" = 'group-index'`)).toBe("1");
    }
  }, 30_000);

  it("refreshes sources and source_groups statistics after index upgrade so probes avoid temp B-tree sorts", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-probe-stat1-"));
    const dbPath = path.join(tempDir, "probe-stat1.db");
    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath, "--reset"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    // 模拟升级前旧卷：新增探针索引尚不存在，但 sqlite_stat1 已有旧索引统计。
    runSqlite(
      dbPath,
      `
      DROP INDEX "items_status_updatedAt_id_idx";
      DROP INDEX "sources_updatedAt_id_idx";
      DROP INDEX "source_groups_updatedAt_id_idx";
      INSERT INTO "sources" ("id", "name", "rssUrl", "siteUrl", "enabled", "createdAt", "updatedAt") VALUES
        ('stat1-source-1', 'Stat1 Source 1', 'https://stat1-1.example.com/feed.xml', 'https://stat1-1.example.com', 1, CURRENT_TIMESTAMP, '2026-01-01T00:00:00.000Z'),
        ('stat1-source-2', 'Stat1 Source 2', 'https://stat1-2.example.com/feed.xml', 'https://stat1-2.example.com', 1, CURRENT_TIMESTAMP, '2026-01-02T00:00:00.000Z'),
        ('stat1-source-3', 'Stat1 Source 3', 'https://stat1-3.example.com/feed.xml', 'https://stat1-3.example.com', 1, CURRENT_TIMESTAMP, '2026-01-03T00:00:00.000Z');
      INSERT INTO "source_groups" ("id", "name", "color", "sortOrder", "createdAt", "updatedAt") VALUES
        ('stat1-group-1', 'Stat1 Group 1', '', 0, CURRENT_TIMESTAMP, '2026-01-01T00:00:00.000Z'),
        ('stat1-group-2', 'Stat1 Group 2', '', 0, CURRENT_TIMESTAMP, '2026-01-02T00:00:00.000Z'),
        ('stat1-group-3', 'Stat1 Group 3', '', 0, CURRENT_TIMESTAMP, '2026-01-03T00:00:00.000Z');
      ANALYZE "sources";
      ANALYZE "source_groups";
      `,
    );

    const sourceProbeSql =
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "sources" ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`;
    const sourceGroupProbeSql =
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "source_groups" ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`;
    const itemProbeSql =
      `EXPLAIN QUERY PLAN SELECT "id", "updatedAt" FROM "items" WHERE "status" = 'processed' AND "moderationStatus" IN ('allowed', 'restored') AND "sourceId" IN (SELECT "id" FROM "sources" WHERE "enabled" = 1) ORDER BY "updatedAt" DESC, "id" DESC LIMIT 1;`;

    // 升级前：统计里没有新索引，规划器退回 TEMP B-TREE（复现生产现象）。
    expect(runSqlite(dbPath, sourceProbeSql)).toContain("TEMP B-TREE");
    expect(runSqlite(dbPath, sourceGroupProbeSql)).toContain("TEMP B-TREE");

    const businessRowsSql = `
      SELECT 'source|' || "id" || '|' || "name" || '|' || "rssUrl" || '|' || "updatedAt" FROM "sources" WHERE "id" LIKE 'stat1-source-%' ORDER BY "id";
      SELECT 'group|' || "id" || '|' || "name" || '|' || "updatedAt" FROM "source_groups" WHERE "id" LIKE 'stat1-group-%' ORDER BY "id";
    `;
    const businessRowsBefore = runSqlite(dbPath, businessRowsSql);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
        cwd: process.cwd(),
        encoding: "utf8",
      });

      expect(
        runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_stat1" WHERE "idx" IN ('sources_updatedAt_id_idx', 'source_groups_updatedAt_id_idx')`),
      ).toBe("2");
      expect(
        runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_stat1" WHERE "tbl" = 'sources' AND "idx" = 'sources_updatedAt_id_idx' AND "stat" LIKE '3 %'`),
      ).toBe("1");
      expect(
        runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_stat1" WHERE "tbl" = 'source_groups' AND "idx" = 'source_groups_updatedAt_id_idx' AND "stat" LIKE '3 %'`),
      ).toBe("1");
      expect(runSqlite(dbPath, sourceProbeSql)).toContain("sources_updatedAt_id_idx");
      expect(runSqlite(dbPath, sourceProbeSql)).not.toContain("TEMP B-TREE");
      expect(runSqlite(dbPath, sourceGroupProbeSql)).toContain("source_groups_updatedAt_id_idx");
      expect(runSqlite(dbPath, sourceGroupProbeSql)).not.toContain("TEMP B-TREE");
      expect(runSqlite(dbPath, itemProbeSql)).toContain("items_status_updatedAt_id_idx");
      expect(runSqlite(dbPath, itemProbeSql)).not.toContain("TEMP B-TREE");
      // 只刷新统计元数据，不改动业务行。
      expect(runSqlite(dbPath, businessRowsSql)).toBe(businessRowsBefore);
    }
  }, 30_000);

  it("migrates legacy ISO and Prisma epoch-millisecond dates once, preserving legacy values", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-window-upgrade-"));
    const dbPath = path.join(tempDir, "legacy-window.db");
    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    const dayMs = 24 * 60 * 60 * 1000;
    const isoPast = new Date(Date.now() - 2.1 * dayMs).toISOString();
    const epochPast = Date.now() - 5.1 * dayMs;
    const future = new Date(Date.now() + dayMs).toISOString();
    const ancient = new Date(Date.now() - 4000 * dayMs).toISOString();
    runSqlite(dbPath, `
      ALTER TABLE "task_schedules" DROP COLUMN "processingWindowDays";
      ALTER TABLE "task_schedules" DROP COLUMN "ingestionBatchLimit";
      INSERT INTO "task_schedules" ("id", "key", "enabled", "cronExpression", "sourceConcurrency", "fullTextFetchThreshold", "perSourceItemLimit", "processingStartAt", "timezone", "nextRunAt", "updatedAt")
      VALUES ('window-iso', 'window-iso', 0, '0 * * * *', 2, 80, 20, '${isoPast}', 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('window-epoch', 'window-epoch', 0, '0 * * * *', 2, 80, 20, ${epochPast}, 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('window-null', 'window-null', 0, '0 * * * *', 2, 80, 20, NULL, 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('window-future', 'window-future', 0, '0 * * * *', 2, 80, 20, '${future}', 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('window-ancient', 'window-ancient', 0, '0 * * * *', 2, 80, 20, '${ancient}', 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('window-invalid', 'window-invalid', 0, '0 * * * *', 2, 80, 20, 'not-a-date', 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT "ingestionBatchLimit" FROM "task_schedules" WHERE "id"='window-iso'`)).toBe("100");
    const migrated = runSqlite(dbPath, `SELECT "id" || '|' || "processingWindowDays" || '|' || COALESCE(CAST("processingStartAt" AS TEXT), 'NULL') FROM "task_schedules" WHERE "id" LIKE 'window-%' ORDER BY "id"`);
    expect(migrated).toContain(`window-iso|3|${isoPast}`);
    expect(migrated).toContain(`window-epoch|6|${epochPast}`);
    expect(migrated).toContain("window-null|14|NULL");
    expect(migrated).toContain(`window-future|1|${future}`);
    expect(migrated).toContain(`window-ancient|3650|${ancient}`);
    expect(migrated).toContain("window-invalid|14|not-a-date");
    expect(runSqlite(dbPath, `SELECT "status" FROM "_runtime_schema_migrations" WHERE "key"='task_schedules_processing_window_days_v1'`)).toBe("completed");

    runSqlite(dbPath, `UPDATE "task_schedules" SET "processingWindowDays" = 30 WHERE "id" = 'window-iso';`);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT "processingWindowDays" || '|' || "processingStartAt" FROM "task_schedules" WHERE "id"='window-iso'`)).toBe(`30|${isoPast}`);
  }, 30_000);

  it("upgrades an old volume without event_types twice, preserving records and the registry", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-event-types-"));
    const dbPath = path.join(tempDir, "event-types.db");
    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    // 模拟升级前旧卷：无 event_types 表、items 无 eventTypeRaw，且含存量数据。
    runSqlite(dbPath, `
      DROP TABLE "event_types";
      DROP TRIGGER IF EXISTS items_fts_ai;
      DROP TRIGGER IF EXISTS items_fts_au;
      DROP TRIGGER IF EXISTS items_fts_ad;
      ALTER TABLE "items" DROP COLUMN "eventTypeRaw";
      INSERT INTO "sources" ("id", "name", "rssUrl", "siteUrl", "enabled", "createdAt", "updatedAt")
        VALUES ('source-et', '源', 'https://et.example.com/feed.xml', 'https://et.example.com', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);
    runSqlite(dbPath, `
      INSERT INTO "items" ("id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle", "publishedAt", "eventType", "createdAt", "updatedAt")
        VALUES ('item-et', 'source-et', 'https://et.example.com/a', 'https://et.example.com/a', 'hash-et', '标题', CURRENT_TIMESTAMP, 'economic_data', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);

    // 第一次升级：重建缺失结构。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, "SELECT COUNT(*) FROM pragma_table_info('items') WHERE name = 'eventTypeRaw'")).toBe("1");
    expect(runSqlite(dbPath, "SELECT \"eventType\" FROM \"items\" WHERE \"id\"='item-et'")).toBe("economic_data");

    // 管理员自定义编辑注册表（运行期 DB 为真源）。
    runSqlite(dbPath, `
      INSERT INTO "event_types" ("id", "key", "label", "aliasesJson", "enabled", "sortOrder", "createdAt", "updatedAt")
        VALUES ('et-custom', 'economic_data', '经济数据', '["经济数据"]', 0, 99, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);

    // 第二次升级：幂等，保留数据与自定义注册表。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, "SELECT \"originalTitle\" || '|' || \"eventType\" FROM \"items\" WHERE \"id\"='item-et'")).toBe("标题|economic_data");
    expect(runSqlite(dbPath, "SELECT \"label\" || '|' || \"enabled\" FROM \"event_types\" WHERE \"key\"='economic_data'")).toBe("经济数据|0");
    // setup 只负责结构：表重建后不再自动播种默认（默认播种发生在运行期空表初始化）。
  }, 30_000);

  it("renames cluster decision verdicts to relations and maps legacy values", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-verdict-relation-"));
    const dbPath = path.join(tempDir, "verdict-relation.db");
    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    // 模拟升级前的旧卷：列名/索引名回退到 verdict 时代，值停留在旧三态。
    runSqlite(dbPath, `
      DROP INDEX "cluster_decisions_relation_expiresAt_idx";
      ALTER TABLE "cluster_decisions" RENAME COLUMN "relation" TO "verdict";
      INSERT INTO "cluster_decisions" ("id", "kind", "source", "verdict", "pairKey", "inputHash", "createdAt", "updatedAt")
        VALUES ('d-approved', 'cluster_pair', 'llm', 'approved', 'k1', 'h1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
               ('d-declined', 'cluster_pair', 'llm', 'declined', 'k2', 'h2', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
               ('d-ambiguous', 'cluster_pair', 'llm', 'ambiguous', 'k3', 'h3', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
               ('d-failed', 'cluster_pair', 'llm', 'failed', 'k4', 'h4', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);
    runSqlite(dbPath, `
      CREATE INDEX "cluster_decisions_verdict_expiresAt_idx" ON "cluster_decisions"("verdict", "expiresAt");
    `);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'relation'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'verdict'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'd-approved'`)).toBe("same_event");
    expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'd-declined'`)).toBe("unrelated");
    expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'd-ambiguous'`)).toBe("uncertain");
    expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'd-failed'`)).toBe("failed");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name = 'cluster_decisions_relation_expiresAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name = 'cluster_decisions_verdict_expiresAt_idx'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT "status" FROM "_runtime_schema_migrations" WHERE "key" = 'cluster_decisions_verdict_to_relation_v1'`)).toBe("completed");

    // 幂等：二次 setup 不再改动数据。
    runSqlite(dbPath, `UPDATE "cluster_decisions" SET "relation" = 'follow_up' WHERE "id" = 'd-failed';`);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'd-failed'`)).toBe("follow_up");
  }, 30_000);

  it("drops the never-wired cluster_decisions.promptHash column from legacy volumes", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-prompthash-drop-"));
    const dbPath = path.join(tempDir, "prompt-hash-legacy.db");
    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'promptHash'`)).toBe("0");

    // 模拟升级前的旧卷：列存在且带历史 NULL 以外的值。
    runSqlite(dbPath, `
      ALTER TABLE "cluster_decisions" ADD COLUMN "promptHash" TEXT;
      INSERT INTO "cluster_decisions" ("id", "kind", "source", "relation", "pairKey", "inputHash", "promptHash", "createdAt", "updatedAt")
        VALUES ('d-legacy-prompt', 'cluster_pair', 'llm', 'unrelated', 'k-ph', 'h-ph', 'sha:legacy', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'promptHash'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT "pairKey" FROM "cluster_decisions" WHERE "id" = 'd-legacy-prompt'`)).toBe("k-ph");

    // 幂等：二次 setup 不报错、数据不再变动。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'promptHash'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "cluster_decisions" WHERE "id" = 'd-legacy-prompt'`)).toBe("1");
  }, 30_000);

  it("recovers a defaulted column whose epoch-millisecond backfill was interrupted", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-window-retry-"));
    const dbPath = path.join(tempDir, "partial-window.db");
    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });

    const legacyEpoch = Date.now() - 4.1 * 24 * 60 * 60 * 1000;
    const selectedAt = Date.now();
    const selectedLegacyEpoch = selectedAt - 14 * 24 * 60 * 60 * 1000;
    runSqlite(dbPath, `
      INSERT INTO "task_schedules" ("id", "key", "enabled", "cronExpression", "sourceConcurrency", "fullTextFetchThreshold", "perSourceItemLimit", "processingStartAt", "processingWindowDays", "timezone", "nextRunAt", "updatedAt")
      VALUES ('partial-window', 'partial-window', 0, '0 * * * *', 2, 80, 20, ${legacyEpoch}, 14, 'UTC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('selected-14', 'selected-14', 0, '0 * * * *', 2, 80, 20, ${selectedLegacyEpoch}, 14, 'UTC', ${selectedAt}, ${selectedAt});
    `);

    // Simulates the old partial upgrade: the additive column/default survived, but no completion marker/backfill did.
    expect(runSqlite(dbPath, `SELECT "status" FROM "_runtime_schema_migrations" WHERE "key"='task_schedules_processing_window_days_v1'`)).toBe("");
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT "processingWindowDays" FROM "task_schedules" WHERE "id"='partial-window'`)).toBe("5");
    expect(runSqlite(dbPath, `SELECT "status" FROM "_runtime_schema_migrations" WHERE "key"='task_schedules_processing_window_days_v1'`)).toBe("completed");
    expect(runSqlite(dbPath, `SELECT "processingWindowDays" || '|' || "processingStartAt" FROM "task_schedules" WHERE "id"='selected-14'`)).toBe(`14|${selectedLegacyEpoch}`);

    runSqlite(dbPath, `UPDATE "task_schedules" SET "processingWindowDays"=30 WHERE "id"='partial-window';`);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(runSqlite(dbPath, `SELECT "processingWindowDays" FROM "task_schedules" WHERE "id"='partial-window'`)).toBe("30");
  }, 30_000);

  it("upgrades legacy merge candidate cache rows without inferring their provenance", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-merge-cache-upgrade-"));
    const dbPath = path.join(tempDir, "legacy-merge-cache.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    runSqlite(
      dbPath,
      `
      ALTER TABLE "cluster_merge_clean_pair_candidates" DROP COLUMN "recallSource";
      ALTER TABLE "cluster_merge_clean_pair_candidates" DROP COLUMN "bm25Score";
      ALTER TABLE "cluster_merge_clean_pair_candidates" DROP COLUMN "vectorSimilarity";
      PRAGMA foreign_keys=OFF;
      INSERT INTO "cluster_merge_clean_pair_candidates" (
        "id", "pairKey", "leftClusterId", "rightClusterId", "leftInputHash", "rightInputHash",
        "score", "attemptCount", "expiresAt", "createdAt", "updatedAt"
      ) VALUES (
        'legacy-candidate', 'legacy-pair', 'left-cluster', 'right-cluster', 'left-hash', 'right-hash',
        123, 2, '2026-10-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      PRAGMA foreign_keys=ON;
      `,
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
    }

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_merge_clean_pair_candidates') WHERE "name" IN ('recallSource', 'bm25Score', 'vectorSimilarity')`)).toBe("3");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "cluster_merge_clean_pair_candidates" WHERE "id" = 'legacy-candidate' AND "recallSource" IS NULL AND "bm25Score" IS NULL AND "vectorSimilarity" IS NULL AND "score" = 123 AND "attemptCount" = 2`)).toBe("1");
  }, 30_000);

  it("drops legacy curator preference tables idempotently and keeps protected business data", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-curator-drop-"));
    const dbPath = path.join(tempDir, "legacy-curator.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    // Simulate a legacy volume that still carries the four dedicated curator
    // preference tables (real FK between dimensions and behavior events) next
    // to protected business and governance data.
    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;
      CREATE TABLE "briefing_preference_configs" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "weightedRulesJson" TEXT NOT NULL DEFAULT '[]',
        "maxCuratorBoost" INTEGER NOT NULL DEFAULT 15,
        "maxCuratorPenalty" INTEGER NOT NULL DEFAULT 20,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      );
      CREATE TABLE "briefing_preference_suggestions" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "suggestionKey" TEXT NOT NULL,
        "ruleType" TEXT NOT NULL,
        "value" TEXT NOT NULL,
        "label" TEXT,
        "suggestedWeight" INTEGER NOT NULL,
        "confidence" REAL NOT NULL,
        "positiveScore" INTEGER NOT NULL DEFAULT 0,
        "negativeScore" INTEGER NOT NULL DEFAULT 0,
        "sampleCount" INTEGER NOT NULL DEFAULT 0,
        "reason" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "dismissedAt" DATETIME,
        "acceptedAt" DATETIME,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      );
      CREATE TABLE "curator_behavior_events" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "eventType" TEXT NOT NULL,
        "targetType" TEXT NOT NULL,
        "targetId" TEXT NOT NULL,
        "entryType" TEXT,
        "entryId" TEXT,
        "itemId" TEXT,
        "clusterId" TEXT,
        "score" INTEGER NOT NULL,
        "metadataJson" TEXT NOT NULL DEFAULT '{}',
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE "curator_behavior_dimensions" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "eventId" TEXT NOT NULL,
        "ruleType" TEXT NOT NULL,
        "value" TEXT NOT NULL,
        "label" TEXT,
        "score" INTEGER NOT NULL,
        "targetDedupKey" TEXT NOT NULL,
        "occurredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "curator_behavior_dimensions_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "curator_behavior_events" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      );
      INSERT INTO "curator_behavior_events" ("id", "eventType", "targetType", "targetId", "score")
        VALUES ('behavior-1', 'manual_boost', 'item', 'item-1', 2);
      INSERT INTO "curator_behavior_dimensions" ("id", "eventId", "ruleType", "value", "score", "targetDedupKey")
        VALUES ('dimension-1', 'behavior-1', 'entity', 'ai-coding', 2, 'entity:ai-coding:behavior-1');
      INSERT INTO "briefing_preference_configs" ("id", "weightedRulesJson", "createdAt", "updatedAt")
        VALUES ('preference-1', '[{"type":"entity","value":"ai-coding","weight":3}]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "briefing_preference_suggestions" (
        "id", "suggestionKey", "ruleType", "value", "suggestedWeight", "confidence",
        "positiveScore", "negativeScore", "sampleCount", "reason", "status", "createdAt", "updatedAt"
      ) VALUES (
        'suggestion-1', 'entity:ai-coding', 'entity', 'ai-coding', 3, 0.7,
        8, 0, 3, '历史建议', 'pending', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );

      INSERT INTO "source_groups" ("id", "name", "color", "sortOrder", "createdAt", "updatedAt")
        VALUES ('group-legacy', 'AI', '#000000', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled",
        "aggregationDetectionEnabled", "groupId", "createdAt", "updatedAt"
      ) VALUES (
        'source-legacy', 'AI Blog', 'https://legacy.example.com/feed.xml', 'https://legacy.example.com',
        1, 1, 1, 1, 'group-legacy', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle",
        "publishedAt", "publishedAtKnown", "status", "moderationStatus", "qualityScore", "createdAt", "updatedAt"
      ) VALUES (
        'item-legacy', 'source-legacy', 'https://legacy.example.com/a', 'https://legacy.example.com/a',
        'hash-legacy', 'Legacy item', '2026-06-30T07:00:00.000Z', 1, 'filtered', 'filtered', 90,
        '2026-06-30T08:00:00.000Z', CURRENT_TIMESTAMP
      );
      INSERT INTO "content_clusters" (
        "id", "title", "summary", "score", "itemCount", "status",
        "latestPublishedAt", "fingerprint", "createdAt", "updatedAt"
      ) VALUES (
        'cluster-legacy', 'Legacy cluster', 'Legacy cluster summary', 80, 1, 'published',
        '2026-06-30T07:30:00.000Z', 'cluster-legacy', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      UPDATE "items" SET "clusterId" = 'cluster-legacy' WHERE "id" = 'item-legacy';
      INSERT INTO "event_briefing_configs" ("id", "minRankScore", "briefingChannelsJson", "createdAt", "updatedAt")
        VALUES ('briefing-config-legacy', 0, '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

      -- hidden 是 content_clusters 的合法治理状态；治理表行（决策/约束/反馈）为真实合法语义。
      INSERT INTO "content_clusters" (
        "id", "title", "summary", "score", "itemCount", "status",
        "latestPublishedAt", "fingerprint", "feedStatsUpdatedAt", "createdAt", "updatedAt"
      ) VALUES (
        'cluster-legacy-hidden', 'Hidden legacy cluster', 'Hidden legacy summary', 40, 0, 'hidden',
        '2026-06-29T07:00:00.000Z', 'cluster-legacy-hidden', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "cluster_decisions" (
        "id", "kind", "source", "relation", "leftClusterId", "rightClusterId",
        "pairKey", "inputHash", "createdAt", "updatedAt"
      ) VALUES (
        'decision-legacy', 'cluster_pair', 'manual', 'unrelated',
        'cluster-legacy', 'cluster-legacy-hidden', 'legacy-pair', 'legacy-input-hash',
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "cluster_constraints" (
        "id", "kind", "scope", "leftId", "rightId", "pairKey", "createdBy", "createdAt", "updatedAt"
      ) VALUES (
        'constraint-legacy', 'cannot_link', 'cluster_cluster',
        'cluster-legacy', 'cluster-legacy-hidden', 'legacy-pair', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "cluster_feedback" (
        "id", "clusterId", "clusterTitle", "status", "note", "createdAt"
      ) VALUES (
        'feedback-legacy', 'cluster-legacy', 'Legacy cluster', 'open', '遗留反馈意见', CURRENT_TIMESTAMP
      );

      -- 实体及关联：entities ← entity_aliases / item_entities → items（真实 FK）。
      INSERT INTO "entities" ("id", "name", "normalized", "createdAt", "updatedAt")
        VALUES ('entity-legacy', 'Legacy Entity', 'legacy entity', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "entity_aliases" (
        "id", "entityId", "aliasName", "aliasNormalized", "createdBy", "createdAt", "updatedAt"
      ) VALUES (
        'alias-legacy', 'entity-legacy', 'Legacy Alias', 'legacy alias', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "item_entities" ("id", "itemId", "entityId", "createdAt")
        VALUES ('item-entity-legacy', 'item-legacy', 'entity-legacy', CURRENT_TIMESTAMP);

      -- 日报实际表：daily_reports ← daily_report_revisions（真实 FK，含 currentRevisionId 回链）。
      INSERT INTO "daily_reports" (
        "id", "date", "timezone", "status", "title", "openingSummary", "closingThought",
        "summaryJson", "renderedMarkdown", "inputHash", "createdAt", "updatedAt"
      ) VALUES (
        'report-legacy', '2026-06-30', 'Asia/Shanghai', 'published', 'Legacy daily report',
        'Legacy opening', 'Legacy closing', '[]', '# Legacy daily report',
        'report-hash-legacy', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      INSERT INTO "daily_report_revisions" (
        "id", "dailyReportId", "revisionNo", "action", "status", "title", "openingSummary", "closingThought",
        "summaryJson", "renderedMarkdown", "inputHash", "actorType", "createdAt"
      ) VALUES (
        'revision-legacy', 'report-legacy', 1, 'baseline', 'published', 'Legacy daily report',
        'Legacy opening', 'Legacy closing', '[]', '# Legacy revision markdown',
        'report-hash-legacy', 'system', CURRENT_TIMESTAMP
      );
      UPDATE "daily_reports" SET "currentRevisionId" = 'revision-legacy' WHERE "id" = 'report-legacy';

      -- 非偏好通用统计的实际模型：schema 中没有通用偏好统计表，通用统计落在
      -- fetch_runs（采集统计字段）与 page_views（通用访问统计），此处一并保护。
      INSERT INTO "fetch_runs" (
        "id", "triggerType", "status", "sourceCount", "itemCount",
        "successCount", "failureCount", "itemsAdded", "startedAt"
      ) VALUES (
        'fetchrun-legacy', 'scheduled', 'succeeded', 1, 1, 1, 0, 1, CURRENT_TIMESTAMP
      );
      INSERT INTO "page_views" ("id", "path", "visitorId", "date", "createdAt")
        VALUES ('pageview-legacy', '/', 'visitor-legacy', '2026-06-30', CURRENT_TIMESTAMP);
      `,
    );

    runSqlite(dbPath, pipelineIndexes.map((index) => `DROP INDEX IF EXISTS "${index}";`).join("\n"));
    const snapshotBefore = snapshotProtectedData(dbPath);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
        cwd: process.cwd(),
        encoding: "utf8",
      });

      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name IN ('briefing_preference_configs', 'briefing_preference_suggestions', 'curator_behavior_events', 'curator_behavior_dimensions')`)).toBe("0");
      expect(runSqlite(dbPath, "PRAGMA foreign_key_check")).toBe("");
      // 内容级一致：不只是行数，快照包含受保护行的关键字段值。
      expectPipelineIndexes(dbPath);
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM items_fts WHERE rowid=(SELECT rowid FROM items WHERE id='item-legacy')`)).toBe("1");
      expect(snapshotProtectedData(dbPath)).toBe(snapshotBefore);
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sources" WHERE "id" = 'source-legacy'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "items" WHERE "id" = 'item-legacy' AND "status" = 'filtered' AND "moderationStatus" = 'filtered'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "content_clusters" WHERE "id" = 'cluster-legacy' AND "status" = 'published'`)).toBe("1");
      // verdict → relation 迁移：列重命名 + 值映射 + 新旧索引切换。
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'relation'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('cluster_decisions') WHERE "name" = 'verdict'`)).toBe("0");
      expect(runSqlite(dbPath, `SELECT "relation" FROM "cluster_decisions" WHERE "id" = 'decision-legacy'`)).toBe("unrelated");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name = 'cluster_decisions_relation_expiresAt_idx'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name = 'cluster_decisions_verdict_expiresAt_idx'`)).toBe("0");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "event_briefing_configs" WHERE "id" = 'briefing-config-legacy'`)).toBe("1");
      expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "source_groups" WHERE "id" = 'group-legacy'`)).toBe("1");
    }
  }, 60_000);

  it("serializes concurrent setup runs with a lock", { timeout: 30000 }, async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-lock-"));
    const dbPath = path.join(tempDir, "concurrent.db");
    const root = process.cwd();

    tempDirs.push(tempDir);

    const runSetup = (holdMs: number) =>
      new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn("node", ["scripts/setup-sqlite.mjs", dbPath], {
          cwd: root,
          env: {
            ...process.env,
            SQLITE_SETUP_LOCK_HOLD_MS: String(holdMs),
            SQLITE_SETUP_LOCK_TIMEOUT_MS: "10000",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });

        let stderr = "";

        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
      });

    const firstRun = runSetup(400);
    const secondRun = runSetup(0);
    const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);

    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(firstResult.stderr).not.toContain("Error");
    expect(secondResult.stderr).not.toContain("Error");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'model_api_configs'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'prompt_configs'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('prompt_configs') WHERE "name" = 'templateJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('prompt_configs') WHERE "name" = 'userPrompt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'aggregation_split_links'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'sourceConcurrency'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'fullTextFetchThreshold'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'aggregationSplitMaxEvents'`)).toBe("1");
    expect(runSqlite(dbPath, "SELECT COUNT(*) FROM pragma_index_list('daily_quality_candidates') WHERE name LIKE 'daily_quality_candidates_qualityId_%'")).toBe("3");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'dailyReportPlanningBatchSize'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'dailyReportRecentTopicLookbackDays'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT dflt_value FROM pragma_table_info('task_schedules') WHERE name = 'dailyReportRecentTopicLookbackDays'`)).toBe("7");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('task_schedules') WHERE "name" = 'dailyReportMaxRetries'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('background_task_runs') WHERE "name" = 'fullTextFetchedCount'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('background_task_runs') WHERE "name" = 'aiCallBreakdownJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('background_task_runs') WHERE "name" = 'stageTimingsJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('background_task_runs') WHERE "name" = 'taskTimelineJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('background_task_runs') WHERE "name" = 'pipelineCheckpointJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('prompt_configs') WHERE "name" = 'templateMigrationAuditJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'content_extraction_configs'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'entity_aliases'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'entity_suggestion_candidates'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'header_links'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'cluster_merge_clean_pair_candidates'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'cluster_decisions'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'cluster_constraints'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('source_groups') WHERE "name" = 'sortOrder'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'summaryStatus'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'analysisStatus'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'publishedAtKnown'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_report_sources') WHERE "name" = 'sourceCapturedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_report_sources') WHERE "name" = 'sourcePublishedAtKnown'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_report_revision_sources') WHERE "name" = 'sourceCapturedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_report_revision_sources') WHERE "name" = 'sourcePublishedAtKnown'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'manualClusterAssignedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'understandingInputHash'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('items') WHERE "name" = 'understandingVersion'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_reports') WHERE "name" = 'candidateSnapshot'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('daily_reports') WHERE "name" = 'currentRevisionId'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'daily_report_revisions'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'daily_report_revision_sources'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'daily_report_operation_locks'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_foreign_key_list('daily_report_revisions') WHERE "table" = 'daily_report_revisions' AND "from" = 'restoredFromRevisionId' AND "to" = 'id'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('sources') WHERE "name" = 'healthStatus'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'displayItemCount'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'displaySourceCount'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'displayAverageScore'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'displayQualityScore'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'displayRecommendScore'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('event_briefing_configs') WHERE "name" = 'minRankScore'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('event_briefing_configs') WHERE "name" = 'minAttentionScore'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('event_briefing_configs') WHERE "name" = 'includeSingleItems'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'earliestCreatedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'latestCreatedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'dominantGroupId'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'feedSearchText'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'feedEntitiesJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'feedStatsUpdatedAt'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'eventFingerprint'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('content_clusters') WHERE "name" = 'eventBucket'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'sources_enabled_healthStatus_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'items_status_moderationStatus_updatedAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'items_publishedAtKnown_publishedAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'items_publishedAtKnown_createdAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'content_clusters_status_latestCreatedAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'content_clusters_status_earliestCreatedAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'content_clusters_status_displayQualityScore_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'content_clusters_dominantGroupId_status_latestCreatedAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'cluster_merge_clean_pair_candidates_pairKey_key'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'cluster_merge_clean_pair_candidates_expiresAt_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'cluster_decisions_kind_pairKey_inputHash_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'cluster_constraints_kind_scope_pairKey_key'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'entity_aliases_aliasNormalized_key'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'entity_suggestion_candidates_status_confidence_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'entity_suggestion_candidates_status_affectedItemCount_idx'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'index' AND "name" = 'header_links_enabled_sortOrder_idx'`)).toBe("1");
    expect(runSqlite(dbPath, "PRAGMA journal_mode")).toBe("wal");
  });

  it("adds templateJson to existing prompt config tables without dropping rows", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-upgrade-"));
    const dbPath = path.join(tempDir, "upgrade.db");

    tempDirs.push(tempDir);

    runSqlite(
      dbPath,
      `
      CREATE TABLE "prompt_configs" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "type" TEXT NOT NULL,
        "prompt" TEXT NOT NULL,
        "systemPrompt" TEXT,
        "temperature" REAL,
        "maxTokens" INTEGER,
        "topP" REAL,
        "modelApiConfigId" TEXT,
        "isEnabled" BOOLEAN NOT NULL DEFAULT true,
        "isDefault" BOOLEAN NOT NULL DEFAULT false,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      );
      INSERT INTO "prompt_configs" (
        "id", "name", "type", "prompt", "systemPrompt", "isEnabled", "isDefault", "updatedAt"
      ) VALUES (
        'prompt-old', '旧日报提示词', 'daily_report', '模板', '系统提示词', true, true, CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('prompt_configs') WHERE "name" = 'templateJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT "userPrompt" FROM "prompt_configs" WHERE "id" = 'prompt-old'`)).toBe("模板");
    expect(runSqlite(dbPath, `SELECT "name" FROM "prompt_configs" WHERE "id" = 'prompt-old'`)).toBe("旧日报提示词");
  }, 15_000);

  it("adds publishedAtKnown to an existing items table without dropping item data", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-published-at-upgrade-"));
    const dbPath = path.join(tempDir, "published-at-upgrade.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;
      DROP INDEX "items_publishedAtKnown_publishedAt_idx";
      DROP INDEX "items_publishedAtKnown_createdAt_idx";
      ALTER TABLE "items" DROP COLUMN "interestFilterJson";
      ALTER TABLE "items" DROP COLUMN "publishedAtKnown";
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "updatedAt"
      ) VALUES (
        'source-published-at-upgrade', 'Upgrade Source', 'https://upgrade.example.com/published-at.xml',
        'https://upgrade.example.com', CURRENT_TIMESTAMP
      );
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle", "publishedAt",
        "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES (
        'item-published-at-upgrade', 'source-published-at-upgrade', 'https://upgrade.example.com/published-at',
        'https://upgrade.example.com/published-at', 'published-at-upgrade-hash', 'Existing item', CURRENT_TIMESTAMP,
        'processed', 'allowed', 50, 'existing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT "originalTitle" FROM "items" WHERE "id" = 'item-published-at-upgrade'`)).toBe("Existing item");
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath]);
    expect(runSqlite(dbPath, `SELECT "interestFilterJson" IS NULL FROM "items" WHERE "id" = 'item-published-at-upgrade'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT "publishedAtKnown" FROM "items" WHERE "id" = 'item-published-at-upgrade'`)).toBe("1");
  }, 30_000);

  it("keeps items data and FTS sync when setup runs against an existing volume", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-understanding-upgrade-"));
    const dbPath = path.join(tempDir, "understanding-upgrade.db");

    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled", "aggregationDetectionEnabled", "updatedAt"
      ) VALUES (
        'source-understanding-upgrade', 'Upgrade Source', 'https://upgrade.example.com/feed.xml', 'https://upgrade.example.com',
        true, true, true, false, CURRENT_TIMESTAMP
      );
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle", "publishedAt",
        "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES (
        'item-understanding-upgrade', 'source-understanding-upgrade', 'https://upgrade.example.com/item',
        'https://upgrade.example.com/item', 'item-understanding-upgrade', 'Existing item', CURRENT_TIMESTAMP,
        'processed', 'allowed', 50, 'existing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT "originalTitle" FROM "items" WHERE "id" = 'item-understanding-upgrade'`)).toBe("Existing item");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'trigger' AND "name" LIKE 'items_fts_%'`)).toBe("3");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "items_fts" WHERE "rowid" = (SELECT "rowid" FROM "items" WHERE "id" = 'item-understanding-upgrade')`)).toBe("1");
  }, 20_000);

  it.each(["legacy", "missing", "stale"])("repairs %s FTS definitions and preserves external-content sync", variant => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-fts-repair-"));
    const dbPath = path.join(tempDir, "fts-repair.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    // 模拟存量卷的失步状态：触发器丢失 + 触发器缺位期间新增的条目没有进索引
    runSqlite(dbPath, `
      DROP TRIGGER "items_fts_ai";
      DROP TRIGGER "items_fts_au";
      DROP TRIGGER "items_fts_ad";
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled", "aggregationDetectionEnabled", "updatedAt"
      ) VALUES (
        'source-fts-repair', 'Repair Source', 'https://repair.example.com/feed.xml', 'https://repair.example.com',
        true, true, true, false, CURRENT_TIMESTAMP
      );
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle", "publishedAt",
        "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES (
        'item-fts-repair', 'source-fts-repair', 'https://repair.example.com/item',
        'https://repair.example.com/item', 'item-fts-repair', 'QuantumLeap Release', CURRENT_TIMESTAMP,
        'processed', 'allowed', 50, 'existing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      ${variant === "legacy" ? `
        DROP TABLE items_fts;
        CREATE VIRTUAL TABLE items_fts USING fts5(originalTitle, translatedTitle, author, rssExcerpt,
          rssContent, fullText, summaryText, tokenize='trigram');
        INSERT INTO items_fts(rowid,originalTitle) SELECT rowid,originalTitle FROM items;
      ` : variant === "stale" ? `
        CREATE TRIGGER items_fts_ai AFTER INSERT ON items BEGIN SELECT 1; END;
        CREATE TRIGGER items_fts_au AFTER UPDATE ON items BEGIN SELECT 1; END;
        CREATE TRIGGER items_fts_ad AFTER DELETE ON items BEGIN SELECT 1; END;
      ` : ""}
    `);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'trigger' AND "name" LIKE 'items_fts_%'`)).toBe("3");
    const matches = (word: string) => runSqlite(dbPath, `SELECT count(*) FROM items_fts WHERE items_fts MATCH '${word}'`);
    expect(matches("QuantumLeap")).toBe("1");
    expect(runSqlite(dbPath, "SELECT count(*) FROM sqlite_master WHERE name='items_fts_content'")).toBe("0");
    runSqlite(dbPath, "INSERT INTO items_fts(items_fts,rank) VALUES('automerge',7)");
    const version = runSqlite(dbPath, "SELECT hex(block) FROM items_fts_data WHERE id=10");
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath]);
    expect(runSqlite(dbPath, "SELECT v FROM items_fts_config WHERE k='automerge'")).toBe("7");
    expect(runSqlite(dbPath, "SELECT hex(block) FROM items_fts_data WHERE id=10")).toBe(version);
    runSqlite(dbPath, `UPDATE items SET originalTitle='ChangedTitle', fullText='BodyOnlyToken', rowid=500 WHERE id='item-fts-repair'`);
    expect(matches("QuantumLeap")).toBe("0");
    expect(matches("BodyOnlyToken")).toBe("1");
    runSqlite(dbPath, `
      UPDATE items SET fullText=NULL WHERE id='item-fts-repair';
      VACUUM;
      INSERT INTO items_fts(items_fts) VALUES('rebuild');
      INSERT INTO items_fts(items_fts,rank) VALUES('integrity-check',1);
    `);
    expect(matches("BodyOnlyToken")).toBe("0");
    expect(matches("ChangedTitle")).toBe("1");
    runSqlite(dbPath, "DELETE FROM items WHERE id='item-fts-repair'");
    expect(matches("ChangedTitle")).toBe("0");
  }, 20_000);

  it("does not rerun cluster feed stats backfill or earliestCreatedAt backfill after clusters have been initialized", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-cluster-backfill-"));
    const dbPath = path.join(tempDir, "cluster-backfill.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;

      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled", "aggregationDetectionEnabled", "updatedAt"
      ) VALUES (
        'source-backfilled', 'Backfilled Source', 'https://backfilled.example.com/feed.xml', 'https://backfilled.example.com',
        true, true, true, false, CURRENT_TIMESTAMP
      );

      INSERT INTO "content_clusters" (
        "id", "kind", "title", "summary", "score", "itemCount", "latestPublishedAt", "status", "fingerprint",
        "displayItemCount", "displaySourceCount", "displayAverageScore", "displayQualityScore", "earliestCreatedAt", "latestCreatedAt",
        "feedSearchText", "feedEntitiesJson", "feedStatsUpdatedAt", "updatedAt"
      ) VALUES (
        'cluster-backfilled', 'topic', 'Backfilled Cluster', 'Backfilled summary', 50, 1, '2026-04-10T10:00:00.000Z', 'active', 'cluster-backfilled',
        7, 3, 88, 91, NULL, '2026-04-10T10:05:00.000Z', 'precomputed text', '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );

      INSERT INTO "items" (
        "id", "sourceId", "clusterId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle",
        "publishedAt", "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES (
        'item-backfilled', 'source-backfilled', 'cluster-backfilled', 'https://backfilled.example.com/item',
        'https://backfilled.example.com/item', 'item-backfilled', 'Backfilled Item',
        '2026-04-10T10:00:00.000Z', 'processed', 'allowed', 50, 'ok', 'en', '2026-04-10T10:05:00.000Z', CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT "displayItemCount" FROM "content_clusters" WHERE id = 'cluster-backfilled'`)).toBe("7");
    // displayAverageScore=88 ≠ displayQualityScore=91：重跑 setup 不得把质量分 v4 的
    // 持久化精选分覆盖回平均分（旧行为会在容器每次重启时清掉校准值）。
    expect(runSqlite(dbPath, `SELECT "displayQualityScore" FROM "content_clusters" WHERE id = 'cluster-backfilled'`)).toBe("91");
    expect(runSqlite(dbPath, `SELECT COALESCE("earliestCreatedAt", '') FROM "content_clusters" WHERE id = 'cluster-backfilled'`)).toBe("");
  }, 20_000);

  it("repairs stale cluster feed stats when a newer visible item exists after initialization", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-cluster-stale-backfill-"));
    const dbPath = path.join(tempDir, "cluster-stale-backfill.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;

      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled", "aggregationDetectionEnabled", "updatedAt"
      ) VALUES (
        'source-stale-backfilled', 'Stale Backfilled Source', 'https://stale-backfilled.example.com/feed.xml', 'https://stale-backfilled.example.com',
        true, true, true, false, CURRENT_TIMESTAMP
      );

      INSERT INTO "content_clusters" (
        "id", "kind", "title", "summary", "score", "itemCount", "latestPublishedAt", "status", "fingerprint",
        "displayItemCount", "displaySourceCount", "displayAverageScore", "displayQualityScore", "earliestCreatedAt", "latestCreatedAt",
        "feedSearchText", "feedEntitiesJson", "feedStatsUpdatedAt", "updatedAt"
      ) VALUES (
        'cluster-stale-backfilled', 'topic', 'Stale Backfilled Cluster', 'Stale backfilled summary', 50, 1, '2026-04-10T10:00:00.000Z', 'active', 'cluster-stale-backfilled',
        1, 1, 50, 50, '2026-04-10T10:05:00.000Z', '2026-04-10T10:05:00.000Z', 'stale text', '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );

      INSERT INTO "items" (
        "id", "sourceId", "clusterId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle",
        "publishedAt", "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES
      (
        'item-stale-old', 'source-stale-backfilled', 'cluster-stale-backfilled', 'https://stale-backfilled.example.com/old',
        'https://stale-backfilled.example.com/old', 'item-stale-old', 'Stale Old Item',
        '2026-04-10T10:00:00.000Z', 'processed', 'allowed', 50, 'ok', 'en', '2026-04-10T10:05:00.000Z', CURRENT_TIMESTAMP
      ),
      (
        'item-stale-new', 'source-stale-backfilled', 'cluster-stale-backfilled', 'https://stale-backfilled.example.com/new',
        'https://stale-backfilled.example.com/new', 'item-stale-new', 'Stale New Item',
        '2026-04-11T10:00:00.000Z', 'processed', 'allowed', 90, 'ok', 'en', '2026-04-11T10:05:00.000Z', CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT "displayItemCount" FROM "content_clusters" WHERE id = 'cluster-stale-backfilled'`)).toBe("2");
    expect(runSqlite(dbPath, `SELECT "displayQualityScore" FROM "content_clusters" WHERE id = 'cluster-stale-backfilled'`)).toBe("70");
    expect(runSqlite(dbPath, `SELECT "latestCreatedAt" FROM "content_clusters" WHERE id = 'cluster-stale-backfilled'`)).toBe("2026-04-11T10:05:00.000Z");
  }, 30_000);

  it("backfills the latest 500 historical item entities once during the entity upgrade", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-entity-backfill-"));
    const dbPath = path.join(tempDir, "entity-backfill.db");

    tempDirs.push(tempDir);

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    const itemValues = Array.from({ length: 501 }, (_, index) => {
      const itemId = `item-entity-backfill-${String(index).padStart(3, "0")}`;
      const timestamp = new Date(Date.UTC(2026, 0, 1 + index)).toISOString();
      return `(
        '${itemId}', 'source-entity-backfill', 'cluster-entity-backfill', 'https://entity-backfill.example.com/${itemId}',
        'https://entity-backfill.example.com/${itemId}', '${itemId}', 'Entity Backfill Item ${index}', '${timestamp}',
        'processed', 'allowed', 50, 'ok', 'en', 'Entity ${index}', NULL, '${timestamp}', '${timestamp}'
      )`;
    }).join(",\n");

    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;

      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "aiParsingEnabled", "aggregationEnabled", "aggregationDetectionEnabled", "updatedAt"
      ) VALUES (
        'source-entity-backfill', 'Entity Backfill Source', 'https://entity-backfill.example.com/feed.xml', 'https://entity-backfill.example.com',
        true, true, true, false, CURRENT_TIMESTAMP
      );

      INSERT INTO "content_clusters" (
        "id", "kind", "title", "summary", "score", "itemCount", "latestPublishedAt", "status", "fingerprint",
        "feedEntitiesJson", "updatedAt"
      ) VALUES (
        'cluster-entity-backfill', 'topic', 'Entity Backfill Cluster', 'Entity backfill summary', 50, 1, CURRENT_TIMESTAMP, 'active', 'cluster-entity-backfill',
        '[]', CURRENT_TIMESTAMP
      );

      INSERT INTO "items" (
        "id", "sourceId", "clusterId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle",
        "publishedAt", "status", "moderationStatus", "qualityScore", "qualityRationale", "language",
        "eventSubject", "eventObject", "createdAt", "updatedAt"
      ) VALUES ${itemValues};

      PRAGMA foreign_keys=OFF;
      DROP TABLE "item_entities";
      DROP TABLE "entity_suggestion_candidates";
      DROP TABLE "entity_suggestion_decisions";
      DROP TABLE "entity_aliases";
      DROP TABLE "entities";
      PRAGMA foreign_keys=ON;
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "entities"`)).toBe("500");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "item_entities"`)).toBe("500");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "item_entities" WHERE "itemId" = 'item-entity-backfill-500'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "item_entities" WHERE "itemId" = 'item-entity-backfill-000'`)).toBe("0");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "entities" WHERE "normalized" = 'entity 500'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT "feedEntitiesJson" FROM "content_clusters" WHERE "id" = 'cluster-entity-backfill'`)).toContain("Entity 500");

    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle",
        "publishedAt", "status", "moderationStatus", "qualityScore", "qualityRationale", "language",
        "eventSubject", "createdAt", "updatedAt"
      ) VALUES (
        'item-entity-backfill-later', 'source-entity-backfill', 'https://entity-backfill.example.com/later',
        'https://entity-backfill.example.com/later', 'item-entity-backfill-later', 'Later Item', CURRENT_TIMESTAMP,
        'processed', 'allowed', 50, 'ok', 'en', 'Later Entity', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "item_entities" WHERE "itemId" = 'item-entity-backfill-later'`)).toBe("0");
  }, 30_000);

  it("adds AI request audit tables to an existing volume without dropping rows, idempotently", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-ai-audit-upgrade-"));
    const dbPath = path.join(tempDir, "ai-audit-upgrade.db");

    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    runSqlite(
      dbPath,
      `
      PRAGMA trusted_schema = ON;
      DROP TABLE "ai_request_receipts";
      DROP TABLE "ai_request_budget_days";
      DROP TABLE "ai_requests_configs";
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "updatedAt"
      ) VALUES (
        'source-ai-audit-upgrade', 'Upgrade Source', 'https://upgrade.example.com/ai-audit.xml',
        'https://upgrade.example.com', CURRENT_TIMESTAMP
      );
      INSERT INTO "items" (
        "id", "sourceId", "originalUrl", "canonicalUrl", "urlHash", "originalTitle", "publishedAt",
        "status", "moderationStatus", "qualityScore", "qualityRationale", "language", "createdAt", "updatedAt"
      ) VALUES (
        'item-ai-audit-upgrade', 'source-ai-audit-upgrade', 'https://upgrade.example.com/ai-audit',
        'https://upgrade.example.com/ai-audit', 'ai-audit-hash', 'Existing item', CURRENT_TIMESTAMP,
        'processed', 'allowed', 50, 'existing', 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      `,
    );

    // 首次升级：新表补齐，存量行保留。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('ai_requests_configs','ai_request_budget_days','ai_request_receipts')`)).toBe("3");
    expect(runSqlite(dbPath, `SELECT "originalTitle" FROM "items" WHERE "id" = 'item-ai-audit-upgrade'`)).toBe("Existing item");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('ai_request_receipts') WHERE "name" = 'parseDiagnosticJson'`)).toBe("1");
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('ai_requests_configs') WHERE "name" = 'dailyChatRequestLimit'`)).toBe("1");

    // 幂等回放：再次执行不破坏数据。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM "items" WHERE "id" = 'item-ai-audit-upgrade'`)).toBe("1");
  }, 30_000);

  it("adds sources.weight and sources.isPrimary columns idempotently on legacy volumes", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-source-weight-upgrade-"));
    const dbPath = path.join(tempDir, "source-weight-upgrade.db");

    tempDirs.push(tempDir);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    // 模拟升级前旧卷：sources 表不含 weight 与 isPrimary 列，且已有存量信源记录。
    runSqlite(
      dbPath,
      `
      ALTER TABLE "sources" DROP COLUMN "weight";
      ALTER TABLE "sources" DROP COLUMN "isPrimary";
      INSERT INTO "sources" (
        "id", "name", "rssUrl", "siteUrl", "enabled", "createdAt", "updatedAt"
      ) VALUES (
        'source-weight-legacy', 'Legacy Source', 'https://legacy-weight.example.com/feed.xml',
        'https://legacy-weight.example.com', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );
      `,
    );

    // 第一次升级：补齐列并赋予中性默认值（weight=100, isPrimary=0）。
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(dbPath, `SELECT COUNT(*) FROM pragma_table_info('sources') WHERE "name" IN ('weight', 'isPrimary')`)).toBe("2");
    expect(runSqlite(dbPath, `SELECT "weight" || '|' || "isPrimary" FROM "sources" WHERE "id" = 'source-weight-legacy'`)).toBe("100|0");

    // 管理员修改权重与一手源标记后再次升级：幂等且保留自定义值。
    runSqlite(dbPath, `UPDATE "sources" SET "weight" = 180, "isPrimary" = 1 WHERE "id" = 'source-weight-legacy';`);
    execFileSync("node", ["scripts/setup-sqlite.mjs", dbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(dbPath, `SELECT "weight" || '|' || "isPrimary" FROM "sources" WHERE "id" = 'source-weight-legacy'`)).toBe("180|1");
  }, 30_000);

  it("initializes and idempotently upgrades service_access_tokens with physical-sort indexes", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "infinitum-sqlite-service-tokens-"));
    const freshDbPath = path.join(tempDir, "fresh-tokens.db");
    const legacyDbPath = path.join(tempDir, "legacy-tokens.db");
    tempDirs.push(tempDir);

    // 1. Fresh DB initialization
    execFileSync("node", ["scripts/setup-sqlite.mjs", freshDbPath, "--reset"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(freshDbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = 'service_access_tokens'`)).toBe("1");
    expect(
      runSqlite(
        freshDbPath,
        `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name IN (
          'service_access_tokens_tokenHash_key',
          'service_access_tokens_caller_createdAt_id_idx',
          'service_access_tokens_revokedAt_createdAt_id_idx',
          'service_access_tokens_revokedAt_expiresAt_id_idx',
          'service_access_tokens_revokedAt_lastUsedAt_id_idx',
          'service_access_tokens_revokedAt_expiresAt_createdAt_id_idx',
          'service_access_tokens_createdAt_id_idx',
          'service_access_tokens_expiresAt_id_idx',
          'service_access_tokens_lastUsedAt_id_idx'
        )`,
      ),
    ).toBe("9");

    const freshSortPlan = runSqlite(
      freshDbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "createdAt" FROM "service_access_tokens" WHERE "revokedAt" IS NULL ORDER BY "createdAt" DESC, "id" DESC LIMIT 20 OFFSET 0;`,
    );
    expect(freshSortPlan).toContain("service_access_tokens_revokedAt_createdAt_id_idx");
    expect(freshSortPlan).not.toContain("TEMP B-TREE");

    // 2. Legacy DB without service_access_tokens table + existing business data
    execFileSync("node", ["scripts/setup-sqlite.mjs", legacyDbPath, "--reset"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    runSqlite(
      legacyDbPath,
      `
      DROP TABLE "service_access_tokens";
      INSERT INTO "sources" ("id", "name", "rssUrl", "siteUrl", "enabled", "createdAt", "updatedAt")
        VALUES ('source-token-upgrade', 'Keep Source', 'https://keep.example.com/feed.xml', 'https://keep.example.com', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `,
    );
    expect(runSqlite(legacyDbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = 'service_access_tokens'`)).toBe("0");

    // First upgrade creates table and all 5 indexes while preserving existing data
    execFileSync("node", ["scripts/setup-sqlite.mjs", legacyDbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(legacyDbPath, `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'table' AND name = 'service_access_tokens'`)).toBe("1");
    expect(
      runSqlite(
        legacyDbPath,
        `SELECT COUNT(*) FROM "sqlite_master" WHERE type = 'index' AND name IN (
          'service_access_tokens_tokenHash_key',
          'service_access_tokens_caller_createdAt_id_idx',
          'service_access_tokens_revokedAt_createdAt_id_idx',
          'service_access_tokens_revokedAt_expiresAt_id_idx',
          'service_access_tokens_revokedAt_lastUsedAt_id_idx',
          'service_access_tokens_revokedAt_expiresAt_createdAt_id_idx',
          'service_access_tokens_createdAt_id_idx',
          'service_access_tokens_expiresAt_id_idx',
          'service_access_tokens_lastUsedAt_id_idx'
        )`,
      ),
    ).toBe("9");
    expect(runSqlite(legacyDbPath, `SELECT "name" FROM "sources" WHERE "id" = 'source-token-upgrade'`)).toBe("Keep Source");

    // Insert synthetic token rows and verify re-entrant upgrade keeps rows and avoids TEMP B-TREE
    runSqlite(
      legacyDbPath,
      `
      INSERT INTO "service_access_tokens" ("id", "caller", "name", "tokenPrefix", "tokenHash", "scopesJson", "createdAt", "updatedAt")
      VALUES
        ('tok-1', 'synthetic-bot', 'Token 1', 'inf_pat_aaaa...1111', 'hash-1', '["news:read"]', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z'),
        ('tok-2', 'synthetic-bot', 'Token 2', 'inf_pat_bbbb...2222', 'hash-2', '["daily:read"]', '2026-06-02T00:00:00.000Z', '2026-06-02T00:00:00.000Z');
      `,
    );

    execFileSync("node", ["scripts/setup-sqlite.mjs", legacyDbPath], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(runSqlite(legacyDbPath, `SELECT COUNT(*) FROM "service_access_tokens"`)).toBe("2");
    expect(runSqlite(legacyDbPath, `SELECT "caller" || '|' || "scopesJson" FROM "service_access_tokens" WHERE "id" = 'tok-1'`)).toBe('synthetic-bot|["news:read"]');

    const upgradedSortPlan = runSqlite(
      legacyDbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "createdAt" FROM "service_access_tokens" WHERE "revokedAt" IS NULL ORDER BY "createdAt" DESC, "id" DESC LIMIT 20 OFFSET 0;`,
    );
    expect(upgradedSortPlan).toContain("service_access_tokens_revokedAt_createdAt_id_idx");
    expect(upgradedSortPlan).not.toContain("TEMP B-TREE");

    const expiresSortPlan = runSqlite(
      legacyDbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "expiresAt" FROM "service_access_tokens" WHERE "revokedAt" IS NULL ORDER BY "expiresAt" ASC, "id" ASC LIMIT 20 OFFSET 0;`,
    );
    expect(expiresSortPlan).toContain("service_access_tokens_revokedAt_expiresAt_id_idx");
    expect(expiresSortPlan).not.toContain("TEMP B-TREE");

    const lastUsedSortPlan = runSqlite(
      legacyDbPath,
      `EXPLAIN QUERY PLAN SELECT "id", "lastUsedAt" FROM "service_access_tokens" WHERE "revokedAt" IS NULL ORDER BY "lastUsedAt" DESC, "id" DESC LIMIT 20 OFFSET 0;`,
    );
    expect(lastUsedSortPlan).toContain("service_access_tokens_revokedAt_lastUsedAt_id_idx");
    expect(lastUsedSortPlan).not.toContain("TEMP B-TREE");
  }, 30_000);

});

describe("offline item_filter rollback", () => {
  function fixture() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "infinitum rollback-"));
    tempDirs.push(dir);
    const input = path.join(dir, "input.db");
    runSqlite(input, `BEGIN;
${readFileSync("prisma/schema.sql", "utf8")}
COMMIT;`);
    runSqlite(input, `
      INSERT INTO model_api_configs(id,name,baseUrl,modelName,updatedAt)
        VALUES ('m','model','https://fixture.invalid','fixture',123);
      INSERT INTO prompt_configs(id,name,type,prompt,updatedAt)
        VALUES ('keep','existing','cluster_summary','kept',123);
    `);
    return { input, parked: path.join(dir, "park.db"), output: path.join(dir, "out.db") };
  }

  function convert(mode: string, from: string, to: string) {
    return execFileSync(process.execPath, ["scripts/rollback-item-filter.mjs", mode, from, to],
      { encoding: "utf8", stdio: "pipe" }).trim();
  }

  function addFilter(db: string, id: string, enabled: number, selected: number) {
    runSqlite(db, `
      INSERT INTO prompt_configs (id,name,type,prompt,userPrompt,systemPrompt,templateJson,
        temperature,maxTokens,topP,modelApiConfigId,isEnabled,isDefault,templateMigrationAuditJson,updatedAt)
      VALUES ('${id}','${id}','item_filter','秘密''文本'||char(10),'用户','系统','{}',
        0.3,512,0.8,'m',${enabled},${selected},'[]',1700000000000);
    `);
  }

  it.each([[], [0], [1], [1, 0, 1]].map(flags => ({ flags })))("round trips $flags", ({ flags }) => {
    const { input, parked, output } = fixture();
    flags.forEach((flag, i) => addFilter(input, String(i), flag, Number(i === 0)));
    const query = "SELECT * FROM prompt_configs ORDER BY id";
    const before = runSqlite(input, query);
    expect(convert("park", input, parked)).toBe(`park ok item_filter=${flags.length}`);
    expect(runSqlite(input, query)).toBe(before);
    expect(runSqlite(parked, "SELECT id FROM prompt_configs")).toBe("keep");
    runSqlite(parked, "UPDATE prompt_configs SET prompt='delta' WHERE id='keep'");
    convert("park", parked, parked + ".again");
    expect(convert("restore", parked + ".again", output)).toBe(`restore ok item_filter=${flags.length}`);
    expect(runSqlite(output, query)).toBe(before.replace("kept", "delta"));
    expect(runSqlite(output, "PRAGMA integrity_check; PRAGMA foreign_key_check")).toBe("ok");
    expect(() => convert("park", input, output)).toThrow(/output-exists/);
    expect(runSqlite(output, query)).toBe(before.replace("kept", "delta"));
  });

  it.each([
    ["UPDATE prompt_configs SET type='future'", "unknown-type"],
    ["UPDATE prompt_configs SET id='f'", "id-conflict"],
    ["UPDATE model_api_configs SET name='changed'", "archive-or-model"],
    ["DELETE FROM model_api_configs", "archive-or-model"],
    ["DELETE FROM infinitum_item_filter_v1", "archive-or-model"],
    ["UPDATE infinitum_item_filter_v1 SET prompt='changed'", "archive-or-model"],
    ["DROP TABLE infinitum_item_filter_manifest_v1", "partial-archive"],
    ["UPDATE prompt_configs SET type='item_filter'", "active-conflict"],
  ])("refuses %s without publishing", (sql, reason) => {
    const { input, parked, output } = fixture();
    addFilter(input, "f", 0, 1);
    convert("park", input, parked);
    runSqlite(parked, sql);
    expect(() => convert("restore", parked, output)).toThrow(reason);
    expect(existsSync(output)).toBe(false);
  });

  it("rejects ambiguous defaults before parking", () => {
    const { input, parked } = fixture();
    addFilter(input, "f", 1, 1);
    addFilter(input, "g", 0, 1);
    expect(() => convert("park", input, parked)).toThrow(/multiple-defaults/);
    expect(existsSync(parked)).toBe(false);
  });

  it("captures committed WAL frames and excludes an unfinished write", () => {
    const { input, parked, output } = fixture();
    const db = new DatabaseSync(input);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      addFilter(input, "wal", 1, 1);
      db.exec("BEGIN; UPDATE prompt_configs SET prompt='uncommitted'");
      convert("park", input, parked);
      convert("restore", parked, output);
      expect(runSqlite(output, "SELECT id FROM prompt_configs ORDER BY id")).toBe("keep\nwal");
      expect(runSqlite(output, "SELECT prompt FROM prompt_configs WHERE id='keep'")).toBe("kept");
    } finally {
      db.close();
    }
  });
});
