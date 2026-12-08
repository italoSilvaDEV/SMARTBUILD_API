import { aggregate, AggSpec, DeriveSpec, FieldDef, FilterNode, formatCell, Row, SortSpec } from "./queryEngine";

/* ------------------------------------------------------------------ */
/* Regras de anomalia                                                  */
/* ------------------------------------------------------------------ */

export const ACTIVE_STATUSES = ["Pre-Start", "In Progress", "Final walkthrough"];

export type Severity = "high" | "medium" | "low";

export interface AnomalyRule {
  id: string;
  group: "projects" | "invoices" | "estimates" | "change_orders";
  entity: string;
  title: string;
  severity: Severity;
  /** Como a regra decide (aparece na resposta para o usuário entender o critério). */
  criteria: string;
  filters: FilterNode[];
  derive?: DeriveSpec[];
  select: string[];
  sort: SortSpec[];
  /** Campo somado para dar o valor total do achado. */
  valueField: string;
}

const activeReal: FilterNode[] = [
  { field: "status", op: "in", value: ACTIVE_STATUSES },
  { field: "isLikelyTest", op: "eq", value: false },
];

export const ANOMALY_RULES: AnomalyRule[] = [
  {
    id: "negative_margin",
    group: "projects",
    entity: "project",
    title: "Active projects losing money (negative margin)",
    severity: "high",
    criteria: "active, not test data, margin < 0",
    filters: [...activeReal, { field: "margin", op: "lt", value: 0 }],
    select: ["address", "client", "soldValue", "totalCost", "margin", "marginPct"],
    sort: [{ field: "margin", dir: "asc" }],
    valueField: "margin",
  },
  {
    id: "thin_margin",
    group: "projects",
    entity: "project",
    title: "Active projects with thin margin (0% to 10%)",
    severity: "medium",
    criteria: "active, not test data, margin % between 0 and 10",
    filters: [...activeReal, { field: "marginPct", op: "gte", value: 0 }, { field: "marginPct", op: "lt", value: 10 }],
    select: ["address", "client", "soldValue", "totalCost", "margin", "marginPct"],
    sort: [{ field: "marginPct", dir: "asc" }],
    valueField: "margin",
  },
  {
    id: "billing_behind_cost",
    group: "projects",
    entity: "project",
    title: "Active projects whose cost is ahead of what was invoiced",
    severity: "medium",
    criteria: "active, not test data, cost > $1,000 and invoiced < cost",
    filters: [...activeReal, { field: "totalCost", op: "gt", value: 1000 }, { field: "billingGap", op: "gt", value: 0 }],
    derive: [{ as: "billingGap", expr: "totalCost - invoicedAmount", type: "money" }],
    select: ["address", "client", "totalCost", "invoicedAmount", "billingGap"],
    sort: [{ field: "billingGap", dir: "desc" }],
    valueField: "billingGap",
  },
  {
    id: "no_invoices_yet",
    group: "projects",
    entity: "project",
    title: "Active projects with no invoice after 30+ days",
    severity: "low",
    criteria: "active, not test data, sold value > $0, no invoices, created more than 30 days ago",
    filters: [...activeReal, { field: "soldValue", op: "gte", value: 1 }, { field: "invoiceCount", op: "eq", value: 0 }, { field: "ageDays", op: "gt", value: 30 }],
    select: ["address", "client", "soldValue", "status", "ageDays"],
    sort: [{ field: "soldValue", dir: "desc" }],
    valueField: "soldValue",
  },
  {
    id: "stale_pre_start",
    group: "projects",
    entity: "project",
    title: "Projects stuck in Pre-Start for 120+ days",
    severity: "low",
    criteria: "status Pre-Start, not test data, created more than 120 days ago",
    filters: [{ field: "status", op: "eq", value: "Pre-Start" }, { field: "isLikelyTest", op: "eq", value: false }, { field: "ageDays", op: "gt", value: 120 }],
    select: ["address", "client", "soldValue", "ageDays"],
    sort: [{ field: "ageDays", dir: "desc" }],
    valueField: "soldValue",
  },
  {
    id: "test_data_in_active",
    group: "projects",
    entity: "project",
    title: "Active projects that look like test/demo data",
    severity: "low",
    criteria: "active and (client/address mentions test/demo or sold value < $1): they distort totals and percentages",
    filters: [{ field: "status", op: "in", value: ACTIVE_STATUSES }, { field: "isLikelyTest", op: "eq", value: true }],
    select: ["address", "client", "soldValue"],
    sort: [{ field: "soldValue", dir: "asc" }],
    valueField: "soldValue",
  },
  {
    id: "overdue_90_plus",
    group: "invoices",
    entity: "invoice",
    title: "Invoices overdue more than 90 days",
    severity: "high",
    criteria: "pending (open/draft/partial) and more than 90 days past due",
    filters: [{ field: "isOverdue", op: "eq", value: true }, { field: "daysOverdue", op: "gt", value: 90 }],
    select: ["docNumber", "client", "project", "outstanding", "daysOverdue"],
    sort: [{ field: "outstanding", dir: "desc" }],
    valueField: "outstanding",
  },
  {
    id: "overdue_31_90",
    group: "invoices",
    entity: "invoice",
    title: "Invoices overdue 31 to 90 days",
    severity: "medium",
    criteria: "pending and 31 to 90 days past due",
    filters: [{ field: "isOverdue", op: "eq", value: true }, { field: "daysOverdue", op: "between", value: [31, 90] }],
    select: ["docNumber", "client", "project", "outstanding", "daysOverdue"],
    sort: [{ field: "outstanding", dir: "desc" }],
    valueField: "outstanding",
  },
  {
    id: "stale_drafts",
    group: "invoices",
    entity: "invoice",
    title: "Draft invoices older than 30 days",
    severity: "low",
    criteria: "status draft, created more than 30 days ago (billing not sent)",
    filters: [{ field: "status", op: "eq", value: "draft" }, { field: "ageDays", op: "gt", value: 30 }],
    select: ["docNumber", "client", "project", "totalAmount", "ageDays"],
    sort: [{ field: "totalAmount", dir: "desc" }],
    valueField: "totalAmount",
  },
  {
    id: "estimates_pending_stale",
    group: "estimates",
    entity: "estimate",
    title: "Estimates pending for more than 30 days",
    severity: "low",
    criteria: "status pending, created more than 30 days ago",
    filters: [{ field: "status", op: "eq", value: "pending" }, { field: "ageDays", op: "gt", value: 30 }],
    select: ["number", "client", "project", "totalAmount", "ageDays"],
    sort: [{ field: "totalAmount", dir: "desc" }],
    valueField: "totalAmount",
  },
  {
    id: "change_orders_unapproved",
    group: "change_orders",
    entity: "change_order",
    title: "Change orders whose estimate is still pending",
    severity: "medium",
    criteria: "change order linked to an estimate that is still pending approval",
    filters: [{ field: "estimateStatus", op: "eq", value: "pending" }],
    select: ["number", "client", "project", "totalAmount", "estimateNumber"],
    sort: [{ field: "totalAmount", dir: "desc" }],
    valueField: "totalAmount",
  },
];

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
export const bySeverity = (a: { severity: Severity; totalValue: number }, b: { severity: Severity; totalValue: number }) =>
  SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || Math.abs(b.totalValue) - Math.abs(a.totalValue);

