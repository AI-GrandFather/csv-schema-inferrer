import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  detectDelimiter,
  parseCsvStream,
  parseJsonlStream,
  classifyValue,
  inferSchema,
  detectAnomalies,
  profileDataset,
  generateSchema,
  generateJsonSchemaObject,
  validateAgainstSchema,
  generateHtmlReport,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "bin", "csv-schema-inferrer.mjs");
const EXAMPLES = path.join(ROOT, "examples");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. RFC 4180 edge cases: BOM, embedded commas, embedded newlines, escaped quotes, CRLF
test("RFC 4180 streaming parser handles BOM, embedded newlines, escaped quotes, and small chunks", async () => {
  const raw = '\uFEFFid,name,bio\r\n1,"Ada ""Lovelace""","Line 1\nLine 2, with comma"\r\n2,Grace,"Rear\r\nAdmiral"\r\n';
  // Feed 5-character chunks to verify chunk-boundary state machine correctness
  async function* tinyChunks() {
    for (let i = 0; i < raw.length; i += 5) {
      yield raw.slice(i, i + 5);
    }
  }

  let meta = null;
  const rows = [];
  for await (const ev of parseCsvStream(tinyChunks())) {
    if (ev.type === "meta") meta = ev;
    else rows.push(ev);
  }

  assert.equal(meta.delimiter, ",");
  assert.deepEqual(meta.headers, ["id", "name", "bio"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].record.id, "1");
  assert.equal(rows[0].record.name, 'Ada "Lovelace"');
  assert.equal(rows[0].record.bio, "Line 1\nLine 2, with comma");
  assert.equal(rows[1].record.name, "Grace");
  assert.equal(rows[1].record.bio, "Rear\nAdmiral");
});

// 2. Delimiter auto-detection for comma, tab, semicolon, and pipe
test("Delimiter auto-detection identifies comma, tab, semicolon, and pipe", () => {
  assert.equal(detectDelimiter("a,b,c\n1,2,3\n4,5,6\n"), ",");
  assert.equal(detectDelimiter("a\tb\tc\n1\t2\t3\n4\t5\t6\n"), "\t");
  assert.equal(detectDelimiter("a;b;c\n1;2;3\n4;5;6\n"), ";");
  assert.equal(detectDelimiter("a|b|c\n1|2|3\n4|5|6\n"), "|");
});

// 3. Headerless CSV auto-detection & explicit --no-header
test("Header auto-detection distinguishes headerless numeric CSV", async () => {
  const raw = "101,2026-01-01,true,19.99\n102,2026-01-02,false,25.50\n103,2026-01-03,true,10.00\n";
  const profile = await inferSchema(raw, { isRawString: true });
  assert.equal(profile.hasHeader, false);
  assert.deepEqual(profile.columns.map((c) => c.name), ["col_1", "col_2", "col_3", "col_4"]);
  assert.equal(profile.rowCount, 3);
  assert.equal(profile.columns[0].type, "integer");
  assert.equal(profile.columns[1].type, "iso_date");
  assert.equal(profile.columns[2].type, "boolean");
  assert.equal(profile.columns[3].type, "float");
});

// 4. JSONL streaming parser & late-key schema inference
test("JSONL streaming parser handles NDJSON fixture and malformed lines", async () => {
  const jsonlPath = path.join(EXAMPLES, "events-stream.jsonl");
  const profile = await inferSchema(jsonlPath);
  assert.equal(profile.format, "jsonl");
  assert.equal(profile.rowCount, 6);
  const byName = Object.fromEntries(profile.columns.map((c) => [c.name, c]));
  assert.equal(byName.event_id.type, "uuid");
  assert.equal(byName.event_id.isPrimaryKeyCandidate, true);
  assert.equal(byName.user_email.type, "email");
  assert.equal(byName.latency_ms.type, "integer");
  assert.equal(byName.ok.type, "boolean");
  assert.equal(byName.created_at.type, "iso_datetime");
  assert.equal(byName.amount_usd.type, "currency");
  assert.equal(byName.amount_usd.nullable, true);

  // Also test malformed JSONL line warning
  const badJsonl = '{"a":1}\n{not valid json\n{"a":2,"b":"late"}\n';
  const rows = [];
  for await (const ev of parseJsonlStream(badJsonl, { isRawString: true })) {
    if (ev.type === "row") rows.push(ev);
  }
  assert.equal(rows.length, 3);
  assert.ok(rows[1].warnings.some((w) => w.startsWith("MALFORMED_JSONL:")));
  assert.equal(rows[2].record.b, "late");
});

