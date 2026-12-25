import { parseDataStream } from "./parser.mjs";
import { classifyValue, DEFAULT_NULL_TOKENS } from "./inferrer.mjs";

// Common UTF-8-as-Latin1/CP1252 mojibake sequences and U+FFFD replacement char
const MOJIBAKE_RE = /(?:\uFFFD|Ã[\u0080-\u00BF]|Â[\u00A0-\u00BF]|â€[\u0098-\u009F™œ”—–•…]|Ã©|Ã¨|Ãª|Ã«|Ã¡|Ã |Ã¢|Ã¤|Ã£|Ã­|Ã¬|Ã®|Ã¯|Ã³|Ã²|Ã´|Ã¶|Ãµ|Ãº|Ã¹|Ã»|Ã¼|Ã±|Ã§)/;
// Control characters other than standard printable chars (excludes \n inside multiline notes? We flag C0 controls except \n when quoted, or any \x00-\x08, \x0B, \x0C, \x0E-\x1F, \x7F)
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const PK_NAME_RE = /(?:^id$|_id$|^uuid$|^guid$|^sku$|^order_id$|^user_id$|^customer_id$|^event_id$|^transaction_id$)/i;

/**
 * Check if an observed cell classification conforms to the column's inferred type.
 * @param {{ type: string, numericValue?: number }} cls
 * @param {string} expectedType
 * @param {string[] | null} enumValues
 * @param {string} trimmedRaw
 */
function conformsToType(cls, expectedType, enumValues, trimmedRaw) {
  if (cls.type === "null") return true;
  if (expectedType === "string" || expectedType === "null") return true;
  if (expectedType === "enum") {
    return Array.isArray(enumValues) ? enumValues.includes(trimmedRaw) : true;
  }
  if (cls.type === expectedType) return true;
  if (expectedType === "float" && cls.type === "integer") return true;
  if (expectedType === "iso_datetime" && cls.type === "iso_date") return true;
  if (expectedType === "currency" && (cls.type === "integer" || cls.type === "float")) return true;
  return false;
}

/**
 * Compute numeric outlier bounds using both Tukey IQR and Iglewicz-Hoaglin Modified Z-score.
 * @param {object} numericStats
 */
function computeOutlierContext(numericStats) {
  if (!numericStats || numericStats.count < 8) return null;
  const { q1, q3, iqr, median, mad } = numericStats;
  const iqrLower = iqr > 0 ? q1 - 1.5 * iqr : null;
  const iqrUpper = iqr > 0 ? q3 + 1.5 * iqr : null;
  return { q1, q3, iqr, median, mad, iqrLower, iqrUpper };
}

/**
 * Stream the dataset against an inferred profile and hunt for data-quality anomalies.
 *
 * @param {string | import("node:stream").Readable | AsyncIterable<string | Buffer>} source
 * @param {object} profile - Output of inferSchema()
 * @param {{
 *   format?: "csv" | "jsonl",
 *   delimiter?: string,
 *   hasHeader?: boolean,
 *   strict?: boolean,
 *   isRawString?: boolean,
 *   maxAnomalies?: number,
 *   modifiedZThreshold?: number
 * }} [options]
 */
