import { Prisma } from "@prisma/client";
import { prisma } from "../../../utils/prisma";
import { projectIdFilter } from "../../projectScope";
import { peekCache, putCache } from "../cache";
import { calculateProjectFinancials } from "../legacyBridge";
import { Condition, FieldDef, MIN_SOLD_FOR_PERCENT, Row } from "../queryEngine";
import { EntityDef, LoadContext } from "./types";

export const num = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number((value as { toString(): string }).toString());
  return Number.isFinite(parsed) ? parsed : 0;
};

export const isoDate = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

const DAY = 86_400_000;
export const daysSince = (value: Date | string | null | undefined, now = new Date()): number | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : Math.floor((now.getTime() - date.getTime()) / DAY);
};

/** Dados de teste/demonstração: nome de cliente/endereço com "teste", "test", "demo" ou valor vendido irrisório. */
export const TEST_PATTERN = /\b(teste?s?|testing|demo|dummy|sandbox|fake)\b/i;
export function looksLikeTest(parts: Array<string | null | undefined>, sold: number): boolean {
  return sold < MIN_SOLD_FOR_PERCENT || parts.some((part) => Boolean(part && TEST_PATTERN.test(part)));
}

export const PROJECT_FIELDS: FieldDef[] = [
  { name: "projectId", label: "Project ID", type: "string" },
  { name: "address", label: "Project", type: "string", description: "Endereço/nome do projeto" },
  { name: "client", label: "Client", type: "string" },
  { name: "clientId", label: "Client ID", type: "string" },
  { name: "status", label: "Status", type: "string", description: "Pre-Start, In Progress, Final walkthrough são os ATIVOS; os demais são encerrados" },
  { name: "contractNumber", label: "Contract #", type: "number" },
  { name: "seller", label: "Seller", type: "string" },
  { name: "manager", label: "Project manager", type: "string" },
  { name: "soldValue", label: "Sold value", type: "money", description: "Valor vendido do projeto" },
  { name: "invoicedAmount", label: "Invoiced", type: "money", description: "Faturado (faturas não canceladas)" },
  { name: "notYetInvoiced", label: "Not yet invoiced", type: "money", description: "Vendido menos faturado" },
  { name: "amountPaid", label: "Amount paid", type: "money" },
  { name: "balanceDue", label: "Balance due", type: "money" },
  { name: "invoiceCount", label: "Invoices", type: "number" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "statusChangedAt", label: "Status changed", type: "date" },
  { name: "ageDays", label: "Age (days)", type: "number", description: "Dias desde a criação" },
  { name: "isLikelyTest", label: "Likely test data", type: "boolean", description: "true = cliente/endereço com 'teste/demo' ou valor vendido < $1" },
  // Camada financeira (custo/margem): carregada só quando a consulta usa algum destes campos.
  { name: "materialCost", label: "Material cost", type: "money", tier: "financial", requires: ["Invoice"] },
  { name: "employeeCost", label: "Employee cost", type: "money", tier: "financial", requires: ["Invoice"] },
  { name: "subcontractorCost", label: "Subcontractor cost", type: "money", tier: "financial", requires: ["Invoice"] },
  { name: "laborCost", label: "Labor cost", type: "money", tier: "financial", requires: ["Invoice"], description: "Empregados + subcontractors" },
  { name: "totalCost", label: "Total cost", type: "money", tier: "financial", requires: ["Invoice"] },
  { name: "hoursWorked", label: "Hours worked", type: "number", tier: "financial", requires: ["Invoice"] },
  { name: "margin", label: "Margin", type: "money", tier: "financial", requires: ["Invoice"], description: "Vendido menos custo total (negativo = prejuízo)" },
  {
    name: "marginPct",
    label: "Margin %",
    type: "percent",
    tier: "financial",
    requires: ["Invoice"],
    weighted: { num: "margin", den: "soldValue" },
    description: "Margem / vendido, em pontos percentuais (15 = 15%). Vazio quando o vendido é < $1 (não comparável)",
  },
  { name: "costPctOfSold", label: "Cost % of sold", type: "percent", tier: "financial", requires: ["Invoice"], weighted: { num: "totalCost", den: "soldValue" } },
];

