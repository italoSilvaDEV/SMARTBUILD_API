import { AUTO_REPORT_KEY, HelpAssistantContext, HelpReport, HelpSkill, HelpTool } from "../types";
import { entitiesFor, entityAccessible, getEntity } from "../dataLayer/entities/registry";
import { loadProjectFinancials } from "../dataLayer/entities/projects";
import { ACTIVE_STATUSES, ANOMALY_RULES, bySeverity, buildVarianceFindings, compareGroups, PERIOD_PRESETS, PeriodPreset, resolvePeriods, Severity, VarianceInput } from "../dataLayer/investigations";
import { buildReport } from "../dataLayer/presenter";
import { AggSpec, formatCell, formatRow, QueryError, Row } from "../dataLayer/queryEngine";
import { runDataQuery } from "../dataLayer/runner";

const usd = (value: number) => String(formatCell(Math.round(value * 100) / 100, "money"));

async function safe<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof QueryError) return null; // sem acesso a esse dado: segue sem ele
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* find_anomalies                                                      */
/* ------------------------------------------------------------------ */

const findAnomalies: HelpTool = {
  name: "find_anomalies",
  description: `Varre a empresa atrás de problemas: projetos ativos com margem negativa ou fina, custo à frente do faturamento, projetos sem fatura, faturas vencidas há 30/90+ dias, rascunhos esquecidos, estimates parados, change orders pendentes e dados de teste misturados. Cada achado traz o critério, quantidade, valor total e os principais exemplos. Use para "o que está errado?", "onde estão os riscos?", "me dê um panorama de problemas" e como ponto de partida de investigações. Só roda as regras que o perfil do usuário pode ver.`,
  readOnly: true,
  projectScoped: true,
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["all", "projects", "invoices", "estimates", "change_orders"], description: "Padrão: all" },
      minSeverity: { type: "string", enum: ["low", "medium", "high"], description: "Só achados desta gravidade para cima (padrão low = todos)" },
    },
  },
  async run(args, ctx) {
    const scope = typeof args.scope === "string" ? args.scope : "all";
    const min: Severity = args.minSeverity === "high" || args.minSeverity === "medium" ? args.minSeverity : "low";
    const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
    const rules = ANOMALY_RULES.filter((rule) => (scope === "all" || rule.group === scope) && rank[rule.severity] <= rank[min]);

    const results = await Promise.all(
      rules.map(async (rule) => {
        const outcome = await safe(() => runDataQuery({ entity: rule.entity, filters: rule.filters, derive: rule.derive, select: rule.select, sort: rule.sort, limit: 5 }, ctx));
        return { rule, outcome };
      })
    );

    const findings = results
      .filter((item) => item.outcome && item.outcome.result.matched > 0)
      .map(({ rule, outcome }) => {
        const o = outcome!;
        const total = o.result.matchedRows.reduce((acc, row) => acc + (typeof row[rule.valueField] === "number" ? (row[rule.valueField] as number) : 0), 0);
        const valueColumn = o.result.columns.find((column) => column.key === rule.valueField);
        return {
          rule,
          severity: rule.severity,
          totalValue: total,
          count: o.result.matched,
          row: {
            id: rule.id,
            severity: rule.severity,
            finding: rule.title,
            criteria: rule.criteria,
            count: o.result.matched,
            totalValue: valueColumn ? formatCell(total, valueColumn.type) : total,
            examples: o.result.rows.map((row) => formatRow(row, o.result.columns)),
          },
        };
      })
      .sort(bySeverity);

    const skipped = results.filter((item) => !item.outcome).map((item) => item.rule.id);
    const clean = results.filter((item) => item.outcome && item.outcome.result.matched === 0).map((item) => item.rule.id);
    const output = {
      checkedRules: rules.length - skipped.length,
      findingsCount: findings.length,
      findings: findings.map((item) => item.row),
      noIssuesFor: clean,
      ...(skipped.length ? { skippedNoAccess: skipped } : {}),
      note: "Margens e percentuais ignoram projetos que parecem dados de teste, exceto na regra test_data_in_active. Cada achado é um critério fixo; peça query_data para listar tudo de um achado.",
    };
    if (!findings.length) return output;

    const report: HelpReport = {
      title: "Anomaly scan",
      description: `${findings.length} finding(s) · rules checked: ${rules.length - skipped.length}`,
      table: {
        columns: [
          { key: "severity", label: "Severity" },
          { key: "finding", label: "Finding" },
          { key: "count", label: "Count" },
          { key: "totalValue", label: "Total value" },
        ],
        rows: findings.map((item) => ({ severity: item.row.severity, finding: item.row.finding, count: item.row.count, totalValue: String(item.row.totalValue) })),
      },
    };
    return { [AUTO_REPORT_KEY]: report, output };
  },
};

