import type { SmtpDeliverySettings } from "@opengeni/config";
import type { ManagedEmailDeliveryResult, ManagedEmailMessage } from "@opengeni/core";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { domainToASCII } from "node:url";
import type SMTPConnection from "nodemailer/lib/smtp-connection";

/**
 * Plain SMTP has no idempotency key: the relay cannot tell a retry from a new
 * message. The scope is therefore one constant policy name rather than a relay
 * identity. Nothing depends on which relay took an earlier attempt, because an
 * ambiguous attempt is never repeated and a refused one was never accepted by
 * anyone, so moving to another relay cannot duplicate a message. The name still
 * differs from every keyed provider's scope, so a delivery whose outcome is
 * unresolved under Resend cannot continue over SMTP, or the reverse.
 */
export const SMTP_IDEMPOTENCY_SCOPE = "smtp-v1-unkeyed";

/** How long a finished session may take to say goodbye before it is cut. */
const QUIT_GRACE_MS = 2_000;

const BARE_ADDRESS_PATTERN = /^([^\s<>@"(),:;[\]\\]{1,64})@([^\s<>@"(),:;[\]\\]{1,253})$/;
/**
 * The last line of a well-formed SMTP reply (RFC 5321 section 4.2): a
 * three-digit code followed by a space or the end of the line. Every earlier
 * line of a multiline reply is the same code followed by a hyphen.
 */
const FINAL_REPLY_LINE_PATTERN = /^([2-5][0-9]{2})(?: |$)/;
const CERTIFICATE_REFUSAL_PATTERN =
  /certificate|self[- ]signed|altname|CERT_|UNABLE_TO_VERIFY|issuer/i;

export type SmtpDelivery = {
  result: ManagedEmailDeliveryResult;
  /** The relay's own 4xx/5xx reply code, when the outcome came from one. */
  replyCode: number | null;
  /**
   * The Message-ID header of this message. It is derived from the caller's
   * stable delivery key, so every attempt of one delivery carries the same id
   * and an operator can find it in the relay's log.
   */
  messageId: string;
};

type SmtpError = {
  code?: string | undefined;
  originalCode?: string | undefined;
  command?: string | undefined;
  responseCode?: number | undefined;
  /** The relay's raw reply, when the error came from one. */
  response?: string | undefined;
  message?: string | undefined;
};

type Phase = "connect" | "auth" | "transaction";

/**
 * The message as the SMTP connection reads it. `released` turns true the
 * moment the connection first asks for message bytes, which it does only after
 * the relay answered DATA. Until then no part of the message has left this
 * process, so the relay cannot have accepted it, whatever went wrong.
 */
class MessageSource extends Readable {
  released = false;

  constructor(private body: Buffer | null) {
    super();
  }

  override _read(): void {
    this.released = true;
    if (this.body) {
      const body = this.body;
      this.body = null;
      this.push(body);
    }
    this.push(null);
  }
}

/**
 * Send one message over one new SMTP connection and say what is known about
 * it afterwards.
 *
 * - `sent`: the relay answered the end of the message with a well-formed 2xx
 *   reply line.
 * - `failed`: the relay definitely did not accept it. Either no message byte
 *   left this process (connection, TLS, authentication, sender, recipient or
 *   DATA refused, or a timeout before the message), or the relay answered the
 *   complete message with a 4xx or 5xx reply. A 4xx reply is the relay
 *   declining responsibility, so it is a refusal here, not an ambiguity.
 * - `outcome_unknown`: message bytes left and no reply to the message came
 *   back (connection lost, timeout, or an unreadable reply). The relay may or
 *   may not have queued it, and nothing on this side can find out.
 *
 * Nothing here logs. The password, recipient, body and the relay's reply text
 * stay inside this function.
 */
