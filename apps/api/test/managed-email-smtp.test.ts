import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import type { Settings, SmtpDeliverySettings } from "@opengeni/config";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  createManagedEmailTransport,
  type ManagedEmailObservability,
} from "../src/auth/managed-email";
import {
  deliverSmtpEmail,
  SMTP_IDEMPOTENCY_SCOPE,
  smtpMessageId,
} from "../src/auth/managed-email-smtp";
import { assertManagedEmailTransportMetadata } from "../src/auth/organization-user-setup";
import { accountDeletionConfirmationSettled } from "../src/account-deletion";
import {
  generateSmtpFixtureCredentials,
  startSmtpFixture,
  type SmtpFixture,
  type SmtpFixtureCredentials,
  type SmtpFixtureOptions,
} from "./helpers/smtp-fixture";

const SENDER = "Example Invites <invites@mail.example.test>";
const RECIPIENT = "invited@recipient.test";
const SETUP_LINK = "https://opengeni.test/setup-account#token=PRIVATE_SETUP_BEARER";
const PASSWORD = "fixture-relay-PASSWORD-never-logged";
const AUTH = { username: "relay-user", password: PASSWORD };

const message = {
  kind: "organization_user_setup" as const,
  from: SENDER,
  to: RECIPIENT,
  subject: "You're invited to join Example on Opengeni",
  text: `Accept invitation: ${SETUP_LINK}`,
  html: `<p><a href="${SETUP_LINK}">Accept invitation</a></p>`,
  idempotencyKey: "opengeni-organization-setup-v1-00000000-0000-4000-8000-000000000001",
};

let credentials: SmtpFixtureCredentials;
const fixtures: SmtpFixture[] = [];

beforeAll(async () => {
  credentials = await generateSmtpFixtureCredentials();
});

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((started) => started.stop()));
});

async function fixture(options: SmtpFixtureOptions = {}): Promise<SmtpFixture> {
  const started = await startSmtpFixture({ credentials, ...options });
  fixtures.push(started);
  return started;
}

function relay(server: SmtpFixture, overrides: Partial<SmtpDeliverySettings> = {}) {
  return {
    host: "localhost",
    port: server.port,
    tlsMode: "starttls",
    tlsVerify: true,
    tlsCaPem: credentials.cert.toString("utf8"),
    auth: null,
    envelopeFrom: "invites@mail.example.test",
    connectTimeoutMs: 3_000,
    socketTimeoutMs: 3_000,
    sendTimeoutMs: 5_000,
    ...overrides,
  } satisfies SmtpDeliverySettings;
}

type LoggedLine = { level: "warn" | "error"; message: string; attributes: Record<string, unknown> };

function recordingObservability(): ManagedEmailObservability & { lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  return {
    lines,
    warn: (text, attributes = {}) => lines.push({ level: "warn", message: text, attributes }),
    error: (text, attributes = {}) => lines.push({ level: "error", message: text, attributes }),
  };
}

function smtpSettings(server: SmtpFixture, overrides: Partial<Settings> = {}): Settings {
  return {
    ...testSettings(),
    environment: "production",
    managedEmailDelivery: "smtp",
    emailFrom: SENDER,
    smtpHost: "localhost",
    smtpPort: server.port,
    smtpTlsMode: "starttls",
    smtpTlsCaCertificateBase64: credentials.cert.toString("base64"),
    smtpUsername: AUTH.username,
    smtpPassword: PASSWORD,
    smtpConnectTimeoutMs: 3_000,
    smtpSocketTimeoutMs: 3_000,
    smtpSendTimeoutMs: 5_000,
    ...overrides,
  };
}

