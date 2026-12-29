import { X509Certificate } from "node:crypto";
import { DEFAULT_MANAGED_EMAIL_FROM } from "./default-values";
import type { Settings } from "./schema";

/** Every environment variable that configures the SMTP relay. */
export const SMTP_DELIVERY_ENV_NAMES = [
  "OPENGENI_SMTP_HOST",
  "OPENGENI_SMTP_PORT",
  "OPENGENI_SMTP_TLS_MODE",
  "OPENGENI_SMTP_ALLOW_PLAINTEXT",
  "OPENGENI_SMTP_TLS_VERIFY",
  "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64",
  "OPENGENI_SMTP_USERNAME",
  "OPENGENI_SMTP_PASSWORD",
  "OPENGENI_SMTP_CONNECT_TIMEOUT_MS",
  "OPENGENI_SMTP_SOCKET_TIMEOUT_MS",
  "OPENGENI_SMTP_SEND_TIMEOUT_MS",
] as const;

export type SmtpTlsMode = "implicit" | "starttls" | "none";

/** The effective, validated SMTP relay of OPENGENI_MANAGED_EMAIL_DELIVERY=smtp. */
export type SmtpDeliverySettings = {
  host: string;
  port: number;
  tlsMode: SmtpTlsMode;
  /** Verify the relay's certificate. Meaningless for `none`. */
  tlsVerify: boolean;
  /** PEM of a private CA: when set, the only authority trusted for the relay. */
  tlsCaPem: string | null;
  auth: { username: string; password: string } | null;
  /** Bare address of OPENGENI_EMAIL_FROM, sent as the SMTP envelope sender. */
  envelopeFrom: string;
  connectTimeoutMs: number;
  socketTimeoutMs: number;
  sendTimeoutMs: number;
};

const SMTP_DEFAULT_PORT: Record<SmtpTlsMode, number> = {
  implicit: 465,
  starttls: 587,
  none: 25,
};

const SMTP_HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}))*\.?$/;

const SMTP_IPV6_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;

const EMAIL_ADDRESS_PATTERN = /^[^\s<>@"(),:;[\]\\]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/**
 * The bare address of a `Name <local@domain>` or `local@domain` sender, or
 * null when it is neither. Line breaks and a second address are refused, so
 * the value is safe as an SMTP envelope sender.
 */
export function managedEmailSenderAddress(sender: string): string | null {
  if (/[\r\n\0]/.test(sender)) return null;
  const trimmed = sender.trim();
  const bracketed = /^[^<>]*<([^<>]+)>$/.exec(trimmed);
  const address = bracketed ? bracketed[1]! : trimmed;
  return EMAIL_ADDRESS_PATTERN.test(address) ? address : null;
}

function parsesAsX509Certificate(pem: string): boolean {
  try {
    return new X509Certificate(pem).raw.length > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve and validate the SMTP relay settings. Throws a message naming the
 * offending variable; the password is never part of any message.
 */
export function resolveSmtpDeliverySettings(
  settings: Pick<
    Settings,
    | "emailFrom"
    | "smtpHost"
    | "smtpPort"
    | "smtpTlsMode"
    | "smtpAllowPlaintext"
    | "smtpTlsVerify"
    | "smtpTlsCaCertificateBase64"
    | "smtpUsername"
    | "smtpPassword"
    | "smtpConnectTimeoutMs"
    | "smtpSocketTimeoutMs"
    | "smtpSendTimeoutMs"
  >,
): SmtpDeliverySettings {
  const host = settings.smtpHost?.trim() ?? "";
  if (!host) {
    throw new Error("OPENGENI_SMTP_HOST is required when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp");
  }
  if (!SMTP_HOSTNAME_PATTERN.test(host) && !(host.includes(":") && SMTP_IPV6_PATTERN.test(host))) {
    throw new Error(
      "OPENGENI_SMTP_HOST must be a hostname or IP address, without a scheme, port or brackets",
    );
  }
  const tlsMode: SmtpTlsMode = settings.smtpTlsMode ?? "starttls";
  if (tlsMode === "none" && !settings.smtpAllowPlaintext) {
    throw new Error(
      "OPENGENI_SMTP_TLS_MODE=none sends email unencrypted and requires OPENGENI_SMTP_ALLOW_PLAINTEXT=true",
    );
  }
  if (tlsMode !== "none" && settings.smtpAllowPlaintext) {
    throw new Error(
      "OPENGENI_SMTP_ALLOW_PLAINTEXT=true applies only to OPENGENI_SMTP_TLS_MODE=none; unset it",
    );
  }
  let tlsCaPem: string | null = null;
  if (settings.smtpTlsCaCertificateBase64) {
    if (tlsMode === "none") {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 has no effect with OPENGENI_SMTP_TLS_MODE=none; unset it",
      );
    }
    if (!settings.smtpTlsVerify) {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 has no effect with OPENGENI_SMTP_TLS_VERIFY=false; unset one of them",
      );
    }
    const compact = settings.smtpTlsCaCertificateBase64.replace(/\s+/g, "");
    const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(compact)
      ? Buffer.from(compact, "base64").toString("utf8")
      : "";
    // Every certificate in the bundle must parse: a truncated or corrupted PEM
    // that keeps its markers would otherwise boot and then fail every send.
    const certificates =
      decoded.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    if (certificates.length === 0 || !certificates.every(parsesAsX509Certificate)) {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 must be the base64 of a PEM CA certificate (base64 -w0 ca.pem)",
      );
    }
    tlsCaPem = decoded;
  }
  const username = settings.smtpUsername ?? "";
  const password = settings.smtpPassword ?? "";
  if (Boolean(username) !== Boolean(password)) {
    throw new Error("OPENGENI_SMTP_USERNAME and OPENGENI_SMTP_PASSWORD must be set together");
  }
  if (password && tlsMode === "none") {
    throw new Error(
      "OPENGENI_SMTP_PASSWORD cannot be used with OPENGENI_SMTP_TLS_MODE=none: credentials are never sent unencrypted",
    );
  }
  if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) {
    throw new Error(
      "OPENGENI_SMTP_USERNAME and OPENGENI_SMTP_PASSWORD must not contain line breaks",
    );
  }
  if (settings.emailFrom === DEFAULT_MANAGED_EMAIL_FROM) {
    throw new Error(
      "OPENGENI_EMAIL_FROM must be set to a sender your SMTP relay accepts when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
  }
  const envelopeFrom = managedEmailSenderAddress(settings.emailFrom);
  if (!envelopeFrom) {
    throw new Error(
      "OPENGENI_EMAIL_FROM must be `Name <local@domain>` or `local@domain` when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
  }
  if (settings.smtpConnectTimeoutMs > settings.smtpSendTimeoutMs) {
    throw new Error(
      "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must not exceed OPENGENI_SMTP_SEND_TIMEOUT_MS",
    );
  }
  return {
    host,
    port: settings.smtpPort ?? SMTP_DEFAULT_PORT[tlsMode],
    tlsMode,
    tlsVerify: settings.smtpTlsVerify,
    tlsCaPem,
    auth: username ? { username, password } : null,
    envelopeFrom,
    connectTimeoutMs: settings.smtpConnectTimeoutMs,
    socketTimeoutMs: settings.smtpSocketTimeoutMs,
    sendTimeoutMs: settings.smtpSendTimeoutMs,
  };
}