const PROJECT_SELECT = {
  id: true,
  contract_number: true,
  location: true,
  status_project: true,
  price: true,
  amountPaid: true,
  balanceDue: true,
  date_creation: true,
  status_changed_at: true,
  client: { select: { id: true, name: true } },
  user: { select: { name: true } },
  project_manager: { select: { name: true } },
  invoices: { select: { status: true, totalAmount: true, cancel_invoice_edit: true } },
} satisfies Prisma.ProjectSelect;

type BaseProject = Prisma.ProjectGetPayload<{ select: typeof PROJECT_SELECT }>;

export function projectRow(project: BaseProject, now = new Date()): Row {
  const sold = num(project.price);
  const counted = project.invoices.filter((invoice) => invoice.status !== "void" && invoice.cancel_invoice_edit !== true);
  const invoiced = counted.reduce((acc, invoice) => acc + num(invoice.totalAmount), 0);
  return {
    projectId: project.id,
    address: project.location ?? null,
    client: project.client?.name ?? null,
    clientId: project.client?.id ?? null,
    status: project.status_project,
    contractNumber: project.contract_number ?? null,
    seller: project.user?.name ?? null,
    manager: project.project_manager?.name ?? null,
    soldValue: sold,
    invoicedAmount: invoiced,
    notYetInvoiced: sold - invoiced,
    amountPaid: num(project.amountPaid),
    balanceDue: num(project.balanceDue),
    invoiceCount: counted.length,
    createdAt: isoDate(project.date_creation),
    statusChangedAt: isoDate(project.status_changed_at),
    ageDays: daysSince(project.date_creation, now),
    isLikelyTest: looksLikeTest([project.client?.name, project.location], sold),
  };
}

const statusesFromHints = (hints: Condition[]): string[] | null => {
  for (const hint of hints) {
    if (hint.field !== "status") continue;
    if (hint.op === "eq" && typeof hint.value === "string") return [hint.value];
    if (hint.op === "in" && Array.isArray(hint.value)) return hint.value.filter((v): v is string => typeof v === "string");
  }
  return null;
};

async function loadBase(lc: LoadContext): Promise<Row[]> {
  const statuses = statusesFromHints(lc.hints);
  const projects = await prisma.project.findMany({
    where: {
      company_id: lc.companyId,
      ...projectIdFilter(lc.ctx),
      // O filtro de status do motor é case-insensitive; aqui só empurramos para o banco quando seguro (valores exatos).
      ...(statuses ? { status_project: { in: statuses } } : {}),
    },
    orderBy: { date_creation: "desc" },
    take: PROJECT_ENTITY_MAX_ROWS,
    select: PROJECT_SELECT,
  });
  const now = new Date();
  return projects.map((project) => projectRow(project, now));
}

