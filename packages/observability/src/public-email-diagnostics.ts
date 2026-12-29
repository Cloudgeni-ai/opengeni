import type { Attributes } from "./values";

const MANAGED_EMAIL_KINDS = new Set([
  "email_verification",
  "password_reset",
  "organization_user_setup",
  "sign_in_method_changed",
  "account_deletion_completed",
  "billing_credit_notification",
  "site_abuse_notice",
]);

const MANAGED_EMAIL_ERROR_CLASS_PATTERN = /^[a-z0-9_-]{1,64}$/;

const MANAGED_EMAIL_PROVIDER_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// The request field a provider named in its refusal, only from the fields an
// email send has; never the provider's message text.
const MANAGED_EMAIL_PROVIDER_ERROR_FIELDS = new Set([
  "to",
  "from",
  "subject",
  "html",
  "text",
  "reply_to",
  "tags",
  "scheduled_at",
]);

// The SMTP transport's own Message-ID: a digest of the delivery key at the
// deployment's sender domain, never a recipient or provider-supplied value.
const MANAGED_EMAIL_MESSAGE_ID_PATTERN = /^<og\.[0-9a-f]{40}@[a-z0-9.-]{1,253}>$/;

const MANAGED_EMAIL_SENDER_DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function projectManagedEmailDeliveryDiagnosticAttributes(
  attributes: Attributes,
): Attributes {
  if (attributes.errorClass !== "ManagedEmailDeliveryError") return {};
  // The delivery's bounded outcome, the provider's identifier-shaped error name
  // (its HTTP status or SMTP reply code travels as `status`), the deployment's
  // own sender domain and the SMTP transport's own digest-shaped Message-ID.
  // Recipients, bodies, links and provider message text never cross.
  const {
    deliveryOutcome,
    deliveryErrorClass,
    emailKind,
    emailProvider,
    providerErrorName,
    providerErrorField,
    reservedRecipientDomain,
    senderDomain,
    emailMessageId,
    builtInSender,
  } = attributes;
  return {
    ...(deliveryOutcome === "failed" || deliveryOutcome === "outcome_unknown"
      ? { deliveryOutcome }
      : {}),
    ...(typeof deliveryErrorClass === "string" &&
    MANAGED_EMAIL_ERROR_CLASS_PATTERN.test(deliveryErrorClass)
      ? { deliveryErrorClass }
      : {}),
    ...(typeof emailKind === "string" && MANAGED_EMAIL_KINDS.has(emailKind) ? { emailKind } : {}),
    ...(emailProvider === "resend" ||
    emailProvider === "ses" ||
    emailProvider === "smtp" ||
    emailProvider === "none"
      ? { emailProvider }
      : {}),
    ...(typeof providerErrorName === "string" &&
    MANAGED_EMAIL_PROVIDER_ERROR_NAME_PATTERN.test(providerErrorName)
      ? { providerErrorName }
      : {}),
    ...(typeof providerErrorField === "string" &&
    MANAGED_EMAIL_PROVIDER_ERROR_FIELDS.has(providerErrorField)
      ? { providerErrorField }
      : {}),
    ...(reservedRecipientDomain === true ? { reservedRecipientDomain } : {}),
    ...(typeof senderDomain === "string" && MANAGED_EMAIL_SENDER_DOMAIN_PATTERN.test(senderDomain)
      ? { senderDomain }
      : {}),
    ...(typeof emailMessageId === "string" && MANAGED_EMAIL_MESSAGE_ID_PATTERN.test(emailMessageId)
      ? { emailMessageId }
      : {}),
    ...(typeof builtInSender === "boolean" ? { builtInSender } : {}),
  };
}
