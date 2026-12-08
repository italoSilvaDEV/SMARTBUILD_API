const m = {
  estimateFindMany: jest.fn(),
  estimateGroupBy: jest.fn(),
  coFindMany: jest.fn(),
  costFindMany: jest.fn(),
  clientFindMany: jest.fn(),
  projectGroupBy: jest.fn(),
  invoiceFindMany: jest.fn(),
  payableFindMany: jest.fn(),
};
jest.mock("../../src/utils/prisma", () => ({
  prisma: {
    estimate: { findMany: (...a: unknown[]) => m.estimateFindMany(...a), groupBy: (...a: unknown[]) => m.estimateGroupBy(...a) },
    changeOrder: { findMany: (...a: unknown[]) => m.coFindMany(...a) },
    costProject: { findMany: (...a: unknown[]) => m.costFindMany(...a) },
    client: { findMany: (...a: unknown[]) => m.clientFindMany(...a) },
    project: { groupBy: (...a: unknown[]) => m.projectGroupBy(...a), findMany: jest.fn() },
    invoice: { findMany: (...a: unknown[]) => m.invoiceFindMany(...a), groupBy: jest.fn() },
    accountPayable: { findMany: (...a: unknown[]) => m.payableFindMany(...a) },
  },
}));
jest.mock("../../src/helpAssistant/dataLayer/legacyBridge", () => ({ calculateProjectFinancials: jest.fn() }));

import { runDataQuery } from "../../src/helpAssistant/dataLayer/runner";
import { HelpAssistantContext } from "../../src/helpAssistant/types";

const ctx = (o: Partial<HelpAssistantContext> = {}): HelpAssistantContext => ({
  userId: "u1", userName: "U", officeName: "Owner", companyId: "co1", companyName: "Co",
  permissions: ["Projects", "Invoice", "Clients", "Estimates"], fullProjectAccess: true, visibleProjectIds: null, invoiceAccessAll: true, route: null, language: "en", ...o,
});

beforeEach(() => jest.clearAllMocks());

const past = (days: number) => new Date(Date.now() - days * 86_400_000);

describe("estimate", () => {
  it("lists estimates scoped by company and visible projects; approvedAt only for approved", async () => {
    m.estimateFindMany.mockResolvedValue([
      { id: "e1", number: "1001", status: "approved", totalAmount: 5000, finalAmount: null, date_creation: new Date("2026-10-01"), approvedAt: new Date("2026-10-05"), canceledAt: null, projectId: "p1", project: { location: "A", client: { id: "c1", name: "KB4" } } },
      { id: "e2", number: "1002", status: "pending", totalAmount: 7000, finalAmount: 6500, date_creation: new Date("2026-11-01"), approvedAt: new Date("2026-11-01"), canceledAt: null, projectId: "p2", project: { location: "B", client: { id: "c2", name: "Acme" } } },
    ]);
    const out = await runDataQuery({ entity: "estimate", filters: [{ field: "status", op: "eq", value: "pending" }], select: ["number", "totalAmount", "approvedAt"] }, ctx({ fullProjectAccess: false, visibleProjectIds: ["p2"] }));
    expect(out.result.rows).toEqual([{ number: "1002", totalAmount: 7000, approvedAt: null }]);
    const where = m.estimateFindMany.mock.calls[0][0].where;
    expect(where.project.company_id).toBe("co1");
    expect(where.project.id).toEqual({ in: ["p2"] });
  });
  it("needs the Estimates permission", async () => {
    await expect(runDataQuery({ entity: "estimate" }, ctx({ permissions: ["Projects"] }))).rejects.toThrow(/acesso/);
  });
});

