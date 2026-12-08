const projectFindMany = jest.fn();
const invoiceFindMany = jest.fn();
const projectGroupBy = jest.fn();
const invoiceGroupBy = jest.fn();

jest.mock("../../src/utils/prisma", () => ({
  prisma: {
    project: { findMany: (...a: unknown[]) => projectFindMany(...a), groupBy: (...a: unknown[]) => projectGroupBy(...a) },
    invoice: { findMany: (...a: unknown[]) => invoiceFindMany(...a), groupBy: (...a: unknown[]) => invoiceGroupBy(...a) },
  },
}));

// Cálculo oficial simulado: custo conhecido por projeto.
const COSTS: Record<string, number> = { p1: 1500, p2: 10500, p3: 2000, p4: 4000, p5: 3000, p6: 1000 };
jest.mock("../../src/helpAssistant/dataLayer/legacyBridge", () => ({
  calculateProjectFinancials: (project: { id: string; price: unknown }) => {
    const total = COSTS[project.id] ?? 0;
    return { materialCost: total / 2, employeeCost: total / 2, subcontractorCost: 0, laborCost: total / 2, totalCost: total, totalHoursWorked: 10, soldValue: Number(project.price), amountPaid: 0, balanceDue: 0, byMaterial: {}, byLaborContributor: {} };
  },
}));

import { queryDataSkill } from "../../src/helpAssistant/skills/queryData";
import { runDataQuery } from "../../src/helpAssistant/dataLayer/runner";
import { QueryError } from "../../src/helpAssistant/dataLayer/queryEngine";
import { AUTO_REPORT_KEY, HelpAssistantContext } from "../../src/helpAssistant/types";

const proj = (id: string, location: string, client: string, status: string, price: number, created: string, extra: Record<string, unknown> = {}) => ({
  id,
  contract_number: null,
  location,
  status_project: status,
  price,
  amountPaid: 0,
  balanceDue: 0,
  date_creation: new Date(created),
  status_changed_at: null,
  client: { id: `c-${client}`, name: client },
  user: { name: "Seller" },
  project_manager: { name: "Manager" },
  invoices: [],
  ...extra,
});

const PROJECTS = [
  proj("p1", "25 Main St", "Simplified", "In Progress", 1000, "2026-10-05"),
  proj("p2", "77 Straw Rd", "Growth Cap teste", "In Progress", 5000, "2026-10-20"),
  proj("p3", "4 Bud Way", "Parpinelli", "Pre-Start", 0.01, "2026-11-02"),
  proj("p4", "44 Central", "KB4", "Final walkthrough", 8000, "2026-11-15"),
  proj("p5", "27 Prospect", "KB4", "Pre-Start", 9000, "2026-12-01"),
  proj("p6", "1 Closed Ln", "Acme", "Done", 4000, "2026-09-01"),
];

const ctx = (overrides: Partial<HelpAssistantContext> = {}): HelpAssistantContext => ({
  userId: "u1",
  userName: "User",
  officeName: "Owner",
  companyId: "co1",
  companyName: "Co",
  permissions: ["Projects", "Invoice"],
  fullProjectAccess: true,
  visibleProjectIds: null,
  invoiceAccessAll: true,
  route: null,
  language: "en",
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  projectFindMany.mockImplementation(async (args: any) => {
    if (args?.where?.id?.in) return PROJECTS.filter((p) => args.where.id.in.includes(p.id));
    const statuses: string[] | undefined = args?.where?.status_project?.in;
    return statuses ? PROJECTS.filter((p) => statuses.includes(p.status_project)) : PROJECTS;
  });
  projectGroupBy.mockResolvedValue([{ status_project: "In Progress", _count: { _all: 2 } }]);
});

const ACTIVE = ["Pre-Start", "In Progress", "Final walkthrough"];

