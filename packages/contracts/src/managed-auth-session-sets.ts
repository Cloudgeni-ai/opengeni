import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

export const MANAGED_AUTH_SESSION_SET_MAX_SLOTS = 8 as const;
export const MANAGED_AUTH_TRANSACTION_TTL_SECONDS = 600 as const;
export const MANAGED_AUTH_RETURN_INTENT_MAX_BYTES = 2_048 as const;
export const MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER = "x-opengeni-api-contract" as const;
export const MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION =
  "2026-08-personal-only-organization-setup-v1" as const;

export const ManagedAuthSessionSetMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["legacy", "dual", "broker"]),
);
export type ManagedAuthSessionSetMode = z.infer<typeof ManagedAuthSessionSetMode>;

export const ManagedAuthLoginSlotState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "reauth_required"]),
);
export type ManagedAuthLoginSlotState = z.infer<typeof ManagedAuthLoginSlotState>;

export const ManagedAuthVerifiedClaim = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.literal("email"),
    value: z.string().email().max(320),
  }),
);
export type ManagedAuthVerifiedClaim = z.infer<typeof ManagedAuthVerifiedClaim>;

/** Secret-free, browser-safe summary. Provider session ids and tokens never enter this shape. */
export const ManagedAuthLoginSlot = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    displayName: z.string().min(1).max(256),
    verifiedClaim: ManagedAuthVerifiedClaim,
    state: ManagedAuthLoginSlotState,
  }),
);
export type ManagedAuthLoginSlot = z.infer<typeof ManagedAuthLoginSlot>;

export const ManagedAuthSessionSetState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ready", "actor_change_required"]),
);
export type ManagedAuthSessionSetState = z.infer<typeof ManagedAuthSessionSetState>;

export const ManagedAuthSessionSetProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    mode: ManagedAuthSessionSetMode,
    generation: primitives.string.regex(/^[1-9][0-9]*$/),
    actorEpoch: primitives.string.regex(/^[1-9][0-9]*$/),
    csrfToken: z.string().min(32).max(512),
    selectedSlotId: primitives.nullableUuid,
    state: ManagedAuthSessionSetState,
    slots: z.array(ManagedAuthLoginSlot).max(MANAGED_AUTH_SESSION_SET_MAX_SLOTS),
  }),
);
export type ManagedAuthSessionSetProjection = z.infer<typeof ManagedAuthSessionSetProjection>;

export const ManagedAuthOperationIdentity = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    expectedGeneration: primitives.string.regex(/^[1-9][0-9]*$/),
  }),
);
export type ManagedAuthOperationIdentity = z.infer<typeof ManagedAuthOperationIdentity>;

export const BootstrapManagedAuthSessionSetRequest = ManagedAuthOperationIdentity;
export type BootstrapManagedAuthSessionSetRequest = z.infer<
  typeof BootstrapManagedAuthSessionSetRequest
>;

export const ManagedAuthReturnIntent = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.superRefine((value, context) => {
    if (new TextEncoder().encode(value).byteLength > MANAGED_AUTH_RETURN_INTENT_MAX_BYTES) {
      context.addIssue({ code: "custom", message: "return intent exceeds its UTF-8 byte limit" });
    }
    if (
      !value.startsWith("/") ||
      value.startsWith("//") ||
      value.includes("?") ||
      value.includes("#") ||
      /[\u0000-\u001f\u007f\\]/.test(value)
    ) {
      context.addIssue({
        code: "custom",
        message: "return intent must be a safe same-origin path",
      });
      return;
    }
    try {
      const parsed = new URL(value, "https://opengeni.invalid");
      const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
      const supportedPath = new RegExp(
        `^/(?:sessions/${uuid}|workspaces/${uuid}(?:/sessions(?:/${uuid})?)?)$`,
        "i",
      );
      if (
        parsed.origin !== "https://opengeni.invalid" ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        !supportedPath.test(value) ||
        parsed.pathname !== value
      ) {
        context.addIssue({
          code: "custom",
          message: "return intent contains unsafe authority data",
        });
      }
    } catch {
      context.addIssue({
        code: "custom",
        message: "return intent is not a valid same-origin path",
      });
    }
  }),
);

export const BeginManagedAuthLoginTransactionRequest = /* @__PURE__ */ defineSchema(() =>
  ManagedAuthOperationIdentity.extend({
    kind: z.enum(["add", "reauth"]),
    slotId: primitives.optionalUuid,
    returnIntent: ManagedAuthReturnIntent.optional(),
  }).superRefine((value, context) => {
    if ((value.kind === "reauth") !== Boolean(value.slotId)) {
      context.addIssue({
        code: "custom",
        path: ["slotId"],
        message: "reauth requires exactly one slot id and add forbids one",
      });
    }
  }),
);
export type BeginManagedAuthLoginTransactionRequest = z.infer<
  typeof BeginManagedAuthLoginTransactionRequest
>;

export const ManagedAuthLoginTransaction = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    kind: z.enum(["add", "reauth"]),
    expiresAt: primitives.dateTime,
    returnIntentId: primitives.nullableUuid,
  }),
);
export type ManagedAuthLoginTransaction = z.infer<typeof ManagedAuthLoginTransaction>;

export const ManagedAuthSocialProvider = /* @__PURE__ */ defineSchema(() =>
  z.enum(["google", "github", "apple", "microsoft"]),
);
export type ManagedAuthSocialProvider = z.infer<typeof ManagedAuthSocialProvider>;

/**
 * Mirrors `SignupAttribution` from `./signup-attribution` (a contract test pins
 * them together). Declared here, not imported, so the browser session-set
 * client does not pull the attribution module into a new shared web chunk.
 */
