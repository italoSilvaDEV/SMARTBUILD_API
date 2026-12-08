import { Prisma } from "@prisma/client";
import { prisma } from "../../../utils/prisma";
import { PENDING_INVOICE_STATUSES } from "../../../utils/invoiceListFilters";
import { invoiceScope } from "../../projectScope";
import { Condition, FieldDef, Row } from "../queryEngine";
import { EntityDef, LoadContext } from "./types";
import { daysSince, isoDate, num } from "./projects";

const PENDING = [...PENDING_INVOICE_STATUSES] as string[];
const NOT_SUPERSEDED: Prisma.InvoiceWhereInput = { OR: [{ cancel_invoice_edit: false }, { cancel_invoice_edit: null }] };
export const INVOICE_ENTITY_MAX_ROWS = 5000;

export const INVOICE_FIELDS: FieldDef[] = [
  { name: "invoiceId", label: "Invoice ID", type: "string" },
  { name: "docNumber", label: "Doc #", type: "string" },
  { name: "status", label: "Status", type: "string", description: "draft, open, partial, paid, void, uncollectible" },
  { name: "totalAmount", label: "Total", type: "money" },
  { name: "outstanding", label: "Outstanding", type: "money", description: "Saldo em aberto (só faturas pendentes: open/draft/partial); 0 nas demais" },
  { name: "paidAmount", label: "Paid", type: "money" },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "ageDays", label: "Age (days)", type: "number", description: "Dias desde a criação" },
  { name: "dueDate", label: "Due date", type: "date" },
  { name: "lastPaymentAt", label: "Last payment", type: "date" },
  { name: "isPending", label: "Pending", type: "boolean", description: "open, draft ou partial" },
  { name: "isOverdue", label: "Overdue", type: "boolean", description: "pendente com vencimento passado" },
  { name: "daysOverdue", label: "Days overdue", type: "number", description: "Só para vencidas; vazio nas demais" },
  { name: "agingBucket", label: "Aging", type: "string", description: "current, 1-30, 31-60, 61-90, 90+ (só pendentes)" },
  { name: "countsAsInvoiced", label: "Counts as invoiced", type: "boolean", description: "false para void" },
  { name: "invoiceType", label: "Type", type: "string" },
  { name: "projectId", label: "Project ID", type: "string" },
  { name: "project", label: "Project", type: "string" },
  { name: "client", label: "Client", type: "string" },
  { name: "clientId", label: "Client ID", type: "string" },
];

const INVOICE_SELECT = {
  id: true,
  status: true,
  totalAmount: true,
  totalAmountPaidQbo: true,
  totalAmountPaid: true,
  balanceRemaining: true,
  dueDate: true,
  createdAt: true,
  lastPaymentAt: true,
  invoiceType: true,
  externalDocNumber: true,
  projectId: true,
  project: { select: { location: true, client: { select: { id: true, name: true } } } },
} satisfies Prisma.InvoiceSelect;

type InvoiceRecord = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_SELECT }>;

export function agingBucket(daysOver: number | null): string {
  if (daysOver === null || daysOver <= 0) return "current";
  if (daysOver <= 30) return "1-30";
  if (daysOver <= 60) return "31-60";
  if (daysOver <= 90) return "61-90";
  return "90+";
}

export function invoiceRow(invoice: InvoiceRecord, now = new Date()): Row {
  const pending = PENDING.includes(invoice.status);
  const total = num(invoice.totalAmount);
  const outstanding = pending ? (invoice.balanceRemaining !== null && invoice.balanceRemaining !== undefined ? num(invoice.balanceRemaining) : total) : 0;
  const overdueDays = pending && invoice.dueDate && invoice.dueDate < now ? daysSince(invoice.dueDate, now) : null;
  const paid = invoice.status === "paid" ? total : invoice.totalAmountPaidQbo !== null && invoice.totalAmountPaidQbo !== undefined ? num(invoice.totalAmountPaidQbo) : Math.max(total - outstanding, 0) * (pending ? 1 : 0);
  return {
    invoiceId: invoice.id,
    docNumber: invoice.externalDocNumber ?? null,
    status: invoice.status,
    totalAmount: total,
    outstanding,
    paidAmount: paid,
    createdAt: isoDate(invoice.createdAt),
    ageDays: daysSince(invoice.createdAt, now),
    dueDate: isoDate(invoice.dueDate),
    lastPaymentAt: isoDate(invoice.lastPaymentAt),
    isPending: pending,
    isOverdue: overdueDays !== null && overdueDays > 0,
    daysOverdue: overdueDays !== null && overdueDays > 0 ? overdueDays : null,
    agingBucket: pending ? agingBucket(overdueDays) : null,
    countsAsInvoiced: invoice.status !== "void",
    invoiceType: invoice.invoiceType ?? null,
    projectId: invoice.projectId,
    project: invoice.project?.location ?? null,
    client: invoice.project?.client?.name ?? null,
    clientId: invoice.project?.client?.id ?? null,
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
  const invoices = await prisma.invoice.findMany({
    where: { companyId: lc.companyId, AND: [NOT_SUPERSEDED, invoiceScope(lc.ctx)], ...(statuses ? { status: { in: statuses } } : {}) },
    orderBy: { createdAt: "desc" },
    take: INVOICE_ENTITY_MAX_ROWS,
    select: INVOICE_SELECT,
  });
  const now = new Date();
  return invoices.map((invoice) => invoiceRow(invoice, now));
}

export const invoiceEntity: EntityDef = {
  name: "invoice",
  label: "Invoices",
  description: "Faturas (uma linha por fatura) com a regra oficial: pendente = open/draft/partial pelo saldo restante; void não conta; faturas substituídas por edição são ignoradas.",
  permissions: ["Invoice"],
  fields: INVOICE_FIELDS,
  maxRows: INVOICE_ENTITY_MAX_ROWS,
  loadBase,
  notes(matched) {
    const voids = matched.filter((row) => row.status === "void").length;
    return voids ? [`${voids} matched invoices are void (canceled): they do not count as invoiced or outstanding; filter countsAsInvoiced = true to exclude them.`] : [];
  },
  async enumValues(lc) {
    const groups = await prisma.invoice.groupBy({ by: ["status"], where: { companyId: lc.companyId, AND: [NOT_SUPERSEDED, invoiceScope(lc.ctx)] }, _count: { _all: true } });
    return { status: groups.map((group) => `${group.status} (${group._count._all})`) };
  },
};