describe("project queries (the 'lower margin' scenario)", () => {
  it("lower margin = ascending order; n/a margin projects excluded from % comparison", async () => {
    const out = await runDataQuery(
      {
        entity: "project",
        filters: [{ field: "status", op: "in", value: ACTIVE }, { field: "marginPct", op: "notNull" }],
        select: ["address", "client", "soldValue", "margin", "marginPct"],
        sort: [{ field: "marginPct", dir: "asc" }],
        limit: 3,
      },
      ctx()
    );
    expect(out.result.rows.map((r) => r.address)).toEqual(["77 Straw Rd", "25 Main St", "44 Central"]);
    expect(out.result.matched).toBe(4); // p3 (sold 0.01) fora
    expect(out.result.rows[0].marginPct).toBe(-110);
    expect(out.appliedFilters.join(" ")).toContain("Status in [Pre-Start, In Progress, Final walkthrough]");
  });

  it("only negative = margin < 0 (different request)", async () => {
    const out = await runDataQuery({ entity: "project", filters: [{ field: "status", op: "in", value: ACTIVE }, { field: "margin", op: "lt", value: 0 }], select: ["address", "margin"], sort: [{ field: "margin", dir: "asc" }] }, ctx());
    expect(out.result.rows.map((r) => r.address)).toEqual(["77 Straw Rd", "4 Bud Way", "25 Main St"]);
  });

  it("flags test data and n/a margins in notes", async () => {
    const out = await runDataQuery({ entity: "project", filters: [{ field: "status", op: "in", value: ACTIVE }], select: ["address", "marginPct"] }, ctx());
    const joined = out.notes.join(" ");
    expect(joined).toContain("test/demo data");
    expect(joined).toContain("no comparable margin");
    const real = await runDataQuery({ entity: "project", filters: [{ field: "isLikelyTest", op: "eq", value: false }], select: ["address"] }, ctx());
    expect(real.result.rows.map((r) => r.address)).toEqual(["25 Main St", "44 Central", "27 Prospect", "1 Closed Ln"]);
  });

  it("groups margin by client with weighted ratio", async () => {
    const out = await runDataQuery(
      { entity: "project", filters: [{ field: "isLikelyTest", op: "eq", value: false }], groupBy: ["client"], aggregates: [{ fn: "count" }, { fn: "sum", field: "margin", as: "margin" }, { fn: "ratio", field: "margin", by: "soldValue", as: "pct" }], sort: [{ field: "margin", dir: "asc" }] },
      ctx()
    );
    const kb4 = out.result.rows.find((r) => r.client === "KB4")!;
    expect(kb4.count).toBe(2);
    expect(kb4.margin).toBe(4000 + 6000);
    expect(kb4.pct).toBe(Math.round((10000 / 17000) * 10000) / 100);
  });
});

describe("loading strategy", () => {
  it("does not load financials when only base fields are used", async () => {
    await runDataQuery({ entity: "project", filters: [{ field: "status", op: "eq", value: "In Progress" }], select: ["address", "soldValue"] }, ctx());
    expect(projectFindMany).toHaveBeenCalledTimes(1);
  });

  it("pushes status to the database and loads financials only for survivors of base filters", async () => {
    await runDataQuery({ entity: "project", filters: [{ field: "status", op: "eq", value: "Pre-Start" }, { field: "margin", op: "lt", value: 99999 }], select: ["address", "margin"] }, ctx());
    const baseCall = projectFindMany.mock.calls[0][0];
    expect(baseCall.where.status_project).toEqual({ in: ["Pre-Start"] });
    const financialCall = projectFindMany.mock.calls[1][0];
    expect(financialCall.where.id.in.sort()).toEqual(["p3", "p5"]);
    expect(financialCall.where.company_id).toBe("co1");
  });

  it("always scopes by company and by visible projects", async () => {
    await runDataQuery({ entity: "project", select: ["address"] }, ctx({ fullProjectAccess: false, visibleProjectIds: ["p1", "p2"] }));
    const where = projectFindMany.mock.calls[0][0].where;
    expect(where.company_id).toBe("co1");
    expect(where.id).toEqual({ in: ["p1", "p2"] });
  });

  it("warns when the row cap is hit", async () => {
    projectFindMany.mockResolvedValueOnce(Array.from({ length: 2000 }, (_, i) => proj(`x${i}`, `a${i}`, "c", "Done", 100, "2026-01-01")));
    const out = await runDataQuery({ entity: "project", select: ["address"], limit: 5 }, ctx());
    expect(out.notes.join(" ")).toContain("capped at 2000");
  });
});

