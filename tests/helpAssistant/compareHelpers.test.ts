import { marginPctLabel, onlyNegativeMargin, sortEntries } from "../../src/helpAssistant/skills/compareHelpers";

const e = (margin: number | undefined): { raw: Record<string, number> } => ({ raw: margin === undefined ? {} : { margin } });

describe("marginPctLabel", () => {
  it("formats a normal percentage", () => expect(marginPctLabel(1000, 0.2534)).toBe("25.3%"));
  it("keeps negative percentages", () => expect(marginPctLabel(1000, -1.096)).toBe("-109.6%"));
  it("returns n/a when sold value is noise", () => {
    expect(marginPctLabel(0, 0)).toBe("n/a");
    expect(marginPctLabel(0.01, -218031.477)).toBe("n/a");
  });
  it("returns n/a for non-finite input", () => {
    expect(marginPctLabel(NaN, 1)).toBe("n/a");
    expect(marginPctLabel(100, Infinity)).toBe("n/a");
  });
});

describe("sortEntries", () => {
  const list = [e(5), e(-2), e(undefined), e(10)];
  it("sorts descending with missing last", () => expect(sortEntries(list, "margin", false).map((x) => x.raw.margin)).toEqual([10, 5, -2, undefined]));
  it("sorts ascending with missing last", () => expect(sortEntries(list, "margin", true).map((x) => x.raw.margin)).toEqual([-2, 5, 10, undefined]));
  it("does not mutate the input", () => {
    const copy = [...list];
    sortEntries(list, "margin", true);
    expect(list).toEqual(copy);
  });
});

describe("onlyNegativeMargin", () => {
  it("keeps only losses", () => expect(onlyNegativeMargin([e(5), e(-2), e(0), e(undefined)]).map((x) => x.raw.margin)).toEqual([-2]));
});
