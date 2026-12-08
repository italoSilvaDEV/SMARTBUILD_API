import { AUTO_REPORT_KEY, HelpReport, HelpSkill, HelpTool } from "../types";
import { ANALYSIS_TYPES, AnalysisSpec, runAnalysis } from "../dataLayer/analysis";
import { ENTITIES, entitiesFor } from "../dataLayer/entities/registry";
import { formatRow, QueryError } from "../dataLayer/queryEngine";
import { runDataQuery } from "../dataLayer/runner";

function toSpec(raw: unknown): AnalysisSpec {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = { type: value };
    }
  }
  return (value && typeof value === "object" ? value : {}) as AnalysisSpec;
}

const analyze: HelpTool = {
  name: "analyze",
  description: `Análise estatística calculada pelo servidor sobre as linhas que casam com um filtro (mesmos entity/filters/derive de query_data). Tipos:
- distribution {field, bins}: min, quartis, mediana, média, desvio e histograma.
- correlation {x, y}: correlação de Pearson, R², inclinação (ex.: "horas vs custo", "valor vendido vs margem %").
- trend {dateField, field, agg: sum|avg|count, bucket: day|week|month|quarter|year, periods}: série temporal, direção, variação e projeção linear de N períodos.
- outliers {field, method: iqr|zscore, threshold, topN}: valores fora do padrão (projetos/faturas/custos atípicos).
- pareto {field, by, share, topN}: concentração (quais poucos grupos respondem por 80% do valor).
Use para "por que", "tendência", "o que está fora do normal", "quem concentra", "existe relação entre". Entidades: ${ENTITIES.map((entity) => entity.name).join(", ")}. Os campos são os mesmos de query_data (percentuais em pontos).`,
  readOnly: true,
  projectScoped: true,
  parameters: {
    type: "object",
    properties: {
      entity: { type: "string", enum: ENTITIES.map((entity) => entity.name) },
      filters: { type: "array", items: { type: "object" } },
      derive: { type: "array", items: { type: "object" } },
      analysis: { type: "object", description: `{type: ${ANALYSIS_TYPES.join("|")}, field, x, y, by, dateField, bucket, agg, method, threshold, bins, periods, topN, share}` },
    },
    required: ["entity", "analysis"],
  },
  async run(args, ctx) {
    try {
      const spec = toSpec(args.analysis);
      // Campos da análise entram como select para que as camadas de custo/margem sejam carregadas quando preciso.
      const select = [spec.field, spec.x, spec.y, spec.by, spec.dateField].filter((name): name is string => typeof name === "string" && name !== "");
      const outcome = await runDataQuery({ entity: args.entity, filters: args.filters, derive: args.derive, select, limit: 1 }, ctx);
      const result = runAnalysis(outcome.result.matchedRows, outcome.fields, spec);
      const output: Record<string, unknown> = {
        entity: outcome.entity.name,
        appliedFilters: outcome.appliedFilters,
        rowsAnalyzed: outcome.result.matched,
        analysis: result.type,
        ...result.summary,
      };
      if (outcome.notes.length) output.notes = outcome.notes;
      if (!result.table && !result.chart) return output;
      const report: HelpReport = {
        title: `${outcome.entity.label} · ${result.type}`,
        description: [`${outcome.result.matched} rows analyzed`, outcome.appliedFilters.length ? `filters: ${outcome.appliedFilters.join("; ")}` : null].filter(Boolean).join(" · "),
        chartMode: result.chart?.mode,
        chartData: result.chart?.data,
        table: result.table ? { columns: result.table.columns.map((c) => ({ key: c.key, label: c.label })), rows: result.table.rows.map((row) => formatRow(row, result.table!.columns)) } : null,
      };
      return { [AUTO_REPORT_KEY]: report, output };
    } catch (error) {
      if (error instanceof QueryError) return { error: error.message, ...(error.hint ? { hint: error.hint } : {}) };
      throw error;
    }
  },
};

export const analyzeSkill: HelpSkill = {
  id: "analyze",
  description: "Análises estatísticas (tendência, correlação, outliers, concentração, distribuição) sobre os dados filtrados.",
  instructions: `
Quando o usuário pedir tendência, evolução, previsão, "o que está fora do normal", concentração ("quem responde pela maior parte"), relação entre duas coisas ou distribuição, use analyze em vez de estimar de cabeça: o servidor calcula. Combine com query_data (o filtro é o mesmo) e explique o resultado em linguagem simples. Correlação não é causa; projeção é linear simples e deve ser apresentada como estimativa. O último período de uma série pode estar incompleto.
`.trim(),
  isAvailable: (ctx) => entitiesFor(ctx).length > 0,
  tools: [analyze],
};