describe("permissions", () => {
  it("blocks cost/margin fields without Invoice permission", async () => {
    await expect(runDataQuery({ entity: "project", select: ["address", "margin"] }, ctx({ permissions: ["Projects"] }))).rejects.toThrow(/margin/);
    const base = await runDataQuery({ entity: "project", select: ["address", "soldValue"] }, ctx({ permissions: ["Projects"] }));
    expect(base.result.matched).toBe(6);
  });

  it("blocks an entity without its permission and without a company", async () => {
    await expect(runDataQuery({ entity: "invoice" }, ctx({ permissions: ["Projects"] }))).rejects.toThrow(QueryError);
    await expect(runDataQuery({ entity: "project" }, ctx({ companyId: null }))).rejects.toThrow(QueryError);
    await expect(runDataQuery({ entity: "nope" }, ctx())).rejects.toThrow(QueryError);
  });

  it("applies invoice scope for users without full invoice access", async () => {
    invoiceFindMany.mockResolvedValue([]);
    await runDataQuery({ entity: "invoice" }, ctx({ invoiceAccessAll: false, userId: "u9" }));
    const where = invoiceFindMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain("u9");
    expect(where.companyId).toBe("co1");
  });
});

describe("invoice queries", () => {
  const inv = (id: string, status: string, total: number, balance: number | null, due: string | null, client = "KB4") => ({
    id,
    status,
    totalAmount: total,
    totalAmountPaidQbo: null,
    totalAmountPaid: null,
    balanceRemaining: balance,
    dueDate: due ? new Date(due) : null,
    createdAt: new Date("2026-09-01"),
    lastPaymentAt: null,
    invoiceType: "custom",
    externalDocNumber: id,
    projectId: "p1",
    project: { location: "25 Main St", client: { id: "c1", name: client } },
  });

  it("overdue > 30 days with official outstanding rule (partial uses balance, void ignored)", async () => {
    const past = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    invoiceFindMany.mockResolvedValue([
      inv("a", "open", 1000, null, past(45)),
      inv("b", "partial", 2000, 500, past(61)),
      inv("c", "void", 900, null, past(90)),
      inv("d", "paid", 700, null, past(90)),
      inv("e", "open", 300, null, past(5)),
    ]);
    const out = await runDataQuery({ entity: "invoice", filters: [{ field: "daysOverdue", op: "gt", value: 30 }], select: ["docNumber", "outstanding", "daysOverdue", "agingBucket"], sort: [{ field: "daysOverdue", dir: "desc" }] }, ctx());
    expect(out.result.rows.map((r) => r.docNumber)).toEqual(["b", "a"]);
    expect(out.result.rows[0].outstanding).toBe(500);
    expect(out.result.rows[0].agingBucket).toBe("61-90");
    expect(out.result.totals!.outstanding).toBe(1500);
  });

  it("aging summary grouped by bucket", async () => {
    const past = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    invoiceFindMany.mockResolvedValue([inv("a", "open", 1000, null, past(45)), inv("e", "open", 300, null, past(5)), inv("f", "open", 100, null, null)]);
    const out = await runDataQuery({ entity: "invoice", filters: [{ field: "isPending", op: "eq", value: true }], groupBy: ["agingBucket"], aggregates: [{ fn: "count" }, { fn: "sum", field: "outstanding", as: "open" }], sort: [{ field: "open", dir: "desc" }] }, ctx());
    expect(out.result.rows.map((r) => [r.agingBucket, r.open])).toEqual([["31-60", 1000], ["1-30", 300], ["current", 100]]);
    expect(out.result.totals!.open).toBe(1400);
  });
});

