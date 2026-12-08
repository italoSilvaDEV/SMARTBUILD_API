import { linearFit, runAnalysis } from "../../src/helpAssistant/dataLayer/analysis";
import { fieldMap, FieldDef, QueryError, Row } from "../../src/helpAssistant/dataLayer/queryEngine";

const FIELDS: FieldDef[] = [
  { name: "name", label: "Name", type: "string" },
  { name: "client", label: "Client", type: "string" },
  { name: "hours", label: "Hours", type: "number" },
  { name: "cost", label: "Cost", type: "money" },
  { name: "createdAt", label: "Created", type: "date" },
];
const fields = fieldMap(FIELDS);
const row = (name: string, client: string, hours: number | null, cost: number | null, createdAt: string): Row => ({ name, client, hours, cost, createdAt });

describe("linearFit", () => {
  it("fits a perfect line", () => {
    const fit = linearFit([1, 2, 3, 4], [3, 5, 7, 9]);
    expect(fit.slope).toBeCloseTo(2);
    expect(fit.intercept).toBeCloseTo(1);
    expect(fit.r).toBeCloseTo(1);
  });
  it("returns r = null without variance", () => expect(linearFit([1, 1, 1], [1, 2, 3]).r).toBeNull());
});

describe("distribution", () => {
  it("computes quartiles, mean and histogram", () => {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => row(`r${v}`, "c", v, v * 100, "2026-01-01"));
    const r = runAnalysis(rows, fields, { type: "distribution", field: "hours", bins: 5 }).summary as any;
    expect(r.n).toBe(10);
    expect(r.min).toBe(1);
    expect(r.max).toBe(10);
    expect(r.median).toBe(5.5);
    expect(r.mean).toBe(5.5);
    expect(r.p25).toBe(3.25);
    expect(r.histogram.reduce((a: number, b: any) => a + b.count, 0)).toBe(10);
    const money = runAnalysis(rows, fields, { type: "distribution", field: "cost" }).summary as any;
    expect(money.median).toBe("$550.00");
  });
  it("errors on non numeric or empty", () => {
    expect(() => runAnalysis([row("a", "c", 1, 1, "2026-01-01")], fields, { type: "distribution", field: "name" })).toThrow(QueryError);
    expect(() => runAnalysis([row("a", "c", null, null, "2026-01-01")], fields, { type: "distribution", field: "hours" })).toThrow(QueryError);
    expect(() => runAnalysis([], fields, { type: "distribution", field: "hours" })).toThrow(QueryError);
  });
});

describe("correlation", () => {
  it("detects a strong positive relation and ignores rows with missing values", () => {
    const rows = [1, 2, 3, 4, 5].map((h) => row("a", "c", h, h * 50 + 10, "2026-01-01")).concat([row("x", "c", null, 999, "2026-01-01")]);
    const s = runAnalysis(rows, fields, { type: "correlation", x: "hours", y: "cost" }).summary as any;
    expect(s.n).toBe(5);
    expect(s.correlation).toBe(1);
    expect(s.strength).toBe("strong positive");
    expect(s.slope).toBe(50);
    expect(s.intercept).toBe(10);
  });
  it("needs 3 points", () => {
    expect(() => runAnalysis([row("a", "c", 1, 1, "2026-01-01"), row("b", "c", 2, 2, "2026-01-01")], fields, { type: "correlation", x: "hours", y: "cost" })).toThrow(QueryError);
  });
});

