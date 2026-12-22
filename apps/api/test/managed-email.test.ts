import { afterEach, describe, expect, test } from "bun:test";

import { DEFAULT_MANAGED_EMAIL_FROM, type Settings } from "@opengeni/config";
import { createObservability } from "@opengeni/observability";
import {
  createManagedEmailTransport,
  InMemoryManagedEmailTransport,
  MANAGED_EMAIL_RECIPIENT_REFUSED,
  managedEmailSenderDomain,
  reservedRecipientDomain,
  resendErrorField,
  sesEndpointIsAws,
  SesManagedEmailTransport,
  type ManagedEmailObservability,
} from "../src/auth/managed-email";
import type { SesSendResult } from "@opengeni/runtime/aws-ses";
import {
  assertManagedEmailTransportMetadata,
  organizationUserSetupPayloadDigest,
  renderOrganizationUserSetupEmail,
  resolveOrganizationUserSetupDeliveryEmail,
} from "../src/auth/organization-user-setup";
import { testSettings } from "@opengeni/testing/settings";

const message = {
  kind: "organization_user_setup" as const,
  from: "Opengeni <invites@example.test>",
  to: "invited@example.test",
  subject: "Invitation",
  text: "Set up with bearer-only-link",
  html: "<p>Set up with bearer-only-link</p>",
  idempotencyKey: "stable-provider-key",
};

type LoggedLine = { level: "warn" | "error"; message: string; attributes: Record<string, unknown> };

function recordingObservability(): ManagedEmailObservability & { lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  return {
    lines,
    warn: (text, attributes = {}) => lines.push({ level: "warn", message: text, attributes }),
    error: (text, attributes = {}) => lines.push({ level: "error", message: text, attributes }),
  };
}

const RESEND_KEY = "re_fixture_SECRET_API_KEY_value";
const BEARER_LINK = "https://opengeni.test/reset?token=PRIVATE_RESET_TOKEN";

function resendSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...testSettings(),
    environment: "production",
    resendApiKey: RESEND_KEY,
    betterAuthSecret: "managed-email-diagnostics-secret-at-least-32-bytes",
    ...overrides,
  };
}

const resetMessage = (from: string) => ({
  kind: "password_reset" as const,
  from,
  to: "person@recipient.opengeni.ai",
  subject: "Reset your password",
  text: `Reset: ${BEARER_LINK}`,
  html: `<a href="${BEARER_LINK}">Reset</a>`,
});

const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

function answerResendWith(status: number, body: unknown): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

function expectNoSecrets(text: string): void {
  expect(text).not.toContain("person@recipient.opengeni.ai");
  expect(text).not.toContain("PRIVATE_RESET_TOKEN");
  expect(text).not.toContain(RESEND_KEY);
}

