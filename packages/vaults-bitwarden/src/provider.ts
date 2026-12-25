import { createHash } from "node:crypto";
import { cutText, loginForPasskey } from "@opengeni/vaults";
import {
  VAULT_LIMITS,
  VaultProviderError,
  parseTotpInput,
  restrictToOperations,
  type ProviderCallBudget,
  type ProviderFieldValue,
  type ProviderItemMeta,
  type ProviderVault,
  type ProviderWriteField,
  type SecretMaterial,
  type VaultProvider,
  type VaultProviderCapabilities,
  type VaultProviderContext,
  type VaultProviderOperations,
} from "./contract";
import {
  BitwardenHttp,
  BITWARDEN_MAX_RESPONSE_BYTES,
  CLIENT_HEADERS,
  rateLimited,
  statusError,
  unconfirmedWrite,
  type BitwardenApiKey,
  type BitwardenEndpoints,
  type BitwardenHttpOptions,
  type BitwardenServerConfig,
} from "./client";
import {
  BITWARDEN_ITEM_REUSE_MS,
  BITWARDEN_SNAPSHOT_REUSE_MS,
  accountResponses,
  clearAccountResponses,
  untilAborted,
  type CachedItem,
  type CachedVault,
} from "./cache";
import {
  BitwardenCryptoError,
  decryptAttachment,
  decryptBytes,
  decryptOptional,
  decryptUserKey,
  deriveMasterKey,
  encryptAttachment,
  encryptBytes,
  encryptString,
  generateSymmetricKey,
  kdfFromServer,
  rsaDecrypt,
  symmetricKeyBytes,
  symmetricKeyFromBytes,
  toB64,
  type SymmetricKey,
} from "./crypto";
import {
  ATTACHMENT_FIELD_PREFIX,
  CIPHER_LOGIN,
  WriteRefused,
  addPasskeyRequest,
  archivedDateOf,
  cipherPasskeys,
  createPasskeyRequest,
  createRequest,
  fieldValue,
  isProtected,
  itemKey,
  json,
  mapCipher,
  passkeyCounterRequest,
  renamesField,
  revisionOf,
  updateRequest,
  type Json,
  type MappedField,
} from "./mapping";

/**
 * What a Bitwarden account can do through its API key and keys. Logins,
 * notes, cards, identities and SSH keys are Bitwarden's own types; API-key
 * and file items are stored as secure notes (see mapping.ts); files are
 * attachments. Archive is Bitwarden's own Archive where the server and the
 * account have it, else the trash (see `archiveItem`); a vault reports
 * `archiveKind: "trash"` when it falls back.
 */
export const BITWARDEN_OPERATIONS: VaultProviderOperations = {
  createItemTypes: ["login", "api_key", "note", "file", "card", "identity", "ssh_key"],
  updateItem: true,
  removeField: true,
  archiveItem: true,
  archiveKind: "archive",
  deleteItem: false,
  restoreItem: false,
  readFiles: true,
  writeFiles: true,
  createTotp: true,
  updateTotp: true,
  createVault: false,
  restoreFieldHistory: false,
};

/**
 * How old a downloaded vault may be when a caller asks to check again: long
 * enough that refreshing several linked vaults together downloads it once.
 * The account's change time is still checked for each of them.
 */
const BITWARDEN_FORCED_REUSE_MS = 5_000;

/** The account's own items ("My vault"); every other vault id is a collection id. */
export const PERSONAL_VAULT_ID = "personal";

/**
 * What Opengeni stores, encrypted, for a connection. The master password is
 * never stored: setup uses it once to open the account's user key, and the
 * user key alone decrypts the vault from then on. Changing the master
 * password keeps the user key; rotating the account's encryption key in
 * Bitwarden needs a reconnect.
 */
export interface BitwardenCredentials extends BitwardenEndpoints, BitwardenApiKey {
  /** Base64 of the 64-byte user key. */
  userKey: string;
}

export interface BitwardenSetupInput {
  /** The server address: https://vault.bitwarden.com, https://vault.bitwarden.eu or a self-hosted one. */
  serverUrl: string;
  clientId: string;
  clientSecret: string;
  masterPassword: string;
}

export interface BitwardenRuntimeOptions extends BitwardenHttpOptions {
  /** Local development against an http:// server only. */
  allowHttp?: boolean;
}

export interface BitwardenVaultProviderOptions extends BitwardenRuntimeOptions {
  credentials: BitwardenCredentials;
  /**
   * The connection and its version. What the server refused is remembered for
   * exactly this state, so connecting again clears it in every process.
   * Without it, as when a person verifies the connection, nothing remembered
   * is used: the server is asked.
   */
  connectionState?: string;
  /** Operations verified at setup; the adapter narrows to them and never widens. */
  operations?: VaultProviderOperations;
}

export type BitwardenVaultProvider = VaultProvider & { readonly id: "bitwarden" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, what: string): string {
  if (!UUID.test(value))
    throw new VaultProviderError("provider_not_found", `No such Bitwarden ${what}`);
  return value.toLowerCase();
}

function list(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.map(json).filter((entry): entry is Json => entry !== null)
    : [];
}

function lower(value: unknown): string | null {
  return typeof value === "string" && value ? value.toLowerCase() : null;
}

/** Checks the API key's shape before anything is sent. */
export function parseApiKey(input: { clientId: string; clientSecret: string }): BitwardenApiKey {
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (/^organization\./i.test(clientId)) {
    throw new VaultProviderError(
      "provider_auth_invalid",
      "That is an organization API key. Use the personal API key of the account Opengeni should use (Settings, Security, Keys, View API key).",
    );
  }
  if (!/^user\.[0-9a-f-]{36}$/i.test(clientId) || clientSecret.length < 8) {
    throw new VaultProviderError(
      "provider_auth_invalid",
      "Enter the personal API key's client ID (user.…) and client secret from Settings, Security, Keys, View API key.",
    );
  }
  return { clientId, clientSecret };
}

/* ----------------------------------------------------------------------------
   Tokens. One per API key per process, reused until shortly before it
   expires. Login is the rate-limited call; everything else is cheap.
   -------------------------------------------------------------------------- */

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const TOKEN_MARGIN_MS = 120_000;
const tokens = new Map<string, Promise<CachedToken>>();
const settled = new Map<string, CachedToken>();

/**
 * How long a refused sign-in is answered from memory. Every command that uses
 * a secret would otherwise sign in again, and use up the server's sign-in
 * limit for every healthy connection from the same address.
 */
export const BITWARDEN_REFUSAL_REUSE_MS = 30_000;

interface Refusal {
  until: number;
  error: VaultProviderError;
}

/** What the server refused lately, by API key and connection (`connectionState`). */
const refusals = new Map<string, Refusal>();

function rememberRefusal(http: BitwardenHttp, key: string | null, error: VaultProviderError): void {
  if (key === null) return;
  const forMs =
    error.code === "provider_rate_limited"
      ? (error.retryAfterMs ?? 60_000)
      : BITWARDEN_REFUSAL_REUSE_MS;
  const until = http.clock() + forMs;
  // Answers that cross: the longest wait the server asked for stands.
  if ((refusals.get(key)?.until ?? 0) < until) refusals.set(key, { until, error });
}

