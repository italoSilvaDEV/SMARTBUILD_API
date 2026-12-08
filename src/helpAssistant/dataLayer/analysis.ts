import { bucketDate, CellValue, ColumnDef, FieldDef, formatCell, QueryError, Row } from "./queryEngine";

/**
 * Análises estatísticas determinísticas sobre linhas já filtradas (nada de código vindo do modelo).
 * O modelo escolhe o tipo e os campos; o servidor calcula de verdade, em vez de "estimar de cabeça".
 */

export const ANALYSIS_TYPES = ["distribution", "correlation", "trend", "outliers", "pareto"] as const;
export type AnalysisType = (typeof ANALYSIS_TYPES)[number];

export interface AnalysisSpec {
  type: AnalysisType;
  field?: string;
  x?: string;
  y?: string;
  by?: string;
  dateField?: string;
  bucket?: "day" | "week" | "month" | "quarter" | "year";
  agg?: "sum" | "avg" | "count";
  method?: "iqr" | "zscore";
  threshold?: number;
  bins?: number;
  periods?: number;
  topN?: number;
  share?: number;
}

export interface AnalysisResult {
  type: AnalysisType;
  /** Resumo para o modelo (valores já formatados quando monetários). */
  summary: Record<string, unknown>;
  /** Tabela anexável ao relatório (outliers, pareto, série). */
  table?: { title: string; columns: ColumnDef[]; rows: Row[] };
  chart?: { mode: "bar" | "line"; data: { label: string; value: number }[] };
}

const round = (value: number, digits = 2) => {
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
};

