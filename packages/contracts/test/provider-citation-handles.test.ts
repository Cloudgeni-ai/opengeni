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

  test("ends a handle that never closed at the line break or space after it", () => {
    expect(
      withoutProviderCitationHandles(`First. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph.`),
    ).toBe("First.\n\nNext paragraph.");
    expect(
      withoutProviderCitationHandles(`Rates rose ${OPEN}cite${SEP}turn4search2 last year.\nDone`),
    ).toBe("Rates rose last year.\nDone");
    expect(withoutProviderCitationHandles(`Notes ${OPEN}filecite${SEP}turn3file0\n- item`)).toBe(
      "Notes\n- item",
    );
    // Only the handle goes: the word "cite", links and other text stay.
    expect(
      withoutProviderCitationHandles(
        `Please cite [it](https://example.com/a?b=1). ${OPEN}cite${SEP}${SEP}\n\nThen cite again.`,
      ),
    ).toBe("Please cite [it](https://example.com/a?b=1).\n\nThen cite again.");
    // A closing delimiter after the line break is stray: both paragraphs stay.
    expect(
      withoutProviderCitationHandles(
        `We cite sources. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph.${CLOSE}`,
      ),
    ).toBe("We cite sources.\n\nNext paragraph.");
    expect(
      withoutProviderCitationHandles(
        `We cite sources. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph. ${handle("turn1search0")} End.`,
      ),
    ).toBe("We cite sources.\n\nNext paragraph. End.");
  });
});

describe("ProviderCitationHandleStream", () => {
  const texts = [
    `It applies from 1 July. ${CAPTURED_HANDLE}`,
    `Prices rose. ${handle("turn0search3", "turn1view0")} They fell later.\n\n## Next\n- a ${handle("turn2open0")}\n- b`,
    `See the notes ${OPEN}filecite${SEP}turn3file0${CLOSE}. Then ${handle("turn4fetch0")} done.`,
    `First. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph, cite it ${OPEN}cite${SEP}turn1search0 here.\nEnd ${CAPTURED_HANDLE}`,
    `We cite sources. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph.${CLOSE}`,
    `We cite sources. ${OPEN}cite${SEP}${SEP}\n\nNext paragraph. ${handle("turn1search0", "turn2view0")} End ${OPEN}cite${SEP}turn3`,
  ];

  function streamed(fragments: readonly string[]): string {
    const stream = new ProviderCitationHandleStream();
    return fragments.map((fragment) => stream.push(fragment)).join("") + stream.finish();
  }

  test("finishes plain text and bare references without leaking prefixes", () => {
    for (const text of [
      "file",
      "cite",
      "We cite",
      "fileciteturn9",
      "Excited.\n  ",
      "citeturn2search",
    ]) {
      expect(streamed([...text])).toBe(text);
    }
    const stream = new ProviderCitationHandleStream();
    expect(stream.push("Look here. fileci")).toBe("Look here.");
    expect(stream.push("teturn1search1")).toBe("");
    expect(stream.push("22turn4vie")).toBe("");
    expect(stream.push("w1! Please cite")).toBe("! Please");
    expect(stream.finish()).toBe(" cite");
    expect(stream.finish()).toBe("");
  });

  test("joined fragments are the cleaned text, wherever the text is split", () => {
    expect(withoutProviderCitationHandles(texts[3]!)).toBe(
      "First.\n\nNext paragraph, cite it here.\nEnd",
    );
    expect(withoutProviderCitationHandles(texts[4]!)).toBe("We cite sources.\n\nNext paragraph.");
    expect(withoutProviderCitationHandles(texts[5]!)).toBe(
      "We cite sources.\n\nNext paragraph. End",
    );
    for (const text of texts) {
      const clean = withoutProviderCitationHandles(text);
      expect(clean).not.toMatch(/turn|[\uE200-\uE202]|cite(?!\s)|cite$/u);
      // A handle still open at the end is held, and dropped when the message
      // completes, as the completed text drops it.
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

  test("shows the text after a handle that never closed as soon as it arrives", () => {
    const stream = new ProviderCitationHandleStream();
    expect(stream.push(`First. ${OPEN}cite${SEP}`)).toBe("First.");
    expect(stream.push(SEP)).toBe("");
    expect(stream.push("\n\nNext")).toBe("\n\nNext");
    expect(stream.push(" paragraph.")).toBe(" paragraph.");
    const split = new ProviderCitationHandleStream();
    expect(split.push(`First. ${OPEN}cite${SEP}${SEP}\n`)).toBe("First.");
    expect(split.push("\nNext paragraph.")).toBe("\n\nNext paragraph.");
  });

  test("stops holding an opening delimiter that never closes", () => {
    const stream = new ProviderCitationHandleStream();
    expect(stream.push(`Odd ${OPEN}`)).toBe("Odd");
    expect(stream.push("x".repeat(600))).toBe(` ${"x".repeat(600)}`);
  });
});