describe("SMTP delivery outcomes", () => {
  test("a message the relay accepts over verified STARTTLS with authentication is sent", async () => {
    const server = await fixture({ startTls: true, auth: AUTH });

    const delivery = await deliverSmtpEmail(relay(server, { auth: AUTH }), message);

    expect(delivery.result).toEqual({ status: "sent", providerMessageId: delivery.messageId });
    expect(server.accepted).toHaveLength(1);
    const [received] = server.accepted;
    expect(received!.secure).toBe(true);
    expect(received!.mailFrom).toBe("invites@mail.example.test");
    expect(received!.rcptTo).toEqual([RECIPIENT]);
    expect(received!.raw).toContain(`Message-ID: ${delivery.messageId}`);
    expect(received!.raw).toContain("From: Example Invites <invites@mail.example.test>");
    expect(received!.raw).toContain(`To: ${RECIPIENT}`);
    expect(received!.raw).toContain("multipart/alternative");
    // Nothing but EHLO and STARTTLS ever crossed the connection unencrypted.
    expect(
      server.commands.filter((command) => !command.secure).map((command) => command.line),
    ).toEqual([expect.stringMatching(/^EHLO /), "STARTTLS"]);
    expect(server.commands.some((command) => command.line.startsWith("AUTH PLAIN"))).toBe(true);
  });

  test("implicit TLS delivers, and a relay that pipelines the envelope behaves the same", async () => {
    const server = await fixture({ transport: "implicit", pipelining: true });

    const delivery = await deliverSmtpEmail(relay(server, { tlsMode: "implicit" }), message);

    expect(delivery.result.status).toBe("sent");
    expect(server.accepted).toHaveLength(1);
    expect(server.commands.every((command) => command.secure)).toBe(true);
  });

  test("every attempt of one delivery carries the same Message-ID, and it hides the key", async () => {
    const server = await fixture({ startTls: true });

    const first = await deliverSmtpEmail(relay(server), message);
    const second = await deliverSmtpEmail(relay(server), message);
    const other = await deliverSmtpEmail(relay(server), { ...message, idempotencyKey: "another" });
    const unkeyed = await deliverSmtpEmail(relay(server), {
      ...message,
      idempotencyKey: undefined,
    });

    expect(first.messageId).toMatch(/^<og\.[0-9a-f]{40}@mail\.example\.test>$/);
    expect(second.messageId).toBe(first.messageId);
    expect(other.messageId).not.toBe(first.messageId);
    expect(unkeyed.messageId).not.toBe(first.messageId);
    expect(first.messageId).not.toContain("00000000-0000-4000-8000-000000000001");
    expect(smtpMessageId(message.idempotencyKey, "invites@mail.example.test")).toBe(
      first.messageId,
    );
  });

  test("a permanent rejection of the recipient is failed, and no message bytes are sent", async () => {
    const server = await fixture({
      startTls: true,
      replies: { rcptTo: "550 5.1.1 mailbox PRIVATE_RELAY_TEXT does not exist" },
    });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_recipient_rejected" });
    expect(delivery.replyCode).toBe(550);
    expect(server.received).toHaveLength(0);
  });

  test("a rejected sender and a refused DATA command are failed", async () => {
    const sender = await fixture({
      startTls: true,
      replies: { mailFrom: "553 5.7.1 sender not permitted" },
    });
    const data = await fixture({
      startTls: true,
      replies: { data: "554 5.7.1 transaction refused" },
    });

    expect((await deliverSmtpEmail(relay(sender), message)).result).toEqual({
      status: "failed",
      errorClass: "smtp_sender_rejected",
    });
    expect((await deliverSmtpEmail(relay(data), message)).result).toEqual({
      status: "failed",
      errorClass: "smtp_data_refused",
    });
    expect(sender.received).toHaveLength(0);
    expect(data.received).toHaveLength(0);
  });

  test("a permanent rejection of the complete message is failed", async () => {
    const server = await fixture({
      startTls: true,
      replies: { endOfData: "554 5.7.1 message content rejected" },
    });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_message_rejected" });
    expect(delivery.replyCode).toBe(554);
    expect(server.received).toHaveLength(1);
    expect(server.accepted).toHaveLength(0);
  });

  test("a temporary failure is failed, before the message and after it", async () => {
    const envelope = await fixture({
      startTls: true,
      replies: { rcptTo: "451 4.7.1 greylisted, try again later" },
    });
    const afterMessage = await fixture({
      startTls: true,
      replies: { endOfData: "451 4.3.0 temporary local problem" },
    });

    const greylisted = await deliverSmtpEmail(relay(envelope), message);
    const deferred = await deliverSmtpEmail(relay(afterMessage), message);

    expect(greylisted.result).toEqual({ status: "failed", errorClass: "smtp_recipient_rejected" });
    expect(greylisted.replyCode).toBe(451);
    // The relay answered the whole message with 4xx: it declined responsibility.
    expect(deferred.result).toEqual({ status: "failed", errorClass: "smtp_message_deferred" });
    expect(deferred.replyCode).toBe(451);
    expect(afterMessage.accepted).toHaveLength(0);
  });

  test("a connection dropped after the message was sent is outcome_unknown", async () => {
    const server = await fixture({ startTls: true, afterMessage: "drop" });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result).toEqual({
      status: "outcome_unknown",
      errorClass: "smtp_connection_lost_after_data",
    });
    expect(delivery.replyCode).toBeNull();
    // The relay did receive the complete message: only it knows what it did with it.
    expect(server.received).toHaveLength(1);
    // One connection, one attempt: nothing was sent again.
    expect(server.connectionCount()).toBe(1);
  });

  test("a relay that never answers the message is outcome_unknown at the send deadline", async () => {
    const server = await fixture({ startTls: true, afterMessage: "stall" });

    const delivery = await deliverSmtpEmail(
      relay(server, { socketTimeoutMs: 60_000, sendTimeoutMs: 1_500 }),
      message,
    );

    expect(delivery.result).toEqual({
      status: "outcome_unknown",
      errorClass: "smtp_timeout_after_data",
    });
    expect(server.received).toHaveLength(1);
  }, 15_000);

  test("a relay that goes silent after the message is outcome_unknown at the socket timeout", async () => {
    const server = await fixture({ startTls: true, afterMessage: "stall" });

    const delivery = await deliverSmtpEmail(
      relay(server, { socketTimeoutMs: 1_000, sendTimeoutMs: 30_000 }),
      message,
    );

    expect(delivery.result).toEqual({
      status: "outcome_unknown",
      errorClass: "smtp_timeout_after_data",
    });
  }, 15_000);

  test("a relay that never greets is failed at the connect timeout", async () => {
    let release: () => void = () => undefined;
    const server = await fixture({
      onConnection: () => new Promise<void>((resolve) => (release = resolve)),
    });

    const delivery = await deliverSmtpEmail(relay(server, { connectTimeoutMs: 1_000 }), message);
    release();

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_connect_timeout" });
    expect(server.received).toHaveLength(0);
  }, 15_000);

  test("an unreadable reply to the message is outcome_unknown, never a refusal", async () => {
    const server = await fixture({ startTls: true, replies: { endOfData: "354 keep going" } });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result).toEqual({
      status: "outcome_unknown",
      errorClass: "smtp_reply_unrecognized_after_data",
    });
  });

  test("a malformed final reply is outcome_unknown, whatever its leading digits", async () => {
    for (const endOfData of ["250not-a-reply", "450not-a-reply", "550not-a-reply"]) {
      const server = await fixture({ startTls: true, replies: { endOfData } });

      const delivery = await deliverSmtpEmail(relay(server), message);

      expect(delivery.result).toEqual({
        status: "outcome_unknown",
        errorClass: "smtp_reply_unrecognized_after_data",
      });
      expect(delivery.replyCode).toBeNull();
      expect(server.received).toHaveLength(1);
    }
  });

  test("a multiline final reply whose lines disagree is outcome_unknown", async () => {
    for (const endOfData of [
      "250-first line\r\n451 declined",
      "451-first line\r\n250 queued",
      "250-first line\r\n250-second line\r\n554 rejected",
      "550-first line\r\n550-second line\r\n551 rejected",
      "250-first line\r\nqueued",
    ]) {
      const server = await fixture({ startTls: true, replies: { endOfData } });

      const delivery = await deliverSmtpEmail(relay(server), message);

      expect({ endOfData, result: delivery.result }).toEqual({
        endOfData,
        result: { status: "outcome_unknown", errorClass: "smtp_reply_unrecognized_after_data" },
      });
      expect(delivery.replyCode).toBeNull();
      expect(server.received).toHaveLength(1);
    }
  });

  test("a well-formed multiline final reply is a definite outcome", async () => {
    const accepted = await fixture({
      startTls: true,
      replies: { endOfData: "250-2.0.0 first line\r\n250-\r\n250 2.0.0 queued" },
    });
    const deferred = await fixture({
      startTls: true,
      replies: { endOfData: "451-4.3.0 try\r\n451 4.3.0 again later" },
    });

    const sent = await deliverSmtpEmail(relay(accepted), message);
    expect(sent.result).toEqual({ status: "sent", providerMessageId: sent.messageId });
    const refusal = await deliverSmtpEmail(relay(deferred), message);
    expect(refusal.result).toEqual({ status: "failed", errorClass: "smtp_message_deferred" });
    expect(refusal.replyCode).toBe(451);
  });

  test("a final reply line ending right after its code is still a definite outcome", async () => {
    const accepted = await fixture({ startTls: true, replies: { endOfData: "250" } });
    const rejected = await fixture({ startTls: true, replies: { endOfData: "554" } });

    expect((await deliverSmtpEmail(relay(accepted), message)).result.status).toBe("sent");
    const refusal = await deliverSmtpEmail(relay(rejected), message);
    expect(refusal.result).toEqual({ status: "failed", errorClass: "smtp_message_rejected" });
    expect(refusal.replyCode).toBe(554);
  });

  test("a connection dropped before any message byte is failed, not unknown", async () => {
    const server = await fixture({ startTls: true, dropOnData: true });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result).toEqual({
      status: "failed",
      errorClass: "smtp_connection_lost_before_data",
    });
    expect(server.received).toHaveLength(0);
  });

  test("STARTTLS required but not offered is failed before any credential or envelope", async () => {
    const server = await fixture({ startTls: false, auth: AUTH });

    const delivery = await deliverSmtpEmail(relay(server, { auth: AUTH }), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_starttls_unavailable" });
    expect(server.received).toHaveLength(0);
    expect(server.transcript()).not.toContain("AUTH");
    expect(server.transcript()).not.toContain("MAIL FROM");
  });

  test("an authentication failure is failed and nothing is sent", async () => {
    const server = await fixture({
      startTls: true,
      auth: { username: AUTH.username, password: "the-relay-expects-another" },
    });

    const delivery = await deliverSmtpEmail(relay(server, { auth: AUTH }), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_auth_failed" });
    expect(delivery.replyCode).toBe(535);
    expect(server.received).toHaveLength(0);
    expect(server.transcript()).not.toContain("MAIL FROM");
  });

  test("credentials are configured but the relay offers no AUTH: failed, nothing sent", async () => {
    const server = await fixture({ startTls: true });

    const delivery = await deliverSmtpEmail(relay(server, { auth: AUTH }), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_auth_unavailable" });
    expect(server.transcript()).not.toContain("AUTH");
    expect(server.received).toHaveLength(0);
  });

  test("the relay's certificate is verified by default, for STARTTLS and implicit TLS", async () => {
    const startTls = await fixture({ startTls: true, auth: AUTH });
    const implicit = await fixture({ transport: "implicit", auth: AUTH });
    const untrusted = { tlsCaPem: null, auth: AUTH };

    const upgraded = await deliverSmtpEmail(relay(startTls, untrusted), message);
    const direct = await deliverSmtpEmail(
      relay(implicit, { ...untrusted, tlsMode: "implicit" }),
      message,
    );

    expect(upgraded.result).toEqual({
      status: "failed",
      errorClass: "smtp_tls_certificate_rejected",
    });
    expect(direct.result).toEqual({
      status: "failed",
      errorClass: "smtp_tls_certificate_rejected",
    });
    for (const server of [startTls, implicit]) {
      expect(server.transcript()).not.toContain("AUTH");
      expect(server.received).toHaveLength(0);
    }
  });

  test("a certificate for another name is refused even when its CA is trusted", async () => {
    const elsewhere = await generateSmtpFixtureCredentials("DNS:relay.elsewhere.test");
    const server = await fixture({ startTls: true, credentials: elsewhere, auth: AUTH });

    const delivery = await deliverSmtpEmail(
      relay(server, { tlsCaPem: elsewhere.cert.toString("utf8"), auth: AUTH }),
      message,
    );

    expect(delivery.result).toEqual({
      status: "failed",
      errorClass: "smtp_tls_certificate_rejected",
    });
    expect(server.transcript()).not.toContain("AUTH");
    expect(server.received).toHaveLength(0);
  });

  test("verification can be turned off explicitly", async () => {
    const server = await fixture({ startTls: true });

    const delivery = await deliverSmtpEmail(
      relay(server, { tlsCaPem: null, tlsVerify: false }),
      message,
    );

    expect(delivery.result.status).toBe("sent");
    expect(server.accepted[0]!.secure).toBe(true);
  });

  test("plaintext mode never upgrades and delivers unencrypted", async () => {
    const server = await fixture({ startTls: true });

    const delivery = await deliverSmtpEmail(
      relay(server, { tlsMode: "none", tlsCaPem: null }),
      message,
    );

    expect(delivery.result.status).toBe("sent");
    expect(server.accepted[0]!.secure).toBe(false);
    expect(server.transcript()).not.toContain("STARTTLS");
  });

  test("nothing is listening: failed", async () => {
    const server = await fixture();
    const port = server.port;
    await server.stop();

    const delivery = await deliverSmtpEmail(relay(server, { port }), message);

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_connect_failed" });
  });

  test("a relay that turns the session away in its greeting is failed", async () => {
    const server = await fixture({ replies: { greeting: "554 5.3.2 not accepting mail" } });

    const delivery = await deliverSmtpEmail(relay(server), message);

    expect(delivery.result.status).toBe("failed");
    expect(server.received).toHaveLength(0);
  });

  test("a recipient that could inject SMTP commands is refused before connecting", async () => {
    const server = await fixture({ startTls: true });

    const delivery = await deliverSmtpEmail(relay(server), {
      ...message,
      to: "a@b.test>\r\nRCPT TO:<other@victim.test",
    });

    expect(delivery.result).toEqual({ status: "failed", errorClass: "smtp_recipient_invalid" });
    expect(server.connectionCount()).toBe(0);
  });
});

describe("SMTP managed email transport", () => {
  test("declares an unkeyed provider scope with no retry window", async () => {
    const server = await fixture({ startTls: true, auth: AUTH });
    const transport = createManagedEmailTransport(smtpSettings(server), recordingObservability());

    expect(transport.sender).toBe(SENDER);
    expect(transport.idempotency).toEqual({
      scope: SMTP_IDEMPOTENCY_SCOPE,
      retentionSeconds: 0,
      unkeyed: true,
    });
    expect(() => assertManagedEmailTransportMetadata(transport)).not.toThrow();
    // The scope does not move with the relay, so a refused delivery can be
    // retried after an operator corrects the relay settings.
    const moved = createManagedEmailTransport(
      smtpSettings(server, {
        smtpHost: "127.0.0.1",
        smtpUsername: undefined,
        smtpPassword: undefined,
      }),
      recordingObservability(),
    );
    expect(moved.idempotency.scope).toBe(transport.idempotency.scope);
  });

  test("an unkeyed transport may not claim a key retention window", () => {
    expect(() =>
      assertManagedEmailTransportMetadata({
        sender: SENDER,
        idempotency: { scope: "smtp-v1-unkeyed", retentionSeconds: 60, unkeyed: true },
        send: async () => ({ status: "sent", providerMessageId: null }),
      }),
    ).toThrow("Managed email idempotency contract is invalid");
  });

  test("sends through the configured relay and logs nothing on success", async () => {
    const server = await fixture({ startTls: true, auth: AUTH });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(smtpSettings(server), observability);

    const result = await transport.send(message);

    expect(result.status).toBe("sent");
    expect(server.accepted).toHaveLength(1);
    expect(observability.lines).toEqual([]);
  });

  test("an unknown outcome logs the Message-ID and a no-resend instruction, and no secrets", async () => {
    const server = await fixture({ startTls: true, auth: AUTH, afterMessage: "drop" });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(smtpSettings(server), observability);

    const result = await transport.send(message);

    expect(result).toEqual({
      status: "outcome_unknown",
      errorClass: "smtp_connection_lost_after_data",
    });
    expect(observability.lines).toHaveLength(1);
    const [line] = observability.lines;
    expect(line!.level).toBe("error");
    expect(line!.attributes).toEqual({
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "outcome_unknown",
      deliveryErrorClass: "smtp_connection_lost_after_data",
      emailKind: "organization_user_setup",
      emailProvider: "smtp",
      senderDomain: "mail.example.test",
      emailMessageId: smtpMessageId(message.idempotencyKey, "invites@mail.example.test"),
      builtInSender: false,
    });
    expect(line!.message).toContain("The SMTP relay gave no reply code");
    expect(line!.message).toContain("it is not sent again automatically");
    const logged = JSON.stringify(observability.lines);
    for (const secret of [PASSWORD, RECIPIENT, "PRIVATE_SETUP_BEARER", AUTH.username]) {
      expect(logged).not.toContain(secret);
    }
  });

  test("a refusal logs the relay's reply code but never its text, the recipient or the password", async () => {
    const server = await fixture({
      startTls: true,
      auth: AUTH,
      replies: { rcptTo: `550 5.1.1 <${RECIPIENT}> PRIVATE_RELAY_TEXT unknown` },
    });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(smtpSettings(server), observability);

    const result = await transport.send(message);

    expect(result).toEqual({ status: "failed", errorClass: "smtp_recipient_rejected" });
    expect(observability.lines).toHaveLength(1);
    expect(observability.lines[0]!.attributes).toMatchObject({
      deliveryOutcome: "failed",
      emailProvider: "smtp",
      status: 550,
    });
    expect(observability.lines[0]!.message).toContain("The SMTP relay answered 550");
    const logged = JSON.stringify(observability.lines);
    for (const secret of [PASSWORD, RECIPIENT, "PRIVATE_RELAY_TEXT", "PRIVATE_SETUP_BEARER"]) {
      expect(logged).not.toContain(secret);
    }
  });

  test("structured logs keep the reply code and Message-ID and drop everything private", async () => {
    const server = await fixture({
      startTls: true,
      auth: AUTH,
      replies: { rcptTo: `550 5.1.1 <${RECIPIENT}> PRIVATE_RELAY_TEXT unknown` },
    });
    const printed: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => printed.push(args.map(String).join(" "));
    try {
      const settings = smtpSettings(server, { observabilityStructuredLogs: true });
      const transport = createManagedEmailTransport(
        settings,
        createObservability(settings, { component: "api" }),
      );
      await transport.send(message);
    } finally {
      console.error = originalConsoleError;
    }

    const records = printed
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.errorClass === "ManagedEmailDeliveryError");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      level: "error",
      deliveryOutcome: "failed",
      deliveryErrorClass: "smtp_recipient_rejected",
      emailKind: "organization_user_setup",
      emailProvider: "smtp",
      status: 550,
      senderDomain: "mail.example.test",
      emailMessageId: smtpMessageId(message.idempotencyKey, "invites@mail.example.test"),
    });
    const logged = JSON.stringify(printed);
    for (const secret of [PASSWORD, RECIPIENT, "PRIVATE_RELAY_TEXT", "PRIVATE_SETUP_BEARER"]) {
      expect(logged).not.toContain(secret);
    }
  });

  test("an authentication failure never puts the password in the result or the log", async () => {
    const server = await fixture({
      startTls: true,
      auth: { username: AUTH.username, password: "the-relay-expects-another" },
    });
    const observability = recordingObservability();
    const transport = createManagedEmailTransport(smtpSettings(server), observability);

    const result = await transport.send(message);

    expect(result).toEqual({ status: "failed", errorClass: "smtp_auth_failed" });
    expect(JSON.stringify([result, observability.lines])).not.toContain(PASSWORD);
  });

  test("a message from another sender than the configured one is refused without connecting", async () => {
    const server = await fixture({ startTls: true, auth: AUTH });
    const transport = createManagedEmailTransport(smtpSettings(server), recordingObservability());

    const result = await transport.send({ ...message, from: "Other <other@mail.example.test>" });

    expect(result).toEqual({ status: "failed", errorClass: "sender_changed" });
    expect(server.connectionCount()).toBe(0);
  });

  test("turning verification off or choosing plaintext is warned about at startup", async () => {
    const server = await fixture({ startTls: true });
    const unverified = recordingObservability();
    const plaintext = recordingObservability();

    createManagedEmailTransport(
      smtpSettings(server, { smtpTlsVerify: false, smtpTlsCaCertificateBase64: undefined }),
      unverified,
    );
    createManagedEmailTransport(
      smtpSettings(server, {
        smtpTlsMode: "none",
        smtpAllowPlaintext: true,
        smtpTlsCaCertificateBase64: undefined,
        smtpUsername: undefined,
        smtpPassword: undefined,
      }),
      plaintext,
    );

    expect(unverified.lines.map((line) => line.level)).toEqual(["warn"]);
    expect(unverified.lines[0]!.message).toContain("OPENGENI_SMTP_TLS_VERIFY=false");
    expect(plaintext.lines.map((line) => line.level)).toEqual(["warn"]);
    expect(plaintext.lines[0]!.message).toContain("OPENGENI_SMTP_TLS_MODE=none");
  });

  test("settings built without the environment loader are still validated", () => {
    expect(() =>
      createManagedEmailTransport(
        { ...testSettings(), managedEmailDelivery: "smtp", emailFrom: SENDER },
        recordingObservability(),
      ),
    ).toThrow("OPENGENI_SMTP_HOST is required");
  });
});

