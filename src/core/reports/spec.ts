/** Provider-neutral report data. All computations use arithmetic over declared
 * numeric controls; model-authored JavaScript is never evaluated. */
export type ReportValue = number | string;
export interface ReportControl { id: string; label: string; value: number; min: number; max: number; step?: number; options?: number[]; format?: string; currency?: string }
export interface ReportMetric { label: string; value: ReportValue; format?: string; currency?: string; change?: string; note?: string }
export interface ReportSection {
  type: "text" | "metrics" | "chart" | "table" | "diagram" | "map" | "image";
  title: string; description?: string; source?: string;
  span?: "full" | "half";
  text?: string; metrics?: ReportMetric[];
  chartType?: "line" | "bar" | "area" | "scatter" | "donut";
  labels?: string[]; series?: Array<{ name: string; values: ReportValue[] }>; xValues?: number[];
  format?: string; currency?: string;
  columns?: string[]; rows?: Array<Array<string | number | boolean | null>>;
  nodes?: Array<{ id: string; label: string; description?: string }>;
  edges?: Array<{ from: string; to: string; label?: string }>;
  points?: Array<{ label: string; lat: number; lon: number; description?: string }>;
  imagePath?: string; alt?: string;
}
export interface ReportSpec { version: 1; title: string; subtitle?: string; summary?: string; theme?: "dark" | "light"; illustrative?: boolean; controls?: ReportControl[]; sections: ReportSection[]; sources?: Array<{ title: string; url?: string; note?: string }> }

/** Self-contained so the exact same parser can run in the native renderer. */
export function evaluateReportExpression(value: ReportValue, variables: Record<string, number>): number {
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error("Value must be finite"); return value; }
  if (typeof value !== "string" || value.length > 300) throw new Error("Expected a number or a short arithmetic expression");
  const pattern = /\s*([A-Za-z][A-Za-z0-9_]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[()+*/%\-])/gy;
  const tokens: string[] = []; let position = 0;
  while (position < value.trimEnd().length) { pattern.lastIndex = position; const match = pattern.exec(value); if (!match) throw new Error("Only arithmetic and declared controls are allowed"); tokens.push(match[1]); position = pattern.lastIndex; }
  let cursor = 0;
  function atom(): number {
    const token = tokens[cursor++];
    if (token === "+") return atom();
    if (token === "-") return -atom();
    if (token === "(") { const result = sum(); if (tokens[cursor++] !== ")") throw new Error("Unclosed parenthesis"); return result; }
    if (token && /^[A-Za-z]/.test(token)) { if (!Object.prototype.hasOwnProperty.call(variables, token)) throw new Error(`Unknown control: ${token}`); return variables[token]; }
    if (!token || !/^(?:\d|\.)/.test(token)) throw new Error("Incomplete expression");
    return Number(token);
  }
  function product(): number { let result = atom(); while (["*", "/", "%"].includes(tokens[cursor])) { const op = tokens[cursor++]; const rhs = atom(); result = op === "*" ? result * rhs : op === "/" ? result / rhs : result % rhs; } return result; }
  function sum(): number { let result = product(); while (["+", "-"].includes(tokens[cursor])) { const op = tokens[cursor++]; const rhs = product(); result = op === "+" ? result + rhs : result - rhs; } return result; }
  const result = sum();
  if (cursor !== tokens.length || !Number.isFinite(result)) throw new Error("Calculation is not defined for these settings");
  return result;
}

export function reportVariables(spec: ReportSpec, values: Record<string, number> = {}): Record<string, number> {
  const variables: Record<string, number> = Object.create(null);
  for (const control of spec.controls || []) {
    const value = values[control.id] ?? control.value;
    if (!Number.isFinite(value) || value < control.min || value > control.max || (control.options && !control.options.includes(value))) throw new Error(`Control ${control.id} is out of range`);
    if (!control.options) { const steps = (value-control.min)/(control.step??1); if (Math.abs(steps-Math.round(steps))>1e-7) throw new Error(`Control ${control.id} value must align with its step; use a smaller step for decimal values`); }
    variables[control.id] = value;
  }
  for (const key of Object.keys(values)) if (!Object.prototype.hasOwnProperty.call(variables, key)) throw new Error(`Unknown control: ${key}`);
  return variables;
}

