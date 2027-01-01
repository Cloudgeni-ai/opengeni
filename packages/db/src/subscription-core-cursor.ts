import {
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  cursorSubscriptionOffersModel,
  type Settings,
} from "@opengeni/config";
import { withRlsContext, type Database } from "./database";
import { encryptEnvironmentValue } from "./environment-crypto";
import {
  listSubscriptionCorePersonalConnectionRowsInTransaction,
  readSubscriptionCorePersonalConnectionVersionsInTransaction,
} from "./subscription-core/administration";
import { decodeSubscriptionQuota } from "./subscription-core/quota-codec";
import { projectSubscriptionCoreAccountUsage } from "./subscription-core/account-usage-presentation";
import {
  subscriptionCoreAdministeredConnections,
  type SubscriptionCoreAdministeredProbeDeps,
} from "./subscription-core/administered-connections";
import {
  connectSubscriptionCoreConnection,
  type SubscriptionCoreReconnectTarget,
} from "./subscription-core/connections";
import { buildSubscriptionCoreTurnTokenResolver } from "./subscription-core/turn-token-resolver";
import type {
  SubscriptionCoreLeaseRef,
  SubscriptionCoreRefreshDeps,
  SubscriptionCoreTurnIdentity,
} from "./subscription-core/turns";
import {
  CURSOR_MONTH_WINDOW_ID,
  CursorReloginRequired,
  SUBSCRIPTION_CORE_CURSOR,
  cursorVerifiedModelIds,
  type CursorCredential,
} from "./subscription-core-cursor-adapter";

type Owner = { accountId: string; workspaceId: string; subjectId: string };

/** What a finished Cursor sign-in reported about the account. */
export type CursorSignIn = {
  credential: CursorCredential;
  /** Cursor's own user id, which survives a changed email address. */
  userId: string;
  email: string;
  /** The account's own model ids, without the product prefix. */
  models: string[];
};

export const CURSOR_CREDENTIAL_LEASE_TTL_MS = 5 * 60_000;

/** Ids only: used to hide disabled accounts in the generic grants surface. */
export async function readCursorAccountIds(db: Database, owner: Owner) {
  return await withRlsContext(db, owner, async (tx) => {
    const versions = await readSubscriptionCorePersonalConnectionVersionsInTransaction(
      tx,
      SUBSCRIPTION_CORE_CURSOR,
      owner,
    );
    return new Set(versions.keys());
  });
}

export async function readCursorAccounts(db: Database, owner: Owner) {
  return await withRlsContext(db, owner, async (tx) => {
    const rows = await listSubscriptionCorePersonalConnectionRowsInTransaction(
      tx,
      SUBSCRIPTION_CORE_CURSOR,
      owner,
    );
    const versions = await readSubscriptionCorePersonalConnectionVersionsInTransaction(
      tx,
      SUBSCRIPTION_CORE_CURSOR,
      owner,
    );
    return rows.map((row) => ({
      ...row,
      version: versions.get(row.id),
      usage: projectSubscriptionCoreAccountUsage(row),
      /** Models whose allowance ran out, and when each can be used again. */
      modelCooldowns: decodeSubscriptionQuota(row)?.modelCooldowns ?? {},
    }));
  });
}

export async function connectSubscriptionCoreCursorConnection(
  db: Database,
  input: Owner & {
    signIn: CursorSignIn;
    encryptionKey: Uint8Array;
    reconnect?: SubscriptionCoreReconnectTarget;
  },
) {
  const { signIn, encryptionKey, ...owner } = input;
  const codec = SUBSCRIPTION_CORE_CURSOR.adapter.credential;
  return await connectSubscriptionCoreConnection(db, SUBSCRIPTION_CORE_CURSOR, {
    ...owner,
    personal: true,
    connectedBySubjectId: owner.subjectId,
    credentialEncrypted: encryptEnvironmentValue(encryptionKey, codec.encode(signIn.credential)),
    credentialFormat: codec.format(signIn.credential),
    providerAccountId: signIn.userId,
    providerSubjectId: signIn.userId,
    planType: null,
    providerState: {
      modelIds: signIn.models.map((model) => CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX + model),
      signedInAt: new Date().toISOString(),
    },
    expiresAt: new Date(signIn.credential.expiresAtMs),
    lastRefreshAt: new Date(),
    accountEmail: signIn.email,
    label: signIn.email,
  });
}

const modelsAskedAt = new Map<string, number>();

/**
 * Ask Cursor again which models each of the owner's accounts has, so a new one
 * appears without another sign-in. A changed list is saved with the same key.
 * A failed or empty answer changes nothing. The caller delivers the wakes.
 */