/** Refuses without a request while the server's last refusal stands. */
function assertNotRefused(http: BitwardenHttp, key: string | null): void {
  const refusal = key === null ? undefined : refusals.get(key);
  if (!refusal) return;
  const left = refusal.until - http.clock();
  if (left <= 0) {
    refusals.delete(key!);
    return;
  }
  const { code, message } = refusal.error;
  throw new VaultProviderError(code, message, code === "provider_rate_limited" ? left : undefined);
}

/** The server accepts this API key again: every connection with it may ask. */
function forgetRefusals(signInKey: string): void {
  for (const key of refusals.keys()) if (key.startsWith(signInKey)) refusals.delete(key);
}

function tokenKey(endpoints: BitwardenEndpoints, apiKey: BitwardenApiKey): string {
  return createHash("sha256")
    .update(`${endpoints.identityUrl}\n${apiKey.clientId}\n${apiKey.clientSecret}`)
    .digest("hex");
}

/** Forgets every cached token and server answer (tests). */
export function resetBitwardenTokens(): void {
  clearAccountResponses();
  tokens.clear();
  settled.clear();
  refusals.clear();
}

async function accessToken(
  http: BitwardenHttp,
  endpoints: BitwardenEndpoints,
  apiKey: BitwardenApiKey,
  signal: AbortSignal | undefined,
  /** `refusedBy` names the connection whose refusals count; setup has none. */
  options: { stale?: string; refusedBy?: string | null } = {},
): Promise<string> {
  const { stale, refusedBy = null } = options;
  const key = tokenKey(endpoints, apiKey);
  const now = http.clock();
  for (const [other, token] of settled) {
    if (token.expiresAt - TOKEN_MARGIN_MS <= now) {
      settled.delete(other);
      tokens.delete(other);
    }
  }
  for (const [other, refusal] of refusals) {
    if (refusal.until <= now) refusals.delete(other);
  }
  const current = settled.get(key);
  if (current && current.accessToken !== stale) return current.accessToken;
  let pending = tokens.get(key);
  if (!pending || (current && current.accessToken === stale)) {
    assertNotRefused(http, refusedBy);
    settled.delete(key);
    // Every waiting caller shares it, so no one caller's signal may end it.
    pending = http.login(endpoints, apiKey).then((response) => {
      const token = { accessToken: response.accessToken, expiresAt: response.expiresAt };
      settled.set(key, token);
      return token;
    });
    tokens.set(key, pending);
    pending.catch((error: unknown) => {
      if (tokens.get(key) === pending) tokens.delete(key);
      // An outage is asked again at the next use; an answer is not.
      if (error instanceof VaultProviderError && error.code !== "provider_unavailable")
        rememberRefusal(http, refusedBy, error);
    });
  }
  return (await untilAborted(pending, signal)).accessToken;
}

/* ----------------------------------------------------------------------------
   Account keys and the per-attempt vault snapshot.
   -------------------------------------------------------------------------- */

interface AccountKeys {
  userId: string;
  email: string | null;
  /** Premium, personally or through a paid organization: what Bitwarden's Archive needs. */
  premium: boolean;
  userKey: SymmetricKey;
  orgKeys: Map<string, SymmetricKey>;
  orgNames: Map<string, string>;
  /** Organizations whose key this account could not open. */
  unreadableOrgs: Set<string>;
}

interface VaultSnapshot {
  keys: AccountKeys;
  collections: Json[];
  ciphers: Json[];
}

function staleKey(): VaultProviderError {
  return new VaultProviderError(
    "provider_auth_invalid",
    "The saved Bitwarden key no longer opens this account (its encryption key was rotated). Reconnect it with the master password.",
  );
}

/** Opens the private key and organization keys a profile carries. */
export function accountKeys(profile: Json, userKey: SymmetricKey): AccountKeys {
  const userId = lower(profile.id);
  if (!userId)
    throw new VaultProviderError("provider_unavailable", "Bitwarden returned no account");
  let privateKey: Uint8Array | null = null;
  if (typeof profile.privateKey === "string" && profile.privateKey) {
    try {
      privateKey = decryptBytes(profile.privateKey, userKey);
    } catch (error) {
      if (error instanceof BitwardenCryptoError && error.reason === "unsupported") {
        throw new VaultProviderError("provider_unavailable", `Bitwarden: ${error.message}`);
      }
      throw staleKey();
    }
  }
  const orgKeys = new Map<string, SymmetricKey>();
  const orgNames = new Map<string, string>();
  const unreadableOrgs = new Set<string>();
  for (const org of list(profile.organizations)) {
    const id = lower(org.id);
    if (!id) continue;
    if (typeof org.name === "string") orgNames.set(id, org.name);
    // Invited or accepted but unconfirmed members have no key yet.
    if (typeof org.key !== "string" || !org.key || !privateKey) {
      unreadableOrgs.add(id);
      continue;
    }
    try {
      orgKeys.set(id, symmetricKeyFromBytes(rsaDecrypt(org.key, privateKey)));
    } catch {
      unreadableOrgs.add(id);
    }
  }
  return {
    userId,
    email: typeof profile.email === "string" ? profile.email : null,
    premium: profile.premium === true || profile.premiumFromOrganization === true,
    userKey,
    orgKeys,
    orgNames,
    unreadableOrgs,
  };
}

function ownerKey(keys: AccountKeys, cipher: Json): SymmetricKey {
  const org = lower(cipher.organizationId);
  if (!org) return keys.userKey;
  const key = keys.orgKeys.get(org);
  if (!key) {
    throw new VaultProviderError(
      "provider_permission_denied",
      "This Bitwarden account cannot open the organization's items yet; an owner must confirm it in the organization's Members page",
    );
  }
  return key;
}

/**
 * Whether a cipher belongs to a vault. Trashed items do not; archived items
 * do, marked archived (Bitwarden's archive is per person, so this is the
 * connected account's own view).
 */
function inVault(cipher: Json, vaultId: string): boolean {
  if (cipher.deletedDate) return false;
  if (vaultId === PERSONAL_VAULT_ID) return !cipher.organizationId;
  return (
    Array.isArray(cipher.collectionIds) && cipher.collectionIds.some((id) => lower(id) === vaultId)
  );
}

function assertMirrorable(meta: ProviderItemMeta): void {
  if (
    meta.fields.length > VAULT_LIMITS.fieldsPerItem ||
    meta.websites.length > VAULT_LIMITS.websitesPerItem ||
    meta.websites.some((website) => website.length > VAULT_LIMITS.websiteMaxChars)
  ) {
    throw new VaultProviderError(
      "provider_inventory_incomplete",
      `A Bitwarden item has more than ${VAULT_LIMITS.fieldsPerItem} fields or ${VAULT_LIMITS.websitesPerItem} websites (or a website over ${VAULT_LIMITS.websiteMaxChars} characters), more than can be mirrored`,
    );
  }
}

function writeRefused(error: unknown): never {
  if (error instanceof WriteRefused) throw new VaultProviderError(error.code, error.message);
  throw error;
}

