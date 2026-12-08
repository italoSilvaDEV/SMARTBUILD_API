/**
 * Suíte de avaliação ("golden questions"): dataset sintético determinístico e oráculos
 * calculados à parte (sem passar pelo motor). Se uma mudança futura piorar o assistente
 * em perguntas-chave (ordenação, filtros, isolamento de empresa/permissão), estes testes quebram.
 */
const projectFindMany = jest.fn();
const projectGroupBy = jest.fn();
jest.mock("../../src/utils/prisma", () => ({
  prisma: {
    project: { findMany: (...a: unknown[]) => projectFindMany(...a), groupBy: (...a: unknown[]) => projectGroupBy(...a) },
    invoice: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
  },
}));

const N = 60;
const STATUSES = ["In Progress", "Pre-Start", "Final walkthrough", "Done", "Done", "In Progress"];
const price = (i: number) => (i % 13 === 0 ? 0.01 : 2000 + ((i * 937) % 9000));
const cost = (i: number) => Math.round(price(i) * (0.35 + ((i * 29) % 70) / 100) * 100) / 100;
const ID = (i: number) => `p${i}`;

const ROWS = Array.from({ length: N }, (_, i) => ({
  id: ID(i),
  company_id: i >= 50 ? "other" : "co1",
  contract_number: null,
  location: `Job-${String(i).padStart(3, "0")}`,
  status_project: STATUSES[i % STATUSES.length],
  price: price(i),
  amountPaid: 0,
  balanceDue: 0,
  date_creation: new Date(Date.UTC(2026, i % 11, 1 + ((i * 7) % 27))),
  status_changed_at: null,
  client: { id: `c${i % 5}`, name: `Client ${i % 5}` },
  user: { name: "Seller" },
  project_manager: null,
  invoices: [],
}));

jest.mock("../../src/helpAssistant/dataLayer/legacyBridge", () => ({
  calculateProjectFinancials: (project: { id: string; price: unknown }) => {
    const i = Number(String(project.id).slice(1));
    const total = cost(i);
    return { materialCost: total / 2, employeeCost: total / 2, subcontractorCost: 0, laborCost: total / 2, totalCost: total, totalHoursWorked: 10, soldValue: Number(project.price), amountPaid: 0, balanceDue: 0, byMaterial: {}, byLaborContributor: {} };
  },
}));

import { runDataQuery } from "../../src/helpAssistant/dataLayer/runner";
import { HelpAssistantContext } from "../../src/helpAssistant/types";

const ctx = (o: Partial<HelpAssistantContext> = {}): HelpAssistantContext => ({
  userId: "u1", userName: "U", officeName: "Owner", companyId: "co1", companyName: "Co",
  permissions: ["Projects", "Invoice"], fullProjectAccess: true, visibleProjectIds: null,
  invoiceAccessAll: true, route: null, language: "en", ...o,
});

beforeEach(() => {
  projectFindMany.mockImplementation(async (args: any) => {
    const w = args?.where ?? {};
    return ROWS.filter((r) => (w.company_id === undefined || r.company_id === w.company_id) && (!w.id?.in || w.id.in.includes(r.id)) && (!w.status_project?.in || w.status_project.in.includes(r.status_project)));
  });
  projectGroupBy.mockResolvedValue([]);
});

const ACTIVE = ["Pre-Start", "In Progress", "Final walkthrough"];
const mine = ROWS.filter((r) => r.company_id === "co1");
const active = mine.filter((r) => ACTIVE.includes(r.status_project));
const marginPct = (i: number) => ((price(i) - cost(i)) / price(i)) * 100;
const idx = (r: { id: string }) => Number(r.id.slice(1));
const comparable = (r: { id: string }) => price(idx(r)) >= 1;

describe("golden: 'jobs with lower margin' (regression of the reported answer)", () => {
  it("returns only active jobs ordered by ascending margin %, excluding n/a, with the oracle's order", async () => {
    const out = await runDataQuery(
      { entity: "project", filters: [{ field: "status", op: "in", value: ACTIVE }, { field: "marginPct", op: "notNull" }], select: ["address", "marginPct"], sort: [{ field: "marginPct", dir: "asc" }], limit: 5 },
      ctx()
    );
    const expected = active.filter(comparable).sort((a, b) => marginPct(idx(a)) - marginPct(idx(b))).slice(0, 5);
    expect(out.result.rows.map((r) => r.address)).toEqual(expected.map((r) => r.location));
    expect(out.result.matched).toBe(active.filter(comparable).length);
    // lower margin NÃO é "somente negativas": há linhas com margem positiva no resultado quando faltam negativas
    const values = out.result.rows.map((r) => Number(r.marginPct));
    expect([...values].sort((a, b) => a - b)).toEqual(values);
  });
});

describe("golden: aggregates match the oracle", () => {
  it("total sold and count of active jobs", async () => {
    const out = await runDataQuery({ entity: "project", filters: [{ field: "status", op: "in", value: ACTIVE }], aggregates: [{ fn: "count" }, { fn: "sum", field: "soldValue", as: "sold" }] }, ctx());
    const row = out.result.rows[0];
    expect(row.count).toBe(active.length);
    expect(Number(row.sold)).toBeCloseTo(active.reduce((s, r) => s + r.price, 0), 2);
  });

  it("weighted margin % by status", async () => {
    const out = await runDataQuery({ entity: "project", filters: [{ field: "isLikelyTest", op: "eq", value: false }], groupBy: ["status"], aggregates: [{ fn: "sum", field: "margin", as: "m" }, { fn: "ratio", field: "margin", by: "soldValue", as: "pct" }] }, ctx());
    for (const status of new Set(mine.map((r) => r.status_project))) {
      const group = mine.filter((r) => r.status_project === status && comparable(r));
      const sold = group.reduce((s, r) => s + r.price, 0);
      const margin = group.reduce((s, r) => s + (r.price - cost(idx(r))), 0);
      const row = out.result.rows.find((r) => r.status === status);
      if (!group.length) continue;
      expect(Number(row?.m)).toBeCloseTo(margin, 1);
      expect(Number(row?.pct)).toBeCloseTo((margin / sold) * 100, 1);
    }
  });
});

describe("golden: isolation and permissions", () => {
  it("never returns another company's jobs", async () => {
    const out = await runDataQuery({ entity: "project", select: ["address"], limit: 500 }, ctx());
    expect(out.result.matched).toBe(mine.length);
    expect(out.result.rows.some((r) => String(r.address).startsWith("Job-05") && idx({ id: `p${String(r.address).slice(4)}` }) >= 50)).toBe(false);
  });

  it("restricted users only see their visible jobs", async () => {
    const visible = [ID(1), ID(2), ID(3)];
    const out = await runDataQuery({ entity: "project", select: ["address"] }, ctx({ fullProjectAccess: false, visibleProjectIds: visible }));
    expect(out.result.matched).toBe(3);
  });

  it("refuses financial entities without the permission", async () => {
    await expect(runDataQuery({ entity: "invoice", select: ["number"] }, ctx({ permissions: ["Projects"] }))).rejects.toBeTruthy();
  });
});