const SocialStartAttributionValue = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._~+-]+$/),
);
const SocialStartAttribution = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      utmSource: SocialStartAttributionValue.optional(),
      utmMedium: SocialStartAttributionValue.optional(),
      utmCampaign: SocialStartAttributionValue.optional(),
      utmContent: SocialStartAttributionValue.optional(),
      ref: SocialStartAttributionValue.optional(),
    })
    .strict(),
);

export const StartManagedAuthSocialTransactionRequest = /* @__PURE__ */ defineSchema(() =>
  ManagedAuthOperationIdentity.extend({
    transactionId: primitives.uuid,
    provider: ManagedAuthSocialProvider,
    signupChallengeToken: z.string().max(2048).optional(),
    /** Heedeo signup scoring token; ignored when not a string within bounds. */
    heedeoToken: z.string().max(4096).optional().catch(undefined),
    /**
     * Optional untrusted first-touch campaign tokens, used only by the
     * content-free sign-up acquisition counter when this start creates a new
     * account. Invalid attribution is dropped rather than failing the sign-in.
     */
    attribution: SocialStartAttribution.optional().catch(undefined),
  }),
);
export type StartManagedAuthSocialTransactionRequest = z.infer<
  typeof StartManagedAuthSocialTransactionRequest
>;

export const StartManagedAuthSocialTransactionResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url().max(4_096),
  }),
);
export type StartManagedAuthSocialTransactionResponse = z.infer<
  typeof StartManagedAuthSocialTransactionResponse
>;

export const CompleteManagedAuthEmailPasswordTransactionRequest =
  /* @__PURE__ */ defineSchema(() =>
    ManagedAuthOperationIdentity.extend({
      transactionId: primitives.uuid,
      email: z.string().email().max(320),
      password: z.string().min(1).max(1_024),
    }),
  );
export type CompleteManagedAuthEmailPasswordTransactionRequest = z.infer<
  typeof CompleteManagedAuthEmailPasswordTransactionRequest
>;

export const CompleteManagedAuthLoginTransactionResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    projection: ManagedAuthSessionSetProjection,
    returnIntent: ManagedAuthReturnIntent.nullable(),
  }),
);
export type CompleteManagedAuthLoginTransactionResponse = z.infer<
  typeof CompleteManagedAuthLoginTransactionResponse
>;

export const CancelManagedAuthLoginTransactionRequest = /* @__PURE__ */ defineSchema(() =>
  ManagedAuthOperationIdentity.extend({
    transactionId: primitives.uuid,
  }),
);
export type CancelManagedAuthLoginTransactionRequest = z.infer<
  typeof CancelManagedAuthLoginTransactionRequest
>;

export const SelectManagedAuthLoginSlotRequest = /* @__PURE__ */ defineSchema(() =>
  ManagedAuthOperationIdentity.extend({
    slotId: primitives.uuid,
  }),
);
export type SelectManagedAuthLoginSlotRequest = z.infer<typeof SelectManagedAuthLoginSlotRequest>;

export const LogoutManagedAuthLoginSlotRequest = /* @__PURE__ */ defineSchema(() =>
  ManagedAuthOperationIdentity.extend({
    slotId: primitives.uuid,
    replacementSlotId: primitives.nullableUuid,
  }),
);
export type LogoutManagedAuthLoginSlotRequest = z.infer<typeof LogoutManagedAuthLoginSlotRequest>;

export const LogoutManagedAuthSessionSetRequest = ManagedAuthOperationIdentity;
export type LogoutManagedAuthSessionSetRequest = z.infer<typeof LogoutManagedAuthSessionSetRequest>;

export const ManagedAuthLogoutAllReceipt = /* @__PURE__ */ defineSchema(() =>
  z.object({
    generation: primitives.string.regex(/^[1-9][0-9]*$/),
    actorEpoch: primitives.string.regex(/^[1-9][0-9]*$/),
    state: z.literal("logged_out"),
  }),
);
export type ManagedAuthLogoutAllReceipt = z.infer<typeof ManagedAuthLogoutAllReceipt>;

export const ResolveManagedAuthDeepLinkRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: ManagedAuthReturnIntent,
  }),
);
export type ResolveManagedAuthDeepLinkRequest = z.infer<typeof ResolveManagedAuthDeepLinkRequest>;

export const ManagedAuthDeepLinkResolution = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("current") }),
    z.object({ kind: z.literal("switch_required"), slot: ManagedAuthLoginSlot }),
    z.object({ kind: z.literal("unavailable") }),
  ]),
);
export type ManagedAuthDeepLinkResolution = z.infer<typeof ManagedAuthDeepLinkResolution>;

export const ManagedAuthSessionSetErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "actor_change_required",
    "actor_mutation_in_flight",
    "api_contract_changed",
    "browser_session_set_required",
    "browser_session_set_unavailable",
    // Email/password completion: the provider refused this sign-in. These are
    // answers about the credentials or the account, never a server failure.
    "email_not_verified",
    "generation_conflict",
    "invalid_credentials",
    "invalid_browser_session_set_request",
    "invalid_transaction",
    "managed_authentication_required",
    "managed_authentication_unavailable",
    "operation_outcome_unknown",
    "operation_reused",
    "origin_rejected",
    "login_transaction_rate_limited",
    "provider_route_blocked",
    "sign_in_email_not_allowed",
    "sign_in_refused",
    "slot_limit_reached",
    "slot_already_exists",
    "slot_unavailable",
    "sso_required",
  ]),
);
export type ManagedAuthSessionSetErrorCode = z.infer<typeof ManagedAuthSessionSetErrorCode>;
