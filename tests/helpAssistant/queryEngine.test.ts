import { bucketDate, executeQuery, fieldMap, FieldDef, formatRow, QueryError, resolveDateValue, Row } from "../../src/helpAssistant/dataLayer/queryEngine";

const FIELDS: FieldDef[] = [
  { name: "address", label: "Address", type: "string" },
  { name: "client", label: "Client", type: "string" },
  { name: "status", label: "Status", type: "string" },
  { name: "soldValue", label: "Sold", type: "money" },
  { name: "totalCost", label: "Cost", type: "money" },
  { name: "margin", label: "Margin", type: "money" },
  { name: "marginPct", label: "Margin %", type: "percent", weighted: { num: "margin", den: "soldValue" } },
  { name: "createdAt", label: "Created", type: "date" },
  { name: "isTest", label: "Test", type: "boolean" },
];
const fields = fieldMap(FIELDS);

const mk = (address: string, client: string, status: string, sold: number, cost: number, createdAt: string, isTest = false): Row => ({
  address,
  client,
  status,
  soldValue: sold,
  totalCost: cost,
  margin: sold - cost,
  marginPct: sold >= 1 ? ((sold - cost) / sold) * 100 : null,
  createdAt,
  isTest,
});

const ROWS: Row[] = [
  mk("25 Main St", "Simplified", "In Progress", 1000, 1500, "2026-10-05"),
  mk("77 Straw Rd", "Growth Cap teste", "In Progress", 5000, 10500, "2026-10-20", true),
  mk("4 Bud Way", "Parpinelli", "Pre-Start", 0.01, 2000, "2026-11-02", true),
  mk("44 Central", "KB4", "Final walkthrough", 8000, 4000, "2026-11-15"),
  mk("27 Prospect", "Growth Cap teste", "Pre-Start", 9000, 3000, "2026-12-01", true),
  mk("1 Closed Ln", "KB4", "Done", 4000, 1000, "2026-09-01"),
];

const NOW = new Date("2026-12-08T12:00:00Z");
const run = (query: any) => executeQuery(ROWS, fields, { entity: "project", ...query }, NOW);
const col = (result: ReturnType<typeof run>, key: string) => result.rows.map((row) => row[key]);

describe("filters", () => {
  it("lt / gt on numbers", () => {
    expect(col(run({ filters: { field: "margin", op: "lt", value: 0 }, select: ["address"] }), "address")).toEqual(["25 Main St", "77 Straw Rd", "4 Bud Way"]);
    expect(run({ filters: { field: "marginPct", op: "gt", value: 50 }, select: ["address"] }).matched).toBe(2);
  });

  it("percent filters are in percentage points and null never matches comparisons", () => {
    const r = run({ filters: { field: "marginPct", op: "lt", value: -10 }, select: ["address"] });
    expect(col(r, "address")).toEqual(["25 Main St", "77 Straw Rd"]);
  });

  it("array of filters is AND; or/not nesting works", () => {
    expect(
      run({
        filters: [
          { field: "status", op: "in", value: ["In Progress", "Pre-Start"] },
          { or: [{ field: "margin", op: "lt", value: 0 }, { field: "client", op: "contains", value: "kb4" }] },
        ],
        select: ["address"],
      }).matched
    ).toBe(3);
    expect(run({ filters: { not: { field: "isTest", op: "eq", value: true } }, select: ["address"] }).matched).toBe(3);
  });

  it("is case-insensitive for strings", () => {
    expect(run({ filters: { field: "client", op: "eq", value: "KB4" }, select: ["address"] }).matched).toBe(2);
    expect(run({ filters: { field: "client", op: "startsWith", value: "growth" }, select: ["address"] }).matched).toBe(2);
  });

  it("between, dates and relative date tokens", () => {
    expect(run({ filters: { field: "createdAt", op: "between", value: ["2026-10-01", "2026-10-31"] } }).matched).toBe(2);
    expect(run({ filters: { field: "createdAt", op: "gte", value: "-30d" } }).matched).toBe(2); // desde 2026-11-08
    expect(run({ filters: { field: "createdAt", op: "gte", value: "startOfYear" } }).matched).toBe(6);
  });

  it("isNull / notNull", () => {
    expect(run({ filters: { field: "marginPct", op: "isNull" } }).matched).toBe(1);
    expect(run({ filters: { field: "marginPct", op: "notNull" } }).matched).toBe(5);
  });

  it("coerces numeric strings the model may send", () => {
    expect(run({ filters: { field: "soldValue", op: "gt", value: "$4,000" } }).matched).toBe(3);
  });
});