describe("trend", () => {
  const rows = [
    row("a", "c", 1, 100, "2026-08-10"),
    row("b", "c", 1, 100, "2026-08-20"),
    row("c", "c", 1, 300, "2026-10-05"), // setembro sem dados → preenchido com 0
    row("d", "c", 1, 400, "2026-11-05"),
  ];
  it("fills empty months, finds direction and projects", () => {
    const r = runAnalysis(rows, fields, { type: "trend", dateField: "createdAt", field: "cost", agg: "sum", bucket: "month", periods: 2 });
    expect(r.table!.rows.map((x) => [x.period, x.value])).toEqual([["2026-08", 200], ["2026-09", 0], ["2026-10", 300], ["2026-11", 400]]);
    const s = r.summary as any;
    expect(s.direction).toBe("up");
    expect(s.lastPeriod).toEqual({ period: "2026-11", value: "$400.00" });
    expect(s.changeVsPreviousPeriod).toBe("33.3%");
    expect(s.projection.map((p: any) => p.period)).toEqual(["2026-12", "2027-01"]);
  });
  it("counts and averages", () => {
    const c = runAnalysis(rows, fields, { type: "trend", dateField: "createdAt", agg: "count", bucket: "month" });
    expect(c.table!.rows.map((x) => x.value)).toEqual([2, 0, 1, 1]);
    const a = runAnalysis(rows, fields, { type: "trend", dateField: "createdAt", field: "cost", agg: "avg", bucket: "month" });
    expect(a.table!.rows[0].value).toBe(100);
  });
  it("quarter and year buckets step correctly", () => {
    const q = runAnalysis([row("a", "c", 1, 1, "2026-02-01"), row("b", "c", 1, 1, "2027-02-01")], fields, { type: "trend", dateField: "createdAt", field: "cost", bucket: "quarter" });
    expect(q.table!.rows.map((x) => x.period)).toEqual(["2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4", "2027-Q1"]);
    const y = runAnalysis([row("a", "c", 1, 1, "2024-02-01"), row("b", "c", 1, 1, "2026-02-01")], fields, { type: "trend", dateField: "createdAt", field: "cost", bucket: "year" });
    expect(y.table!.rows.map((x) => x.period)).toEqual(["2024", "2025", "2026"]);
  });
  it("validates inputs", () => {
    expect(() => runAnalysis(rows, fields, { type: "trend", dateField: "name", field: "cost" })).toThrow(QueryError);
    expect(() => runAnalysis([row("a", "c", 1, 1, "2026-08-10")], fields, { type: "trend", dateField: "createdAt", field: "cost" })).toThrow(QueryError);
  });
});

describe("outliers", () => {
  const rows = [10, 11, 12, 11, 10, 12, 11, 500].map((v, i) => row(`p${i}`, "c", v, v, "2026-01-01"));
  it("flags the extreme value (IQR)", () => {
    const r = runAnalysis(rows, fields, { type: "outliers", field: "cost" });
    const s = r.summary as any;
    expect(s.outlierCount).toBe(1);
    expect(s.outliers[0]).toEqual({ name: "p7", client: "c", cost: "$500.00" });
    expect(r.table!.rows).toHaveLength(1);
  });
  it("supports z-score and no outliers", () => {
    expect((runAnalysis(rows, fields, { type: "outliers", field: "cost", method: "zscore", threshold: 2 }).summary as any).outlierCount).toBe(1);
    const calm = runAnalysis([1, 2, 3, 4, 5].map((v) => row("a", "c", v, v, "2026-01-01")), fields, { type: "outliers", field: "cost" });
    expect((calm.summary as any).outlierCount).toBe(0);
    expect(calm.table).toBeUndefined();
  });
});

describe("pareto", () => {
  const rows = [row("1", "A", 1, 700, "2026-01-01"), row("2", "A", 1, 100, "2026-01-01"), row("3", "B", 1, 150, "2026-01-01"), row("4", "C", 1, 40, "2026-01-01"), row("5", "D", 1, 10, "2026-01-01")];
  it("ranks groups and finds how many reach 80%", () => {
    const s = runAnalysis(rows, fields, { type: "pareto", field: "cost", by: "client" }).summary as any;
    expect(s.groups).toBe(4);
    expect(s.total).toBe("$1,000.00");
    expect(s.top[0]).toEqual({ client: "A", value: "$800.00", share: "80%", cumulative: "80%" });
    expect(s.groupsToReachShare.groups).toBe(1);
    expect(s.concentrationIndexHHI).toBeCloseTo(0.64 + 0.0225 + 0.0016 + 0.0001, 3);
  });
  it("validates", () => {
    expect(() => runAnalysis(rows, fields, { type: "pareto", field: "cost", by: "nope" })).toThrow(QueryError);
    expect(() => runAnalysis(rows, fields, { type: "wat" as any })).toThrow(QueryError);
  });
});
