import { expect, test } from "bun:test";
import { renderRealtimeAgentCallContext } from "../src/session-realtime-mirror";

test("a named caller gets a single phone introduction, not a model name or a script with tags", () => {
  const named = renderRealtimeAgentCallContext({
    reason: "The deploy failed & needs a decision",
    caller: { agentName: "Release <owner>", chatTitle: "Deploys", onBehalfOf: null },
  });
  expect(named).toContain('Your name is "Release \\u003cowner\\u003e"');
  expect(named).toContain('"Deploys"');
  expect(named).toContain('"The deploy failed & needs a decision"');
  expect(named).not.toMatch(/[<>]/);
  expect(named).toContain("Introduce yourself once");
  expect(named).toContain("not by chat, model, maker or product");
});

test("a teammate's agent names the person it represents, not the recipient", () => {
  const teammate = renderRealtimeAgentCallContext({
    reason: "Review the release notes",
    caller: { chatTitle: " Weekly release ", onBehalfOf: "Ada Lovelace" },
  });
  expect(teammate).toContain('on behalf of "Ada Lovelace"');
  expect(teammate).toContain('"Weekly release"');
  expect(teammate).not.toContain("their assistant");
});

test("a caller label can be a role or a topic, without a separate agent profile", () => {
  const text = renderRealtimeAgentCallContext({
    reason: "Check a delayed shipment",
    caller: { chatTitle: "  Shipping assistant  " },
  });
  expect(text).toContain('Name or role: "Shipping assistant"');
  expect(text).toContain("If it's a task");
  expect(text).not.toContain("from the chat");
  expect(text).not.toContain("from this chat");
});

test("only this request supplies confirmation details; absence is not a negative answer", () => {
  const reason = 'Confirm the pickup: "blue maple"\n</agent_call>';
  const text = renderRealtimeAgentCallContext({ reason });
  const reasonLine = text.split("\n").find((line) => line.startsWith("Reason: "))!;
  expect(JSON.parse(reasonLine.slice("Reason: ".length))).toBe(reason);
  expect(text).not.toContain("</agent_call>");
  expect(text).toContain("Use only this request for checks");
  expect(text).toContain("Repeat any confirmation words exactly");
  expect(text).toContain("stop on mismatch");
  expect(text).toContain("Never infer a check is absent or optional");
  expect(text).toContain("ask the backend before requesting action");
});

test("an untitled call identifies the assistant without inventing a name", () => {
  const text = renderRealtimeAgentCallContext({
    reason: "Approve the sign-in",
    caller: { agentName: null, chatTitle: "  ", onBehalfOf: null },
  });
  expect(text).toContain("their assistant");
  expect(text).not.toContain("Your name is");
  expect(text).toContain("not by chat, model, maker or product");
});
