import { describe, expect, test } from "bun:test";
import {
  ProviderCitationHandleStream,
  withoutProviderCitationHandles,
} from "../src/provider-citation-handles";

// Built from escapes so the private-use delimiters are visible in review.
const OPEN = "\uE200";
const SEP = "\uE202";
const CLOSE = "\uE201";
const handle = (...references: string[]) =>
  `${OPEN}cite${references.map((reference) => `${SEP}${reference}`).join("")}${CLOSE}`;

/**
 * The UTF-8 bytes of a handle as a Codex model wrote it at the end of a
 * sentence after a hosted web search, copied from a stored message.
 */
const CAPTURED_HANDLE = Buffer.from(
  "ee888063697465ee88827475726e32313132383373656172636830ee8881",
  "hex",
).toString("utf8");

describe("withoutProviderCitationHandles", () => {
  test.each([
    [
      "one handle with the space before it",
      `It ends in March. ${handle("turn559410search0")}`,
      "It ends in March.",
    ],
    [
      "a handle with several references mid-paragraph",
      `The rule applies. ${handle("turn648869view0", "turn382080view0")}\n\n### Next`,
      "The rule applies.\n\n### Next",
    ],
    ["a file citation", `See the notes ${OPEN}filecite${SEP}turn3file0${CLOSE}.`, "See the notes."],
    [
      "a handle written as plain text",
      "It ends in March.citeturn0search1turn0news2\nUse v3.",
      "It ends in March.\nUse v3.",
    ],
    [
      "a handle still streaming",
      `The answer is 42. ${OPEN}cite${SEP}turn0sea`,
      "The answer is 42.",
    ],
    ["stray delimiters from a cut-short handle", `Before ${SEP} after${CLOSE}.`, "Before  after."],
  ] as const)("removes %s", (_label, text, visible) => {
    expect(withoutProviderCitationHandles(text)).toBe(visible);
  });

  test("keeps ordinary words and text without handles exactly", () => {
    const text = "We cite sources, and we are excited about citeable work.";
    expect(withoutProviderCitationHandles(text)).toBe(text);
  });

  test("removes the captured handle bytes", () => {
    expect(CAPTURED_HANDLE).toBe(handle("turn211283search0"));
    expect(withoutProviderCitationHandles(`It applies from 1 July. ${CAPTURED_HANDLE}`)).toBe(
      "It applies from 1 July.",
    );
  });
});

describe("ProviderCitationHandleStream", () => {
  const texts = [
    `It applies from 1 July. ${CAPTURED_HANDLE}`,
    `Prices rose. ${handle("turn0search3", "turn1view0")} They fell later.\n\n## Next\n- a ${handle("turn2open0")}\n- b`,
    `See the notes ${OPEN}filecite${SEP}turn3file0${CLOSE}. Then ${handle("turn4fetch0")} done.`,
  ];

  function streamed(fragments: readonly string[]): string {
    const stream = new ProviderCitationHandleStream();
    return fragments.map((fragment) => stream.push(fragment)).join("");
  }

  test("joined fragments are the cleaned text, wherever the text is split", () => {
    for (const text of texts) {
      const clean = withoutProviderCitationHandles(text);
      expect(clean).not.toContain("turn");
      expect(streamed([...text])).toBe(clean);
      for (let first = 0; first <= text.length; first += 1) {
        for (let second = first; second <= text.length; second += 7) {
          expect(
            streamed([text.slice(0, first), text.slice(first, second), text.slice(second)]),
          ).toBe(clean);
        }
      }
    }
  });

  test("releases ordinary text at once and holds only what may start a handle", () => {
    const stream = new ProviderCitationHandleStream();
    expect(stream.push("Plain words")).toBe("Plain words");
    expect(stream.push(" and more. ")).toBe(" and more.");
    expect(stream.push(`${OPEN}cite${SEP}turn21`)).toBe("");
    expect(stream.push(`1283search0${CLOSE}\n\nNext`)).toBe("\n\nNext");
  });

  test("stops holding an opening delimiter that never closes", () => {
    const stream = new ProviderCitationHandleStream();
    expect(stream.push(`Odd ${OPEN}`)).toBe("Odd");
    expect(stream.push("x".repeat(600))).toBe(` ${"x".repeat(600)}`);
  });
});