/* ------------------------------------------------------------------ */
/* explain_variance                                                    */
/* ------------------------------------------------------------------ */

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function benchmark(ctx: HelpAssistantContext, excludeId: string): Promise<VarianceInput["benchmark"]> {
  const outcome = await safe(() =>
    runDataQuery(
      {
        entity: "project",
        filters: [{ field: "status", op: "in", value: ACTIVE_STATUSES }, { field: "isLikelyTest", op: "eq", value: false }, { field: "marginPct", op: "notNull" }, { field: "projectId", op: "neq", value: excludeId }],
        select: ["marginPct", "laborCost", "materialCost", "totalCost"],
        limit: 1,
      },
      ctx
    )
  );
  if (!outcome) return null;
  const rows = outcome.result.matchedRows;
  const costTotal = rows.reduce((acc, row) => acc + Number(row.totalCost ?? 0), 0);
  return {
    n: rows.length,
    medianMarginPct: median(rows.map((row) => Number(row.marginPct))),
    laborShare: costTotal > 0 ? (rows.reduce((acc, row) => acc + Number(row.laborCost ?? 0), 0) / costTotal) * 100 : null,
    materialShare: costTotal > 0 ? (rows.reduce((acc, row) => acc + Number(row.materialCost ?? 0), 0) / costTotal) * 100 : null,
  };
}

