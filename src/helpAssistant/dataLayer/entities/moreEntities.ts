import { Prisma } from "@prisma/client";
import { prisma } from "../../../utils/prisma";
import { projectIdFilter } from "../../projectScope";
import { FieldDef, Row } from "../queryEngine";
import { EntityDef, LoadContext } from "./types";
import { loadBaseCached } from "../cache";
import { invoiceEntity } from "./invoices";
import { daysSince, isoDate, num } from "./projects";

const ACTIVE = ["Pre-Start", "In Progress", "Final walkthrough"];

/* ------------------------------------------------------------------ */
/* Estimates                                                           */
/* ------------------------------------------------------------------ */

const ESTIMATE_FIELDS: FieldDef[] = [
  { name: "estimateId", label: "Estimate ID", type: "string" },
  { name: "number", label: "Estimate #", type: "string" },
  { name: "status", label: "Status", type: "string", description: "pending, approved, rejected, canceled" },
  { name: "totalAmount", label: "Total", type: "money" },
  { name: "finalAmount", label: "Final amount", type: "money", description: "Valor final (com markup/desconto), quando existir" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "approvedAt", label: "Approved", type: "date", description: "Só para aprovados" },
  { name: "canceledAt", label: "Canceled", type: "date" },
  { name: "ageDays", label: "Age (days)", type: "number" },
  { name: "projectId", label: "Project ID", type: "string" },
  { name: "project", label: "Project", type: "string" },
  { name: "client", label: "Client", type: "string" },
  { name: "clientId", label: "Client ID", type: "string" },
];

const ESTIMATE_SELECT = {
  id: true,
  number: true,
  status: true,
  totalAmount: true,
  finalAmount: true,
  date_creation: true,
  approvedAt: true,
  canceledAt: true,
  projectId: true,
  project: { select: { location: true, client: { select: { id: true, name: true } } } },
} satisfies Prisma.EstimateSelect;

export const estimateEntity: EntityDef = {
  name: "estimate",
  label: "Estimates",
  description: "Estimates (orçamentos): uma linha por estimate, com status, valor, datas, projeto e cliente.",
  permissions: ["Estimates"],
  fields: ESTIMATE_FIELDS,
  maxRows: 3000,
  async loadBase(lc: LoadContext): Promise<Row[]> {
    const estimates = await prisma.estimate.findMany({
      where: { project: { company_id: lc.companyId, ...projectIdFilter(lc.ctx) } },
      orderBy: { date_creation: "desc" },
      take: 3000,
      select: ESTIMATE_SELECT,
    });
    const now = new Date();
    return estimates.map((estimate) => ({
      estimateId: estimate.id,
      number: estimate.number,
      status: estimate.status,
      totalAmount: num(estimate.totalAmount),
      finalAmount: estimate.finalAmount === null ? null : num(estimate.finalAmount),
      createdAt: isoDate(estimate.date_creation),
      approvedAt: estimate.status === "approved" ? isoDate(estimate.approvedAt) : null,
      canceledAt: isoDate(estimate.canceledAt),
      ageDays: daysSince(estimate.date_creation, now),
      projectId: estimate.projectId,
      project: estimate.project?.location ?? null,
      client: estimate.project?.client?.name ?? null,
      clientId: estimate.project?.client?.id ?? null,
    }));
  },
  async enumValues(lc) {
    const groups = await prisma.estimate.groupBy({ by: ["status"], where: { project: { company_id: lc.companyId, ...projectIdFilter(lc.ctx) } }, _count: { _all: true } });
    return { status: groups.map((group) => `${group.status} (${group._count._all})`) };
  },
};

/* ------------------------------------------------------------------ */
/* Change orders                                                       */
/* ------------------------------------------------------------------ */

const CHANGE_ORDER_FIELDS: FieldDef[] = [
  { name: "changeOrderId", label: "Change order ID", type: "string" },
  { name: "number", label: "CO #", type: "number" },
  { name: "totalAmount", label: "Amount", type: "money" },
  { name: "scope", label: "Scope of work", type: "string" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "estimateNumber", label: "Estimate #", type: "string" },
  { name: "estimateStatus", label: "Estimate status", type: "string", description: "Situação do estimate do change order (pending, approved...)" },
  { name: "projectId", label: "Project ID", type: "string" },
  { name: "project", label: "Project", type: "string" },
  { name: "client", label: "Client", type: "string" },
];