export async function deliverSmtpEmail(
  relay: SmtpDeliverySettings,
  message: ManagedEmailMessage,
): Promise<SmtpDelivery> {
  const messageId = smtpMessageId(message.idempotencyKey, relay.envelopeFrom);
  const refused = (errorClass: string): SmtpDelivery => ({
    result: { status: "failed", errorClass },
    replyCode: null,
    messageId,
  });
  const recipient = envelopeRecipient(message.to);
  if (!recipient) return refused("smtp_recipient_invalid");

  // Loaded on the first SMTP send: installs with another or no email provider
  // never need the library.
  const library = await Promise.all([
    import("nodemailer/lib/mail-composer"),
    import("nodemailer/lib/smtp-connection"),
  ]).catch(() => null);
  if (!library) return refused("smtp_library_unavailable");
  const [{ default: MailComposer }, { default: SmtpConnection }] = library;

  let raw: Buffer;
  try {
    raw = await new MailComposer({
      from: message.from,
      to: { name: "", address: message.to },
      subject: message.subject,
      text: message.text,
      html: message.html,
      messageId,
      date: new Date(),
      disableFileAccess: true,
      disableUrlAccess: true,
    })
      .compile()
      .build();
  } catch {
    return refused("smtp_message_invalid");
  }

  const source = new MessageSource(raw);
  const connection = new SmtpConnection({
    host: relay.host,
    port: relay.port,
    secure: relay.tlsMode === "implicit",
    requireTLS: relay.tlsMode === "starttls",
    ignoreTLS: relay.tlsMode === "none",
    tls: {
      rejectUnauthorized: relay.tlsVerify,
      minVersion: "TLSv1.2",
      // A configured private CA is the only authority trusted for the relay:
      // a relay behind a private CA should not also be vouched for by any
      // public CA. Without one, the runtime's bundled roots apply.
      ...(relay.tlsCaPem ? { ca: [relay.tlsCaPem] } : {}),
    },
    connectionTimeout: relay.connectTimeoutMs,
    greetingTimeout: relay.connectTimeoutMs,
    dnsTimeout: relay.connectTimeoutMs,
    socketTimeout: relay.socketTimeoutMs,
    socketCloseTimeout: QUIT_GRACE_MS,
    logger: false,
    debug: false,
    transactionLog: false,
  });

  return await new Promise<SmtpDelivery>((resolve) => {
    let settled = false;
    let phase: Phase = "connect";

    const settle = (delivery: SmtpDelivery): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (delivery.result.status === "sent") {
        // Leave politely, but never wait on a relay that does not answer.
        const cut = setTimeout(() => closeQuietly(connection), QUIT_GRACE_MS);
        cut.unref?.();
        try {
          connection.quit();
        } catch {
          closeQuietly(connection);
        }
      } else {
        closeQuietly(connection);
      }
      resolve(delivery);
    };

    const fail = (error: SmtpError | null, timedOut: boolean): void => {
      if (settled) return;
      settle({
        ...classifyFailure(error, { phase, timedOut, released: source.released }),
        messageId,
      });
    };

    const deadline = setTimeout(() => fail(null, true), relay.sendTimeoutMs);
    // The connection reports most failures as an 'error' event; without a
    // listener Node would throw it.
    connection.on("error", (error: SmtpError) => fail(error, false));

    const transact = (): void => {
      if (settled) return;
      phase = "transaction";
      connection.send({ from: relay.envelopeFrom, to: [recipient] }, source, (error, info) => {
        if (error) return fail(error, false);
        if (!info || info.rejected.length > 0 || info.accepted.length !== 1) {
          // A 2xx for a message whose only recipient was not accepted proves nothing.
          return settle({
            result: { status: "outcome_unknown", errorClass: "smtp_recipient_not_confirmed" },
            replyCode: null,
            messageId,
          });
        }
        const code = completeReplyCode(info.response);
        if (code === null || code < 200 || code > 299) {
          // The client library calls any reply starting with 2 a success; only a
          // complete, well-formed 2xx reply proves the relay took the message.
          return settle({
            result: { status: "outcome_unknown", errorClass: "smtp_reply_unrecognized_after_data" },
            replyCode: null,
            messageId,
          });
        }
        settle({
          result: { status: "sent", providerMessageId: messageId },
          replyCode: null,
          messageId,
        });
      });
    };

    try {
      connection.connect((error?: SmtpError) => {
        if (error) return fail(error, false);
        if (settled) return;
        // Never trust the client library alone for the encryption guarantee.
        if (relay.tlsMode !== "none" && !connection.secure) {
          return settle(refused("smtp_tls_not_established"));
        }
        if (!relay.auth) return transact();
        if (!connection.allowsAuth) return settle(refused("smtp_auth_unavailable"));
        phase = "auth";
        connection.login({ user: relay.auth.username, pass: relay.auth.password }, (loginError) => {
          if (loginError) return fail(loginError, false);
          transact();
        });
      });
    } catch (error) {
      fail(error instanceof Error ? (error as SmtpError) : null, false);
    }
  });
}