/* ------------------------------------------------------------------ */
/* Períodos para comparação                                            */
/* ------------------------------------------------------------------ */

export const PERIOD_PRESETS = ["week", "month", "quarter", "year", "last30"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];
export interface PeriodRange {
  from: string;
  to: string;
  label: string;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const addDays = (d: Date, n: number) => utc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n);

/**
 * Compara o período atual (até hoje) com o anterior, na mesma extensão de dias decorridos,
 * para a comparação ser justa (mês parcial contra mês inteiro distorceria a variação).
 */
export function resolvePeriods(preset: PeriodPreset, now: Date): { a: PeriodRange; b: PeriodRange } {
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  let startA: Date;
  let startB: Date;
  let labelA: string;
  let labelB: string;
  if (preset === "last30") {
    startA = addDays(today, -29);
    startB = addDays(startA, -30);
    labelA = "last 30 days";
    labelB = "previous 30 days";
  } else if (preset === "week") {
    const shift = (today.getUTCDay() + 6) % 7;
    startA = addDays(today, -shift);
    startB = addDays(startA, -7);
    labelA = "this week (to date)";
    labelB = "previous week (same days)";
  } else if (preset === "quarter") {
    const q = Math.floor(today.getUTCMonth() / 3);
    startA = utc(today.getUTCFullYear(), q * 3, 1);
    startB = utc(today.getUTCFullYear(), q * 3 - 3, 1);
    labelA = "this quarter (to date)";
    labelB = "previous quarter (same days)";
  } else if (preset === "year") {
    startA = utc(today.getUTCFullYear(), 0, 1);
    startB = utc(today.getUTCFullYear() - 1, 0, 1);
    labelA = "this year (to date)";
    labelB = "previous year (same days)";
  } else {
    startA = utc(today.getUTCFullYear(), today.getUTCMonth(), 1);
    startB = utc(today.getUTCFullYear(), today.getUTCMonth() - 1, 1);
    labelA = "this month (to date)";
    labelB = "previous month (same days)";
  }
  const elapsed = Math.round((today.getTime() - startA.getTime()) / 86_400_000);
  const endB = addDays(startB, elapsed);
  // Não passa do fim real do período anterior (ex.: dia 31 contra um mês de 30 dias).
  const cap = preset === "last30" || preset === "week" ? endB : minDate(endB, addDays(startA, -1));
  return { a: { from: iso(startA), to: iso(today), label: labelA }, b: { from: iso(startB), to: iso(cap), label: labelB } };
}