const explainVariance: HelpTool = {
  name: "explain_variance",
  description:
    'Explica POR QUE um projeto tem a margem que tem: decompõe o custo (material, mão de obra, subcontractors), compara com a mediana dos projetos ativos comparáveis, com o estimate, change orders e faturamento, e devolve os principais lançamentos e os fatores que mais pesam. Use para "por que esse projeto está com margem baixa/negativa?", "o que está pesando no custo de X?". Informe projectId (de outra consulta) ou search (endereço/cliente).',
  readOnly: true,
  projectScoped: true,
  requiredPermissions: ["Projects", "Invoice"],
  parameters: { type: "object", properties: { projectId: { type: "string" }, search: { type: "string", description: "Endereço ou nome do cliente" } } },
  async run(args, ctx) {
    try {
      const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
      const search = typeof args.search === "string" ? args.search.trim() : "";
      if (!projectId && !search) return { error: "informe projectId ou search" };

      const found = await runDataQuery(
        {
          entity: "project",
          filters: projectId ? [{ field: "projectId", op: "eq", value: projectId }] : [{ or: [{ field: "address", op: "contains", value: search }, { field: "client", op: "contains", value: search }] }],
          select: ["projectId", "address", "client", "status", "soldValue", "invoicedAmount", "isLikelyTest"],
          sort: [{ field: "createdAt", dir: "desc" }],
          limit: 6,
        },
        ctx
      );
      if (!found.result.matched) return { error: "nenhum projeto encontrado (ou sem acesso a ele)" };
      if (found.result.matched > 1) {
        return { ambiguous: true, message: "Mais de um projeto casa com a busca; peça ao usuário para escolher e chame de novo com projectId.", candidates: found.result.rows.map((row) => ({ projectId: row.projectId, project: row.address, client: row.client, status: row.status })) };
      }

      const base = found.result.rows[0] as Row;
      const id = String(base.projectId);
      const snapshots = await loadProjectFinancials(ctx.companyId!, [id]);
      const snapshot = snapshots.get(id);
      if (!snapshot) return { error: "não foi possível calcular o financeiro deste projeto" };

      const sold = Number(base.soldValue ?? 0);
      const invoiced = Number(base.invoicedAmount ?? 0);
      const margin = sold - snapshot.totalCost;
      const marginPct = sold >= 1 ? (margin / sold) * 100 : null;
      const topMaterials = Object.entries(snapshot.byMaterial).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value).slice(0, 8);
      const topLabor = Object.entries(snapshot.byLaborContributor).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value).slice(0, 8);

      const [bench, estimates, orders, overdue] = await Promise.all([
        benchmark(ctx, id),
        entityAccessible(getEntity("estimate")!, ctx)
          ? safe(() => runDataQuery({ entity: "estimate", filters: [{ field: "projectId", op: "eq", value: id }, { field: "status", op: "nin", value: ["canceled", "rejected"] }], select: ["number", "status", "totalAmount"], sort: [{ field: "createdAt", dir: "desc" }], limit: 1 }, ctx))
          : null,
        safe(() => runDataQuery({ entity: "change_order", filters: [{ field: "projectId", op: "eq", value: id }], select: ["totalAmount", "estimateStatus"], limit: 1 }, ctx)),
        safe(() => runDataQuery({ entity: "invoice", filters: [{ field: "projectId", op: "eq", value: id }, { field: "isOverdue", op: "eq", value: true }], select: ["outstanding"], limit: 1 }, ctx)),
      ]);

      const est = estimates?.result.matchedRows[0];
      const coRows = orders?.result.matchedRows ?? [];
      const input: VarianceInput = {
        soldValue: sold,
        invoicedAmount: invoiced,
        totalCost: snapshot.totalCost,
        materialCost: snapshot.materialCost,
        laborCost: snapshot.laborCost,
        margin,
        marginPct,
        benchmark: bench,
        latestEstimate: est ? { number: (est.number as string) ?? null, status: String(est.status), total: Number(est.totalAmount ?? 0) } : null,
        changeOrders: orders ? { count: coRows.length, total: coRows.reduce((a, r) => a + Number(r.totalAmount ?? 0), 0), pendingTotal: coRows.filter((r) => r.estimateStatus === "pending").reduce((a, r) => a + Number(r.totalAmount ?? 0), 0) } : null,
        overdueOutstanding: overdue ? overdue.result.matchedRows.reduce((a, r) => a + Number(r.outstanding ?? 0), 0) : 0,
        topMaterials,
        topLabor,
      };
      const findings = buildVarianceFindings(input);
      const share = (value: number) => (snapshot.totalCost > 0 ? `${((value / snapshot.totalCost) * 100).toFixed(1)}%` : "n/a");

      const output = {
        projectId: id,
        project: base.address,
        client: base.client,
        status: base.status,
        sold: usd(sold),
        invoiced: usd(invoiced),
        totalCost: usd(snapshot.totalCost),
        margin: usd(margin),
        marginPct: marginPct === null ? "n/a" : `${marginPct.toFixed(1)}%`,
        costMix: { material: { amount: usd(snapshot.materialCost), share: share(snapshot.materialCost) }, employees: { amount: usd(snapshot.employeeCost), share: share(snapshot.employeeCost) }, subcontractors: { amount: usd(snapshot.subcontractorCost), share: share(snapshot.subcontractorCost) } },
        hoursWorked: Math.round(snapshot.totalHoursWorked * 100) / 100,
        benchmark: bench && bench.n >= 5 ? { comparableActiveProjects: bench.n, medianMarginPct: bench.medianMarginPct === null ? null : `${bench.medianMarginPct.toFixed(1)}%`, laborShareOfCost: bench.laborShare === null ? null : `${bench.laborShare.toFixed(1)}%` } : null,
        latestEstimate: input.latestEstimate ? { number: input.latestEstimate.number, status: input.latestEstimate.status, total: usd(input.latestEstimate.total) } : null,
        findings: findings.map((finding) => ({ tone: finding.tone, text: finding.text })),
        topMaterials: topMaterials.map((item) => ({ item: item.label, amount: usd(item.value) })),
        topLabor: topLabor.map((item) => ({ contributor: item.label, amount: usd(item.value) })),
        note: "Os fatores são calculados pelo servidor; explique em linguagem simples os 2 ou 3 que mais pesam, sem inventar causas que não estão nos dados.",
      };

      const report: HelpReport = {
        title: `Margin breakdown · ${String(base.address ?? "")}`.slice(0, 90),
        metrics: [
          { label: "Sold", value: usd(sold) },
          { label: "Total cost", value: usd(snapshot.totalCost) },
          { label: "Margin", value: usd(margin), tone: margin < 0 ? "warning" : "success" },
          { label: "Margin %", value: marginPct === null ? "n/a" : `${marginPct.toFixed(1)}%`, tone: margin < 0 ? "warning" : "default" },
        ],
        table: {
          columns: [{ key: "item", label: "Cost component" }, { key: "amount", label: "Amount" }, { key: "share", label: "% of cost" }],
          rows: [
            { item: "Material", amount: usd(snapshot.materialCost), share: share(snapshot.materialCost) },
            { item: "Employees", amount: usd(snapshot.employeeCost), share: share(snapshot.employeeCost) },
            { item: "Subcontractors", amount: usd(snapshot.subcontractorCost), share: share(snapshot.subcontractorCost) },
            { item: "TOTAL", amount: usd(snapshot.totalCost), share: snapshot.totalCost > 0 ? "100.0%" : "n/a" },
          ],
        },
      };
      return { [AUTO_REPORT_KEY]: report, output };
    } catch (error) {
      if (error instanceof QueryError) return { error: error.message, ...(error.hint ? { hint: error.hint } : {}) };
      throw error;
    }
  },
};

