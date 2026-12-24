// Low-state Tear model test for bloodhound's flat-file browser and exporters.
// Each action writes one synthetic file into an isolated temp directory, drives the real
// binary through --browse/--tables in every output format, and checks invariants in reply().

import { assert, choice, generated, g, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BIN = "/Users/sphericalkat/personal/bloodhound-wt/integration/bloodhound";
const BASE = "/private/var/folders/54/tnzn8jvj6q5glgyn8lzr55_00000gn/T/opencode/tear-file-export";

type Run = { code: number | null; out: string; err: string; signal: string | null };

function run(args: string[]): Run {
  const r = spawnSync(BIN, args, { encoding: "utf8", timeout: 10_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", signal: r.signal };
}

type BrowseReply = {
  kind: "browse";
  label: string;
  jsonCode: number | null;
  jsonErr: string;
  jsonValid: boolean;
  keyCounts: number[];
  rowCount: number;
  expectedCols: number;
  csvCode: number | null;
  tsvCode: number | null;
  tableCode: number | null;
  tablesCode: number | null;
  tablesValid: boolean;
  csvBackCode: number | null;
  csvBackErr: string;
  csvSame: boolean;
  tsvBackCode: number | null;
  tsvBackErr: string;
  tsvSame: boolean;
  jsonPreview: string;
  csvPreview: string;
  backPreview: string;
};

type ParquetReply = {
  kind: "parquet";
  label: string;
  expectOk: boolean;
  code: number | null;
  err: string;
  signal: string | null;
  outValid: boolean;
  rowCount: number;
  preview: string;
};

type Reply = BrowseReply | ParquetReply;

type Act =
  | { kind: "csv"; label: string; name: string; b64: string; expectedCols: number }
  | { kind: "parquet"; label: string; b64: string; expectOk: boolean }
  | { kind: "csv_gen"; label: string; seed: number; ncols: number; nrows: number; mode: number }
  | { kind: "parquet_fuzz"; label: string; seed: number; mode: number };

interface App {
  dir: string;
}

function trimPreview(s: string): string {
  return s.length > 240 ? s.slice(0, 240) + "…" : s;
}

function browseFile(dir: string, name: string, bytes: Buffer, expectedCols: number, label: string): BrowseReply {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  const isTsv = name.toLowerCase().endsWith(".tsv");
  const json = run([path, "--browse", "--format", "json"]);
  let parsed: unknown = null;
  let jsonValid = false;
  let keyCounts: number[] = [];
  let rowCount = 0;
  if (json.code === 0) {
    try {
      parsed = JSON.parse(json.out);
      jsonValid = Array.isArray(parsed);
      if (Array.isArray(parsed)) {
        rowCount = parsed.length;
        keyCounts = parsed.map((row) => (row && typeof row === "object" ? Object.keys(row as object).length : -1));
      }
    } catch {
      jsonValid = false;
    }
  }
  const csv = run([path, "--browse", "--format", "csv"]);
  const tsv = run([path, "--browse", "--format", "tsv"]);
  const table = run([path, "--browse", "--format", "table"]);
  const tables = run([path, "--tables", "--format", "json"]);
  let tablesValid = false;
  if (tables.code === 0) {
    try {
      const t = JSON.parse(tables.out);
      tablesValid = Array.isArray(t) && t.length === 1 && typeof t[0]?.name === "string";
    } catch {
      tablesValid = false;
    }
  }
  let csvBackCode: number | null = null;
  let csvBackErr = "";
  let csvSame = false;
  let csvPreview = "";
  let backPreview = "";
  if (csv.code === 0) {
    csvPreview = trimPreview(csv.out);
    const ep = join(dir, "exported-" + label.replace(/[^A-Za-z0-9_.-]/g, "_") + ".csv");
    writeFileSync(ep, csv.out);
    const back = run([ep, "--browse", "--format", "json"]);
    csvBackCode = back.code;
    csvBackErr = trimPreview(back.err);
    backPreview = trimPreview(back.out);
    csvSame = back.code === 0 && back.out === json.out;
  }
  let tsvBackCode: number | null = null;
  let tsvBackErr = "";
  let tsvSame = false;
  if (tsv.code === 0) {
    const ep = join(dir, "exported-" + label.replace(/[^A-Za-z0-9_.-]/g, "_") + ".tsv");
    writeFileSync(ep, tsv.out);
    const back = run([ep, "--browse", "--format", "json"]);
    tsvBackCode = back.code;
    tsvBackErr = trimPreview(back.err);
    tsvSame = back.code === 0 && back.out === json.out;
  }
  return {
    kind: "browse",
    label,
    jsonCode: json.code,
    jsonErr: trimPreview(json.err),
    jsonValid,
    keyCounts,
    rowCount,
    expectedCols,
    csvCode: csv.code,
    tsvCode: tsv.code,
    tableCode: table.code,
    tablesCode: tables.code,
    tablesValid,
    csvBackCode,
    csvBackErr,
    csvSame,
    tsvBackCode,
    tsvBackErr,
    tsvSame,
    jsonPreview: trimPreview(json.out),
    csvPreview,
    backPreview,
  };
}

function checkParquet(dir: string, name: string, bytes: Buffer, expectOk: boolean, label: string): ParquetReply {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  const r = run([path, "--browse", "--format", "json"]);
  let outValid = false;
  let rowCount = 0;
  if (r.code === 0) {
    try {
      const p = JSON.parse(r.out);
      outValid = Array.isArray(p);
      if (Array.isArray(p)) rowCount = p.length;
    } catch {
      outValid = false;
    }
  }
  return { kind: "parquet", label, expectOk, code: r.code, err: trimPreview(r.err), signal: r.signal, outValid, rowCount, preview: trimPreview(r.out) };
}

// Deterministic valid-CSV generator for the generated action: RFC-style quoting, BOM/CRLF options,
// ragged rows, duplicate-free headers, and values that exercise type inference and escaping.
function genCsv(seed: number, ncols: number, nrows: number, mode: number): { bytes: Buffer; expectedCols: number } {
  let s = (seed >>> 0) || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const tsv = (mode & 1) === 1;
  const delim = tsv ? "\t" : ",";
  const eol = (mode & 2) === 2 ? "\r\n" : "\n";
  const alphabet = ["a", "b", "1", "0", "-", "+", ".", "e", " ", ",", '"', "\t", "\n", "\r", "true", "FALSE", "null", "NaN", "Infinity", "00123", "1e309", "-0", "0x1f", "é", "😀", "\\", "|"];
  const randStr = (max: number) => {
    const n = rnd() % (max + 1);
    let o = "";
    for (let i = 0; i < n; i++) o += alphabet[rnd() % alphabet.length];
    return o;
  };
  const enc = (v: string) => (v.includes(delim) || v.includes('"') || v.includes("\n") || v.includes("\r") ? '"' + v.replace(/"/g, '""') + '"' : v);
  const cols = 1 + (ncols % 5);
  const rows = nrows % 7;
  let text = "";
  for (let c = 0; c < cols; c++) {
    if (c) text += delim;
    text += "h" + c;
  }
  text += eol;
  let expectedCols = cols;
  for (let r = 0; r < rows; r++) {
    let rc = cols;
    if (rnd() % 4 === 0) rc = Math.max(0, cols + (rnd() % 3) - 1);
    if (rnd() % 7 === 0) rc = cols + 1 + (rnd() % 2);
    expectedCols = Math.max(expectedCols, rc);
    for (let c = 0; c < rc; c++) {
      if (c) text += delim;
      text += enc(randStr(5));
    }
    text += eol;
  }
  const raw = Buffer.from(text, "utf8");
  const bytes = (mode & 4) === 4 ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]) : raw;
  return { bytes, expectedCols };
}

// Deterministic corrupt/truncated Parquet generator: either random bytes dressed with PAR1
// magic, or a mutation of the embedded minimal valid file.
function genParquetFuzz(seed: number, mode: number): Buffer {
  let s = (seed >>> 0) || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const rb = (n: number) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++) b[i] = rnd() & 255;
    return b;
  };
  if ((mode & 1) === 0) {
    const n = 8 + (rnd() % 96);
    const b = rb(n);
    b.write("PAR1", 0);
    b.write("PAR1", n - 4);
    const choiceLen = rnd() % 4;
    if (choiceLen === 0) b.writeUInt32LE(rnd() % n, n - 8);
    else if (choiceLen === 1) b.writeUInt32LE(n - 8, n - 8);
    else if (choiceLen === 2) b.writeUInt32LE(0xffffffff, n - 8);
    else b.writeUInt32LE(0x7ffffff0, n - 8);
    return b;
  }
  const valid = Buffer.from(VALID_PARQUET_B64, "base64");
  const b = Buffer.from(valid);
  const op = (mode >> 1) % 3;
  if (op === 0) return b.subarray(0, rnd() % b.length);
  if (op === 1) {
    const flips = 1 + (rnd() % 4);
    for (let k = 0; k < flips; k++) b[rnd() % b.length] ^= 1 << (rnd() % 8);
    return b;
  }
  const pos = rnd() % b.length;
  b[pos] = rnd() & 255;
  return b;
}

const VALID_PARQUET_B64 = "UEFSMRUAFSAVICwVBBUAFQYVBgAAAQAAAAAAAAACAAAAAAAAABUCGSxIBHJvb3QVAgAVBCUAGAJpZAAWBBkcGRwmCBwVBBkVABkYAmlkFQAWBBZCFkImCAAAFkIWBAAAOwAAAFBBUjE=";
const TRUNC_96 = "UEFSMRUAFSAVICwVBBUAFQYVBgAAAQAAAAAAAAACAAAAAAAAABUCGSxIBHJvb3QVAgAVBCUAGAJpZAAWBBkcGRwmCBwVBBkVABkYAmlkFQAWBBZCFkImCAAAFkIWBAAA";
const TRUNC_103 = "UEFSMRUAFSAVICwVBBUAFQYVBgAAAQAAAAAAAAACAAAAAAAAABUCGSxIBHJvb3QVAgAVBCUAGAJpZAAWBBkcGRwmCBwVBBkVABkYAmlkFQAWBBZCFkImCAAAFkIWBAAAOwAAAFBBUg==";
const FLIP_4 = "UEFSMeoAFSAVICwVBBUAFQYVBgAAAQAAAAAAAAACAAAAAAAAABUCGSxIBHJvb3QVAgAVBCUAGAJpZAAWBBkcGRwmCBwVBBkVABkYAmlkFQAWBBZCFkImCAAAFkIWBAAAOwAAAFBBUjE=";

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

const cli = host<App, Act, Reply>({
  open() {
    mkdirSync(BASE, { recursive: true });
    return { dir: mkdtempSync(join(BASE, "trial-")) };
  },
  act(app, action) {
    if (action.kind === "csv") {
      return browseFile(app.dir, action.name, Buffer.from(action.b64, "base64"), action.expectedCols, action.label);
    }
    if (action.kind === "csv_gen") {
      const g = genCsv(action.seed, action.ncols, action.nrows, action.mode);
      return browseFile(app.dir, (action.mode & 1) === 1 ? "gen.tsv" : "gen.csv", g.bytes, g.expectedCols, action.label);
    }
    if (action.kind === "parquet") {
      return checkParquet(app.dir, "fixed.parquet", Buffer.from(action.b64, "base64"), action.expectOk, action.label);
    }
    return checkParquet(app.dir, "fuzz.parquet", genParquetFuzz(action.seed, action.mode), false, action.label);
  },
  observe() {
    return {};
  },
  close(app) {
    rmSync(app.dir, { recursive: true, force: true });
  },
});

const FIXED_CSV: Act[] = [
  { kind: "csv", label: "empty-0-byte", name: "empty.csv", b64: "", expectedCols: 0 },
  { kind: "csv", label: "header-only", name: "hdr.csv", b64: b64("a,b\n"), expectedCols: 2 },
  { kind: "csv", label: "bom-crlf", name: "bom.csv", b64: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a,b\r\n1,x\r\n2,y\r\n")]).toString("base64"), expectedCols: 2 },
  { kind: "csv", label: "quotes-commas-newlines-tabs", name: "quote.csv", b64: b64('a,b\r\n"x,y","he said ""hi"""\r\n"line1\nline2","t\tab"\r\n'), expectedCols: 2 },
  { kind: "csv", label: "crlf-in-quoted-field", name: "crlfembed.csv", b64: b64('a,b\n"x\r\ny",2\n'), expectedCols: 2 },
  { kind: "csv", label: "ragged-fewer-and-more", name: "ragged.csv", b64: b64("a,b\n1\n2,3,4\n5,6\n"), expectedCols: 3 },
  { kind: "csv", label: "duplicate-headers-a-a", name: "dupe.csv", b64: b64("a,a\n1,2\n3,4\n"), expectedCols: 2 },
  { kind: "csv", label: "trimmed-headers-collide", name: "trimdupe.csv", b64: b64("a, a \n1,2\n"), expectedCols: 2 },
  { kind: "csv", label: "header-collides-with-generated-column_3", name: "collide.csv", b64: b64("a,column_3\n1,2\n3,4,5\n"), expectedCols: 3 },
  { kind: "csv", label: "leading-zero-looks-int", name: "leadzero.csv", b64: b64("s\n00123\n"), expectedCols: 1 },
  { kind: "csv", label: "float-looks-int", name: "floatint.csv", b64: b64("s\n2.0\n"), expectedCols: 1 },
  { kind: "csv", label: "scientific-notation", name: "scinot.csv", b64: b64("s\n1e3\n1.7976931348623157e308\n4.9406564584124654e-324\n"), expectedCols: 1 },
  { kind: "csv", label: "negative-zero", name: "negzero.csv", b64: b64("s\n-0\n-0.0\n"), expectedCols: 1 },
  { kind: "csv", label: "special-literals", name: "special.csv", b64: b64("s\n1e309\nNaN\nInfinity\ntrue\nfalse\nnull\n99999999999999999999999\n"), expectedCols: 1 },
  { kind: "csv", label: "empty-and-null-cells", name: "emptyval.csv", b64: b64('a,b\n,\n1,\n,2\n"",x\n'), expectedCols: 2 },
  { kind: "csv", label: "single-column-null-and-specials", name: "single.csv", b64: b64('s\n""\n"a,b"\nNULL\n'), expectedCols: 1 },
  { kind: "csv", label: "empty-headers-generated-names", name: "emptyhdr.csv", b64: b64(",,\n1,2,3\n"), expectedCols: 3 },
  { kind: "csv", label: "tsv-embedded-tabs-newlines-quotes", name: "tabs.tsv", b64: b64('a\tb\n"x\ty"\t"line1\nline2"\n"he said ""hi"""\t"c,d"\n'), expectedCols: 2 },
  { kind: "csv", label: "tsv-bom-crlf", name: "bom.tsv", b64: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\tb\r\n1\tx\r\n")]).toString("base64"), expectedCols: 2 },
  { kind: "csv", label: "invalid-utf8-cell", name: "badutf8.csv", b64: Buffer.concat([Buffer.from("a,b\n1,"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]).toString("base64"), expectedCols: 2 },
  { kind: "csv", label: "large-quoted-field-over-quote-threshold", name: "big.csv", b64: b64('a,b\n"' + "q,".repeat(40000) + '1",x\n'), expectedCols: 2 },
  { kind: "csv", label: "large-plain-field", name: "bigplain.csv", b64: b64("a,b\n" + "x".repeat(70000) + ",1\n"), expectedCols: 2 },
  { kind: "csv", label: "header-with-newline-quote-nul", name: "weirdhdr.csv", b64: Buffer.concat([Buffer.from('"a\nb","c""d",'), Buffer.from([0x65, 0x00, 0x66]), Buffer.from('\n1,2,3\n')]).toString("base64"), expectedCols: 3 },
  { kind: "csv", label: "blank-lines-skipped", name: "blanks.csv", b64: b64("a,b\n\n1,2\n\n\n3,4\n"), expectedCols: 2 },
];

const FIXED_PARQUET: Act[] = [
  { kind: "parquet", label: "valid-minimal-parquet", b64: VALID_PARQUET_B64, expectOk: true },
  { kind: "parquet", label: "empty-0-byte-parquet", b64: "", expectOk: false },
  { kind: "parquet", label: "PAR1-only", b64: Buffer.from("PAR1").toString("base64"), expectOk: false },
  { kind: "parquet", label: "PAR1PAR1", b64: Buffer.from("PAR1PAR1").toString("base64"), expectOk: false },
  { kind: "parquet", label: "garbage-footer-length", b64: Buffer.from("PAR1\x00\x00\x00\x01PAR1", "latin1").toString("base64"), expectOk: false },
  { kind: "parquet", label: "huge-claimed-footer-length", b64: Buffer.from("PAR1\xff\xff\xff\x7fPAR1", "latin1").toString("base64"), expectOk: false },
  { kind: "parquet", label: "max-u32-footer-length", b64: Buffer.from("PAR1\xff\xff\xff\xffPAR1", "latin1").toString("base64"), expectOk: false },
  { kind: "parquet", label: "truncated-to-96-bytes", b64: TRUNC_96, expectOk: false },
  { kind: "parquet", label: "truncated-to-103-bytes", b64: TRUNC_103, expectOk: false },
  { kind: "parquet", label: "flipped-page-header-byte", b64: FLIP_4, expectOk: false },
];

export default test<Act>({
  id: "file-export",
  maxSteps: 28,
  hosts: { cli },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const a of FIXED_CSV) {
      const weight = a.kind === "csv" && (a.label === "duplicate-headers-a-a" || a.label === "trimmed-headers-collide") ? 6 : a.kind === "csv" && a.label === "header-collides-with-generated-column_3" ? 3 : 1;
      out.push(choice(a, weight));
    }
    for (const a of FIXED_PARQUET) out.push(choice(a, 1));
    out.push(
      generated<Act>(
        "csv_gen",
        g.object({
          kind: g.constant("csv_gen" as const),
          label: g.constant("generated-csv"),
          seed: g.int(1, 0x7fffffff),
          ncols: g.int(1, 4),
          nrows: g.int(0, 6),
          mode: g.int(0, 7),
        }),
        4,
      ),
    );
    out.push(
      generated<Act>(
        "parquet_fuzz",
        g.object({
          kind: g.constant("parquet_fuzz" as const),
          label: g.constant("generated-corrupt-parquet"),
          seed: g.int(1, 0x7fffffff),
          mode: g.int(0, 11),
        }),
        4,
      ),
    );
    return out;
  },
  act(w, action) {
    w.hosts.cli.send(action);
  },
  reply(w, sent, rawReply) {
    const action = sent.action as Act;
    const r = rawReply as Reply;
    if (r.kind === "browse") {
      assert(r.jsonCode === 0, "browse-json-succeeds", `${r.label}: --browse --format json exited ${r.jsonCode}: ${r.jsonErr}`);
      assert(r.jsonValid, "browse-json-is-valid-json", `${r.label}: JSON output did not parse: ${r.jsonPreview}`);
      assert(r.csvCode === 0 && r.tsvCode === 0 && r.tableCode === 0, "all-browse-formats-succeed", `${r.label}: csv=${r.csvCode} tsv=${r.tsvCode} table=${r.tableCode}`);
      assert(r.tablesCode === 0 && r.tablesValid, "tables-json-succeeds", `${r.label}: --tables --format json exited ${r.tablesCode}`);
      // Every row object must carry one key per column. Duplicate headers (or a generated
      // column_N name colliding with a real header) collapse keys and lose values.
      for (let i = 0; i < r.keyCounts.length; i++) {
        assert(
          r.keyCounts[i] === r.expectedCols,
          "json-preserves-every-column",
          `${r.label}: row ${i} has ${r.keyCounts[i]} unique JSON keys for ${r.expectedCols} columns; output=${r.jsonPreview}`,
        );
      }
      assert(r.csvBackCode === 0, "csv-export-reparses", `${r.label}: exported CSV failed to re-browse (exit ${r.csvBackCode}): ${r.csvBackErr}; exported=${r.csvPreview}`);
      assert(r.csvSame, "csv-roundtrip-preserves-values", `${r.label}: re-browsing exported CSV changed JSON output; original=${r.jsonPreview} exported=${r.csvPreview} re-browsed=${r.backPreview}`);
      assert(r.tsvBackCode === 0, "tsv-export-reparses", `${r.label}: exported TSV failed to re-browse (exit ${r.tsvBackCode}): ${r.tsvBackErr}`);
      assert(r.tsvSame, "tsv-roundtrip-preserves-values", `${r.label}: re-browsing exported TSV changed JSON output; original=${r.jsonPreview} re-browsed=${r.backPreview}`);
      return;
    }
    // Parquet actions
    assert(!r.signal && r.code !== 101, "parquet-never-traps", `${r.label}: parquet browse trapped (exit ${r.code}, signal ${r.signal}): ${r.err}`);
    if (r.expectOk) {
      assert(r.code === 0, "valid-parquet-succeeds", `${r.label}: expected exit 0, got ${r.code}: ${r.err}`);
      assert(r.outValid && r.rowCount === 2, "valid-parquet-rows", `${r.label}: expected 2 valid JSON rows, got ${r.rowCount}: ${r.preview}`);
    } else if (action.kind === "parquet") {
      assert(r.code === 1, "corrupt-parquet-clean-failure", `${r.label}: expected clean exit 1, got ${r.code}: ${r.err}`);
      assert(r.err.trim().length > 0 && r.err.includes("Parquet"), "corrupt-parquet-error-message", `${r.label}: missing Parquet error message: ${JSON.stringify(r.err)}`);
    } else {
      assert(r.code === 0 || r.code === 1, "fuzzed-parquet-clean-exit", `${r.label}: unexpected exit ${r.code}: ${r.err}`);
      if (r.code === 1) assert(r.err.trim().length > 0, "fuzzed-parquet-error-message", `${r.label}: exit 1 without a message`);
      if (r.code === 0) assert(r.outValid, "fuzzed-parquet-json-valid", `${r.label}: exit 0 without valid JSON: ${r.preview}`);
    }
  },
});
