# csv-schema-inferrer

[![CI](https://github.com/AI-GrandFather/csv-schema-inferrer/actions/workflows/ci.yml/badge.svg)](https://github.com/AI-GrandFather/csv-schema-inferrer/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![npm](https://img.shields.io/npm/v/csv-schema-inferrer)](https://www.npmjs.com/package/csv-schema-inferrer)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Zero-dependency streaming CSV, TSV, and JSONL schema inference, data-quality anomaly detection, multi-target schema code generation, and offline interactive HTML reporting for Node.js 20+.

![Terminal demo of csv-schema-inferrer](docs/demo.svg)

Run it without cloning or installing (Node.js 20 or newer):

```bash
npx csv-schema-inferrer generate messy-ecommerce-orders.csv --format postgres
```

[What changed in the latest version](CHANGELOG.md)

## Why

Importing unknown CSV exports into PostgreSQL, DuckDB, SQLite, or TypeScript usually breaks on row 48,312: a currency string with commas, an unexpected `"twenty"` in an integer column, a ragged row, or UTF-8 mojibake. `csv-schema-inferrer` streams arbitrary files in constant memory, infers exact semantic types and distributions, pinpoints dirty rows by line number, validates files against JSON Schema, and generates ready-to-use DDL and runtime validators.

## Features

- **Streaming RFC 4180 CSV/TSV & JSONL parser** (`AsyncGenerator`) with UTF-8 BOM stripping, automatic delimiter detection (`,`, `\t`, `;`, `|`), header detection, embedded newlines/quotes, and ragged-row tracking.
- **Semantic type & statistics inference**: `boolean`, `integer` (`int32` vs `int64`), `float`, `currency`, `percentage`, `iso_date`, `iso_datetime`, `uuid`, `email`, `url`, `ipv4`, `enum`, `json_string`, `string`, and `null`. Computes exact online mean/stddev (Welford's algorithm), reservoir-sampled median/IQR/p95/histograms, top-K frequencies, and primary-key candidates.
- **Data-quality anomaly hunter**: detects ragged rows, type drift (including strict mode where `"N/A"` fails numeric columns), numeric outliers (Tukey IQR + Iglewicz-Hoaglin Modified Z-score), duplicate primary-key candidates, suspicious whitespace/control characters, and mojibake (`Ã©`, `â€™`, `\uFFFD`), producing a 0–100 Dataset Health Score.
- **6 schema code generators**: PostgreSQL DDL, SQLite `STRICT` DDL, DuckDB DDL (with native `ENUM` types), TypeScript interfaces, Zod schemas, and JSON Schema Draft 2020-12.
- **Streaming validator**: validates CSV/TSV/JSONL files against JSON Schema Draft 2020-12 with exact row numbers and CI exit codes.
- **Standalone HTML report**: zero-CDN report with health gauge, searchable column table, inline SVG histograms and category bars, anomaly browser, and copy-to-clipboard codegen tabs.

## Requirements

- Node.js 20.0.0 or newer
- Zero runtime dependencies

## CLI Usage

```bash
# Profile a CSV/TSV/JSONL file and print column stats + anomalies
node bin/csv-schema-inferrer.mjs profile examples/messy-ecommerce-orders.csv

# Machine-readable JSON profile + fail CI if errors/warnings exist (exit code 2)
node bin/csv-schema-inferrer.mjs profile examples/messy-ecommerce-orders.csv --json --fail-on-anomalies

# Generate schemas in any of the 6 formats
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format postgres
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format sqlite
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format duckdb
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format ts
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format zod
node bin/csv-schema-inferrer.mjs generate examples/messy-ecommerce-orders.csv --format jsonschema --out schema.json

# Validate a file against a JSON Schema
node bin/csv-schema-inferrer.mjs validate examples/inventory-feed.tsv --schema schema.json

# Build a standalone offline HTML data-quality report
node bin/csv-schema-inferrer.mjs report examples/messy-ecommerce-orders.csv --out report.html
```

### CLI Flags

| Flag | Description |
| --- | --- |
| `--format <fmt>` | Target format: `postgres`, `sqlite`, `duckdb`, `ts`, `zod`, `jsonschema` |
| `--schema <path>` | JSON Schema file for `validate` |
| `--out <path>` | Output file path (required for `report`, optional for `generate`) |
| `--delimiter <char>` | Override auto-detected delimiter (`,`, `\\t`, `;`, `|`) |
| `--table <name>` | Override derived SQL/TypeScript table name |
| `--no-header` | Treat the first row as data (`col_1`, `col_2`, ...) |
| `--strict` | Only empty strings count as null (`"N/A"` triggers type drift) |
| `--fail-on-anomalies` | Exit with code `2` if any error or warning anomalies are found |
| `--json` | Print JSON output for `profile` and `validate` |

## Programmatic API

```js
import {
  profileDataset,
  generateSchema,
  validateAgainstSchema,
  generateHtmlReport,
} from "csv-schema-inferrer";

const { profile, anomalies } = await profileDataset("./examples/messy-ecommerce-orders.csv");
console.log("Health score:", anomalies.healthScore);
console.log(generateSchema(profile, "postgres"));
console.log(generateSchema(profile, "zod"));

const html = generateHtmlReport(profile, anomalies);
```

## Architecture

- `src/parser.mjs` — Streaming RFC 4180 state-machine CSV/TSV parser and NDJSON/JSONL line parser.
- `src/inferrer.mjs` — Semantic classifier, widening rules, Welford online variance, reservoir quantiles, and enum/PK detection.
- `src/anomalies.mjs` — Streaming anomaly detector and health score model.
- `src/codegen.mjs` — PostgreSQL, SQLite, DuckDB, TypeScript, Zod, and JSON Schema Draft 2020-12 emitters.
- `src/validator.mjs` — Streaming JSON Schema Draft 2020-12 row validator.
- `src/report-html.mjs` — Self-contained HTML/SVG/JS report renderer.
- `bin/csv-schema-inferrer.mjs` — CLI entrypoint.

## Running Tests

```bash
npm test
```

## License

MIT © 2026 [Mian Muhammad Athar](https://atharbuilds.com)
