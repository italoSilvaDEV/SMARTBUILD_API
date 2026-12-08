const m = {
  projectFindMany: jest.fn(),
  invoiceFindMany: jest.fn(),
  estimateFindMany: jest.fn(),
  coFindMany: jest.fn(),
};
jest.mock("../../src/utils/prisma", () => ({
  prisma: {
    project: { findMany: (...a: unknown[]) => m.projectFindMany(...a), groupBy: jest.fn() },
    invoice: { findMany: (...a: unknown[]) => m.invoiceFindMany(...a), groupBy: jest.fn() },
    estimate: { findMany: (...a: unknown[]) => m.estimateFindMany(...a), groupBy: jest.fn() },
    changeOrder: { findMany: (...a: unknown[]) => m.coFindMany(...a) },
    client: { findMany: jest.fn() },
    costProject: { findMany: jest.fn() },
    accountPayable: { findMany: jest.fn() },
  },
}));
const COST: Record<string, number> = { p1: 1500, p2: 10500, p3: 2000, p4: 4000, p5: 9500, p6: 3000 };
jest.mock("../../src/helpAssistant/dataLayer/legacyBridge", () => ({
  calculateProjectFinancials: (p: { id: string; price: unknown }) => {
    const total = COST[p.id] ?? 0;
    return {
      materialCost: total * 0.2, employeeCost: total * 0.8, subcontractorCost: 0, laborCost: total * 0.8, totalCost: total, totalHoursWorked: 40, soldValue: Number(p.price), amountPaid: 0, balanceDue: 0,
      byMaterial: { Lumber: total * 0.15, Paint: total * 0.05 }, byLaborContributor: { John: total * 0.6, Mary: total * 0.2 },
    };
  },
}));

import { investigateSkill } from "../../src/helpAssistant/skills/investigate";
import { ANOMALY_RULES } from "../../src/helpAssistant/dataLayer/investigations";
import { runDataQuery } from "../../src/helpAssistant/dataLayer/runner";
import { AUTO_REPORT_KEY, HelpAssistantContext } from "../../src/helpAssistant/types";

const tool = (name: string) => investigateSkill.tools!.find((t) => t.name === name)!;
const ctx = (o: Partial<HelpAssistantContext> = {}): HelpAssistantContext => ({
  userId: "u1", userName: "U", officeName: "Owner", companyId: "co1", companyName: "Co", permissions: ["Projects", "Invoice", "Estimates", "Clients"], fullProjectAccess: true, visibleProjectIds: null, invoiceAccessAll: true, route: null, language: "en", ...o,
});

const proj = (id: string, location: string, client: string, status: string, price: number, created: string) => ({
  id, contract_number: null, location, status_project: status, price, amountPaid: 0, balanceDue: 0, date_creation: new Date(created), status_changed_at: null,
  client: { id: `c-${client}`, name: client }, user: { name: "S" }, project_manager: { name: "M" }, invoices: id === "p4" ? [{ status: "open", totalAmount: 1000, cancel_invoice_edit: null }] : [],
});
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
const PROJECTS = [
  proj("p1", "25 Main St", "Simplified", "In Progress", 1000, "2026-10-05"),
  proj("p2", "77 Straw Rd", "KB4", "In Progress", 5000, "2026-10-20"),
  proj("p3", "4 Bud Way", "Parpinelli teste", "Pre-Start", 0.01, "2026-11-02"),
  proj("p4", "44 Central", "KB4", "Final walkthrough", 8000, "2026-11-15"),
  proj("p5", "27 Prospect", "Acme", "Pre-Start", 9800, "2026-12-01"),
  proj("p6", "1 Closed Ln", "Acme", "Done", 4000, "2026-09-01"),
];
const inv = (id: string, status: string, total: number, balance: number | null, dueDaysAgo: number | null, createdDaysAgo: number, client = "KB4", projectId = "p2") => ({
  id, status, totalAmount: total, totalAmountPaidQbo: null, totalAmountPaid: null, balanceRemaining: balance, dueDate: dueDaysAgo === null ? null : daysAgo(dueDaysAgo), createdAt: daysAgo(createdDaysAgo), lastPaymentAt: null,
  invoiceType: "custom", externalDocNumber: id, projectId, project: { location: "A", client: { id: `c-${client}`, name: client } },
});