const minDate = (x: Date, y: Date) => (x.getTime() <= y.getTime() ? x : y);

export interface MoverRow {
  key: string;
  a: number | null;
  b: number | null;
  delta: number;
  pct: number | null;
  status: "new" | "gone" | "changed";
}

/** Totais por grupo nos dois períodos e quem mais mudou. */
export function compareGroups(rowsA: Row[], rowsB: Row[], by: string | null, spec: AggSpec, fields: Map<string, FieldDef>) {
  const total = (rows: Row[]) => aggregate(rows, spec, fields).value;
  const totalA = Number(total(rowsA) ?? 0);
  const totalB = Number(total(rowsB) ?? 0);
  const type = aggregate([], spec, fields).type;

  let movers: MoverRow[] = [];
  if (by) {
    const split = (rows: Row[]) => {
      const map = new Map<string, Row[]>();
      for (const row of rows) {
        const key = String(row[by] ?? "(empty)");
        map.set(key, [...(map.get(key) ?? []), row]);
      }
      return map;
    };
    const ga = split(rowsA);
    const gb = split(rowsB);
    movers = [...new Set([...ga.keys(), ...gb.keys()])].map((key) => {
      const a = ga.has(key) ? Number(aggregate(ga.get(key)!, spec, fields).value ?? 0) : null;
      const b = gb.has(key) ? Number(aggregate(gb.get(key)!, spec, fields).value ?? 0) : null;
      const delta = (a ?? 0) - (b ?? 0);
      return { key, a, b, delta, pct: b ? (delta / Math.abs(b)) * 100 : null, status: b === null ? "new" : a === null ? "gone" : "changed" } as MoverRow;
    });
    movers.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  }
  const delta = totalA - totalB;
  return { totalA, totalB, delta, pct: totalB ? (delta / Math.abs(totalB)) * 100 : null, type, movers };
}

/* ------------------------------------------------------------------ */
/* Explicação da margem de um projeto                                  */
/* ------------------------------------------------------------------ */

export interface VarianceInput {
  soldValue: number;
  invoicedAmount: number;
  totalCost: number;
  materialCost: number;
  laborCost: number;
  margin: number;
  marginPct: number | null;
  benchmark: { n: number; medianMarginPct: number | null; laborShare: number | null; materialShare: number | null } | null;
  latestEstimate: { number: string | null; status: string; total: number } | null;
  changeOrders: { count: number; total: number; pendingTotal: number } | null;
  overdueOutstanding: number;
  topMaterials: { label: string; value: number }[];
  topLabor: { label: string; value: number }[];
}