function numericField(fields: Map<string, FieldDef>, name: unknown, label: string): FieldDef {
  const field = typeof name === "string" ? fields.get(name) : undefined;
  if (!field) throw new QueryError(`${label}: campo desconhecido "${String(name)}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
  if (!["number", "money", "percent"].includes(field.type)) throw new QueryError(`${label}: "${field.name}" não é numérico (${field.type})`);
  return field;
}

function values(rows: Row[], field: string): number[] {
  const out: number[] = [];
  for (const row of rows) {
    const v = row[field];
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  }
  return out;
}

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
const mean = (list: number[]) => (list.length ? sum(list) / list.length : 0);

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined ? sorted[base] + rest * (sorted[base + 1] - sorted[base]) : sorted[base];
}

function stddev(list: number[]): number {
  if (list.length < 2) return 0;
  const m = mean(list);
  return Math.sqrt(sum(list.map((v) => (v - m) ** 2)) / (list.length - 1));
}

/** Regressão linear simples y = a + b x. */
export function linearFit(xs: number[], ys: number[]): { slope: number; intercept: number; r: number | null } {
  const n = xs.length;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return { slope, intercept: my - slope * mx, r: sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy) };
}

function strength(r: number): string {
  const a = Math.abs(r);
  const word = a >= 0.7 ? "strong" : a >= 0.4 ? "moderate" : a >= 0.2 ? "weak" : "negligible";
  return `${word} ${r >= 0 ? "positive" : "negative"}`;
}

/* ------------------------------------------------------------------ */

function distribution(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  const field = numericField(fields, spec.field, "distribution");
  const list = values(rows, field.name);
  if (!list.length) throw new QueryError(`distribution: nenhum valor em "${field.name}" nas linhas filtradas`);
  const sorted = [...list].sort((a, b) => a - b);
  const fmt = (v: number) => formatCell(round(v), field.type);
  const bins = Math.min(Math.max(Math.floor(spec.bins ?? 6), 2), 12);
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  const width = (hi - lo) / bins || 1;
  const counts = new Array(bins).fill(0);
  for (const v of list) counts[Math.min(Math.floor((v - lo) / width), bins - 1)] += 1;
  const histogram = counts.map((count, i) => ({ from: fmt(lo + i * width), to: fmt(lo + (i + 1) * width), count }));
  return {
    type: "distribution",
    summary: {
      field: field.name,
      n: list.length,
      min: fmt(lo),
      p10: fmt(quantile(sorted, 0.1)),
      p25: fmt(quantile(sorted, 0.25)),
      median: fmt(quantile(sorted, 0.5)),
      mean: fmt(mean(list)),
      p75: fmt(quantile(sorted, 0.75)),
      p90: fmt(quantile(sorted, 0.9)),
      max: fmt(hi),
      stddev: fmt(stddev(list)),
      histogram,
    },
    chart: { mode: "bar", data: histogram.map((bin) => ({ label: `${bin.from}–${bin.to}`, value: bin.count })) },
  };
}

function correlation(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  const x = numericField(fields, spec.x, "correlation.x");
  const y = numericField(fields, spec.y, "correlation.y");
  const pairs = rows.filter((row) => typeof row[x.name] === "number" && typeof row[y.name] === "number");
  if (pairs.length < 3) throw new QueryError("correlation: são necessárias pelo menos 3 linhas com os dois valores");
  const xs = pairs.map((row) => row[x.name] as number);
  const ys = pairs.map((row) => row[y.name] as number);
  const fit = linearFit(xs, ys);
  return {
    type: "correlation",
    summary: {
      x: x.name,
      y: y.name,
      n: pairs.length,
      correlation: fit.r === null ? null : round(fit.r, 3),
      rSquared: fit.r === null ? null : round(fit.r ** 2, 3),
      strength: fit.r === null ? "undefined (no variation)" : strength(fit.r),
      slope: round(fit.slope, 4),
      intercept: round(fit.intercept, 2),
      reading: `each +1 in ${x.name} goes with ${fit.slope >= 0 ? "+" : ""}${round(fit.slope, 4)} in ${y.name} on average (correlation is not causation).`,
    },
  };
}

function stepBucket(key: string, bucket: string, step: number): string {
  const [yStr, rest] = key.split("-");
  const y = Number(yStr);
  if (bucket === "year") return String(y + step);
  if (bucket === "quarter") {
    const q = Number(rest.replace("Q", "")) - 1 + step;
    return `${y + Math.floor(q / 4)}-Q${((q % 4) + 4) % 4 + 1}`;
  }
  if (bucket === "month") {
    const index = y * 12 + (Number(rest) - 1) + step;
    return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
  }
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + step * (bucket === "week" ? 7 : 1));
  return date.toISOString().slice(0, 10);
}

function trend(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  const agg = spec.agg ?? "sum";
  const bucket = spec.bucket ?? "month";
  const dateField = fields.get(spec.dateField ?? "");
  if (!dateField || dateField.type !== "date") throw new QueryError(`trend: dateField deve ser um campo de data`, `datas: ${[...fields.values()].filter((f) => f.type === "date").map((f) => f.name).join(", ")}`);
  const valueField = agg === "count" ? null : numericField(fields, spec.field, "trend");

  const groups = new Map<string, number[]>();
  for (const row of rows) {
    const d = row[dateField.name];
    if (typeof d !== "string") continue;
    const key = bucketDate(d, bucket);
    const list = groups.get(key) ?? [];
    if (agg === "count") list.push(1);
    else if (typeof row[valueField!.name] === "number") list.push(row[valueField!.name] as number);
    groups.set(key, list);
  }
  if (groups.size < 2) throw new QueryError("trend: são necessários pelo menos 2 períodos com dados");

  const keys = [...groups.keys()].sort();
  const series: { period: string; value: number }[] = [];
  let cursor = keys[0];
  for (let guard = 0; guard < 400; guard += 1) {
    const list = groups.get(cursor) ?? [];
    series.push({ period: cursor, value: round(agg === "avg" ? mean(list) : sum(list)) });
    if (cursor === keys[keys.length - 1]) break;
    cursor = stepBucket(cursor, bucket, 1);
  }

  const xs = series.map((_, i) => i);
  const ys = series.map((point) => point.value);
  const fit = linearFit(xs, ys);
  const type = agg === "count" ? "number" : valueField!.type;
  const fmt = (v: number) => formatCell(round(v), type as FieldDef["type"]);
  const last = ys[ys.length - 1];
  const prev = ys[ys.length - 2];
  const periods = Math.min(Math.max(Math.floor(spec.periods ?? 0), 0), 6);
  const forecast = Array.from({ length: periods }, (_, i) => ({ period: stepBucket(keys[keys.length - 1], bucket, i + 1), projected: fmt(Math.max(fit.intercept + fit.slope * (series.length + i), agg === "avg" ? Number.NEGATIVE_INFINITY : 0)) }));
  const direction = Math.abs(fit.slope) < Math.abs(mean(ys)) * 0.02 ? "flat" : fit.slope > 0 ? "up" : "down";

  return {
    type: "trend",
    summary: {
      metric: agg === "count" ? "count" : `${agg} of ${valueField!.name}`,
      bucket,
      periods: series.length,
      direction,
      slopePerPeriod: fmt(fit.slope),
      firstPeriod: { period: series[0].period, value: fmt(ys[0]) },
      lastPeriod: { period: series[series.length - 1].period, value: fmt(last) },
      changeVsPreviousPeriod: prev ? `${round(((last - prev) / Math.abs(prev)) * 100, 1)}%` : null,
      note: "The last period may be incomplete (current period).",
      ...(forecast.length ? { projection: forecast, projectionNote: "simple linear projection, not a guarantee" } : {}),
    },
    table: { title: "Trend", columns: [{ key: "period", label: "Period", type: "string" }, { key: "value", label: "Value", type }], rows: series.map((point) => ({ period: point.period, value: point.value })) },
    chart: { mode: "line", data: series.map((point) => ({ label: point.period, value: point.value })) },
  };
}

function outliers(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  const field = numericField(fields, spec.field, "outliers");
  const list = values(rows, field.name);
  if (list.length < 4) throw new QueryError("outliers: são necessárias pelo menos 4 linhas com valor");
  const sorted = [...list].sort((a, b) => a - b);
  const method = spec.method ?? "iqr";
  let lower: number;
  let upper: number;
  if (method === "zscore") {
    const m = mean(list);
    const s = stddev(list) || 1;
    const t = spec.threshold ?? 3;
    lower = m - t * s;
    upper = m + t * s;
  } else {
    const q1 = quantile(sorted, 0.25);
    const q3 = quantile(sorted, 0.75);
    const k = spec.threshold ?? 1.5;
    lower = q1 - k * (q3 - q1);
    upper = q3 + k * (q3 - q1);
  }
  const med = quantile(sorted, 0.5);
  const flagged = rows
    .filter((row) => typeof row[field.name] === "number" && ((row[field.name] as number) < lower || (row[field.name] as number) > upper))
    .sort((a, b) => Math.abs((b[field.name] as number) - med) - Math.abs((a[field.name] as number) - med));
  const limit = Math.min(Math.max(Math.floor(spec.topN ?? 15), 1), 50);
  const idColumns = [...fields.values()].filter((f) => f.type === "string" && !/id$/i.test(f.name)).slice(0, 2);
  const columns: ColumnDef[] = [...idColumns.map((f) => ({ key: f.name, label: f.label, type: f.type })), { key: field.name, label: fields.get(field.name)!.label, type: field.type }];
  const fmt = (v: number) => formatCell(round(v), field.type);
  return {
    type: "outliers",
    summary: {
      field: field.name,
      method,
      n: list.length,
      median: fmt(med),
      lowerBound: fmt(lower),
      upperBound: fmt(upper),
      outlierCount: flagged.length,
      shown: Math.min(flagged.length, limit),
      outliers: flagged.slice(0, limit).map((row) => Object.fromEntries(columns.map((c) => [c.key, formatCell(row[c.key] ?? null, c.type)]))),
    },
    table: flagged.length ? { title: "Outliers", columns, rows: flagged.slice(0, limit).map((row) => Object.fromEntries(columns.map((c) => [c.key, (row[c.key] ?? null) as CellValue]))) } : undefined,
  };
}

function pareto(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  const field = numericField(fields, spec.field, "pareto");
  const by = fields.get(spec.by ?? "");
  if (!by) throw new QueryError(`pareto: "by" desconhecido "${String(spec.by)}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
  const totals = new Map<string, number>();
  for (const row of rows) {
    const v = row[field.name];
    if (typeof v !== "number") continue;
    const key = String(row[by.name] ?? "(empty)");
    totals.set(key, (totals.get(key) ?? 0) + v);
  }
  const entries = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const total = sum(entries.map(([, v]) => v));
  if (!entries.length || total === 0) throw new QueryError("pareto: sem valores para analisar");
  const target = Math.min(Math.max(spec.share ?? 80, 1), 100);
  let cumulative = 0;
  let reach = entries.length;
  const detailed = entries.map(([key, value], i) => {
    cumulative += value;
    const pct = (cumulative / total) * 100;
    if (reach === entries.length && pct >= target) reach = i + 1;
    return { key, value, share: (value / total) * 100, cumulative: pct };
  });
  const topN = Math.min(Math.max(Math.floor(spec.topN ?? 10), 1), 30);
  const hhi = sum(detailed.map((d) => (d.share / 100) ** 2));
  const columns: ColumnDef[] = [
    { key: "key", label: by.label, type: "string" },
    { key: "value", label: fields.get(field.name)!.label, type: field.type },
    { key: "share", label: "Share %", type: "percent" },
    { key: "cumulative", label: "Cumulative %", type: "percent" },
  ];
  return {
    type: "pareto",
    summary: {
      field: field.name,
      by: by.name,
      groups: entries.length,
      total: formatCell(round(total), field.type),
      groupsToReachShare: { share: `${target}%`, groups: reach, ofGroups: entries.length, groupsShare: `${round((reach / entries.length) * 100, 1)}%` },
      topNShare: `${round(detailed.slice(0, topN).reduce((acc, d) => acc + d.share, 0), 1)}% in the top ${Math.min(topN, entries.length)}`,
      concentrationIndexHHI: round(hhi, 3),
      top: detailed.slice(0, topN).map((d) => ({ [by.name]: d.key, value: formatCell(round(d.value), field.type), share: `${round(d.share, 1)}%`, cumulative: `${round(d.cumulative, 1)}%` })),
    },
    table: { title: "Pareto", columns, rows: detailed.slice(0, 30).map((d) => ({ key: d.key, value: round(d.value), share: round(d.share, 1), cumulative: round(d.cumulative, 1) })) },
    chart: { mode: "bar", data: detailed.slice(0, 8).map((d) => ({ label: d.key.slice(0, 26), value: round(d.value) })) },
  };
}

export function runAnalysis(rows: Row[], fields: Map<string, FieldDef>, spec: AnalysisSpec): AnalysisResult {
  if (!ANALYSIS_TYPES.includes(spec.type)) throw new QueryError(`tipo de análise inválido: "${String(spec.type)}"`, `tipos: ${ANALYSIS_TYPES.join(", ")}`);
  if (!rows.length) throw new QueryError("nenhuma linha casou com o filtro; nada a analisar");
  switch (spec.type) {
    case "distribution":
      return distribution(rows, fields, spec);
    case "correlation":
      return correlation(rows, fields, spec);
    case "trend":
      return trend(rows, fields, spec);
    case "outliers":
      return outliers(rows, fields, spec);
    default:
      return pareto(rows, fields, spec);
  }
}
