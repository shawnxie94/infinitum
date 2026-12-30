import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const dbPathArg = args[0];
const shouldReset = args.includes("--reset");

if (!dbPathArg) {
  throw new Error("Usage: node scripts/setup-sqlite.mjs <db-path> [--reset]");
}

const root = process.cwd();
const dbPath = path.resolve(root, dbPathArg);
const dbDir = path.dirname(dbPath);
const lockPath = `${dbPath}.setup.lock`;
const lockTimeoutMs = Number.parseInt(process.env.SQLITE_SETUP_LOCK_TIMEOUT_MS || "300000", 10);
const staleLockMs = Number.parseInt(process.env.SQLITE_SETUP_STALE_LOCK_MS || "120000", 10);
const testHoldMs = Number.parseInt(process.env.SQLITE_SETUP_LOCK_HOLD_MS || "0", 10);
const sqliteBusyTimeoutMs = Number.parseInt(process.env.SQLITE_BUSY_TIMEOUT_MS || "10000", 10);
const entityBackfillLimit = 500;
const sleepBuffer = new SharedArrayBuffer(4);
const sleepView = new Int32Array(sleepBuffer);
const itemAdminClusterIndexName = "items_clusterId_status_moderationStatus_updatedAt_idx";

const sqliteRuntimePragmas = [
  "PRAGMA journal_mode = WAL;",
  `PRAGMA busy_timeout = ${sqliteBusyTimeoutMs};`,
  "PRAGMA synchronous = NORMAL;",
  "PRAGMA foreign_keys = ON;",
].join("\n");

function loadSchemaSql() {
  const prebuiltSchemaSqlPath = path.resolve(root, "prisma", "schema.sql");

  if (!existsSync(prebuiltSchemaSqlPath)) {
    throw new Error(`Missing SQLite schema snapshot at ${prebuiltSchemaSqlPath}; run npm run schema:generate first.`);
  }

  return readFileSync(prebuiltSchemaSqlPath, "utf8");
}

const pipelineIndexes = /^CREATE INDEX "(?:items_(?:sourceId_)?createdAt|items_(?:moderationStatus|aggregationParseStatus)_updatedAt|background_task_runs_startedAt|cluster_decisions_kind_createdAt)_idx".*;$/gm;