export interface Finding {
  tone: "risk" | "info" | "good";
  text: string;
}

const usd = (v: number) => String(formatCell(Math.round(v * 100) / 100, "money"));
const pct = (v: number) => `${(Math.round(v * 10) / 10).toFixed(1)}%`;

export function buildVarianceFindings(input: VarianceInput): Finding[] {
  const out: Finding[] = [];
  const { soldValue, totalCost, margin } = input;

  if (soldValue < 1) {
    out.push({ tone: "risk", text: `Sold value is ${usd(soldValue)}: margin % is not meaningful (likely test data or a project without a price).` });
    return out;
  }
  if (margin < 0) out.push({ tone: "risk", text: `Loss of ${usd(-margin)}: cost (${usd(totalCost)}) is ${usd(totalCost - soldValue)} above the sold value (${usd(soldValue)}).` });
  else out.push({ tone: margin / soldValue < 0.1 ? "risk" : "good", text: `Margin is ${usd(margin)} (${pct((margin / soldValue) * 100)}) on a sold value of ${usd(soldValue)}.` });

  const b = input.benchmark;
  if (b && b.n >= 5 && b.medianMarginPct !== null && input.marginPct !== null) {
    const diff = input.marginPct - b.medianMarginPct;
    if (Math.abs(diff) >= 3) out.push({ tone: diff < 0 ? "risk" : "good", text: `Margin % is ${pct(Math.abs(diff))} points ${diff < 0 ? "below" : "above"} the median (${pct(b.medianMarginPct)}) of ${b.n} comparable active projects.` });
  }

  if (totalCost > 0) {
    const laborShare = (input.laborCost / totalCost) * 100;
    if (b && b.laborShare !== null && Math.abs(laborShare - b.laborShare) >= 10) {
      out.push({ tone: laborShare > b.laborShare ? "risk" : "info", text: `Labor is ${pct(laborShare)} of this project's cost versus ${pct(b.laborShare)} across comparable projects.` });
    }
    const top = input.topMaterials[0];
    if (top && input.materialCost > 0 && top.value / input.materialCost >= 0.4) out.push({ tone: "info", text: `A single material item ("${top.label}") is ${pct((top.value / input.materialCost) * 100)} of material cost (${usd(top.value)}).` });
    const lead = input.topLabor[0];
    if (lead && input.laborCost > 0 && lead.value / input.laborCost >= 0.5) out.push({ tone: "info", text: `One labor contributor ("${lead.label}") accounts for ${pct((lead.value / input.laborCost) * 100)} of labor cost (${usd(lead.value)}).` });
  }

  const est = input.latestEstimate;
  if (est && est.total > 0) {
    if (totalCost > est.total) out.push({ tone: "risk", text: `Cost (${usd(totalCost)}) is already ${usd(totalCost - est.total)} above the latest estimate (${usd(est.total)}, ${est.status}).` });
    if (soldValue < est.total) out.push({ tone: "risk", text: `Sold value is ${usd(est.total - soldValue)} below the latest estimate (${usd(est.total)}).` });
  }

  if (totalCost > 0 && input.invoicedAmount < totalCost) out.push({ tone: "risk", text: `Invoiced (${usd(input.invoicedAmount)}) is below cost: ${usd(totalCost - input.invoicedAmount)} of cost has not been billed yet.` });
  if (input.changeOrders && input.changeOrders.count > 0) out.push({ tone: input.changeOrders.pendingTotal > 0 ? "risk" : "info", text: `${input.changeOrders.count} change order(s) totaling ${usd(input.changeOrders.total)}${input.changeOrders.pendingTotal > 0 ? `, of which ${usd(input.changeOrders.pendingTotal)} is still pending approval` : ""}.` });
  if (input.overdueOutstanding > 0) out.push({ tone: "risk", text: `${usd(input.overdueOutstanding)} in invoices is overdue.` });
  return out;
}