describe("managed email failure diagnostics", () => {
  test("a provider refusal logs one error with errorClass, status, name and sender domain", async () => {
    answerResendWith(403, {
      statusCode: 403,
      name: "validation_error",
      message: "The mail.opengeni.ai domain is not verified for person@recipient.opengeni.ai",
    });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "Example <auth@mail.example.test>" }),
      observability,
    );

    const result = await transport.send(resetMessage("Example <auth@mail.example.test>"));

    expect(result).toEqual({ status: "failed", errorClass: "validation_error" });
    expect(observability.lines).toHaveLength(1);
    const [line] = observability.lines;
    expect(line!.level).toBe("error");
    expect(line!.attributes).toEqual({
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "failed",
      deliveryErrorClass: "validation_error",
      emailKind: "password_reset",
      emailProvider: "resend",
      status: 403,
      providerErrorName: "validation_error",
      senderDomain: "mail.example.test",
      builtInSender: false,
    });
    expect(line!.message).toContain("password_reset email failed (validation_error)");
    expect(line!.message).toContain("Resend answered 403 validation_error");
    expect(line!.message).toContain("sender domain mail.example.test");
    expect(line!.message).not.toContain("built-in default sender");
    expectNoSecrets(JSON.stringify(line));
  });

  test("the built-in default sender refused by Resend says how to fix it", async () => {
    answerResendWith(403, { statusCode: 403, name: "validation_error", message: "not verified" });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(resendSettings(), observability);
    observability.lines.length = 0; // the startup warning is covered separately

    await transport.send(resetMessage(DEFAULT_MANAGED_EMAIL_FROM));

    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.attributes).toMatchObject({
      senderDomain: "mail.opengeni.ai",
      builtInSender: true,
    });
    expect(observability.lines[0]!.message).toContain("set OPENGENI_EMAIL_FROM");
  });

  test("a free-form provider error name never reaches the log", async () => {
    const freeForm = "Refused for person@recipient.opengeni.ai because PRIVATE_RESET_TOKEN ".repeat(
      4,
    );
    answerResendWith(422, { statusCode: 422, name: freeForm, message: "refused" });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@example.test" }),
      observability,
    );

    expect(await transport.send(resetMessage("auth@example.test"))).toEqual({
      status: "failed",
      errorClass: "provider_refused",
    });

    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.attributes).not.toHaveProperty("providerErrorName");
    expect(observability.lines[0]!.message).toContain("Resend answered 422 without an error name");
    expectNoSecrets(JSON.stringify(observability.lines[0]));
    expect(JSON.stringify(observability.lines[0]).toLowerCase()).not.toContain("recipient");
  });

  test("an ambiguous provider answer and a lost connection log outcome_unknown", async () => {
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@example.test" }),
      observability,
    );

    answerResendWith(503, { statusCode: 503, name: "internal_server_error", message: "down" });
    expect(await transport.send(resetMessage("auth@example.test"))).toEqual({
      status: "outcome_unknown",
      errorClass: "internal_server_error",
    });
    globalThis.fetch = (async () => {
      throw new TypeError("socket hang up");
    }) as unknown as typeof fetch;
    expect(await transport.send(resetMessage("auth@example.test"))).toMatchObject({
      status: "outcome_unknown",
    });

    expect(observability.lines.map((line) => line.attributes)).toEqual([
      expect.objectContaining({
        deliveryOutcome: "outcome_unknown",
        status: 503,
        providerErrorName: "internal_server_error",
        senderDomain: "example.test",
      }),
      expect.objectContaining({
        deliveryOutcome: "outcome_unknown",
        providerErrorName: "application_error",
      }),
    ]);
    expect(observability.lines[1]!.attributes).not.toHaveProperty("status");
    expect(observability.lines[1]!.message).toContain("Resend answered without a status");
  });

  test("a sent email logs nothing, and neither does operator-disabled delivery", async () => {
    answerResendWith(200, { id: "provider-message-1" });
    const observability = recordingObservability();
    const sending = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@example.test" }),
      observability,
    );
    expect(await sending.send(resetMessage("auth@example.test"))).toEqual({
      status: "sent",
      providerMessageId: "provider-message-1",
    });
    const disabled = createManagedEmailTransport(
      { ...testSettings(), environment: "production", managedEmailDelivery: "disabled" },
      observability,
    );
    await disabled.send(resetMessage(disabled.sender));
    expect(observability.lines).toEqual([]);
  });

  test("an unconfigured provider logs each undelivered email", async () => {
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      { ...testSettings(), environment: "production" },
      observability,
    );
    expect(await transport.send(resetMessage(transport.sender))).toEqual({
      status: "failed",
      errorClass: "provider_not_configured",
    });
    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.attributes).toMatchObject({
      emailProvider: "none",
      deliveryErrorClass: "provider_not_configured",
    });
    expect(observability.lines[0]!.message).toContain("no email provider is configured");
  });

  test("the structured log record keeps the diagnostic fields and nothing private", async () => {
    answerResendWith(403, {
      statusCode: 403,
      name: "validation_error",
      message: "The domain is not verified for person@recipient.opengeni.ai",
    });
    const printed: string[] = [];
    console.error = (...args: unknown[]) => printed.push(args.map(String).join(" "));
    const settings = resendSettings({
      emailFrom: "Example <auth@mail.example.test>",
      observabilityStructuredLogs: true,
    });
    const transport = createManagedEmailTransport(
      settings,
      createObservability(settings, { component: "api" }),
    );

    await transport.send(resetMessage("Example <auth@mail.example.test>"));

    const records = printed
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.errorClass === "ManagedEmailDeliveryError");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      level: "error",
      deliveryOutcome: "failed",
      deliveryErrorClass: "validation_error",
      emailKind: "password_reset",
      emailProvider: "resend",
      status: 403,
      providerErrorName: "validation_error",
      senderDomain: "mail.example.test",
      builtInSender: false,
    });
    expectNoSecrets(JSON.stringify(records[0]));
  });

  test("the structured log record keeps the refused field and the reserved-domain flag", async () => {
    answerResendWith(422, {
      statusCode: 422,
      name: "validation_error",
      message: "Invalid `to` field: person@recipient.opengeni.ai",
    });
    const printed: string[] = [];
    const originalConsoleWarn = console.warn;
    console.error = (...args: unknown[]) => printed.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => printed.push(args.map(String).join(" "));
    try {
      const settings = resendSettings({
        emailFrom: "Example <auth@mail.example.test>",
        observabilityStructuredLogs: true,
      });
      const transport = createManagedEmailTransport(
        settings,
        createObservability(settings, { component: "api" }),
      );
      await transport.send(resetMessage("Example <auth@mail.example.test>"));
      await transport.send({
        ...resetMessage("Example <auth@mail.example.test>"),
        to: "person@example.com",
      });
    } finally {
      console.warn = originalConsoleWarn;
    }

    const records = printed
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.errorClass === "ManagedEmailDeliveryError");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      deliveryErrorClass: MANAGED_EMAIL_RECIPIENT_REFUSED,
      emailProvider: "resend",
      providerErrorField: "to",
    });
    expect(records[1]).toMatchObject({
      level: "warn",
      deliveryErrorClass: MANAGED_EMAIL_RECIPIENT_REFUSED,
      emailProvider: "resend",
      reservedRecipientDomain: true,
    });
    expectNoSecrets(JSON.stringify(records));
    expect(JSON.stringify(records)).not.toContain("person@example.com");
  });
});