describe("account deletion confirmation under an unkeyed transport", () => {
  const keyed = { scope: "resend-v1-24h:digest", retentionSeconds: 86_400 };
  const unkeyed = { scope: SMTP_IDEMPOTENCY_SCOPE, retentionSeconds: 0, unkeyed: true };

  test("a sent confirmation settles the step for every transport", () => {
    const sent = { status: "sent", providerMessageId: null } as const;
    expect(accountDeletionConfirmationSettled(sent, keyed)).toBe(true);
    expect(accountDeletionConfirmationSettled(sent, unkeyed)).toBe(true);
  });

  test("a refused confirmation is retried for every transport", () => {
    const failed = { status: "failed", errorClass: "smtp_connect_failed" } as const;
    expect(accountDeletionConfirmationSettled(failed, keyed)).toBe(false);
    expect(accountDeletionConfirmationSettled(failed, unkeyed)).toBe(false);
  });

  test("a confirmation whose recipient the provider refused is not retried", () => {
    const refused = { status: "failed", errorClass: "recipient_refused" } as const;
    expect(accountDeletionConfirmationSettled(refused, keyed)).toBe(true);
    expect(accountDeletionConfirmationSettled(refused, unkeyed)).toBe(true);
  });

  test("an ambiguous confirmation is retried under a key but never repeated without one", () => {
    const unknown = { status: "outcome_unknown", errorClass: "transport_error" } as const;
    expect(accountDeletionConfirmationSettled(unknown, keyed)).toBe(false);
    expect(accountDeletionConfirmationSettled(unknown, unkeyed)).toBe(true);
  });
});
