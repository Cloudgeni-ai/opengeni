import {
  DEFAULT_MANAGED_EMAIL_FROM,
  resolveSmtpDeliverySettings,
  type Settings,
  type SmtpDeliverySettings,
} from "@opengeni/config";
import type {
  ManagedEmailDeliveryResult,
  ManagedEmailMessage,
  ManagedEmailTransport,
} from "@opengeni/core";
import type { createObservability } from "@opengeni/observability";
import { SesClient, type SesSendResult } from "@opengeni/runtime/aws-ses";
import { createHmac } from "node:crypto";
import { Resend } from "resend";
import { deliverSmtpEmail, SMTP_IDEMPOTENCY_SCOPE } from "./managed-email-smtp";

const CAPTURE_MAX_MESSAGES = 250;
const CAPTURE_TTL_MS = 15 * 60 * 1000;
const PROVIDER_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The provider refused this recipient address; sending it again cannot help.
 * A `failed` result with this errorClass is permanent.
 */
export const MANAGED_EMAIL_RECIPIENT_REFUSED = "recipient_refused";
/** The provider throttled the send (HTTP 429); a later attempt may succeed. */
export const MANAGED_EMAIL_PROVIDER_THROTTLED = "provider_throttled";
/**
 * Resend's 429 for a used-up daily or monthly sending quota: unlike a rate
 * limit, a retry within minutes cannot help. Kept as the provider's own
 * errorClass with the old outcome_unknown status.
 */
export const MANAGED_EMAIL_PROVIDER_QUOTA_EXCEEDED: ReadonlySet<string> = new Set([
  "daily_quota_exceeded",
  "monthly_quota_exceeded",
]);

/**
 * Resend request fields a refusal may name. Resend names the refused field in
 * its error message (for example "Invalid `to` field."); only a name on this
 * list is ever kept from that provider-controlled text, never the text itself.
 */
const RESEND_ERROR_FIELDS: ReadonlySet<string> = new Set([
  "to",
  "from",
  "subject",
  "html",
  "text",
  "reply_to",
  "tags",
  "scheduled_at",
]);
const RESEND_ERROR_MESSAGE_SCAN_LIMIT = 1_024;

/** Where managed email reports misconfiguration and failed deliveries. */
export type ManagedEmailObservability = Pick<
  ReturnType<typeof createObservability>,
  "warn" | "error"
>;

type UndeliveredResult = Exclude<ManagedEmailDeliveryResult, { status: "sent" }>;

/** What the provider itself answered, when it answered. */
type ProviderAnswer = {
  statusCode: number | null;
  errorName: string | null;
  /** Resend only: the allowlisted request field its refusal named. */
  errorField?: string | null;
};

type ReportedProvider = "resend" | "ses" | "smtp" | "none";
const PROVIDER_LABEL: Record<Exclude<ReportedProvider, "none">, string> = {
  resend: "Resend",
  ses: "Amazon SES",
  smtp: "The SMTP relay",
};

export type CapturedManagedEmail = ManagedEmailMessage & {
  capturedAt: string;
};

/**
 * Process-local test/development transport. Captures are count/TTL bounded and
 * one-time readable; there is deliberately no route, disk, database, or log
 * projection for message bodies or setup bearers.
 */
export class InMemoryManagedEmailTransport implements ManagedEmailTransport {
  private readonly messages: CapturedManagedEmail[] = [];
  readonly sender: string;
  readonly idempotency: ManagedEmailTransport["idempotency"];

  constructor(
    private readonly options: {
      maxMessages?: number;
      ttlMs?: number;
      now?: () => number;
      sender?: string;
      idempotency?: ManagedEmailTransport["idempotency"];
    } = {},
  ) {
    this.sender = options.sender ?? DEFAULT_MANAGED_EMAIL_FROM;
    this.idempotency = options.idempotency ?? {
      scope: "opengeni-in-memory-v1",
      retentionSeconds: 86_400,
    };
  }