function classifyFailure(
  error: SmtpError | null,
  state: { phase: Phase; timedOut: boolean; released: boolean },
): Pick<SmtpDelivery, "result" | "replyCode"> {
  const replyCode =
    typeof error?.responseCode === "number" &&
    Number.isInteger(error.responseCode) &&
    error.responseCode >= 400 &&
    error.responseCode <= 599
      ? error.responseCode
      : null;

  if (state.released) {
    // Message bytes left this process. Only the relay's own complete negative
    // reply to the message proves it was not accepted, and the client library
    // takes the code from leading digits alone, so the whole raw reply must be
    // well formed and carry that same code on every line.
    if (
      !state.timedOut &&
      error?.code === "EMESSAGE" &&
      error.command === "DATA" &&
      replyCode !== null &&
      completeReplyCode(error.response) === replyCode
    ) {
      return {
        result: {
          status: "failed",
          errorClass: replyCode >= 500 ? "smtp_message_rejected" : "smtp_message_deferred",
        },
        replyCode,
      };
    }
    return {
      result: {
        status: "outcome_unknown",
        errorClass:
          state.timedOut || error?.code === "ETIMEDOUT"
            ? "smtp_timeout_after_data"
            : error?.code === "EMESSAGE"
              ? "smtp_reply_unrecognized_after_data"
              : "smtp_connection_lost_after_data",
      },
      replyCode: null,
    };
  }

  const failed = (errorClass: string) => ({
    result: { status: "failed" as const, errorClass },
    replyCode,
  });
  if (state.timedOut || error?.code === "ETIMEDOUT") {
    return failed(state.phase === "connect" ? "smtp_connect_timeout" : "smtp_timeout_before_data");
  }
  const certificate = CERTIFICATE_REFUSAL_PATTERN.test(
    `${error?.originalCode ?? ""} ${error?.message ?? ""}`,
  );
  switch (error?.code) {
    case "EAUTH":
    case "ENOAUTH":
      return failed("smtp_auth_failed");
    case "ETLS":
      if (error.command === "STARTTLS" && replyCode !== null) {
        return failed("smtp_starttls_unavailable");
      }
      return failed(certificate ? "smtp_tls_certificate_rejected" : "smtp_tls_failed");
    case "EDNS":
      return failed("smtp_dns_failed");
    case "EENVELOPE":
      if (error.command === "MAIL FROM") return failed("smtp_sender_rejected");
      if (error.command === "RCPT TO") return failed("smtp_recipient_rejected");
      return failed("smtp_data_refused");
    case "EMESSAGE":
      return failed("smtp_message_refused_before_data");
    case "EPROTOCOL":
      return failed("smtp_protocol_error");
    default:
      if (state.phase === "connect") {
        if (certificate) return failed("smtp_tls_certificate_rejected");
        // 4xx/5xx in the greeting or EHLO: the relay turned the session away.
        return failed(replyCode !== null ? "smtp_session_refused" : "smtp_connect_failed");
      }
      return failed("smtp_connection_lost_before_data");
  }
}

/**
 * The code of a complete, well-formed SMTP reply, else null. Every line but the
 * last must be `<code>-`, and the last `<code>` followed by a space or the end
 * of the line, with one code throughout: a reply whose lines disagree (say
 * `250-` then `451 `) proves neither acceptance nor refusal.
 */
function completeReplyCode(response: unknown): number | null {
  if (typeof response !== "string") return null;
  const lines = response.replace(/\r?\n$/, "").split(/\r?\n/);
  const final = FINAL_REPLY_LINE_PATTERN.exec(lines.pop() ?? "");
  if (!final) return null;
  const continuation = `${final[1]}-`;
  return lines.every((line) => line.startsWith(continuation)) ? Number(final[1]) : null;
}

/** The bare recipient for RCPT TO, with an internationalized domain in its ASCII form. */
function envelopeRecipient(to: string): string | null {
  const match = BARE_ADDRESS_PATTERN.exec(to);
  if (!match) return null;
  const domain = domainToASCII(match[2]!);
  return domain ? `${match[1]}@${domain}` : null;
}

function closeQuietly(connection: SMTPConnection): void {
  try {
    connection.close();
  } catch {
    // Already gone.
  }
}

/**
 * `<og.<40 hex>@<sender domain>>`. With a delivery key the hex is the start of
 * its SHA-256, so the id is stable across attempts and reveals nothing about
 * the key; without one it is random.
 */
export function smtpMessageId(idempotencyKey: string | undefined, envelopeFrom: string): string {
  const domain = envelopeFrom.slice(envelopeFrom.lastIndexOf("@") + 1).toLowerCase();
  const id = idempotencyKey
    ? createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 40)
    : createHash("sha256").update(randomUUID()).digest("hex").slice(0, 40);
  return `<og.${id}@${domain}>`;
}