function makeSqliteSchemaIdempotent(sql) {
  return sql
    .replace(pipelineIndexes, "")
    .replace(/^CREATE INDEX "content_clusters_status_latestCreatedAt_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "content_clusters_status_earliestCreatedAt_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "content_clusters_status_displayQualityScore_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "content_clusters_dominantGroupId_status_latestCreatedAt_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "content_clusters_eventFingerprint_eventBucket_idx".*;\n?/gm, "")
    // These indexes depend on additive item columns. Create them only after
    // applyAdditiveSchemaUpgrades() ensures the columns exist on older volumes.
    .replace(/^CREATE INDEX "items_nextProcessingRetryAt_status_moderationStatus_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "items_aggregationParseStatus_nextProcessingRetryAt_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "items_publishedAtKnown_publishedAt_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "items_publishedAtKnown_createdAt_idx".*;\n?/gm, "")
    // currentRevisionId is additive for existing daily_reports tables. Create
    // its index after applyAdditiveSchemaUpgrades() so legacy volumes do not
    // fail before the column can be added.
    .replace(/^CREATE INDEX "daily_reports_currentRevisionId_idx".*;\n?/gm, "")
    .replace(/^CREATE INDEX "ai_request_receipts_(?:taskRunId_stepId_logicalCallSlot_status|responseExpiresAt)_idx".*;\n?/gm, "")
    .replace(/^CREATE TABLE /gm, "CREATE TABLE IF NOT EXISTS ")
    .replace(/^CREATE UNIQUE INDEX /gm, "CREATE UNIQUE INDEX IF NOT EXISTS ")
    .replace(/^CREATE INDEX /gm, "CREATE INDEX IF NOT EXISTS ");
}

function runSqlite(commandArgs, options = {}) {
  const { input, ...execOptions } = options;
  const sqliteInput = typeof input === "string"
    ? `PRAGMA busy_timeout = ${sqliteBusyTimeoutMs};\n${input}`
    : input;

  return execFileSync("sqlite3", commandArgs, {
    // All callers use this helper for DDL/pragmas; query helpers use a
    // separate function below. Suppress SQLite's echoed pragma values so
    // container startup logs remain actionable.
    stdio: ["pipe", "ignore", "inherit"],
    ...execOptions,
    input: sqliteInput,
  });
}

function tableExists(tableName) {
  const result = execFileSync(
    "sqlite3",
    [dbPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='${tableName}'`],
    {
      encoding: "utf8",
    },
  ).trim();

  return result === "1";
}

function indexStatsExist(indexName) {
  if (!tableExists("sqlite_stat1")) {
    return false;
  }

  const result = execFileSync(
    "sqlite3",
    [dbPath, `SELECT COUNT(*) FROM sqlite_stat1 WHERE idx = '${indexName}'`],
    {
      encoding: "utf8",
    },
  ).trim();

  return Number(result) > 0;
}

function applyRuntimeSqliteObjects() {
  if (!tableExists("items")) {
    return;
  }

  if (!indexStatsExist(itemAdminClusterIndexName)) {
    runSqlite([dbPath], {
      input: `ANALYZE "items";\n`,
    });
  }

  // 新索引补建后旧的 sqlite_stat1 不含其条目，SQLite 规划器会退回 TEMP B-TREE
  // 排序；按索引统计缺失触发 ANALYZE，只刷新统计元数据，不改业务数据。
  for (const [tableName, indexName] of [
    ["sources", "sources_updatedAt_id_idx"],
    ["source_groups", "source_groups_updatedAt_id_idx"],
    ["service_access_tokens", "service_access_tokens_createdAt_id_idx"],
    ["service_access_tokens", "service_access_tokens_expiresAt_id_idx"],
    ["service_access_tokens", "service_access_tokens_revokedAt_createdAt_id_idx"],
    ["service_access_tokens", "service_access_tokens_revokedAt_expiresAt_id_idx"],
    ["service_access_tokens", "service_access_tokens_revokedAt_lastUsedAt_id_idx"],
  ]) {
    if (tableExists(tableName) && !indexStatsExist(indexName)) {
      runSqlite([dbPath], {
        input: `ANALYZE "${tableName}";\n`,
      });
    }
  }

  if (!tableExists("items_fts")) {
    runSqlite([dbPath], {
      input: `
        CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
          originalTitle,
          translatedTitle,
          author,
          rssExcerpt,
          rssContent,
          fullText,
          summaryText,
          tokenize='trigram'
        );
        INSERT INTO items_fts(rowid, originalTitle, translatedTitle, author, rssExcerpt, rssContent, fullText, summaryText)
        SELECT rowid, originalTitle, COALESCE(translatedTitle, ''), COALESCE(author, ''), COALESCE(rssExcerpt, ''),
               COALESCE(rssContent, ''), COALESCE(fullText, ''), COALESCE(summaryText, '')
        FROM items;
      `,
    });
  }

  // 触发器与 FTS 表存在性解耦：存量卷可能只剩表而丢了触发器（历史重建遗留），
  // 缺失会让新条目静默脱离标题搜索索引，且只有首次建表路径能重建。
  // 补齐仅在触发器缺失时执行（O(N) 全扫）：触发器齐全时索引由触发器保证同步，
  // 避免每次容器启动都对全量 items 做失步扫描。
  const ftsTriggerCountBefore = querySqliteNumber(
    `SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('items_fts_ai','items_fts_au','items_fts_ad');`,
  );
  runSqlite([dbPath], {
    input: [
      `CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, originalTitle, translatedTitle, author, rssExcerpt, rssContent, fullText, summaryText)
        VALUES (new.rowid, COALESCE(new.originalTitle, ''), COALESCE(new.translatedTitle, ''), COALESCE(new.author, ''),
                COALESCE(new.rssExcerpt, ''), COALESCE(new.rssContent, ''), COALESCE(new.fullText, ''), COALESCE(new.summaryText, ''));
      END;`,
      `CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE ON items BEGIN
        UPDATE items_fts SET
          originalTitle = COALESCE(new.originalTitle, ''),
          translatedTitle = COALESCE(new.translatedTitle, ''),
          author = COALESCE(new.author, ''),
          rssExcerpt = COALESCE(new.rssExcerpt, ''),
          rssContent = COALESCE(new.rssContent, ''),
          fullText = COALESCE(new.fullText, ''),
          summaryText = COALESCE(new.summaryText, '')
        WHERE rowid = old.rowid;
      END;`,
      `CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
        DELETE FROM items_fts WHERE rowid = old.rowid;
      END;`,
    ].join("\n"),
  });

  if (ftsTriggerCountBefore < 3) {
    // 幂等补齐失步窗口内漏索引的条目（已有行不重写）
    runSqlite([dbPath], {
      input: `INSERT INTO items_fts(rowid, originalTitle, translatedTitle, author, rssExcerpt, rssContent, fullText, summaryText)
       SELECT rowid, originalTitle, COALESCE(translatedTitle, ''), COALESCE(author, ''), COALESCE(rssExcerpt, ''),
              COALESCE(rssContent, ''), COALESCE(fullText, ''), COALESCE(summaryText, '')
       FROM items
       WHERE rowid NOT IN (SELECT rowid FROM items_fts);`,
    });
  }
}

function tableColumnExists(tableName, columnName) {
  const escapedTableName = tableName.replace(/'/g, "''");
  const escapedColumnName = columnName.replace(/'/g, "''");
  const result = execFileSync(
    "sqlite3",
    [dbPath, `SELECT COUNT(*) FROM pragma_table_info('${escapedTableName}') WHERE name='${escapedColumnName}'`],
    {
      encoding: "utf8",
    },
  ).trim();

  return Number(result) > 0;
}

function addColumnIfMissing(tableName, columnName, definition) {
  if (!tableExists(tableName) || tableColumnExists(tableName, columnName)) {
    return false;
  }

  runSqlite([dbPath], {
    input: `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${definition};\n`,
  });
  return true;
}

function querySqliteNumber(sql) {
  const result = execFileSync("sqlite3", [dbPath, sql], {
    encoding: "utf8",
  }).trim();

  return Number(result || "0");
}

const processingWindowMigrationKey = "task_schedules_processing_window_days_v1";
const runtimeMigrationTable = "_runtime_schema_migrations";

function ensureRuntimeMigrationTable() {
  runSqlite([dbPath], {
    input: `CREATE TABLE IF NOT EXISTS "${runtimeMigrationTable}" (
      "key" TEXT NOT NULL PRIMARY KEY,
      "status" TEXT NOT NULL,
      "startedAt" TEXT NOT NULL,
      "completedAt" TEXT
    );\n`,
  });
}

function processingWindowMigrationStatus() {
  const escapedKey = processingWindowMigrationKey.replace(/'/g, "''");
  return execFileSync("sqlite3", [dbPath, `SELECT "status" FROM "${runtimeMigrationTable}" WHERE "key"='${escapedKey}'`], {
    encoding: "utf8",
  }).trim();
}

function scheduleDateAsEpochMilliseconds(column) {
  return `CASE WHEN typeof("${column}") IN ('integer', 'real') THEN CAST("${column}" AS INTEGER) WHEN julianday("${column}") IS NOT NULL THEN CAST(ROUND((julianday("${column}") - 2440587.5) * 86400000.0) AS INTEGER) END`;
}

function ceilDaysBetween(laterEpochMs, earlierEpochMs) {
  return `CAST((MAX(0, (${laterEpochMs}) - (${earlierEpochMs})) + 86400000 - 1) / 86400000 AS INTEGER)`;
}

/**
 * Persist intent before adding the column so a crash between ALTER TABLE and
 * backfill remains retryable. Also detect the previous epoch-ms failure mode
 * and invalid legacy values left at the new column's default 14.
 */
function prepareProcessingWindowMigration() {
  ensureRuntimeMigrationTable();
  if (!tableExists("task_schedules") || processingWindowMigrationStatus()) return;

  const escapedKey = processingWindowMigrationKey.replace(/'/g, "''");
  let pendingMode = null;
  if (!tableColumnExists("task_schedules", "processingWindowDays")) {
    pendingMode = "legacy_column_missing";
  } else if (tableColumnExists("task_schedules", "processingStartAt")) {
    // Recover the exact pre-marker failure state, but leave a user-selected
    // window alone when updatedAt confirms the legacy field was dual-written.
    const legacyEpochMs = scheduleDateAsEpochMilliseconds("processingStartAt");
    const updatedEpochMs = scheduleDateAsEpochMilliseconds("updatedAt");
    const hasUnconvertedEpoch = querySqliteNumber(`
      SELECT COUNT(*) FROM "task_schedules" s
      WHERE s."processingWindowDays" = 14
        AND typeof(s."processingStartAt") IN ('integer', 'real')
        AND NOT (
          ${updatedEpochMs} IS NOT NULL AND ${legacyEpochMs} IS NOT NULL
          AND ${ceilDaysBetween(updatedEpochMs, legacyEpochMs)} = s."processingWindowDays"
        )
    `) > 0;
    const hasInvalidLegacyDefault = querySqliteNumber(`
      SELECT COUNT(*) FROM "task_schedules"
      WHERE "processingWindowDays" = 14 AND "processingStartAt" IS NOT NULL
        AND typeof("processingStartAt") NOT IN ('integer', 'real')
        AND julianday("processingStartAt") IS NULL
    `) > 0;
    if (hasUnconvertedEpoch) pendingMode = "recover_epoch_default";
    else if (hasInvalidLegacyDefault) pendingMode = "recover_invalid_default";
  }

  if (pendingMode) {
    runSqlite([dbPath], {
      input: `INSERT OR IGNORE INTO "${runtimeMigrationTable}" ("key", "status", "startedAt") VALUES ('${escapedKey}', '${pendingMode}', '${new Date().toISOString()}');\n`,
    });
  }
}

function migrateProcessingWindowDays() {
  const status = processingWindowMigrationStatus();
  if (status !== "legacy_column_missing" && status !== "recover_epoch_default" && status !== "recover_invalid_default") return;

  const legacyEpochMs = scheduleDateAsEpochMilliseconds("processingStartAt");
  const referenceAtEpochMs = Date.now();
  const recoveryFilter = status === "recover_epoch_default"
    ? `WHERE "processingWindowDays" = 14 AND typeof("processingStartAt") IN ('integer', 'real')
       AND NOT (
         ${scheduleDateAsEpochMilliseconds("updatedAt")} IS NOT NULL AND ${legacyEpochMs} IS NOT NULL
         AND ${ceilDaysBetween(scheduleDateAsEpochMilliseconds("updatedAt"), legacyEpochMs)} = "processingWindowDays"
       )`
    : status === "recover_invalid_default"
      ? `WHERE "processingWindowDays" = 14 AND "processingStartAt" IS NOT NULL
         AND typeof("processingStartAt") NOT IN ('integer', 'real') AND julianday("processingStartAt") IS NULL`
      : "";

  runSqlite([dbPath], {
    input: `.bail on\nBEGIN IMMEDIATE;\nUPDATE "task_schedules" SET "processingWindowDays" = CASE
      WHEN "processingStartAt" IS NULL THEN 14
      WHEN ${legacyEpochMs} IS NULL THEN 14 -- Invalid legacy dates fall back to the documented default.
      ELSE MIN(3650, MAX(1, ${ceilDaysBetween(String(referenceAtEpochMs), legacyEpochMs)}))
    END ${recoveryFilter};
    UPDATE "${runtimeMigrationTable}" SET "status" = 'completed', "completedAt" = '${new Date().toISOString()}' WHERE "key" = '${processingWindowMigrationKey}';
    COMMIT;\n`,
  });
}

const clusterDecisionRelationMigrationKey = "cluster_decisions_verdict_to_relation_v1";

/**
 * verdict 三态 → relation 关系语义单字段。必须在 snapshot DDL 之前执行：
 * snapshot 会按新列名建索引，旧库缺 relation 列会直接失败。
 * 值映射与 LEGACY_VERDICT_TO_RELATION 保持一致（follow_up/synthesis 无旧值）。
 */
function migrateClusterDecisionVerdictToRelation() {
  ensureRuntimeMigrationTable();
  if (!tableExists("cluster_decisions")) return;
  if (tableColumnExists("cluster_decisions", "relation")) return;
  if (!tableColumnExists("cluster_decisions", "verdict")) return;

  const escapedKey = clusterDecisionRelationMigrationKey.replace(/'/g, "''");
  const completedAt = new Date().toISOString();
  runSqlite([dbPath], {
    input: `.bail on\nBEGIN IMMEDIATE;
ALTER TABLE "cluster_decisions" RENAME COLUMN "verdict" TO "relation";
UPDATE "cluster_decisions" SET "relation" = CASE "relation"
  WHEN 'approved' THEN 'same_event'
  WHEN 'ambiguous' THEN 'uncertain'
  WHEN 'declined' THEN 'unrelated'
  ELSE "relation" END;
DROP INDEX IF EXISTS "cluster_decisions_verdict_expiresAt_idx";
INSERT OR IGNORE INTO "${runtimeMigrationTable}" ("key", "status", "startedAt", "completedAt") VALUES ('${escapedKey}', 'completed', '${completedAt}', '${completedAt}');
COMMIT;\n`,
  });
}

function hasPendingClusterFeedStatsBackfill() {
  if (
    !tableExists("content_clusters") ||
    !tableExists("items") ||
    !tableExists("sources") ||
    !tableColumnExists("content_clusters", "latestCreatedAt") ||
    !tableColumnExists("content_clusters", "feedStatsUpdatedAt")
  ) {
    return false;
  }

  return querySqliteNumber(`
    SELECT COUNT(*)
    FROM (
      SELECT c.id
      FROM "content_clusters" c
      LEFT JOIN "items" i ON i."clusterId" = c.id
      LEFT JOIN "sources" s ON s.id = i."sourceId"
      WHERE c."feedStatsUpdatedAt" IS NULL
        OR (
          i.id IS NOT NULL
          AND i.status = 'processed'
          AND i."moderationStatus" IN ('allowed', 'restored')
          AND i."isAggregation" = false
          AND s.enabled = true
        )
      GROUP BY c.id, c."feedStatsUpdatedAt", c."latestCreatedAt"
      HAVING c."feedStatsUpdatedAt" IS NULL
        OR MAX(i."createdAt") > COALESCE(c."latestCreatedAt", 0)
    )
  `) > 0;
}

function applyClusterFeedStatsBackfill() {
  if (!tableExists("content_clusters") || !tableExists("items") || !tableExists("sources")) {
    return;
  }

  runSqlite([dbPath], {
    input: `
      DROP TABLE IF EXISTS "_cluster_feed_backfill_targets";
      CREATE TEMP TABLE "_cluster_feed_backfill_targets" AS
      SELECT c.id
      FROM "content_clusters" c
      LEFT JOIN "items" i ON i."clusterId" = c.id
      LEFT JOIN "sources" s ON s.id = i."sourceId"
      WHERE c."feedStatsUpdatedAt" IS NULL
        OR (
          i.id IS NOT NULL
          AND i.status = 'processed'
          AND i."moderationStatus" IN ('allowed', 'restored')
          AND i."isAggregation" = false
          AND s.enabled = true
        )
      GROUP BY c.id, c."feedStatsUpdatedAt", c."latestCreatedAt"
      HAVING c."feedStatsUpdatedAt" IS NULL
        OR MAX(i."createdAt") > COALESCE(c."latestCreatedAt", 0);
      CREATE INDEX "_cluster_feed_backfill_targets_id_idx" ON "_cluster_feed_backfill_targets"(id);

      DROP TABLE IF EXISTS "_cluster_feed_stats_backfill";
      CREATE TEMP TABLE "_cluster_feed_stats_backfill" AS
      SELECT
        i."clusterId" AS "clusterId",
        COUNT(*) AS "displayItemCount",
        COUNT(DISTINCT i."sourceId") AS "displaySourceCount",
        CAST(ROUND(AVG(i."qualityScore")) AS INTEGER) AS "displayAverageScore",
        MIN(i."createdAt") AS "earliestCreatedAt",
        MAX(i."createdAt") AS "latestCreatedAt",
        MAX(i."publishedAt") AS "latestPublishedAt"
      FROM "items" i
      INNER JOIN "_cluster_feed_backfill_targets" target ON target.id = i."clusterId"
      INNER JOIN "sources" s ON s.id = i."sourceId"
      WHERE i."clusterId" IS NOT NULL
        AND i.status = 'processed'
        AND i."moderationStatus" IN ('allowed', 'restored')
        AND i."isAggregation" = false
        AND s.enabled = true
      GROUP BY i."clusterId";
      CREATE INDEX "_cluster_feed_stats_backfill_clusterId_idx" ON "_cluster_feed_stats_backfill"("clusterId");

      DROP TABLE IF EXISTS "_cluster_feed_group_backfill";
      CREATE TEMP TABLE "_cluster_feed_group_backfill" AS
      SELECT "clusterId", "groupId"
      FROM (
        SELECT
          i."clusterId" AS "clusterId",
          s."groupId" AS "groupId",
          COUNT(*) AS count,
          MIN(i."createdAt") AS "firstCreatedAt",
          ROW_NUMBER() OVER (
            PARTITION BY i."clusterId"
            ORDER BY COUNT(*) DESC, MIN(i."createdAt") ASC, s."groupId" ASC
          ) AS rn
        FROM "items" i
        INNER JOIN "_cluster_feed_backfill_targets" target ON target.id = i."clusterId"
        INNER JOIN "sources" s ON s.id = i."sourceId"
        WHERE i."clusterId" IS NOT NULL
          AND i.status = 'processed'
          AND i."moderationStatus" IN ('allowed', 'restored')
          AND i."isAggregation" = false
          AND s.enabled = true
          AND s."groupId" IS NOT NULL
        GROUP BY i."clusterId", s."groupId"
      )
      WHERE rn = 1;
      CREATE INDEX "_cluster_feed_group_backfill_clusterId_idx" ON "_cluster_feed_group_backfill"("clusterId");

      DROP TABLE IF EXISTS "_cluster_feed_entity_backfill";
      CREATE TEMP TABLE "_cluster_feed_entity_backfill" AS
      SELECT
        i."clusterId" AS "clusterId",
        t.normalized AS normalized,
        MIN(t.name) AS name
      FROM "items" i
      INNER JOIN "_cluster_feed_backfill_targets" target ON target.id = i."clusterId"
      INNER JOIN "sources" s ON s.id = i."sourceId"
      INNER JOIN "item_entities" it ON it."itemId" = i.id
      INNER JOIN "entities" t ON t.id = it."entityId"
      WHERE i."clusterId" IS NOT NULL
        AND i.status = 'processed'
        AND i."moderationStatus" IN ('allowed', 'restored')
        AND i."isAggregation" = false
        AND s.enabled = true
      GROUP BY i."clusterId", t.normalized;

      DROP TABLE IF EXISTS "_cluster_feed_entity_json_backfill";
      CREATE TEMP TABLE "_cluster_feed_entity_json_backfill" AS
      SELECT
        "clusterId",
        json_group_array(json_object('name', name, 'normalized', normalized)) AS "feedEntitiesJson",
        GROUP_CONCAT(name, ' ') AS "entitySearchText"
      FROM (
        SELECT "clusterId", name, normalized
        FROM "_cluster_feed_entity_backfill"
        ORDER BY name ASC, normalized ASC
      )
      GROUP BY "clusterId";
      CREATE INDEX "_cluster_feed_entity_json_backfill_clusterId_idx" ON "_cluster_feed_entity_json_backfill"("clusterId");

      UPDATE "content_clusters"
      SET
        "displayItemCount" = COALESCE((SELECT "displayItemCount" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id), 0),
        "displaySourceCount" = COALESCE((SELECT "displaySourceCount" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id), 0),
        "displayAverageScore" = COALESCE((SELECT "displayAverageScore" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id), 0),
        "displayQualityScore" = COALESCE((SELECT "displayAverageScore" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id), 0),
        "earliestCreatedAt" = (SELECT "earliestCreatedAt" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id),
        "latestCreatedAt" = (SELECT "latestCreatedAt" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id),
        "latestPublishedAt" = COALESCE((SELECT "latestPublishedAt" FROM "_cluster_feed_stats_backfill" stats WHERE stats."clusterId" = "content_clusters".id), "latestPublishedAt"),
        "dominantGroupId" = (SELECT "groupId" FROM "_cluster_feed_group_backfill" groups WHERE groups."clusterId" = "content_clusters".id),
        "feedEntitiesJson" = COALESCE((SELECT "feedEntitiesJson" FROM "_cluster_feed_entity_json_backfill" entities WHERE entities."clusterId" = "content_clusters".id), '[]'),
        "feedSearchText" = TRIM(COALESCE(title, '') || ' ' || COALESCE(summary, '') || ' ' || COALESCE((SELECT "entitySearchText" FROM "_cluster_feed_entity_json_backfill" entities WHERE entities."clusterId" = "content_clusters".id), '')),
        "feedStatsUpdatedAt" = CURRENT_TIMESTAMP
      WHERE id IN (SELECT id FROM "_cluster_feed_backfill_targets");

      DROP TABLE IF EXISTS "_cluster_feed_backfill_targets";
      DROP TABLE IF EXISTS "_cluster_feed_stats_backfill";
      DROP TABLE IF EXISTS "_cluster_feed_group_backfill";
      DROP TABLE IF EXISTS "_cluster_feed_entity_backfill";
      DROP TABLE IF EXISTS "_cluster_feed_entity_json_backfill";
    `,
  });
}

function applyEntityItemBackfill() {
  runSqlite([dbPath], {
    input: `
      PRAGMA foreign_keys=OFF;
      DROP TABLE IF EXISTS "_entity_backfill_raw";
      DROP TABLE IF EXISTS "_entity_backfill_values";
      DROP TABLE IF EXISTS "_entity_backfill_clusters";
      DROP TABLE IF EXISTS "_entity_backfill_cluster_entities";
      DROP TABLE IF EXISTS "_entity_backfill_cluster_entity_json";

      UPDATE "content_clusters"
      SET "feedSearchText" = trim(
        COALESCE("title", '') || ' ' || COALESCE("summary", '')
      );

      CREATE TEMP TABLE "_entity_backfill_raw" (
        "itemId" TEXT NOT NULL,
        "rawName" TEXT NOT NULL
      );
      INSERT INTO "_entity_backfill_raw" ("itemId", "rawName")
      SELECT "id", "eventSubject"
      FROM (
        SELECT "id", "eventSubject", "eventObject"
        FROM "items"
        WHERE "eventSubject" IS NOT NULL OR "eventObject" IS NOT NULL
        ORDER BY "createdAt" DESC, "id" DESC
        LIMIT ${entityBackfillLimit}
      )
      WHERE "eventSubject" IS NOT NULL
      UNION ALL
      SELECT "id", "eventObject"
      FROM (
        SELECT "id", "eventSubject", "eventObject"
        FROM "items"
        WHERE "eventSubject" IS NOT NULL OR "eventObject" IS NOT NULL
        ORDER BY "createdAt" DESC, "id" DESC
        LIMIT ${entityBackfillLimit}
      )
      WHERE "eventObject" IS NOT NULL;

      CREATE TEMP TABLE "_entity_backfill_values" (
        "itemId" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "normalized" TEXT NOT NULL,
        UNIQUE ("itemId", "normalized")
      );
      INSERT OR IGNORE INTO "_entity_backfill_values" ("itemId", "name", "normalized")
      SELECT "itemId", "name", lower("name")
      FROM (
        SELECT
          "itemId",
          trim(
            replace(replace(replace(replace(replace(
              trim("rawName", ' #＃"“”‘’\`.,，。:：;；!?！？、()[]{}【】<>《》'),
              char(9), ' '), char(10), ' '), char(13), ' '),
              '  ', ' '), '  ', ' ')
          ) AS "name"
        FROM "_entity_backfill_raw"
      )
      WHERE "name" <> ''
        AND length("name") <= 40
        AND lower("name") NOT IN (
          '公司', '机构', '产品', '平台', '服务', '功能', '能力', '产品能力', '方案', '项目',
          '工具', '模型', '版本', '政策', '漏洞', '论文', '行业', '市场', '多项更新',
          'roundup', '新闻', '资讯', '文章', '更新', '动态', '科技', '技术', '互联网',
          'news', 'article', 'update', 'updates', 'technology', 'tech'
        );

      INSERT OR IGNORE INTO "entities" ("id", "name", "normalized", "createdAt", "updatedAt")
      SELECT
        'migration-entity-' || lower(hex(randomblob(16))),
        MIN("name"),
        "normalized",
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      FROM "_entity_backfill_values"
      GROUP BY "normalized";

      INSERT OR IGNORE INTO "item_entities" ("id", "itemId", "entityId", "createdAt")
      SELECT
        'migration-item-entity-' || lower(hex(randomblob(16))),
        backfillValues."itemId",
        entities."id",
        CURRENT_TIMESTAMP
      FROM "_entity_backfill_values" AS backfillValues
      INNER JOIN "entities" AS entities ON entities."normalized" = backfillValues."normalized";

      CREATE TEMP TABLE "_entity_backfill_clusters" AS
      SELECT DISTINCT "clusterId"
      FROM "items"
      INNER JOIN "_entity_backfill_values" AS backfillValues ON backfillValues."itemId" = "items"."id"
      WHERE "clusterId" IS NOT NULL;

      CREATE TEMP TABLE "_entity_backfill_cluster_entities" AS
      SELECT
        "items"."clusterId" AS "clusterId",
        "entities"."name" AS "name",
        "entities"."normalized" AS "normalized"
      FROM "items"
      INNER JOIN "_entity_backfill_clusters" clusters ON clusters."clusterId" = "items"."clusterId"
      INNER JOIN "item_entities" itemEntities ON itemEntities."itemId" = "items"."id"
      INNER JOIN "entities" entities ON entities."id" = itemEntities."entityId"
      WHERE "items"."clusterId" IS NOT NULL
      GROUP BY "items"."clusterId", "entities"."normalized";

      CREATE TEMP TABLE "_entity_backfill_cluster_entity_json" AS
      SELECT
        "clusterId",
        json_group_array(json_object('name', "name", 'normalized', "normalized")) AS "feedEntitiesJson",
        group_concat("name", ' ') AS "entitySearchText"
      FROM (
        SELECT "clusterId", "name", "normalized"
        FROM "_entity_backfill_cluster_entities"
        ORDER BY "clusterId" ASC, "name" ASC, "normalized" ASC
      )
      GROUP BY "clusterId";

      UPDATE "content_clusters"
      SET
        "feedEntitiesJson" = COALESCE((
          SELECT "feedEntitiesJson"
          FROM "_entity_backfill_cluster_entity_json" AS clusterEntityJson
          WHERE clusterEntityJson."clusterId" = "content_clusters"."id"
        ), '[]'),
        "feedSearchText" = trim(
          COALESCE("content_clusters"."title", '') || ' ' ||
          COALESCE("content_clusters"."summary", '') || ' ' ||
          COALESCE((
            SELECT "entitySearchText"
            FROM "_entity_backfill_cluster_entity_json" AS clusterEntityJson
            WHERE clusterEntityJson."clusterId" = "content_clusters"."id"
          ), '')
        )
      WHERE "id" IN (SELECT "clusterId" FROM "_entity_backfill_clusters");

      DROP TABLE IF EXISTS "_entity_backfill_raw";
      DROP TABLE IF EXISTS "_entity_backfill_values";
      DROP TABLE IF EXISTS "_entity_backfill_clusters";
      DROP TABLE IF EXISTS "_entity_backfill_cluster_entities";
      DROP TABLE IF EXISTS "_entity_backfill_cluster_entity_json";
      PRAGMA foreign_keys=ON;
    `,
  });
}

function dropLegacyCuratorPreferenceTables() {
  // 旧偏好专用表已从 schema 移除；存量卷按 FK 依赖顺序幂等清理，
  // 只删这 4 张专用表，不动内容/来源/实体/聚类/日报/治理与通用统计表。
  runSqlite([dbPath], {
    input: `
      DROP INDEX IF EXISTS "briefing_preference_suggestions_status_confidence_idx";
      DROP INDEX IF EXISTS "briefing_preference_suggestions_ruleType_value_idx";
      DROP INDEX IF EXISTS "briefing_preference_suggestions_suggestionKey_key";
      DROP TABLE IF EXISTS "briefing_preference_suggestions";
      DROP INDEX IF EXISTS "curator_behavior_dimensions_targetDedupKey_key";
      DROP INDEX IF EXISTS "curator_behavior_dimensions_occurredAt_idx";
      DROP INDEX IF EXISTS "curator_behavior_dimensions_ruleType_value_occurredAt_idx";
      DROP INDEX IF EXISTS "curator_behavior_dimensions_targetDedupKey_occurredAt_idx";
      DROP TABLE IF EXISTS "curator_behavior_dimensions";
      DROP INDEX IF EXISTS "curator_behavior_events_eventType_createdAt_idx";
      DROP INDEX IF EXISTS "curator_behavior_events_targetType_targetId_createdAt_idx";
      DROP TABLE IF EXISTS "curator_behavior_events";
      DROP TABLE IF EXISTS "briefing_preference_configs";
    `,
  });
}

/**
 * promptHash 自建列起从未接入读写（全量 NULL 死字段），schema 已移除；
 * 存量卷在 snapshot DDL 后幂等抹除。DROP COLUMN 需 SQLite >=3.35，
 * 该列无索引/约束引用，原子操作无需迁移账本。
 */
function dropClusterDecisionPromptHashColumn() {
  if (!tableExists("cluster_decisions")) return;
  if (!tableColumnExists("cluster_decisions", "promptHash")) return;

  runSqlite([dbPath], {
    input: `ALTER TABLE "cluster_decisions" DROP COLUMN "promptHash";\n`,
  });
  console.log("Dropped legacy cluster_decisions.promptHash column");
}

function applyAdditiveSchemaUpgrades() {
  // Repair///bootstrap item processing recovery columns before any items rebuilds.
  runSqlite([dbPath], {
    input: `
      DROP INDEX IF EXISTS "items_nextProcessingRetryAt_status_moderationStatus_idx";
      DROP INDEX IF EXISTS "items_aggregationParseStatus_nextProcessingRetryAt_idx";
    `,
  });
  addColumnIfMissing("items", "processingAttemptCount", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("items", "nextProcessingRetryAt", "DATETIME");
  addColumnIfMissing("items", "lastProcessingError", "TEXT");
  addColumnIfMissing("items", "interestFilterJson", "TEXT");
  addColumnIfMissing("items", "publishedAtKnown", "BOOLEAN NOT NULL DEFAULT true");

  addColumnIfMissing("prompt_configs", "templateJson", "TEXT");
  addColumnIfMissing("prompt_configs", "userPrompt", "TEXT");
  if (tableExists("prompt_configs")) {
    runSqlite([dbPath], {
      input: 'UPDATE "prompt_configs" SET "userPrompt" = "prompt" WHERE "userPrompt" IS NULL;\n',
    });
  }

  addColumnIfMissing("task_schedules", "processingWindowDays", "INTEGER NOT NULL DEFAULT 14");
  addColumnIfMissing("task_schedules", "ingestionBatchLimit", "INTEGER NOT NULL DEFAULT 100");
  addColumnIfMissing("task_schedules", "dailyReportChannelIdsJson", "TEXT NOT NULL DEFAULT '[\"important\"]'");
  addColumnIfMissing("task_schedules", "dailyReportPlanningBatchSize", "INTEGER");
  addColumnIfMissing("task_schedules", "dailyReportRecentTopicLookbackDays", "INTEGER NOT NULL DEFAULT 7");
  addColumnIfMissing("background_task_runs", "pipelineCheckpointJson", "TEXT");
  if (tableExists("ai_request_receipts")) {
    addColumnIfMissing("ai_request_receipts", "logicalCallSlot", "TEXT");
    addColumnIfMissing("ai_request_receipts", "reuseFingerprint", "TEXT");
    addColumnIfMissing("ai_request_receipts", "stepAttempt", "INTEGER");
    addColumnIfMissing("ai_request_receipts", "eligibleAttempt", "INTEGER");
    addColumnIfMissing("ai_request_receipts", "claimedAttempt", "INTEGER");
    addColumnIfMissing("ai_request_receipts", "responseDigest", "TEXT");
    addColumnIfMissing("ai_request_receipts", "parseSucceeded", "BOOLEAN");
    runSqlite([dbPath], {
      input: 'CREATE INDEX IF NOT EXISTS "ai_request_receipts_taskRunId_stepId_logicalCallSlot_status_idx" ON "ai_request_receipts"("taskRunId", "stepId", "logicalCallSlot", "status");\n' +
        'CREATE INDEX IF NOT EXISTS "ai_request_receipts_responseExpiresAt_idx" ON "ai_request_receipts"("responseExpiresAt");\n',
    });
  }
  addColumnIfMissing("prompt_configs", "templateMigrationAuditJson", "TEXT");
  addColumnIfMissing("daily_reports", "currentRevisionId", "TEXT");
  // Both daily_quality tables and their indexes are additive in the idempotent
  // schema snapshot. Historical projection is an explicit, independently retryable job.
  // 向量模型并入模型 API 配置：type 区分普通/向量，三项向量参数仅 embedding 行使用
  addColumnIfMissing("model_api_configs", "type", "TEXT NOT NULL DEFAULT 'chat'");
  addColumnIfMissing("model_api_configs", "dimensions", "INTEGER");
  addColumnIfMissing("model_api_configs", "batchSize", "INTEGER");
  addColumnIfMissing("model_api_configs", "timeoutMs", "INTEGER");
  addColumnIfMissing("model_api_configs", "customRequestParams", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("cluster_merge_clean_pair_candidates", "recallSource", "TEXT");
  addColumnIfMissing("cluster_merge_clean_pair_candidates", "bm25Score", "INTEGER");
  addColumnIfMissing("cluster_merge_clean_pair_candidates", "vectorSimilarity", "REAL");
  // 可配置事件类型：模型原始 eventType 输出留存（未命中启用注册表映射为 other 时）。
  addColumnIfMissing("items", "eventTypeRaw", "TEXT");
  // 通用信源权重与一手源标记
  addColumnIfMissing("sources", "weight", "INTEGER NOT NULL DEFAULT 100");
  addColumnIfMissing("sources", "isPrimary", "BOOLEAN NOT NULL DEFAULT false");
  runSqlite([dbPath], {
    input: 'CREATE INDEX IF NOT EXISTS "daily_reports_currentRevisionId_idx" ON "daily_reports"("currentRevisionId");\n',
  });
  addColumnIfMissing("daily_report_revisions", "idempotencyKey", "TEXT");
  addColumnIfMissing("daily_report_revisions", "actorType", "TEXT NOT NULL DEFAULT 'system'");
  addColumnIfMissing("daily_report_revisions", "actorId", "TEXT");
  addColumnIfMissing("daily_report_revisions", "actorLabel", "TEXT");
  addColumnIfMissing("daily_report_revisions", "restoredFromRevisionId", "TEXT");
  if (tableExists("daily_report_revisions")) {
    runSqlite([dbPath], {
      input: 'CREATE UNIQUE INDEX IF NOT EXISTS "daily_report_revisions_idempotencyKey_key" ON "daily_report_revisions"("idempotencyKey");\n',
    });
  }

  if (!tableExists("entities")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "entities" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "name" TEXT NOT NULL,
          "normalized" TEXT NOT NULL,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "entities_normalized_key" ON "entities"("normalized");
        CREATE INDEX IF NOT EXISTS "entities_name_idx" ON "entities"("name");
      `,
    });
  }

  if (!tableExists("item_entities")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "item_entities" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "itemId" TEXT NOT NULL,
          "entityId" TEXT NOT NULL,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "item_entities_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "item_entities_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "entities" ("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS "item_entities_entityId_idx" ON "item_entities"("entityId");
        CREATE INDEX IF NOT EXISTS "item_entities_itemId_idx" ON "item_entities"("itemId");
        CREATE UNIQUE INDEX IF NOT EXISTS "item_entities_itemId_entityId_key" ON "item_entities"("itemId", "entityId");
      `,
    });
  }

  if (!tableExists("entity_aliases")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "entity_aliases" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "entityId" TEXT NOT NULL,
          "aliasName" TEXT NOT NULL,
          "aliasNormalized" TEXT NOT NULL,
          "createdBy" TEXT NOT NULL DEFAULT 'admin',
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL,
          CONSTRAINT "entity_aliases_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "entities" ("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "entity_aliases_aliasNormalized_key" ON "entity_aliases"("aliasNormalized");
        CREATE INDEX IF NOT EXISTS "entity_aliases_entityId_idx" ON "entity_aliases"("entityId");
        CREATE INDEX IF NOT EXISTS "entity_aliases_aliasName_idx" ON "entity_aliases"("aliasName");
      `,
    });
  }

  if (!tableExists("entity_suggestion_decisions")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "entity_suggestion_decisions" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "sourceEntityNormalized" TEXT NOT NULL,
          "targetEntityNormalized" TEXT NOT NULL,
          "decision" TEXT NOT NULL,
          "decidedBy" TEXT NOT NULL DEFAULT 'admin',
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "entity_suggestion_decisions_sourceEntityNormalized_targetEntityNormalized_key" ON "entity_suggestion_decisions"("sourceEntityNormalized", "targetEntityNormalized");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_decisions_decision_idx" ON "entity_suggestion_decisions"("decision");
      `,
    });
  }

  if (!tableExists("entity_suggestion_candidates")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "entity_suggestion_candidates" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "pairKey" TEXT NOT NULL,
          "sourceEntityId" TEXT NOT NULL,
          "targetEntityId" TEXT NOT NULL,
          "sourceEntityNormalized" TEXT NOT NULL,
          "targetEntityNormalized" TEXT NOT NULL,
          "confidence" REAL NOT NULL,
          "affectedItemCount" INTEGER NOT NULL,
          "sharedItemCount" INTEGER NOT NULL DEFAULT 0,
          "reason" TEXT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'active',
          "expiresAt" DATETIME NOT NULL,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL,
          CONSTRAINT "entity_suggestion_candidates_sourceEntityId_fkey" FOREIGN KEY ("sourceEntityId") REFERENCES "entities" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "entity_suggestion_candidates_targetEntityId_fkey" FOREIGN KEY ("targetEntityId") REFERENCES "entities" ("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "entity_suggestion_candidates_pairKey_key" ON "entity_suggestion_candidates"("pairKey");
        CREATE UNIQUE INDEX IF NOT EXISTS "entity_suggestion_candidates_sourceEntityNormalized_targetEntityNormalized_key" ON "entity_suggestion_candidates"("sourceEntityNormalized", "targetEntityNormalized");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_candidates_status_confidence_idx" ON "entity_suggestion_candidates"("status", "confidence");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_candidates_status_affectedItemCount_idx" ON "entity_suggestion_candidates"("status", "affectedItemCount");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_candidates_expiresAt_idx" ON "entity_suggestion_candidates"("expiresAt");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_candidates_sourceEntityId_idx" ON "entity_suggestion_candidates"("sourceEntityId");
        CREATE INDEX IF NOT EXISTS "entity_suggestion_candidates_targetEntityId_idx" ON "entity_suggestion_candidates"("targetEntityId");
      `,
    });
  }

  if (!tableExists("header_links")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "header_links" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "label" TEXT NOT NULL,
          "url" TEXT NOT NULL,
          "enabled" BOOLEAN NOT NULL DEFAULT true,
          "sortOrder" INTEGER NOT NULL DEFAULT 0,
          "openInNewTab" BOOLEAN NOT NULL DEFAULT true,
          "rel" TEXT NOT NULL DEFAULT 'noopener noreferrer',
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        );
        CREATE INDEX IF NOT EXISTS "header_links_enabled_sortOrder_idx" ON "header_links"("enabled", "sortOrder");
        CREATE INDEX IF NOT EXISTS "header_links_sortOrder_label_idx" ON "header_links"("sortOrder", "label");
      `,
    });
  }

  if (!tableExists("event_briefing_configs")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "event_briefing_configs" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "minRankScore" INTEGER NOT NULL DEFAULT 0,
          "briefingChannelsJson" TEXT NOT NULL DEFAULT '[]',
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        );
      `,
    });
  }

  if (!tableExists("service_access_tokens")) {
    runSqlite([dbPath], {
      input: `
        CREATE TABLE IF NOT EXISTS "service_access_tokens" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "caller" TEXT NOT NULL,
          "name" TEXT NOT NULL,
          "tokenPrefix" TEXT NOT NULL,
          "tokenHash" TEXT NOT NULL,
          "scopesJson" TEXT NOT NULL DEFAULT '[]',
          "expiresAt" DATETIME,
          "revokedAt" DATETIME,
          "lastUsedAt" DATETIME,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        );
      `,
    });
  }
  runSqlite([dbPath], {
    input: `
      CREATE UNIQUE INDEX IF NOT EXISTS "service_access_tokens_tokenHash_key" ON "service_access_tokens"("tokenHash");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_caller_createdAt_id_idx" ON "service_access_tokens"("caller", "createdAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_revokedAt_createdAt_id_idx" ON "service_access_tokens"("revokedAt", "createdAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_revokedAt_expiresAt_id_idx" ON "service_access_tokens"("revokedAt", "expiresAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_revokedAt_lastUsedAt_id_idx" ON "service_access_tokens"("revokedAt", "lastUsedAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_revokedAt_expiresAt_createdAt_id_idx" ON "service_access_tokens"("revokedAt", "expiresAt", "createdAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_createdAt_id_idx" ON "service_access_tokens"("createdAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_expiresAt_id_idx" ON "service_access_tokens"("expiresAt", "id");
      CREATE INDEX IF NOT EXISTS "service_access_tokens_lastUsedAt_id_idx" ON "service_access_tokens"("lastUsedAt", "id");
    `,
  });
  runSqlite([dbPath], {
    input: `
      CREATE INDEX IF NOT EXISTS "background_task_runs_monitor_idx" ON "background_task_runs"(COALESCE("startedAt", "createdAt") DESC, "id" DESC);
      CREATE INDEX IF NOT EXISTS "items_nextProcessingRetryAt_status_moderationStatus_idx" ON "items"("nextProcessingRetryAt", "status", "moderationStatus");
      CREATE INDEX IF NOT EXISTS "items_aggregationParseStatus_nextProcessingRetryAt_idx" ON "items"("aggregationParseStatus", "nextProcessingRetryAt");
      CREATE INDEX IF NOT EXISTS "items_publishedAtKnown_publishedAt_idx" ON "items"("publishedAtKnown", "publishedAt");
      CREATE INDEX IF NOT EXISTS "items_publishedAtKnown_createdAt_idx" ON "items"("publishedAtKnown", "createdAt");
      CREATE INDEX IF NOT EXISTS "items_status_updatedAt_id_idx" ON "items"("status", "updatedAt", "id");
      CREATE INDEX IF NOT EXISTS "items_status_moderationStatus_updatedAt_idx" ON "items"("status", "moderationStatus", "updatedAt");
      CREATE INDEX IF NOT EXISTS "sources_updatedAt_id_idx" ON "sources"("updatedAt", "id");
      CREATE INDEX IF NOT EXISTS "source_groups_updatedAt_id_idx" ON "source_groups"("updatedAt", "id");
    `,
  });

  addColumnIfMissing("event_briefing_configs", "briefingChannelsJson", "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing("daily_report_sources", "sourceCapturedAt", "DATETIME");
  addColumnIfMissing("daily_report_sources", "sourcePublishedAtKnown", "BOOLEAN");
  addColumnIfMissing("daily_report_revision_sources", "sourceCapturedAt", "DATETIME");
  addColumnIfMissing("daily_report_revision_sources", "sourcePublishedAtKnown", "BOOLEAN");

  const clusterFeedStatsColumnsAdded = [
    addColumnIfMissing("content_clusters", "eventFingerprint", "TEXT"),
    addColumnIfMissing("content_clusters", "eventBucket", "TEXT"),
    addColumnIfMissing("content_clusters", "displayItemCount", "INTEGER NOT NULL DEFAULT 0"),
    addColumnIfMissing("content_clusters", "displaySourceCount", "INTEGER NOT NULL DEFAULT 0"),
    addColumnIfMissing("content_clusters", "displayAverageScore", "INTEGER NOT NULL DEFAULT 0"),
    addColumnIfMissing("content_clusters", "displayQualityScore", "INTEGER NOT NULL DEFAULT 0"),
    addColumnIfMissing("content_clusters", "latestCreatedAt", "DATETIME"),
    addColumnIfMissing("content_clusters", "dominantGroupId", "TEXT"),
    addColumnIfMissing("content_clusters", "feedSearchText", "TEXT"),
    addColumnIfMissing("content_clusters", "feedEntitiesJson", "TEXT NOT NULL DEFAULT '[]'"),
    addColumnIfMissing("content_clusters", "feedStatsUpdatedAt", "DATETIME"),
  ].some(Boolean);
  addColumnIfMissing("content_clusters", "earliestCreatedAt", "DATETIME");

  runSqlite([dbPath], {
    input: `
      CREATE INDEX IF NOT EXISTS "content_clusters_status_latestCreatedAt_idx" ON "content_clusters"("status", "latestCreatedAt");
      CREATE INDEX IF NOT EXISTS "content_clusters_status_earliestCreatedAt_idx" ON "content_clusters"("status", "earliestCreatedAt");
      CREATE INDEX IF NOT EXISTS "content_clusters_status_displayQualityScore_idx" ON "content_clusters"("status", "displayQualityScore");
      CREATE INDEX IF NOT EXISTS "content_clusters_dominantGroupId_status_latestCreatedAt_idx" ON "content_clusters"("dominantGroupId", "status", "latestCreatedAt");
      CREATE INDEX IF NOT EXISTS "content_clusters_eventFingerprint_eventBucket_idx" ON "content_clusters"("eventFingerprint", "eventBucket");
      CREATE INDEX IF NOT EXISTS "items_sourceId_status_moderationStatus_isAggregation_createdAt_idx" ON "items"("sourceId", "status", "moderationStatus", "isAggregation", "createdAt");
    `,
  });

  if (clusterFeedStatsColumnsAdded || hasPendingClusterFeedStatsBackfill()) {
    applyClusterFeedStatsBackfill();
  }
}

