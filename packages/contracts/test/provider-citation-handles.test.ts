import { describe, expect, test } from "bun:test";
import {
  ProviderCitationHandleDeltaFilter,
  ProviderCitationHandleStream,
  withoutProviderCitationHandles,
  withoutProviderCitationHandlesInEventPayload,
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

describe("withoutProviderCitationHandlesInEventPayload", () => {
  test("cleans a completed message's text and a completed turn's output and reply", () => {
    const text = `It applies from 1 July. ${CAPTURED_HANDLE}\n\nNext step.`;
    const message = { text, messageId: "msg_1", phase: "final_answer" };
    expect(withoutProviderCitationHandlesInEventPayload("agent.message.completed", message)).toEqual(
      { text: "It applies from 1 July.\n\nNext step.", messageId: "msg_1", phase: "final_answer" },
    );
    expect(message.text).toBe(text);
    expect(
      withoutProviderCitationHandlesInEventPayload("turn.completed", {
        output: text,
        reply: `Done. ${handle("turn0search3", "turn1view0")}`,
        usage: { tokens: 3 },
      }),
    ).toEqual({
      output: "It applies from 1 July.\n\nNext step.",
      reply: "Done.",
      usage: { tokens: 3 },
    });
  });

  test("returns every other payload as the same object", () => {
    const clean = { text: "Nothing to remove." };
    expect(withoutProviderCitationHandlesInEventPayload("agent.message.completed", clean)).toBe(
      clean,
    );
    const userText = { text: `Quoted ${CAPTURED_HANDLE}` };
    expect(withoutProviderCitationHandlesInEventPayload("user.message", userText)).toBe(userText);
    const toolOutput = { output: `raw ${CAPTURED_HANDLE}` };
    expect(withoutProviderCitationHandlesInEventPayload("agent.toolCall.output", toolOutput)).toBe(
      toolOutput,
    );
    expect(withoutProviderCitationHandlesInEventPayload("turn.completed", null)).toBeNull();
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
          expect(streamed([text.slice(0, first), text.slice(first, second), text.slice(second)])).toBe(
            clean,
          );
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

describe("ProviderCitationHandleDeltaFilter", () => {
  test("cleans each message's deltas, drops held ones and keeps other events", () => {
    const filter = new ProviderCitationHandleDeltaFilter();
    const created = { type: "agent.toolCall.created", payload: { id: "call_1" } };
    const plain = { type: "agent.message.delta", payload: { text: "Hi", messageId: "b" } };
    const out = filter.filter([
      { type: "agent.message.delta", payload: { text: "Rule applies. ", messageId: "a" } },
      created,
      { type: "agent.message.delta", payload: { text: CAPTURED_HANDLE.slice(0, 9), messageId: "a" } },
      plain,
      {
        type: "agent.message.delta",
        payload: { text: `${CAPTURED_HANDLE.slice(9)} Done.`, messageId: "a", phase: "final_answer" },
      },
      { type: "agent.message.completed", payload: { text: "ignored", messageId: "a" } },
      { type: "agent.message.delta", payload: { text: " ", messageId: "a" } },
    ]);
    expect(out).toEqual([
      { type: "agent.message.delta", payload: { text: "Rule applies.", messageId: "a" } },
      created,
      plain,
      {
        type: "agent.message.delta",
        payload: { text: " Done.", messageId: "a", phase: "final_answer" },
      },
      { type: "agent.message.completed", payload: { text: "ignored", messageId: "a" } },
    ]);
    expect(out[1]).toBe(created);
    expect(out[2]).toBe(plain);
  });
});