describe("cost_entry", () => {
  it("credits count negative and aggregates by material", async () => {
    m.costFindMany.mockResolvedValue([
      { id: "c1", material_name: "Lumber", price: 10, amout: 5, transaction_type: "Debit", cost_date: new Date("2026-11-02"), date_creation: new Date("2026-11-03"), ServiceProject: { projectId: "p1", Project: { location: "A", client: { name: "KB4" } } } },
      { id: "c2", material_name: "Lumber", price: 10, amout: 1, transaction_type: "Credit", cost_date: null, date_creation: new Date("2026-11-04"), ServiceProject: { projectId: "p1", Project: { location: "A", client: { name: "KB4" } } } },
      { id: "c3", material_name: "Paint", price: 20, amout: 2, transaction_type: "Debit", cost_date: new Date("2026-12-01"), date_creation: new Date("2026-12-01"), ServiceProject: null },
    ]);
    const out = await runDataQuery({ entity: "cost_entry", groupBy: ["description"], aggregates: [{ fn: "sum", field: "total", as: "spent" }], sort: [{ field: "spent", dir: "desc" }] }, ctx());
    expect(Object.fromEntries(out.result.rows.map((r) => [r.description, r.spent]))).toEqual({ Lumber: 40, Paint: 40 }); // 50 - 10 estorno
  });
});

describe("client", () => {
  const clients = [
    { id: "c1", name: "KB4", email: null, city_and_state: "NH", date_creation: new Date("2026-01-01") },
    { id: "c2", name: "Acme", email: null, city_and_state: null, date_creation: new Date("2026-02-01") },
  ];
  beforeEach(() => {
    m.clientFindMany.mockResolvedValue(clients);
    m.projectGroupBy.mockResolvedValue([
      { client_id: "c1", status_project: "In Progress", _count: { _all: 2 }, _sum: { price: 10000 } },
      { client_id: "c1", status_project: "Done", _count: { _all: 1 }, _sum: { price: 3000 } },
      { client_id: "c2", status_project: "Done", _count: { _all: 1 }, _sum: { price: 500 } },
    ]);
  });

  it("base stats without touching invoices", async () => {
    const out = await runDataQuery({ entity: "client", select: ["name", "projectCount", "activeProjectCount", "soldTotal"], sort: [{ field: "soldTotal", dir: "desc" }] }, ctx());
    expect(out.result.rows[0]).toEqual({ name: "KB4", projectCount: 3, activeProjectCount: 2, soldTotal: 13000 });
    expect(m.invoiceFindMany).not.toHaveBeenCalled();
  });

  it("invoice tier: overdue and outstanding per client with the official rules", async () => {
    const inv = (id: string, status: string, total: number, balance: number | null, due: Date | null, clientId: string) => ({
      id, status, totalAmount: total, totalAmountPaidQbo: null, totalAmountPaid: null, balanceRemaining: balance, dueDate: due, createdAt: new Date("2026-09-01"), lastPaymentAt: null,
      invoiceType: "custom", externalDocNumber: id, projectId: "p1", project: { location: "A", client: { id: clientId, name: clientId } },
    });
    m.invoiceFindMany.mockResolvedValue([
      inv("a", "open", 1000, null, past(45), "c1"),
      inv("b", "partial", 2000, 500, past(10), "c1"),
      inv("c", "void", 900, null, past(90), "c1"),
      inv("d", "paid", 700, null, past(90), "c2"),
    ]);
    const out = await runDataQuery({ entity: "client", filters: [{ field: "overdueTotal", op: "gt", value: 0 }], select: ["name", "invoicedTotal", "outstandingTotal", "overdueTotal", "overdueInvoices", "maxDaysOverdue"] }, ctx());
    expect(out.result.rows).toEqual([{ name: "KB4", invoicedTotal: 3000, outstandingTotal: 1500, overdueTotal: 1500, overdueInvoices: 2, maxDaysOverdue: 45 }]);
  });

  it("invoice fields require the Invoice permission", async () => {
    await expect(runDataQuery({ entity: "client", select: ["name", "overdueTotal"] }, ctx({ permissions: ["Clients"] }))).rejects.toThrow(/overdueTotal/);
  });
});

describe("account_payable", () => {
  it("is only for owner-level offices", async () => {
    await expect(runDataQuery({ entity: "account_payable" }, ctx({ officeName: "Seller" }))).rejects.toThrow(/acesso/);
    m.payableFindMany.mockResolvedValue([{ id: "x", name: "Rent", description: "", amount: 100, paidAt: null, createdAt: past(10) }]);
    const out = await runDataQuery({ entity: "account_payable", filters: [{ field: "isPaid", op: "eq", value: false }], select: ["name", "amount"] }, ctx({ officeName: "Administrator", permissions: [] }));
    expect(out.result.rows).toEqual([{ name: "Rent", amount: 100 }]);
  });
});
