import { expect, test } from "bun:test";
import { readProviderRefusal } from "../src/provider-refusal";

test("reads the provider's category and explanation, either of which may be missing", () => {
  expect(
    readProviderRefusal({ type: "refusal", category: "cyber", explanation: "Synthetic reason." }),
  ).toEqual({ category: "cyber", explanation: "Synthetic reason." });
  expect(readProviderRefusal({ category: "cyber", explanation: null })).toEqual({
    category: "cyber",
    explanation: null,
  });
  expect(readProviderRefusal({ explanation: "Synthetic reason." })).toEqual({
    category: null,
    explanation: "Synthetic reason.",
  });
  for (const empty of [undefined, null, "cyber", ["cyber"], {}, { category: "", explanation: " " }])
    expect(readProviderRefusal(empty)).toBeNull();
  expect(readProviderRefusal({ category: 7, explanation: { text: "x" } })).toBeNull();
});

test("keeps only bounded text that PostgreSQL can store", () => {
  expect(readProviderRefusal({ explanation: "a\u0000b \ud800 c" })?.explanation).toBe(
    "ab \ufffd c",
  );
  const long = readProviderRefusal({ category: "c".repeat(500), explanation: "😀".repeat(9_000) });
  expect(long?.category).toHaveLength(128);
  expect(Array.from(long!.explanation!)).toHaveLength(4_000);
  expect(long!.explanation!.endsWith("😀")).toBe(true);
});