export function validateReportSpec(value: unknown): ReportSpec {
  const fail = (message: string): never => { throw new Error(`Invalid report: ${message}`); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("expected an object");
  const spec = value as ReportSpec;
  const text = (value: unknown, name: string, max = 1000) => { if (typeof value !== "string" || !value.trim() || value.length > max) fail(`${name} must contain 1-${max} characters`); };
  text(spec.title, "title", 200);
  if (spec.version !== 1) fail("version must be 1");
  if (spec.theme && !["dark", "light"].includes(spec.theme)) fail("theme must be dark or light");
  if (spec.illustrative !== undefined && typeof spec.illustrative !== "boolean") fail("illustrative must be boolean");
  if (spec.summary) text(spec.summary, "summary", 10000);
  if (spec.subtitle) text(spec.subtitle, "subtitle", 1000);
  if (!Array.isArray(spec.sections) || !spec.sections.length || spec.sections.length > 40) fail("sections must contain 1-40 panels");
  if (spec.controls && (!Array.isArray(spec.controls) || spec.controls.length > 12)) fail("at most 12 controls are supported");
  const ids = new Set<string>();
  for (const c of spec.controls || []) {
    if (!c || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(c.id) || ids.has(c.id)) fail("control ids must be unique identifiers");
    ids.add(c.id); text(c.label, "control label", 120);
    if (![c.value, c.min, c.max].every(Number.isFinite) || c.min >= c.max || c.value < c.min || c.value > c.max) fail(`invalid range for ${c.id}`);
    if (c.step !== undefined && (!Number.isFinite(c.step) || c.step <= 0)) fail("control step must be positive");
    if (c.options && (!Array.isArray(c.options) || c.options.length < 2 || c.options.length > 30 || !c.options.every(n => Number.isFinite(n) && n >= c.min && n <= c.max) || !c.options.includes(c.value))) fail("select options must be in range and include the initial value");
  }
  const variables = reportVariables(spec);
  const formatted = (item: { format?: string; currency?: string }) => {
    if (item.format && !["number", "currency", "percent"].includes(item.format)) fail("format must be number, currency or percent");
    if (item.currency && !/^[A-Z]{3}$/.test(item.currency)) fail("currency must be a three-letter code");
    if (item.format === "currency" && !item.currency) fail("currency format needs a currency code");
    try { if (item.currency) new Intl.NumberFormat("en", { style: "currency", currency: item.currency }); } catch { fail("invalid currency"); }
  };
  for (const control of spec.controls || []) formatted(control);
  let totalPoints = 0;
  for (const section of spec.sections) {
    if (!section || !["text", "metrics", "chart", "table", "diagram", "map", "image"].includes(section.type)) fail("unsupported section type");
    text(section.title, "section title", 200);
    if (section.span && !["full","half"].includes(section.span)) fail("span must be full or half");
    if (section.description) text(section.description, "description", 2000);
    if (section.source) text(section.source, "source", 2000);
    formatted(section);
    if (section.type === "text") text(section.text, "text", 30000);
    if (section.type === "metrics") {
      if (!Array.isArray(section.metrics) || !section.metrics.length || section.metrics.length > 12) fail("metrics needs 1-12 values");
      for (const metric of section.metrics!) { text(metric.label, "metric label", 150); formatted(metric); evaluateReportExpression(metric.value, variables); if (metric.change) text(metric.change, "metric change", 100); if (metric.note) text(metric.note, "metric note", 2000); }
    }
    if (section.type === "chart") {
      if (section.chartType && !["line", "bar", "area", "scatter", "donut"].includes(section.chartType)) fail("unsupported chart type");
      if (!Array.isArray(section.labels) || !section.labels.length || section.labels.length > 500 || !section.labels.every(label => typeof label === "string" && label.length <= 120)) fail("chart labels must contain 1-500 short labels");
      if (!Array.isArray(section.series) || !section.series.length || section.series.length > 8) fail("chart needs 1-8 series");
      for (const series of section.series!) { text(series.name, "series name", 120); if (!Array.isArray(series.values) || series.values.length !== section.labels!.length) fail("series length must match labels"); for (const v of series.values) { const n = evaluateReportExpression(v, variables); if (section.chartType === "donut" && n < 0) fail("donut values cannot be negative"); } totalPoints += series.values.length; }
      if (section.chartType === "donut" && (section.series!.length !== 1 || section.labels!.length > 24)) fail("donut supports one series and at most 24 slices");
      if (section.xValues && (section.xValues.length !== section.labels!.length || !section.xValues.every(Number.isFinite))) fail("scatter xValues must match labels");
    }
    if (section.type === "table") {
      if (!Array.isArray(section.columns) || !section.columns.length || section.columns.length > 20) fail("table needs 1-20 columns");
      section.columns!.forEach(c => text(c, "column", 150));
      if (!Array.isArray(section.rows) || section.rows.length > 2000 || !section.rows.every(row => Array.isArray(row) && row.length === section.columns!.length && row.every(cell => cell === null || typeof cell === "boolean" || typeof cell === "string" && cell.length <= 5000 || typeof cell === "number" && Number.isFinite(cell)))) fail("table rows must match columns and contain finite, bounded cells");
    }
    if (section.type === "diagram") {
      if (!Array.isArray(section.nodes) || !section.nodes.length || section.nodes.length > 40 || !Array.isArray(section.edges) || section.edges.length > 100) fail("diagram needs 1-40 nodes and up to 100 edges");
      const nodes = new Set<string>();
      for (const node of section.nodes!) { text(node.id, "node id", 60); text(node.label, "node label", 120); if (nodes.has(node.id)) fail("duplicate diagram node"); nodes.add(node.id); if (node.description) text(node.description, "node description", 2000); }
      for (const edge of section.edges!) { if (!nodes.has(edge.from) || !nodes.has(edge.to)) fail("diagram edge references a missing node"); if (edge.label) text(edge.label, "edge label", 100); }
    }
    if (section.type === "map") {
      if (!Array.isArray(section.points) || !section.points.length || section.points.length > 500) fail("map needs 1-500 points");
      for (const point of section.points!) { text(point.label, "point label", 150); if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon) || Math.abs(point.lat) > 90 || Math.abs(point.lon) > 180) fail("invalid map coordinates"); if (point.description) text(point.description, "point description", 2000); }
    }
    if (section.type === "image") { text(section.imagePath, "imagePath", 300); text(section.alt, "image alt", 2000); }
  }
  if (totalPoints > 5000) fail("at most 5000 chart points per report");
  if (spec.sources && (!Array.isArray(spec.sources) || spec.sources.length > 50)) fail("at most 50 sources");
  for (const source of spec.sources || []) { text(source.title, "source title", 500); if (source.note) text(source.note, "source note", 3000); if (source.url && !/^https?:\/\//.test(source.url)) fail("source URLs must be http(s)"); if (source.url) { const parsed = new URL(source.url); if (parsed.username || parsed.password) fail("source URL must not contain credentials"); } }
  if (Buffer.byteLength(JSON.stringify(spec)) > 2 * 1024 * 1024) fail("report spec exceeds 2 MB");
  const sorted = (value: any): any => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  return sorted(JSON.parse(JSON.stringify(spec)));
}

export function resolvedReport(spec: ReportSpec, values?: Record<string, number>): ReportSpec {
  const variables = reportVariables(spec, values);
  return { ...spec, controls: spec.controls?.map(c => ({ ...c, value: variables[c.id] })), sections: spec.sections.map(section => ({ ...section,
    ...(section.metrics ? { metrics: section.metrics.map(metric => ({ ...metric, value: evaluateReportExpression(metric.value, variables) })) } : {}),
    ...(section.series ? { series: section.series.map(series => ({ ...series, values: series.values.map(value => evaluateReportExpression(value, variables)) })) } : {}),
  })) };
}

export function reportRows(spec: ReportSpec): Array<Array<string | number | boolean | null>> {
  const rows: Array<Array<string | number | boolean | null>> = [[spec.title], ...(spec.illustrative ? [["Illustrative data; not actual business figures."]] : []), [spec.summary || ""]];
  for (const section of resolvedReport(spec).sections) {
    rows.push([], [section.title], [section.description || ""]);
    if (section.metrics) rows.push(["Metric", "Value", "Change", "Note"], ...section.metrics.map(m => [m.label, m.value, m.change || "", m.note || ""]));
    if (section.series) rows.push(["Label", ...section.series.map(s => s.name)], ...(section.labels || []).map((label, i) => [label, ...section.series!.map(series => series.values[i])]));
    if (section.rows) rows.push(section.columns || [], ...section.rows);
    if (section.text) rows.push(...section.text.split("\n").map(line => [line]));
    if (section.nodes) rows.push(["Node", "Description"], ...section.nodes.map(node => [node.label, node.description || ""]));
    if (section.edges) rows.push(["From", "To", "Relationship"], ...section.edges.map(edge => [edge.from, edge.to, edge.label || ""]));
    if (section.points) rows.push(["Location", "Latitude", "Longitude", "Description"], ...section.points.map(point => [point.label, point.lat, point.lon, point.description || ""]));
    if (section.imagePath) rows.push([section.alt || "Image", section.imagePath]);
    if (section.source) rows.push(["Source", section.source]);
  }
  if (spec.sources?.length) rows.push([], ["Sources"], ...spec.sources.map(source => [source.title, source.url || "", source.note || ""]));
  return rows;
}

export function reportCsv(spec: ReportSpec): string {
  const cell = (value: unknown) => { let text = String(value ?? ""); if (/^[=+\-@\t\r]/.test(text) && typeof value !== "number") text = "'" + text; return '"' + text.replace(/"/g, '""') + '"'; };
  return "\uFEFF" + reportRows(spec).map(row => row.map(cell).join(",")).join("\r\n");
}
