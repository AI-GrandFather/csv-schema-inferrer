export {
  CANDIDATE_DELIMITERS,
  stripBom,
  detectDelimiter,
  detectHasHeader,
  normalizeHeaders,
  detectInputFormat,
  parseCsvStream,
  parseJsonlStream,
  parseDataStream,
} from "./parser.mjs";

export {
  DEFAULT_NULL_TOKENS,
  parseCurrency,
  parsePercentage,
  classifyValue,
  quantile,
  deriveTableName,
  inferSchema,
} from "./inferrer.mjs";

export { detectAnomalies } from "./anomalies.mjs";
export { validateAgainstSchema } from "./validator.mjs";

export {
  SUPPORTED_FORMATS,
  generatePostgres,
  generateSqlite,
  generateDuckdb,
  generateTypeScript,
  generateZod,
  generateJsonSchemaObject,
  generateSchema,
} from "./codegen.mjs";

export { generateHtmlReport } from "./report-html.mjs";

import { inferSchema } from "./inferrer.mjs";
import { detectAnomalies } from "./anomalies.mjs";

/**
 * Convenience helper: infer schema and run anomaly detection in one call.
 * Note: For non-replayable streams, pass a file path or raw string ({ isRawString: true }).
 */
export async function profileDataset(source, options = {}) {
  const profile = await inferSchema(source, options);
  const anomalies = await detectAnomalies(source, profile, options);
  return { profile, anomalies };
}