export async function refreshCursorModels(
  db: Database,
  settings: Settings,
  owner: Owner,
  input: { encryptionKey: Uint8Array; maxAgeMs?: number },
) {
  const { encryptionKey, maxAgeMs = 60 * 60_000 } = input;
  const connections = subscriptionCoreAdministeredConnections(SUBSCRIPTION_CORE_CURSOR);
  const codec = SUBSCRIPTION_CORE_CURSOR.adapter.credential;
  const now = Date.now();
  for (const [id, at] of modelsAskedAt) if (now - at >= maxAgeMs) modelsAskedAt.delete(id);
  const due = (await readCursorAccounts(db, owner)).filter(
    (row) => row.status === "active" && !modelsAskedAt.has(row.id),
  );
  for (const row of due) modelsAskedAt.set(row.id, now);
  const settled = await Promise.allSettled(
    due.map(async (row) => {
      const answer = await connections.runSubscriptionCoreAdministeredConnectionRead(
        db,
        settings,
        { kind: "personal_owner", ...owner },
        row.id,
        async (read) => {
          const credential = (await read.getToken()).credential as CursorCredential;
          const response = await read.fetch(
            `${settings.localEnginesUrl!.replace(/\/$/u, "")}/cursor/models`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${settings.localEnginesKey}`,
                "x-cursor-key": credential.apiKey,
              },
            },
          );
          if (!response.ok) throw new Error("Cursor's models could not be read");
          const { models } = (await response.json()) as { models?: unknown };
          const ids = Array.isArray(models)
            ? models.map((model) => CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX + String(model))
            : [];
          return { credential, modelIds: cursorVerifiedModelIds({ modelIds: ids }) };
        },
      );
      if (answer.kind !== "read" || !answer.value.modelIds.length || !row.version) return null;
      const { credential, modelIds } = answer.value;
      const stored = new Set(cursorVerifiedModelIds(row.provider_state ?? {}));
      if (stored.size === modelIds.length && modelIds.every((id) => stored.has(id))) return null;
      const saved = await connectSubscriptionCoreConnection(db, SUBSCRIPTION_CORE_CURSOR, {
        ...owner,
        personal: true,
        connectedBySubjectId: owner.subjectId,
        credentialEncrypted: encryptEnvironmentValue(encryptionKey, codec.encode(credential)),
        credentialFormat: codec.format(credential),
        providerAccountId: row.provider_account_id,
        providerSubjectId: row.provider_account_id,
        planType: null,
        // Merged into what is stored, which keeps the time of the sign-in.
        providerState: { modelIds },
        expiresAt: new Date(credential.expiresAtMs),
        lastRefreshAt: new Date(),
        accountEmail: row.account_email,
        label: row.label,
        // A sign-in or a disconnect meanwhile wins.
        reconnect: { connectionId: row.id, expectedVersion: row.version },
      });
      return saved.kind === "connected" ? saved.wake : null;
    }),
  );
  return settled.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
}

/** When each account was last asked, so one that can't be read is not asked on every listing. */
const usageAskedAt = new Map<string, number>();

/**
 * Read again what is left on each of the owner's accounts whose reading is
 * older than `maxAgeMs`. A failed read keeps the stored one with its own time,
 * and is tried again after the same `maxAgeMs`.
 */
export async function refreshCursorUsage(
  db: Database,
  settings: Settings,
  owner: Owner,
  deps: SubscriptionCoreAdministeredProbeDeps & { maxAgeMs?: number } = {},
): Promise<void> {
  const { maxAgeMs = 5 * 60_000, ...probe } = deps;
  const connections = subscriptionCoreAdministeredConnections(SUBSCRIPTION_CORE_CURSOR);
  const now = Date.now();
  for (const [id, at] of usageAskedAt) if (now - at >= maxAgeMs) usageAskedAt.delete(id);
  const stale = (await readCursorAccounts(db, owner)).filter((row) => {
    if (row.status !== "active" || usageAskedAt.has(row.id)) return false;
    const { windows, observedAt } = row.usage ?? { windows: [], observedAt: null };
    const read = windows.some((window) => window.id === CURSOR_MONTH_WINDOW_ID);
    return !read || !observedAt || now - Date.parse(observedAt) >= maxAgeMs;
  });
  for (const row of stale) usageAskedAt.set(row.id, now);
  await Promise.allSettled(
    stale.map((row) =>
      connections.probeSubscriptionCoreAdministeredConnectionUsage(
        db,
        settings,
        { kind: "personal_owner", ...owner },
        row.id,
        probe,
      ),
    ),
  );
}

/** The leased account's key for one turn. It never renews. */
export function buildSubscriptionCoreCursorTokenResolver(
  db: Database,
  settings: Settings,
  identity: SubscriptionCoreTurnIdentity,
  lease: SubscriptionCoreLeaseRef,
  deps: SubscriptionCoreRefreshDeps & { modelId: string },
) {
  const { modelId, ...refresh } = deps;
  const provider = SUBSCRIPTION_CORE_CURSOR;
  if (!cursorSubscriptionOffersModel(settings, modelId)) throw provider.errors.accessLost();
  return buildSubscriptionCoreTurnTokenResolver(
    db,
    settings,
    provider,
    identity,
    lease,
    {
      snapshot(credential) {
        if (
          credential.ownership !== "personal" ||
          !cursorVerifiedModelIds(credential.providerState).includes(modelId)
        )
          throw provider.errors.accessLost();
        const { apiKey } = credential.credential as CursorCredential;
        return { apiKey, credentialVersion: credential.refreshGeneration };
      },
      relogin: () => new CursorReloginRequired(),
    },
    refresh,
  );
}
