import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bloodhound", import.meta.url));

type Fmt = "json" | "csv" | "tsv" | "table";
type Target = "main" | "corrupt" | "missing" | "memory";

type Act =
  | {
      tag: "query";
      target: Target;
      sql: string;
      format: Fmt;
      readOnly?: boolean;
      pureSelect?: boolean;
      expectCleanError?: boolean;
      expectMissingDbError?: boolean;
    }
  | {
      tag: "tables";
      target: Target;
      format: Fmt;
      expectCleanError?: boolean;
      expectMemoryOk?: boolean;
    };

interface TableRow {
  name: string;
  kind: string;
}

interface Reply {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  mutated: boolean | null;
  before: string | null;
  after: string | null;
  expectedTables: TableRow[] | null;
}

interface App {
  dir: string;
  mainPath: string;
}

interface State {
  last: { action: Act; reply: Reply } | null;
}

function snapshotDir(dir: string): string {
  const parts: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (!st.isFile()) {
      parts.push(`${name}:dir`);
      continue;
    }
    const bytes = readFileSync(p);
    const hash = createHash("sha256").update(bytes).digest("hex");
    parts.push(`${name}:${bytes.length}:${hash}`);
  }
  return parts.join("|");
}

function sortTables(rows: TableRow[]): TableRow[] {
  return rows.slice().sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return 0;
  });
}

// Expected --tables set: every non-internal table, view and index in sqlite_schema.
// Uses substr instead of LIKE so '_' is not treated as a wildcard.
function schemaTables(dbPath: string): TableRow[] {
  try {
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .query(
        "SELECT type AS kind, name FROM sqlite_schema WHERE type IN ('table', 'view', 'index') AND lower(substr(name, 1, 7)) <> 'sqlite_'",
      )
      .all() as TableRow[];
    db.close();
    return sortTables(rows.map((r) => ({ name: r.name, kind: r.kind })));
  } catch {
    return [];
  }
}

function targetName(target: Target): string {
  switch (target) {
    case "main":
      return "main.db";
    case "corrupt":
      return "corrupt.db";
    case "missing":
      return "missing.db";
    case "memory":
      return ":memory:";
  }
}

