import { parseDataStream } from "./parser.mjs";
import { classifyValue, DEFAULT_NULL_TOKENS } from "./inferrer.mjs";

/**
 * Validate a single cell value against a JSON Schema property definition.
 * @param {string} raw
 * @param {object} propSchema
 * @param {boolean} isRequired
 * @param {{ strict?: boolean, nullTokens?: Set<string> }} options
 * @returns {string | null} Error message or null if valid
 */
function validateCell(raw, propSchema, isRequired, options) {
  const cls = classifyValue(raw, options);
  const trimmed = String(raw ?? "").trim();

  if (cls.type === "null") {
    const allowedTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
    if (isRequired && !allowedTypes.includes("null")) {
      return "Required value is missing or null";
    }
    return null;
  }

  const allowedTypes = (Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type]).filter((t) => t !== "null");

  // Enum check
  if (Array.isArray(propSchema.enum)) {
    const allowed = propSchema.enum.filter((v) => v !== null);
    if (!allowed.includes(trimmed)) {
      return `Value ${JSON.stringify(trimmed)} is not in enum [${allowed.slice(0, 8).join(", ")}]`;
    }
  }

  // Type check
  let typeOk = false;
  let numericVal = cls.numericValue;

  for (const t of allowedTypes) {
    if (t === "integer") {
      if (cls.type === "integer") typeOk = true;
    } else if (t === "number") {
      if (cls.type === "integer" || cls.type === "float" || cls.type === "currency" || cls.type === "percentage") {
        typeOk = true;
      }
    } else if (t === "boolean") {
      if (cls.type === "boolean") typeOk = true;
    } else if (t === "object" || t === "array") {
      if (cls.type === "json_string") typeOk = true;
    } else if (t === "string") {
      typeOk = true;
    }
  }

  if (!typeOk && allowedTypes.length > 0) {
    return `Expected type ${allowedTypes.join("|")}, got ${cls.type} (${JSON.stringify(trimmed.slice(0, 40))})`;
  }

  // Format check
  if (propSchema.format) {
    const fmt = propSchema.format;
    const formatMap = {
      email: "email",
      uuid: "uuid",
      uri: "url",
      ipv4: "ipv4",
      date: "iso_date",
      "date-time": "iso_datetime",
    };
    const expectedSemantic = formatMap[fmt];
    if (expectedSemantic) {
      const ok =
        cls.type === expectedSemantic ||
        (expectedSemantic === "iso_datetime" && cls.type === "iso_date");
      if (!ok) {
        return `Value ${JSON.stringify(trimmed.slice(0, 40))} does not match format "${fmt}"`;
      }
    }
  }

  // Numeric range checks
  if (typeof numericVal === "number" && Number.isFinite(numericVal)) {
    if (typeof propSchema.minimum === "number" && numericVal < propSchema.minimum) {
      return `Value ${numericVal} is less than minimum ${propSchema.minimum}`;
    }
    if (typeof propSchema.maximum === "number" && numericVal > propSchema.maximum) {
      return `Value ${numericVal} exceeds maximum ${propSchema.maximum}`;
    }
  }

  // String length checks
  if (allowedTypes.includes("string") && !propSchema.format) {
    if (typeof propSchema.minLength === "number" && trimmed.length < propSchema.minLength) {
      return `String length ${trimmed.length} is less than minLength ${propSchema.minLength}`;
    }
    if (typeof propSchema.maxLength === "number" && trimmed.length > propSchema.maxLength) {
      return `String length ${trimmed.length} exceeds maxLength ${propSchema.maxLength}`;
    }
  }

  return null;
}

/**
 * Stream-validate a CSV/TSV/JSONL file against a JSON Schema Draft 2020-12 document.
 *
 * @param {string | import("node:stream").Readable | AsyncIterable<string | Buffer>} source
 * @param {object} jsonSchema
 * @param {{
 *   format?: "csv" | "jsonl",
 *   delimiter?: string,
 *   hasHeader?: boolean,
 *   strict?: boolean,
 *   isRawString?: boolean,
 *   maxViolations?: number
 * }} [options]
 */
export async function validateAgainstSchema(source, jsonSchema, options = {}) {
  if (!jsonSchema || typeof jsonSchema !== "object" || !jsonSchema.properties) {
    throw new Error("Invalid JSON Schema: expected an object with a 'properties' map.");
  }

  const properties = jsonSchema.properties;
  const requiredSet = new Set(Array.isArray(jsonSchema.required) ? jsonSchema.required : []);
  const maxViolations = options.maxViolations ?? 500;
  const strict = Boolean(options.strict);
  const nullTokens = options.nullTokens || DEFAULT_NULL_TOKENS;

  let totalRows = 0;
  let validRows = 0;
  let invalidRows = 0;
  let totalViolations = 0;
  const violations = [];
  const missingColumns = [];
  const extraColumns = [];

  for await (const event of parseDataStream(source, options)) {
    if (event.type === "meta") {
      const headerSet = new Set(event.headers);
      for (const reqCol of requiredSet) {
        if (!headerSet.has(reqCol)) {
          missingColumns.push(reqCol);
        }
      }
      if (jsonSchema.additionalProperties === false) {
        for (const h of event.headers) {
          if (!Object.prototype.hasOwnProperty.call(properties, h)) {
            extraColumns.push(h);
          }
        }
      }
      continue;
    }

    totalRows++;
    let rowHasError = false;

    if (event.ragged) {
      rowHasError = true;
      totalViolations++;
      if (violations.length < maxViolations) {
        violations.push({
          rowNumber: event.rowNumber,
          rawLineNumber: event.rawLineNumber,
          column: null,
          reason: `Ragged row: expected ${event.expectedColumns} columns, got ${event.fields.length}`,
        });
      }
    }

    for (const [colName, propSchema] of Object.entries(properties)) {
      const raw = Object.prototype.hasOwnProperty.call(event.record, colName)
        ? event.record[colName]
        : "";
      const err = validateCell(raw, propSchema, requiredSet.has(colName), { strict, nullTokens });
      if (err) {
        rowHasError = true;
        totalViolations++;
        if (violations.length < maxViolations) {
          violations.push({
            rowNumber: event.rowNumber,
            rawLineNumber: event.rawLineNumber,
            column: colName,
            value: String(raw).slice(0, 80),
            reason: err,
          });
        }
      }
    }

    if (rowHasError) invalidRows++;
    else validRows++;
  }

  const valid = missingColumns.length === 0 && extraColumns.length === 0 && totalViolations === 0;
  return {
    valid,
    totalRows,
    validRows,
    invalidRows,
    totalViolations,
    truncated: totalViolations > violations.length,
    missingColumns,
    extraColumns,
    violations,
  };
}
