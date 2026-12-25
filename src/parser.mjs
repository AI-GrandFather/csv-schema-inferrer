import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

export const CANDIDATE_DELIMITERS = [",", "\t", ";", "|"];

/**
 * Strip UTF-8 BOM if present at the start of a string.
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Parse a sample text snippet with a given delimiter to count fields per logical record
 * while respecting RFC 4180 quoting rules.
 * @param {string} sample
 * @param {string} delimiter
 * @param {number} maxRecords
 * @returns {number[]}
 */
function sampleFieldCounts(sample, delimiter, maxRecords = 25) {
  const counts = [];
  let inQuotes = false;
  let fields = 1;
  let hasContent = false;

  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i];
    if (inQuotes) {
      if (ch === '"') {
        if (sample[i + 1] === '"') {
          i++;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      hasContent = true;
    } else if (ch === delimiter) {
      fields++;
      hasContent = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && sample[i + 1] === "\n") i++;
      if (hasContent || fields > 1) {
        counts.push(fields);
        if (counts.length >= maxRecords) break;
      }
      fields = 1;
      hasContent = false;
    } else {
      hasContent = true;
    }
  }

  if ((hasContent || fields > 1) && counts.length < maxRecords) {
    counts.push(fields);
  }
  return counts;
}

/**
 * Automatically detect the most likely delimiter from a sample chunk of delimited text.
 * Scores candidates by multi-column consistency across lines.
 * @param {string} sample
 * @returns {string}
 */
