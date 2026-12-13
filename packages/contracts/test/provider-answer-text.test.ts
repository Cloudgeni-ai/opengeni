import { describe, expect, test } from "bun:test";
import {
  ProviderAnswerMarkupDeltaFilter,
  ProviderAnswerMarkupStream,
  withoutProviderAnswerMarkup,
  withoutProviderAnswerMarkupInEventPayload,
} from "../src/provider-answer-text";

/**
 * The UTF-8 bytes of a citation handle as a Codex model wrote it at the end of
 * a sentence after a hosted web search, copied from a stored message.
 */
const HANDLE = Buffer.from(
  "ee888063697465ee88827475726e32313132383373656172636830ee8881",
  "hex",
).toString("utf8");
const GROUPED = "\uE200cite\uE202turn3search1\uE202turn3view0\uE201";
/** A source link as the hosted search returns it. */
const LINK = "https://www.example.org/permits/apply?lang=en&utm_source=openai";

/**
 * A handle the model never closed, ended by the paragraph break after it; a
 * stray closing delimiter comes later, after a complete handle.
 */
const UNCLOSED = "\uE200cite\uE202\uE202";
const ANSWER = `It applies from 1 July. ${HANDLE}\n\nApply here: [permits](${LINK}). ${GROUPED} Done. ${UNCLOSED}\n\nPlease cite the form ${GROUPED} today.\uE201`;
const CLEAN =
  "It applies from 1 July.\n\nApply here: [permits](https://www.example.org/permits/apply?lang=en). Done.\n\nPlease cite the form today.";

describe("withoutProviderAnswerMarkup", () => {
  test("removes citation handles and the search's link tracking, nothing else", () => {
    expect(withoutProviderAnswerMarkup(ANSWER)).toBe(CLEAN);
    const plain = "Keep https://example.com/a?utm_source=newsletter and `cite` as written.";
    expect(withoutProviderAnswerMarkup(plain)).toBe(plain);
  });
});

describe("withoutProviderAnswerMarkupInEventPayload", () => {
  test("cleans a completed message's text and a completed turn's output and reply", () => {
    const message = { text: ANSWER, messageId: "msg_1", phase: "final_answer" };
    expect(withoutProviderAnswerMarkupInEventPayload("agent.message.completed", message)).toEqual({
      text: CLEAN,
      messageId: "msg_1",
      phase: "final_answer",
    });
    expect(message.text).toBe(ANSWER);
    expect(
      withoutProviderAnswerMarkupInEventPayload("turn.completed", {
        output: ANSWER,
        reply: `Done. ${GROUPED}`,
        usage: { tokens: 3 },
      }),
    ).toEqual({ output: CLEAN, reply: "Done.", usage: { tokens: 3 } });
  });

  test("returns every other payload as the same object", () => {
    const clean = { text: "Nothing to remove." };
    expect(withoutProviderAnswerMarkupInEventPayload("agent.message.completed", clean)).toBe(clean);
    const userText = { text: `Quoted ${HANDLE} ${LINK}` };
    expect(withoutProviderAnswerMarkupInEventPayload("user.message", userText)).toBe(userText);
    const toolOutput = { output: `raw ${HANDLE} ${LINK}` };
    expect(withoutProviderAnswerMarkupInEventPayload("agent.toolCall.output", toolOutput)).toBe(
      toolOutput,
    );
    expect(withoutProviderAnswerMarkupInEventPayload("turn.completed", null)).toBeNull();
  });
});

describe("ProviderAnswerMarkupStream", () => {
  test("joined fragments are the cleaned text, wherever the text is split", () => {
    const streamed = (fragments: readonly string[]) => {
      const stream = new ProviderAnswerMarkupStream();
      return fragments.map((fragment) => stream.push(fragment)).join("");
    };
    expect(streamed([...ANSWER])).toBe(CLEAN);
    for (let first = 0; first <= ANSWER.length; first += 1) {
      for (let second = first; second <= ANSWER.length; second += 5) {
        expect(
          streamed([ANSWER.slice(0, first), ANSWER.slice(first, second), ANSWER.slice(second)]),
        ).toBe(CLEAN);
      }
    }
  });
});

describe("ProviderAnswerMarkupDeltaFilter", () => {
  test("cleans each message's deltas, drops held ones and keeps other events", () => {
    const filter = new ProviderAnswerMarkupDeltaFilter();
    const created = { type: "agent.toolCall.created", payload: { id: "call_1" } };
    const plain = { type: "agent.message.delta", payload: { text: "Hi", messageId: "b" } };
    const out = filter.filter([
      { type: "agent.message.delta", payload: { text: "Rule applies. ", messageId: "a" } },
      created,
      { type: "agent.message.delta", payload: { text: HANDLE.slice(0, 9), messageId: "a" } },
      plain,
      {
        type: "agent.message.delta",
        payload: { text: `${HANDLE.slice(9)} See ${LINK.slice(0, 50)}`, messageId: "a" },
      },
      {
        type: "agent.message.delta",
        payload: { text: `${LINK.slice(50)} now.`, messageId: "a", phase: "final_answer" },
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
        payload: { text: " See https://www.example.org/permits/apply", messageId: "a" },
      },
      {
        type: "agent.message.delta",
        payload: { text: "?lang=en now.", messageId: "a", phase: "final_answer" },
      },
      { type: "agent.message.completed", payload: { text: "ignored", messageId: "a" } },
    ]);
    expect(out[1]).toBe(created);
    expect(out[2]).toBe(plain);
  });
});
