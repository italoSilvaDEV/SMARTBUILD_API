const projectFindMany = jest.fn();
jest.mock("../../src/utils/prisma", () => ({ prisma: { project: { findMany: (...a: unknown[]) => projectFindMany(...a), groupBy: jest.fn() }, invoice: { findMany: jest.fn(), groupBy: jest.fn() } } }));
jest.mock("../../src/helpAssistant/dataLayer/legacyBridge", () => ({
  calculateProjectFinancials: (p: { id: string; price: unknown }) => ({ materialCost: 1, employeeCost: 1, subcontractorCost: 0, laborCost: 1, totalCost: 2, totalHoursWorked: 1, soldValue: Number(p.price), amountPaid: 0, balanceDue: 0, byMaterial: {}, byLaborContributor: {} }),
}));

import { clearDataCache, scopeKey, setCacheTtl } from "../../src/helpAssistant/dataLayer/cache";
import { loadProjectFinancials } from "../../src/helpAssistant/dataLayer/entities/projects";
import { runDataQuery } from "../../src/helpAssistant/dataLayer/runner";
import { HelpAssistantContext } from "../../src/helpAssistant/types";

const ctx = (o: Partial<HelpAssistantContext> = {}): HelpAssistantContext => ({
  userId: "u1", userName: "U", officeName: "Owner", companyId: "co1", companyName: "Co", permissions: ["Projects", "Invoice"], fullProjectAccess: true, visibleProjectIds: null, invoiceAccessAll: true, route: null, language: "en", ...o,
});
const project = (id: string) => ({ id, contract_number: null, location: id, status_project: "In Progress", price: 100, amountPaid: 0, balanceDue: 0, date_creation: new Date("2026-01-01"), status_changed_at: null, client: null, user: null, project_manager: null, invoices: [] });

beforeEach(() => {
  jest.clearAllMocks();
  clearDataCache();
  setCacheTtl(60_000);
  projectFindMany.mockImplementation(async (args: any) => (args?.where?.id?.in ? args.where.id.in.map(project) : [project("a"), project("b")]));
});
afterAll(() => setCacheTtl(0));

describe("data cache", () => {
  it("reuses the base load between queries and hands out independent copies", async () => {
    const first = await runDataQuery({ entity: "project", select: ["address"] }, ctx());
    const second = await runDataQuery({ entity: "project", derive: [{ as: "x", expr: "soldValue * 2" }], select: ["address", "x"] }, ctx());
    expect(projectFindMany).toHaveBeenCalledTimes(1);
    expect(second.result.rows[0]).toEqual({ address: "a", x: 200 });
    expect(first.result.rows[0]).toEqual({ address: "a" }); // derivada da 2ª consulta não vazou para a 1ª
    const third = await runDataQuery({ entity: "project", select: ["address", "soldValue"] }, ctx());
    expect(third.result.rows[0]).not.toHaveProperty("x");
  });

  it("does not share data across companies or restricted profiles", async () => {
    await runDataQuery({ entity: "project", select: ["address"] }, ctx());
    await runDataQuery({ entity: "project", select: ["address"] }, ctx({ companyId: "co2" }));
    await runDataQuery({ entity: "project", select: ["address"] }, ctx({ fullProjectAccess: false, visibleProjectIds: ["a"], invoiceAccessAll: false }));
    expect(projectFindMany).toHaveBeenCalledTimes(3);
    expect(scopeKey(ctx())).not.toBe(scopeKey(ctx({ visibleProjectIds: ["a"] })));
    expect(scopeKey(ctx({ invoiceAccessAll: false, userId: "x" }))).not.toBe(scopeKey(ctx({ invoiceAccessAll: false, userId: "y" })));
  });

  it("does not cache failures", async () => {
    projectFindMany.mockRejectedValueOnce(new Error("db down"));
    await expect(runDataQuery({ entity: "project", select: ["address"] }, ctx())).rejects.toThrow("db down");
    const ok = await runDataQuery({ entity: "project", select: ["address"] }, ctx());
    expect(ok.result.matched).toBe(2);
  });

  it("caches financials per project and only fetches the missing ones", async () => {
    await loadProjectFinancials("co1", ["a", "b"]);
    const calls = projectFindMany.mock.calls.length;
    await loadProjectFinancials("co1", ["b", "c"]);
    expect(projectFindMany).toHaveBeenCalledTimes(calls + 1);
    expect(projectFindMany.mock.calls[calls][0].where.id.in).toEqual(["c"]);
    await loadProjectFinancials("co1", ["a", "b", "c"]);
    expect(projectFindMany).toHaveBeenCalledTimes(calls + 1);
    await loadProjectFinancials("co2", ["a"]); // outra empresa: busca de novo
    expect(projectFindMany).toHaveBeenCalledTimes(calls + 2);
  });

  it("concurrent callers share one load", async () => {
    await Promise.all([loadProjectFinancials("co1", ["a", "b"]), loadProjectFinancials("co1", ["a", "b"]), loadProjectFinancials("co1", ["a"])]);
    expect(projectFindMany).toHaveBeenCalledTimes(1);
  });

  it("is disabled with ttl 0", async () => {
    setCacheTtl(0);
    await runDataQuery({ entity: "project", select: ["address"] }, ctx());
    await runDataQuery({ entity: "project", select: ["address"] }, ctx());
    expect(projectFindMany).toHaveBeenCalledTimes(2);
  });
});
