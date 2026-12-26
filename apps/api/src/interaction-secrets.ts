/**
 * `{{secret:…}}` references in Browser and Computer actions (design §10B.4,
 * BR-1..3). Only agent attempts resolve: the API resolves the references in
 * the secret-bearing fields of an action right before dispatch and sends the
 * plaintext to the controller in the private `secretValues` side map. Human
 * and service callers' text is always typed literally. Agent-owned passkeys
 * ride the same seam: around every agent browser action the API loads the
 * principal's leased passkeys into browserd and pulls registration and
 * assertion events back into the vault.
 */
import {
  type AccessGrant,
  type BrowserPasskeyCredential,
  type BrowserPasskeyCredentialMaterial,
  type BrowserPasskeyEvent,
  type BrowserPasskeySyncRequest,
  type BrowserPasskeySyncResponse,
  buildMissingSecretAskCard,
  containsSecretReference,
  findInvalidSecretReferences,
  findSecretReferences,
  type InteractionSecretValues,
  INTERACTION_PROTOCOL_VERSION,
  isSecretReferenceError,
  referenceKey,
  type SecretClock,
  SecretReferenceError,
  type SecretReferenceFailure,
  type SecretPrincipal,
  type SecretResolver,
  type SecretUseContext,
  secretValueAtDispatch,
} from "@opengeni/contracts";
import { ApiHttpError } from "./http/api-error";
import { errorMessage } from "@opengeni/contracts/values";

export type AttemptSecretPrincipal = Extract<SecretPrincipal, { kind: "attempt" }>;

/** What a lease found. `credentials` is null when the set the caller holds is
 * still right. `tag` marks the set for the next lease; null when the next one
 * must load in full whatever happens. */
export type PasskeyLease = {
  credentials: BrowserPasskeyCredential[] | null;
  tag: string | null;
};

/** Vault storage for agent-owned passkeys (F2: `lease_vault_passkeys`,
 * `update_passkey_sign_count`, `release_vault_passkey_leases`). */
export interface InteractionPasskeyStore {
  /** Lease every passkey item the principal may use and no other holder holds. */
  lease(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
  ): Promise<BrowserPasskeyCredential[]>;
  /** `lease`, but which passkeys the principal may use is worked out without
   * loading them when they are the set `held` marks. A store without it loads
   * them every time. */
  leaseUnlessHeld?(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
    held: string | null,
  ): Promise<PasskeyLease>;
  /** Save a passkey the agent just registered, and say on which item it is.
   * Null when it is saved in a connected vault that doesn't list it here yet;
   * saving it again then makes no second copy. */
  saveRegistered(
    principal: AttemptSecretPrincipal,
    input: { credential: BrowserPasskeyCredentialMaterial; origin: string | null },
  ): Promise<{ itemId: string | null }>;
  /** Finish a save that stopped halfway, as when the API restarted: the
   * passkey is on `itemId`, but may still belong in the vault the person chose.
   * If it is in a password manager already, a second copy here is archived.
   * Answers with the item it is on now, like `saveRegistered`. */
  finishRegistered?(
    principal: AttemptSecretPrincipal,
    input: {
      credential: BrowserPasskeyCredentialMaterial;
      origin: string | null;
      itemId: string;
    },
  ): Promise<{ itemId: string | null }>;
  /** What to tell the agent about a passkey saved elsewhere than in the vault
   * the person chose for new secrets; null when there is nothing to tell. */
  keptHereNotice?(principal: AttemptSecretPrincipal, itemId: string): Promise<string | null>;
  /** Monotonic write-back (`greatest(existing, new)`). `credentialId` names
   * the passkey when the item is a connected login that may hold several. */
  updateSignCount(
    principal: AttemptSecretPrincipal,
    itemId: string,
    signCount: number,
    credentialId?: string,
  ): Promise<void>;
  release(holder: string): Promise<void>;
}