describe("query_data tool", () => {
  const tool = queryDataSkill.tools!.find((t) => t.name === "query_data")!;

  it("returns a friendly error (not an exception) for bad queries", async () => {
    const out: any = await tool.run({ entity: "project", filters: [{ field: "nope", op: "eq", value: 1 }] }, ctx());
    expect(out.error).toContain("nope");
    expect(out.hint).toContain("soldValue");
  });

  it("attaches the full table as a report for 4+ rows and keeps rows out of the model when large", async () => {
    const out: any = await tool.run({ entity: "project", select: ["address", "soldValue"], limit: 50 }, ctx());
    expect(out[AUTO_REPORT_KEY].table.rows.length).toBe(7); // 6 + total
    expect(out[AUTO_REPORT_KEY].table.rows[6].address).toBe("TOTAL (6)");
    expect(out.output.matched).toBe(6);
    expect(out.output.tableNote).toBeTruthy();
    expect(out.output.reconciliation).toEqual({ checked: true, ok: true });
  });

  it("does not attach a table for a small answer, but honors showTable", async () => {
    const small: any = await tool.run({ entity: "project", filters: [{ field: "client", op: "eq", value: "KB4" }], select: ["address"] }, ctx());
    expect(small[AUTO_REPORT_KEY]).toBeUndefined();
    const forced: any = await tool.run({ entity: "project", filters: [{ field: "client", op: "eq", value: "KB4" }], select: ["address"], showTable: true }, ctx());
    expect(forced[AUTO_REPORT_KEY]).toBeDefined();
  });

  it("accepts the loose formats a model sends (single filter object, 'field:asc' sort, JSON string)", async () => {
    const out: any = await tool.run({ entity: "project", filters: JSON.stringify({ field: "soldValue", op: "gt", value: 4500 }), sort: "soldValue:asc", select: "address" }, ctx());
    expect(out.rows.map((r: any) => r.address)).toEqual(["77 Straw Rd", "44 Central", "27 Prospect"]);
  });

  it("is available only when the user can query some entity", () => {
    expect(queryDataSkill.isAvailable!(ctx())).toBe(true);
    expect(queryDataSkill.isAvailable!(ctx({ permissions: ["Chat"], officeName: "Seller" }))).toBe(false);
    expect(queryDataSkill.isAvailable!(ctx({ companyId: null }))).toBe(false);
  });
});