/* ------------------------------------------------------------------ */
/* compare_periods                                                     */
/* ------------------------------------------------------------------ */

const comparePeriods: HelpTool = {
  name: "compare_periods",
  description: `Compara uma métrica entre dois períodos e mostra QUEM mais mudou. Use para "como foi este mês contra o anterior", "o que mudou nas faturas", "quais clientes cresceram/caíram". Informe entity, dateField (data usada para definir o período), agg (sum|avg|count) e field (se não for count); preset (${PERIOD_PRESETS.join("|")}) compara o período atual até hoje com o anterior pelo MESMO número de dias, ou passe periodA/periodB {from,to} (YYYY-MM-DD). groupBy opcional (ex.: client, status, description) devolve os maiores movimentos. filters opcionais, como em query_data.`,
  readOnly: true,
  projectScoped: true,
  parameters: {
    type: "object",
    properties: {
      entity: { type: "string", description: "project, invoice, estimate, change_order, cost_entry, client, account_payable" },
      dateField: { type: "string" },
      field: { type: "string" },
      agg: { type: "string", enum: ["sum", "avg", "count"] },
      preset: { type: "string", enum: [...PERIOD_PRESETS] },
      periodA: { type: "object" },
      periodB: { type: "object" },
      groupBy: { type: "string" },
      filters: { type: "array", items: { type: "object" } },
      top: { type: "number", description: "Quantos movimentos mostrar (padrão 10)" },
    },
    required: ["entity", "dateField"],
  },
  async run(args, ctx) {
    try {
      const agg = args.agg === "avg" || args.agg === "count" ? args.agg : "sum";
      const dateField = String(args.dateField ?? "");
      const field = typeof args.field === "string" && args.field ? args.field : undefined;
      if (agg !== "count" && !field) return { error: 'informe "field" (ou use agg "count")' };
      const groupBy = typeof args.groupBy === "string" && args.groupBy ? args.groupBy : null;

      let a: { from: string; to: string; label: string };
      let b: { from: string; to: string; label: string };
      const range = (value: unknown, name: string) => {
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        if (typeof obj.from !== "string" || typeof obj.to !== "string") throw new QueryError(`${name} precisa de {from, to} em YYYY-MM-DD`);
        return { from: obj.from, to: obj.to, label: `${obj.from} → ${obj.to}` };
      };
      if (args.periodA || args.periodB) {
        a = range(args.periodA, "periodA");
        b = range(args.periodB, "periodB");
      } else {
        const preset = (PERIOD_PRESETS as readonly string[]).includes(String(args.preset)) ? (args.preset as PeriodPreset) : "month";
        ({ a, b } = resolvePeriods(preset, new Date()));
      }

      const common = { entity: args.entity, select: [dateField, ...(field ? [field] : []), ...(groupBy ? [groupBy] : [])], limit: 1 };
      const extra = Array.isArray(args.filters) ? args.filters : [];
      const [outA, outB] = await Promise.all([
        runDataQuery({ ...common, filters: [...extra, { field: dateField, op: "between", value: [a.from, a.to] }] }, ctx),
        runDataQuery({ ...common, filters: [...extra, { field: dateField, op: "between", value: [b.from, b.to] }] }, ctx),
      ]);
      const spec: AggSpec = agg === "count" ? { fn: "count" } : { fn: agg, field };
      const cmp = compareGroups(outA.result.matchedRows, outB.result.matchedRows, groupBy, spec, outA.fields);
      const fmt = (value: number | null) => (value === null ? null : formatCell(value, cmp.type));
      const top = Math.min(Math.max(Math.floor(Number(args.top)) || 10, 1), 30);

      const output = {
        entity: outA.entity.name,
        metric: agg === "count" ? "count" : `${agg} of ${field}`,
        periodA: { ...a, value: fmt(cmp.totalA), rows: outA.result.matched },
        periodB: { ...b, value: fmt(cmp.totalB), rows: outB.result.matched },
        change: fmt(cmp.delta),
        changePct: cmp.pct === null ? null : `${cmp.pct.toFixed(1)}%`,
        appliedFilters: outA.appliedFilters.filter((text) => !text.includes(dateField)),
        ...(groupBy ? { groupedBy: groupBy, biggestMovers: cmp.movers.slice(0, top).map((m) => ({ [groupBy]: m.key, periodA: fmt(m.a), periodB: fmt(m.b), change: fmt(m.delta), changePct: m.pct === null ? null : `${m.pct.toFixed(1)}%`, status: m.status })) } : {}),
        note: "Período atual até hoje contra o anterior com o mesmo número de dias (comparação justa), salvo datas informadas.",
      };
      if (!groupBy) return output;
      const report: HelpReport = {
        title: `${outA.entity.label} · period comparison`,
        description: `${a.label} vs ${b.label}`,
        table: {
          columns: [{ key: "group", label: groupBy }, { key: "a", label: a.label }, { key: "b", label: b.label }, { key: "change", label: "Change" }, { key: "pct", label: "Change %" }],
          rows: cmp.movers.slice(0, 30).map((m) => ({ group: m.key, a: fmt(m.a) as string | number | null, b: fmt(m.b) as string | number | null, change: fmt(m.delta) as string | number | null, pct: m.pct === null ? null : `${m.pct.toFixed(1)}%` })),
        },
      };
      return { [AUTO_REPORT_KEY]: report, output };
    } catch (error) {
      if (error instanceof QueryError) return { error: error.message, ...(error.hint ? { hint: error.hint } : {}) };
      throw error;
    }
  },
};

export const investigateSkill: HelpSkill = {
  id: "investigate",
  description: "Investigação: varredura de anomalias, explicação de margem de projeto e comparação de períodos.",
  instructions: `
Para investigar, siga o caminho: (1) find_anomalies para o panorama ("o que está errado?"); (2) query_data para listar o que importa; (3) explain_variance no projeto específico para dizer POR QUÊ; (4) compare_periods para "o que mudou" e analyze para tendência/outliers/concentração. Chame em paralelo o que for independente.
Ao explicar causas, use só os fatores que a ferramenta devolveu (findings, costMix, benchmark, topMaterials, topLabor); não invente motivos. Diga o que os dados NÃO mostram quando for relevante (ex.: falta de estimate, cliente de teste). Resuma em linguagem simples: primeiro a conclusão, depois 2 a 3 fatores com números, depois o que verificar.
Comparações de período usam o período atual até hoje contra o anterior com o mesmo número de dias; diga isso ao usuário.
`.trim(),
  isAvailable: (ctx) => entitiesFor(ctx).length > 0,
  tools: [findAnomalies, explainVariance, comparePeriods],
};