describe("validation errors", () => {
  it("unknown field lists available ones", () => {
    try {
      run({ filters: { field: "nope", op: "eq", value: 1 } });
      throw new Error("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(QueryError);
      expect((error as QueryError).hint).toContain("soldValue");
    }
  });
  it("bad operator, bad type and bad op/field combination", () => {
    expect(() => run({ filters: { field: "margin", op: "like", value: 1 } })).toThrow(QueryError);
    expect(() => run({ filters: { field: "margin", op: "gt", value: "abc" } })).toThrow(QueryError);
    expect(() => run({ filters: { field: "margin", op: "contains", value: "1" } })).toThrow(QueryError);
    expect(() => run({ filters: { field: "client", op: "gt", value: "a" } })).toThrow(QueryError);
    expect(() => run({ filters: { field: "createdAt", op: "gt", value: "yesterday" } })).toThrow(QueryError);
  });
  it("invalid select/groupBy/agg", () => {
    expect(() => run({ select: ["zzz"] })).toThrow(QueryError);
    expect(() => run({ groupBy: ["client:month"], aggregates: [{ fn: "count" }] })).toThrow(QueryError);
    expect(() => run({ groupBy: ["client"], aggregates: [{ fn: "sum", field: "client" }] })).toThrow(QueryError);
    expect(() => run({ groupBy: ["client"], aggregates: [{ fn: "median" as any, field: "margin" }, { fn: "wat" as any }] })).toThrow(QueryError);
  });
});

describe("sorting, paging and totals", () => {
  it("sorts ascending by margin (the 'lower margin' case) and keeps nulls last", () => {
    const r = run({ select: ["address", "marginPct"], sort: [{ field: "marginPct", dir: "asc" }], limit: 3 });
    expect((r.rows[0].marginPct as number) <= (r.rows[1].marginPct as number)).toBe(true);
    expect(r.matched).toBe(6);
    const all = run({ select: ["address", "marginPct"], sort: [{ field: "marginPct", dir: "asc" }], limit: 50 });
    expect(all.rows[all.rows.length - 1].address).toBe("4 Bud Way"); // marginPct null → fim
  });

  it("limit and offset page the result but matched stays total", () => {
    const r = run({ select: ["address"], sort: [{ field: "soldValue", dir: "desc" }], limit: 2, offset: 1 });
    expect(col(r, "address")).toEqual(["44 Central", "77 Straw Rd"]);
    expect(r.matched).toBe(6);
  });

  it("totals cover ALL matched rows, with weighted percent", () => {
    const r = run({ select: ["address", "soldValue", "margin", "marginPct"], limit: 1 });
    expect(r.totals!.soldValue).toBe(27000.01);
    const sold = 1000 + 5000 + 0.01 + 8000 + 9000 + 4000;
    const margin = ROWS.reduce((a, row) => a + (row.margin as number), 0);
    expect(r.totals!.marginPct).toBe(Math.round((margin / sold) * 10000) / 100);
  });
});

describe("grouping and aggregation", () => {
  it("groups by field with sum/count/ratio", () => {
    const r = run({
      groupBy: ["client"],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "margin", as: "margin" }, { fn: "ratio", field: "margin", by: "soldValue", as: "pct" }],
      sort: [{ field: "margin", dir: "asc" }],
    });
    expect(r.grouped).toBe(true);
    expect(r.rows[0].client).toBe("Parpinelli");
    const growth = r.rows.find((row) => row.client === "Growth Cap teste")!;
    expect(growth.count).toBe(2);
    expect(growth.margin).toBe(500); // -5500 + 6000
    const kb4 = r.rows.find((row) => row.client === "KB4")!;
    expect(kb4.count).toBe(2);
    expect(kb4.pct).toBe(Math.round(((4000 + 3000) / 12000) * 10000) / 100);
    expect(r.totals!.count).toBe(6);
  });

  it("buckets dates by month and quarter", () => {
    const r = run({ groupBy: ["createdAt:month"], aggregates: [{ fn: "sum", field: "soldValue", as: "sold" }], sort: [{ field: "createdAt:month", dir: "asc" }] });
    expect(col(r, "createdAt:month")).toEqual(["2026-09", "2026-10", "2026-11", "2026-12"]);
    expect(bucketDate("2026-11-15", "quarter")).toBe("2026-Q4");
    expect(bucketDate("2026-12-08", "week")).toBe("2026-12-07");
    expect(bucketDate("2026-12-08", "year")).toBe("2026");
  });

  it("avg, min, max, median, countDistinct", () => {
    const r = run({
      groupBy: ["status"],
      aggregates: [
        { fn: "avg", field: "soldValue", as: "avg" },
        { fn: "min", field: "createdAt", as: "first" },
        { fn: "max", field: "soldValue", as: "max" },
        { fn: "median", field: "soldValue", as: "median" },
        { fn: "countDistinct", field: "client", as: "clients" },
      ],
      sort: [{ field: "status", dir: "asc" }],
    });
    const inProgress = r.rows.find((row) => row.status === "In Progress")!;
    expect(inProgress.avg).toBe(3000);
    expect(inProgress.first).toBe("2026-10-05");
    expect(inProgress.max).toBe(5000);
    expect(inProgress.median).toBe(3000);
    expect(inProgress.clients).toBe(2);
  });

  it("ratio is null when denominator is noise", () => {
    const r = run({ filters: { field: "address", op: "eq", value: "4 Bud Way" }, groupBy: ["client"], aggregates: [{ fn: "ratio", field: "margin", by: "soldValue", as: "pct" }] });
    expect(r.rows[0].pct).toBeNull();
  });

  it("sort on a column that does not exist in grouped result is rejected", () => {
    expect(() => run({ groupBy: ["client"], sort: [{ field: "margin", dir: "asc" }] })).toThrow(QueryError);
  });
});

describe("formatting and helpers", () => {
  it("formats money/percent/null", () => {
    const r = run({ select: ["address", "soldValue", "marginPct"], filters: { field: "address", op: "eq", value: "44 Central" } });
    expect(formatRow(r.rows[0], r.columns)).toEqual({ address: "44 Central", soldValue: "$8,000.00", marginPct: "50.0%" });
    const bud = run({ select: ["marginPct"], filters: { field: "address", op: "eq", value: "4 Bud Way" } });
    expect(formatRow(bud.rows[0], bud.columns).marginPct).toBeNull();
  });
  it("resolveDateValue", () => {
    expect(resolveDateValue("today", NOW)).toBe("2026-12-08");
    expect(resolveDateValue("-7d", NOW)).toBe("2026-12-01");
    expect(resolveDateValue("startOfMonth", NOW)).toBe("2026-12-01");
    expect(resolveDateValue("2026-02-03T10:00:00Z", NOW)).toBe("2026-02-03");
    expect(resolveDateValue("garbage", NOW)).toBeNull();
  });
});
