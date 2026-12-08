import { buildVarianceFindings, compareGroups, resolvePeriods, VarianceInput } from "../../src/helpAssistant/dataLayer/investigations";
import { collectNumbers, extractMoney, extractPercents, findUngroundedNumbers } from "../../src/helpAssistant/grounding";
import { fieldMap, FieldDef, Row } from "../../src/helpAssistant/dataLayer/queryEngine";

describe("resolvePeriods (like-for-like)", () => {
  it("month to date vs same days of previous month", () => {
    const { a, b } = resolvePeriods("month", new Date("2026-12-08T15:00:00Z"));
    expect(a).toMatchObject({ from: "2026-12-01", to: "2026-12-08" });
    expect(b).toMatchObject({ from: "2026-11-01", to: "2026-11-08" });
  });
  it("does not run past the end of a shorter previous month", () => {
    const { a, b } = resolvePeriods("month", new Date("2026-03-31T10:00:00Z"));
    expect(a.from).toBe("2026-03-01");
    expect(b).toMatchObject({ from: "2026-02-01", to: "2026-02-28" });
  });
  it("last 30 days vs the 30 before", () => {
    const { a, b } = resolvePeriods("last30", new Date("2026-12-08T00:00:00Z"));
    expect(a).toMatchObject({ from: "2026-11-09", to: "2026-12-08" });
    expect(b).toMatchObject({ from: "2026-10-10", to: "2026-11-08" });
  });
  it("week, quarter and year", () => {
    expect(resolvePeriods("week", new Date("2026-12-09T00:00:00Z")).a.from).toBe("2026-12-07"); // quarta → segunda
    const q = resolvePeriods("quarter", new Date("2026-11-20T00:00:00Z"));
    expect(q.a.from).toBe("2026-10-01");
    expect(q.b.from).toBe("2026-07-01");
    const y = resolvePeriods("year", new Date("2026-12-08T00:00:00Z"));
    expect(y.b).toMatchObject({ from: "2025-01-01", to: "2025-12-08" });
  });
});

describe("compareGroups", () => {
  const FIELDS: FieldDef[] = [
    { name: "client", label: "Client", type: "string" },
    { name: "amount", label: "Amount", type: "money" },
  ];
  const fields = fieldMap(FIELDS);
  const A: Row[] = [{ client: "KB4", amount: 300 }, { client: "Acme", amount: 100 }, { client: "New", amount: 50 }];
  const B: Row[] = [{ client: "KB4", amount: 100 }, { client: "Acme", amount: 120 }, { client: "Gone", amount: 70 }];

  it("totals, delta and biggest movers with new/gone", () => {
    const r = compareGroups(A, B, "client", { fn: "sum", field: "amount" }, fields);
    expect([r.totalA, r.totalB, r.delta]).toEqual([450, 290, 160]);
    expect(Math.round((r.pct ?? 0) * 10) / 10).toBe(55.2);
    expect(r.movers.map((m) => [m.key, m.delta, m.status])).toEqual([["KB4", 200, "changed"], ["Gone", -70, "gone"], ["New", 50, "new"], ["Acme", -20, "changed"]]);
  });
  it("count aggregation and no grouping", () => {
    const r = compareGroups(A, B, null, { fn: "count" }, fields);
    expect([r.totalA, r.totalB, r.movers.length]).toEqual([3, 3, 0]);
  });
  it("percent change is null when the base is zero", () => {
    expect(compareGroups(A, [], null, { fn: "sum", field: "amount" }, fields).pct).toBeNull();
  });
});

describe("buildVarianceFindings", () => {
  const base: VarianceInput = {
    soldValue: 10000, invoicedAmount: 4000, totalCost: 12000, materialCost: 3000, laborCost: 9000, margin: -2000, marginPct: -20,
    benchmark: { n: 12, medianMarginPct: 25, laborShare: 50, materialShare: 40 },
    latestEstimate: { number: "1001", status: "approved", total: 11000 },
    changeOrders: { count: 2, total: 3000, pendingTotal: 1000 },
    overdueOutstanding: 500,
    topMaterials: [{ label: "Lumber", value: 2000 }],
    topLabor: [{ label: "John", value: 6000 }],
  };
  it("flags the real drivers with numbers", () => {
    const texts = buildVarianceFindings(base).map((f) => f.text).join("\n");
    expect(texts).toContain("Loss of $2,000.00");
    expect(texts).toContain("45.0% points below the median (25.0%) of 12");
    expect(texts).toContain("Labor is 75.0% of this project's cost versus 50.0%");
    expect(texts).toContain('"Lumber") is 66.7% of material cost');
    expect(texts).toContain('"John") accounts for 66.7% of labor cost');
    expect(texts).toContain("above the latest estimate ($11,000.00, approved)");
    expect(texts).toContain("Sold value is $1,000.00 below the latest estimate");
    expect(texts).toContain("$8,000.00 of cost has not been billed yet");
    expect(texts).toContain("$1,000.00 is still pending approval");
    expect(texts).toContain("$500.00 in invoices is overdue");
  });
  it("stays quiet about what is fine and skips benchmark with few projects", () => {
    const texts = buildVarianceFindings({ ...base, soldValue: 20000, margin: 8000, marginPct: 40, totalCost: 12000, invoicedAmount: 20000, benchmark: { n: 3, medianMarginPct: 10, laborShare: 70, materialShare: 30 }, latestEstimate: null, changeOrders: { count: 0, total: 0, pendingTotal: 0 }, overdueOutstanding: 0, topMaterials: [], topLabor: [] }).map((f) => f.text).join("\n");
    expect(texts).toContain("Margin is $8,000.00 (40.0%)");
    expect(texts).not.toContain("median");
    expect(texts).not.toContain("not been billed");
  });
  it("noise-level sold value short-circuits to an honest message", () => {
    const f = buildVarianceFindings({ ...base, soldValue: 0.01, margin: -12000, marginPct: null });
    expect(f).toHaveLength(1);
    expect(f[0].text).toContain("not meaningful");
  });
});

describe("grounding check", () => {
  it("parses numbers from tool outputs", () => {
    expect(collectNumbers('{"a":"$1,234.56","b":"-25.3%","c":12,"d":-3.5}')).toEqual([1234.56, -25.3, 12, -3.5]);
  });
  it("extracts money (with k/M) and percents from an answer", () => {
    expect(extractMoney("Cost is $12,500.50, about $1.2M overall and $3k").map((m) => m.value)).toEqual([12500.5, 1_200_000, 3000]);
    expect(extractPercents("margin 25.3% and -110%").map((p) => p.value)).toEqual([25.3, -110]);
  });
  it("accepts grounded numbers, flags invented ones", () => {
    const outputs = [JSON.stringify({ margin: "-$5,500.00", marginPct: "-110.0%", sold: "$5,000.00", note: "ok" })];
    expect(findUngroundedNumbers("The project lost $5,500 (-110%) on $5,000 sold.", outputs)).toEqual({ money: [], percent: [] });
    const bad = findUngroundedNumbers("The project lost $9,800 and margin was -64.2%.", outputs);
    expect(bad.money).toEqual(["$9,800"]);
    expect(bad.percent).toEqual(["-64.2%"]);
  });
  it("tolerates rounded abbreviations and ignores small amounts and round percents", () => {
    const outputs = [JSON.stringify({ total: "$1,234,567.00" })];
    expect(findUngroundedNumbers("Total is about $1.2M, tip $20, 100% done, 50% half", outputs)).toEqual({ money: [], percent: [] });
  });
});