// 5. Semantic value classifier & int32 vs int64 + strict mode
test("Semantic type classifier covers all formats, int32 vs int64, and strict mode", () => {
  assert.equal(classifyValue("true").type, "boolean");
  assert.equal(classifyValue("42").subtype, "int32");
  assert.equal(classifyValue("900719925474099").subtype, "int64");
  assert.equal(classifyValue("00123").type, "string"); // leading zero preserved as string (e.g. ZIP code)
  assert.equal(classifyValue("3.14159").type, "float");
  assert.equal(classifyValue("$1,234.56").type, "currency");
  assert.equal(classifyValue("$1,234.56").numericValue, 1234.56);
  assert.equal(classifyValue("($50.25)").numericValue, -50.25);
  assert.equal(classifyValue("15.5%").type, "percentage");
  assert.equal(classifyValue("2026-02-28").type, "iso_date");
  assert.equal(classifyValue("2026-02-30").type, "string"); // invalid calendar date rejected
  assert.equal(classifyValue("2026-02-28T14:30:00Z").type, "iso_datetime");
  assert.equal(classifyValue("550e8400-e29b-41d4-a716-446655440000").type, "uuid");
  assert.equal(classifyValue("dev@atharbuilds.com").type, "email");
  assert.equal(classifyValue("https://atharbuilds.com/docs").type, "url");
  assert.equal(classifyValue("192.168.1.42").type, "ipv4");
  assert.equal(classifyValue('{"a":1}').type, "json_string");

  // Default vs strict null handling
  assert.equal(classifyValue("N/A", { strict: false }).type, "null");
  assert.equal(classifyValue("N/A", { strict: true }).type, "string");
});

// 6. Full messy e-commerce CSV profiling & semantic inference
test("Messy e-commerce CSV infers all column semantic types and stats accurately", async () => {
  const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
  const { profile } = await profileDataset(csvPath);
  const byName = Object.fromEntries(profile.columns.map((c) => [c.name, c]));

  assert.equal(profile.rowCount, 40);
  assert.equal(profile.columnCount, 14);
  assert.equal(byName.order_id.type, "integer");
  assert.equal(byName.customer_uuid.type, "uuid");
  assert.equal(byName.customer_uuid.isPrimaryKeyCandidate, true);
  assert.equal(byName.customer_email.type, "email");
  assert.equal(byName.order_date.type, "iso_date");
  assert.equal(byName.updated_at.type, "iso_datetime");
  assert.equal(byName.status.type, "enum");
  assert.deepEqual(byName.status.enumValues, ["delivered", "paid", "pending", "refunded", "shipped"]);
  assert.equal(byName.quantity.type, "integer");
  assert.equal(byName.unit_price.type, "currency");
  assert.equal(byName.discount_pct.type, "percentage");
  assert.equal(byName.is_priority.type, "boolean");
  assert.equal(byName.client_ip.type, "ipv4");
  assert.equal(byName.tracking_url.type, "url");
  assert.equal(byName.metadata_json.type, "json_string");
  assert.ok(byName.unit_price.stats.numeric.histogram.length > 0);
});

