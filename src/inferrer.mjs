import fs from "node:fs";
import path from "node:path";
import { parseDataStream } from "./parser.mjs";

export const DEFAULT_NULL_TOKENS = new Set([
  "",
  "null",
  "NULL",
  "Null",
  "nil",
  "NIL",
  "none",
  "None",
  "NONE",
  "N/A",
  "n/a",
  "NA",
  "na",
  "NaN",
  "-",
]);

const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/i;
const CURRENCY_RE = /^(\()?([+-])?\s*(?:(\$|€|£|¥|₹|USD|EUR|GBP|CAD|AUD|JPY)\s*)?([+-])?([\d,]+(?:\.\d{1,4})?)\s*(USD|EUR|GBP|CAD|AUD|JPY)?(\))?$/;
const PERCENT_RE = /^([+-]?\d+(?:\.\d+)?)%$/;
const INTEGER_RE = /^[+-]?(?:0|[1-9]\d*)$/;
const FLOAT_RE = /^[+-]?(?:\d+\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)$/;
const BOOL_RE = /^(true|false|yes|no)$/i;

/**
 * Validate calendar date components (rejects e.g. 2026-02-30).
 */
function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Parse a currency string into { numericValue, currencySymbol } or null.
 * Requires an explicit currency symbol/code so plain numbers do not match.
 * @param {string} s
 */
export function parseCurrency(s) {
  const m = CURRENCY_RE.exec(s);
  if (!m) return null;
  const openParen = Boolean(m[1]);
  const closeParen = Boolean(m[7]);
  if (openParen !== closeParen) return null;
  const symbol = m[3] || m[6];
  if (!symbol) return null;
  const rawNum = m[5];
  if (!rawNum) return null;
  const neg = m[2] === "-" || m[4] === "-" || openParen;
  const num = Number(rawNum.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { numericValue: neg ? -num : num, currencySymbol: symbol };
}

/**
 * Parse a percentage string into a numeric value (e.g. "12.5%" -> 12.5) or null.
 * @param {string} s
 */
export function parsePercentage(s) {
  const m = PERCENT_RE.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : null;
}

/**
 * Classify a single raw cell string into its most specific semantic type.
 * @param {string} raw
 * @param {{ strict?: boolean, nullTokens?: Set<string> }} [options]
 * @returns {{
 *   type: string,
 *   subtype?: string,
 *   numericValue?: number,
 *   currencySymbol?: string
 * }}
 */
export function classifyValue(raw, options = {}) {
  if (raw === null || raw === undefined) return { type: "null" };
  const s = String(raw).trim();
  const strict = Boolean(options.strict);

  if (s === "") return { type: "null" };
  if (!strict) {
    const nullSet = options.nullTokens || DEFAULT_NULL_TOKENS;
    if (nullSet.has(s)) return { type: "null" };
  }

  if (BOOL_RE.test(s)) return { type: "boolean" };

  if (INTEGER_RE.test(s)) {
    try {
      const bi = BigInt(s);
      if (bi >= INT32_MIN && bi <= INT32_MAX) {
        return { type: "integer", subtype: "int32", numericValue: Number(s) };
      }
      if (bi >= INT64_MIN && bi <= INT64_MAX) {
        return { type: "integer", subtype: "int64", numericValue: Number(s) };
      }
    } catch {
      // fall through
    }
  }

  if (FLOAT_RE.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) {
      return { type: "float", numericValue: num };
    }
  }

  const cur = parseCurrency(s);
  if (cur) {
    return { type: "currency", numericValue: cur.numericValue, currencySymbol: cur.currencySymbol };
  }

  const pct = parsePercentage(s);
  if (pct !== null) {
    return { type: "percentage", numericValue: pct };
  }

  const dm = ISO_DATE_RE.exec(s);
  if (dm && isValidCalendarDate(Number(dm[1]), Number(dm[2]), Number(dm[3]))) {
    return { type: "iso_date" };
  }

  const dtm = ISO_DATETIME_RE.exec(s);
  if (dtm) {
    const y = Number(dtm[1]);
    const mo = Number(dtm[2]);
    const d = Number(dtm[3]);
    const hh = Number(dtm[4]);
    const mm = Number(dtm[5]);
    const ss = Number(dtm[6]);
    if (isValidCalendarDate(y, mo, d) && hh <= 23 && mm <= 59 && ss <= 60) {
      return { type: "iso_datetime" };
    }
  }

  if (UUID_RE.test(s)) return { type: "uuid" };
  if (EMAIL_RE.test(s)) return { type: "email" };
  if (IPV4_RE.test(s)) return { type: "ipv4" };

  if ((s.startsWith("http://") || s.startsWith("https://")) && !/\s/.test(s)) {
    try {
      const u = new URL(s);
      if (u.hostname && u.hostname.includes(".")) {
        return { type: "url" };
      }
    } catch {
      // not a valid URL
    }
  }

  if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    try {
      const parsed = JSON.parse(s);
      if (parsed !== null && typeof parsed === "object") {
        return { type: "json_string" };
      }
    } catch {
      // not valid JSON
    }
  }

  return { type: "string" };
}