  async send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult> {
    this.prune();
    const maxMessages = this.options.maxMessages ?? CAPTURE_MAX_MESSAGES;
    if (this.messages.length >= maxMessages) this.messages.splice(0, 1);
    this.messages.push({
      ...message,
      capturedAt: new Date(this.now()).toISOString(),
    });
    return { status: "sent", providerMessageId: null };
  }

  take(predicate: (message: CapturedManagedEmail) => boolean): CapturedManagedEmail | null {
    this.prune();
    const index = this.messages.findIndex(predicate);
    if (index < 0) return null;
    return this.messages.splice(index, 1)[0] ?? null;
  }

  size(): number {
    this.prune();
    return this.messages.length;
  }

  private prune(): void {
    const cutoff = this.now() - (this.options.ttlMs ?? CAPTURE_TTL_MS);
    while (this.messages[0] && Date.parse(this.messages[0].capturedAt) <= cutoff) {
      this.messages.shift();
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

class UnconfiguredManagedEmailTransport implements ManagedEmailTransport {
  readonly idempotency = {
    scope: "opengeni-unconfigured-v1",
    retentionSeconds: 0,
  } as const;

  constructor(
    readonly sender: string,
    private readonly observability: ManagedEmailObservability,
  ) {}

  async send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult> {
    const result = { status: "failed", errorClass: "provider_not_configured" } as const;
    reportUndeliveredManagedEmail(this.observability, {
      provider: "none",
      kind: message.kind,
      sender: this.sender,
      result,
    });
    return result;
  }
}

/**
 * Operator-selected OPENGENI_MANAGED_EMAIL_DELIVERY=disabled: never contacts a
 * provider. Its `delivery_disabled` results are the configured behaviour, not a
 * failure, so they are not logged.
 */
class DisabledManagedEmailTransport implements ManagedEmailTransport {
  readonly idempotency = {
    scope: "opengeni-disabled-v1",
    retentionSeconds: 0,
  } as const;

  constructor(readonly sender: string) {}

  async send(): Promise<ManagedEmailDeliveryResult> {
    return { status: "failed", errorClass: "delivery_disabled" };
  }
}

class ResendManagedEmailTransport implements ManagedEmailTransport {
  private readonly client: Resend;
  readonly idempotency: ManagedEmailTransport["idempotency"];

  constructor(
    apiKey: string,
    readonly sender: string,
    scopeSecret: string,
    private readonly observability: ManagedEmailObservability,
  ) {
    this.client = new Resend(apiKey);
    this.idempotency = {
      // The keyed digest binds this delivery to the Resend account without
      // persisting an API-key derivative that can be tested offline.
      scope: `resend-v1-24h:${createHmac("sha256", scopeSecret).update(apiKey).digest("hex")}`,
      retentionSeconds: 86_400,
    };
  }

  async send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult> {
    if (reservedRecipientDomain(message.to)) {
      return refuseReservedRecipient(this.observability, "resend", message.kind);
    }
    const { result, providerAnswer } = await this.deliver(message);
    if (result.status !== "sent") {
      reportUndeliveredManagedEmail(this.observability, {
        provider: "resend",
        kind: message.kind,
        sender: message.from,
        result,
        ...(providerAnswer ? { providerAnswer } : {}),
      });
    }
    return result;
  }

  private async deliver(message: ManagedEmailMessage): Promise<{
    result: ManagedEmailDeliveryResult;
    providerAnswer?: ProviderAnswer;
  }> {
    if (message.from !== this.sender) {
      return { result: { status: "failed", errorClass: "sender_changed" } };
    }
    try {
      const result = await this.client.emails.send(
        {
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
        message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : undefined,
      );
      if (!result.error) {
        return { result: { status: "sent", providerMessageId: result.data?.id ?? null } };
      }
      const statusCode = "statusCode" in result.error ? Number(result.error.statusCode) : NaN;
      const errorField = resendErrorField(result.error.message);
      const providerAnswer: ProviderAnswer = {
        // A transport failure inside the SDK reports a null status.
        statusCode:
          Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
            ? statusCode
            : null,
        // Provider-controlled text: only an identifier-shaped name is kept.
        errorName:
          typeof result.error.name === "string" &&
          PROVIDER_ERROR_NAME_PATTERN.test(result.error.name)
            ? result.error.name
            : null,
        errorField,
      };
      if ((statusCode === 400 || statusCode === 422) && errorField === "to") {
        return {
          result: { status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED },
          providerAnswer,
        };
      }
      if (
        statusCode === 429 &&
        (providerAnswer.errorName === null ||
          !MANAGED_EMAIL_PROVIDER_QUOTA_EXCEEDED.has(providerAnswer.errorName))
      ) {
        // A rate limit. Kept outcome_unknown, as before: only the class is
        // normalized. A used-up quota keeps its own class below.
        return {
          result: { status: "outcome_unknown", errorClass: MANAGED_EMAIL_PROVIDER_THROTTLED },
          providerAnswer,
        };
      }
      return {
        result: clearProviderRefusal(statusCode)
          ? {
              status: "failed",
              errorClass: boundedErrorClass(result.error.name, "provider_refused"),
            }
          : {
              status: "outcome_unknown",
              errorClass: boundedErrorClass(result.error.name, "provider_ambiguous"),
            },
        providerAnswer,
      };
    } catch (error) {
      return {
        result: {
          status: "outcome_unknown",
          errorClass: boundedErrorClass(
            error instanceof Error ? error.name : "transport_error",
            "transport_error",
          ),
        },
      };
    }
  }
}

/**
 * OPENGENI_MANAGED_EMAIL_DELIVERY=smtp: one connection per message to the
 * operator's own relay. SMTP has no idempotency key, so the transport declares
 * an unkeyed scope with zero retention. Every delivery ledger then treats an
 * `outcome_unknown` send as final until a person reconciles it, and only a
 * `failed` send, which the relay definitely did not accept, is offered again.
 */
class SmtpManagedEmailTransport implements ManagedEmailTransport {
  readonly idempotency = {
    scope: SMTP_IDEMPOTENCY_SCOPE,
    retentionSeconds: 0,
    unkeyed: true,
  } as const;

  constructor(
    private readonly relay: SmtpDeliverySettings,
    readonly sender: string,
    private readonly observability: ManagedEmailObservability,
  ) {}

  async send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult> {
    if (message.from !== this.sender) {
      const result = { status: "failed", errorClass: "sender_changed" } as const;
      reportUndeliveredManagedEmail(this.observability, {
        provider: "smtp",
        kind: message.kind,
        sender: message.from,
        result,
      });
      return result;
    }
    const { result, replyCode, messageId } = await deliverSmtpEmail(this.relay, message);
    if (result.status !== "sent") {
      reportUndeliveredManagedEmail(this.observability, {
        provider: "smtp",
        kind: message.kind,
        sender: message.from,
        result,
        providerAnswer: { statusCode: replyCode, errorName: null },
        messageId,
      });
    }
    return result;
  }
}

export function createManagedEmailTransport(
  settings: Settings,
  observability: ManagedEmailObservability,
): ManagedEmailTransport {
  if (settings.managedEmailDelivery === "disabled") {
    return new DisabledManagedEmailTransport(settings.emailFrom);
  }
  if (settings.managedEmailDelivery === "ses") {
    if (!settings.sesRegion) {
      throw new Error(
        "OPENGENI_SES_REGION is required when OPENGENI_MANAGED_EMAIL_DELIVERY=ses; set it to the AWS region where your sender identity is verified",
      );
    }
    return new SesManagedEmailTransport(
      new SesClient({
        region: settings.sesRegion,
        ...(settings.sesEndpointUrl ? { endpointUrl: settings.sesEndpointUrl } : {}),
      }),
      settings.emailFrom,
      settings.sesRegion,
      settings.sesConfigurationSet,
      observability,
      {
        skipReservedRecipients:
          !settings.sesEndpointUrl || sesEndpointIsAws(settings.sesEndpointUrl),
      },
    );
  }
  if (settings.managedEmailDelivery === "smtp") {
    // Settings built by an embedding host skip the environment loader, so the
    // relay is validated again here, before any email can be attempted.
    const relay = resolveSmtpDeliverySettings(settings);
    if (!relay.tlsVerify && relay.tlsMode !== "none") {
      observability.warn(
        "Managed email SMTP relay certificate verification is off (OPENGENI_SMTP_TLS_VERIFY=false): the connection is encrypted but the relay is not authenticated.",
      );
    }
    if (relay.tlsMode === "none") {
      observability.warn(
        "Managed email is sent to the SMTP relay unencrypted (OPENGENI_SMTP_TLS_MODE=none): invitation, verification and password-reset links cross the network in clear text.",
      );
    }
    return new SmtpManagedEmailTransport(relay, settings.emailFrom, observability);
  }
  if (settings.resendApiKey) {
    if (!settings.betterAuthSecret) {
      throw new Error("OPENGENI_BETTER_AUTH_SECRET is required for managed email delivery");
    }
    if (
      settings.emailFrom === DEFAULT_MANAGED_EMAIL_FROM &&
      settings.environment !== "local" &&
      settings.environment !== "test"
    ) {
      // Not a config error: the hosted Opengeni service sends as this sender
      // with its own key, and the value cannot tell its key from another one.
      observability.warn(
        `Managed email sends as the built-in default sender ${DEFAULT_MANAGED_EMAIL_FROM} with the configured OPENGENI_RESEND_API_KEY. Resend refuses every email from it unless that Resend account has verified ${managedEmailSenderDomain(DEFAULT_MANAGED_EMAIL_FROM)}; set OPENGENI_EMAIL_FROM to a sender on a domain verified in your Resend account.`,
      );
    }
    return new ResendManagedEmailTransport(
      settings.resendApiKey,
      settings.emailFrom,
      settings.betterAuthSecret,
      observability,
    );
  }
  if (settings.environment === "local" || settings.environment === "test") {
    return new InMemoryManagedEmailTransport({ sender: settings.emailFrom });
  }
  return new UnconfiguredManagedEmailTransport(settings.emailFrom, observability);
}

/**
 * Amazon SES (SESv2 SendEmail) with the AWS default credential chain, so the
 * instance role, IRSA or Pod Identity sends mail and no key is stored.
 */
export class SesManagedEmailTransport implements ManagedEmailTransport {
  readonly idempotency: ManagedEmailTransport["idempotency"];
  /**
   * Idempotency keys whose email SES may have accepted (sent, in flight or
   * outcome unknown). SES has no idempotency keys, so a second send with the
   * same key from this process is answered from here instead of SES.
   */
  private readonly started = new Map<
    string,
    { at: number; result: ManagedEmailDeliveryResult | null }
  >();

  constructor(
    private readonly client: Pick<SesClient, "send">,
    readonly sender: string,
    region: string,
    private readonly configurationSet: string | undefined,
    private readonly observability: ManagedEmailObservability,
    private readonly options: {
      retryDelaysMs?: readonly number[];
      now?: () => number;
      /**
       * Refuse reserved recipient domains without calling SES. Set for the
       * real SES endpoint, including a VPC interface endpoint, which can never
       * deliver to them; left off for any other custom endpoint (a local SES
       * emulator may accept them).
       */
      skipReservedRecipients?: boolean;
    } = {},
  ) {
    this.idempotency = {
      // SES has no idempotency keys, so a send SES may have accepted is never
      // repeated: one second is the shortest window the outboxes accept, each
      // of them waits a minute or more before a retry, and this process
      // remembers the keys it sent. A send SES refused or throttled was not
      // accepted, so `send` retries it right away.
      scope: `ses-v2:${region}`,
      retentionSeconds: SES_RETRY_WINDOW_SECONDS,
    };
  }

  async send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult> {
    if (message.from !== this.sender) {
      return { status: "failed", errorClass: "sender_changed" };
    }
    if (this.options.skipReservedRecipients && reservedRecipientDomain(message.to)) {
      return refuseReservedRecipient(this.observability, "ses", message.kind);
    }
    const now = this.options.now ?? Date.now;
    const key = message.idempotencyKey;
    if (key) {
      this.forgetOldKeys(now());
      const earlier = this.started.get(key);
      if (earlier) {
        return earlier.result?.status === "sent"
          ? earlier.result
          : { status: "outcome_unknown", errorClass: "ses_not_resent" };
      }
      this.started.set(key, { at: now(), result: null });
    }
    const email = {
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      ...(this.configurationSet ? { configurationSet: this.configurationSet } : {}),
    };
    const startedAt = now();
    let answer = await this.client.send(email);
    // Throttled or without credentials, SES accepted nothing, so retrying is
    // safe; the retries fit in a caller's few-second budget.
    for (const delayMs of this.options.retryDelaysMs ?? SES_RETRY_DELAYS_MS) {
      if (!sesNotAccepted(answer) || now() - startedAt > SES_RETRY_BUDGET_MS) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      answer = await this.client.send(email);
    }
    const result = sesDeliveryResult(answer);
    if (key) {
      if (result.status === "failed") this.started.delete(key);
      else this.started.set(key, { at: now(), result });
    }
    if (result.status !== "sent") {
      reportUndeliveredManagedEmail(this.observability, {
        provider: "ses",
        kind: message.kind,
        sender: message.from,
        result,
        sesAnswer: answer,
        ...(answer.kind === "answered"
          ? { providerAnswer: { statusCode: answer.statusCode, errorName: answer.errorName } }
          : {}),
      });
    }
    return result;
  }

  private forgetOldKeys(at: number): void {
    for (const [key, entry] of this.started) {
      if (this.started.size <= SES_REMEMBERED_KEYS && at - entry.at < SES_REMEMBER_MS) break;
      this.started.delete(key);
    }
  }
}

const SES_RETRY_WINDOW_SECONDS = 1;
const SES_RETRY_DELAYS_MS = [250, 750];
const SES_RETRY_BUDGET_MS = 2_000;
const SES_REMEMBERED_KEYS = 10_000;
const SES_REMEMBER_MS = 24 * 60 * 60 * 1000;

/** SES throttled the send, or no request was made: nothing was accepted. */
function sesNotAccepted(answer: SesSendResult): boolean {
  return (
    answer.kind === "no_credentials" || (answer.kind === "answered" && answer.statusCode === 429)
  );
}

function sesDeliveryResult(answer: SesSendResult): ManagedEmailDeliveryResult {
  switch (answer.kind) {
    case "sent":
      return { status: "sent", providerMessageId: answer.messageId };
    case "no_credentials":
      // Nothing reached SES.
      return { status: "failed", errorClass: "aws_credentials_unavailable" };
    case "no_answer":
      return {
        status: "outcome_unknown",
        errorClass: boundedErrorClass(answer.errorName, "transport_error"),
      };
    case "answered":
      // SES rejects a throttled send without accepting it.
      if (answer.statusCode === 429) {
        return { status: "failed", errorClass: MANAGED_EMAIL_PROVIDER_THROTTLED };
      }
      return clearProviderRefusal(answer.statusCode)
        ? {
            status: "failed",
            errorClass: boundedErrorClass(answer.errorName ?? "", "provider_refused"),
          }
        : {
            status: "outcome_unknown",
            errorClass: boundedErrorClass(answer.errorName ?? "", "provider_ambiguous"),
          };
  }
}

/** What to change for the SES refusals a new deployment usually meets. */
function sesFixHint(answer: SesSendResult | undefined): string | null {
  if (answer?.kind === "no_credentials") {
    return `Amazon SES could not get AWS credentials (${answer.errorName}); give the API and worker pods an AWS identity (EC2 instance role with metadata hop limit 2, IRSA or EKS Pod Identity) allowed ses:SendEmail`;
  }
  if (answer?.kind !== "answered") return null;
  if (answer.errorName === "AccessDeniedException") {
    return "the AWS identity Opengeni runs with needs ses:SendEmail on the sender's verified identity";
  }
  if (answer.errorName === "MessageRejected") {
    return "verify the OPENGENI_EMAIL_FROM address or domain in Amazon SES in OPENGENI_SES_REGION; while the SES account is in the sandbox, recipients must be verified too";
  }
  if (answer.errorName === "MailFromDomainNotVerifiedException") {
    return "verify the custom MAIL FROM domain of the sender identity in Amazon SES";
  }
  if (
    answer.errorName === "AccountSuspendedException" ||
    answer.errorName === "SendingPausedException"
  ) {
    return "sending is paused for this Amazon SES account or configuration set";
  }
  return null;
}

/** The lowercase domain of a `Name <local@domain>` or `local@domain` sender. */
export function managedEmailSenderDomain(sender: string): string | null {
  const domain = /@([^@<>\s]+)>?$/.exec(sender.trim())?.[1]?.toLowerCase().replace(/\.$/, "");
  return domain && /^[a-z0-9.-]{1,253}$/.test(domain) ? domain : null;
}

/**
 * Whether an address is on a domain reserved for documentation and testing
 * (RFC 2606 and RFC 6761): the `.test`, `.example`, `.invalid` and
 * `.localhost` top-level domains, and example.com, example.net and
 * example.org with their subdomains. No public mail provider can deliver
 * there. Other domains, including unparseable ones, are left to the provider.
 */
export function reservedRecipientDomain(address: string): boolean {
  const domain = managedEmailSenderDomain(address);
  if (!domain) return false;
  return (
    /(?:^|\.)(?:test|example|invalid|localhost)$/.test(domain) ||
    /(?:^|\.)example\.(?:com|net|org)$/.test(domain)
  );
}

/**
 * Whether a configured SES endpoint is AWS's own (for example a VPC interface
 * endpoint), which can never deliver to reserved domains, rather than an
 * emulator. An unparseable URL counts as not AWS, keeping today's behaviour.
 */
export function sesEndpointIsAws(endpointUrl: string): boolean {
  try {
    const host = new URL(endpointUrl).hostname.toLowerCase().replace(/\.$/, "");
    return /\.amazonaws\.com(?:\.cn)?$/.test(host);
  } catch {
    return false;
  }
}

/**
 * The request field a Resend refusal names, when it is on the allowlist.
 * Resend quotes the field in backticks; nothing else from its message (which
 * can contain the recipient address) is ever returned.
 */
export function resendErrorField(message: unknown): string | null {
  if (typeof message !== "string") return null;
  for (const match of message
    .slice(0, RESEND_ERROR_MESSAGE_SCAN_LIMIT)
    .matchAll(/`([a-z_]{1,32})`/g)) {
    const field = match[1]!;
    if (RESEND_ERROR_FIELDS.has(field)) return field;
  }
  return null;
}

/** Whether a Resend refusal is about the sender address or its domain. */
function resendSenderRefusal(answer: ProviderAnswer | undefined): boolean {
  if (!answer) return false;
  return (
    answer.errorField === "from" ||
    answer.errorName === "invalid_from_address" ||
    // Resend answers 403 validation_error for an unverified sending domain;
    // its other 403 (invalid_api_key) is about the key, not the sender.
    (answer.statusCode === 403 && answer.errorName === "validation_error")
  );
}

/** A reserved recipient domain: refused without contacting the provider. */
function refuseReservedRecipient(
  observability: ManagedEmailObservability,
  provider: Exclude<ReportedProvider, "none" | "smtp">,
  kind: ManagedEmailMessage["kind"],
): ManagedEmailDeliveryResult {
  observability.warn(
    `Managed ${kind} email not sent: the recipient is on a domain reserved for documentation and testing (RFC 2606, RFC 6761)`,
    {
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "failed",
      deliveryErrorClass: MANAGED_EMAIL_RECIPIENT_REFUSED,
      emailKind: kind,
      emailProvider: provider,
      reservedRecipientDomain: true,
    },
  );
  return { status: "failed", errorClass: MANAGED_EMAIL_RECIPIENT_REFUSED };
}

/**
 * One structured error per undelivered managed email: its kind, outcome and
 * errorClass, the provider's HTTP status (or SMTP reply code) and error name,
 * for Resend the allowlisted request field it refused, the sender domain and,
 * for SMTP, the message's own Message-ID. Recipients, bodies, links, tokens,
 * provider message text, the API key and the SMTP password are never logged.
 * The facts are also in the message text, because unstructured logging prints
 * only the message.
 */
function reportUndeliveredManagedEmail(
  observability: ManagedEmailObservability,
  input: {
    provider: ReportedProvider;
    kind: ManagedEmailMessage["kind"];
    sender: string;
    result: UndeliveredResult;
    providerAnswer?: ProviderAnswer;
    /** SMTP only: this message's own Message-ID, the handle for the relay's log. */
    messageId?: string;
    sesAnswer?: SesSendResult;
  },
): void {
  const senderDomain = managedEmailSenderDomain(input.sender);
  const builtInSender = input.sender === DEFAULT_MANAGED_EMAIL_FROM;
  const answer = input.providerAnswer;
  const errorField = answer?.errorField ?? null;
  const parts = [
    `Managed ${input.kind} email ${input.result.status} (${input.result.errorClass})`,
    input.provider === "none"
      ? "no email provider is configured; set OPENGENI_RESEND_API_KEY, OPENGENI_MANAGED_EMAIL_DELIVERY=ses, OPENGENI_MANAGED_EMAIL_DELIVERY=smtp with OPENGENI_SMTP_HOST, or OPENGENI_MANAGED_EMAIL_DELIVERY=disabled"
      : input.provider === "smtp"
        ? answer?.statusCode != null
          ? `${PROVIDER_LABEL.smtp} answered ${answer.statusCode}`
          : `${PROVIDER_LABEL.smtp} gave no reply code`
        : answer
          ? `${PROVIDER_LABEL[input.provider]} answered ${answer.statusCode ?? "without a status"} ${answer.errorName ?? "without an error name"}${errorField ? ` on field ${errorField}` : ""}`
          : `${PROVIDER_LABEL[input.provider]} gave no answer`,
    `sender domain ${senderDomain ?? "unparseable"}`,
  ];
  if (input.messageId) parts.push(`Message-ID ${input.messageId}`);
  if (input.provider === "smtp" && input.result.status === "outcome_unknown") {
    parts.push(
      "the relay may have accepted it; it is not sent again automatically, so check the relay's log for this Message-ID before sending another",
    );
  }
  const sesHint = input.provider === "ses" ? sesFixHint(input.sesAnswer) : null;
  if (sesHint) parts.push(sesHint);
  if (
    builtInSender &&
    input.provider === "resend" &&
    input.result.status === "failed" &&
    resendSenderRefusal(answer)
  ) {
    parts.push(
      "this is the built-in default sender, which Resend accepts only on an account that verified its domain; set OPENGENI_EMAIL_FROM to a sender on a domain verified in your Resend account",
    );
  }
  observability.error(parts.join("; "), {
    errorClass: "ManagedEmailDeliveryError",
    deliveryOutcome: input.result.status,
    deliveryErrorClass: input.result.errorClass,
    emailKind: input.kind,
    emailProvider: input.provider,
    ...(answer?.statusCode != null ? { status: answer.statusCode } : {}),
    ...(answer?.errorName ? { providerErrorName: answer.errorName } : {}),
    ...(errorField ? { providerErrorField: errorField } : {}),
    ...(senderDomain ? { senderDomain } : {}),
    ...(input.messageId ? { emailMessageId: input.messageId } : {}),
    builtInSender,
  });
}

function clearProviderRefusal(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500 && ![408, 409, 425, 429].includes(statusCode);
}

function boundedErrorClass(value: string, fallback: string): string {
  // Provider-controlled text becomes an errorClass only when it is an
  // identifier, so free-form text never reaches delivery rows or logs.
  const trimmed = typeof value === "string" ? value.trim() : "";
  return PROVIDER_ERROR_NAME_PATTERN.test(trimmed) ? trimmed.toLowerCase() : fallback;
}