export interface InteractionSecretsPort {
  /** The principal's resolver, or null when secrets are unavailable here.
   * A resolver with `enabled: false` (capability off) also passes text through
   * literally (Q-35). */
  resolverFor(principal: AttemptSecretPrincipal): Promise<SecretResolver | null>;
  passkeys: InteractionPasskeyStore | null;
  clock?: SecretClock;
}

export type InteractionSecretsLog = (event: string, fields: Record<string, unknown>) => void;

/** The attempt principal of an agent grant. Human, service and incomplete
 * grants have none, so their text is never resolved (BR-1). */
export function attemptSecretPrincipal(grant: AccessGrant): AttemptSecretPrincipal | null {
  if (grant.principalKind !== "agent_attempt") return null;
  const metadata = grant.metadata ?? {};
  const sessionId = metadata["sessionId"];
  const turnId = metadata["turnId"];
  const attemptId = metadata["attemptId"];
  const executionGeneration = metadata["executionGeneration"];
  if (
    typeof sessionId !== "string" ||
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration)
  ) {
    return null;
  }
  return {
    kind: "attempt",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    turnId,
    attemptId,
    executionGeneration,
  };
}

/** The public failure: nothing was dispatched. `details.secretReference` is
 * the model-facing `{error, failures, askCard, hint}` object; it never
 * contains values. */
export function secretReferenceHttpError(error: SecretReferenceError): ApiHttpError {
  const output = JSON.parse(error.toModelOutput()) as Record<string, unknown>;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: `${error.message}. ${String(output["hint"] ?? "")}`.trim(),
    retryable: false,
    outcomeUnknown: false,
    details: { reason: "secret_reference_error", secretReference: output },
  });
}

function referenceFailure(
  raw: string,
  code: SecretReferenceFailure["code"],
  message: string,
): SecretReferenceFailure {
  return { raw, code, message };
}

/** Every string in a JSON-like value (native desktop call arguments). */
export function collectStringsDeep(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 32) return out;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value))
    for (const entry of value) collectStringsDeep(entry, out, depth + 1);
  else if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) collectStringsDeep(entry, out, depth + 1);
  }
  return out;
}

/**
 * Resolve the references in `texts` for an agent grant. Returns undefined
 * when the text must be dispatched literally (non-agent caller, no marker,
 * secrets unavailable or off). Returns a (possibly empty) side map otherwise;
 * an empty map still tells the controller to remove `\{{secret:…}}` escapes.
 * TOTP codes are computed last, at dispatch (Q-33). Throws ApiHttpError(422)
 * before anything is dispatched when any reference fails (I2).
 */
