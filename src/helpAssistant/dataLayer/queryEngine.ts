/**
 * Motor de consulta genérico do assistente (somente leitura, em memória, sem Prisma).
 *
 * O modelo descreve a consulta em JSON (filtros, agrupamento, agregações, ordenação); o servidor valida
 * contra a lista de campos da entidade e executa. Nunca há SQL nem código vindo do modelo.
 * Percentuais são sempre em PONTOS percentuais (15 = 15%). Datas são "YYYY-MM-DD".
 */

export type FieldType = "string" | "number" | "money" | "percent" | "date" | "boolean";
export type CellValue = string | number | boolean | null;
export type Row = Record<string, CellValue>;

export interface FieldDef {
  name: string;
  label: string;
  type: FieldType;
  description?: string;
  /** Camada de carga: campos de camadas caras só são calculados quando a consulta os usa. Padrão "base". */
  tier?: string;
  /** Permissões extras exigidas para usar o campo. */
  requires?: string[];
  /** Para percentuais: como totalizar (soma(num) / soma(den) * 100) em vez de somar percentuais. */
  weighted?: { num: string; den: string };
}

export const OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "between", "in", "nin", "contains", "startsWith", "isNull", "notNull"] as const;
export type Op = (typeof OPS)[number];

export type Condition = { field: string; op: Op; value?: unknown };
export type FilterNode = Condition | { and: FilterNode[] } | { or: FilterNode[] } | { not: FilterNode };

export const AGG_FNS = ["count", "sum", "avg", "min", "max", "median", "countDistinct", "ratio"] as const;
export type AggFn = (typeof AGG_FNS)[number];
export interface AggSpec {
  fn: AggFn;
  field?: string;
  /** Só para ratio: soma(field) / soma(by) * 100. */
  by?: string;
  as?: string;
}
export interface SortSpec {
  field: string;
  dir?: "asc" | "desc";
}

export interface DeriveSpec {
  /** Nome da coluna nova (letras, números e _). */
  as: string;
  /** Expressão aritmética sobre as colunas da entidade (ver expression.ts). */
  expr: string;
  type?: "number" | "money" | "percent";
}

export interface DataQuery {
  entity: string;
  derive?: DeriveSpec[];
  filters?: FilterNode | FilterNode[];
  select?: string[];
  groupBy?: string[];
  aggregates?: AggSpec[];
  sort?: SortSpec[];
  limit?: number;
  offset?: number;
}

export class QueryError extends Error {
  constructor(message: string, public hint?: string) {
    super(message);
    this.name = "QueryError";
  }
}

export const MIN_SOLD_FOR_PERCENT = 1;

/* ------------------------------------------------------------------ */
/* Campos                                                              */
/* ------------------------------------------------------------------ */

export function fieldMap(fields: FieldDef[]): Map<string, FieldDef> {
  return new Map(fields.map((field) => [field.name, field]));
}