describe("managed email sender configuration", () => {
  test("warns at startup when a provider key is paired with the built-in default sender", () => {
    const observability = recordingObservability();
    createManagedEmailTransport(resendSettings(), observability);
    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.level).toBe("warn");
    expect(observability.lines[0]!.message).toContain(DEFAULT_MANAGED_EMAIL_FROM);
    expect(observability.lines[0]!.message).toContain("set OPENGENI_EMAIL_FROM");
    expect(observability.lines[0]!.message).not.toContain(RESEND_KEY);
  });

  test("does not warn for an operator sender or in local and test", () => {
    const observability = recordingObservability();
    createManagedEmailTransport(resendSettings({ emailFrom: "auth@example.test" }), observability);
    createManagedEmailTransport(resendSettings({ environment: "test" }), observability);
    createManagedEmailTransport(resendSettings({ environment: "local" }), observability);
    expect(observability.lines).toEqual([]);
  });

  test("parses the sender domain of both sender forms", () => {
    expect(managedEmailSenderDomain("Opengeni <auth@Mail.Example.test>")).toBe("mail.example.test");
    expect(managedEmailSenderDomain("auth@example.test")).toBe("example.test");
    expect(managedEmailSenderDomain("not an address")).toBeNull();
  });
});

describe("managed email transport", () => {
  test("Amazon SES delivery is selected by OPENGENI_MANAGED_EMAIL_DELIVERY=ses", () => {
    const transport = createManagedEmailTransport(
      {
        ...testSettings(),
        environment: "production",
        managedEmailDelivery: "ses",
        sesRegion: "eu-west-1",
        emailFrom: "Opengeni <opengeni@example.test>",
      },
      recordingObservability(),
    );
    expect(transport).toBeInstanceOf(SesManagedEmailTransport);
    expect(transport.sender).toBe("Opengeni <opengeni@example.test>");
    expect(transport.idempotency).toEqual({ scope: "ses-v2:eu-west-1", retentionSeconds: 1 });
    expect(() => assertManagedEmailTransportMetadata(transport)).not.toThrow();
  });

  const sesWith = (...answers: SesSendResult[]) => {
    const observability = recordingObservability();
    const sent: unknown[] = [];
    const transport = new SesManagedEmailTransport(
      {
        send: async (email) => {
          sent.push(email);
          return answers[Math.min(sent.length, answers.length) - 1]!;
        },
      },
      "Opengeni <opengeni@example.test>",
      "eu-west-1",
      "opengeni-set",
      observability,
      { retryDelaysMs: [0, 0] },
    );
    return { transport, observability, sent };
  };

  test("Amazon SES maps its answers to delivery results", async () => {
    const from = "Opengeni <opengeni@example.test>";
    const cases: [SesSendResult, unknown][] = [
      [
        { kind: "sent", messageId: "m-1" },
        { status: "sent", providerMessageId: "m-1" },
      ],
      [
        { kind: "answered", statusCode: 400, errorName: "MessageRejected" },
        { status: "failed", errorClass: "messagerejected" },
      ],
      [
        { kind: "answered", statusCode: 429, errorName: "TooManyRequestsException" },
        { status: "failed", errorClass: "provider_throttled" },
      ],
      [
        { kind: "answered", statusCode: 500, errorName: null },
        { status: "outcome_unknown", errorClass: "provider_ambiguous" },
      ],
      [
        { kind: "no_answer", errorName: "TimeoutError" },
        { status: "outcome_unknown", errorClass: "timeouterror" },
      ],
      [
        { kind: "no_credentials", errorName: "CredentialsProviderError" },
        { status: "failed", errorClass: "aws_credentials_unavailable" },
      ],
    ];
    for (const [answer, expected] of cases) {
      const { transport, sent } = sesWith(answer);
      expect(await transport.send(resetMessage(from))).toEqual(expected as never);
      // Throttled or without credentials, nothing was accepted: retried twice.
      const notAccepted =
        answer.kind === "no_credentials" ||
        (answer.kind === "answered" && answer.statusCode === 429);
      expect(sent).toHaveLength(notAccepted ? 3 : 1);
      expect(sent[0]).toEqual({
        from,
        to: "person@recipient.opengeni.ai",
        subject: "Reset your password",
        text: `Reset: ${BEARER_LINK}`,
        html: `<a href="${BEARER_LINK}">Reset</a>`,
        configurationSet: "opengeni-set",
      });
    }
  });

  test("Amazon SES retries a throttled send, and never sends one key twice", async () => {
    const throttled = sesWith(
      { kind: "answered", statusCode: 429, errorName: "TooManyRequestsException" },
      { kind: "sent", messageId: "m-2" },
    );
    const keyed = { ...resetMessage(throttled.transport.sender), idempotencyKey: "k-1" };
    expect(await throttled.transport.send(keyed)).toEqual({
      status: "sent",
      providerMessageId: "m-2",
    });
    expect(throttled.sent).toHaveLength(2);
    // Already sent: answered without calling SES again.
    expect(await throttled.transport.send(keyed)).toEqual({
      status: "sent",
      providerMessageId: "m-2",
    });
    expect(throttled.sent).toHaveLength(2);

    // SES may have accepted a send whose answer was lost, so it is not sent again.
    const lost = sesWith(
      { kind: "no_answer", errorName: "TimeoutError" },
      { kind: "sent", messageId: "m-3" },
    );
    const again = { ...resetMessage(lost.transport.sender), idempotencyKey: "k-2" };
    expect((await lost.transport.send(again)).status).toBe("outcome_unknown");
    expect(await lost.transport.send(again)).toEqual({
      status: "outcome_unknown",
      errorClass: "ses_not_resent",
    });
    expect(lost.sent).toHaveLength(1);

    // A refused send was not accepted, so the same key may be sent again.
    const refused = sesWith(
      { kind: "answered", statusCode: 400, errorName: "MessageRejected" },
      { kind: "sent", messageId: "m-4" },
    );
    const retry = { ...resetMessage(refused.transport.sender), idempotencyKey: "k-3" };
    expect((await refused.transport.send(retry)).status).toBe("failed");
    expect((await refused.transport.send(retry)).status).toBe("sent");
    expect(refused.sent).toHaveLength(2);
  });

  test("an Amazon SES refusal logs what to fix and nothing private", async () => {
    const { transport, observability } = sesWith({
      kind: "answered",
      statusCode: 400,
      errorName: "MessageRejected",
    });
    await transport.send(resetMessage(transport.sender));
    expect(observability.lines).toHaveLength(1);
    const [line] = observability.lines;
    expect(line!.attributes).toMatchObject({
      errorClass: "ManagedEmailDeliveryError",
      emailProvider: "ses",
      deliveryErrorClass: "messagerejected",
      status: 400,
      providerErrorName: "MessageRejected",
      senderDomain: "example.test",
    });
    expect(line!.message).toContain("Amazon SES answered 400 MessageRejected");
    expect(line!.message).toContain("verify the OPENGENI_EMAIL_FROM address or domain");
    expectNoSecrets(JSON.stringify(line));

    const denied = sesWith({ kind: "no_credentials", errorName: "CredentialsProviderError" });
    await denied.transport.send(resetMessage(denied.transport.sender));
    expect(denied.observability.lines[0]!.message).toContain("could not get AWS credentials");
  });

  test("Amazon SES refuses a changed sender without sending", async () => {
    const { transport, sent } = sesWith({ kind: "sent", messageId: "m" });
    expect(await transport.send(resetMessage("Other <other@example.test>"))).toEqual({
      status: "failed",
      errorClass: "sender_changed",
    });
    expect(sent).toEqual([]);
  });

  test("disabled delivery never sends, even where a provider would be selected", async () => {
    const transport = createManagedEmailTransport(
      {
        ...testSettings(),
        environment: "production",
        managedEmailDelivery: "disabled",
      },
      recordingObservability(),
    );
    expect(await transport.send(message)).toEqual({
      status: "failed",
      errorClass: "delivery_disabled",
    });
    expect(() => assertManagedEmailTransportMetadata(transport)).not.toThrow();
  });

  test("rejects malformed embedded-provider metadata before durable delivery", () => {
    expect(() =>
      assertManagedEmailTransportMetadata({
        sender: "Opengeni <invites@example.test>",
        idempotency: { scope: "Other Provider", retentionSeconds: 3_600 },
        send: async () => ({ status: "sent", providerMessageId: null }),
      }),
    ).toThrow("idempotency contract");
    expect(() =>
      assertManagedEmailTransportMetadata({
        sender: " Opengeni <invites@example.test>",
        idempotency: { scope: "test-provider-v1:account", retentionSeconds: 3_600.5 },
        send: async () => ({ status: "sent", providerMessageId: null }),
      }),
    ).toThrow("sender");
  });

  test("keeps local captures bounded, TTL-limited, and one-time readable", async () => {
    let now = 0;
    const transport = new InMemoryManagedEmailTransport({
      maxMessages: 2,
      ttlMs: 100,
      now: () => now,
    });
    await transport.send({ ...message, to: "first@example.test" });
    now = 1;
    await transport.send({ ...message, to: "second@example.test" });
    now = 2;
    await transport.send({ ...message, to: "third@example.test" });
    expect(transport.size()).toBe(2);
    expect(transport.take((capture) => capture.to === "first@example.test")).toBeNull();
    expect(transport.take((capture) => capture.to === "second@example.test")).toMatchObject({
      to: "second@example.test",
      idempotencyKey: "stable-provider-key",
    });
    expect(transport.take((capture) => capture.to === "second@example.test")).toBeNull();
    expect(transport.size()).toBe(1);
    now = 102;
    expect(transport.size()).toBe(0);
  });

  test("renders an escaped, frozen safe snapshot with a stable payload digest", async () => {
    const rendered = renderOrganizationUserSetupEmail({
      senderEmail: "Opengeni <invites@example.test>",
      recipientEmail: "invited@example.test",
      recipientName: "Ada <Admin>",
      organizationName: "R&D <Labs>",
      organizationRole: "admin",
      sharedWorkspaceAccess: [
        {
          workspaceId: crypto.randomUUID(),
          workspaceName: "Launch <Ops>",
          role: "viewer",
        },
      ],
      setupUrl: "https://opengeni.test/setup-account?token=secret-bearer",
    });
    // Keep invitation semantics stable without freezing product-name capitalization.
    expect(rendered.subject).toMatch(/^You're invited to join R&D <Labs> on \S+$/);
    expect(rendered.text).toContain("Ada <Admin>");
    expect(rendered.text).toContain("Launch <Ops>: Viewer");
    expect(rendered.text).toContain("never shares anyone's Personal workspace");
    expect(rendered.text).toContain("Accept invitation to R&D <Labs>:");
    expect(rendered.text).toContain("You'll sign in or create an account before joining.");
    expect(rendered.text).toContain("will show the invitation immediately");
    expect(rendered.html).toContain("Ada &lt;Admin&gt;");
    expect(rendered.html).toContain("R&amp;D &lt;Labs&gt;");
    expect(rendered.html).toContain("Launch &lt;Ops&gt;");
    expect(rendered.html).toContain(">Accept invitation to R&amp;D &lt;Labs&gt;</a>");
    expect(rendered.html).toContain("<strong>Sign in as invited@example.test</strong>");
    expect(rendered.html).toContain("show the invitation immediately");
    expect(rendered.html).not.toContain("Ada <Admin>");
    const digestInput = {
      ...rendered,
      providerIdempotencyScope: "test-provider-v1:account-a",
    };
    const first = await organizationUserSetupPayloadDigest(digestInput);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await organizationUserSetupPayloadDigest(digestInput)).toBe(first);
    expect(
      await organizationUserSetupPayloadDigest({
        ...digestInput,
        from: "Opengeni <changed@example.test>",
      }),
    ).not.toBe(first);
    expect(
      await organizationUserSetupPayloadDigest({
        ...digestInput,
        subject: `${rendered.subject}!`,
      }),
    ).not.toBe(first);
    expect(
      await organizationUserSetupPayloadDigest({
        ...digestInput,
        providerIdempotencyScope: "test-provider-v1:account-b",
      }),
    ).not.toBe(first);
  });

  test("freezes transport across cutover and recovers legacy rows from the payload digest", async () => {
    const identity = {
      invitationId: "00000000-0000-4000-8000-000000000001",
      deliveryId: "00000000-0000-4000-8000-000000000002",
      setupTokenKey: "a".repeat(64),
      senderEmail: "Opengeni <invites@example.test>",
      recipientEmail: "invited@example.test",
      recipientName: "Invited User",
      organizationName: "Frozen Organization",
      organizationRole: "member" as const,
      sharedWorkspaceAccess: [],
      providerIdempotencyScope: "test-provider-v1:frozen-account",
    };
    const fragmentSettings = testSettings({
      publicBaseUrl: "https://opengeni.test",
      betterAuthSecret: "managed-email-transport-freeze-secret-at-least-32-bytes",
      organizationUserSetupEmailTokenTransport: "fragment",
    });
    const querySettings = testSettings({
      publicBaseUrl: "https://opengeni.test",
      betterAuthSecret: "managed-email-transport-freeze-secret-at-least-32-bytes",
      organizationUserSetupEmailTokenTransport: "query",
      organizationUserSetupQueryEdgeSanitizationConfirmed: true,
    });
    const first = await resolveOrganizationUserSetupDeliveryEmail(fragmentSettings, {
      ...identity,
      frozenTransport: null,
      frozenPayloadDigest: null,
    });
    expect(first.transport).toBe("fragment");
    expect(first.message.text).toContain("/setup-account#token=");

    const frozenRetry = await resolveOrganizationUserSetupDeliveryEmail(querySettings, {
      ...identity,
      frozenTransport: "fragment",
      frozenPayloadDigest: first.payloadDigest,
    });
    expect(frozenRetry).toEqual(first);

    const legacyRetry = await resolveOrganizationUserSetupDeliveryEmail(querySettings, {
      ...identity,
      frozenTransport: null,
      frozenPayloadDigest: first.payloadDigest,
    });
    expect(legacyRetry).toEqual(first);
    await expect(
      resolveOrganizationUserSetupDeliveryEmail(querySettings, {
        ...identity,
        frozenTransport: null,
        frozenPayloadDigest: "f".repeat(64),
      }),
    ).rejects.toThrow("does not match its frozen payload");

    // The link binds the delivery's server-only key: the ids and the secret
    // alone give a different link.
    const keyless = await resolveOrganizationUserSetupDeliveryEmail(fragmentSettings, {
      ...identity,
      setupTokenKey: null,
      frozenTransport: null,
      frozenPayloadDigest: null,
    });
    expect(keyless.token).not.toBe(first.token);
    expect(keyless.tokenDigest).not.toBe(first.tokenDigest);
    // An email a release without the key froze is still rebuilt exactly once
    // the delivery has a key.
    const frozenBeforeKey = await resolveOrganizationUserSetupDeliveryEmail(querySettings, {
      ...identity,
      frozenTransport: "fragment",
      frozenPayloadDigest: keyless.payloadDigest,
    });
    expect(frozenBeforeKey).toEqual(keyless);
  });
});