/**
 * Deterministic xorshift32 PRNG for reproducible reservoir sampling.
 */
function createPrng(seed = 0x9e3779b9) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/**
 * Compute quantile from a sorted numeric array using linear interpolation.
 * @param {number[]} sorted
 * @param {number} q in [0, 1]
 */
export function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Build histogram bins from a sorted numeric array.
 * @param {number[]} sorted
 * @param {number} numBins
 */
function buildHistogram(sorted, numBins = 12) {
  if (sorted.length === 0) return [];
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (min === max) {
    return [{ start: min, end: max, count: sorted.length }];
  }
  const bins = Array.from({ length: numBins }, (_, i) => ({
    start: min + ((max - min) * i) / numBins,
    end: min + ((max - min) * (i + 1)) / numBins,
    count: 0,
  }));
  const span = max - min;
  for (const v of sorted) {
    let idx = Math.floor(((v - min) / span) * numBins);
    if (idx >= numBins) idx = numBins - 1;
    if (idx < 0) idx = 0;
    bins[idx].count++;
  }
  return bins;
}

/**
 * Streaming per-column accumulator.
 */
class ColumnAccumulator {
  constructor(name, index, options = {}) {
    this.name = name;
    this.index = index;
    this.maxDistinctTrack = options.maxDistinctTrack || 50000;
    this.reservoirSize = options.reservoirSize || 10000;
    this.topK = options.topK || 10;

    this.totalCount = 0;
    this.nullCount = 0;
    this.nonNullCount = 0;

    this.typeCounts = new Map();
    this.hasInt64 = false;
    this.currencySymbols = new Map();

    // Distinct & frequency tracking (bounded)
    this.valueCounts = new Map();
    this.distinctCapped = false;

    // String length stats
    this.minLength = Infinity;
    this.maxLength = 0;
    this.totalLength = 0;

    // Welford online numeric stats
    this.numCount = 0;
    this.numMean = 0;
    this.numM2 = 0;
    this.numMin = Infinity;
    this.numMax = -Infinity;
    this.reservoir = [];
    this.rand = createPrng(0x1337 + index * 97);

    // Sample raw values
    this.samples = [];
  }

  observe(raw, strict, nullTokens) {
    this.totalCount++;
    const cls = classifyValue(raw, { strict, nullTokens });
    if (cls.type === "null") {
      this.nullCount++;
      return cls;
    }

    this.nonNullCount++;
    const trimmed = String(raw).trim();

    this.typeCounts.set(cls.type, (this.typeCounts.get(cls.type) || 0) + 1);
    if (cls.subtype === "int64") this.hasInt64 = true;
    if (cls.currencySymbol) {
      this.currencySymbols.set(cls.currencySymbol, (this.currencySymbols.get(cls.currencySymbol) || 0) + 1);
    }

    // Track string lengths
    const len = trimmed.length;
    if (len < this.minLength) this.minLength = len;
    if (len > this.maxLength) this.maxLength = len;
    this.totalLength += len;

    // Track distinct values & counts up to cap
    if (this.valueCounts.has(trimmed)) {
      this.valueCounts.set(trimmed, this.valueCounts.get(trimmed) + 1);
    } else if (this.valueCounts.size < this.maxDistinctTrack) {
      this.valueCounts.set(trimmed, 1);
    } else {
      this.distinctCapped = true;
    }

    if (this.samples.length < 5 && !this.samples.includes(trimmed)) {
      this.samples.push(trimmed);
    }

    // Track numeric stats if numericValue is present
    if (typeof cls.numericValue === "number" && Number.isFinite(cls.numericValue)) {
      const x = cls.numericValue;
      this.numCount++;
      const delta = x - this.numMean;
      this.numMean += delta / this.numCount;
      const delta2 = x - this.numMean;
      this.numM2 += delta * delta2;
      if (x < this.numMin) this.numMin = x;
      if (x > this.numMax) this.numMax = x;

      if (this.reservoir.length < this.reservoirSize) {
        this.reservoir.push(x);
      } else {
        const j = Math.floor(this.rand() * this.numCount);
        if (j < this.reservoirSize) {
          this.reservoir[j] = x;
        }
      }
    }

    return cls;
  }

