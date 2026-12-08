import { compileExpression } from "../../src/helpAssistant/dataLayer/expression";
import { QueryError } from "../../src/helpAssistant/dataLayer/queryEngine";

const ev = (expr: string, row: Record<string, any> = {}) => compileExpression(expr).evaluate(row);

describe("expression evaluator", () => {
  it("arithmetic with precedence, parentheses, unary and power", () => {
    expect(ev("1 + 2 * 3")).toBe(7);
    expect(ev("(1 + 2) * 3")).toBe(9);
    expect(ev("-2 ^ 2")).toBe(-4); // unário aplica depois da potência? usamos -(2^2)? veja abaixo
    expect(ev("2 ^ 3 ^ 2")).toBe(512);
    expect(ev("10 % 4")).toBe(2);
    expect(ev("-(3 + 1)")).toBe(-4);
  });

  it("reads columns; null propagates; division by zero is null", () => {
    expect(ev("(sold - cost) / sold * 100", { sold: 200, cost: 150 })).toBe(25);
    expect(ev("a + b", { a: 1, b: null })).toBeNull();
    expect(ev("a / b", { a: 1, b: 0 })).toBeNull();
    expect(ev("missing + 1", {})).toBeNull();
  });

  it("comparisons and logic", () => {
    expect(ev("a > 1 && b < 5", { a: 2, b: 3 })).toBe(true);
    expect(ev("a > 1 && b < 5", { a: 2, b: 9 })).toBe(false);
    expect(ev("a > 1 || b < 5", { a: 0, b: 3 })).toBe(true);
    expect(ev("!(a == 1)", { a: 2 })).toBe(true);
    expect(ev("a > 1", { a: null })).toBe(false);
  });

  it("functions", () => {
    expect(ev("abs(-3)")).toBe(3);
    expect(ev("round(2.456, 1)")).toBe(2.5);
    expect(ev("min(3, 1, 2)")).toBe(1);
    expect(ev("max(3, 1, 2)")).toBe(3);
    expect(ev("sqrt(9)")).toBe(3);
    expect(ev("sqrt(-1)")).toBeNull();
    expect(ev("log(0)")).toBeNull();
    expect(ev("clamp(15, 0, 10)")).toBe(10);
    expect(ev("if(a > 1, 10, 20)", { a: 2 })).toBe(10);
    expect(ev("if(a > 1, 10, 20)", { a: 0 })).toBe(20);
    expect(ev("coalesce(a, b, 7)", { a: null, b: null })).toBe(7);
    expect(ev("pct(25, 200)")).toBe(12.5);
    expect(ev("pct(25, 0.5)")).toBeNull();
    expect(ev("days(a, b)", { a: "2026-12-10", b: "2026-12-01" })).toBe(9);
    expect(ev("days(a, b)", { a: "x", b: "2026-12-01" })).toBeNull();
  });

  it("lists identifiers", () => {
    expect(compileExpression("(soldValue - totalCost) / max(soldValue, 1)").identifiers.sort()).toEqual(["soldValue", "totalCost"]);
  });

  it("rejects anything that is not plain math (no code execution)", () => {
    for (const bad of ["process.exit()", "a; b", "a['x']", "`x`", "1 +", "(1", "foo(1)", "a = 1", "require('fs')", "", "x".repeat(400)]) {
      expect(() => compileExpression(bad)).toThrow(QueryError);
    }
  });

  it("never reads prototype properties of the row", () => {
    expect(ev("constructor", {})).toBeNull();
    expect(ev("__proto__", {})).toBeNull();
    expect(ev("toString == 1", {})).toBe(false);
  });

  it("rejects deeply nested expressions", () => {
    expect(() => compileExpression("(".repeat(60) + "1" + ")".repeat(60))).toThrow(QueryError);
  });
});