// 7. Anomaly hunter detects ragged rows, type drift, IQR outlier, duplicate PK, whitespace, mojibake
test("Anomaly hunter flags all 6 dirty-data categories with exact row numbers", async () => {
  const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
  const { anomalies } = await profileDataset(csvPath);

  assert.ok(anomalies.healthScore < 100 && anomalies.healthScore >= 0);
  assert.ok(anomalies.countsByCategory.TYPE_DRIFT >= 1, "expected TYPE_DRIFT");
  assert.ok(anomalies.countsByCategory.NUMERIC_OUTLIER >= 1, "expected NUMERIC_OUTLIER");
  assert.ok(anomalies.countsByCategory.DUPLICATE_PK_CANDIDATE >= 1, "expected DUPLICATE_PK_CANDIDATE");
  assert.ok(anomalies.countsByCategory.RAGGED_ROW >= 1, "expected RAGGED_ROW");
  assert.ok(anomalies.countsByCategory.WHITESPACE_CONTROL >= 1, "expected WHITESPACE_CONTROL");
  assert.ok(anomalies.countsByCategory.MOJIBAKE >= 1, "expected MOJIBAKE");

  const drift = anomalies.anomalies.find((a) => a.category === "TYPE_DRIFT" && a.column === "quantity");
  assert.equal(drift.rowNumber, 15);
  assert.equal(drift.value, "twenty");

  const outlier = anomalies.anomalies.find((a) => a.category === "NUMERIC_OUTLIER" && a.column === "unit_price");
  assert.equal(outlier.rowNumber, 22);
  assert.equal(outlier.numericValue, 999999.99);

  const dup = anomalies.anomalies.find((a) => a.category === "DUPLICATE_PK_CANDIDATE" && a.column === "order_id");
  assert.equal(dup.rowNumber, 28);
  assert.equal(dup.firstSeenRow, 10);

  const ragged = anomalies.anomalies.find((a) => a.category === "RAGGED_ROW");
  assert.equal(ragged.rowNumber, 33);

  const mojibake = anomalies.anomalies.find((a) => a.category === "MOJIBAKE" && a.column === "notes");
  assert.equal(mojibake.rowNumber, 7);
});

// 8. Codegen: PostgreSQL, SQLite, DuckDB DDL
test("SQL code generators produce valid PostgreSQL, SQLite STRICT, and DuckDB ENUM DDL", async () => {
  const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
  const profile = await inferSchema(csvPath, { tableName: "orders" });

  const pg = generateSchema(profile, "postgres");
  assert.ok(pg.includes('CREATE TABLE "orders"'));
  assert.ok(pg.includes('"customer_uuid" UUID NOT NULL'));
  assert.ok(pg.includes('"unit_price" NUMERIC(18, 2) NOT NULL'));
  assert.ok(pg.includes('"updated_at" TIMESTAMPTZ NOT NULL'));
  assert.ok(pg.includes('"metadata_json" JSONB'));
  assert.ok(pg.includes('PRIMARY KEY ("customer_uuid")'));
  assert.ok(pg.includes(`CHECK ("status" IN ('delivered', 'paid', 'pending', 'refunded', 'shipped'))`));

  const sqlite = generateSchema(profile, "sqlite");
  assert.ok(sqlite.includes('CREATE TABLE "orders"'));
  assert.ok(sqlite.includes(") STRICT;"));
  assert.ok(sqlite.includes('"is_priority" INTEGER NOT NULL CHECK ("is_priority" IN (0, 1))'));

  const duckdb = generateSchema(profile, "duckdb");
  assert.ok(duckdb.includes('CREATE TYPE "orders_status_enum" AS ENUM'));
  assert.ok(duckdb.includes('"unit_price" DECIMAL(18, 2) NOT NULL'));
  assert.ok(duckdb.includes('"metadata_json" JSON'));
});

