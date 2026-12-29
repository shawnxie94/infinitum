import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const archive = "infinitum_item_filter_v1";
const manifest = "infinitum_item_filter_manifest_v1";
const fields = [
  "id", "name", "type", "prompt", "userPrompt", "systemPrompt", "templateJson",
  "temperature", "maxTokens", "topP", "modelApiConfigId", "isEnabled", "isDefault",
  "templateMigrationAuditJson", "createdAt", "updatedAt",
];
const columns = fields.join(", ");
const compatible = [
  "item_understanding", "cluster_summary", "cluster_match", "cluster_merge",
  "daily_report", "daily_report_review", "entity_alias_check",
];

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

function integrity(db) {
  check(db.prepare("PRAGMA integrity_check(1)").get().integrity_check === "ok", "integrity");
  check(!db.prepare("PRAGMA foreign_key_check").get(), "foreign-key");
}

// Only the digest is stored. Include linked model contents to catch ID reuse or edits.
function fingerprint(db, table) {
  const hash = createHash("sha256");
  for (const sql of [
    `SELECT ${columns} FROM ${table} WHERE type='item_filter' ORDER BY id`,
    `SELECT * FROM model_api_configs WHERE id IN
      (SELECT modelApiConfigId FROM ${table} WHERE type='item_filter') ORDER BY id`,
  ]) {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    hash.update(JSON.stringify(stmt.all(), (_, v) => typeof v === "bigint" ? { int: String(v) } : v));
  }
  return hash.digest("hex");
}

function convert(db, mode) {
  db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  const exists = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(name);
  const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE type='item_filter'`).get().n;
  integrity(db);
  const schema = db.prepare("PRAGMA table_xinfo(prompt_configs)").all();
  check(schema.length === fields.length && schema.every(c => !c.hidden && fields.includes(c.name)), "schema");
  check(!db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='trigger'
    AND tbl_name IN ('prompt_configs','${archive}','${manifest}')`).get(), "trigger");
  check(!db.prepare(`SELECT 1 FROM sqlite_schema t, pragma_foreign_key_list(t.name) f
    WHERE t.type='table' AND f."table" IN ('prompt_configs','${archive}','${manifest}')`).get(), "dependent-table");
  for (const { type } of db.prepare("SELECT DISTINCT type FROM prompt_configs").all()) {
    check(type === "item_filter" || compatible.includes(type), "unknown-type");
  }
  const parked = exists(archive);
  check(parked === exists(manifest), "partial-archive");
  if (parked) {
    check(count("prompt_configs") === 0, "active-conflict");
  } else {
    check(mode === "park", "missing-archive");
    const digest = fingerprint(db, "prompt_configs");
    // No affinity conversion, no FK cascade when rc7 edits a model.
    db.exec(`CREATE TABLE ${archive} (${columns}, PRIMARY KEY(id));
      CREATE TABLE ${manifest} (n INTEGER NOT NULL, digest TEXT NOT NULL);
      INSERT INTO ${archive} SELECT ${columns} FROM prompt_configs WHERE type='item_filter'`);
    db.prepare(`INSERT INTO ${manifest} VALUES (?,?)`).run(count("prompt_configs"), digest);
  }

  const rows = db.prepare(`SELECT * FROM ${manifest}`).all();
  const n = count(archive);
  check(rows.length === 1 && rows[0].n === n && rows[0].digest === fingerprint(db, archive), "archive-or-model");
  check(!db.prepare(`SELECT 1 FROM ${archive} WHERE type IS NOT 'item_filter'
    OR id IS NULL OR isEnabled IS NULL OR isEnabled NOT IN (0,1)
    OR isDefault IS NULL OR isDefault NOT IN (0,1)
    OR (modelApiConfigId IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM model_api_configs WHERE id=${archive}.modelApiConfigId))`).get(), "invalid-row");
  check(db.prepare(`SELECT count(*) AS n FROM ${archive} WHERE isDefault=1`).get().n <= 1, "multiple-defaults");
  if (!parked) {
    check(db.prepare("DELETE FROM prompt_configs WHERE type='item_filter'").run().changes === n, "move");
  }
  check(!db.prepare(`SELECT 1 FROM prompt_configs JOIN ${archive} USING(id)`).get(), "id-conflict");
  if (mode === "restore") {
    db.exec(`INSERT INTO prompt_configs (${columns}) SELECT ${columns} FROM ${archive}`);
    check(count("prompt_configs") === n && fingerprint(db, "prompt_configs") === rows[0].digest, "restore");
    db.exec(`DROP TABLE ${archive}; DROP TABLE ${manifest}`);
  }
  integrity(db);
  db.exec("COMMIT");
  return n;
}

function checkOutput(path) {
  for (const suffix of ["", "-wal", "-shm", "-journal", ".setup.lock"]) {
    check(!lstatSync(path + suffix, { throwIfNoEntry: false }), "output-exists");
  }
}

function main([mode, input, output, ...extra]) {
  check(["park", "restore"].includes(mode) && input && output && !extra.length, "usage: park|restore INPUT OUTPUT");
  check(statSync(input).isFile() && statSync(input).size > 0, "input");
  const target = resolve(output);
  check(!/(-wal|-shm|-journal|\.setup\.lock)$/i.test(target), "output-sidecar");
  checkOutput(target);
  process.umask(0o077);
  const dir = mkdtempSync(join(dirname(target), ".item-filter-"));
  const temp = join(dir, "snapshot.db");
  try {
    // Open the WAL index before the read-only CLI (some macOS builds require it).
    const source = new DatabaseSync(resolve(input), { readOnly: true });
    try {
      check(source.prepare("SELECT 1 FROM sqlite_schema WHERE name='prompt_configs'").get(), "schema");
      // SQLite backup includes committed WAL pages. Keep paths out of dot commands.
      execFileSync("sqlite3", ["-init", "/dev/null", "-batch", "-bail", "-readonly",
        resolve(input), ".backup snapshot.db"], { cwd: dir, stdio: "ignore" });
    } finally {
      source.close();
    }
    const db = new DatabaseSync(temp);
    let n;
    try {
      check(db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode === "delete", "journal");
      n = convert(db, mode);
    } finally {
      db.close(); // rolls back any unfinished transaction
    }
    checkOutput(target);
    linkSync(temp, target); // publish only after close, never replace an existing file
    console.log(`${mode} ok item_filter=${n}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error("rollback-item-filter failed:", error.status ? "snapshot" : error.code ?? error.message);
  process.exitCode = 1;
}
