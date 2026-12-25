#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  inferSchema,
  detectAnomalies,
  generateSchema,
  SUPPORTED_FORMATS,
  validateAgainstSchema,
  generateHtmlReport,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));

const HELP_TEXT = `csv-schema-inferrer v${pkg.version}
Zero-dependency streaming CSV/TSV/JSONL schema inference, anomaly hunting, and code generation.

USAGE:
  csv-schema-inferrer profile <file> [options]
  csv-schema-inferrer generate <file> --format <format> [options]
  csv-schema-inferrer validate <file> --schema <schema.json> [options]
  csv-schema-inferrer report <file> --out <report.html> [options]

FORMATS (--format):
  postgres | sqlite | duckdb | ts | zod | jsonschema

OPTIONS:
  --format <fmt>          Target format for 'generate'
  --schema <path>         JSON Schema file for 'validate'
  --out <path>            Write output to file (required for 'report', optional for 'generate')
  --delimiter <char>      Force delimiter (e.g. ",", "\\t", ";", "|")
  --table <name>          Override inferred SQL/TS table name
  --no-header             Treat first row as data (auto-generates col_1, col_2...)
  --strict                Strict mode (only empty string is null; "N/A" triggers type drift)
  --fail-on-anomalies     Exit with code 2 if any error/warning anomalies are detected
  --json                  Output machine-readable JSON (for 'profile' and 'validate')
  --max-errors <n>        Max violations to print in 'validate' (default: 50)
  -v, --version           Print version
  -h, --help              Show this help
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {
    format: null,
    schema: null,
    out: null,
    delimiter: undefined,
    table: undefined,
    hasHeader: undefined,
    strict: false,
    failOnAnomalies: false,
    json: false,
    maxErrors: 50,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg === "--strict") {
      flags.strict = true;
    } else if (arg === "--fail-on-anomalies") {
      flags.failOnAnomalies = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--no-header") {
      flags.hasHeader = false;
    } else if (arg === "--format" || arg === "-f") {
      flags.format = argv[++i];
    } else if (arg === "--schema" || arg === "-s") {
      flags.schema = argv[++i];
    } else if (arg === "--out" || arg === "-o") {
      flags.out = argv[++i];
    } else if (arg === "--delimiter" || arg === "-d") {
      const raw = argv[++i];
      flags.delimiter = raw === "\\t" || raw === "tab" ? "\t" : raw;
    } else if (arg === "--table" || arg === "-t") {
      flags.table = argv[++i];
    } else if (arg === "--max-errors") {
      flags.maxErrors = Number(argv[++i]) || 50;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0], target: positionals[1], flags };
}

function writeOut(text) {
  process.stdout.write(text);
}

function formatProfileText(profile, anomalies) {
  const lines = [];
  const delimDisp = profile.delimiter === "\t" ? "TAB" : profile.delimiter === null ? "JSONL" : JSON.stringify(profile.delimiter);
  lines.push(`Dataset: ${profile.tableName} (${profile.source})`);
  lines.push(`Format: ${profile.format.toUpperCase()} | Delimiter: ${delimDisp} | Rows: ${profile.rowCount} | Columns: ${profile.columnCount} | Health: ${anomalies.healthScore}/100`);
  if (profile.primaryKeyCandidates.length > 0) {
    lines.push(`Primary Key Candidates: ${profile.primaryKeyCandidates.join(", ")}`);
  }
  lines.push("");

  const header = ["COLUMN", "TYPE", "NULL%", "DISTINCT", "DETAILS"];
  const rows = profile.columns.map((c) => {
    const typeStr = c.subtype ? `${c.type}(${c.subtype})` : c.type;
    const nullPct = `${(c.stats.nullRate * 100).toFixed(1)}%`;
    const distinct = `${c.stats.distinctCount}${c.stats.distinctCapped ? "+" : ""}`;
    let detail = "";
    if (c.stats.numeric) {
      detail = `min=${c.stats.numeric.min} med=${c.stats.numeric.median} max=${c.stats.numeric.max}`;
    } else if (c.enumValues) {
      detail = `enum[${c.enumValues.slice(0, 5).join(", ")}${c.enumValues.length > 5 ? ", ..." : ""}]`;
    } else {
      detail = `len ${c.stats.string.minLength}..${c.stats.string.maxLength}`;
    }
    if (c.isPrimaryKeyCandidate) detail += " [PK]";
    return [c.name, typeStr, nullPct, distinct, detail];
  });

  const widths = header.map((h, idx) => Math.max(h.length, ...rows.map((r) => r[idx].length)));
  const fmtRow = (r) => r.map((cell, idx) => cell.padEnd(widths[idx])).join("  ");
  lines.push(fmtRow(header));
  lines.push(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) lines.push(fmtRow(r));

  lines.push("");
  lines.push(`Anomalies: ${anomalies.totalAnomalies} total (${anomalies.countsBySeverity.error} errors, ${anomalies.countsBySeverity.warning} warnings, ${anomalies.countsBySeverity.info} info)`);
  if (anomalies.anomalies.length > 0) {
    for (const a of anomalies.anomalies.slice(0, 15)) {
      const col = a.column ? ` [${a.column}]` : "";
      lines.push(`  [${a.severity.toUpperCase()}] ${a.category} row ${a.rowNumber}${col}: ${a.message}`);
    }
    if (anomalies.totalAnomalies > 15) {
      lines.push(`  ... and ${anomalies.totalAnomalies - 15} more (use --json or 'report' for full list)`);
    }
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const { command, target, flags } = parseArgs(process.argv.slice(2));

  if (flags.version) {
    writeOut(`${pkg.version}\n`);
    return;
  }
  if (flags.help || !command) {
    writeOut(HELP_TEXT);
    return;
  }
  if (!target) {
    throw new Error(`Missing input file for command "${command}". Run with --help for usage.`);
  }
  if (!fs.existsSync(target)) {
    throw new Error(`File not found: ${target}`);
  }

  const commonOpts = {
    delimiter: flags.delimiter,
    hasHeader: flags.hasHeader,
    strict: flags.strict,
    tableName: flags.table,
  };

  if (command === "profile") {
    const profile = await inferSchema(target, commonOpts);
    const anomalies = await detectAnomalies(target, profile, commonOpts);
    if (flags.json) {
      writeOut(JSON.stringify({ profile, anomalies }, null, 2) + "\n");
    } else {
      writeOut(formatProfileText(profile, anomalies));
    }
    if (flags.failOnAnomalies && (anomalies.countsBySeverity.error > 0 || anomalies.countsBySeverity.warning > 0)) {
      process.exitCode = 2;
    }
    return;
  }

  if (command === "generate") {
    if (!flags.format) {
      throw new Error(`Missing --format. Supported: ${SUPPORTED_FORMATS.join(", ")}`);
    }
    const profile = await inferSchema(target, commonOpts);
    const output = generateSchema(profile, flags.format);
    if (flags.out) {
      fs.writeFileSync(flags.out, output, "utf8");
      writeOut(`Wrote ${flags.format} schema to ${flags.out}\n`);
    } else {
      writeOut(output);
    }
    if (flags.failOnAnomalies) {
      const anomalies = await detectAnomalies(target, profile, commonOpts);
      if (anomalies.countsBySeverity.error > 0 || anomalies.countsBySeverity.warning > 0) {
        process.exitCode = 2;
      }
    }
    return;
  }

  if (command === "validate") {
    if (!flags.schema) {
      throw new Error("Missing --schema <schema.json> for 'validate' command.");
    }
    const schemaJson = JSON.parse(fs.readFileSync(flags.schema, "utf8"));
    const result = await validateAgainstSchema(target, schemaJson, {
      ...commonOpts,
      maxViolations: flags.maxErrors,
    });
    if (flags.json) {
      writeOut(JSON.stringify(result, null, 2) + "\n");
    } else {
      writeOut(`Validation: ${result.valid ? "PASS" : "FAIL"} (${result.validRows}/${result.totalRows} rows valid, ${result.totalViolations} violations)\n`);
      if (result.missingColumns.length > 0) {
        writeOut(`  Missing required columns: ${result.missingColumns.join(", ")}\n`);
      }
      if (result.extraColumns.length > 0) {
        writeOut(`  Unexpected columns: ${result.extraColumns.join(", ")}\n`);
      }
      for (const v of result.violations.slice(0, flags.maxErrors)) {
        const col = v.column ? ` [${v.column}]` : "";
        writeOut(`  Row ${v.rowNumber}${col}: ${v.reason}\n`);
      }
    }
    if (!result.valid) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "report") {
    if (!flags.out) {
      throw new Error("Missing --out <file.html> for 'report' command.");
    }
    const profile = await inferSchema(target, commonOpts);
    const anomalies = await detectAnomalies(target, profile, commonOpts);
    const html = generateHtmlReport(profile, anomalies);
    fs.writeFileSync(flags.out, html, "utf8");
    writeOut(`Wrote interactive HTML report to ${flags.out} (Health Score: ${anomalies.healthScore}/100, ${anomalies.totalAnomalies} anomalies)\n`);
    if (flags.failOnAnomalies && (anomalies.countsBySeverity.error > 0 || anomalies.countsBySeverity.warning > 0)) {
      process.exitCode = 2;
    }
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
});
