import { expect, test } from "bun:test";
import { renderRealtimeAgentCallContext } from "../src/session-realtime-mirror";

test("an answered agent call tells the voice who is calling, so it never falls back to its model's name", () => {
  const named = renderRealtimeAgentCallContext({
    reason: "The deploy failed & needs a decision",
    caller: { agentName: "Release <owner>", chatTitle: "Deploys", onBehalfOf: null },
  });
  expect(named).toContain(
    [
      "  <caller>",
      "    <agent_name>Release &lt;owner&gt;</agent_name>",
      "    <chat_title>Deploys</chat_title>",
      "  </caller>",
      "  <reason>The deploy failed &amp; needs a decision</reason>",
    ].join("\n"),
  );
  expect(named).toContain("Never introduce yourself by the name of a model");
  expect(named).toContain("such as ChatGPT");

  const teammate = renderRealtimeAgentCallContext({
    reason: "Review the release notes",
    caller: { chatTitle: " Weekly release ", onBehalfOf: "Ada Lovelace" },
  });
  expect(teammate).toContain("    <chat_title>Weekly release</chat_title>");
  expect(teammate).toContain("    <on_behalf_of>Ada Lovelace</on_behalf_of>");
  expect(teammate).not.toContain("<agent_name>");
});

test("a call from an untitled chat has no caller block but still forbids a model's name", () => {
  const text = renderRealtimeAgentCallContext({
    reason: "Approve the sign-in",
    caller: { agentName: null, chatTitle: "  ", onBehalfOf: null },
  });
  expect(text).not.toContain("<caller>");
  expect(text).toContain("or simply their agent");
  expect(text).toContain("Never introduce yourself by the name of a model");
});
