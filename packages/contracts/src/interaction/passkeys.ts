import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { INTERACTION_PROTOCOL_VERSION } from "./constants";
import { boundedOpaqueId, opaqueGeneration } from "./primitives";

// ---------------------------------------------------------------------------
// Agent-owned passkeys (design §10B.4, BR-5). browserd hosts a CDP WebAuthn
// virtual authenticator on every page target. The API loads the principal's
// passkey items into it and pulls registration and assertion events back with
// one control call around every agent browser action.
// ---------------------------------------------------------------------------

const passkeyBinary = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(16_384)
    .regex(/^[A-Za-z0-9+/_-]+={0,2}$/u, "expected base64 or base64url"),
);

/** A WebAuthn credential as the virtual authenticator holds it. Binary fields
 * use the CDP encoding (base64). `privateKey` is PKCS#8. */
export const BrowserPasskeyCredentialMaterial = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      rpId: z.string().min(1).max(253),
      credentialId: passkeyBinary,
      userHandle: passkeyBinary.nullable(),
      userName: z.string().max(512).nullable(),
      userDisplayName: z.string().max(512).nullable(),
      privateKey: passkeyBinary,
      signCount: z.number().int().nonnegative().max(0xffff_ffff),
      backupEligibility: z.boolean().optional(),
      backupState: z.boolean().optional(),
    })
    .strict(),
);

export type BrowserPasskeyCredentialMaterial = z.infer<typeof BrowserPasskeyCredentialMaterial>;

/** A vault passkey item loaded into the session's authenticators. */
export const BrowserPasskeyCredential = /* @__PURE__ */ defineSchema(() =>
  BrowserPasskeyCredentialMaterial.extend({
    itemId: primitives.uuid,
  }).strict(),
);

export type BrowserPasskeyCredential = z.infer<typeof BrowserPasskeyCredential>;

export const BrowserPasskeyEvent = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    z
      .object({
        type: z.literal("registered"),
        eventId: primitives.uuid,
        occurredAt: primitives.string.datetime({ offset: true }),
        targetId: boundedOpaqueId,
        /** Top-level origin of the page that registered it, when known. */
        origin: z.string().max(2_048).nullable(),
        credential: BrowserPasskeyCredentialMaterial,
        /** The owner of the credential set loaded when the page registered it
         *  (null when none was named). Returned only to a caller that names
         *  its own owner. */
        owner: primitives.nullableUuid.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("asserted"),
        eventId: primitives.uuid,
        occurredAt: primitives.string.datetime({ offset: true }),
        targetId: boundedOpaqueId,
        rpId: z.string().min(1).max(253),
        credentialId: passkeyBinary,
        /** Vault item the credential was loaded from; null for one registered in this session and not yet synced. */
        itemId: primitives.nullableUuid,
        signCount: z.number().int().nonnegative().max(0xffff_ffff),
      })
      .strict(),
  ]),
);

export type BrowserPasskeyEvent = z.infer<typeof BrowserPasskeyEvent>;

export const BROWSER_MAX_PASSKEY_CREDENTIALS = 256;

export const BROWSER_MAX_PASSKEY_EVENTS = 256;

/** The caller's own mark of the set it loads. Opaque to the controller, which
 * keeps it only while it holds exactly that set. */
const credentialsTag = /* @__PURE__ */ defineSchema(() => z.string().min(1).max(256));

/** Controller-private. `credentials` replaces the loaded set (null keeps it).
 * Events stay pending in browserd until a later sync acknowledges them.
 * `owner` names the agent attempt the caller syncs for. It travels as the
 * `owner` query parameter, which controllers that predate it ignore; a
 * controller that knows it records the owner of each replacement set, stamps
 * registrations with it, and never carries one owner's unacknowledged
 * registrations into another owner's set. `credentialsTag` marks the
 * replacement set; it is sent only to a controller that reports tags. */
export const BrowserPasskeySyncRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      credentials: z
        .array(BrowserPasskeyCredential)
        .max(BROWSER_MAX_PASSKEY_CREDENTIALS)
        .nullable(),
      acknowledgeEventIds: z.array(primitives.uuid).max(BROWSER_MAX_PASSKEY_EVENTS),
      owner: primitives.nullableUuid.optional(),
      credentialsTag: credentialsTag.optional(),
    })
    .strict(),
);

export type BrowserPasskeySyncRequest = z.infer<typeof BrowserPasskeySyncRequest>;

export const BrowserPasskeySyncResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      /** Page targets that currently host a virtual authenticator. */
      authenticators: primitives.nonnegativeInteger,
      events: z.array(BrowserPasskeyEvent).max(BROWSER_MAX_PASSKEY_EVENTS),
      /** Sent only when the caller opts into backup-flag negotiation. */
      supportsBackupFlags: z.literal(true).optional(),
      /** Sent only when the caller names an owner: registrations carry theirs. */
      supportsOwners: z.literal(true).optional(),
      /** The tag of the set the browser holds, or null when it holds none that
       * was tagged or the set has changed since. Sent only when the caller asks. */
      credentialsTag: credentialsTag.nullable().optional(),
    })
    .strict(),
);

export type BrowserPasskeySyncResponse = z.infer<typeof BrowserPasskeySyncResponse>;
