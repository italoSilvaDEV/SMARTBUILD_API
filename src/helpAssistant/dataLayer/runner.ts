import { HelpAssistantContext } from "../types";
import { loadBaseCached } from "./cache";
import { entityAccessible, fieldAccessible, getEntity } from "./entities/registry";
import { EntityDef } from "./entities/types";
import { CompiledExpression, compileExpression } from "./expression";
import {
  AggSpec,
  compileFilter,
  Condition,
  DataQuery,
  DeriveSpec,
  describeFilter,
  executeQuery,
  fieldMap,
  FieldDef,
  FilterNode,
  normalizeFilters,
  QueryError,
  QueryResult,
  referencedFields,
  Row,
  SortSpec,
  usedFields,
  validateQueryShape,
} from "./queryEngine";

export interface RunOutcome {
  entity: EntityDef;
  /** Campos da entidade mais as colunas derivadas desta consulta. */
  fields: Map<string, FieldDef>;
  query: DataQuery;
  result: QueryResult;
  appliedFilters: string[];
  notes: string[];
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        return asArray(JSON.parse(text));
      } catch {
        /* cai no texto simples */
      }
    }
    return text ? [text] : [];
  }
  return Array.isArray(value) ? value : [value];
}

function parseSort(value: unknown): SortSpec[] {
  return asArray(value).map((item) => {
    if (typeof item === "string") {
      const text = item.trim();
      if (text.startsWith("-")) return { field: text.slice(1), dir: "desc" as const };
      const [field, dir] = text.split(":");
      return { field: field.trim(), dir: dir === "asc" ? ("asc" as const) : ("desc" as const) };
    }
    const obj = item as Record<string, unknown>;
    return { field: String(obj.field ?? ""), dir: obj.dir === "asc" ? ("asc" as const) : ("desc" as const) };
  });
}

function parseAggregates(value: unknown): AggSpec[] {
  return asArray(value).map((item) => {
    if (typeof item === "string") return { fn: item as AggSpec["fn"] };
    const obj = item as Record<string, unknown>;
    return {
      fn: obj.fn as AggSpec["fn"],
      ...(obj.field ? { field: String(obj.field) } : {}),
      ...(obj.by ? { by: String(obj.by) } : {}),
      ...(obj.as ? { as: String(obj.as) } : {}),
    };
  });
}

function parseDerive(value: unknown): DeriveSpec[] {
  return asArray(value).map((item) => {
    const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const type = obj.type === "money" || obj.type === "percent" ? obj.type : "number";
    return { as: String(obj.as ?? ""), expr: String(obj.expr ?? ""), type };
  });
}

/** Aceita as variações que o modelo costuma mandar (filtro único, JSON em texto, ordenação "campo:asc"). */
export function parseQuery(raw: Record<string, unknown>): DataQuery {
  const filters = asArray(raw.filters) as FilterNode[];
  return {
    entity: String(raw.entity ?? ""),
    derive: parseDerive(raw.derive),
    filters,
    select: asArray(raw.select).map(String),
    groupBy: asArray(raw.groupBy).map(String),
    aggregates: parseAggregates(raw.aggregates),
    sort: parseSort(raw.sort),
    limit: raw.limit === undefined ? undefined : Number(raw.limit),
    offset: raw.offset === undefined ? undefined : Number(raw.offset),
  };
}

/** Executa a consulta: carrega a base, aplica o que já dá para filtrar, enriquece só as camadas usadas e roda o motor. */
export async function runDataQuery(raw: Record<string, unknown>, ctx: HelpAssistantContext, now: Date = new Date()): Promise<RunOutcome> {
  const query = parseQuery(raw);
  const entity = getEntity(query.entity);
  if (!entity) throw new QueryError(`entidade desconhecida: "${query.entity}"`);
  if (!entityAccessible(entity, ctx)) throw new QueryError(`o perfil do usuário não tem acesso aos dados de "${entity.name}"`);
  if (!ctx.companyId) throw new QueryError("nenhuma empresa ativa");

  const fields = fieldMap(entity.fields);

  // Colunas derivadas: expressões seguras sobre as colunas da entidade (ou sobre derivadas anteriores).
  const derived = new Map<string, { spec: DeriveSpec; compiled: CompiledExpression }>();
  for (const spec of query.derive ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.as)) throw new QueryError(`nome de coluna derivada inválido: "${spec.as}"`, "use letras, números e _");
    if (fields.has(spec.as)) throw new QueryError(`a coluna derivada "${spec.as}" repete um campo existente`);
    const compiled = compileExpression(spec.expr);
    for (const id of compiled.identifiers) {
      if (!fields.has(id)) throw new QueryError(`expressão de "${spec.as}" usa campo desconhecido: "${id}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
    }
    derived.set(spec.as, { spec, compiled });
    fields.set(spec.as, { name: spec.as, label: spec.as, type: spec.type ?? "number", tier: "derived" } as FieldDef);
  }
  validateQueryShape(query, fields);

  const requested = usedFields(query);
  const used = [...new Set(requested.flatMap((name) => (derived.has(name) ? derived.get(name)!.compiled.identifiers : [name])))];
  for (const name of used) {
    const field = fields.get(name);
    if (!field) throw new QueryError(`campo desconhecido: "${name}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
    if (!fieldAccessible(field, ctx)) throw new QueryError(`o perfil do usuário não tem acesso ao campo "${name}" (exige ${(field.requires ?? []).join(", ")})`);
  }
  for (const spec of query.sort ?? []) {
    if (!query.groupBy?.length && !query.aggregates?.length && !fields.has(spec.field)) throw new QueryError(`campo de ordenação desconhecido: "${spec.field}"`, `campos disponíveis: ${[...fields.keys()].join(", ")}`);
  }

  const lc = { ctx, companyId: ctx.companyId, hints: [] as Condition[] };
  const topLevel = normalizeFilters(query.filters);
  const isBase = (name: string) => !derived.has(name) && (!fields.get(name)?.tier || fields.get(name)?.tier === "base");
  const early = topLevel.filter((node) => referencedFields(node).every(isBase));
  lc.hints = early.filter((node): node is Condition => "field" in node);

  let rows: Row[] = await loadBaseCached(entity, lc);
  const capped = rows.length >= entity.maxRows;
  const earlyPredicates = early.map((node) => compileFilter(node, fields, now));
  rows = rows.filter((row) => earlyPredicates.every((predicate) => predicate(row)));

  const tiers = new Set(used.map((name) => fields.get(name)?.tier).filter((tier): tier is string => Boolean(tier) && tier !== "base" && tier !== "derived"));
  for (const tier of tiers) {
    const enrich = entity.enrich?.[tier];
    if (!enrich) throw new QueryError(`camada "${tier}" indisponível para ${entity.name}`);
    await enrich(rows, lc);
  }

  for (const { spec, compiled } of derived.values()) for (const row of rows) row[spec.as] = compiled.evaluate(row);
  const result = executeQuery(rows, fields, query, now);
  const appliedFilters = topLevel.map((node) => describeFilter(node, fields));
  if (ctx.visibleProjectIds !== null && entity.name === "project") appliedFilters.push("only projects the user manages or sold (access scope)");

  const notes = entity.notes ? entity.notes(result.matchedRows, used) : [];
  if (capped) notes.push(`The ${entity.label.toLowerCase()} base was capped at ${entity.maxRows} rows (most recent first); results may be incomplete. Narrow the filters.`);
  return { entity, fields, query, result, appliedFilters, notes };
}