  /**
   * Resolve dominant semantic type with widening rules and enum promotion.
   */
  resolveType(options = {}) {
    const enumMaxValues = options.enumMaxValues ?? 20;
    const enumMaxRatio = options.enumMaxRatio ?? 0.4;
    const dominantThreshold = options.dominantThreshold ?? 0.85;

    if (this.nonNullCount === 0) {
      return { type: "null", subtype: null, confidence: 1, enumValues: null };
    }

    const entries = Array.from(this.typeCounts.entries()).sort((a, b) => b[1] - a[1]);
    const total = this.nonNullCount;

    const countOf = (t) => this.typeCounts.get(t) || 0;
    const intCount = countOf("integer");
    const floatCount = countOf("float");
    const curCount = countOf("currency");
    const pctCount = countOf("percentage");
    const dateCount = countOf("iso_date");
    const dtCount = countOf("iso_datetime");

    // Combined numeric widening: integer + float -> float
    if (intCount > 0 && floatCount > 0 && (intCount + floatCount) / total >= dominantThreshold) {
      return {
        type: "float",
        subtype: null,
        confidence: (intCount + floatCount) / total,
        enumValues: null,
      };
    }

    // Combined date widening: iso_date + iso_datetime -> iso_datetime
    if (dateCount > 0 && dtCount > 0 && (dateCount + dtCount) / total >= dominantThreshold) {
      return {
        type: "iso_datetime",
        subtype: null,
        confidence: (dateCount + dtCount) / total,
        enumValues: null,
      };
    }

    // Currency + plain numeric -> currency if currency is at least 50% of numeric rows
    if (curCount > 0 && (curCount + intCount + floatCount) / total >= dominantThreshold && curCount >= (intCount + floatCount)) {
      return {
        type: "currency",
        subtype: this.dominantCurrency(),
        confidence: (curCount + intCount + floatCount) / total,
        enumValues: null,
      };
    }

    // Percentage dominant
    if (pctCount / total >= dominantThreshold) {
      return { type: "percentage", subtype: null, confidence: pctCount / total, enumValues: null };
    }

    const [topType, topCount] = entries[0];
    const ratio = topCount / total;

    if (topType !== "string" && ratio >= dominantThreshold) {
      const subtype = topType === "integer"
        ? (this.hasInt64 ? "int64" : "int32")
        : topType === "currency"
          ? this.dominantCurrency()
          : null;
      return { type: topType, subtype, confidence: ratio, enumValues: null };
    }

    // Fallback to string — check for low-cardinality enum
    const distinctCount = this.valueCounts.size;
    if (
      !this.distinctCapped &&
      this.nonNullCount >= 5 &&
      distinctCount >= 2 &&
      distinctCount <= enumMaxValues &&
      distinctCount / this.nonNullCount <= enumMaxRatio
    ) {
      const enumValues = Array.from(this.valueCounts.keys()).sort();
      return { type: "enum", subtype: null, confidence: 1, enumValues };
    }

    return { type: "string", subtype: null, confidence: 1, enumValues: null };
  }

  dominantCurrency() {
    let best = "$";
    let bestC = 0;
    for (const [sym, c] of this.currencySymbols.entries()) {
      if (c > bestC) {
        best = sym;
        bestC = c;
      }
    }
    return best;
  }

  finalize(rowCount, options = {}) {
    const resolved = this.resolveType(options);
    const nullRate = this.totalCount > 0 ? this.nullCount / this.totalCount : 0;
    const distinctCount = this.valueCounts.size;

    const topValues = Array.from(this.valueCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, this.topK)
      .map(([value, count]) => ({
        value,
        count,
        share: this.nonNullCount > 0 ? Number((count / this.nonNullCount).toFixed(4)) : 0,
      }));

    const isNumericType = ["integer", "float", "currency", "percentage"].includes(resolved.type);
    let numericStats = null;
    if (isNumericType && this.numCount > 0) {
      const sorted = [...this.reservoir].sort((a, b) => a - b);
      const q1 = quantile(sorted, 0.25);
      const median = quantile(sorted, 0.5);
      const q3 = quantile(sorted, 0.75);
      const p95 = quantile(sorted, 0.95);
      const iqr = q3 - q1;
      const absDevs = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
      const mad = quantile(absDevs, 0.5);
      const variance = this.numCount > 1 ? this.numM2 / (this.numCount - 1) : 0;
      const stddev = Math.sqrt(Math.max(0, variance));

      numericStats = {
        count: this.numCount,
        min: this.numMin,
        max: this.numMax,
        mean: Number(this.numMean.toFixed(6)),
        median: Number(median.toFixed(6)),
        q1: Number(q1.toFixed(6)),
        q3: Number(q3.toFixed(6)),
        iqr: Number(iqr.toFixed(6)),
        mad: Number(mad.toFixed(6)),
        p95: Number(p95.toFixed(6)),
        stddev: Number(stddev.toFixed(6)),
        histogram: buildHistogram(sorted, 12),
      };
    }

    const stringStats = this.nonNullCount > 0
      ? {
          minLength: this.minLength === Infinity ? 0 : this.minLength,
          maxLength: this.maxLength,
          avgLength: Number((this.totalLength / this.nonNullCount).toFixed(2)),
        }
      : { minLength: 0, maxLength: 0, avgLength: 0 };

    const isPrimaryKeyCandidate =
      rowCount > 0 &&
      this.nullCount === 0 &&
      !this.distinctCapped &&
      distinctCount === rowCount &&
      !["boolean", "float", "percentage", "json_string", "null"].includes(resolved.type);

    const typeBreakdown = {};
    for (const [k, v] of this.typeCounts.entries()) {
      typeBreakdown[k] = v;
    }

    return {
      name: this.name,
      index: this.index,
      type: resolved.type,
      subtype: resolved.subtype,
      confidence: Number(resolved.confidence.toFixed(4)),
      nullable: this.nullCount > 0,
      isPrimaryKeyCandidate,
      enumValues: resolved.enumValues,
      stats: {
        totalCount: this.totalCount,
        nonNullCount: this.nonNullCount,
        nullCount: this.nullCount,
        nullRate: Number(nullRate.toFixed(4)),
        distinctCount,
        distinctCapped: this.distinctCapped,
        uniquenessRatio: this.nonNullCount > 0 ? Number((distinctCount / this.nonNullCount).toFixed(4)) : 0,
        numeric: numericStats,
        string: stringStats,
        topValues,
        typeBreakdown,
      },
      samples: this.samples,
    };
  }
}