export function detectDelimiter(sample) {
  const clean = stripBom(sample);
  let bestDelim = ",";
  let bestScore = -1;

  for (const delim of CANDIDATE_DELIMITERS) {
    const counts = sampleFieldCounts(clean, delim, 30);
    if (counts.length === 0) continue;

    // Ignore trailing partial line if sample was sliced mid-line
    const evalCounts = counts.length > 2 ? counts.slice(0, -1) : counts;
    const freq = new Map();
    for (const c of evalCounts) {
      freq.set(c, (freq.get(c) || 0) + 1);
    }

    let modeCount = 1;
    let modeFreq = 0;
    for (const [colCount, f] of freq.entries()) {
      if (f > modeFreq || (f === modeFreq && colCount > modeCount)) {
        modeCount = colCount;
        modeFreq = f;
      }
    }

    if (modeCount <= 1) continue;

    const consistency = modeFreq / evalCounts.length;
    // Favor high consistency and reasonable column count; slight preference for comma/tab on ties
    const tieBonus = delim === "," ? 0.02 : delim === "\t" ? 0.015 : 0;
    const score = consistency * 100 + Math.min(modeCount, 40) * 0.5 + tieBonus;
    if (score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }

  return bestDelim;
}

/**
 * Heuristic check for whether the first row looks like a header row rather than data.
 * @param {string[]} firstRow
 * @param {string[][]} sampleDataRows
 * @returns {boolean}
 */
export function detectHasHeader(firstRow, sampleDataRows) {
  if (!firstRow || firstRow.length === 0) return false;
  if (sampleDataRows.length === 0) return true;

  const isNumericOrDate = (v) => {
    const s = v.trim();
    if (!s) return false;
    if (/^[+-]?\d+(\.\d+)?$/.test(s)) return true;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return true;
    if (/^(true|false)$/i.test(s)) return true;
    if (/^[\$€£¥]\s*[+-]?[\d,]+(\.\d+)?$/.test(s)) return true;
    return false;
  };

  // Headers are almost never numeric/boolean/date values and usually have unique non-empty identifiers
  let firstRowLooksTyped = 0;
  let dataLooksTyped = 0;
  const trimmedFirst = firstRow.map((s) => s.trim());
  const uniqueFirst = new Set(trimmedFirst.filter(Boolean));

  for (const cell of trimmedFirst) {
    if (isNumericOrDate(cell)) firstRowLooksTyped++;
  }

  let dataCells = 0;
  for (const row of sampleDataRows.slice(0, 10)) {
    for (const cell of row) {
      if (cell.trim() !== "") {
        dataCells++;
        if (isNumericOrDate(cell)) dataLooksTyped++;
      }
    }
  }

  const firstTypedRatio = firstRowLooksTyped / firstRow.length;
  const dataTypedRatio = dataCells > 0 ? dataLooksTyped / dataCells : 0;

  // If first row has duplicate or empty column names everywhere, likely data
  if (uniqueFirst.size < firstRow.length * 0.6) return false;
  // If first row is mostly numbers/dates while data is also numbers/dates, likely no header
  if (firstTypedRatio >= 0.5) return false;
  // If first row has no typed values and data has typed values, definitely header
  if (firstTypedRatio === 0 && dataTypedRatio > 0) return true;
  // Identifier-like names (letters, underscores, spaces) strongly indicate header
  const identLike = trimmedFirst.filter((c) => /^[A-Za-z_][A-Za-z0-9_\s\-/.()]*$/.test(c)).length;
  return identLike / firstRow.length >= 0.7;
}

/**
 * Normalize raw header names: trim, deduplicate, and replace blanks.
 * @param {string[]} rawHeaders
 * @returns {string[]}
 */
export function normalizeHeaders(rawHeaders) {
  const seen = new Map();
  return rawHeaders.map((raw, idx) => {
    const base = (raw ?? "").trim() || `col_${idx + 1}`;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

/**
 * Convert a supported input (file path, Readable, AsyncIterable, or raw string)
 * into an AsyncIterable of UTF-8 string chunks.
 * @param {string | Readable | AsyncIterable<string | Buffer | Uint8Array>} source
 * @param {{ isRawString?: boolean, highWaterMark?: number }} [options]
 * @returns {AsyncIterable<string>}
 */
async function* toStringChunks(source, options = {}) {
  if (typeof source === "string") {
    if (options.isRawString) {
      yield source;
      return;
    }
    const stream = fs.createReadStream(source, {
      encoding: "utf8",
      highWaterMark: options.highWaterMark || 64 * 1024,
    });
    for await (const chunk of stream) {
      yield chunk;
    }
    return;
  }

  const decoder = new TextDecoder("utf-8");
  for await (const chunk of source) {
    if (typeof chunk === "string") {
      yield chunk;
    } else if (Buffer.isBuffer(chunk)) {
      yield chunk.toString("utf8");
    } else if (chunk instanceof Uint8Array) {
      yield decoder.decode(chunk, { stream: true });
    } else {
      yield String(chunk);
    }
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

/**
 * Low-level streaming RFC 4180 record parser.
 * Yields raw records: { fields: string[], rawLineNumber: number, warnings: string[] }
 * @param {AsyncIterable<string>} chunkStream
 * @param {{ delimiter: string }} options
 */
async function* parseRawCsvRecords(chunkStream, { delimiter }) {
  let inQuotes = false;
  let field = "";
  let fields = [];
  let pendingQuote = false; // saw '"' inside quoted field; need next char to know if '""' or closing quote
  let pendingCR = false;
  let currentLine = 1;
  let recordStartLine = 1;
  let fieldStart = true;
  let firstChunk = true;
  let warnings = [];

  for await (let chunk of chunkStream) {
    if (firstChunk) {
      chunk = stripBom(chunk);
      firstChunk = false;
    }

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (pendingCR) {
        pendingCR = false;
        if (ch === "\n") {
          continue;
        }
      }

      if (pendingQuote) {
        pendingQuote = false;
        if (ch === '"') {
          field += '"';
          continue;
        }
        // Closing quote ended the quoted field
        inQuotes = false;
        // Now process current char outside quotes
      }

      if (inQuotes) {
        if (ch === '"') {
          pendingQuote = true;
        } else {
          if (ch === "\r") {
            field += "\n";
            currentLine++;
            pendingCR = true;
          } else if (ch === "\n") {
            field += "\n";
            currentLine++;
          } else {
            field += ch;
          }
        }
        continue;
      }

      // Outside quotes
      if (fieldStart && ch === '"') {
        inQuotes = true;
        fieldStart = false;
      } else if (ch === delimiter) {
        fields.push(field);
        field = "";
        fieldStart = true;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r") pendingCR = true;
        fields.push(field);
        field = "";
        fieldStart = true;

        // Skip completely empty trailing/blank lines
        const isBlank = fields.length === 1 && fields[0] === "";
        if (!isBlank) {
          yield { fields, rawLineNumber: recordStartLine, warnings };
        }
        fields = [];
        warnings = [];
        currentLine++;
        recordStartLine = currentLine;
      } else {
        field += ch;
        fieldStart = false;
      }
    }
  }

  // Finalize EOF
  if (pendingQuote) {
    inQuotes = false;
    pendingQuote = false;
  }
  if (inQuotes) {
    warnings.push("UNCLOSED_QUOTE");
  }
  if (field.length > 0 || fields.length > 0) {
    fields.push(field);
    const isBlank = fields.length === 1 && fields[0] === "";
    if (!isBlank) {
      yield { fields, rawLineNumber: recordStartLine, warnings };
    }
  }
}

/**
 * True streaming RFC 4180 CSV/TSV/DSV parser.
 * Auto-detects delimiter and headers on the first chunk without buffering the entire file.
 *
 * Yields:
 * - First event: { type: "meta", format: "csv", delimiter, hasHeader, headers }
 * - Subsequent events: { type: "row", rowNumber, rawLineNumber, fields, record, ragged, expectedColumns, warnings }
 *
 * @param {string | Readable | AsyncIterable<string | Buffer>} source
 * @param {{
 *   delimiter?: string,
 *   hasHeader?: boolean,
 *   isRawString?: boolean,
 *   highWaterMark?: number
 * }} [options]
 */
export async function* parseCsvStream(source, options = {}) {
  const iter = toStringChunks(source, options)[Symbol.asyncIterator]();
  const first = await iter.next();
  if (first.done) {
    yield { type: "meta", format: "csv", delimiter: options.delimiter || ",", hasHeader: false, headers: [] };
    return;
  }

  const firstChunk = first.value;
  const delimiter = options.delimiter || detectDelimiter(firstChunk.slice(0, 16384));

  async function* replayChunks() {
    yield firstChunk;
    while (true) {
      const next = await iter.next();
      if (next.done) break;
      yield next.value;
    }
  }

  const rawIter = parseRawCsvRecords(replayChunks(), { delimiter })[Symbol.asyncIterator]();

  // Buffer up to 11 records to auto-detect header if options.hasHeader is undefined
  const initialRecords = [];
  const sampleLimit = options.hasHeader === undefined ? 11 : 1;
  while (initialRecords.length < sampleLimit) {
    const r = await rawIter.next();
    if (r.done) break;
    initialRecords.push(r.value);
  }

  if (initialRecords.length === 0) {
    yield { type: "meta", format: "csv", delimiter, hasHeader: false, headers: [] };
    return;
  }

  const hasHeader = options.hasHeader !== undefined
    ? options.hasHeader
    : detectHasHeader(initialRecords[0].fields, initialRecords.slice(1).map((r) => r.fields));

  let headers;
  let startIdx;
  if (hasHeader) {
    headers = normalizeHeaders(initialRecords[0].fields);
    startIdx = 1;
  } else {
    headers = initialRecords[0].fields.map((_, idx) => `col_${idx + 1}`);
    startIdx = 0;
  }

  const expectedColumns = headers.length;
  yield { type: "meta", format: "csv", delimiter, hasHeader, headers };

  let rowNumber = 0;
  const emitRow = (rawRec) => {
    rowNumber++;
    const ragged = rawRec.fields.length !== expectedColumns;
    const record = {};
    for (let i = 0; i < headers.length; i++) {
      record[headers[i]] = i < rawRec.fields.length ? rawRec.fields[i] : "";
    }
    return {
      type: "row",
      rowNumber,
      rawLineNumber: rawRec.rawLineNumber,
      fields: rawRec.fields,
      record,
      ragged,
      expectedColumns,
      warnings: rawRec.warnings,
    };
  };

  for (let i = startIdx; i < initialRecords.length; i++) {
    yield emitRow(initialRecords[i]);
  }

  while (true) {
    const next = await rawIter.next();
    if (next.done) break;
    yield emitRow(next.value);
  }
}

/**
 * True streaming JSONL / NDJSON parser.
 * Dynamically discovers keys from an initial window and accommodates late keys smoothly.
 *
 * @param {string | Readable | AsyncIterable<string | Buffer>} source
 * @param {{ isRawString?: boolean, highWaterMark?: number }} [options]
 */
export async function* parseJsonlStream(source, options = {}) {
  const chunkStream = toStringChunks(source, options);
  let carry = "";
  let firstChunk = true;
  let rawLineNumber = 0;
  let rowNumber = 0;

  // Read lines via async generator
  async function* readLines() {
    for await (let chunk of chunkStream) {
      if (firstChunk) {
        chunk = stripBom(chunk);
        firstChunk = false;
      }
      carry += chunk;
      let nlIdx;
      while ((nlIdx = carry.indexOf("\n")) !== -1) {
        let line = carry.slice(0, nlIdx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        carry = carry.slice(nlIdx + 1);
        rawLineNumber++;
        yield { line, rawLineNumber };
      }
    }
    if (carry.length > 0) {
      const line = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
      rawLineNumber++;
      yield { line, rawLineNumber };
    }
  }

  const lineIter = readLines()[Symbol.asyncIterator]();
  const warmup = [];
  const headerSet = new Set();

  // Warm up up to 50 valid objects to establish initial column order
  while (warmup.length < 50) {
    const next = await lineIter.next();
    if (next.done) break;
    const trimmed = next.value.line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        for (const k of Object.keys(obj)) headerSet.add(k);
        warmup.push({ ok: true, obj, rawLineNumber: next.value.rawLineNumber });
      } else {
        warmup.push({ ok: false, raw: trimmed, rawLineNumber: next.value.rawLineNumber, reason: "Expected JSON object" });
      }
    } catch (err) {
      warmup.push({ ok: false, raw: trimmed, rawLineNumber: next.value.rawLineNumber, reason: err.message });
    }
  }

  const headers = Array.from(headerSet);
  yield { type: "meta", format: "jsonl", delimiter: null, hasHeader: true, headers };

  const formatCell = (val) => {
    if (val === null || val === undefined) return "";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  };

  const emitEntry = (entry) => {
    rowNumber++;
    if (!entry.ok) {
      return {
        type: "row",
        rowNumber,
        rawLineNumber: entry.rawLineNumber,
        fields: [],
        record: {},
        ragged: false,
        expectedColumns: headers.length,
        warnings: [`MALFORMED_JSONL:${entry.reason}`],
        rawLine: entry.raw,
      };
    }
    const obj = entry.obj;
    for (const k of Object.keys(obj)) {
      if (!headerSet.has(k)) {
        headerSet.add(k);
        headers.push(k);
      }
    }
    const record = {};
    const fields = [];
    for (const h of headers) {
      const s = formatCell(obj[h]);
      record[h] = s;
      fields.push(s);
    }
    return {
      type: "row",
      rowNumber,
      rawLineNumber: entry.rawLineNumber,
      fields,
      record,
      ragged: false,
      expectedColumns: headers.length,
      warnings: [],
    };
  };

  for (const entry of warmup) {
    yield emitEntry(entry);
  }

  while (true) {
    const next = await lineIter.next();
    if (next.done) break;
    const trimmed = next.value.line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        yield emitEntry({ ok: true, obj, rawLineNumber: next.value.rawLineNumber });
      } else {
        yield emitEntry({ ok: false, raw: trimmed, rawLineNumber: next.value.rawLineNumber, reason: "Expected JSON object" });
      }
    } catch (err) {
      yield emitEntry({ ok: false, raw: trimmed, rawLineNumber: next.value.rawLineNumber, reason: err.message });
    }
  }
}

/**
 * Detect whether a file path or raw text is JSONL or delimited CSV/TSV.
 * @param {string} source
 * @param {{ format?: "csv" | "jsonl", isRawString?: boolean }} [options]
 * @returns {"csv" | "jsonl"}
 */
export function detectInputFormat(source, options = {}) {
  if (options.format === "csv" || options.format === "jsonl") return options.format;
  if (typeof source === "string" && !options.isRawString) {
    const ext = path.extname(source).toLowerCase();
    if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
    if (ext === ".csv" || ext === ".tsv" || ext === ".psv") return "csv";
    // Sniff first non-whitespace char
    try {
      const fd = fs.openSync(source, "r");
      const buf = Buffer.alloc(512);
      const bytes = fs.readSync(fd, buf, 0, 512, 0);
      fs.closeSync(fd);
      const head = stripBom(buf.subarray(0, bytes).toString("utf8")).trimStart();
      if (head.startsWith("{")) return "jsonl";
    } catch {
      // fall through
    }
  } else if (typeof source === "string" && options.isRawString) {
    const head = stripBom(source).trimStart();
    if (head.startsWith("{")) return "jsonl";
  }
  return "csv";
}

/**
 * Unified streaming parser that dispatches to CSV/TSV or JSONL automatically.
 * @param {string | Readable | AsyncIterable<string | Buffer>} source
 * @param {{
 *   format?: "csv" | "jsonl",
 *   delimiter?: string,
 *   hasHeader?: boolean,
 *   isRawString?: boolean,
 *   highWaterMark?: number
 * }} [options]
 */
export function parseDataStream(source, options = {}) {
  const fmt = detectInputFormat(source, options);
  return fmt === "jsonl" ? parseJsonlStream(source, options) : parseCsvStream(source, options);
}
