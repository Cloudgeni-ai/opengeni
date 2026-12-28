/**
 * The one credential rotation every subscription-core refresh runs, inside a
 * chat turn or outside one (operations, usage reads, administered
 * connections). The caller supplies the authority-specific writes; the
 * rotation decides what is persisted, so every path stores the same facts,
 * including the plan the new token reports.
 */
import { subscriptionCoreCredentialRefresher } from "@opengeni/subscriptions";

import type { Database } from "../database";

import { decryptEnvironmentValue, encryptEnvironmentValue } from "../environment-crypto";

import { subscriptionCoreProviderId, type SubscriptionCoreProvider } from "./provider";
import {
  type RotatedSubscriptionCredential,
  type SubscriptionRefreshClaimOutcome,
  type SubscriptionRefreshClaimRequest,
  type SubscriptionRefreshRefusal,
  type SubscriptionRefreshTarget,
  withSubscriptionRefreshLease,
} from "./refresh-lease";

/**
 * One credential refresh's authority. `claim` is one short transaction that
 * rechecks the caller's access to the connection and claims its refresh lease
 * (`refresh-lease.ts`); storing the result needs only the lease.
 */
export type SubscriptionCoreCredentialRefreshAuthority = {
  target: Omit<SubscriptionRefreshTarget, "provider">;
  claim(request: SubscriptionRefreshClaimRequest): Promise<SubscriptionRefreshClaimOutcome>;
};

export type SubscriptionCoreCredentialRotationOutcome =
  | {
      kind: "refreshed";
      /** The rotated credential, already persisted. */
      credential: unknown;
      refreshGeneration: number;
      /** The plan the rotated credential reported (persisted with it). */
      planType: string | null;
    }
  /** Another refresh or credential writer already advanced the generation. */
  | { kind: "superseded" }
  | { kind: "relogin"; message: string; marked: boolean }
  | { kind: Exclude<SubscriptionRefreshRefusal, "changed"> }
  | { kind: "error"; error: unknown };

/** Decrypt and decode a stored credential with the provider's codec. */
export function decodeSubscriptionCoreCredential(
  provider: SubscriptionCoreProvider,
  key: Uint8Array,
  encrypted: string,
): unknown {
  let plaintext: string;
  try {
    plaintext = decryptEnvironmentValue(key, encrypted);
  } catch {
    // Fixed text and no cause: never echo ciphertext or key material.
    throw new Error(`A core ${provider.adapter.displayName} credential could not be decrypted`);
  }
  // The adapter throws fixed text for malformed plaintext (never echoing it).
  return provider.adapter.credential.decode(plaintext);
}

/**
 * One credential refresh: claim the connection's lease, run the adapter's
 * rotation outside any transaction, then store the rotated credential, or mark
 * the connection needs-relogin when only a new sign-in recovers. Failures are
 * returned, never thrown.
 */
export async function rotateSubscriptionCoreCredential(
  db: Database,
  provider: SubscriptionCoreProvider,
  key: Uint8Array,
  authority: SubscriptionCoreCredentialRefreshAuthority,
  observedRefreshGeneration: number,
  now: () => Date,
  /** `wait: false`: fail at once instead of waiting for another refresh (refresh-lease.ts). */
  options: { wait?: boolean | undefined } = {},
): Promise<SubscriptionCoreCredentialRotationOutcome> {
  type Exchanged =
    | ({ kind: "rotated"; credential: unknown } & RotatedSubscriptionCredential)
    /** `stored` is shown on the connection; `message` goes to the caller. */
    | { kind: "relogin"; message: string; stored: string };
  let result;
  try {
    result = await withSubscriptionRefreshLease<Exchanged>(
      db,
      { ...authority.target, provider: subscriptionCoreProviderId(provider) },
      observedRefreshGeneration,
      (request) => authority.claim(request),
      {
        exchange: async ({ credentialEncrypted }, call) => {
          const current = decodeSubscriptionCoreCredential(provider, key, credentialEncrypted);
          // Renewal depends on the credential's format, never on the provider.
          const refresher = subscriptionCoreCredentialRefresher(provider.adapter, current);
          if (!refresher) {
            // A credential that never renews (an API key, a setup token) is
            // refreshed only when it expired or the provider refused it: only
            // a new sign-in recovers.
            const message = provider.adapter.reloginText("");
            return { kind: "relogin", message, stored: message };
          }
          try {
            const rotated = await refresher.rotate(current, call);
            return {
              kind: "rotated",
              credential: rotated.credential,
              credentialEncrypted: encryptEnvironmentValue(
                key,
                provider.adapter.credential.encode(rotated.credential),
              ),
              expiresAt: rotated.expiresAt ?? null,
              refreshedAt: now(),
              planType: rotated.planType ?? null,
            };
          } catch (error) {
            const message = refresher.reloginMessage(error);
            if (message === null) throw error;
            return { kind: "relogin", message, stored: provider.adapter.reloginText(message) };
          }
        },
        record: (settle, exchanged) =>
          exchanged.kind === "rotated" ? settle.persist(exchanged) : settle.fail(exchanged.stored),
      },
      options,
    );
  } catch (error) {
    return { kind: "error", error };
  }
  if (result.status === "refused")
    return result.reason === "changed" ? { kind: "superseded" } : { kind: result.reason };
  const { exchanged, recorded } = result;
  if (exchanged.kind === "relogin")
    return { kind: "relogin", message: exchanged.message, marked: recorded };
  if (!recorded) return { kind: "superseded" };
  return {
    kind: "refreshed",
    credential: exchanged.credential,
    refreshGeneration: observedRefreshGeneration + 1,
    planType: exchanged.planType,
  };
}