export const changeOrderEntity: EntityDef = {
  name: "change_order",
  label: "Change orders",
  description: "Change orders: uma linha por change order, com valor, escopo, estimate vinculado, projeto e cliente.",
  permissions: ["Projects", "Invoice"],
  fields: CHANGE_ORDER_FIELDS,
  maxRows: 3000,
  async loadBase(lc: LoadContext): Promise<Row[]> {
    const orders = await prisma.changeOrder.findMany({
      where: { project: { company_id: lc.companyId, ...projectIdFilter(lc.ctx) } },
      orderBy: { date_creation: "desc" },
      take: 3000,
      select: {
        id: true,
        number: true,
        total_amount: true,
        scope_of_work: true,
        date_creation: true,
        projectId: true,
        estimate: { select: { number: true, status: true } },
        project: { select: { location: true, client: { select: { name: true } } } },
      },
    });
    return orders.map((order) => ({
      changeOrderId: order.id,
      number: order.number,
      totalAmount: num(order.total_amount),
      scope: order.scope_of_work ?? null,
      createdAt: isoDate(order.date_creation),
      estimateNumber: order.estimate?.number ?? null,
      estimateStatus: order.estimate?.status ?? null,
      projectId: order.projectId ?? null,
      project: order.project?.location ?? null,
      client: order.project?.client?.name ?? null,
    }));
  },
};

/* ------------------------------------------------------------------ */
/* Cost entries (material / expense lines)                             */
/* ------------------------------------------------------------------ */

const COST_FIELDS: FieldDef[] = [
  { name: "costId", label: "Cost ID", type: "string" },
  { name: "description", label: "Description", type: "string", description: "Nome do material/despesa" },
  { name: "type", label: "Type", type: "string", description: "Debit (custo) ou Credit (estorno, entra negativo)" },
  { name: "unitPrice", label: "Unit price", type: "money" },
  { name: "quantity", label: "Qty", type: "number" },
  { name: "total", label: "Total", type: "money", description: "Preço x quantidade; Credit conta negativo (mesma regra do custo do projeto)" },
  { name: "costDate", label: "Date", type: "date" },
  { name: "projectId", label: "Project ID", type: "string" },
  { name: "project", label: "Project", type: "string" },
  { name: "client", label: "Client", type: "string" },
];

export const costEntryEntity: EntityDef = {
  name: "cost_entry",
  label: "Cost entries",
  description: "Lançamentos de custo de material/despesa dos projetos (uma linha por lançamento), para achar os maiores gastos, fornecedores/itens repetidos e custo por período.",
  permissions: ["Projects", "Invoice"],
  fields: COST_FIELDS,
  maxRows: 5000,
  async loadBase(lc: LoadContext): Promise<Row[]> {
    const costs = await prisma.costProject.findMany({
      where: { ServiceProject: { Project: { company_id: lc.companyId, ...projectIdFilter(lc.ctx) } } },
      orderBy: { date_creation: "desc" },
      take: 5000,
      select: {
        id: true,
        material_name: true,
        price: true,
        amout: true,
        transaction_type: true,
        cost_date: true,
        date_creation: true,
        ServiceProject: { select: { projectId: true, Project: { select: { location: true, client: { select: { name: true } } } } } },
      },
    });
    return costs.map((cost) => {
      const line = num(cost.price) * Number(cost.amout || 0);
      return {
        costId: cost.id,
        description: cost.material_name,
        type: cost.transaction_type ?? null,
        unitPrice: num(cost.price),
        quantity: Number(cost.amout || 0),
        total: cost.transaction_type === "Credit" ? -line : line,
        costDate: isoDate(cost.cost_date ?? cost.date_creation),
        projectId: cost.ServiceProject?.projectId ?? null,
        project: cost.ServiceProject?.Project?.location ?? null,
        client: cost.ServiceProject?.Project?.client?.name ?? null,
      };
    });
  },
};

/* ------------------------------------------------------------------ */
/* Clients                                                             */
/* ------------------------------------------------------------------ */

const CLIENT_FIELDS: FieldDef[] = [
  { name: "clientId", label: "Client ID", type: "string" },
  { name: "name", label: "Client", type: "string" },
  { name: "email", label: "Email", type: "string" },
  { name: "location", label: "City/State", type: "string" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "projectCount", label: "Projects", type: "number", description: "Projetos visíveis para o usuário" },
  { name: "activeProjectCount", label: "Active projects", type: "number" },
  { name: "soldTotal", label: "Sold total", type: "money", description: "Soma do vendido dos projetos visíveis" },
  // Camada de faturas (regra oficial de recebíveis).
  { name: "invoicedTotal", label: "Invoiced", type: "money", tier: "invoices", requires: ["Invoice"], description: "Faturado (sem void)" },
  { name: "outstandingTotal", label: "Outstanding", type: "money", tier: "invoices", requires: ["Invoice"], description: "Em aberto (open/draft/partial)" },
  { name: "overdueTotal", label: "Overdue", type: "money", tier: "invoices", requires: ["Invoice"], description: "Em aberto com vencimento passado" },
  { name: "overdueInvoices", label: "Overdue invoices", type: "number", tier: "invoices", requires: ["Invoice"] },
  { name: "maxDaysOverdue", label: "Max days overdue", type: "number", tier: "invoices", requires: ["Invoice"] },
];

