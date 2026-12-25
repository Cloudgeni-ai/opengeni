import { expect, test } from "bun:test";
import { parseEditableArtifactImportFormulaValues } from "../src/editable-artifacts";

const none = { cells: [], more: 0 };

test("reads the cells an import note names", () => {
  const values = {
    saved: { cells: ["Budget!D2:D50"], more: 3 },
    empty: { cells: ["Budget!E2"], more: 0 },
  };
  expect(parseEditableArtifactImportFormulaValues(values)).toEqual(values);
  expect(parseEditableArtifactImportFormulaValues({ ...values, fromANewerServer: true })).toEqual(
    values,
  );
});

test("skips a note that names no cell or is malformed", () => {
  for (const malformed of [
    undefined,
    null,
    [],
    {},
    { saved: none, empty: none },
    { saved: { cells: ["A!B1"], more: 0 } },
    { saved: { cells: ["A!B1"], more: -1 }, empty: none },
    { saved: { cells: ["A!B1"], more: 1.5 }, empty: none },
    { saved: { cells: [""], more: 0 }, empty: none },
    { saved: { cells: [7], more: 0 }, empty: none },
    { saved: { cells: ["x".repeat(129)], more: 0 }, empty: none },
    { saved: { cells: Array.from({ length: 31 }, () => "A!B1"), more: 0 }, empty: none },
  ]) {
    expect(parseEditableArtifactImportFormulaValues(malformed)).toBeUndefined();
  }
});
