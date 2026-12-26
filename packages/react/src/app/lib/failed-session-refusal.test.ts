import { expect, test } from "bun:test";
import { CLAUDE_REFUSAL_MESSAGE } from "@opengeni/contracts/provider-refusal";
import type { Session } from "@opengeni/sdk";
import { summarizeSessionFailure } from "./events";
import { failedSessionCopy } from "./failed-session-copy";

function failure(payload: Record<string, unknown>) {
  const diagnostics = {
    eventId: "failure",
    sequence: 3,
    turnId: "turn",
    occurredAt: "2026-09-20T09:00:00.000Z",
    payload: { code: "provider_safety_refusal", ...payload },
  } as Session["failureDiagnostics"];
  return summarizeSessionFailure([], "failed", diagnostics);
}
const copy = (payload: Record<string, unknown>, refusalAdvice: boolean) =>
  failedSessionCopy(failure(payload), false, false, true, null, null, true, refusalAdvice);

const advice =
  "Claude refused this request. Trying again in this chat is often refused too. Narrow the task, or start a new chat.";
const generic = "The model provider declined this request.";

test("a Claude refusal says what the person can do and keeps Claude's reason under Details", () => {
  const refused = copy(
    {
      error: CLAUDE_REFUSAL_MESSAGE,
      providerRefusal: { category: "synthetic_policy", explanation: "Synthetic explanation." },
    },
    true,
  );
  expect(refused.reason).toBe(advice);
  expect(refused.detail).toStartWith(
    "Claude's reason: Synthetic explanation.\nCategory: synthetic_policy\n",
  );
  expect(refused.detail).toContain(CLAUDE_REFUSAL_MESSAGE);
});

test("a refusal without a reason still gets the advice", () => {
  const refused = copy({ error: CLAUDE_REFUSAL_MESSAGE }, true);
  expect(refused.reason).toBe(advice);
  expect(refused.detail).not.toMatch(/reason:|Category:/);
});

test("without the feature the text stays as before and never shows Claude's reason", () => {
  const providerRefusal = { category: "synthetic_policy", explanation: "Synthetic explanation." };
  const shown = copy({ error: CLAUDE_REFUSAL_MESSAGE, providerRefusal }, false);
  expect(shown.reason).toBe(generic);
  expect(shown).toEqual(copy({ error: CLAUDE_REFUSAL_MESSAGE }, false));
  expect(JSON.stringify(shown)).not.toContain("ynthetic");
});

test("another provider's refusal isn't called Claude's", () => {
  const error =
    "The model provider blocked this request through its safety systems. Automatic retries stopped.";
  expect(copy({ error }, true)).toEqual(copy({ error }, false));
  expect(copy({ error }, true).reason).toBe(generic);
});
