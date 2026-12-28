import { describe, expect, test } from "bun:test";

import { evaluateFormula } from "../src/spreadsheet-formula";
import { parseCellAddress } from "../src/spreadsheet-address";
import type { FormulaResult } from "../src/spreadsheet-types";

/** The expected values are what the calculation kernel answers for the same formula and cells. */
function evaluate(formula: string, cells: Record<string, FormulaResult> = {}): FormulaResult {
  const byAddress = new Map(
    Object.entries(cells).map(([name, value]) => {
      const { row, col } = parseCellAddress(name);
      return [`${row}:${col}`, value];
    }),
  );
  return evaluateFormula(formula, {
    currentSheetName: "Sheet1",
    getCell: (_sheet, { row, col }) => byAddress.get(`${row}:${col}`) ?? null,
  });
}

describe("formula values", () => {
  test("text that is blank is not a number in totals", () => {
    const cells = { A1: 10, A2: "", A3: "  ", A4: 20 };
    expect(evaluate("=AVERAGE(A1:A4)", cells)).toBe(15);
    expect(evaluate("=MIN(A1:A4)", cells)).toBe(10);
    expect(evaluate("=COUNT(A1:A4)", cells)).toBe(2);
    expect(evaluate("=COUNTA(A1:A5)", cells)).toBe(4);
  });

  test("LEFT, RIGHT and MID count characters", () => {
    expect(evaluate('=LEFT("👍ok",1)')).toBe("👍");
    expect(evaluate('=RIGHT("ok👍",1)')).toBe("👍");
    expect(evaluate('=MID("a👍b",2,1)')).toBe("👍");
    expect(evaluate('=RIGHT("abc",0)')).toBe("");
    expect(evaluate('=RIGHT("abc",9)')).toBe("abc");
    expect(evaluate('=RIGHT("abcd",2.9)')).toBe("cd");
    expect(evaluate('=LEFT("abc",-1)')).toBe("#VALUE!");
    expect(evaluate('=MID("abc",0,2)')).toBe("#VALUE!");
  });

  test("AND and OR look at every cell of a range", () => {
    const cells = { A1: true, A2: false, A3: true, B1: false, B2: true };
    expect(evaluate("=AND(A1:A3)", cells)).toBe(false);
    expect(evaluate("=OR(B1:B2)", cells)).toBe(true);
    expect(evaluate("=AND(A1,A3)", cells)).toBe(true);
  });

  test("a lookup that finds a blank cell is not an error", () => {
    const cells = { A1: "a", A2: "b", B1: 1 };
    expect(evaluate("=INDEX(A1:B2,2,2)", cells)).toBeNull();
    expect(evaluate("=INDEX(A1:B2,3,1)", cells)).toBe("#REF!");
    expect(evaluate("=INDEX(A1:B2,0,1)", cells)).toBe("#REF!");
    expect(evaluate('=XLOOKUP("b",A1:A2,B1:B2)', cells)).toBeNull();
    expect(evaluate('=XLOOKUP("c",A1:A2,B1:B2,"none")', cells)).toBe("none");
  });

  test("lookup modes that are not supported don't answer as an exact lookup", () => {
    const cells = { A1: 1, A2: 2, B1: "x", B2: "y" };
    expect(evaluate("=MATCH(2,A1:A2,0)", cells)).toBe(2);
    expect(evaluate("=MATCH(2,A1:A2,1)", cells)).toBe("#N/A");
    expect(evaluate('=XLOOKUP(2,A1:A2,B1:B2,"",0,1)', cells)).toBe("y");
    expect(evaluate('=XLOOKUP(2,A1:A2,B1:B2,"",-1)', cells)).toBe("#N/A");
    expect(evaluate('=XLOOKUP(2,A1:A2,B1:B2,"",0,-1)', cells)).toBe("#VALUE!");
  });

  test("a date compares by its serial number", () => {
    const cells = { A1: new Date("2026-01-02T00:00:00Z"), A2: "text" };
    expect(evaluate("=A1>46023", cells)).toBe(true);
    expect(evaluate("=A1<46025", cells)).toBe(true);
    expect(evaluate("=A1=DATE(2026,1,2)", cells)).toBe(true);
    expect(evaluate("=A2>5", cells)).toBe("#VALUE!");
    expect(evaluate('="apple"<"Banana"')).toBe(true);
  });
});
