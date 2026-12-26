import { expect, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import { aiConsentCardsClient, aiConsentForCards } from "./ai-consent-cards";
import { createAiConsentGate, type AiConsentStatus } from "./ai-consent-gate";

const VERSION = "a".repeat(64);
const status = (granted: boolean): AiConsentStatus => ({
  required: !granted,
  disclosure: {
    version: VERSION,
    title: "Allow sharing with AI providers?",
    body: "Text",
    providers: ["Anthropic"],
    privacyUrl: "https://example.com/privacy",
  },
  consent: granted
    ? { version: VERSION, grantedAt: "2026-11-26T17:00:00.000Z", platform: "ios" }
    : null,
});
const refused = () =>
  new OpenGeniApiError(
    403,
    JSON.stringify({
      error: { message: "Allow it first.", details: { code: "ai_processing_consent_required" } },
    }),
    { mutation: true },
  );
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A server that refuses answers without the permission, and the app's own gate to it. */
function app(granted: boolean) {
  const server = { granted, sent: [] as string[], refusals: 0 };
  const gate = createAiConsentGate({
    read: async () => status(server.granted),
    grant: async () => {
      server.granted = true;
      return status(true);
    },
    withdraw: async () => status(false),
  });
  const send = (name: string) => async () => {
    if (!server.granted) {
      server.refusals += 1;
      // As the app hears of every refusal (`watchAiConsentRefusals`).
      void gate.refused();
      throw refused();
    }
    server.sent.push(name);
    return name;
  };
  const client = aiConsentCardsClient(
    {
      answerDecisionCard: send("card"),
      sendApprovalDecision: send("approval"),
      approveWithWorkspaceAccess: send("approval with access"),
      submitHumanInputResponse: send("question"),
      takeBackDecisionCardAnswer: send("back"),
      listEventPage: async () => ({ events: [] }),
    } as never,
    gate,
  );
  return { client, gate, server };
}

test("the stack asks only for what is known to be missing", async () => {
  const { gate } = app(false);
  const permission = aiConsentForCards(gate);
  // Nobody waits for the first read: the server has the last word.
  expect(permission.missing()).toBe(false);
  await gate.refresh();
  expect(permission.missing()).toBe(true);
  const asked = permission.ask();
  await tick();
  expect(gate.snapshot().prompt).not.toBeNull();
  gate.allow();
  expect(await asked).toBe(true);
  expect(permission.missing()).toBe(false);
});

for (const [name, call] of [
  ["card", "answerDecisionCard"],
  ["approval", "sendApprovalDecision"],
  ["approval with access", "approveWithWorkspaceAccess"],
  ["question", "submitHumanInputResponse"],
] as const) {
  test(`an answer refused for want of it goes out once allowed: ${name}`, async () => {
    const { client, gate, server } = app(false);
    const sent = (client[call] as () => Promise<unknown>)();
    await tick();
    expect(gate.snapshot().prompt).not.toBeNull();
    expect(server.sent).toEqual([]);
    gate.allow();
    expect(await sent).toBe(name);
    expect(server).toMatchObject({ sent: [name], refusals: 1 });
    expect(gate.snapshot().prompt).toBeNull();
  });
}

test("after Not now it is refused, and nothing is sent", async () => {
  const { client, gate, server } = app(false);
  const sent = (client.answerDecisionCard as () => Promise<unknown>)().catch(
    (error: unknown) => error,
  );
  await tick();
  gate.dismiss();
  expect(await sent).toBeInstanceOf(OpenGeniApiError);
  expect(server).toMatchObject({ sent: [], refusals: 1 });
});

test("taking an answer back says at once that it was refused", async () => {
  const { client, gate, server } = app(false);
  await expect((client.takeBackDecisionCardAnswer as () => Promise<unknown>)()).rejects.toThrow();
  expect(server.sent).toEqual([]);
  await tick();
  expect(gate.snapshot().prompt).not.toBeNull();
});