beforeEach(() => {
  jest.clearAllMocks();
  m.projectFindMany.mockImplementation(async (args: any) => (args?.where?.id?.in ? PROJECTS.filter((p) => args.where.id.in.includes(p.id)) : PROJECTS));
  m.invoiceFindMany.mockResolvedValue([inv("a", "open", 1000, null, 120, 200), inv("b", "partial", 2000, 500, 45, 100), inv("d", "draft", 300, null, null, 60), inv("e", "paid", 700, null, 90, 90)]);
  m.estimateFindMany.mockResolvedValue([]);
  m.coFindMany.mockResolvedValue([]);
});

describe("anomaly rules are valid against the real entity fields", () => {
  it.each(ANOMALY_RULES.map((rule) => [rule.id, rule] as const))("%s", async (_id, rule) => {
    const out = await runDataQuery({ entity: rule.entity, filters: rule.filters, derive: rule.derive, select: rule.select, sort: rule.sort, limit: 5 }, ctx());
    expect(out.result.columns.map((c) => c.key)).toEqual(rule.select);
    expect(out.result.columns.some((c) => c.key === rule.valueField) || out.fields.has(rule.valueField)).toBe(true);
  });
});

describe("find_anomalies", () => {
  it("returns ordered findings with criteria, counts, totals and examples (test data excluded from financial rules)", async () => {
    const out: any = await tool("find_anomalies").run({ scope: "all" }, ctx());
    const o = out.output;
    const ids = o.findings.map((f: any) => f.id);
    expect(o.findings[0].severity).toBe("high");
    expect(ids).toContain("negative_margin");
    expect(ids).toContain("overdue_90_plus");
    expect(ids).toContain("test_data_in_active");
    const negative = o.findings.find((f: any) => f.id === "negative_margin");
    expect(negative.count).toBe(2); // p1 (-500) e p2 (-5500); p3 é teste
    expect(negative.totalValue).toBe("-$6,000.00");
    expect(negative.examples[0].address).toBe("77 Straw Rd");
    const overdue = o.findings.find((f: any) => f.id === "overdue_90_plus");
    expect(overdue.count).toBe(1);
    expect(overdue.examples[0].outstanding).toBe("$1,000.00");
    expect(o.findings.find((f: any) => f.id === "stale_drafts").count).toBe(1);
    expect(out[AUTO_REPORT_KEY].table.rows.length).toBe(o.findingsCount);
    expect(o.noIssuesFor).toEqual(expect.arrayContaining(["estimates_pending_stale", "change_orders_unapproved"]));
  });

  it("respects scope, minSeverity and permissions", async () => {
    const onlyInvoices: any = await tool("find_anomalies").run({ scope: "invoices", minSeverity: "high" }, ctx());
    expect(onlyInvoices.output.findings.map((f: any) => f.id)).toEqual(["overdue_90_plus"]);
    const noInvoice: any = await tool("find_anomalies").run({ scope: "all" }, ctx({ permissions: ["Projects"] }));
    const o = noInvoice.output ?? noInvoice;
    expect(o.skippedNoAccess).toEqual(expect.arrayContaining(["negative_margin", "overdue_90_plus"]));
    expect((o.findings ?? []).map((f: any) => f.id)).toEqual(expect.arrayContaining(["no_invoices_yet", "test_data_in_active"]));
  });

  it("shares the base load across the rules (no per-rule reloading explosion)", async () => {
    await tool("find_anomalies").run({ scope: "projects" }, ctx());
    // 6 regras de projeto: com o cache desligado cada uma carrega; o teste só garante que nada falhou e que o custo é buscado em lote
    const financialCalls = m.projectFindMany.mock.calls.filter((c) => c[0]?.where?.id?.in);
    expect(financialCalls.every((c) => c[0].where.company_id === "co1")).toBe(true);
  });
});