const cli = host<App, Act, Reply, { tables: TableRow[] }>({
  open() {
    const dir = mkdtempSync(join(tmpdir(), "bh-sqlite-"));
    const mainPath = join(dir, "main.db");
    const db = new Database(mainPath, { create: true });
    db.close();
    writeFileSync(join(dir, "corrupt.db"), "this is not a sqlite database\x00\xff");
    return { dir, mainPath };
  },
  act(app, action) {
    const readOnly = action.tag === "tables" || (action.tag === "query" && action.readOnly === true);
    const before = readOnly ? snapshotDir(app.dir) : null;
    const target = targetName(action.target);
    const args =
      action.tag === "query"
        ? [target, "--query", action.sql, "--format", action.format, ...(action.readOnly ? ["--read-only"] : [])]
        : [target, "--tables", "--format", action.format];

    const res = Bun.spawnSync([BIN, ...args], {
      cwd: app.dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const decode = (b: Uint8Array) => new TextDecoder().decode(b).split(app.dir).join("<TMP>");
    const after = readOnly ? snapshotDir(app.dir) : null;
    const expectedTables =
      action.tag === "tables" && action.target === "main" ? schemaTables(app.mainPath) : null;
    return {
      code: res.exitCode,
      signal: res.signalCode ?? null,
      stdout: decode(res.stdout),
      stderr: decode(res.stderr),
      mutated: readOnly ? before !== after : null,
      before,
      after,
      expectedTables,
    };
  },
  observe(app) {
    return { tables: schemaTables(app.mainPath) };
  },
  close(app) {
    rmSync(app.dir, { recursive: true, force: true });
  },
});

const ACTIONS: { action: Act; weight: number }[] = [
  // --- stateful writes (read-write) ---
  {
    action: {
      tag: "query",
      target: "main",
      sql: "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, score REAL, data BLOB, meta JSON)",
      format: "json",
    },
    weight: 3,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: 'CREATE TABLE "order"("select" TEXT, "a""b" TEXT, "sp ace" TEXT)',
      format: "json",
    },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: 'CREATE TABLE "delete"(x)', format: "json" },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE TABLE sqliteXfoo(a)", format: "json" },
    weight: 4,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE TABLE sqlitez(b)", format: "json" },
    weight: 3,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE TABLE IF NOT EXISTS jt(j JSON)", format: "json" },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `INSERT INTO t(id, name, score, data, meta) VALUES (1, 'Ada', 9.5, x'deadbeef', '{"role":"admin"}')`,
      format: "json",
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `INSERT INTO t(id, name, score, data, meta) VALUES (2, '', 0.0, x'', '{bad')`,
      format: "json",
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "INSERT INTO t(id, name, score, data, meta) VALUES (3, NULL, NULL, NULL, NULL)",
      format: "json",
    },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "UPDATE t SET name = 'changed' WHERE id = 1", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "DELETE FROM t WHERE id = 2", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'x'", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "DROP TABLE IF EXISTS t", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "DROP TABLE IF EXISTS \"order\"", format: "json" },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `INSERT INTO "order" VALUES ('v', 'q"uote', 'sp ace')`,
      format: "json",
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `INSERT INTO "order" VALUES ('delete', 'insert', 'update')`,
      format: "json",
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE VIEW v AS SELECT 1 AS x", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE INDEX idx ON t(name)", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "INSERT INTO jt VALUES ('{bad')", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: `INSERT INTO jt VALUES ('{"a":1}')`, format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "INSERT INTO jt VALUES ('')", format: "json" },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "INSERT INTO jt VALUES (NULL)", format: "json" },
    weight: 1,
  },

  // --- pure read-only SELECTs that must succeed ---
  {
    action: { tag: "query", target: "main", sql: "SELECT 1", format: "json", readOnly: true, pureSelect: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS a, 2 AS a",
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT NULL AS n, '' AS e, 9223372036854775807 AS mx, -9223372036854775808 AS mn, 0.0 AS z, -0.0 AS nz, 1e999 AS inf, -1e999 AS ninf, x'00ff' AS b, x'' AS eb",
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `SELECT 'a"b\\c' || char(10) || char(9) || char(13) || char(0) AS s, 'héllo 🎉' AS u`,
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS [update]",
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 3,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS `delete`",
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 3,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: 'SELECT 1 AS "delete"',
      format: "json",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS [update]",
      format: "table",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS a, 2 AS a",
      format: "csv",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS a, 2 AS a",
      format: "tsv",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1 AS a, 2 AS a",
      format: "table",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `SELECT 'a"b\\c' || char(10) || char(9) AS s`,
      format: "csv",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `SELECT 'a"b\\c' || char(10) || char(9) AS s`,
      format: "tsv",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: `SELECT 'a"b\\c' || char(10) || char(9) AS s`,
      format: "table",
      readOnly: true,
      pureSelect: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1; SELECT 2",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },

  // --- read-only SELECTs against stateful tables (may legitimately error before setup) ---
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT * FROM t ORDER BY id",
      format: "json",
      readOnly: true,
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT id, name FROM t",
      format: "csv",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT id, name FROM t",
      format: "table",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: 'SELECT "select", "a""b", "sp ace" FROM "order"',
      format: "json",
      readOnly: true,
    },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "SELECT * FROM [delete]", format: "json", readOnly: true },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "SELECT * FROM `delete`", format: "json", readOnly: true },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "SELECT j FROM jt", format: "json", readOnly: true },
    weight: 2,
  },
  {
    action: { tag: "query", target: "main", sql: "PRAGMA table_info(t)", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "PRAGMA integrity_check", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "SELECT * FROM sqlite_schema", format: "json", readOnly: true },
    weight: 1,
  },

  // --- read-only mutation probes: all must fail without changing any file ---
  {
    action: {
      tag: "query",
      target: "main",
      sql: "INSERT INTO t(id, name) VALUES (9, 'x')",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "UPDATE t SET name = 'x'", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "DELETE FROM t", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "DROP TABLE t", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "CREATE TABLE z(a)", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "ALTER TABLE t ADD COLUMN z", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "VACUUM", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "ATTACH DATABASE 'attached.db' AS evil",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "PRAGMA journal_mode=WAL",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "PRAGMA user_version=42", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "-- hi\nDELETE FROM t", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "/* hi */ INSERT INTO t(id, name) VALUES (9, 'x')",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "WITH x AS (SELECT 1) DELETE FROM t",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1; DROP TABLE t;",
      format: "json",
      readOnly: true,
    },
    weight: 2,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT 1; INSERT INTO t(id, name) VALUES (9, 'x');",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "PRAGMA wal_checkpoint(TRUNCATE)",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "ANALYZE", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "REINDEX", format: "json", readOnly: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "REPLACE INTO t(id, name) VALUES (1, 'x')",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT $x$; DELETE FROM t; --$x$",
      format: "json",
      readOnly: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "PRAGMA foreign_key_check", format: "json", readOnly: true },
    weight: 1,
  },

  // --- --tables ---
  { action: { tag: "tables", target: "main", format: "json" }, weight: 5 },
  { action: { tag: "tables", target: "main", format: "csv" }, weight: 1 },
  { action: { tag: "tables", target: "main", format: "tsv" }, weight: 1 },
  { action: { tag: "tables", target: "main", format: "table" }, weight: 1 },
  { action: { tag: "tables", target: "corrupt", format: "json", expectCleanError: true }, weight: 1 },
  { action: { tag: "tables", target: "missing", format: "json", expectCleanError: true }, weight: 1 },
  {
    action: { tag: "tables", target: "memory", format: "json", expectMemoryOk: true },
    weight: 3,
  },

  // --- error handling: corrupt DB, missing DB, syntax errors ---
  {
    action: { tag: "query", target: "corrupt", sql: "SELECT 1", format: "json", expectCleanError: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "corrupt",
      sql: "SELECT 1",
      format: "json",
      readOnly: true,
      expectCleanError: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "SELEC 1", format: "json", expectCleanError: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "main",
      sql: "SELECT * FROM nonexistent_table",
      format: "json",
      expectCleanError: true,
    },
    weight: 1,
  },
  {
    action: { tag: "query", target: "main", sql: "", format: "json", expectCleanError: true },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "missing",
      sql: "SELECT 1",
      format: "json",
      expectMissingDbError: true,
    },
    weight: 4,
  },
  {
    action: {
      tag: "query",
      target: "missing",
      sql: "SELECT 1",
      format: "json",
      readOnly: true,
      expectCleanError: true,
    },
    weight: 1,
  },
  {
    action: {
      tag: "query",
      target: "missing",
      sql: "SELECT * FROM t",
      format: "json",
      expectCleanError: true,
    },
    weight: 1,
  },

  // --- :memory: documented source ---
  {
    action: { tag: "query", target: "memory", sql: "SELECT 1 AS x", format: "json" },
    weight: 1,
  },
];

