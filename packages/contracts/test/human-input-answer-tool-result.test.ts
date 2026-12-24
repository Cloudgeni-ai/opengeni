import { describe, expect, test } from "bun:test";
import {
  HUMAN_INPUT_AGENT_DECIDES_NOTE,
  humanInputAnswerToolResult,
  type HumanInputResponse,
} from "../src/index";

const requestId = "11111111-1111-4111-8111-111111111111";

describe("what the model reads as the answer to its question", () => {
  test("a question left to the agent carries the note after the response", () => {
    expect(
      humanInputAnswerToolResult({
        requestId,
        response: { outcome: "skipped", agentDecides: true },
      }),
    ).toBe(
      `{"requestId":"${requestId}","outcome":"skipped","agentDecides":true,"note":${JSON.stringify(HUMAN_INPUT_AGENT_DECIDES_NOTE)}}`,
    );
  });

  test("an ordinary skip and an answer are the response as given, without the note", () => {
    const answered: HumanInputResponse = {
      outcome: "answered",
      answers: [{ questionId: "send", values: ["draft"] }],
    };
    expect(humanInputAnswerToolResult({ requestId, response: { outcome: "skipped" } })).toBe(
      `{"requestId":"${requestId}","outcome":"skipped"}`,
    );
    expect(humanInputAnswerToolResult({ requestId, response: answered })).toBe(
      JSON.stringify({ requestId, ...answered }),
    );
  });
});