/* ----------------------------------------------------------------------------
   Setup.
   -------------------------------------------------------------------------- */

/**
 * Signs in with the API key, opens the account with the master password and
 * returns what to store. The master password is used here only.
 */
export async function connectBitwarden(
  input: BitwardenSetupInput,
  options: BitwardenRuntimeOptions & { signal?: AbortSignal },
): Promise<{ credentials: BitwardenCredentials; accountName: string | null; accountId: string }> {
  const apiKey = parseApiKey(input);
  if (!input.masterPassword) {
    throw new VaultProviderError("provider_auth_invalid", "Enter the account's master password");
  }
  const http = new BitwardenHttp(options);
  const endpoints = await http.discover(input.serverUrl, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.allowHttp ? { allowHttp: true } : {}),
  });
  // A person connecting it again gets the server's own answer, whatever was refused before.
  const key = tokenKey(endpoints, apiKey);
  forgetRefusals(key);
  const token = await accessToken(http, endpoints, apiKey, options.signal);
  const readProfile = (withToken: string) =>
    getJson(http, endpoints, withToken, "/accounts/profile", "reading the account", options.signal);
  const profile = await readProfile(token).catch(async (error: unknown) => {
    // The kept token may be one the server has signed out since.
    if (!(error instanceof VaultProviderError) || error.code !== "provider_auth_expired")
      throw error;
    return readProfile(
      await accessToken(http, endpoints, apiKey, options.signal, { stale: token }),
    );
  });
  const email = typeof profile.email === "string" ? profile.email : null;
  const protectedKey = typeof profile.key === "string" ? profile.key : null;
  if (!email || !protectedKey) {
    throw new VaultProviderError(
      "provider_unavailable",
      "Bitwarden did not return the account's protected key; this server version is not supported",
    );
  }
  const prelogin = await http.exchange(
    `${endpoints.identityUrl}/accounts/prelogin`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json; charset=utf-8",
        ...CLIENT_HEADERS,
      },
      body: JSON.stringify({ email }),
    },
    { signal: options.signal, what: "reading the key settings" },
  );
  if (prelogin.status === 429) throw rateLimited(prelogin.headers, "reading the key settings");
  if (prelogin.status < 200 || prelogin.status >= 300) {
    throw statusError(prelogin.status, "reading the key settings", false);
  }
  let kdfJson: Json | null = null;
  try {
    kdfJson = json(JSON.parse(new TextDecoder().decode(prelogin.body)));
  } catch {
    kdfJson = null;
  }
  let userKey: SymmetricKey;
  try {
    const kdf = kdfFromServer({
      kdf: kdfJson?.kdf ?? kdfJson?.Kdf,
      kdfIterations: kdfJson?.kdfIterations ?? kdfJson?.KdfIterations,
      kdfMemory: kdfJson?.kdfMemory ?? kdfJson?.KdfMemory,
      kdfParallelism: kdfJson?.kdfParallelism ?? kdfJson?.KdfParallelism,
    });
    const masterKey = await deriveMasterKey(input.masterPassword, email, kdf);
    userKey = decryptUserKey(protectedKey, masterKey);
    masterKey.fill(0);
  } catch (error) {
    if (error instanceof BitwardenCryptoError) {
      throw new VaultProviderError(
        error.reason === "unsupported" ? "provider_unavailable" : "provider_auth_invalid",
        error.reason === "unsupported"
          ? `Bitwarden: ${error.message}`
          : "The master password does not open this Bitwarden account",
      );
    }
    throw error;
  }
  const keys = accountKeys(profile, userKey);
  return {
    credentials: { ...endpoints, ...apiKey, userKey: toB64(symmetricKeyBytes(userKey)) },
    accountName: keys.email,
    accountId: keys.userId,
  };
}

async function getJson(
  http: BitwardenHttp,
  endpoints: BitwardenEndpoints,
  token: string,
  path: string,
  what: string,
  signal?: AbortSignal,
): Promise<Json> {
  const response = await http.api(endpoints, token, "GET", path, undefined, { signal, what });
  if (response.status === 429) throw rateLimited(response.headers, what);
  if (response.status < 200 || response.status >= 300)
    throw statusError(response.status, what, false, response.json);
  const body = json(response.json);
  if (!body)
    throw new VaultProviderError(
      "provider_unavailable",
      `Bitwarden returned unreadable data (${what})`,
    );
  return body;
}

/* ----------------------------------------------------------------------------
   The provider.
   -------------------------------------------------------------------------- */