/** Mesmo select de project_margin_analysis/project_cost_breakdown, para o cálculo oficial. */
const FINANCIAL_SELECT = {
  id: true,
  price: true,
  amountPaid: true,
  balanceDue: true,
  serviceProject: {
    select: {
      UserServiceProject: {
        select: {
          user_attendances: {
            select: {
              date: true,
              check_in_time: true,
              check_out_time: true,
              workStartTime: true,
              workEndTime: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  hourly_price: true,
                  defaultBreakMinutes: true,
                  breakPolicyAssignments: { select: { companyId: true, history: true } },
                  manualBreakEnabled: true,
                },
              },
            },
          },
        },
      },
      costProject: { select: { material_name: true, price: true, amout: true, transaction_type: true, cost_date: true } },
    },
  },
  workedHours: {
    select: {
      subcontractor_id: true,
      name_user: true,
      amount_of_hours: true,
      hourly_price: true,
      fixed_price: true,
      type_price: true,
      payment_date: true,
      date_creation: true,
      subcontractor: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.ProjectSelect;

const CHUNK = 40;

/**
 * Calcula o financeiro de vários projetos com poucas consultas (em lotes), em vez de uma consulta por projeto.
 * O resultado de cada projeto fica em cache curto (empresa + projeto na chave); chamadas simultâneas esperam a mesma carga.
 */
export async function loadProjectFinancials(companyId: string, projectIds: string[]) {
  type Snapshot = ReturnType<typeof calculateProjectFinancials>;
  const result = new Map<string, Snapshot>();
  const waiting: Array<{ id: string; promise: Promise<Snapshot | undefined> }> = [];
  const toFetch: string[] = [];
  const resolvers = new Map<string, { resolve: (value: Snapshot | undefined) => void; reject: (error: unknown) => void }>();

  for (const id of projectIds) {
    const key = `fin|${companyId}|${id}`;
    const hit = peekCache<Snapshot | undefined>(key);
    if (hit) {
      waiting.push({ id, promise: hit });
      continue;
    }
    const promise = new Promise<Snapshot | undefined>((resolve, reject) => resolvers.set(id, { resolve, reject }));
    promise.catch(() => undefined); // evita "unhandled rejection" quando ninguém mais espera
    putCache(key, promise);
    waiting.push({ id, promise });
    toFetch.push(id);
  }

  try {
    for (let i = 0; i < toFetch.length; i += CHUNK) {
      const ids = toFetch.slice(i, i + CHUNK);
      const projects = await prisma.project.findMany({ where: { id: { in: ids }, company_id: companyId }, select: FINANCIAL_SELECT });
      const byId = new Map(projects.map((project) => [project.id, project]));
      for (const id of ids) {
        const project = byId.get(id);
        resolvers.get(id)!.resolve(project ? calculateProjectFinancials(project) : undefined);
      }
    }
  } catch (error) {
    for (const resolver of resolvers.values()) resolver.reject(error);
    throw error;
  }

  for (const { id, promise } of waiting) {
    const snapshot = await promise;
    if (snapshot) result.set(id, snapshot);
  }
  return result;
}

export function applyFinancials(row: Row, snapshot: ReturnType<typeof calculateProjectFinancials> | undefined) {
  if (!snapshot) {
    for (const key of ["materialCost", "employeeCost", "subcontractorCost", "laborCost", "totalCost", "hoursWorked", "margin", "marginPct", "costPctOfSold"]) row[key] = null;
    return;
  }
  const sold = num(row.soldValue);
  row.materialCost = snapshot.materialCost;
  row.employeeCost = snapshot.employeeCost;
  row.subcontractorCost = snapshot.subcontractorCost;
  row.laborCost = snapshot.laborCost;
  row.totalCost = snapshot.totalCost;
  row.hoursWorked = Math.round(snapshot.totalHoursWorked * 100) / 100;
  row.margin = sold - snapshot.totalCost;
  const comparable = sold >= MIN_SOLD_FOR_PERCENT;
  row.marginPct = comparable ? Math.round(((sold - snapshot.totalCost) / sold) * 10000) / 100 : null;
  row.costPctOfSold = comparable ? Math.round((snapshot.totalCost / sold) * 10000) / 100 : null;
}

export const PROJECT_ENTITY_MAX_ROWS = 2000;

export const projectEntity: EntityDef = {
  name: "project",
  label: "Projects",
  description: "Projetos da empresa, com vendido, faturamento e (camada financeira) custo e margem. Uma linha por projeto.",
  permissions: ["Projects"],
  fields: PROJECT_FIELDS,
  maxRows: PROJECT_ENTITY_MAX_ROWS,
  loadBase,
  enrich: {
    financial: async (rows, lc) => {
      const ids = rows.map((row) => String(row.projectId));
      const snapshots = await loadProjectFinancials(lc.companyId, ids);
      for (const row of rows) applyFinancials(row, snapshots.get(String(row.projectId)));
    },
  },
  notes(matched, used) {
    const notes: string[] = [];
    const test = matched.filter((row) => row.isLikelyTest === true).length;
    if (test) notes.push(`${test} of the matched projects look like test/demo data (isLikelyTest = true); say so, or exclude them with isLikelyTest = false if the user wants real jobs only.`);
    if (used.includes("marginPct")) {
      const na = matched.filter((row) => row.marginPct === null).length;
      if (na) notes.push(`${na} matched projects have no comparable margin % (sold value < $1) and are excluded from % comparisons.`);
    }
    return notes;
  },
  async enumValues(lc) {
    const groups = await prisma.project.groupBy({ by: ["status_project"], where: { company_id: lc.companyId, ...projectIdFilter(lc.ctx) }, _count: { _all: true } });
    return { status: groups.map((group) => `${group.status_project} (${group._count._all})`) };
  },
};