export async function resolveInteractionSecretValues(input: {
  port: InteractionSecretsPort | null | undefined;
  grant: AccessGrant;
  texts: readonly string[];
  use: SecretUseContext;
  /** Runs once the text is known to carry references for an agent with
   * secrets enabled, before anything resolves: a controller that cannot
   * accept secret values refuses here, with nothing used or dispatched. */
  beforeResolve?: () => Promise<void>;
}): Promise<InteractionSecretValues | undefined> {
  const { port, grant, texts, use, beforeResolve } = input;
  if (!port) return undefined;
  if (!texts.some((text) => containsSecretReference(text))) return undefined;
  const principal = attemptSecretPrincipal(grant);
  if (!principal) return undefined;
  const resolver = await port.resolverFor(principal);
  if (!resolver || !resolver.enabled) return undefined;
  await beforeResolve?.();
  const failures: SecretReferenceFailure[] = [];
  for (const text of texts) {
    for (const invalid of findInvalidSecretReferences(text)) {
      failures.push(
        referenceFailure(invalid.raw, "invalid_reference", `invalid reference: ${invalid.reason}`),
      );
    }
  }
  const references = texts.flatMap((text) => findSecretReferences(text));
  for (const reference of references) {
    if (reference.kind === "secretfile") {
      failures.push(
        referenceFailure(
          reference.raw,
          "secretfile_not_allowed",
          "{{secretfile:…}} is for commands that read a file path; type the value with {{secret:…}}",
        ),
      );
    }
  }
  if (failures.length > 0) throw secretReferenceHttpError(new SecretReferenceError(failures));
  if (references.length === 0) return {};
  let resolved;
  try {
    resolved = await resolver.resolve(references, use);
  } catch (error) {
    if (isSecretReferenceError(error)) {
      if (error instanceof SecretReferenceError) throw secretReferenceHttpError(error);
      // A structurally equal error from another copy of the contracts module.
      const foreign = error as unknown as {
        failures: SecretReferenceFailure[];
        askCard?: SecretReferenceError["askCard"];
        approval?: SecretReferenceError["approval"];
      };
      throw secretReferenceHttpError(
        new SecretReferenceError(
          foreign.failures,
          foreign.askCard ?? buildMissingSecretAskCard(foreign.failures, { hasActingHuman: false }),
          foreign.approval ?? null,
        ),
      );
    }
    throw error;
  }
  const values: InteractionSecretValues = {};
  const ordered = [...resolved.values()].sort(
    (left, right) => Number(left.material.type === "totp") - Number(right.material.type === "totp"),
  );
  for (const value of ordered) {
    const material = await secretValueAtDispatch(value, port.clock);
    if (typeof material !== "string") {
      failures.push(
        referenceFailure(
          value.reference.raw,
          "binary_value",
          "this field holds a file; browsers and desktops can only type text",
        ),
      );
      continue;
    }
    values[value.key] = material;
  }
  if (failures.length > 0) throw secretReferenceHttpError(new SecretReferenceError(failures));
  for (const reference of references) {
    if (values[referenceKey(reference)] === undefined) {
      throw secretReferenceHttpError(
        new SecretReferenceError([
          referenceFailure(reference.raw, "not_found", "the reference did not resolve"),
        ]),
      );
    }
  }
  return values;
}

/** Whether an action really types a saved secret, not only escaped text. */
export function usesSecretValues(values: InteractionSecretValues | undefined): boolean {
  return values !== undefined && Object.keys(values).length > 0;
}

// ---------------------------------------------------------------------------
// Passkeys
// ---------------------------------------------------------------------------

export const PASSKEY_LEASE_TTL_SECONDS = 600;
const PASSKEY_LEASE_RENEW_MS = 60_000;
const PASSKEY_SESSION_CACHE_LIMIT = 2_048;

type PasskeySessionState = {
  leasedAtMs: number;
  credentials: BrowserPasskeyCredential[];
  /** The tag the browser confirmed for exactly these credentials, if any. */
  tag: string | null;
  unsupported: boolean;
};

/** Per-process lease cache: renew at most once a minute per browser session
 * (leases last ten minutes and renew on use, Q-32). */
const passkeySessions = new Map<string, PasskeySessionState>();
/** Controller capabilities are independent of the acting principal and attempt. */
type PasskeyControllerCapabilities = { backupFlags: boolean; tags: boolean };
const passkeyControllerCapabilities = new Map<string, PasskeyControllerCapabilities>();

/** The latest pending sync per BrowserSession; later syncs chain after it. */
const passkeySyncTails = new Map<string, Promise<void>>();

export function resetPasskeySessionCacheForTests(): void {
  passkeySessions.clear();
  passkeyControllerCapabilities.clear();
  passkeySyncTails.clear();
}

/** One lease holder per BrowserSession: every target in it shares the set. */
export function passkeyLeaseHolder(browserSessionId: string): string {
  return browserSessionId;
}

export type PasskeySyncClient = {
  passkeySync(request: BrowserPasskeySyncRequest): Promise<BrowserPasskeySyncResponse>;
};

function isUnsupportedSync(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const name = (error as { name?: unknown } | null)?.name;
  return status === 404 || status === 405 || name === "BrowserControlUnsupportedError";
}

