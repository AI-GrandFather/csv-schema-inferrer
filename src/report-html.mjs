import { generateSchema } from "./codegen.mjs";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonEmbed(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderHealthGaugeSvg(score) {
  const r = 42;
  const circ = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, score));
  const offset = circ - (clamped / 100) * circ;
  const color = clamped >= 85 ? "#10b981" : clamped >= 65 ? "#f59e0b" : "#ef4444";
  return `<svg viewBox="0 0 110 110" width="110" height="110" aria-label="Health Score ${clamped}">
    <circle cx="55" cy="55" r="${r}" fill="none" stroke="#1e293b" stroke-width="10" />
    <circle cx="55" cy="55" r="${r}" fill="none" stroke="${color}" stroke-width="10"
      stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
      stroke-linecap="round" transform="rotate(-90 55 55)" />
    <text x="55" y="54" text-anchor="middle" fill="#f8fafc" font-size="24" font-weight="700" font-family="ui-monospace, monospace">${clamped}</text>
    <text x="55" y="72" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="system-ui, sans-serif">HEALTH</text>
  </svg>`;
}

function renderNumericHistogramSvg(col) {
  const hist = col.stats.numeric?.histogram || [];
  if (hist.length === 0) return "";
  const w = 260;
  const h = 76;
  const pad = 6;
  const maxCount = Math.max(...hist.map((b) => b.count), 1);
  const barW = (w - pad * 2) / hist.length;
  const bars = hist.map((b, i) => {
    const bh = Math.max(2, ((b.count / maxCount) * (h - 22)));
    const x = pad + i * barW + 1;
    const y = h - 16 - bh;
    const title = `[${b.start.toFixed(2)}, ${b.end.toFixed(2)}]: ${b.count}`;
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(2, barW - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="#38bdf8"><title>${escapeHtml(title)}</title></rect>`;
  }).join("");

  const minLbl = Number(col.stats.numeric.min).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const maxLbl = Number(col.stats.numeric.max).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" class="mini-chart" role="img" aria-label="Histogram for ${escapeHtml(col.name)}">
    ${bars}
    <text x="${pad}" y="${h - 2}" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${escapeHtml(minLbl)}</text>
    <text x="${w - pad}" y="${h - 2}" text-anchor="end" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${escapeHtml(maxLbl)}</text>
  </svg>`;
}

function renderCategoryBarSvg(col) {
  const top = (col.stats.topValues || []).slice(0, 5);
  if (top.length === 0) return "";
  const w = 260;
  const rowH = 15;
  const h = top.length * rowH + 6;
  const maxC = Math.max(...top.map((t) => t.count), 1);
  const rows = top.map((t, i) => {
    const y = i * rowH + 2;
    const barW = Math.max(4, (t.count / maxC) * 145);
    const label = t.value.length > 14 ? t.value.slice(0, 13) + "…" : t.value;
    return `<g transform="translate(0,${y})">
      <text x="0" y="10" fill="#cbd5e1" font-size="9.5" font-family="ui-monospace, monospace">${escapeHtml(label)}</text>
      <rect x="92" y="2" width="${barW.toFixed(1)}" height="9" rx="2" fill="#a78bfa"><title>${escapeHtml(t.value)}: ${t.count} (${(t.share * 100).toFixed(1)}%)</title></rect>
      <text x="${(96 + barW).toFixed(1)}" y="10" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${t.count}</text>
    </g>`;
  }).join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" class="mini-chart" role="img" aria-label="Top values for ${escapeHtml(col.name)}">${rows}</svg>`;
}

/**
 * Generate a standalone, zero-CDN interactive HTML Data-Quality Report.
 * @param {object} profile - Output of inferSchema()
 * @param {object} anomalyReport - Output of detectAnomalies()
 * @returns {string}
 */
export function generateHtmlReport(profile, anomalyReport) {
  const codegenOutputs = {
    postgres: generateSchema(profile, "postgres"),
    sqlite: generateSchema(profile, "sqlite"),
    duckdb: generateSchema(profile, "duckdb"),
    ts: generateSchema(profile, "ts"),
    zod: generateSchema(profile, "zod"),
    jsonschema: generateSchema(profile, "jsonschema"),
  };

  const chartCardsHtml = profile.columns
    .filter((c) => c.stats.numeric || c.type === "enum" || (c.stats.distinctCount > 0 && c.stats.distinctCount <= 12))
    .slice(0, 12)
    .map((c) => {
      const svg = c.stats.numeric ? renderNumericHistogramSvg(c) : renderCategoryBarSvg(c);
      const subtitle = c.stats.numeric
        ? `mean ${c.stats.numeric.mean.toFixed(2)} · med ${c.stats.numeric.median.toFixed(2)} · p95 ${c.stats.numeric.p95.toFixed(2)}`
        : `${c.stats.distinctCount} distinct values`;
      return `<div class="chart-card">
        <div class="chart-head">
          <span class="mono strong">${escapeHtml(c.name)}</span>
          <span class="badge badge-${escapeHtml(c.type)}">${escapeHtml(c.type)}</span>
        </div>
        <div class="chart-sub">${escapeHtml(subtitle)}</div>
        ${svg}
      </div>`;
    })
    .join("\n");

  const payload = {
    columns: profile.columns.map((c) => ({
      name: c.name,
      type: c.type,
      subtype: c.subtype,
      nullable: c.nullable,
      isPrimaryKeyCandidate: c.isPrimaryKeyCandidate,
      confidence: c.confidence,
      nullCount: c.stats.nullCount,
      nullRate: c.stats.nullRate,
      distinctCount: c.stats.distinctCount,
      distinctCapped: c.stats.distinctCapped,
      numeric: c.stats.numeric ? {
        min: c.stats.numeric.min,
        max: c.stats.numeric.max,
        mean: c.stats.numeric.mean,
        median: c.stats.numeric.median,
        p95: c.stats.numeric.p95,
      } : null,
      string: c.stats.string,
      samples: c.samples,
    })),
    anomalies: anomalyReport.anomalies,
    codegen: codegenOutputs,
  };

  const delimLabel = profile.delimiter === "\t" ? "TAB (\\t)" : profile.delimiter === null ? "JSONL" : `"${profile.delimiter}"`;
  const sizeLabel = profile.fileSizeBytes !== null
    ? (profile.fileSizeBytes >= 1048576
        ? `${(profile.fileSizeBytes / 1048576).toFixed(2)} MB`
        : profile.fileSizeBytes >= 1024
          ? `${(profile.fileSizeBytes / 1024).toFixed(1)} KB`
          : `${profile.fileSizeBytes} B`)
    : "stream";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Schema &amp; Data Quality Report — ${escapeHtml(profile.tableName)}</title>
<style>
  :root {
    --bg: #0b1120;
    --panel: #111827;
    --panel-2: #1e293b;
    --border: #273549;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --good: #10b981;
    --warn: #f59e0b;
    --err: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    line-height: 1.5;
  }
  .wrap { max-width: 1280px; margin: 0 auto; padding: 24px 20px 64px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .strong { font-weight: 600; }
  header.hero {
    display: flex; flex-wrap: wrap; gap: 20px; align-items: center; justify-content: space-between;
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 22px 24px;
    margin-bottom: 24px;
  }
  .hero h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.02em; }
  .hero .meta { color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 14px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .kpi {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  }
  .kpi .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi .val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  section {
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px;
    margin-bottom: 24px;
  }
  section h2 { margin: 0 0 14px; font-size: 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
  input[type="search"], select {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 7px 12px; font-size: 13px; outline: none;
  }
  input[type="search"]:focus, select:focus { border-color: var(--accent); }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  tr:hover td { background: rgba(56, 189, 248, 0.04); }
  .badge {
    display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--panel-2); color: #e2e8f0; border: 1px solid var(--border);
  }
  .badge-pk { background: rgba(16, 185, 129, 0.15); color: #34d399; border-color: rgba(16, 185, 129, 0.4); }
  .badge-error { background: rgba(239, 68, 68, 0.16); color: #fca5a5; border-color: rgba(239, 68, 68, 0.4); }
  .badge-warning { background: rgba(245, 158, 11, 0.16); color: #fcd34d; border-color: rgba(245, 158, 11, 0.4); }
  .badge-info { background: rgba(56, 189, 248, 0.15); color: #7dd3fc; border-color: rgba(56, 189, 248, 0.4); }
  .charts-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 14px; }
  .chart-card { background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
  .chart-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
  .chart-sub { font-size: 11px; color: var(--muted); margin-bottom: 8px; }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
  .tab-btn {
    background: var(--panel-2); color: var(--muted); border: 1px solid var(--border); border-radius: 8px;
    padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .tab-btn.active { background: var(--accent); color: #082f49; border-color: var(--accent); }
  .copy-btn {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px;
    padding: 6px 12px; font-size: 12px; cursor: pointer;
  }
  .copy-btn:hover { border-color: var(--accent); }
  pre.code-box {
    background: #060a14; border: 1px solid var(--border); border-radius: 10px; padding: 14px;
    overflow-x: auto; font-size: 12.5px; line-height: 1.5; margin: 0; color: #e2e8f0;
  }
  .muted { color: var(--muted); }
  footer { text-align: center; color: var(--muted); font-size: 12px; margin-top: 28px; }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <h1>${escapeHtml(profile.tableName)} <span class="muted" style="font-weight:400;font-size:15px">Data Quality &amp; Schema Profile</span></h1>
      <div class="meta">
        <span>Source: <strong class="mono">${escapeHtml(profile.source)}</strong></span>
        <span>Format: <strong>${escapeHtml(profile.format.toUpperCase())}</strong></span>
        <span>Delimiter: <strong class="mono">${escapeHtml(delimLabel)}</strong></span>
        <span>Size: <strong>${escapeHtml(sizeLabel)}</strong></span>
      </div>
    </div>
    <div>${renderHealthGaugeSvg(anomalyReport.healthScore)}</div>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="lbl">Rows Profiled</div><div class="val mono">${profile.rowCount.toLocaleString("en-US")}</div></div>
    <div class="kpi"><div class="lbl">Columns</div><div class="val mono">${profile.columnCount}</div></div>
    <div class="kpi"><div class="lbl">Primary Key Candidates</div><div class="val mono">${profile.primaryKeyCandidates.length}</div></div>
    <div class="kpi"><div class="lbl">Errors</div><div class="val mono" style="color:var(--err)">${anomalyReport.countsBySeverity.error}</div></div>
    <div class="kpi"><div class="lbl">Warnings</div><div class="val mono" style="color:var(--warn)">${anomalyReport.countsBySeverity.warning}</div></div>
    <div class="kpi"><div class="lbl">Info Notices</div><div class="val mono" style="color:var(--accent)">${anomalyReport.countsBySeverity.info}</div></div>
  </div>

  <section>
    <h2>Column Profile <span class="muted mono" style="font-size:12px" id="col-count-label"></span></h2>
    <div class="controls">
      <input type="search" id="col-search" placeholder="Search columns..." />
      <select id="col-type-filter">
        <option value="">All types</option>
      </select>
      <select id="col-null-filter">
        <option value="">All nullability</option>
        <option value="nullable">Nullable only</option>
        <option value="nonnull">NOT NULL only</option>
        <option value="pk">PK candidates only</option>
      </select>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Column</th>
            <th>Inferred Type</th>
            <th>Nulls</th>
            <th>Distinct</th>
            <th>Summary / Range</th>
            <th>Samples</th>
          </tr>
        </thead>
        <tbody id="col-tbody"></tbody>
      </table>
    </div>
  </section>

  ${chartCardsHtml ? `<section>
    <h2>Distributions &amp; Categories</h2>
    <div class="charts-grid">${chartCardsHtml}</div>
  </section>` : ""}

  <section>
    <h2>Anomaly Browser <span class="muted mono" style="font-size:12px" id="anom-count-label"></span></h2>
    <div class="controls">
      <input type="search" id="anom-search" placeholder="Filter anomalies by column or message..." />
      <select id="anom-sev-filter">
        <option value="">All severities</option>
        <option value="error">Error</option>
        <option value="warning">Warning</option>
        <option value="info">Info</option>
      </select>
      <select id="anom-cat-filter">
        <option value="">All categories</option>
        <option value="RAGGED_ROW">RAGGED_ROW</option>
        <option value="TYPE_DRIFT">TYPE_DRIFT</option>
        <option value="NUMERIC_OUTLIER">NUMERIC_OUTLIER</option>
        <option value="DUPLICATE_PK_CANDIDATE">DUPLICATE_PK_CANDIDATE</option>
        <option value="WHITESPACE_CONTROL">WHITESPACE_CONTROL</option>
        <option value="MOJIBAKE">MOJIBAKE</option>
        <option value="PARSE_WARNING">PARSE_WARNING</option>
      </select>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Category</th>
            <th>Row #</th>
            <th>Column</th>
            <th>Value</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody id="anom-tbody"></tbody>
      </table>
    </div>
  </section>

  <section>
    <h2>
      <span>Generated Schemas</span>
      <button type="button" class="copy-btn" id="copy-code-btn">Copy to clipboard</button>
    </h2>
    <div class="tabs" id="code-tabs">
      <button type="button" class="tab-btn active" data-fmt="postgres">PostgreSQL</button>
      <button type="button" class="tab-btn" data-fmt="sqlite">SQLite</button>
      <button type="button" class="tab-btn" data-fmt="duckdb">DuckDB</button>
      <button type="button" class="tab-btn" data-fmt="ts">TypeScript</button>
      <button type="button" class="tab-btn" data-fmt="zod">Zod</button>
      <button type="button" class="tab-btn" data-fmt="jsonschema">JSON Schema</button>
    </div>
    <pre class="code-box mono" id="code-output"></pre>
  </section>

  <footer>Generated offline by <strong>csv-schema-inferrer</strong> · Zero external dependencies · Zero CDNs</footer>
</div>

<script id="report-data" type="application/json">${safeJsonEmbed(payload)}</script>
<script>
(function () {
  var rawEl = document.getElementById("report-data");
  var data = JSON.parse(rawEl ? rawEl.textContent : "{}");
  var columns = data.columns || [];
  var anomalies = data.anomalies || [];
  var codegen = data.codegen || {};

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Populate type filter
  var typeSet = {};
  for (var i = 0; i < columns.length; i++) {
    typeSet[columns[i].type] = true;
  }
  var typeSel = document.getElementById("col-type-filter");
  Object.keys(typeSet).sort().forEach(function (t) {
    var opt = document.createElement("option");
    opt.value = t;
    opt.textContent = t;
    typeSel.appendChild(opt);
  });

  function renderColumns() {
    var q = (document.getElementById("col-search").value || "").toLowerCase();
    var tf = document.getElementById("col-type-filter").value;
    var nf = document.getElementById("col-null-filter").value;
    var filtered = columns.filter(function (c) {
      if (q && c.name.toLowerCase().indexOf(q) === -1 && c.type.toLowerCase().indexOf(q) === -1) return false;
      if (tf && c.type !== tf) return false;
      if (nf === "nullable" && !c.nullable) return false;
      if (nf === "nonnull" && c.nullable) return false;
      if (nf === "pk" && !c.isPrimaryKeyCandidate) return false;
      return true;
    });

    document.getElementById("col-count-label").textContent = filtered.length + " / " + columns.length + " shown";
    var tbody = document.getElementById("col-tbody");
    tbody.innerHTML = filtered.map(function (c) {
      var typeBadge = '<span class="badge">' + esc(c.type + (c.subtype ? " (" + c.subtype + ")" : "")) + "</span>";
      if (c.isPrimaryKeyCandidate) typeBadge += ' <span class="badge badge-pk">PK</span>';
      var summary = c.numeric
        ? "min " + c.numeric.min + " · med " + c.numeric.median + " · max " + c.numeric.max
        : "len " + c.string.minLength + ".." + c.string.maxLength + " (avg " + c.string.avgLength + ")";
      var samples = (c.samples || []).slice(0, 3).map(function (v) {
        return esc(v.length > 28 ? v.slice(0, 27) + "…" : v);
      }).join(", ");
      return "<tr>" +
        '<td class="mono strong">' + esc(c.name) + "</td>" +
        "<td>" + typeBadge + "</td>" +
        '<td class="mono">' + c.nullCount + " (" + (c.nullRate * 100).toFixed(1) + "%)</td>" +
        '<td class="mono">' + c.distinctCount + (c.distinctCapped ? "+" : "") + "</td>" +
        '<td class="mono muted">' + esc(summary) + "</td>" +
        '<td class="mono muted">' + samples + "</td>" +
      "</tr>";
    }).join("");
  }

  function renderAnomalies() {
    var q = (document.getElementById("anom-search").value || "").toLowerCase();
    var sf = document.getElementById("anom-sev-filter").value;
    var cf = document.getElementById("anom-cat-filter").value;
    var filtered = anomalies.filter(function (a) {
      if (sf && a.severity !== sf) return false;
      if (cf && a.category !== cf) return false;
      if (q) {
        var hay = ((a.column || "") + " " + (a.message || "") + " " + (a.value || "")).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    document.getElementById("anom-count-label").textContent = filtered.length + " / " + anomalies.length + " shown";
    var tbody = document.getElementById("anom-tbody");
    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted">No matching anomalies.</td></tr>';
      return;
    }
    tbody.innerHTML = filtered.slice(0, 250).map(function (a) {
      return "<tr>" +
        '<td><span class="badge badge-' + esc(a.severity) + '">' + esc(a.severity) + "</span></td>" +
        '<td class="mono">' + esc(a.category) + "</td>" +
        '<td class="mono">' + esc(a.rowNumber) + "</td>" +
        '<td class="mono">' + esc(a.column || "—") + "</td>" +
        '<td class="mono muted">' + esc(a.value || "") + "</td>" +
        "<td>" + esc(a.message) + "</td>" +
      "</tr>";
    }).join("");
  }

  var activeFmt = "postgres";
  function renderCode() {
    var box = document.getElementById("code-output");
    box.textContent = codegen[activeFmt] || "";
    var btns = document.querySelectorAll("#code-tabs .tab-btn");
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute("data-fmt") === activeFmt) btns[i].classList.add("active");
      else btns[i].classList.remove("active");
    }
  }

  document.getElementById("col-search").addEventListener("input", renderColumns);
  document.getElementById("col-type-filter").addEventListener("change", renderColumns);
  document.getElementById("col-null-filter").addEventListener("change", renderColumns);
  document.getElementById("anom-search").addEventListener("input", renderAnomalies);
  document.getElementById("anom-sev-filter").addEventListener("change", renderAnomalies);
  document.getElementById("anom-cat-filter").addEventListener("change", renderAnomalies);

  document.getElementById("code-tabs").addEventListener("click", function (ev) {
    var target = ev.target;
    if (target && target.getAttribute && target.getAttribute("data-fmt")) {
      activeFmt = target.getAttribute("data-fmt");
      renderCode();
    }
  });

  document.getElementById("copy-code-btn").addEventListener("click", function () {
    var text = codegen[activeFmt] || "";
    var btn = document.getElementById("copy-code-btn");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        btn.textContent = "Copied!";
        setTimeout(function () { btn.textContent = "Copy to clipboard"; }, 1500);
      });
    }
  });

  renderColumns();
  renderAnomalies();
  renderCode();
})();
</script>
</body>
</html>
`;
}