function mustField(fields: Map<string, FieldDef>, name: unknown, context: string): FieldDef {
  const field = typeof name === "string" ? fields.get(name) : undefined;
  if (!field) {
    throw new QueryError(`campo desconhecido em ${context}: "${String(name)}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
  }
  return field;
}

/** "createdAt:month" → { base: "createdAt", bucket: "month" } */
export function parseGroupField(raw: string): { base: string; bucket: string | null } {
  const [base, bucket] = raw.split(":");
  return { base, bucket: bucket ?? null };
}

const BUCKETS = ["day", "week", "month", "quarter", "year"];

export function bucketDate(iso: string, bucket: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  switch (bucket) {
    case "year":
      return String(y);
    case "quarter":
      return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
    case "month":
      return `${y}-${pad(m)}`;
    case "week": {
      const date = new Date(Date.UTC(y, m - 1, d));
      const shift = (date.getUTCDay() + 6) % 7; // segunda = 0
      date.setUTCDate(date.getUTCDate() - shift);
      return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
    }
    default:
      return iso.slice(0, 10);
  }
}

/* ------------------------------------------------------------------ */
/* Valores                                                             */
/* ------------------------------------------------------------------ */

const DAY = 86_400_000;

/** "today", "-30d", "+7d", "startOfMonth", "startOfYear" ou "YYYY-MM-DD" → "YYYY-MM-DD". */
export function resolveDateValue(value: unknown, now: Date): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (text === "today" || text === "now") return iso(today);
  if (text === "startOfMonth") return iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
  if (text === "startOfYear") return iso(new Date(Date.UTC(today.getUTCFullYear(), 0, 1)));
  const relative = /^([+-]?\d+)d$/.exec(text);
  if (relative) return iso(new Date(today.getTime() + Number(relative[1]) * DAY));
  return null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const cleaned = value.replace(/[$,%\s]/g, "");
    if (cleaned === "") return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function coerce(field: FieldDef, value: unknown, now: Date): CellValue {
  switch (field.type) {
    case "number":
    case "money":
    case "percent": {
      const n = toNumber(value);
      if (n === null) throw new QueryError(`valor inválido para "${field.name}" (esperado número): ${JSON.stringify(value)}`);
      return n;
    }
    case "date": {
      const d = resolveDateValue(value, now);
      if (!d) throw new QueryError(`valor inválido para "${field.name}" (esperado data YYYY-MM-DD, "today" ou "-30d"): ${JSON.stringify(value)}`);
      return d;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === "true") return true;
      if (value === "false") return false;
      throw new QueryError(`valor inválido para "${field.name}" (esperado true/false)`);
    }
    default:
      return String(value ?? "").toLowerCase();
  }
}

const NUMERIC: FieldType[] = ["number", "money", "percent"];
const ORDERED: FieldType[] = ["number", "money", "percent", "date"];

/* ------------------------------------------------------------------ */
/* Filtros                                                             */
/* ------------------------------------------------------------------ */

export function normalizeFilters(filters: DataQuery["filters"]): FilterNode[] {
  if (filters === undefined || filters === null) return [];
  return Array.isArray(filters) ? filters : [filters];
}

export function referencedFields(node: FilterNode): string[] {
  if ("field" in node) return [node.field];
  if ("and" in node) return node.and.flatMap(referencedFields);
  if ("or" in node) return node.or.flatMap(referencedFields);
  if ("not" in node) return referencedFields(node.not);
  return [];
}

export function compileFilter(node: FilterNode, fields: Map<string, FieldDef>, now: Date): (row: Row) => boolean {
  if (node && typeof node === "object" && "and" in node) {
    if (!Array.isArray(node.and)) throw new QueryError('"and" deve ser uma lista de filtros');
    const parts = node.and.map((child) => compileFilter(child, fields, now));
    return (row) => parts.every((part) => part(row));
  }
  if (node && typeof node === "object" && "or" in node) {
    if (!Array.isArray(node.or)) throw new QueryError('"or" deve ser uma lista de filtros');
    const parts = node.or.map((child) => compileFilter(child, fields, now));
    return (row) => parts.some((part) => part(row));
  }
  if (node && typeof node === "object" && "not" in node) {
    const inner = compileFilter(node.not, fields, now);
    return (row) => !inner(row);
  }

  const cond = node as Condition;
  const field = mustField(fields, cond?.field, "filtro");
  const op = cond.op;
  if (!OPS.includes(op)) throw new QueryError(`operador inválido: "${String(op)}"`, `operadores: ${OPS.join(", ")}`);

  const get = (row: Row) => row[field.name] ?? null;
  const norm = (cell: CellValue) => (field.type === "string" && typeof cell === "string" ? cell.toLowerCase() : cell);

  if (op === "isNull") return (row) => get(row) === null;
  if (op === "notNull") return (row) => get(row) !== null;

  if (op === "in" || op === "nin") {
    const list = Array.isArray(cond.value) ? cond.value : [cond.value];
    const wanted = new Set(list.map((v) => coerce(field, v, now)));
    return op === "in" ? (row) => wanted.has(norm(get(row))) : (row) => !wanted.has(norm(get(row)));
  }

  if (op === "between") {
    if (!ORDERED.includes(field.type)) throw new QueryError(`"between" não vale para o campo "${field.name}" (${field.type})`);
    if (!Array.isArray(cond.value) || cond.value.length !== 2) throw new QueryError('"between" exige value = [min, max]');
    const lo = coerce(field, cond.value[0], now) as number | string;
    const hi = coerce(field, cond.value[1], now) as number | string;
    return (row) => {
      const cell = get(row);
      return cell !== null && (cell as number | string) >= lo && (cell as number | string) <= hi;
    };
  }

  if (op === "contains" || op === "startsWith") {
    if (field.type !== "string") throw new QueryError(`"${op}" só vale para campos de texto ("${field.name}" é ${field.type})`);
    const needle = String(cond.value ?? "").toLowerCase();
    return (row) => {
      const cell = get(row);
      if (typeof cell !== "string") return false;
      const text = cell.toLowerCase();
      return op === "contains" ? text.includes(needle) : text.startsWith(needle);
    };
  }

  const target = coerce(field, cond.value, now);
  if (op === "eq") return (row) => norm(get(row)) === target;
  if (op === "neq") return (row) => norm(get(row)) !== target;

  if (!ORDERED.includes(field.type)) throw new QueryError(`"${op}" não vale para o campo "${field.name}" (${field.type})`);
  return (row) => {
    const cell = get(row);
    if (cell === null) return false;
    const a = cell as number | string;
    const b = target as number | string;
    if (op === "gt") return a > b;
    if (op === "gte") return a >= b;
    if (op === "lt") return a < b;
    return a <= b;
  };
}

/** Texto legível do filtro, para o usuário/modelo saberem exatamente o que foi aplicado. */
export function describeFilter(node: FilterNode, fields: Map<string, FieldDef>): string {
  if ("and" in node) return node.and.map((child) => describeFilter(child, fields)).join(" AND ");
  if ("or" in node) return `(${node.or.map((child) => describeFilter(child, fields)).join(" OR ")})`;
  if ("not" in node) return `NOT (${describeFilter(node.not, fields)})`;
  const label = fields.get(node.field)?.label ?? node.field;
  const unit = fields.get(node.field)?.type === "percent" ? "%" : "";
  const value = Array.isArray(node.value) ? `[${node.value.join(", ")}]` : `${node.value ?? ""}${node.value !== undefined && node.value !== null ? unit : ""}`;
  const symbols: Record<string, string> = { eq: "=", neq: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", in: "in", nin: "not in", contains: "contains", startsWith: "starts with", between: "between" };
  if (node.op === "isNull") return `${label} is empty`;
  if (node.op === "notNull") return `${label} is not empty`;
  return `${label} ${symbols[node.op] ?? node.op} ${value}`;
}

/* ------------------------------------------------------------------ */
/* Agregação                                                           */
/* ------------------------------------------------------------------ */

export interface ColumnDef {
  key: string;
  label: string;
  type: FieldType;
}

function numericValues(rows: Row[], field: string): number[] {
  const out: number[] = [];
  for (const row of rows) {
    const v = row[field];
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  }
  return out;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = (value: number) => Math.round(value * 100) / 100;

export function aggregate(rows: Row[], spec: AggSpec, fields: Map<string, FieldDef>): { value: CellValue; type: FieldType } {
  if (spec.fn === "count") return { value: rows.length, type: "number" };
  const field = mustField(fields, spec.field, `agregação ${spec.fn}`);
  if (spec.fn === "countDistinct") return { value: new Set(rows.map((row) => row[field.name]).filter((v) => v !== null)).size, type: "number" };

  if (spec.fn === "min" || spec.fn === "max") {
    if (!ORDERED.includes(field.type)) throw new QueryError(`${spec.fn} não vale para "${field.name}" (${field.type})`);
    const values = rows.map((row) => row[field.name]).filter((v): v is number | string => v !== null && (typeof v === "number" || typeof v === "string"));
    if (!values.length) return { value: null, type: field.type };
    return { value: values.reduce((a, b) => (spec.fn === "min" ? (b < a ? b : a) : b > a ? b : a)), type: field.type };
  }

  if (!NUMERIC.includes(field.type)) throw new QueryError(`${spec.fn} só vale para campos numéricos ("${field.name}" é ${field.type})`);
  const values = numericValues(rows, field.name);

  if (spec.fn === "ratio") {
    const by = mustField(fields, spec.by, "ratio.by");
    const num = values.reduce((a, b) => a + b, 0);
    const den = numericValues(rows, by.name).reduce((a, b) => a + b, 0);
    if (!Number.isFinite(den) || Math.abs(den) < MIN_SOLD_FOR_PERCENT) return { value: null, type: "percent" };
    return { value: round((num / den) * 100), type: "percent" };
  }
  if (!values.length) return { value: null, type: field.type };
  if (spec.fn === "sum") return { value: round(values.reduce((a, b) => a + b, 0)), type: field.type };
  if (spec.fn === "avg") return { value: round(values.reduce((a, b) => a + b, 0) / values.length), type: field.type };
  return { value: round(median(values) as number), type: field.type };
}

export function aggregateKey(spec: AggSpec): string {
  if (spec.as) return spec.as;
  if (spec.fn === "count") return "count";
  if (spec.fn === "ratio") return `ratio_${spec.field}_${spec.by}`;
  return `${spec.fn}_${spec.field}`;
}

/* ------------------------------------------------------------------ */
/* Execução                                                            */
/* ------------------------------------------------------------------ */

export interface QueryResult {
  columns: ColumnDef[];
  rows: Row[];
  /** Linhas que casaram com o filtro (antes de limit/offset). */
  matched: number;
  grouped: boolean;
  /** Linha de total sobre TODAS as linhas que casaram (não só as retornadas). */
  totals: Row | null;
  /** Linhas que casaram com o filtro, para validação/consolidação posterior. */
  matchedRows: Row[];
}

export const MAX_RESULT_ROWS = 500;

/** Campos que a consulta usa (filtros, select, groupBy, agregações, ordenação), para saber que camadas carregar. */
export function usedFields(query: DataQuery): string[] {
  const names = new Set<string>();
  for (const node of normalizeFilters(query.filters)) referencedFields(node).forEach((name) => names.add(name));
  (query.select ?? []).forEach((name) => names.add(name));
  (query.groupBy ?? []).forEach((name) => names.add(parseGroupField(name).base));
  for (const spec of query.aggregates ?? []) {
    if (spec.field) names.add(spec.field);
    if (spec.by) names.add(spec.by);
  }
  // Em consulta agrupada a ordenação é sobre colunas do resultado (grupos e apelidos de agregação), validadas na execução.
  if (!query.groupBy?.length && !query.aggregates?.length) for (const sort of query.sort ?? []) names.add(sort.field);
  return [...names];
}

export function validateQueryShape(query: DataQuery, fields: Map<string, FieldDef>) {
  for (const name of query.select ?? []) mustField(fields, name, "select");
  for (const raw of query.groupBy ?? []) {
    const { base, bucket } = parseGroupField(raw);
    const field = mustField(fields, base, "groupBy");
    if (bucket && (field.type !== "date" || !BUCKETS.includes(bucket))) {
      throw new QueryError(`agrupamento inválido "${raw}"`, `use campos de data com :${BUCKETS.join(" / :")}`);
    }
  }
  for (const spec of query.aggregates ?? []) {
    if (!AGG_FNS.includes(spec.fn)) throw new QueryError(`função de agregação inválida: "${String(spec.fn)}"`, `funções: ${AGG_FNS.join(", ")}`);
  }
}

/** Executa a consulta sobre linhas já carregadas (com todas as camadas necessárias). */
export function executeQuery(rows: Row[], fields: Map<string, FieldDef>, query: DataQuery, now: Date = new Date()): QueryResult {
  validateQueryShape(query, fields);
  const predicates = normalizeFilters(query.filters).map((node) => compileFilter(node, fields, now));
  const matchedRows = rows.filter((row) => predicates.every((predicate) => predicate(row)));
  const limit = Math.min(Math.max(Math.floor(Number(query.limit)) || 50, 1), MAX_RESULT_ROWS);
  const offset = Math.max(Math.floor(Number(query.offset)) || 0, 0);

  if (query.groupBy?.length || query.aggregates?.length) return executeGrouped(matchedRows, fields, query, limit, offset);

  const selected = query.select?.length ? query.select : defaultSelect(fields);
  const columns: ColumnDef[] = selected.map((name) => {
    const field = fields.get(name)!;
    return { key: name, label: field.label, type: field.type };
  });
  const sorted = sortRows(matchedRows, query.sort, fields);
  const page = sorted.slice(offset, offset + limit).map((row) => pickColumns(row, selected));
  return { columns, rows: page, matched: matchedRows.length, grouped: false, totals: buildTotals(matchedRows, columns, fields), matchedRows: sorted };
}

function defaultSelect(fields: Map<string, FieldDef>): string[] {
  return [...fields.values()].filter((field) => !field.tier || field.tier === "base").slice(0, 10).map((field) => field.name);
}

function pickColumns(row: Row, names: string[]): Row {
  const out: Row = {};
  for (const name of names) out[name] = row[name] ?? null;
  return out;
}

export function sortRows(rows: Row[], sort: SortSpec[] | undefined, fields: Map<string, FieldDef>): Row[] {
  if (!sort?.length) return [...rows];
  const specs = sort.map((spec) => {
    mustField(fields, spec.field, "sort");
    return { field: spec.field, dir: spec.dir === "asc" ? 1 : -1 };
  });
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      const va = a[spec.field] ?? null;
      const vb = b[spec.field] ?? null;
      if (va === vb) continue;
      if (va === null) return 1; // nulos sempre no fim
      if (vb === null) return -1;
      if (va < vb) return -1 * spec.dir;
      if (va > vb) return 1 * spec.dir;
    }
    return 0;
  });
}

function buildTotals(rows: Row[], columns: ColumnDef[], fields: Map<string, FieldDef>): Row | null {
  const totals: Row = {};
  let any = false;
  for (const column of columns) {
    const field = fields.get(column.key)!;
    if (field.type === "money") {
      totals[column.key] = round(numericValues(rows, column.key).reduce((a, b) => a + b, 0));
      any = true;
    } else if (field.type === "percent" && field.weighted) {
      const num = numericValues(rows, field.weighted.num).reduce((a, b) => a + b, 0);
      const den = numericValues(rows, field.weighted.den).reduce((a, b) => a + b, 0);
      totals[column.key] = Math.abs(den) >= MIN_SOLD_FOR_PERCENT ? round((num / den) * 100) : null;
      any = true;
    } else {
      totals[column.key] = null;
    }
  }
  return any ? totals : null;
}

function executeGrouped(matched: Row[], fields: Map<string, FieldDef>, query: DataQuery, limit: number, offset: number): QueryResult {
  const groupSpecs = (query.groupBy ?? []).map((raw) => ({ raw, ...parseGroupField(raw) }));
  const aggs: AggSpec[] = query.aggregates?.length ? query.aggregates : [{ fn: "count" }];

  const groups = new Map<string, { keys: Row; rows: Row[] }>();
  for (const row of matched) {
    const keys: Row = {};
    for (const spec of groupSpecs) {
      const value = row[spec.base] ?? null;
      keys[spec.raw] = spec.bucket && typeof value === "string" ? bucketDate(value, spec.bucket) : value;
    }
    const id = JSON.stringify(groupSpecs.map((spec) => keys[spec.raw]));
    const group = groups.get(id) ?? { keys, rows: [] };
    group.rows.push(row);
    groups.set(id, group);
  }

  const columns: ColumnDef[] = groupSpecs.map((spec) => {
    const field = fields.get(spec.base)!;
    return { key: spec.raw, label: spec.bucket ? `${field.label} (${spec.bucket})` : field.label, type: spec.bucket ? "string" : field.type };
  });
  const aggTypes: Record<string, FieldType> = {};
  for (const spec of aggs) {
    const key = aggregateKey(spec);
    const probe = aggregate([], spec, fields);
    aggTypes[key] = probe.type;
    columns.push({ key, label: aggLabel(spec, fields), type: probe.type });
  }

  const out: Row[] = [];
  for (const group of groups.values()) {
    const row: Row = { ...group.keys };
    for (const spec of aggs) row[aggregateKey(spec)] = aggregate(group.rows, spec, fields).value;
    out.push(row);
  }

  const defaultSort: SortSpec[] = query.sort?.length ? query.sort : [{ field: aggregateKey(aggs[0]), dir: "desc" }];
  for (const spec of defaultSort) {
    if (!columns.some((column) => column.key === spec.field)) {
      throw new QueryError(`ordenação "${spec.field}" não existe no resultado agrupado`, `colunas: ${columns.map((c) => c.key).join(", ")}`);
    }
  }
  const sorted = sortRows(out, defaultSort, new Map(columns.map((c) => [c.key, { name: c.key, label: c.label, type: c.type }])));

  const totals: Row = {};
  for (const spec of aggs) {
    const key = aggregateKey(spec);
    if (spec.fn === "count" || spec.fn === "sum" || spec.fn === "ratio") totals[key] = aggregate(matched, spec, fields).value;
    else totals[key] = null;
  }
  for (const spec of groupSpecs) totals[spec.raw] = null;

  return {
    columns,
    rows: sorted.slice(offset, offset + limit),
    matched: matched.length,
    grouped: true,
    totals,
    matchedRows: sorted,
  };
}

function aggLabel(spec: AggSpec, fields: Map<string, FieldDef>): string {
  if (spec.as) return spec.as;
  if (spec.fn === "count") return "Count";
  const label = fields.get(spec.field ?? "")?.label ?? spec.field ?? "";
  if (spec.fn === "ratio") return `${label} / ${fields.get(spec.by ?? "")?.label ?? spec.by} %`;
  return `${spec.fn} ${label}`;
}

/* ------------------------------------------------------------------ */
/* Formatação                                                          */
/* ------------------------------------------------------------------ */

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatCell(value: CellValue, type: FieldType): CellValue {
  if (value === null || value === undefined) return null;
  if (type === "money" && typeof value === "number") return USD.format(round(value));
  if (type === "percent" && typeof value === "number") return `${value.toFixed(1)}%`;
  if (type === "number" && typeof value === "number") return Math.round(value * 100) / 100;
  return value;
}

export function formatRow(row: Row, columns: ColumnDef[]): Row {
  const out: Row = {};
  for (const column of columns) out[column.key] = formatCell(row[column.key] ?? null, column.type);
  return out;
}