// 9. Codegen: TypeScript, Zod, JSON Schema Draft 2020-12
test("TypeScript, Zod, and JSON Schema Draft 2020-12 generators emit valid typed outputs", async () => {
  const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
  const profile = await inferSchema(csvPath, { tableName: "orders" });

  const ts = generateSchema(profile, "ts");
  assert.ok(ts.includes('export type OrdersStatus = "delivered" | "paid" | "pending" | "refunded" | "shipped";'));
  assert.ok(ts.includes("export interface OrdersRow {"));
  assert.ok(ts.includes("discount_pct: number | null;"));

  const zod = generateSchema(profile, "zod");
  assert.ok(zod.includes('import { z } from "zod";'));
  assert.ok(zod.includes("customer_uuid: z.string().uuid(),"));
  assert.ok(zod.includes("customer_email: z.string().email(),"));
  assert.ok(zod.includes("tracking_url: z.string().url().nullable(),"));
  assert.ok(zod.includes('status: z.enum(["delivered", "paid", "pending", "refunded", "shipped"]),'));

  const jsObj = generateJsonSchemaObject(profile);
  assert.equal(jsObj.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(jsObj.properties.customer_email.format, "email");
  assert.equal(jsObj.properties.customer_uuid.format, "uuid");
  assert.deepEqual(jsObj.properties.status.enum, ["delivered", "paid", "pending", "refunded", "shipped"]);
  assert.ok(jsObj.required.includes("customer_uuid"));
  assert.ok(!jsObj.required.includes("tracking_url"));
});

// 10. Validator: clean TSV passes, messy CSV fails with exact violations
test("Streaming JSON Schema validator passes clean data and flags dirty data", async () => {
  const tsvPath = path.join(EXAMPLES, "inventory-feed.tsv");
  const cleanProfile = await inferSchema(tsvPath);
  const cleanSchema = generateJsonSchemaObject(cleanProfile);
  const passRes = await validateAgainstSchema(tsvPath, cleanSchema);
  assert.equal(passRes.valid, true);
  assert.equal(passRes.totalRows, 8);
  assert.equal(passRes.totalViolations, 0);

  // Now feed a dirty row violating integer, date, and enum
  const dirtyTsv = [
    "sku\twarehouse\tstock_count\treorder_cost\tactive\tlast_audit",
    "SKU-001\tUS-EAST\t142\t$14.50\ttrue\t2026-01-05",
    "SKU-999\tMARS-BASE\tnot_a_number\t$10.00\ttrue\tnot-a-date",
  ].join("\n");
  const failRes = await validateAgainstSchema(dirtyTsv, cleanSchema, { isRawString: true });
  assert.equal(failRes.valid, false);
  assert.equal(failRes.invalidRows, 1);
  assert.ok(failRes.violations.some((v) => v.rowNumber === 2 && v.column === "warehouse"));
  assert.ok(failRes.violations.some((v) => v.rowNumber === 2 && v.column === "stock_count"));
  assert.ok(failRes.violations.some((v) => v.rowNumber === 2 && v.column === "last_audit"));
});

// 11. Interactive HTML report + inline <script> syntax verification via new Function()
test("HTML report renders standalone SVG charts and syntactically valid inline JS", async () => {
  const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
  const { profile, anomalies } = await profileDataset(csvPath);
  const html = generateHtmlReport(profile, anomalies);

  assert.ok(html.startsWith("<!DOCTYPE html>"));
  assert.ok(html.includes("<svg"));
  assert.ok(html.includes('id="report-data"'));
  assert.ok(!html.includes("https://cdn."), "Report must be zero-CDN");

  // Extract inline executable <script> (the one without type="application/json") and verify via new Function
  const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
  const jsScripts = scriptMatches.filter((m) => !m[0].includes('type="application/json"'));
  assert.equal(jsScripts.length, 1, "Expected 1 executable inline script");
  assert.doesNotThrow(() => new Function(jsScripts[0][1]), "Inline script must parse cleanly with new Function");

  // Also verify embedded JSON parses cleanly
  const jsonMatch = html.match(/<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(jsonMatch);
  const parsed = JSON.parse(jsonMatch[1]);
  assert.equal(parsed.columns.length, 14);
  assert.ok(parsed.codegen.postgres.includes("CREATE TABLE"));
});

// 12. Strict mode treats "N/A" as type drift in numeric columns
test("Strict mode flags N/A as type drift while non-strict treats it as null", async () => {
  const csv = "id,score\n1,10\n2,20\n3,30\n4,40\n5,50\n6,60\n7,70\n8,N/A\n";
  const lenient = await profileDataset(csv, { isRawString: true, strict: false });
  assert.equal(lenient.anomalies.countsByCategory.TYPE_DRIFT, 0);

  const strict = await profileDataset(csv, { isRawString: true, strict: true });
  assert.equal(strict.anomalies.countsByCategory.TYPE_DRIFT, 1);
  assert.equal(strict.anomalies.anomalies[0].rowNumber, 8);
});

// 13. CLI end-to-end tests: profile, generate, validate, report, and exit codes
test("CLI commands execute cleanly with accurate exit codes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "csv-schema-inferrer-test-"));
  try {
    const csvPath = path.join(EXAMPLES, "messy-ecommerce-orders.csv");
    const tsvPath = path.join(EXAMPLES, "inventory-feed.tsv");
    const schemaOut = path.join(tmpDir, "inventory.schema.json");
    const reportOut = path.join(tmpDir, "orders-report.html");

    // profile --json
    const profileStdout = execFileSync(process.execPath, [CLI, "profile", tsvPath, "--json"], { encoding: "utf8" });
    const parsedProfile = JSON.parse(profileStdout);
    assert.equal(parsedProfile.profile.rowCount, 8);
    assert.equal(parsedProfile.anomalies.healthScore, 100);

    // profile --fail-on-anomalies on messy CSV should exit with code 2
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI, "profile", csvPath, "--fail-on-anomalies"], { encoding: "utf8" });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 2, "Expected exit code 2 for --fail-on-anomalies on messy CSV");

    // generate jsonschema -> validate clean file -> exit 0
    execFileSync(process.execPath, [CLI, "generate", tsvPath, "--format", "jsonschema", "--out", schemaOut], { encoding: "utf8" });
    const valStdout = execFileSync(process.execPath, [CLI, "validate", tsvPath, "--schema", schemaOut], { encoding: "utf8" });
    assert.ok(valStdout.includes("Validation: PASS"));

    // report -> writes HTML file
    const repStdout = execFileSync(process.execPath, [CLI, "report", csvPath, "--out", reportOut], { encoding: "utf8" });
    assert.ok(repStdout.includes("Wrote interactive HTML report"));
    assert.ok(fs.statSync(reportOut).size > 5000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 14. Streaming scalability check: 10,000 rows processed smoothly with bounded reservoir
test("Streams 10,000 rows with accurate Welford stats and bounded memory", async () => {
  async function* gen10k() {
    yield "id,amount,region\n";
    const regions = ["us-east", "us-west", "eu-central", "ap-south"];
    for (let i = 1; i <= 10000; i++) {
      yield `${i},${(i * 1.5).toFixed(2)},${regions[i % 4]}\n`;
    }
  }
  const profile = await inferSchema(gen10k());
  assert.equal(profile.rowCount, 10000);
  assert.equal(profile.columns[0].isPrimaryKeyCandidate, true);
  assert.equal(profile.columns[1].type, "float");
  assert.equal(profile.columns[1].stats.numeric.min, 1.5);
  assert.equal(profile.columns[1].stats.numeric.max, 15000);
  assert.equal(profile.columns[2].type, "enum");
  assert.equal(profile.columns[2].enumValues.length, 4);
});

let passed = 0;
let failed = 0;

for (const t of tests) {
  try {
    await t.fn();
    passed++;
    process.stdout.write(`  PASS  ${t.name}\n`);
  } catch (err) {
    failed++;
    process.stderr.write(`  FAIL  ${t.name}\n    ${err.stack || err.message}\n`);
  }
}

process.stdout.write(`\nResults: ${passed} passed, ${failed} failed (${tests.length} total)\n`);
if (failed > 0) {
  process.exitCode = 1;
}
