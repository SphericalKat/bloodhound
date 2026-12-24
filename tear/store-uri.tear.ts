import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";

const BIN = fileURLToPath(new URL("../bloodhound", import.meta.url));

const SECRET_MARKERS = [
  "SUPER_SECRET_PASS",
  "SUPER%5FSECRET_PASS",
  "SUPER%5fSECRET_PASS",
  "%53UPER_SECRET_PASS",
  "SUPER%2FSECRET%3APASS%40X",
  "SUPER%2fSECRET%3aPASS%40X",
  "SUPER/SECRET:PASS@X",
  "SUPER%ZZ_PASS",
  "SUPER%2520SECRET",
  "SUPER%20SECRET",
  "p@ss:SUPER_SECRET_PASS",
];

type Format = "table" | "json" | "csv" | "tsv";

type CliAct = {
  tag: "cli";
  label: string;
  args: string[];
  expectStatus?: number | number[];
  expectJson?: boolean;
  expectContains?: string;
};

type PgFuzzAct = {
  tag: "pg-fuzz";
  scheme: "postgres" | "postgresql";
  user: string;
  password: string;
  authority: string;
  mode: "tables" | "query" | "browse";
  format: Format;
};

type SqlFuzzAct = {
  tag: "sql-fuzz";
  sql: string;
  format: Format;
};

type Act = CliAct | PgFuzzAct | SqlFuzzAct;

type Result = {
  label: string;
  status: number;
  signal: string;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  leaks: string[];
  homeFiles: string[];
  strayFiles: string[];
  expectStatus?: number | number[];
  expectJson: boolean;
  expectContains?: string;
};

type App = {
  work: string;
  home: string;
  last: Result;
};

type Snap = Result;

function cli(
  label: string,
  args: string[],
  opts: {
    expectStatus?: number | number[];
    expectJson?: boolean;
    expectContains?: string;
  } = {},
): CliAct {
  return { tag: "cli", label, args, ...opts };
}

