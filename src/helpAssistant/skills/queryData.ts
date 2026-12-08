import { AUTO_REPORT_KEY, HelpSkill, HelpTool } from "../types";
import { ENTITIES, entitiesFor, entityAccessible, fieldAccessible, getEntity } from "../dataLayer/entities/registry";
import { buildModelOutput, buildReport, shouldAttachTable } from "../dataLayer/presenter";
import { QueryError } from "../dataLayer/queryEngine";
import { runDataQuery } from "../dataLayer/runner";

function fieldCatalog(): string {
  return ENTITIES.map((entity) => {
    const base = entity.fields.filter((field) => !field.tier || field.tier === "base").map((field) => `${field.name}:${field.type}`).join(", ");
    const heavy = entity.fields.filter((field) => field.tier && field.tier !== "base").map((field) => `${field.name}:${field.type}`).join(", ");
    return `- ${entity.name}: ${entity.description}\n  campos: ${base}${heavy ? `\n  campos de custo/margem (mais lentos, use só se precisar): ${heavy}` : ""}`;
  }).join("\n");
}

const queryData: HelpTool = {
  name: "query_data",
  description: `Consulta flexível aos dados da empresa: filtra, ordena, agrupa e agrega por QUALQUER combinação de campos. Use para listas filtradas, rankings, "só os que...", comparações e totais. Entidades e campos:
${fieldCatalog()}

Colunas calculadas (derive): expressões com + - * / % ^, comparações, && || !, e as funções abs, round, floor, ceil, min, max, sqrt, log, pow, clamp, if, coalesce, pct(a,b), days(dataA,dataB). Ex.: derive [{"as":"daysToPay","expr":"days(lastPaymentAt, createdAt)"}].
Regras: percentuais em PONTOS (15 = 15%); datas "YYYY-MM-DD" ou "today", "-30d", "startOfMonth", "startOfYear". filters = lista de condições {field, op, value} (todas valem ao mesmo tempo); ops: eq, neq, gt, gte, lt, lte, between([a,b]), in, nin, contains, startsWith, isNull, notNull; para OU/NÃO use {"or":[...]}, {"and":[...]}, {"not":{...}}. sort = [{field, dir:"asc"|"desc"}] (asc = do menor para o maior: "menor margem", "piores", "mais antigos"). Agrupar: groupBy ["client"] ou ["createdAt:month"] (:day/:week/:month/:quarter/:year) com aggregates [{fn: count|sum|avg|min|max|median|countDistinct|ratio, field, by (só ratio: soma(field)/soma(by)), as}]. limit padrão 50, máx. 500 (peça 500 quando o usuário quiser a lista toda). A resposta traz appliedFilters, matched (total que casou), totals e notes: leia os notes e repita ao usuário os filtros aplicados quando forem relevantes.`,
  readOnly: true,
  projectScoped: true,
  parameters: {
    type: "object",
    properties: {
      entity: { type: "string", enum: ENTITIES.map((entity) => entity.name) },
      filters: { type: "array", items: { type: "object" }, description: "Condições {field, op, value} ou grupos {or|and|not}" },
      derive: { type: "array", items: { type: "object" }, description: 'Colunas calculadas: [{as, expr, type: number|money|percent}], ex.: {"as":"costPerHour","expr":"totalCost / hoursWorked","type":"money"}. Use depois em select/filters/sort/groupBy/aggregates.' },
      select: { type: "array", items: { type: "string" }, description: "Colunas da tabela (sem groupBy); inclua as derivadas aqui" },
      groupBy: { type: "array", items: { type: "string" } },
      aggregates: { type: "array", items: { type: "object" } },
      sort: { type: "array", items: { type: "object" } },
      limit: { type: "number" },
      offset: { type: "number" },
      showTable: { type: "boolean", description: "Força (true) ou impede (false) a tabela anexada; padrão: anexa quando há 4+ linhas" },
    },
    required: ["entity"],
  },
  async run(args, ctx) {
    try {
      const outcome = await runDataQuery(args, ctx);
      const attach = shouldAttachTable(outcome, args.showTable);
      const output = buildModelOutput(outcome, attach);
      if (!attach) return output;
      return { [AUTO_REPORT_KEY]: buildReport(outcome), output };
    } catch (error) {
      if (error instanceof QueryError) return { error: error.message, ...(error.hint ? { hint: error.hint } : {}) };
      throw error;
    }
  },
};

const describeData: HelpTool = {
  name: "describe_data",
  description: "Lista os campos (com tipo e descrição) e os valores reais de texto (ex.: status existentes e quantos) de uma entidade, para montar filtros certos. Use quando não tiver certeza do nome de um campo ou de um valor.",
  readOnly: true,
  projectScoped: true,
  parameters: { type: "object", properties: { entity: { type: "string", enum: ENTITIES.map((entity) => entity.name) } }, required: ["entity"] },
  async run(args, ctx) {
    const entity = getEntity(args.entity);
    if (!entity || !entityAccessible(entity, ctx)) return { error: "entidade indisponível para este perfil", available: entitiesFor(ctx).map((item) => item.name) };
    const values = entity.enumValues && ctx.companyId ? await entity.enumValues({ ctx, companyId: ctx.companyId, hints: [] }) : {};
    return {
      entity: entity.name,
      description: entity.description,
      fields: entity.fields
        .filter((field) => fieldAccessible(field, ctx))
        .map((field) => ({ name: field.name, label: field.label, type: field.type, ...(field.description ? { description: field.description } : {}), ...(field.tier && field.tier !== "base" ? { slow: true } : {}) })),
      values,
    };
  },
};

export const queryDataSkill: HelpSkill = {
  id: "query-data",
  description: "Consulta flexível (filtros, agrupamento, agregações) sobre projetos e faturas.",
  instructions: `
Para pedidos de dados com critério ("só os projetos com...", "faturas vencidas há mais de 30 dias", "margem por cliente", "top 10 por...", "quantos ... por mês"), prefira query_data: filtre na própria chamada para a tabela anexada trazer SÓ o que o usuário pediu (nunca traga tudo para listar só alguns no texto).
Interpretação de termos: "menor margem", "margem mais baixa", "piores" = ordenar por marginPct (ou margin) asc, com limit se pedir os N piores; "margem negativa", "prejuízo", "no vermelho" = margin < 0. São pedidos diferentes. "Ativos" = status Pre-Start, In Progress, Final walkthrough. Sem dizer o status, projetos de análise financeira são os ativos, e você deve dizer isso na resposta.
Projetos de teste: se o resultado tiver notes sobre dados de teste, avise o usuário. Percentual "n/a" ou vazio = projeto sem valor vendido; não cite como percentual.
Leia sempre appliedFilters e matched: diga ao usuário, em uma frase, quais filtros foram aplicados e quantos casaram. Use describe_data se não souber um nome de campo ou valor.
compare_projects serve só para comparar TODOS os projetos ativos em várias métricas sem nenhuma condição; se houver qualquer critério, ordem ou "os N", use query_data.
`.trim(),
  isAvailable: (ctx) => entitiesFor(ctx).length > 0,
  tools: [queryData, describeData],
};