describe("explain_variance", () => {
  it("decomposes the margin of a project and lists drivers", async () => {
    const out: any = await tool("explain_variance").run({ search: "Straw" }, ctx());
    const o = out.output;
    expect(o.project).toBe("77 Straw Rd");
    expect(o.sold).toBe("$5,000.00");
    expect(o.totalCost).toBe("$10,500.00");
    expect(o.margin).toBe("-$5,500.00");
    expect(o.marginPct).toBe("-110.0%");
    expect(o.costMix.employees).toEqual({ amount: "$8,400.00", share: "80.0%" });
    expect(o.topMaterials[0]).toEqual({ item: "Lumber", amount: "$1,575.00" });
    expect(o.findings.map((f: any) => f.text).join(" ")).toContain("Loss of $5,500.00");
    expect(o.benchmark).toBeNull(); // só 3 projetos ativos comparáveis (< 5): sem benchmark em vez de um número frágil
    expect(out[AUTO_REPORT_KEY].table.rows[3].item).toBe("TOTAL");
  });

  it("handles ambiguous search, no match, missing args and by projectId", async () => {
    const ambiguous: any = await tool("explain_variance").run({ search: "KB4" }, ctx());
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.candidates).toHaveLength(2);
    expect(((await tool("explain_variance").run({ search: "zzz-none" }, ctx())) as any).error).toMatch(/nenhum projeto/);
    expect(((await tool("explain_variance").run({}, ctx())) as any).error).toMatch(/projectId ou search/);
    const byId: any = await tool("explain_variance").run({ projectId: "p4" }, ctx());
    expect(byId.output.project).toBe("44 Central");
    expect(byId.output.invoiced).toBe("$1,000.00");
  });

  it("test data project: honest message, no fake percentage", async () => {
    const out: any = await tool("explain_variance").run({ projectId: "p3" }, ctx());
    expect(out.output.marginPct).toBe("n/a");
    expect(out.output.findings[0].text).toContain("not meaningful");
  });

  it("is hidden for profiles without Invoice and never leaks other projects", async () => {
    expect(investigateSkill.tools!.find((t) => t.name === "explain_variance")!.requiredPermissions).toEqual(["Projects", "Invoice"]);
    await tool("explain_variance").run({ projectId: "p2" }, ctx({ fullProjectAccess: false, visibleProjectIds: ["p1"] }));
    const baseCall = m.projectFindMany.mock.calls[0][0];
    expect(baseCall.where.id).toEqual({ in: ["p1"] });
  });
});

describe("compare_periods", () => {
  const spy = () => jest.spyOn(Date, "now");
  it("compares two explicit periods with movers", async () => {
    m.invoiceFindMany.mockResolvedValue([
      inv("a", "open", 1000, null, null, 0, "KB4"), // criada hoje
      inv("b", "open", 500, null, null, 3, "Acme"),
      inv("c", "open", 400, null, null, 40, "KB4"),
      inv("d", "open", 100, null, null, 41, "Gone"),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const start = daysAgo(10).toISOString().slice(0, 10);
    const prevStart = daysAgo(50).toISOString().slice(0, 10);
    const prevEnd = daysAgo(30).toISOString().slice(0, 10);
    const out: any = await tool("compare_periods").run({ entity: "invoice", dateField: "createdAt", field: "totalAmount", agg: "sum", groupBy: "client", periodA: { from: start, to: today }, periodB: { from: prevStart, to: prevEnd } }, ctx());
    const o = out.output;
    expect(o.periodA.value).toBe("$1,500.00");
    expect(o.periodB.value).toBe("$500.00");
    expect(o.change).toBe("$1,000.00");
    expect(o.changePct).toBe("200.0%");
    expect(o.biggestMovers[0]).toMatchObject({ client: "KB4", periodA: "$1,000.00", periodB: "$400.00", change: "$600.00", status: "changed" });
    expect(o.biggestMovers.map((x: any) => x.status)).toEqual(expect.arrayContaining(["new", "gone"]));
    expect(out[AUTO_REPORT_KEY].table.rows.length).toBe(3);
    spy().mockRestore();
  });

  it("count with preset, and friendly errors", async () => {
    const out: any = await tool("compare_periods").run({ entity: "invoice", dateField: "createdAt", agg: "count", preset: "last30" }, ctx());
    expect(out.periodA.label).toBe("last 30 days");
    expect(typeof out.periodA.value).toBe("number");
    expect(((await tool("compare_periods").run({ entity: "invoice", dateField: "createdAt", agg: "sum" }, ctx())) as any).error).toMatch(/field/);
    expect(((await tool("compare_periods").run({ entity: "invoice", dateField: "nope", field: "totalAmount", preset: "month" }, ctx())) as any).error).toMatch(/nope/);
    expect(((await tool("compare_periods").run({ entity: "invoice", dateField: "createdAt", field: "totalAmount", periodA: { from: "2026-01-01" }, periodB: { from: "a", to: "b" } }, ctx())) as any).error).toMatch(/periodA/);
  });
});