// Resend's documented refusal for a bad recipient names the field in
// backticks and can quote the address; only the allowlisted field is kept.
const RESEND_INVALID_TO =
  "Invalid `to` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format. Got `person@recipient.opengeni.ai`.";

describe("managed email provider refusals", () => {
  test("only an allowlisted field name is taken from a Resend message", () => {
    expect(resendErrorField(RESEND_INVALID_TO)).toBe("to");
    expect(resendErrorField("Invalid `from` field. Use `Name <x@y.z>`")).toBe("from");
    expect(resendErrorField("The `reply_to` field is invalid")).toBe("reply_to");
    expect(resendErrorField("`person@recipient.opengeni.ai` is not allowed")).toBeNull();
    expect(resendErrorField("Missing `attachments` field")).toBeNull();
    expect(resendErrorField("You can only send testing emails to your own address")).toBeNull();
    expect(resendErrorField(undefined)).toBeNull();
    expect(resendErrorField({ field: "to" })).toBeNull();
  });

  for (const status of [400, 422]) {
    test(`a Resend ${status} refusal of the recipient is permanent and logs only the field`, async () => {
      answerResendWith(status, {
        statusCode: status,
        name: "validation_error",
        message: RESEND_INVALID_TO,
      });
      const observability = recordingObservability();
      const transport = createManagedEmailTransport(resendSettings(), observability);
      observability.lines.length = 0; // the startup warning is covered separately

      const result = await transport.send(resetMessage(DEFAULT_MANAGED_EMAIL_FROM));

      expect(result).toEqual({ status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED });
      expect(observability.lines).toHaveLength(1);
      const [line] = observability.lines;
      expect(line!.attributes).toMatchObject({
        deliveryOutcome: "failed",
        deliveryErrorClass: "recipient_refused",
        status,
        providerErrorName: "validation_error",
        providerErrorField: "to",
        builtInSender: true,
      });
      expect(line!.message).toContain(`Resend answered ${status} validation_error on field to`);
      // The recipient is not the sender's fault: no sender hint, even for
      // the built-in sender.
      expect(line!.message).not.toContain("OPENGENI_EMAIL_FROM");
      expectNoSecrets(JSON.stringify(line));
      expect(JSON.stringify(line)).not.toContain("follow the");
      expect(JSON.stringify(line)).not.toContain("email@example.com");
    });
  }

  test("a Resend refusal of another field stays an ordinary refusal", async () => {
    answerResendWith(422, {
      statusCode: 422,
      name: "validation_error",
      message: "The `subject` field must be a string",
    });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@mail.opengeni.ai" }),
      observability,
    );
    expect(await transport.send(resetMessage("auth@mail.opengeni.ai"))).toEqual({
      status: "failed",
      errorClass: "validation_error",
    });
    expect(observability.lines[0]!.attributes).toMatchObject({ providerErrorField: "subject" });
  });

  test("the built-in sender hint appears only for sender and domain refusals", async () => {
    const cases: Array<[number, Record<string, unknown>, boolean]> = [
      [403, { name: "validation_error", message: "The domain is not verified" }, true],
      [422, { name: "invalid_from_address", message: "Invalid sender" }, true],
      [422, { name: "validation_error", message: "Invalid `from` field." }, true],
      [422, { name: "validation_error", message: RESEND_INVALID_TO }, false],
      [403, { name: "invalid_api_key", message: "API key is invalid" }, false],
      [422, { name: "invalid_parameter", message: "Invalid `tags` field." }, false],
    ];
    for (const [status, body, hinted] of cases) {
      answerResendWith(status, { statusCode: status, ...body });
      const observability = recordingObservability();
      const transport = createManagedEmailTransport(resendSettings(), observability);
      observability.lines.length = 0;
      await transport.send(resetMessage(DEFAULT_MANAGED_EMAIL_FROM));
      expect({
        status,
        body,
        hinted: observability.lines[0]!.message.includes("set OPENGENI_EMAIL_FROM"),
      }).toEqual({
        status,
        body,
        hinted,
      });
    }
  });

  test("a throttled Resend send is outcome_unknown provider_throttled", async () => {
    answerResendWith(429, {
      statusCode: 429,
      name: "rate_limit_exceeded",
      message: "Too many requests",
    });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@mail.opengeni.ai" }),
      observability,
    );
    expect(await transport.send(resetMessage("auth@mail.opengeni.ai"))).toEqual({
      status: "outcome_unknown",
      errorClass: "provider_throttled",
    });
    expect(observability.lines[0]!.attributes).toMatchObject({
      status: 429,
      providerErrorName: "rate_limit_exceeded",
    });
  });

  test("a used-up Resend quota keeps its own class, not provider_throttled", async () => {
    for (const name of ["daily_quota_exceeded", "monthly_quota_exceeded"]) {
      answerResendWith(429, { statusCode: 429, name, message: "You have reached your quota" });
      const transport = createManagedEmailTransport(
        resendSettings({ emailFrom: "auth@mail.opengeni.ai" }),
        recordingObservability(),
      );
      expect(await transport.send(resetMessage("auth@mail.opengeni.ai"))).toEqual({
        status: "outcome_unknown",
        errorClass: name,
      });
    }
  });

  test("reserved documentation and test domains are recognized", () => {
    for (const address of [
      "a@example.com",
      "a@EXAMPLE.ORG",
      "a@mail.example.net",
      "a@example.com.",
      "a@host.test",
      "a@test",
      "a@x.example",
      "a@passkey.invalid",
      "a@app.localhost",
      "Name <a@example.com>",
    ]) {
      expect({ address, reserved: reservedRecipientDomain(address) }).toEqual({
        address,
        reserved: true,
      });
    }
    for (const address of [
      "a@example.co.uk",
      "a@notexample.com",
      "a@example.com.au",
      "a@mytest",
      "a@testing.dev",
      "a@opengeni.ai",
      "not-an-address",
    ]) {
      expect({ address, reserved: reservedRecipientDomain(address) }).toEqual({
        address,
        reserved: false,
      });
    }
  });

  test("Resend never sends to a reserved domain, and the warning names no address", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
    }) as unknown as typeof fetch;
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(
      resendSettings({ emailFrom: "auth@mail.opengeni.ai" }),
      observability,
    );
    const result = await transport.send({
      ...resetMessage("auth@mail.opengeni.ai"),
      to: "someone@example.com",
    });
    expect(result).toEqual({ status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED });
    expect(calls).toBe(0);
    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.level).toBe("warn");
    expect(JSON.stringify(observability.lines[0])).not.toContain("someone@");
    expect(JSON.stringify(observability.lines[0])).not.toContain("example.com");
  });

  test("SES skips reserved domains only for the real endpoint", async () => {
    const sesFor = (skipReservedRecipients: boolean) => {
      const sent: unknown[] = [];
      const transport = new SesManagedEmailTransport(
        {
          send: async (email) => {
            sent.push(email);
            return { kind: "sent", messageId: "m-1" };
          },
        },
        "Opengeni <opengeni@mail.opengeni.ai>",
        "eu-west-1",
        undefined,
        recordingObservability(),
        { retryDelaysMs: [0, 0], skipReservedRecipients },
      );
      return { transport, sent };
    };
    const reserved = { ...resetMessage("Opengeni <opengeni@mail.opengeni.ai>"), to: "a@x.test" };
    const real = sesFor(true);
    expect(await real.transport.send(reserved)).toEqual({
      status: "failed",
      errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED,
    });
    expect(real.sent).toHaveLength(0);
    const emulator = sesFor(false);
    expect(await emulator.transport.send(reserved)).toMatchObject({ status: "sent" });
    expect(emulator.sent).toHaveLength(1);

    // The factory turns the skip on unless a custom endpoint is configured.
    const settings = {
      ...testSettings(),
      environment: "production" as const,
      managedEmailDelivery: "ses" as const,
      sesRegion: "eu-west-1",
      emailFrom: "Opengeni <opengeni@mail.opengeni.ai>",
    };
    expect(
      await createManagedEmailTransport(settings, recordingObservability()).send(reserved),
    ).toEqual({ status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED });
    // So does a VPC interface endpoint: it is still AWS's SES.
    expect(
      await createManagedEmailTransport(
        {
          ...settings,
          sesEndpointUrl: "https://vpce-0abc-1234.email.eu-west-1.vpce.amazonaws.com",
        },
        recordingObservability(),
      ).send(reserved),
    ).toEqual({ status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED });
    expect(sesEndpointIsAws("https://email.eu-west-1.amazonaws.com")).toBe(true);
    expect(sesEndpointIsAws("http://localhost:4566")).toBe(false);
    expect(sesEndpointIsAws("http://ses.amazonaws.com.attacker.test")).toBe(false);
    expect(sesEndpointIsAws("not a url")).toBe(false);
  });

  test("the in-memory capture used in local and test still takes reserved addresses", async () => {
    const transport = new InMemoryManagedEmailTransport();
    expect(
      await transport.send({ ...resetMessage(transport.sender), to: "dev@example.com" }),
    ).toMatchObject({ status: "sent" });
  });
});