/**
 * Derive a clean SQL/code table name from a file path or custom name.
 * @param {string} source
 * @param {string} [override]
 * @returns {string}
 */
export function deriveTableName(source, override) {
  const raw = override || (typeof source === "string" ? path.basename(source, path.extname(source)) : "dataset");
  const cleaned = raw
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  if (!cleaned) return "dataset";
  return /^[0-9]/.test(cleaned) ? `t_${cleaned}` : cleaned;
}

/**
 * Stream and infer a full schema profile for a CSV, TSV, or JSONL dataset.
 * @param {string | import("node:stream").Readable | AsyncIterable<string | Buffer>} source
 * @param {{
 *   format?: "csv" | "jsonl",
 *   delimiter?: string,
 *   hasHeader?: boolean,
 *   strict?: boolean,
 *   isRawString?: boolean,
 *   tableName?: string,
 *   enumMaxValues?: number,
 *   enumMaxRatio?: number,
 *   dominantThreshold?: number,
 *   maxDistinctTrack?: number,
 *   topK?: number
 * }} [options]
 */
export async function inferSchema(source, options = {}) {
  const startTime = Date.now();
  const strict = Boolean(options.strict);
  const nullTokens = options.nullTokens || DEFAULT_NULL_TOKENS;

  let meta = { format: "csv", delimiter: ",", hasHeader: true, headers: [] };
  const accumulators = [];
  const accByName = new Map();
  let rowCount = 0;

  const ensureColumn = (name) => {
    if (accByName.has(name)) return accByName.get(name);
    const acc = new ColumnAccumulator(name, accumulators.length, options);
    accumulators.push(acc);
    accByName.set(name, acc);
    return acc;
  };

  for await (const event of parseDataStream(source, options)) {
    if (event.type === "meta") {
      meta = event;
      for (const h of meta.headers) {
        ensureColumn(h);
      }
      continue;
    }

    rowCount++;
    // Handle late-arriving keys in JSONL
    for (const k of Object.keys(event.record)) {
      const acc = ensureColumn(k);
      // Backfill nulls for rows seen before this key appeared
      if (acc.totalCount < rowCount - 1) {
        const missed = rowCount - 1 - acc.totalCount;
        acc.totalCount += missed;
        acc.nullCount += missed;
      }
    }

    for (const acc of accumulators) {
      const val = Object.prototype.hasOwnProperty.call(event.record, acc.name)
        ? event.record[acc.name]
        : "";
      acc.observe(val, strict, nullTokens);
    }
  }

  const columns = accumulators.map((acc) => acc.finalize(rowCount, options));
  const primaryKeyCandidates = columns.filter((c) => c.isPrimaryKeyCandidate).map((c) => c.name);

  let fileSizeBytes = null;
  if (typeof source === "string" && !options.isRawString) {
    try {
      fileSizeBytes = fs.statSync(source).size;
    } catch {
      fileSizeBytes = null;
    }
  }

  return {
    tableName: deriveTableName(options.isRawString ? "dataset" : source, options.tableName),
    source: typeof source === "string" && !options.isRawString ? source : "<stream>",
    format: meta.format,
    delimiter: meta.delimiter,
    hasHeader: meta.hasHeader,
    strict,
    rowCount,
    columnCount: columns.length,
    fileSizeBytes,
    primaryKeyCandidates,
    columns,
    durationMs: Date.now() - startTime,
  };
}