function sleep(ms) {
  if (ms <= 0) {
    return;
  }

  Atomics.wait(sleepView, 0, 0, ms);
}

function acquireSetupLock() {
  const startedAt = Date.now();

  while (true) {
    try {
      mkdirSync(lockPath);
      writeFileSync(
        path.join(lockPath, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );
      return;
    } catch (error) {
      const isAlreadyExists =
        error && typeof error === "object" && "code" in error && error.code === "EEXIST";

      if (!isAlreadyExists) {
        throw error;
      }

      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs > staleLockMs) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }

      if (Date.now() - startedAt >= lockTimeoutMs) {
        throw new Error(`Timed out waiting for SQLite setup lock: ${lockPath}`);
      }

      sleep(100);
    }
  }
}

function releaseSetupLock() {
  rmSync(lockPath, { recursive: true, force: true });
}

mkdirSync(dbDir, { recursive: true });

acquireSetupLock();

try {
  if (shouldReset) {
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
  }

  prepareProcessingWindowMigration();
  migrateClusterDecisionVerdictToRelation();

  const shouldBackfillEntities = existsSync(dbPath) && tableExists("items") && (
    !tableExists("entities")
    || !tableExists("item_entities")
    || tableExists("tags")
    || tableExists("tag_aliases")
    || tableExists("item_tags")
    || (tableExists("content_clusters") && tableColumnExists("content_clusters", "feedTagsJson"))
  );

  const schema = loadSchemaSql();
  const sql = `${sqliteRuntimePragmas}\n${makeSqliteSchemaIdempotent(schema)}\n${sqliteRuntimePragmas}\n`;
  runSqlite([dbPath], {
    input: sql,
  });
  dropLegacyCuratorPreferenceTables();
  dropClusterDecisionPromptHashColumn();
  applyAdditiveSchemaUpgrades();
  const deferred = schema.match(pipelineIndexes) ?? [];
  if (deferred.length) {
    runSqlite([dbPath], {
      input: deferred.join("\n").replace(/^CREATE INDEX /gm, "CREATE INDEX IF NOT EXISTS "),
    });
  }
  migrateProcessingWindowDays();
  if (shouldBackfillEntities) {
    applyEntityItemBackfill();
    console.log(`Entity item backfill applied: up to ${entityBackfillLimit} items`);
  }

  applyRuntimeSqliteObjects();

  if (testHoldMs > 0) {
    sleep(testHoldMs);
  }

  console.log(`Database initialized: ${dbPath}`);
} finally {
  releaseSetupLock();
}