export async function detectAnomalies(source, profile, options = {}) {
  const strict = options.strict !== undefined ? Boolean(options.strict) : Boolean(profile.strict);
  const nullTokens = options.nullTokens || DEFAULT_NULL_TOKENS;
  const maxAnomalies = options.maxAnomalies ?? 1000;
  const modZThreshold = options.modifiedZThreshold ?? 3.5;

  const colByName = new Map();
  const outlierCtxByCol = new Map();
  const pkWatchCols = new Map(); // colName -> Map<val, firstRowNumber>

  for (const col of profile.columns) {
    colByName.set(col.name, col);
    if (col.stats.numeric) {
      const ctx = computeOutlierContext(col.stats.numeric);
      if (ctx) outlierCtxByCol.set(col.name, ctx);
    }

    // Watch for duplicate PK candidates:
    // Columns whose name looks like a key OR whose uniqueness is very high (>= 90% and < 100%)
    const looksLikeKeyName = PK_NAME_RE.test(col.name);
    const highUniqWithDups =
      col.stats.nonNullCount >= 5 &&
      !col.stats.distinctCapped &&
      col.stats.uniquenessRatio >= 0.85 &&
      col.stats.uniquenessRatio < 1.0 &&
      !["boolean", "enum", "percentage"].includes(col.type);

    if ((looksLikeKeyName && col.stats.uniquenessRatio >= 0.7 && col.stats.uniquenessRatio < 1.0) || highUniqWithDups) {
      pkWatchCols.set(col.name, new Map());
    }
  }

  const anomalies = [];
  const countsByCategory = {
    RAGGED_ROW: 0,
    TYPE_DRIFT: 0,
    NUMERIC_OUTLIER: 0,
    DUPLICATE_PK_CANDIDATE: 0,
    WHITESPACE_CONTROL: 0,
    MOJIBAKE: 0,
    PARSE_WARNING: 0,
  };
  const countsBySeverity = { error: 0, warning: 0, info: 0 };
  let totalDetected = 0;

  const recordAnomaly = (item) => {
    totalDetected++;
    countsByCategory[item.category] = (countsByCategory[item.category] || 0) + 1;
    countsBySeverity[item.severity] = (countsBySeverity[item.severity] || 0) + 1;
    if (anomalies.length < maxAnomalies) {
      anomalies.push(item);
    }
  };

  for await (const event of parseDataStream(source, {
    ...options,
    format: options.format || profile.format,
    delimiter: options.delimiter ?? profile.delimiter ?? undefined,
    hasHeader: options.hasHeader ?? profile.hasHeader,
  })) {
    if (event.type === "meta") continue;

    const { rowNumber, rawLineNumber, fields, record, ragged, expectedColumns, warnings } = event;

    if (warnings && warnings.length > 0) {
      for (const w of warnings) {
        recordAnomaly({
          category: "PARSE_WARNING",
          severity: "error",
          rowNumber,
          rawLineNumber,
          column: null,
          value: event.rawLine ? event.rawLine.slice(0, 120) : "",
          message: w.startsWith("MALFORMED_JSONL:")
            ? `Malformed JSONL line: ${w.slice("MALFORMED_JSONL:".length)}`
            : `Parser warning: ${w}`,
        });
      }
      if (warnings.some((w) => w.startsWith("MALFORMED_JSONL:"))) {
        continue;
      }
    }

    if (ragged) {
      recordAnomaly({
        category: "RAGGED_ROW",
        severity: "error",
        rowNumber,
        rawLineNumber,
        column: null,
        value: `${fields.length} columns`,
        message: `Expected ${expectedColumns} columns, found ${fields.length}.`,
      });
    }

    for (const col of profile.columns) {
      const raw = Object.prototype.hasOwnProperty.call(record, col.name) ? record[col.name] : "";
      if (raw === "" || raw === null || raw === undefined) continue;
      const rawStr = String(raw);
      const trimmed = rawStr.trim();

      // 1. Suspicious whitespace or control characters
      const hasEdgeWhitespace = rawStr.length > 0 && (rawStr[0] === " " || rawStr[0] === "\t" || rawStr[rawStr.length - 1] === " " || rawStr[rawStr.length - 1] === "\t");
      const hasControlChar = CONTROL_CHAR_RE.test(rawStr);
      if (hasEdgeWhitespace || hasControlChar) {
        recordAnomaly({
          category: "WHITESPACE_CONTROL",
          severity: "info",
          rowNumber,
          rawLineNumber,
          column: col.name,
          value: JSON.stringify(rawStr.slice(0, 80)),
          message: hasControlChar
            ? `Contains non-printable control character(s).`
            : `Contains leading or trailing whitespace.`,
        });
      }

      // 2. Mojibake encoding artifacts
      if (MOJIBAKE_RE.test(rawStr)) {
        recordAnomaly({
          category: "MOJIBAKE",
          severity: "warning",
          rowNumber,
          rawLineNumber,
          column: col.name,
          value: rawStr.slice(0, 100),
          message: `Suspected mojibake / encoding corruption (UTF-8 decoded as Latin-1 or U+FFFD).`,
        });
      }

      // 3. Type drift
      const cls = classifyValue(rawStr, { strict, nullTokens });
      if (!conformsToType(cls, col.type, col.enumValues, trimmed)) {
        recordAnomaly({
          category: "TYPE_DRIFT",
          severity: "error",
          rowNumber,
          rawLineNumber,
          column: col.name,
          value: trimmed.slice(0, 100),
          expectedType: col.type,
          actualType: cls.type,
          message: `Expected ${col.type}, got ${cls.type} (${JSON.stringify(trimmed.slice(0, 60))}).`,
        });
      }

      // 4. Numeric outliers (IQR + Modified Z-score)
      const oCtx = outlierCtxByCol.get(col.name);
      if (oCtx && typeof cls.numericValue === "number" && Number.isFinite(cls.numericValue)) {
        const x = cls.numericValue;
        const iqrFlag =
          oCtx.iqrLower !== null &&
          oCtx.iqrUpper !== null &&
          (x < oCtx.iqrLower || x > oCtx.iqrUpper);

        let modZ = null;
        let modZFlag = false;
        if (oCtx.mad > 0) {
          modZ = (0.6745 * (x - oCtx.median)) / oCtx.mad;
          modZFlag = Math.abs(modZ) > modZThreshold;
        }

        if (iqrFlag || modZFlag) {
          const methods = [];
          if (iqrFlag) methods.push(`IQR [${oCtx.iqrLower.toFixed(2)}, ${oCtx.iqrUpper.toFixed(2)}]`);
          if (modZFlag) methods.push(`Modified Z=${modZ.toFixed(2)}`);
          recordAnomaly({
            category: "NUMERIC_OUTLIER",
            severity: "warning",
            rowNumber,
            rawLineNumber,
            column: col.name,
            value: trimmed,
            numericValue: x,
            modifiedZScore: modZ !== null ? Number(modZ.toFixed(3)) : null,
            message: `Numeric outlier (${x}) flagged by ${methods.join(" and ")}.`,
          });
        }
      }

      // 5. Duplicate PK candidate values
      const seenMap = pkWatchCols.get(col.name);
      if (seenMap && cls.type !== "null") {
        if (seenMap.has(trimmed)) {
          const firstRow = seenMap.get(trimmed);
          recordAnomaly({
            category: "DUPLICATE_PK_CANDIDATE",
            severity: "error",
            rowNumber,
            rawLineNumber,
            column: col.name,
            value: trimmed.slice(0, 100),
            firstSeenRow: firstRow,
            message: `Duplicate value ${JSON.stringify(trimmed.slice(0, 60))} in key-like column "${col.name}" (first seen at row ${firstRow}).`,
          });
        } else if (seenMap.size < 100000) {
          seenMap.set(trimmed, rowNumber);
        }
      }
    }
  }

  // Compute Dataset Health Score (0..100)
  // Weighted penalty scaled by dataset size so a single bad row in 100k rows doesn't drop to 0,
  // while serious dirty data in small-to-medium datasets clearly lowers the score.
  const denom = Math.max(profile.rowCount, 10);
  const errorPenalty = Math.min(55, (countsBySeverity.error / denom) * 220 + (countsBySeverity.error > 0 ? 4 : 0));
  const warningPenalty = Math.min(30, (countsBySeverity.warning / denom) * 100 + (countsBySeverity.warning > 0 ? 2 : 0));
  const infoPenalty = Math.min(10, (countsBySeverity.info / denom) * 30);

  // Also lightly penalize very high average null rate (> 40%)
  const avgNullRate = profile.columns.length > 0
    ? profile.columns.reduce((acc, c) => acc + c.stats.nullRate, 0) / profile.columns.length
    : 0;
  const nullPenalty = avgNullRate > 0.4 ? Math.min(10, (avgNullRate - 0.4) * 20) : 0;

  const healthScore = Math.max(0, Math.min(100, Math.round(100 - errorPenalty - warningPenalty - infoPenalty - nullPenalty)));

  return {
    healthScore,
    totalAnomalies: totalDetected,
    truncated: totalDetected > anomalies.length,
    countsByCategory,
    countsBySeverity,
    anomalies,
  };
}