export function createBitwardenVaultProvider(
  options: BitwardenVaultProviderOptions,
): BitwardenVaultProvider {
  const http = new BitwardenHttp(options);
  const credentials = options.credentials;
  const endpoints: BitwardenEndpoints = {
    serverUrl: credentials.serverUrl,
    apiUrl: credentials.apiUrl,
    identityUrl: credentials.identityUrl,
  };
  const apiKey: BitwardenApiKey = {
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
  };
  const signInKey = tokenKey(endpoints, apiKey);
  const refusalKey = options.connectionState ? `${signInKey}|${options.connectionState}` : null;
  let userKey: SymmetricKey;
  try {
    userKey = symmetricKeyFromBytes(new Uint8Array(Buffer.from(credentials.userKey, "base64")));
  } catch {
    throw staleKey();
  }
  if (!userKey.macKey) throw staleKey();

  // One listing works on one vault snapshot. What the server answered is
  // shared by every provider of the same connection and person in this
  // process (cache.ts): a provider is made for each use of a secret.
  const snapshots = new WeakMap<ProviderCallBudget, Map<string, Promise<VaultSnapshot>>>();
  const profiles = new WeakMap<ProviderCallBudget, Promise<AccountKeys>>();
  const configs = new WeakMap<ProviderCallBudget, Promise<BitwardenServerConfig>>();

  /** What this connection's server answered lately, for exactly this person and workspace. */
  const responses = (ctx: VaultProviderContext) =>
    accountResponses(
      [
        endpoints.apiUrl,
        endpoints.identityUrl,
        apiKey.clientId,
        apiKey.clientSecret,
        credentials.userKey,
        ctx.connectionId,
        ctx.authority?.accountId ?? null,
        ctx.authority?.workspaceId ?? null,
        ctx.authority?.connectionWorkspaceId ?? null,
        ctx.authority?.subjectId ?? null,
      ],
      http.clock(),
    );

  /** A request other callers wait for too: one caller giving up must not end it. */
  function sharedContext(ctx: VaultProviderContext): VaultProviderContext {
    const { signal: _signal, ...shared } = ctx;
    return shared;
  }

  /** One authenticated request. Signed out or refused: nothing read before is used again. */
  async function request(
    ...input: Parameters<typeof send>
  ): Promise<{ status: number; json: unknown }> {
    try {
      return await send(...input);
    } catch (error) {
      if (
        error instanceof VaultProviderError &&
        (error.code === "provider_auth_expired" || error.code === "provider_auth_invalid")
      ) {
        const cache = responses(input[0]);
        cache.items.clear();
        cache.vault = null;
        cache.profile = null;
      }
      throw error;
    }
  }

  /**
   * A token the server no longer accepts is replaced once. While the server's
   * last refusal stands (a refused sign-in, a 429) nothing is sent at all.
   */
  async function send(
    ctx: VaultProviderContext,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
    what: string,
    extra: { write?: boolean; maxBytes?: number } = {},
  ): Promise<{ status: number; json: unknown }> {
    assertNotRefused(http, refusalKey);
    let token = await accessToken(http, endpoints, apiKey, ctx.signal, { refusedBy: refusalKey });
    for (let attempt = 0; ; attempt += 1) {
      const response = await http.api(endpoints, token, method, path, body, {
        signal: ctx.signal,
        what,
        ...(extra.write ? { write: true } : {}),
        ...(extra.maxBytes ? { maxBytes: extra.maxBytes } : {}),
      });
      // A 401 is answered before the request is handled, so even a write is safe to resend.
      if (response.status === 401 && attempt === 0) {
        token = await accessToken(http, endpoints, apiKey, ctx.signal, {
          stale: token,
          refusedBy: refusalKey,
        });
        continue;
      }
      if (response.status === 429) {
        const limited = rateLimited(response.headers, what);
        rememberRefusal(http, refusalKey, limited);
        throw limited;
      }
      if (response.status < 200 || response.status >= 300) {
        const refused = statusError(response.status, what, extra.write === true, response.json);
        if (response.status === 401 && settled.get(signInKey)?.accessToken === token) {
          // A new sign-in did not help, so another one now would not either.
          settled.delete(signInKey);
          tokens.delete(signInKey);
          rememberRefusal(http, refusalKey, refused);
        }
        throw refused;
      }
      // A person's check was answered, so what was refused before is over.
      if (refusalKey === null) forgetRefusals(signInKey);
      return { status: response.status, json: response.json };
    }
  }

  async function requestJson(
    ctx: VaultProviderContext,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
    what: string,
    extra: { write?: boolean; maxBytes?: number } = {},
  ): Promise<Json> {
    const response = await request(ctx, method, path, body, what, extra);
    const parsed = json(response.json);
    if (!parsed) {
      // The server accepted the request, so a write was or may have been applied.
      throw extra.write
        ? unconfirmedWrite(what)
        : new VaultProviderError(
            "provider_unavailable",
            `Bitwarden returned unreadable data (${what})`,
          );
    }
    return parsed;
  }

  function account(ctx: VaultProviderContext): Promise<AccountKeys> {
    let pending = ctx.forceRefresh ? undefined : profiles.get(ctx.budget);
    if (!pending) {
      const cache = responses(ctx);
      let entry = cache.profile;
      if (
        ctx.forceRefresh ||
        !entry ||
        http.clock() - entry.startedAt >= BITWARDEN_SNAPSHOT_REUSE_MS
      ) {
        const next = {
          startedAt: http.clock(),
          json: requestJson(
            sharedContext(ctx),
            "GET",
            "/accounts/profile",
            undefined,
            "reading the account",
          ),
        };
        entry = next;
        cache.profile = next;
        next.json.catch(() => {
          if (cache.profile === next) cache.profile = null;
        });
      }
      pending = untilAborted(entry.json, ctx.signal).then((profile) =>
        accountKeys(profile, userKey),
      );
      profiles.set(ctx.budget, pending);
      pending.catch(() => {
        if (profiles.get(ctx.budget) === pending) profiles.delete(ctx.budget);
      });
    }
    return pending;
  }

  /** The account's change time, or null when this server does not tell it. */
  async function accountRevision(ctx: VaultProviderContext): Promise<number | null> {
    try {
      const { json: value } = await request(
        ctx,
        "GET",
        "/accounts/revision-date",
        undefined,
        "checking for changes",
      );
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch (error) {
      if (error instanceof VaultProviderError && error.code === "provider_not_found") return null;
      throw error;
    }
  }

  /**
   * The encrypted vault, downloaded once and reused while the account's
   * change time stands. The change time is read before the download, so a
   * change made meanwhile downloads it again.
   */
  async function vaultResponse(ctx: VaultProviderContext): Promise<Json> {
    const cache = responses(ctx);
    const calledAt = http.clock();
    const reuseMs = ctx.forceRefresh ? BITWARDEN_FORCED_REUSE_MS : BITWARDEN_SNAPSHOT_REUSE_MS;
    const entry = cache.vault;
    if (entry && calledAt - entry.startedAt < reuseMs) {
      const answer = await untilAborted(entry.answer, ctx.signal);
      const revision = answer.revision === null ? null : await accountRevision(ctx);
      if (revision !== null && revision === answer.revision) return answer.sync;
      // Another caller may have seen the change first and be downloading already.
      if (cache.vault !== entry && cache.vault && cache.vault.startedAt >= calledAt) {
        return (await untilAborted(cache.vault.answer, ctx.signal)).sync;
      }
    }
    const shared = sharedContext(ctx);
    const next: CachedVault = {
      startedAt: http.clock(),
      answer: accountRevision(shared).then(async (revision) => ({
        revision,
        sync: await requestJson(
          shared,
          "GET",
          "/sync?excludeDomains=true",
          undefined,
          "reading the vault",
          { maxBytes: BITWARDEN_MAX_RESPONSE_BYTES },
        ),
      })),
    };
    cache.vault = next;
    next.answer.catch(() => {
      if (cache.vault === next) cache.vault = null;
    });
    return (await untilAborted(next.answer, ctx.signal)).sync;
  }

  function snapshot(ctx: VaultProviderContext): Promise<VaultSnapshot> {
    let byEpoch = snapshots.get(ctx.budget);
    if (!byEpoch) {
      byEpoch = new Map();
      snapshots.set(ctx.budget, byEpoch);
    }
    const epoch = ctx.cacheEpoch ?? "";
    let pending = ctx.forceRefresh ? undefined : byEpoch.get(epoch);
    if (!pending) {
      pending = vaultResponse(ctx).then((sync) => {
        const profile = json(sync.profile);
        if (!profile)
          throw new VaultProviderError("provider_unavailable", "Bitwarden returned no account");
        const keys = accountKeys(profile, userKey);
        profiles.set(ctx.budget, Promise.resolve(keys));
        return { keys, collections: list(sync.collections), ciphers: list(sync.ciphers) };
      });
      const entry = pending;
      byEpoch.set(epoch, entry);
      entry.catch(() => {
        if (byEpoch!.get(epoch) === entry) byEpoch!.delete(epoch);
      });
    }
    return pending;
  }

  /** After a write: nothing read before it is reused, here or by another provider. */
  function forget(ctx: VaultProviderContext) {
    snapshots.delete(ctx.budget);
    const cache = responses(ctx);
    cache.vault = null;
    cache.items.clear();
  }

  async function serverConfig(ctx: VaultProviderContext): Promise<BitwardenServerConfig> {
    let pending = configs.get(ctx.budget);
    if (!pending) {
      assertNotRefused(http, refusalKey);
      pending = http.serverConfig(endpoints, ctx.signal);
      configs.set(ctx.budget, pending);
      pending.catch((error: unknown) => {
        if (configs.get(ctx.budget) === pending) configs.delete(ctx.budget);
        if (error instanceof VaultProviderError && error.code === "provider_rate_limited")
          rememberRefusal(http, refusalKey, error);
      });
    }
    return pending;
  }

  /**
   * Whether Opengeni's Archive can use Bitwarden's own Archive for this
   * account: the server offers it and the account has premium (Vaultwarden
   * gives every account premium). Otherwise archiving moves items to the trash.
   */
  async function archiveAvailable(ctx: VaultProviderContext, keys?: AccountKeys): Promise<boolean> {
    const config = await serverConfig(ctx);
    if (!config.archive) return false;
    return (keys ?? (await account(ctx))).premium;
  }

  function reportFresh(ctx: VaultProviderContext) {
    const at = new Date(http.clock()).toISOString();
    ctx.onFreshness?.({
      state: "current",
      lastCheckedAt: at,
      sourceSyncedAt: at,
      source: "live",
      errorCode: null,
      retryAt: null,
    });
  }

  /** The collection a vault id names, from this attempt's snapshot. */
  function collectionOf(snap: VaultSnapshot, vaultId: string): Json {
    const collection = snap.collections.find((candidate) => lower(candidate.id) === vaultId);
    if (!collection)
      throw new VaultProviderError("provider_not_found", "No such Bitwarden collection");
    return collection;
  }

  function vaultOf(externalVaultId: string): string {
    return externalVaultId === PERSONAL_VAULT_ID
      ? PERSONAL_VAULT_ID
      : assertUuid(externalVaultId, "collection");
  }

  async function liveCipher(
    ctx: VaultProviderContext,
    vault: string,
    itemId: string,
  ): Promise<Json> {
    const cipher = await requestJson(
      ctx,
      "GET",
      `/ciphers/${assertUuid(itemId, "item")}/details`,
      undefined,
      "reading the item",
    );
    // An item is addressed through its vault; never read or change it through another.
    if (!inVault(cipher, vault))
      throw new VaultProviderError("provider_not_found", "No such item in this Bitwarden vault");
    return cipher;
  }

  /**
   * The item for reading its values: the server's answer is reused for
   * `BITWARDEN_ITEM_REUSE_MS`, then the item is asked for again. It is still
   * encrypted; every use decrypts it with the key loaded for that use.
   */
  async function itemForRead(
    ctx: VaultProviderContext,
    vault: string,
    itemId: string,
    fresh: boolean,
  ): Promise<{ item: CachedItem; cipher: Json; reused: boolean }> {
    const cache = responses(ctx);
    const key = `${vault}|${assertUuid(itemId, "item")}`;
    const epoch = ctx.cacheEpoch ?? null;
    const now = http.clock();
    const current = cache.items.get(key);
    if (
      current &&
      !fresh &&
      !ctx.forceRefresh &&
      current.epoch === epoch &&
      now - current.startedAt < BITWARDEN_ITEM_REUSE_MS
    ) {
      return {
        item: current,
        cipher: await untilAborted(current.cipher, ctx.signal),
        reused: true,
      };
    }
    const item: CachedItem = {
      startedAt: now,
      epoch,
      cipher: liveCipher(sharedContext(ctx), vault, itemId),
      files: new Map(),
    };
    cache.items.set(key, item);
    item.cipher.catch(() => {
      if (cache.items.get(key) === item) cache.items.delete(key);
    });
    return { item, cipher: await untilAborted(item.cipher, ctx.signal), reused: false };
  }

  /**
   * Adds one file to a cipher as an attachment, encrypted as Bitwarden
   * clients do: a new attachment key wrapped in the item's key, the file name
   * encrypted with the item's key, and the body under the attachment key. The
   * server says where the body goes: to itself (self-hosted, Vaultwarden) or
   * to blob storage (Bitwarden cloud).
   */
  async function addAttachment(
    ctx: VaultProviderContext,
    cipher: Json,
    ownerKeyValue: SymmetricKey,
    file: { name: string; bytes: Uint8Array },
  ): Promise<void> {
    const holder = itemKey(cipher, ownerKeyValue);
    const attachmentKey = generateSymmetricKey();
    const body = encryptAttachment(file.bytes, attachmentKey);
    const fileName = encryptString(file.name, holder);
    const cipherId = lower(cipher.id);
    const upload = await requestJson(
      ctx,
      "POST",
      `/ciphers/${cipherId}/attachment/v2`,
      {
        key: encryptBytes(symmetricKeyBytes(attachmentKey), holder),
        fileName,
        fileSize: body.byteLength,
        adminRequest: false,
      },
      "adding the attachment",
      { write: true },
    );
    const attachmentId = typeof upload.attachmentId === "string" ? upload.attachmentId : null;
    if (!attachmentId) {
      throw new VaultProviderError(
        "provider_outcome_unknown",
        "Bitwarden did not confirm the attachment; check the item before trying again",
      );
    }
    if (upload.fileUploadType === 1 && typeof upload.url === "string") {
      await http.uploadToBlob(upload.url, body, ctx.signal);
      return;
    }
    const form = new FormData();
    form.append("data", new Blob([body.slice().buffer]), fileName);
    await request(
      ctx,
      "POST",
      `/ciphers/${cipherId}/attachment/${encodeURIComponent(attachmentId)}`,
      form,
      "uploading the attachment",
      { write: true },
    );
  }

  async function deleteAttachment(
    ctx: VaultProviderContext,
    cipher: Json,
    attachmentId: string,
  ): Promise<void> {
    await request(
      ctx,
      "DELETE",
      `/ciphers/${lower(cipher.id)}/attachment/${encodeURIComponent(attachmentId)}`,
      undefined,
      "removing the attachment",
      { write: true },
    );
  }

  /** What a write does to attachments, checked before anything is sent. */
  function attachmentPlan(
    fields: readonly ProviderWriteField[],
    existing: readonly MappedField[],
    fileName: (attachment: Json) => string | null,
  ): { add: Array<{ name: string; bytes: Uint8Array }>; remove: string[] } {
    const add: Array<{ name: string; bytes: Uint8Array }> = [];
    const remove: string[] = [];
    const replaced: string[] = [];
    const removedNames = new Set<string>();
    const key = (name: string) => name.normalize("NFC").trim().toLowerCase();
    for (const field of fields) {
      const id = field.externalFieldId;
      if (id === undefined || !id.startsWith(ATTACHMENT_FIELD_PREFIX)) continue;
      const current = existing.find((candidate) => candidate.id === id);
      if (!current || current.source.type !== "attachment") {
        throw new VaultProviderError("provider_not_found", `The item has no field ${id}`);
      }
      if (!field.remove && !field.file) {
        throw new VaultProviderError(
          "provider_conflict",
          `Send the content of "${current.name}" to change it; Bitwarden attachments change by uploading them again`,
        );
      }
      remove.push(String(current.source.attachment.id));
      removedNames.add(key(current.name));
      if (!field.file) continue;
      // An attachment is named by its file name. The mirrored name can differ
      // from that, so it is only used when the caller renamed the field.
      const name = field.renamed ? field.name : (fileName(current.source.attachment) ?? field.name);
      add.push({ name, bytes: field.file.bytes });
      replaced.push(field.renamed ? field.name : current.name);
    }
    // The names the item's other fields have after this write.
    const names = new Map<string, string>();
    for (const field of existing) {
      if (!removedNames.has(key(field.name))) names.set(field.id, key(field.name));
    }
    for (const field of fields) {
      const current = existing.find((candidate) => candidate.id === field.externalFieldId);
      if (!current || current.source.type === "attachment") continue;
      if (field.remove) names.delete(current.id);
      else if (current.source.type === "custom" && renamesField(field, current.name)) {
        names.set(current.id, key(field.name));
      }
    }
    const taken = new Set(names.values());
    for (const field of fields) {
      if (field.externalFieldId === undefined && field.kind !== "file") taken.add(key(field.name));
    }
    for (const name of replaced) {
      if (taken.has(key(name))) {
        throw new VaultProviderError(
          "provider_conflict",
          `The item already has a field named "${name}"`,
        );
      }
      taken.add(key(name));
    }
    // A new file waits until the save that frees its name is done.
    for (const field of existing) {
      if (!removedNames.has(key(field.name))) taken.add(key(field.name));
    }
    for (const field of fields) {
      if (field.externalFieldId !== undefined || field.kind !== "file") continue;
      if (!field.file) {
        throw new VaultProviderError("provider_conflict", `"${field.name}" has no file content`);
      }
      if (taken.has(key(field.name))) {
        throw new VaultProviderError(
          "provider_conflict",
          `The item already has a field named "${field.name}"`,
        );
      }
      taken.add(key(field.name));
      add.push({ name: field.name, bytes: field.file.bytes });
    }
    return { add, remove };
  }

  async function keyFor(ctx: VaultProviderContext, cipher: Json): Promise<SymmetricKey> {
    if (!cipher.organizationId) return userKey;
    const keys = await account(ctx);
    // The person may have been confirmed since the account was read.
    return keys.orgKeys.has(lower(cipher.organizationId) ?? "")
      ? ownerKey(keys, cipher)
      : ownerKey(await account({ ...ctx, forceRefresh: true }), cipher);
  }

  /** Who a new item in this vault belongs to, and the key it is encrypted with. */
  async function newItemOwner(
    ctx: VaultProviderContext,
    vault: string,
  ): Promise<{ key: SymmetricKey; orgId: string | null }> {
    if (vault === PERSONAL_VAULT_ID) return { key: userKey, orgId: null };
    const snap = await snapshot(ctx);
    const collection = collectionOf(snap, vault);
    if (collection.readOnly === true) {
      throw new VaultProviderError(
        "provider_permission_denied",
        "This Bitwarden collection is read-only for this account",
      );
    }
    const orgId = lower(collection.organizationId);
    return { key: ownerKey(snap.keys, { organizationId: orgId }), orgId };
  }

  async function createCipher(
    ctx: VaultProviderContext,
    vault: string,
    orgId: string | null,
    body: Json,
  ): Promise<Json> {
    const what = "creating the item";
    return orgId
      ? await requestJson(
          ctx,
          "POST",
          "/ciphers/create",
          { cipher: body, collectionIds: [vault] },
          what,
          { write: true },
        )
      : await requestJson(ctx, "POST", "/ciphers", body, what, { write: true });
  }

  function material(name: string, kind: MappedField["kind"], value: string): SecretMaterial {
    if (kind !== "totp") return { type: "text", value };
    try {
      return { type: "totp", params: parseTotpInput(value) };
    } catch {
      throw new VaultProviderError(
        "provider_unavailable",
        `The one-time password in "${name}" is not a valid TOTP seed`,
      );
    }
  }

  /** An attachment's description and body as the server stores them, encrypted. */
  async function downloadAttachment(
    ctx: VaultProviderContext,
    cipher: Json,
    field: MappedField,
    attachmentId: string,
    attachmentSize: unknown,
  ): Promise<{ key: string | null; body: Uint8Array }> {
    const info = await requestJson(
      ctx,
      "GET",
      `/ciphers/${String(cipher.id)}/attachment/${encodeURIComponent(attachmentId)}`,
      undefined,
      "reading the attachment",
    );
    const limit = VAULT_LIMITS.fileValueMaxBytes;
    const size = Number(info.size ?? attachmentSize);
    if (!Number.isFinite(size) || size > limit) {
      throw new VaultProviderError(
        "provider_unavailable",
        `"${field.name}" is larger than can be read from Bitwarden`,
      );
    }
    if (typeof info.url !== "string") {
      throw new VaultProviderError(
        "provider_unavailable",
        "Bitwarden returned no download address",
      );
    }
    const url = new URL(info.url, `${endpoints.serverUrl}/`).toString();
    // Type byte, IV, MAC and up to one block of padding.
    const body = await http.download(url, limit + 1 + 16 + 32 + 16, ctx.signal);
    return { key: typeof info.key === "string" && info.key ? info.key : null, body };
  }

  async function readAttachment(
    ctx: VaultProviderContext,
    item: CachedItem,
    cipher: Json,
    key: SymmetricKey,
    field: MappedField,
  ): Promise<Uint8Array> {
    if (field.source.type !== "attachment") throw new Error("not an attachment");
    const attachmentId = String(field.source.attachment.id);
    let file = item.files.get(attachmentId);
    if (!file) {
      const next = downloadAttachment(
        sharedContext(ctx),
        cipher,
        field,
        attachmentId,
        field.source.attachment.size,
      );
      file = next;
      item.files.set(attachmentId, next);
      next.catch(() => {
        if (item.files.get(attachmentId) === next) item.files.delete(attachmentId);
      });
    }
    const { key: wrapped, body } = await untilAborted(file, ctx.signal);
    const holder = itemKey(cipher, key);
    const attachmentKey = wrapped ? symmetricKeyFromBytes(decryptBytes(wrapped, holder)) : holder;
    const plain = decryptAttachment(body, attachmentKey);
    if (plain.byteLength > VAULT_LIMITS.fileValueMaxBytes) {
      throw new VaultProviderError(
        "provider_unavailable",
        `"${field.name}" is larger than can be read from Bitwarden`,
      );
    }
    return plain;
  }

  function cryptoFailure(error: unknown, what: string): never {
    if (error instanceof BitwardenCryptoError) {
      throw new VaultProviderError(
        error.reason === "unsupported" ? "provider_unavailable" : "provider_inventory_incomplete",
        error.reason === "unsupported"
          ? `Bitwarden: ${error.message}`
          : `${what} could not be decrypted`,
      );
    }
    throw error;
  }

  const provider: BitwardenVaultProvider = {
    id: "bitwarden",

    capabilities(): VaultProviderCapabilities {
      return {
        write: true,
        createVault: false,
        totp: true,
        // The legacy flag means file writes; reads are declared in operations.
        files: true,
        groupGrants: false,
        // Logins hold passkeys (`login.fido2Credentials`); see readPasskeys and savePasskey.
        passkeys: true,
        operations: {
          ...BITWARDEN_OPERATIONS,
          createItemTypes: [...BITWARDEN_OPERATIONS.createItemTypes],
        },
      };
    },

    async validate(ctx) {
      const keys = await account({ ...ctx, forceRefresh: true });
      return { accountName: keys.email, accountId: keys.userId };
    },

    async listVaults(ctx): Promise<ProviderVault[]> {
      const snap = await snapshot(ctx);
      // Without Bitwarden's Archive here, Opengeni's Archive uses the trash.
      const vaultOperations: VaultProviderOperations | undefined = (await archiveAvailable(
        ctx,
        snap.keys,
      ))
        ? undefined
        : { ...BITWARDEN_OPERATIONS, archiveKind: "trash" };
      const fingerprint = (vault: string, name: string) => {
        // The salt changes when the mapping reports more about unchanged
        // items (v1: passkeys), so mirrors list them again once.
        const hash = createHash("sha256").update("passkeys-v1\n").update(name);
        let count = 0;
        const entries = snap.ciphers
          .filter((cipher) => inVault(cipher, vault))
          // Archiving is per person and may not change the revision, so it is part of the version.
          .map(
            (cipher) =>
              `${lower(cipher.id)}@${revisionOf(cipher) ?? ""}${archivedDateOf(cipher) ? "#archived" : ""}`,
          )
          .sort();
        for (const entry of entries) {
          hash.update(`\n${entry}`);
          if (!entry.endsWith("#archived")) count += 1;
        }
        return { contentVersion: hash.digest("hex").slice(0, 32), itemCount: count };
      };
      const vaults: ProviderVault[] = [
        {
          externalVaultId: PERSONAL_VAULT_ID,
          name: "My vault",
          ...fingerprint(PERSONAL_VAULT_ID, "My vault"),
          writeAccess: "read_write",
          ...(vaultOperations ? { operations: vaultOperations } : {}),
        },
      ];
      const multipleOrgs = snap.keys.orgNames.size > 1;
      for (const collection of snap.collections) {
        const id = lower(collection.id);
        const org = lower(collection.organizationId);
        if (!id || !org) continue;
        const key = snap.keys.orgKeys.get(org);
        if (!key) continue;
        let name: string;
        try {
          name = decryptOptional(collection.name, key) ?? "Collection";
        } catch (error) {
          cryptoFailure(error, "A Bitwarden collection name");
        }
        const orgName = snap.keys.orgNames.get(org);
        const label = multipleOrgs && orgName ? `${name} (${orgName})` : name;
        vaults.push({
          externalVaultId: id,
          name: cutText(label.replace(/[/\\{}#]/g, "-"), VAULT_LIMITS.nameMaxChars) || "Collection",
          ...fingerprint(id, label),
          writeAccess: collection.readOnly === true ? "read_only" : "read_write",
          ...(vaultOperations ? { operations: vaultOperations } : {}),
        });
      }
      reportFresh(ctx);
      return vaults;
    },

    async listItems(ctx, externalVaultId): Promise<ProviderItemMeta[]> {
      const vault = vaultOf(externalVaultId);
      const snap = await snapshot(ctx);
      if (vault !== PERSONAL_VAULT_ID) {
        const org = lower(collectionOf(snap, vault).organizationId);
        if (!org || !snap.keys.orgKeys.has(org)) {
          throw new VaultProviderError(
            "provider_permission_denied",
            "This Bitwarden account cannot open the organization's items yet; an owner must confirm it in the organization's Members page",
          );
        }
      }
      const metas: ProviderItemMeta[] = [];
      for (const cipher of snap.ciphers) {
        if (!inVault(cipher, vault)) continue;
        let meta: ProviderItemMeta;
        try {
          meta = mapCipher(cipher, ownerKey(snap.keys, cipher)).meta;
        } catch (error) {
          cryptoFailure(error, "A Bitwarden item");
        }
        assertMirrorable(meta);
        metas.push(meta);
      }
      if (metas.length > VAULT_LIMITS.itemsPerVault) {
        throw new VaultProviderError(
          "provider_inventory_incomplete",
          "The Bitwarden vault has more items than can be mirrored at once",
        );
      }
      reportFresh(ctx);
      return metas;
    },

    async readFields(
      ctx,
      externalVaultId,
      externalItemId,
      externalFieldIds,
    ): Promise<ProviderFieldValue[]> {
      const vault = vaultOf(externalVaultId);
      const open = async (fresh: boolean) => {
        const { item, cipher, reused } = await itemForRead(ctx, vault, externalItemId, fresh);
        const key = await keyFor(ctx, cipher);
        try {
          return { item, cipher, reused, key, fields: mapCipher(cipher, key).fields };
        } catch (error) {
          cryptoFailure(error, "This Bitwarden item");
        }
      };
      const has = (fields: readonly MappedField[]) =>
        externalFieldIds.every((id) => fields.some((field) => field.id === id));
      let opened = await open(false);
      // A field that is not in the reused answer may have been added since.
      if (opened.reused && !has(opened.fields)) opened = await open(true);
      const { item, cipher, key, fields } = opened;
      const values: ProviderFieldValue[] = [];
      for (const externalFieldId of externalFieldIds) {
        const field = fields.find((candidate) => candidate.id === externalFieldId);
        if (!field) {
          throw new VaultProviderError(
            "provider_not_found",
            `The Bitwarden item has no field ${externalFieldId}`,
          );
        }
        // A hide-passwords collection lets the account use the item, not see its secrets.
        if (cipher.viewPassword === false && (isProtected(field) || field.kind === "file")) {
          throw new VaultProviderError(
            "provider_permission_denied",
            `This account may not view "${field.name}" in Bitwarden (the collection hides passwords)`,
          );
        }
        try {
          values.push({
            externalFieldId,
            material:
              field.kind === "file"
                ? { type: "bytes", value: await readAttachment(ctx, item, cipher, key, field) }
                : material(field.name, field.kind, fieldValue(cipher, key, field)),
          });
        } catch (error) {
          cryptoFailure(error, `"${field.name}"`);
        }
      }
      return values;
    },

    async readPasskeys(ctx, externalVaultId, externalItemId) {
      const vault = vaultOf(externalVaultId);
      const cipher = await liveCipher(ctx, vault, externalItemId);
      // A hide-passwords collection lets the account use the item, not see its secrets.
      if (cipher.viewPassword === false) {
        throw new VaultProviderError(
          "provider_permission_denied",
          "This account may not use the item's passkeys in Bitwarden (the collection hides passwords)",
        );
      }
      try {
        return cipherPasskeys(cipher, await keyFor(ctx, cipher));
      } catch (error) {
        cryptoFailure(error, "This Bitwarden item's passkeys");
      }
    },

    async updatePasskeySignCount(ctx, externalVaultId, externalItemId, update) {
      const vault = vaultOf(externalVaultId);
      const cipher = await liveCipher(ctx, vault, externalItemId);
      if (cipher.edit === false || cipher.viewPassword === false) {
        throw new VaultProviderError(
          "provider_permission_denied",
          "This Bitwarden item is read-only for this account",
        );
      }
      let body: Json | null;
      try {
        body = passkeyCounterRequest(
          cipher,
          await keyFor(ctx, cipher),
          update.credentialId,
          update.signCount,
          (await account(ctx)).userId,
        );
      } catch (error) {
        if (error instanceof VaultProviderError) throw error;
        cryptoFailure(error, "This Bitwarden item's passkeys");
      }
      if (!body) return;
      await requestJson(
        ctx,
        "PUT",
        `/ciphers/${lower(cipher.id)}`,
        body,
        "saving the passkey's counter",
        { write: true },
      );
      forget(ctx);
    },

    async savePasskey(ctx, externalVaultId, input) {
      const vault = vaultOf(externalVaultId);
      const { passkey } = input;
      const snap = await snapshot(ctx);
      const logins: Array<{ cipher: Json; meta: ProviderItemMeta }> = [];
      for (const cipher of snap.ciphers) {
        // Where the account may not see secrets it can't keep the key either.
        if (cipher.type !== CIPHER_LOGIN || !inVault(cipher, vault)) continue;
        if (cipher.edit === false || cipher.viewPassword === false) continue;
        try {
          logins.push({ cipher, meta: mapCipher(cipher, ownerKey(snap.keys, cipher)).meta });
        } catch (error) {
          // A login that can't be opened is not the one this passkey belongs on.
          if (!(error instanceof BitwardenCryptoError)) throw error;
        }
      }
      const active = logins.filter(({ meta }) => !meta.archivedAt);
      const holder = active.find(({ meta }) =>
        meta.passkeys?.some(({ credentialId }) => credentialId === passkey.credentialId),
      );
      if (holder) return { externalItemId: holder.meta.externalItemId };
      const login = loginForPasskey(
        active
          .filter(({ meta }) => !input.notOn?.includes(meta.externalItemId))
          .map(({ cipher, meta }) => ({
            websites: meta.websites,
            username: meta.username ?? null,
            hasPasskey: (meta.passkeys?.length ?? 0) > 0,
            cipher,
          })),
        passkey,
      );
      const { userId } = await account(ctx);
      let saved: Json;
      try {
        if (login) {
          const cipher = await liveCipher(ctx, vault, String(login.cipher.id));
          const body = addPasskeyRequest(cipher, await keyFor(ctx, cipher), passkey, userId);
          saved = await requestJson(
            ctx,
            "PUT",
            `/ciphers/${lower(cipher.id)}`,
            body,
            "saving the passkey",
            { write: true },
          );
        } else {
          const { key, orgId } = await newItemOwner(ctx, vault);
          const body = createPasskeyRequest(input, key, orgId, userId);
          saved = await createCipher(ctx, vault, orgId, body);
        }
      } catch (error) {
        if (error instanceof BitwardenCryptoError) cryptoFailure(error, "This Bitwarden login");
        writeRefused(error);
      } finally {
        forget(ctx);
      }
      return { externalItemId: String(saved.id).toLowerCase() };
    },

    async writeItem(ctx, externalVaultId, item): Promise<ProviderItemMeta> {
      const vault = vaultOf(externalVaultId);
      let saved: Json;
      let files: { add: Array<{ name: string; bytes: Uint8Array }>; remove: string[] };
      let ownerKeyValue: SymmetricKey;
      if (item.externalItemId === undefined) {
        const { key, orgId } = await newItemOwner(ctx, vault);
        ownerKeyValue = key;
        files = attachmentPlan(item.fields, [], () => null);
        let body: Json;
        try {
          body = createRequest(item, key, orgId, (await account(ctx)).userId);
        } catch (error) {
          writeRefused(error);
        }
        saved = await createCipher(ctx, vault, orgId, body);
      } else {
        const cipher = await liveCipher(ctx, vault, item.externalItemId);
        if (cipher.edit === false) {
          throw new VaultProviderError(
            "provider_permission_denied",
            "This Bitwarden item is read-only for this account",
          );
        }
        if (
          item.expectedVersion !== undefined &&
          item.expectedVersion !== null &&
          revisionOf(cipher) !== item.expectedVersion
        ) {
          throw new VaultProviderError(
            "provider_conflict",
            "The Bitwarden item changed since it was read; read it again before writing",
          );
        }
        const key = await keyFor(ctx, cipher);
        ownerKeyValue = key;
        try {
          const holder = itemKey(cipher, key);
          files = attachmentPlan(item.fields, mapCipher(cipher, key).fields, (attachment) =>
            decryptOptional(attachment.fileName, holder),
          );
        } catch (error) {
          if (error instanceof BitwardenCryptoError) cryptoFailure(error, "This Bitwarden item");
          throw error;
        }
        let body: Json;
        try {
          body = updateRequest(cipher, key, item, (await account(ctx)).userId);
        } catch (error) {
          if (error instanceof BitwardenCryptoError) cryptoFailure(error, "This Bitwarden item");
          writeRefused(error);
        }
        saved = await requestJson(
          ctx,
          "PUT",
          `/ciphers/${lower(cipher.id)}`,
          body,
          "saving the item",
          { write: true },
        );
      }
      if (files.add.length > 0 || files.remove.length > 0) {
        // The item is saved; a failure from here on leaves part of the change applied.
        try {
          for (const file of files.add) await addAttachment(ctx, saved, ownerKeyValue, file);
          for (const attachmentId of files.remove) await deleteAttachment(ctx, saved, attachmentId);
          saved = await requestJson(
            ctx,
            "GET",
            `/ciphers/${lower(saved.id)}/details`,
            undefined,
            "reading the item",
          );
        } catch (error) {
          forget(ctx);
          throw new VaultProviderError(
            "provider_outcome_unknown",
            `Bitwarden saved the item, but its attachments did not all change${error instanceof Error ? ` (${error.message})` : ""}; check the item before trying again`,
          );
        }
      }
      forget(ctx);
      try {
        return mapCipher(saved, await keyFor(ctx, saved)).meta;
      } catch {
        throw new VaultProviderError(
          "provider_outcome_unknown",
          "Bitwarden saved the item but its answer could not be read; list the vault again",
        );
      }
    },

    async archiveItem(ctx, externalVaultId, externalItemId) {
      const vault = vaultOf(externalVaultId);
      const cipher = await liveCipher(ctx, vault, externalItemId);
      if (await archiveAvailable(ctx)) {
        // Bitwarden's Archive is per person: this hides the item for the
        // connected account only. Others who share it still see it active.
        if (!cipher.archivedDate) {
          await request(
            ctx,
            "PUT",
            `/ciphers/${lower(cipher.id)}/archive`,
            undefined,
            "archiving the item",
            { write: true },
          );
        }
      } else {
        // Soft delete: the item moves to Bitwarden's trash and can be restored there.
        await request(
          ctx,
          "PUT",
          `/ciphers/${lower(cipher.id)}/delete`,
          undefined,
          "moving the item to the trash",
          { write: true },
        );
      }
      forget(ctx);
    },
  };

  return restrictToOperations(provider, options.operations, ATTACHMENT_FIELD_PREFIX);
}