const ACTIONS: CliAct[] = [
  // :memory: and sqlite://:memory:
  cli("memory-tables-json", [":memory:", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("sqlite-uri-memory-tables", ["sqlite://:memory:", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("memory-query-json", [":memory:", "--query", "SELECT 1 AS x", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: '"x"' }),
  cli("memory-query-create-json", [":memory:", "--query", "CREATE TABLE t(a INTEGER)", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("sqlite-uri-memory-query", ["sqlite://:memory:", "--query", "SELECT 1 AS x", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("memory-browse", [":memory:", "--browse"], { expectStatus: 2 }),

  // Paths, extensions, spaces, # and ?
  cli("csv-space-tables", ["my data.csv", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "my data" }),
  cli("csv-space-browse", ["my data.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-space-select-star", ["my data.csv", "--query", "SELECT *", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-space-quoted-ident", ["my data.csv", "--query", 'SELECT * FROM "my data"', "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-space-dir-browse", ["space dir/my data.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-parent-db-browse", ["foo.db/bar.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-parent-db-query", ["foo.db/bar.csv", "--query", "SELECT * FROM bar", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-uppercase-browse", ["UPPER.CSV", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-hash-browse", ["hash#file.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-question-browse", ["q?file.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("tsv-uppercase-browse", ["metrics.TSV", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("db-uppercase-tables", ["UPPER.DB", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "items" }),
  cli("csv-dash-double-dash", ["--", "-dash.csv", "--browse", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("csv-query-unsupported", ["data.csv", "--query", "SELECT id FROM data"], { expectStatus: 1 }),
  cli("csv-query-select-star", ["data.csv", "--query", "SELECT *", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Ada" }),
  cli("missing-db-tables", ["missing-tables.db", "--tables"], { expectStatus: 1 }),
  cli("missing-db-query", ["missing-query.db", "--query", "SELECT 1 AS x", "--format", "json"], { expectStatus: 1 }),
  cli("missing-db-create", ["missing-create.db", "--query", "CREATE TABLE t(a INTEGER)"], { expectStatus: 1 }),
  cli("missing-csv-browse", ["missing.csv", "--browse"], { expectStatus: 1 }),
  cli("dir-as-db-tables", ["dir.db", "--tables"], { expectStatus: 1 }),
  cli("dir-as-db-query", ["dir.db", "--query", "SELECT 1"], { expectStatus: 1 }),
  cli("unsupported-extension", ["notes.txt", "--tables"], { expectStatus: 2 }),
  cli("empty-target", ["", "--tables"], { expectStatus: 2 }),
  cli("whitespace-target-trimmed", ["   shop.db   ", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "items" }),

  // sqlite:// URI parsing and read-only query params
  cli("sqlite-uri-absolute", ["sqlite://$WORK/shop.db", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "items" }),
  cli("sqlite-uri-relative", ["sqlite://shop.db", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "items" }),
  cli("sqlite-uri-empty-path", ["sqlite://", "--tables"], { expectStatus: 2 }),
  cli("sqlite-uri-mode-ro-delete", ["sqlite://ro-test.db?mode=ro", "--query", "DELETE FROM items"], { expectStatus: 1 }),
  cli("sqlite-uri-readonly-true-delete", ["sqlite://ro-test.db?read_only=true", "--query", "DELETE FROM items"], { expectStatus: 1 }),
  cli("sqlite-uri-mode-RO-select", ["sqlite://ro-test.db?mode=RO", "--query", "SELECT COUNT(*) AS n FROM items", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "3" }),

  // SQLite tables/query output and formats
  cli("empty-db-tables-json", ["empty.db", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("shop-tables-json", ["shop.db", "--tables", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "items" }),
  cli("shop-query-json", ["shop.db", "--query", "SELECT id, name FROM items ORDER BY id", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "Apple" }),
  cli("shop-query-csv", ["shop.db", "--query", "SELECT id, name FROM items ORDER BY id", "--format", "csv"], { expectStatus: 0, expectContains: "id,name" }),
  cli("shop-query-table", ["shop.db", "--query", "SELECT id, name FROM items ORDER BY id", "--format", "table"], { expectStatus: 0, expectContains: "---" }),
  cli("shop-query-null-json", ["shop.db", "--query", "SELECT NULL AS x", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("shop-query-empty-json", ["shop.db", "--query", "SELECT id FROM items WHERE 0", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("shop-query-bad-sql", ["shop.db", "--query", "SELECT * FROM nope"], { expectStatus: 1 }),
  cli("shop-query-empty-sql", ["shop.db", "--query", ""], { expectStatus: 1 }),
  cli("shop-query-flag-like-sql", ["shop.db", "--query", "SELECT '--version' AS v", "--format", "json"], { expectStatus: 0, expectJson: true, expectContains: "--version" }),

  // CLI flag combinations
  cli("browse-on-db", ["shop.db", "--browse"], { expectStatus: 2 }),
  cli("tables-and-query", ["shop.db", "--tables", "--query", "SELECT 1"], { expectStatus: 2 }),
  cli("query-and-tables", ["shop.db", "--query", "SELECT 1", "--tables"], { expectStatus: 2 }),
  cli("query-missing-value", ["shop.db", "--query"], { expectStatus: 2 }),
  cli("format-missing-value", ["shop.db", "--tables", "--format"], { expectStatus: 2 }),
  cli("format-bogus", ["shop.db", "--tables", "--format", "bogus"], { expectStatus: 2 }),
  cli("format-uppercase", ["shop.db", "--tables", "--format", "JSON"], { expectStatus: 0, expectJson: true }),
  cli("format-before-target", ["--format", "json", "shop.db", "--tables"], { expectStatus: 0, expectJson: true }),
  cli("unknown-flag", ["shop.db", "--unknown"], { expectStatus: 2 }),
  cli("unknown-before-help", ["--bogus", "--help"], { expectStatus: 2 }),
  cli("extra-target", ["shop.db", "extra.db", "--tables"], { expectStatus: 2 }),
  cli("tables-missing-target", ["--tables"], { expectStatus: 2 }),
  cli("query-missing-target", ["--query", "SELECT 1"], { expectStatus: 2 }),
  cli("help", ["--help"], { expectStatus: 0, expectContains: "Usage:" }),
  cli("version", ["--version"], { expectStatus: 0, expectContains: "bloodhound 0.1.0" }),
  cli("read-only-before-delete", ["--read-only", "ro-test.db", "--query", "DELETE FROM items"], { expectStatus: 1 }),
  cli("read-only-after-delete", ["ro-test.db", "--query", "DELETE FROM items", "--read-only"], { expectStatus: 1 }),
  cli("read-only-tables", ["shop.db", "--tables", "--read-only", "--format", "json"], { expectStatus: 0, expectJson: true }),
  cli("read-only-csv-browse", ["data.csv", "--browse", "--read-only", "--format", "json"], { expectStatus: 0, expectJson: true }),

  // PostgreSQL password redaction and malformed URIs
  cli("pg-tables", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 1 }),
  cli("pg-query-json", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db", "--query", "SELECT 1", "--format", "json"], { expectStatus: 1 }),
  cli("pg-read-only-delete", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db", "--read-only", "--query", "DELETE FROM items"], { expectStatus: 1 }),
  cli("pg-bad-port-alpha", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:abc/db", "--tables"], { expectStatus: 2 }),
  cli("pg-bad-port-range", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:99999/db", "--tables"], { expectStatus: 2 }),
  cli("pg-empty-user", ["postgres://:SUPER_SECRET_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 2 }),
  cli("pg-empty-password", ["postgres://user:@127.0.0.1:1/db", "--tables"], { expectStatus: 1 }),
  cli("pg-special-password", ["postgres://user:p@ss:SUPER_SECRET_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 2 }),
  cli("pg-percent-password", ["postgres://user:SUPER%5FSECRET_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 1 }),
  cli("pg-percent-special-bad-ssl", ["postgres://user:SUPER%2FSECRET%3APASS%40X@127.0.0.1:1/db?sslmode=bogus", "--tables"], { expectStatus: 2 }),
  cli("pg-percent-invalid", ["postgres://user:SUPER%ZZ_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 2 }),
  cli("pg-bad-sslmode", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db?sslmode=bogus", "--tables"], { expectStatus: 2 }),
  cli("pg-bad-connect-timeout", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db?connect_timeout=abc", "--tables"], { expectStatus: 2 }),
  cli("pg-unknown-password-param", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db?password=SUPER_SECRET_PASS", "--tables"], { expectStatus: 2 }),
  cli("pg-uppercase-scheme", ["POSTGRES://user:SUPER_SECRET_PASS@127.0.0.1:1/db", "--tables"], { expectStatus: 1 }),
  cli("pg-ipv6", ["postgres://user:SUPER_SECRET_PASS@[::1]:1/db", "--tables"], { expectStatus: 1 }),
  cli("pg-bad-database-percent", ["postgres://user:SUPER_SECRET_PASS@127.0.0.1:1/db%ZZ", "--tables"], { expectStatus: 2 }),
];

const pgFuzz = generated<Act>(
  "pg-uri-fuzz",
  g.object({
    tag: g.constant("pg-fuzz"),
    scheme: g.element(["postgres", "postgresql"]),
    user: g.element(["user", "alice", "", "u@x", "u:x"]),
    password: g.element([
      "SUPER_SECRET_PASS",
      "p@ss:SUPER_SECRET_PASS",
      "SUPER_SECRET_PASS/extra",
      "SUPER_SECRET_PASS?x",
      "SUPER_SECRET_PASS#x",
      "SUPER%5FSECRET_PASS",
      "SUPER%5fSECRET_PASS",
      "%53UPER_SECRET_PASS",
      "SUPER%2FSECRET%3APASS%40X",
      "SUPER%ZZ_PASS",
      "SUPER%2520SECRET",
    ]),
    authority: g.element([
      "127.0.0.1:1/db",
      "127.0.0.1:1",
      "127.0.0.1:abc/db",
      "127.0.0.1:99999/db",
      "/db",
      ":5432/db",
      "[::1]:1/db",
      "127.0.0.1:1/db#frag",
      "127.0.0.1:1/db?sslmode=bogus",
      "127.0.0.1:1/db?connect_timeout=abc",
      "127.0.0.1:1/db?password=SUPER_SECRET_PASS",
      "127.0.0.1:1/db?sslmode=disable",
    ]),
    mode: g.element(["tables", "query", "browse"]),
    format: g.element(["table", "json", "csv", "tsv"]),
  }),
  5,
);

const sqlFuzz = generated<Act>(
  "sql-json-fuzz",
  g.object({
    tag: g.constant("sql-fuzz"),
    sql: g.element([
      "SELECT 1 AS x",
      "SELECT NULL AS x",
      'SELECT \'a"b\' AS x',
      "SELECT 'it''s' AS x",
      'SELECT 1 AS "a b"',
      "SELECT 1.5 AS f",
      "SELECT -0.0 AS z",
      "SELECT char(10) AS nl",
      "SELECT char(9) AS tab",
      "SELECT '\\' AS bs",
      "SELECT x'00ff' AS b",
      "SELECT zeroblob(4) AS b",
      "SELECT 1; SELECT 2",
      "SELECT * FROM nope",
      "SELECT 1 AS x -- comment",
      "-- comment only",
      "   ",
      "",
      "SELECT 'hello, world' AS s",
      'SELECT \'a,b\' AS s, \'c"d\' AS q',
      "SELECT 'émoji 😀' AS u",
      "SELECT 9223372036854775807 AS big",
      "SELECT json('{\"a\":1}') AS j",
      "SELECT true AS t, false AS f",
      "SELECT 1 AS x UNION ALL SELECT 2",
    ]),
    format: g.element(["table", "json", "csv", "tsv"]),
  }),
  5,
);

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function scanLeaks(app: App): { leaks: string[]; homeFiles: string[] } {
  const files = walkFiles(app.home);
  const fallback = path.join(app.work, ".bloodhound-store.json");
  if (fs.existsSync(fallback)) files.push(fallback);
  const leaks: string[] = [];
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    for (const marker of SECRET_MARKERS) {
      if (bytes.includes(Buffer.from(marker, "utf8"))) leaks.push(`${path.basename(file)}:${marker}`);
    }
  }
  return { leaks, homeFiles: walkFiles(app.home).map((f) => path.relative(app.home, f)) };
}

function buildArgs(app: App, action: Act): { args: string[]; label: string; expectStatus?: number | number[]; expectJson: boolean; expectContains?: string } {
  if (action.tag === "cli") {
    return {
      label: action.label,
      args: action.args.map((a) => a.replaceAll("$WORK", app.work)),
      expectStatus: action.expectStatus,
      expectJson: action.expectJson === true,
      expectContains: action.expectContains,
    };
  }
  if (action.tag === "pg-fuzz") {
    const uri = `${action.scheme}://${action.user}:${action.password}@${action.authority}`;
    const args = [uri];
    if (action.mode === "tables") args.push("--tables");
    else if (action.mode === "query") args.push("--query", "SELECT 1");
    else args.push("--browse");
    args.push("--format", action.format);
    return { label: `pg-fuzz:${uri} [${action.mode},${action.format}]`, args, expectStatus: [1, 2], expectJson: false };
  }
  return {
    label: `sql-fuzz:${JSON.stringify(action.sql)} [${action.format}]`,
    args: ["shop.db", "--query", action.sql, "--format", action.format],
    expectStatus: [0, 1],
    expectJson: action.format === "json",
  };
}

function writeCsv(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeDb(file: string) {
  const db = new Database(file);
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL); CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items (id, name, price) VALUES (1, 'Apple', 1.5), (2, 'Banana', 0.75), (3, 'Cherry', 4.0); INSERT INTO tags (id, label) VALUES (1, 'fruit');");
  db.close();
}

const cliHost = host<App, Act, Result, Snap>({
  open(ctx) {
    const base = path.join(ctx.dataDir, "store-uri");
    fs.mkdirSync(base, { recursive: true });
    const root = fs.mkdtempSync(path.join(base, "trial-"));
    const work = path.join(root, "work");
    const home = path.join(root, "home");
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    makeDb(path.join(work, "shop.db"));
    fs.copyFileSync(path.join(work, "shop.db"), path.join(work, "UPPER.DB"));
    fs.copyFileSync(path.join(work, "shop.db"), path.join(work, "ro-test.db"));
    new Database(path.join(work, "empty.db")).close();
    writeCsv(path.join(work, "data.csv"), "id,name\n1,Ada\n2,Grace\n");
    writeCsv(path.join(work, "UPPER.CSV"), "id,name\n1,Ada\n2,Grace\n");
    writeCsv(path.join(work, "metrics.TSV"), "id\tname\n1\tAda\n2\tGrace\n");
    writeCsv(path.join(work, "my data.csv"), "id,name\n1,Ada\n2,Grace\n");
    writeCsv(path.join(work, "space dir", "my data.csv"), "id,name\n1,Ada\n2,Grace\n");
    writeCsv(path.join(work, "foo.db", "bar.csv"), "id,name\n1,Ada\n2,Grace\n");
    writeCsv(path.join(work, "hash#file.csv"), "id,name\n1,Ada\n");
    writeCsv(path.join(work, "q?file.csv"), "id,name\n1,Ada\n");
    writeCsv(path.join(work, "-dash.csv"), "id,name\n1,Ada\n");
    writeCsv(path.join(work, "notes.txt"), "not a database\n");
    fs.mkdirSync(path.join(work, "dir.db"), { recursive: true });
    fs.writeFileSync(path.join(work, "dir.db", "inner.txt"), "x\n");

    const boot: Result = {
      label: "boot",
      status: 0,
      signal: "",
      timedOut: false,
      stdout: "",
      stderr: "",
      leaks: [],
      homeFiles: [],
      strayFiles: [],
      expectStatus: 0,
      expectJson: false,
    };
    return { work, home, last: boot };
  },
  act(app, action) {
    for (const name of [":memory:", "missing-create.db"]) {
      fs.rmSync(path.join(app.work, name), { recursive: true, force: true });
    }
    fs.copyFileSync(path.join(app.work, "shop.db"), path.join(app.work, "ro-test.db"));
    const spec = buildArgs(app, action);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: app.home,
      XDG_CONFIG_HOME: path.join(app.home, ".config"),
    };
    const res = spawnSync(BIN, spec.args, {
      cwd: app.work,
      env,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const scanned = scanLeaks(app);
    const strayFiles = [":memory:", "missing-create.db"].filter((name) => fs.existsSync(path.join(app.work, name)));
    const result: Result = {
      label: spec.label,
      status: res.status ?? -1,
      signal: res.signal ?? "",
      timedOut: res.error !== undefined && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT",
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      leaks: scanned.leaks,
      homeFiles: scanned.homeFiles,
      strayFiles,
      expectStatus: spec.expectStatus,
      expectJson: spec.expectJson,
      expectContains: spec.expectContains,
    };
    app.last = result;
    return result;
  },
  observe(app) {
    return app.last;
  },
  close(app) {
    fs.rmSync(path.dirname(app.work), { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { cli: typeof cliHost }>({
  id: "store-uri-cli",
  description: "CLI URI/path dispatch, flag parsing, JSON output, and PostgreSQL password redaction",
  maxSteps: 4,
  hosts: { cli: cliHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [...ACTIONS.map((a) => choice<Act>(a)), pgFuzz, sqlFuzz];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Result;
    assert(r !== null && typeof r === "object", "reply-shape", `reply to ${sent.id} was not a result object`);
  },
  check(w) {
    const r = w.snapshots.cli;
    if (r.label === "boot") return;
    assert(r.strayFiles.length === 0, "no-stray-db-files", `${r.label}: created stray database file(s) ${r.strayFiles.join(", ")} in the working directory`);
    assert(r.status !== 101, "no-blood-trap", `${r.label}: Blood trapped with exit 101; stderr=${r.stderr.slice(0, 500)}`);
    assert(!r.timedOut && r.signal === "", "no-timeout-or-signal", `${r.label}: status=${r.status} signal=${r.signal} timedOut=${r.timedOut}; stderr=${r.stderr.slice(0, 300)}`);
    assert(r.status === 0 || r.status === 1 || r.status === 2, "exit-code-in-range", `${r.label}: unexpected exit ${r.status}; stderr=${r.stderr.slice(0, 300)}`);
    if (r.status !== 0) {
      assert(r.stdout.length === 0, "no-stdout-on-error", `${r.label}: exit ${r.status} wrote stdout ${JSON.stringify(r.stdout.slice(0, 300))}`);
      assert(r.stderr.trim().length > 0, "stderr-on-error", `${r.label}: exit ${r.status} wrote no stderr`);
    } else {
      assert(r.stderr.length === 0, "quiet-stderr-on-success", `${r.label}: exit 0 wrote stderr ${JSON.stringify(r.stderr.slice(0, 300))}`);
    }
    for (const marker of SECRET_MARKERS) {
      assert(!r.stdout.includes(marker), "password-not-in-stdout", `${r.label}: stdout leaked password marker ${marker}: ${r.stdout.slice(0, 500)}`);
      assert(!r.stderr.includes(marker), "password-not-in-stderr", `${r.label}: stderr leaked password marker ${marker}: ${r.stderr.slice(0, 500)}`);
      assert(!r.leaks.some((l) => l.endsWith(`:${marker}`)), "password-not-in-config", `${r.label}: config under HOME leaked password marker ${marker}: ${r.leaks.join(", ")}`);
    }
    if (r.expectStatus !== undefined) {
      const ok = Array.isArray(r.expectStatus) ? r.expectStatus.includes(r.status) : r.status === r.expectStatus;
      assert(ok, "expected-exit", `${r.label}: expected exit ${Array.isArray(r.expectStatus) ? r.expectStatus.join(" or ") : r.expectStatus}, got ${r.status}; stdout=${JSON.stringify(r.stdout.slice(0, 200))}; stderr=${JSON.stringify(r.stderr.slice(0, 300))}`);
    }
    if (r.expectJson && r.status === 0) {
      let parsed = false;
      try {
        JSON.parse(r.stdout);
        parsed = true;
      } catch (e) {
        parsed = false;
      }
      assert(parsed, "valid-json", `${r.label}: exit 0 with --format json produced invalid JSON: ${JSON.stringify(r.stdout.slice(0, 500))}`);
    }
    if (r.expectContains !== undefined && r.status === 0) {
      assert(r.stdout.includes(r.expectContains), "expected-output", `${r.label}: stdout missing ${JSON.stringify(r.expectContains)}; got ${JSON.stringify(r.stdout.slice(0, 500))}`);
    }
  },
});