/** One key for both base64 spellings: browsers and vaults use different ones. */
function credentialIdKey(credentialId: string): string {
  return credentialId.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** The relying parties the browser holds passkeys for (no key material). */
function loadedRpIds(credentials: readonly BrowserPasskeyCredential[]): string[] {
  return [...new Set(credentials.map((credential) => credential.rpId))].sort();
}

/**
 * Load the principal's passkeys into the BrowserSession and write back what
 * happened since the last sync. Best effort: a failure is logged and never
 * fails the surrounding action. Unacknowledged events stay in browserd and
 * are retried on the next sync.
 *
 * Syncs for one BrowserSession run one at a time, in call order, so a caller
 * may start the write-back after an action without awaiting it: the next
 * action's sync waits for it instead of racing it on the same events.
 */
export function syncBrowserPasskeys(input: PasskeySyncInput): Promise<PasskeySyncResult> {
  const previous = passkeySyncTails.get(input.browserSessionId);
  const run = (previous ?? Promise.resolve()).then(() => syncBrowserPasskeysNow(input));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  passkeySyncTails.set(input.browserSessionId, tail);
  void tail.then(() => {
    if (passkeySyncTails.get(input.browserSessionId) === tail) {
      passkeySyncTails.delete(input.browserSessionId);
    }
  });
  return run;
}

/** `notices` are for the acting agent. Each is given again on every sync until
 * one names its event as `told`. */
type PasskeySyncResult = {
  saved: number;
  asserted: number;
  notices?: PasskeyNotice[];
} | null;

export type PasskeyNotice = { eventId: string; text: string };

type PasskeySyncInput = {
  port: InteractionSecretsPort | null | undefined;
  grant: AccessGrant;
  browserSessionId: string;
  controllerGeneration: string;
  client: PasskeySyncClient;
  /** Lease again now (right before an action), taking over from any other browser. */
  refresh?: boolean;
  /** A page registered or used a passkey. Runs before its events are
   * acknowledged, so a failure is retried with them. */
  onUsed?: () => Promise<void>;
  /** Events whose notices the agent has now been given. */
  told?: readonly string[];
  now?: () => number;
  log?: InteractionSecretsLog;
};

async function syncBrowserPasskeysNow(input: PasskeySyncInput): Promise<PasskeySyncResult> {
  const store = input.port?.passkeys;
  if (!store) return null;
  const principal = attemptSecretPrincipal(input.grant);
  if (!principal) {
    // Passkeys are usable only while the attempt that loaded them acts: a
    // caller acting for no attempt (a person or an API key) drives a browser
    // whose authenticators hold nothing. Its pending events stay for the
    // attempt that owns them.
    if (input.refresh === true) await clearBrowserPasskeys(input);
    return null;
  }
  const now = input.now ?? Date.now;
  const holder = passkeyLeaseHolder(input.browserSessionId);
  // Per attempt: a later turn may act for another person, so it leases (and
  // replaces browserd's credential set with) its own passkeys first.
  const bindingKey = `${input.browserSessionId}:${input.controllerGeneration}`;
  const cacheKey = `${bindingKey}:${principal.attemptId}`;
  let capabilities = passkeyControllerCapabilities.get(bindingKey);
  const rememberCapabilities = (response: BrowserPasskeySyncResponse): void => {
    capabilities = {
      backupFlags: response.supportsBackupFlags === true,
      tags: response.credentialsTag !== undefined,
    };
    passkeyControllerCapabilities.delete(bindingKey);
    passkeyControllerCapabilities.set(bindingKey, capabilities);
    while (passkeyControllerCapabilities.size > PASSKEY_SESSION_CACHE_LIMIT) {
      passkeyControllerCapabilities.delete(passkeyControllerCapabilities.keys().next().value!);
    }
  };
  let state = passkeySessions.get(cacheKey);
  if (state?.unsupported) return null;
  /** Null when the browser should still hold the right set, marked `held`. */
  const lease = async (held: string | null): Promise<PasskeyLease> => {
    const leased = store.leaseUnlessHeld
      ? await store.leaseUnlessHeld(principal, holder, PASSKEY_LEASE_TTL_SECONDS, held)
      : {
          credentials: await store.lease(principal, holder, PASSKEY_LEASE_TTL_SECONDS),
          tag: null,
        };
    state = {
      leasedAtMs: now(),
      credentials: leased.credentials ?? state?.credentials ?? [],
      // A new set has its tag only once the browser confirms it.
      tag: leased.credentials === null ? held : null,
      unsupported: false,
    };
    passkeySessions.delete(cacheKey);
    passkeySessions.set(cacheKey, state);
    while (passkeySessions.size > PASSKEY_SESSION_CACHE_LIMIT) {
      passkeySessions.delete(passkeySessions.keys().next().value!);
    }
    return leased;
  };
  const request = (
    credentials: BrowserPasskeyCredential[] | null,
    acknowledgeEventIds: string[],
    tag: string | null = null,
  ): BrowserPasskeySyncRequest => ({
    protocolVersion: INTERACTION_PROTOCOL_VERSION,
    browserSessionId: input.browserSessionId,
    controllerGeneration: input.controllerGeneration,
    // Absent already means false to both legacy and current controllers.
    // Never send new keys to a strict legacy schema, even when they are false.
    credentials:
      credentials?.map(({ backupEligibility, backupState, ...credential }) => ({
        ...credential,
        ...(capabilities?.backupFlags && backupEligibility === true
          ? { backupEligibility: true }
          : {}),
        ...(capabilities?.backupFlags && backupState === true ? { backupState: true } : {}),
      })) ?? null,
    acknowledgeEventIds,
    owner: principal.attemptId,
    ...(credentials !== null && tag !== null && capabilities?.tags ? { credentialsTag: tag } : {}),
  });
  /** Replace the browser's set. Its tag counts only if the browser repeats it. */
  const replace = async (
    { credentials, tag }: PasskeyLease,
    acknowledgeEventIds: string[],
  ): Promise<BrowserPasskeySyncResponse> => {
    const response = await input.client.passkeySync(request(credentials, acknowledgeEventIds, tag));
    rememberCapabilities(response);
    if (state && credentials !== null && tag !== null && response.credentialsTag === tag) {
      state.tag = tag;
    }
    return response;
  };
  try {
    const due =
      input.refresh === true || !state || now() - state.leasedAtMs >= PASSKEY_LEASE_RENEW_MS;
    let response: BrowserPasskeySyncResponse;
    try {
      const held = state?.tag ?? null;
      let leased: PasskeyLease = due ? await lease(held) : { credentials: null, tag: null };
      if (
        capabilities === undefined &&
        leased.credentials?.some(
          (credential) => credential.backupEligibility || credential.backupState,
        )
      ) {
        // Read-only discovery preserves pending events and the browser's higher
        // counters until normal replacement and write-back reconcile the vault.
        // Older controllers ignore the opt-in query and return their old shape.
        const probe = await input.client.passkeySync(request(null, []));
        rememberCapabilities(probe);
      }
      response = await replace(leased, []);
      if (due && leased.credentials === null && response.credentialsTag !== held) {
        // The browser restarted, was used, or holds another attempt's set.
        leased = await lease(null);
        response = await replace(leased, []);
      }
    } catch (error) {
      if (isUnsupportedSync(error)) {
        passkeySessions.set(cacheKey, {
          leasedAtMs: now(),
          credentials: [],
          tag: null,
          unsupported: true,
        });
        await store.release(holder).catch(() => undefined);
        return null;
      }
      throw error;
    }
    // The write-back after an action reports what it found even when the
    // browser held passkeys and none was used, so a sign-in that never reached
    // the authenticator is told apart from one that never had the passkey.
    const reportUnused = input.refresh !== true && (state?.credentials.length ?? 0) > 0;
    if (response.events.length === 0) {
      if (reportUnused) {
        input.log?.("browser.passkey.synced", {
          saved: 0,
          asserted: 0,
          loadedRpIds: loadedRpIds(state!.credentials),
        });
      }
      return { saved: 0, asserted: 0 };
    }
    await input.onUsed?.();
    const processed: string[] = [];
    const itemByCredential = new Map(
      (state?.credentials ?? []).map(({ credentialId, itemId }) => [
        credentialIdKey(credentialId),
        itemId,
      ]),
    );
    const notices: PasskeyNotice[] = [];
    let saved = 0;
    let asserted = 0;
    let discarded = 0;
    for (const event of response.events as BrowserPasskeyEvent[]) {
      try {
        if (event.type === "registered") {
          // Saved only for the attempt whose passkeys were loaded when the
          // page registered it. A registration made under another attempt,
          // under nobody's, or by a controller that cannot say, is dropped:
          // it never lands in another person's vault.
          if (response.supportsOwners !== true || event.owner !== principal.attemptId) {
            processed.push(event.eventId);
            discarded += 1;
            continue;
          }
          const key = credentialIdKey(event.credential.credentialId);
          const { credential, origin } = event;
          const loadedFrom = itemByCredential.get(key) ?? null;
          let itemId = loadedFrom;
          if (loadedFrom === null) {
            ({ itemId } = await store.saveRegistered(principal, { credential, origin }));
          } else if (store.finishRegistered) {
            ({ itemId } = await store.finishRegistered(principal, {
              credential,
              origin,
              itemId: loadedFrom,
            }));
          }
          if (itemId === null || itemId !== loadedFrom) {
            saved += 1;
            // Saved, but in no set the browser could load yet: it keeps the
            // passkey itself for as long as the event is not acknowledged.
            if (itemId === null) continue;
            itemByCredential.set(key, itemId);
          }
          if (!input.told?.includes(event.eventId)) {
            const text = (await store.keptHereNotice?.(principal, itemId)) ?? null;
            if (text !== null) {
              notices.push({ eventId: event.eventId, text });
              continue;
            }
          }
        } else {
          const itemId =
            event.itemId ?? itemByCredential.get(credentialIdKey(event.credentialId)) ?? null;
          if (itemId !== null) {
            await store.updateSignCount(principal, itemId, event.signCount, event.credentialId);
            asserted += 1;
          } else {
            input.log?.("browser.passkey.assertion_unmatched", { rpId: event.rpId });
          }
        }
        processed.push(event.eventId);
      } catch (error) {
        input.log?.("browser.passkey.event_failed", {
          type: event.type,
          message: errorMessage(error),
        });
      }
    }
    // New items are loaded with their item IDs so later assertions write back.
    await replace(saved > 0 ? await lease(null) : { credentials: null, tag: null }, processed);
    if (discarded > 0) input.log?.("browser.passkey.registrations_discarded", { discarded });
    if (saved > 0 || asserted > 0 || reportUnused) {
      input.log?.("browser.passkey.synced", {
        saved,
        asserted,
        loadedRpIds: loadedRpIds(state?.credentials ?? []),
      });
    }
    return { saved, asserted, ...(notices.length > 0 ? { notices } : {}) };
  } catch (error) {
    input.log?.("browser.passkey.sync_failed", {
      message: errorMessage(error),
    });
    return null;
  }
}

/** Empty the BrowserSession's authenticators before an action no attempt
 * owns. Best effort, like every sync: a controller without passkeys has
 * nothing to clear. */
async function clearBrowserPasskeys(input: PasskeySyncInput): Promise<void> {
  try {
    await input.client.passkeySync({
      protocolVersion: INTERACTION_PROTOCOL_VERSION,
      browserSessionId: input.browserSessionId,
      controllerGeneration: input.controllerGeneration,
      credentials: [],
      acknowledgeEventIds: [],
    });
  } catch (error) {
    if (isUnsupportedSync(error)) return;
    input.log?.("browser.passkey.sync_failed", { message: errorMessage(error) });
  }
}

/** Release the BrowserSession's passkey leases (session end). Best effort. */
export async function releaseBrowserPasskeys(
  port: InteractionSecretsPort | null | undefined,
  browserSessionId: string,
): Promise<void> {
  for (const key of [...passkeySessions.keys()]) {
    if (key.startsWith(`${browserSessionId}:`)) passkeySessions.delete(key);
  }
  for (const key of [...passkeyControllerCapabilities.keys()]) {
    if (key.startsWith(`${browserSessionId}:`)) passkeyControllerCapabilities.delete(key);
  }
  await port?.passkeys?.release(passkeyLeaseHolder(browserSessionId)).catch(() => undefined);
}