export const clientEntity: EntityDef = {
  name: "client",
  label: "Clients",
  description: "Clientes, com projetos, vendido e (camada de faturas) faturado, em aberto e vencido. Uma linha por cliente.",
  permissions: ["Clients"],
  fields: CLIENT_FIELDS,
  maxRows: 3000,
  async loadBase(lc: LoadContext): Promise<Row[]> {
    const [clients, groups] = await Promise.all([
      prisma.client.findMany({ where: { company_id: lc.companyId }, orderBy: { date_creation: "desc" }, take: 3000, select: { id: true, name: true, email: true, city_and_state: true, date_creation: true } }),
      prisma.project.groupBy({ by: ["client_id", "status_project"], where: { company_id: lc.companyId, ...projectIdFilter(lc.ctx), client_id: { not: null } }, _count: { _all: true }, _sum: { price: true } }),
    ]);
    const stats = new Map<string, { projects: number; active: number; sold: number }>();
    for (const group of groups) {
      if (!group.client_id) continue;
      const current = stats.get(group.client_id) ?? { projects: 0, active: 0, sold: 0 };
      current.projects += group._count._all;
      if (ACTIVE.includes(group.status_project)) current.active += group._count._all;
      current.sold += num(group._sum.price);
      stats.set(group.client_id, current);
    }
    return clients.map((client) => {
      const stat = stats.get(client.id);
      return {
        clientId: client.id,
        name: client.name,
        email: client.email ?? null,
        location: client.city_and_state ?? null,
        createdAt: isoDate(client.date_creation),
        projectCount: stat?.projects ?? 0,
        activeProjectCount: stat?.active ?? 0,
        soldTotal: stat?.sold ?? 0,
      };
    });
  },
  enrich: {
    invoices: async (rows, lc) => {
      // Reaproveita a carga de faturas (mesma regra oficial e mesmo recorte de acesso).
      const invoices = await loadBaseCached(invoiceEntity, { ...lc, hints: [] });
      const byClient = new Map<string, { invoiced: number; outstanding: number; overdue: number; overdueCount: number; maxDays: number }>();
      for (const invoice of invoices) {
        const id = invoice.clientId;
        if (typeof id !== "string") continue;
        const current = byClient.get(id) ?? { invoiced: 0, outstanding: 0, overdue: 0, overdueCount: 0, maxDays: 0 };
        if (invoice.countsAsInvoiced === true) current.invoiced += num(invoice.totalAmount);
        current.outstanding += num(invoice.outstanding);
        if (invoice.isOverdue === true) {
          current.overdue += num(invoice.outstanding);
          current.overdueCount += 1;
          current.maxDays = Math.max(current.maxDays, num(invoice.daysOverdue));
        }
        byClient.set(id, current);
      }
      for (const row of rows) {
        const stat = byClient.get(String(row.clientId));
        row.invoicedTotal = stat?.invoiced ?? 0;
        row.outstandingTotal = stat?.outstanding ?? 0;
        row.overdueTotal = stat?.overdue ?? 0;
        row.overdueInvoices = stat?.overdueCount ?? 0;
        row.maxDaysOverdue = stat && stat.overdueCount ? stat.maxDays : null;
      }
    },
  },
};

/* ------------------------------------------------------------------ */
/* Accounts payable (mesmo recorte do assistente: só Owner/Administrator/Master)  */
/* ------------------------------------------------------------------ */

const OWNER_OFFICES = new Set(["owner", "administrator", "master"]);

const PAYABLE_FIELDS: FieldDef[] = [
  { name: "payableId", label: "ID", type: "string" },
  { name: "name", label: "Name", type: "string" },
  { name: "description", label: "Description", type: "string" },
  { name: "amount", label: "Amount", type: "money" },
  { name: "isPaid", label: "Paid", type: "boolean" },
  { name: "paidAt", label: "Paid on", type: "date" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "ageDays", label: "Age (days)", type: "number", description: "Dias desde a criação; a tela não guarda vencimento" },
];

export const payableEntity: EntityDef = {
  name: "account_payable",
  label: "Accounts payable",
  description: "Contas a pagar (uma linha por conta). A tela não guarda data de vencimento, só valor e data de pagamento.",
  permissions: [],
  extraAccess: (ctx) => OWNER_OFFICES.has(String(ctx.officeName ?? "").trim().toLowerCase()),
  fields: PAYABLE_FIELDS,
  maxRows: 3000,
  async loadBase(lc: LoadContext): Promise<Row[]> {
    const payables = await prisma.accountPayable.findMany({ where: { companyId: lc.companyId }, orderBy: { createdAt: "desc" }, take: 3000, select: { id: true, name: true, description: true, amount: true, paidAt: true, createdAt: true } });
    const now = new Date();
    return payables.map((payable) => ({
      payableId: payable.id,
      name: payable.name,
      description: payable.description,
      amount: num(payable.amount),
      isPaid: payable.paidAt !== null,
      paidAt: isoDate(payable.paidAt),
      createdAt: isoDate(payable.createdAt),
      ageDays: daysSince(payable.createdAt, now),
    }));
  },
};