describe("derived columns", () => {
  it("computes a derived column from the financial tier (loads it automatically) and filters/sorts by it", async () => {
    const out = await runDataQuery(
      {
        entity: "project",
        derive: [{ as: "costPerHour", expr: "totalCost / hoursWorked", type: "money" }],
        filters: [{ field: "status", op: "in", value: ACTIVE }, { field: "costPerHour", op: "gt", value: 150 }],
        select: ["address", "costPerHour"],
        sort: [{ field: "costPerHour", dir: "desc" }],
      },
      ctx()
    );
    // hoursWorked = 10 no mock: custo/h = custo/10
    expect(out.result.rows).toEqual([{ address: "77 Straw Rd", costPerHour: 1050 }, { address: "44 Central", costPerHour: 400 }, { address: "27 Prospect", costPerHour: 300 }, { address: "4 Bud Way", costPerHour: 200 }]);
    expect(projectFindMany).toHaveBeenCalledTimes(2); // base + financeiro
  });

  it("derived columns that only use base fields do not load financials; filters on derived are not pushed down", async () => {
    const out = await runDataQuery({ entity: "project", derive: [{ as: "soldK", expr: "soldValue / 1000" }], filters: [{ field: "soldK", op: "gte", value: 8 }], select: ["address", "soldK"], sort: [{ field: "soldK", dir: "asc" }] }, ctx());
    expect(out.result.rows).toEqual([{ address: "44 Central", soldK: 8 }, { address: "27 Prospect", soldK: 9 }]);
    expect(projectFindMany).toHaveBeenCalledTimes(1);
  });

  it("works in group/aggregate and respects permissions through the expression", async () => {
    const out = await runDataQuery({ entity: "project", derive: [{ as: "big", expr: "if(soldValue > 4500, 1, 0)" }], groupBy: ["status"], aggregates: [{ fn: "sum", field: "big", as: "bigJobs" }], sort: [{ field: "bigJobs", dir: "desc" }] }, ctx());
    expect(out.result.rows.find((r) => r.status === "Final walkthrough")!.bigJobs).toBe(1);
    await expect(runDataQuery({ entity: "project", derive: [{ as: "m", expr: "margin * 2" }], select: ["m"] }, ctx({ permissions: ["Projects"] }))).rejects.toThrow(/margin/);
  });

  it("rejects bad derived definitions", async () => {
    await expect(runDataQuery({ entity: "project", derive: [{ as: "x", expr: "nope + 1" }] }, ctx())).rejects.toThrow(/nope/);
    await expect(runDataQuery({ entity: "project", derive: [{ as: "soldValue", expr: "1" }] }, ctx())).rejects.toThrow(/repete/);
    await expect(runDataQuery({ entity: "project", derive: [{ as: "bad name", expr: "1" }] }, ctx())).rejects.toThrow(/inválido/);
    await expect(runDataQuery({ entity: "project", derive: [{ as: "x", expr: "process.exit()" }] }, ctx())).rejects.toThrow(QueryError);
  });
});

describe("analyze tool", () => {
  const { analyzeSkill } = require("../../src/helpAssistant/skills/analyze");
  const tool = analyzeSkill.tools[0];

  it("correlation between sold value and margin over filtered projects", async () => {
    const out: any = await tool.run({ entity: "project", filters: [{ field: "isLikelyTest", op: "eq", value: false }], analysis: { type: "correlation", x: "soldValue", y: "margin" } }, ctx());
    expect(out.analysis).toBe("correlation");
    expect(out.rowsAnalyzed).toBe(4);
    expect(out.n).toBe(4);
    expect(typeof out.correlation).toBe("number");
    expect(out.appliedFilters.join(" ")).toContain("Likely test data");
  });

  it("pareto over margin by client attaches a report table", async () => {
    const out: any = await tool.run({ entity: "project", analysis: { type: "pareto", field: "soldValue", by: "client" } }, ctx());
    expect(out[AUTO_REPORT_KEY].table.rows.length).toBeGreaterThan(0);
    expect(out.output.analysis).toBe("pareto");
    expect(out.output.groups).toBe(5);
  });

  it("friendly errors instead of exceptions", async () => {
    expect(((await tool.run({ entity: "project", analysis: { type: "correlation", x: "address", y: "margin" } }, ctx())) as any).error).toMatch(/numérico/);
    expect(((await tool.run({ entity: "project", filters: [{ field: "client", op: "eq", value: "nobody" }], analysis: { type: "distribution", field: "soldValue" } }, ctx())) as any).error).toMatch(/nenhuma linha/);
    expect(((await tool.run({ entity: "project", analysis: "wat" }, ctx())) as any).error).toMatch(/inválido/);
  });

  it("accepts the analysis spec as JSON text", async () => {
    const out: any = await tool.run({ entity: "project", analysis: JSON.stringify({ type: "distribution", field: "soldValue" }) }, ctx());
    expect(out.output.analysis).toBe("distribution");
    expect(out.output.n).toBe(6);
  });
});