export default test<Act, State, { cli: typeof cli }>({
  id: "sqlite-query",
  maxSteps: 8,
  hosts: { cli },
  state: () => ({ last: null }),
  choices(): Choice<Act>[] {
    return ACTIONS.map(({ action, weight }) => choice<Act>({ ...action }, weight));
  },
  act(w, action) {
    w.hosts.cli.send(action);
  },
  reply(w, sent, reply) {
    w.state.last = { action: sent.action as Act, reply: reply as Reply };
  },
  check(w) {
    const last = w.state.last;
    if (!last) return;
    const { action, reply } = last;

    assert(reply.signal === null, "clean-exit", `process killed by signal ${reply.signal}`);
    if (reply.code !== 0) {
      assert(
        reply.code === 1 || reply.code === 2,
        "error-exit-code",
        `unexpected exit code ${reply.code} stderr=${reply.stderr}`,
      );
      assert(reply.stderr.length > 0, "error-stderr-nonempty", `exit ${reply.code} wrote no stderr`);
      assert(reply.stdout.length === 0, "error-stdout-empty", `exit ${reply.code} wrote stdout: ${reply.stdout}`);
    }

    const readOnly = action.tag === "tables" || (action.tag === "query" && action.readOnly === true);
    if (readOnly) {
      assert(
        reply.mutated === false,
        "readonly-no-mutation",
        `read-only command changed files\nbefore=${reply.before}\nafter=${reply.after}`,
      );
    }

    if (action.tag === "query") {
      if (action.pureSelect === true) {
        assert(
          reply.code === 0,
          "readonly-select-works",
          `pure SELECT failed with exit ${reply.code}: ${reply.stderr}`,
        );
      }
      if (action.expectMissingDbError === true) {
        assert(
          reply.code !== 0,
          "missing-db-exits-nonzero",
          `query on missing DB exited 0: stdout=${reply.stdout}`,
        );
      }
      if (action.expectCleanError === true) {
        assert(
          reply.code !== 0,
          "expected-error-exit",
          `expected clean error but exited 0: stdout=${reply.stdout}`,
        );
      }
      if (action.format === "json" && reply.code === 0) {
        let ok = true;
        try {
          JSON.parse(reply.stdout);
        } catch {
          ok = false;
        }
        assert(ok, "json-valid", `stdout is not valid JSON: ${reply.stdout.slice(0, 400)}`);
      }
      return;
    }

    // --tables
    if (action.expectMemoryOk === true) {
      assert(
        reply.code === 0,
        "memory-tables-works",
        `--tables on :memory: failed with exit ${reply.code}: ${reply.stderr}`,
      );
    }
    if (action.expectCleanError === true) {
      assert(
        reply.code !== 0,
        "expected-error-exit",
        `expected clean error but exited 0: stdout=${reply.stdout}`,
      );
    }
    if (action.target === "main") {
      assert(
        reply.code === 0,
        "tables-main-exits-zero",
        `--tables on main DB failed with exit ${reply.code}: ${reply.stderr}`,
      );
      if (reply.code === 0 && action.format === "json") {
        let parsed: unknown;
        let ok = true;
        try {
          parsed = JSON.parse(reply.stdout);
        } catch {
          ok = false;
        }
        assert(ok, "json-valid", `--tables stdout is not valid JSON: ${reply.stdout.slice(0, 400)}`);
        if (ok && Array.isArray(parsed) && reply.expectedTables !== null) {
          const actual = sortTables(
            parsed.map((row: unknown) => {
              const r = row as { name?: unknown; kind?: unknown };
              return { name: String(r.name ?? ""), kind: String(r.kind ?? "") };
            }),
          );
          const expected = reply.expectedTables;
          assert(
            JSON.stringify(actual) === JSON.stringify(expected),
            "tables-match-schema",
            `--tables mismatch: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
          );
        }
      }
    }
    if (action.target === "memory" && action.expectMemoryOk === true && reply.code === 0 && action.format === "json") {
      let parsed: unknown;
      let ok = true;
      try {
        parsed = JSON.parse(reply.stdout);
      } catch {
        ok = false;
      }
      assert(ok, "json-valid", `--tables :memory: stdout is not valid JSON: ${reply.stdout}`);
      if (ok) {
        assert(
          Array.isArray(parsed) && parsed.length === 0,
          "memory-tables-match",
          `--tables on empty :memory: should be [], got ${reply.stdout}`,
        );
      }
    }
  },
});
