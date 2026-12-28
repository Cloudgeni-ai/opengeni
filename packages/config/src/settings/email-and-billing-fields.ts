import { z } from "zod";
import { DEFAULT_BILLING_LEGACY_ACCOUNT_IDS } from "../defaults";
import { DEFAULT_MANAGED_EMAIL_FROM } from "./default-values";
import { EnvBoolean } from "./env-values";

export const emailFields = {
  // Managed mode sends sign-up verification, organization user setup and sign-in
  // method notices by email. "disabled" is an explicit operator choice for
  // deployments that provision accounts another way: nothing is ever sent, and
  // those deliveries settle as failed with errorClass "delivery_disabled".
  // "ses" sends through Amazon SES with the AWS SDK default credential chain
  // (instance role, IRSA, Pod Identity), so no email key is stored.
  // "smtp" sends the same emails through the operator's own SMTP relay (the
  // OPENGENI_SMTP_* settings below) instead of Resend, so no message leaves for
  // a third-party email service.
  managedEmailDelivery: z.enum(["resend", "ses", "smtp", "disabled"]).default("resend"),
  resendApiKey: z.string().optional(),
  // Amazon SES region for managed email ("ses" delivery only).
  sesRegion: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]+)+-\d+$/u, "must be an AWS region such as eu-west-1")
    .optional(),
  // SES endpoint override, such as a VPC interface endpoint URL.
  sesEndpointUrl: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "must be an https:// URL")
    .optional(),
  // Optional SES configuration set applied to every managed email.
  sesConfigurationSet: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u, "must be an SES configuration set name")
    .optional(),
  emailFrom: z.string().default(DEFAULT_MANAGED_EMAIL_FROM),
  // SMTP relay for OPENGENI_MANAGED_EMAIL_DELIVERY=smtp. Every OPENGENI_SMTP_*
  // value is rejected at boot unless that mode is selected, so a relay that was
  // configured but not selected can never silently fall back to Resend.
  smtpHost: z.string().optional(),
  // Default by TLS mode: 465 (implicit), 587 (starttls), 25 (none).
  smtpPort: z.coerce
    .number({ message: "OPENGENI_SMTP_PORT must be a TCP port (1-65535)" })
    .int("OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .min(1, "OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .max(65_535, "OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .optional(),
  // implicit: TLS from the first byte. starttls: the session must upgrade with
  // STARTTLS before anything else is sent, and a server that does not offer it
  // is refused. none: never encrypted; needs OPENGENI_SMTP_ALLOW_PLAINTEXT=true
  // and cannot carry a password.
  smtpTlsMode: z
    .enum(["implicit", "starttls", "none"], {
      message: "OPENGENI_SMTP_TLS_MODE must be implicit, starttls or none",
    })
    .optional(),
  smtpAllowPlaintext: EnvBoolean.default(false),
  // The relay's certificate is verified against the process trust store.
  // false accepts any certificate and is logged as a warning at startup.
  smtpTlsVerify: EnvBoolean.default(true),
  // Base64 of a PEM CA certificate (or bundle) the relay's certificate chains
  // to, for a relay behind a private CA. When set it is the only CA trusted
  // for the SMTP connection (the system roots are not), and it applies to that
  // connection only.
  smtpTlsCaCertificateBase64: z.string().optional(),
  smtpUsername: z.string().optional(),
  smtpPassword: z.string().optional(),
  // Connecting covers DNS, TCP, the greeting and the TLS upgrade; the socket
  // timeout is the longest silence tolerated afterwards; the send timeout
  // bounds one whole delivery and stays below the two-minute invitation
  // delivery claim, so a send can never outlive the claim that settles it.
  smtpConnectTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)",
    })
    .int("OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .min(1_000, "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .max(60_000, "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .default(10_000),
  smtpSocketTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)",
    })
    .int("OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .min(1_000, "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .max(60_000, "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .default(30_000),
  smtpSendTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)",
    })
    .int("OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .min(5_000, "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .max(90_000, "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .default(60_000),
};

export const billingFields = {
  stripeSecretKey: z.string().optional(),
  stripeAccountDeletionOtherModeSecretKey: z.string().optional(),
  billingAutoTopUpEnabled: EnvBoolean.default(false),
  stripePublishableKey: z.string().optional(),
  stripeWebhookSecret: z.string().optional(),
  stripeCreditsProductId: z.string().optional(),
  // Enables subscription service paths only; top-up billing remains independent.
  subscriptionPlansEnabled: EnvBoolean.default(false),
  // Internal accounts billed on the terms from before the app/API split
  // (docs/billing-origin.md#internal-accounts-cloudgeni-and-our-team): any
  // credit pays any use, no own-key platform fee, no newly metered tool
  // charges. Defaults to DEFAULT_BILLING_LEGACY_ACCOUNT_IDS (CloudGeni's host
  // account and our own team's organizations); "none" lists no account.
  // Organizations with Console agents (organization agents, docs/agents.md
  // "Console agents") turned on: comma-separated account ids, or `*` for every
  // organization. Empty (the default) turns them off everywhere.
  orgAgentsAccountIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim().toLowerCase())
            .filter(Boolean)
        : value,
    z.array(z.union([z.literal("*"), z.string().uuid()])).default([]),
  ),
  billingLegacyAccountIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.trim().toLowerCase() === "none"
          ? []
          : value
              .split(",")
              .map((id) => id.trim().toLowerCase())
              .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([...DEFAULT_BILLING_LEGACY_ACCOUNT_IDS]),
  ),
  /**
   * Platform fee on bring-your-own-key use (own API keys; connected
   * subscriptions pay no fee and need a paid plan of at least $20/month
   * instead), in basis points of each call's list-price equivalent.
   * Charged only while credit billing is active, and payable only from paid
   * credit. 0 turns the fee off.
   */
  byokPlatformFeeBps: z.coerce.number().int().min(0).max(10_000).default(500),
  /**
   * Operator opt-in for API-origin work (organization access keys, embedded
   * products) to use the organization's own connected subscriptions (Claude,
   * Codex, SuperGrok). Off by default: connected subscriptions are only for
   * app work. A self-hosted operator that owns the subscriptions it connects
   * may turn it on; they are responsible for their provider's terms. Paid-plan
   * requirements still apply where credit billing is active.
   */
  apiConnectedSubscriptionsEnabled: EnvBoolean.default(false),
  // On turns whose model Opengeni pays for while credit billing is active,
  // paid tools the model provider hosts cost credit: Opengeni's billed web
  // tools replace hosted search (or reported hosted searches are charged) and
  // the priced Gateway image tool replaces OpenAI hosted image generation on
  // the deployment key. False restores free hosted search and images.
  paidHostedToolsCreditBilling: EnvBoolean.default(true),
};
