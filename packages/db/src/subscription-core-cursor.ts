import {
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  cursorSubscriptionOffersModel,
  type Settings,
} from "@opengeni/config";
import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import { encryptEnvironmentValue } from "./environment-crypto";
import {
  listSubscriptionCorePersonalConnectionRowsInTransaction,
  readSubscriptionCorePersonalConnectionVersionsInTransaction,
} from "./subscription-core/administration";
import { decodeSubscriptionQuota } from "./subscription-core/quota-codec";
import {
  resolveSubscriptionAdministration,
  setSubscriptionAdministrationSubject,
} from "./subscription-core/account-administrator";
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

const MODELS_MAX_AGE_MS = 60 * 60_000;
const MODELS_RETRY_MS = 5 * 60_000;
/** When each account's models are read again. */
const modelsDueAt = new Map<string, number>();

/**
 * Run a save that renews the connection's refresh generation and keep what was
 * known about its limits. A new generation makes a stored limit not count, so
 * a used-up account would look free. Both are saved or neither.
 */
export async function keepingStoredLimits<T extends { kind: string }>(
  db: Database,
  owner: Owner,
  connectionId: string,
  save: (
    tx: Database,
    administration: Awaited<ReturnType<typeof resolveSubscriptionAdministration>>,
  ) => Promise<T>,
): Promise<T> {
  const administration = await resolveSubscriptionAdministration(owner);
  return await withRlsContext(
    db,
    { accountId: owner.accountId, workspaceId: owner.workspaceId },
    async (tx) => {
      await setSubscriptionAdministrationSubject(tx, administration);
      const target = sql`${SUBSCRIPTION_CORE_CURSOR.adapter.provider}, ${owner.accountId}::uuid,
        ${owner.workspaceId}::uuid, ${owner.subjectId}, ${connectionId}::uuid`;
      const read = async () =>
        (
          await rawRows<{
            refresh_generation: number | string;
            quota: unknown;
            quota_revision: number | string | null;
            quota_observed_refresh_generation: number | string | null;
            quota_updated_at: Date | string | null;
          }>(
            tx,
            sql`select refresh_generation, quota, quota_revision,
              quota_observed_refresh_generation, quota_updated_at
            from opengeni_private.read_subscription_core_owned_connection_credential(${target})`,
          )
        )[0];
      const before = await read();
      const saved = await save(tx, administration);
      if (saved.kind !== "connected" || !before?.quota || !before.quota_updated_at) return saved;
      // A reading of an even older generation already didn't count.
      if (Number(before.quota_observed_refresh_generation) !== Number(before.refresh_generation))
        return saved;
      const after = await read();
      if (!after) throw new Error("The Cursor account changed while its models were saved");
      const [kept] = await rawRows<{ recorded: boolean }>(
        tx,
        sql`select opengeni_private.record_subscription_core_owned_connection_quota(${target},
          ${Number(after.refresh_generation)}::bigint, ${Number(before.quota_revision)}::bigint,
          ${JSON.stringify(before.quota)}::jsonb,
          ${new Date(before.quota_updated_at).toISOString()}::timestamptz) as recorded`,
      );
      // A limit recorded meanwhile wins: nothing is saved, and a later read tries again.
      if (!kept?.recorded) throw new Error("The Cursor account's limits changed meanwhile");
      return saved;
    },
  );
}

/**
 * Ask Cursor again which models each of the owner's accounts has, so a new one
 * appears without another sign-in. A changed list is saved with the same key.
 * A failed or empty answer changes nothing and is tried again sooner. The caller delivers the wakes.
 */
export async function refreshCursorModels(
  db: Database,
  settings: Settings,
  owner: Owner,
  input: { encryptionKey: Uint8Array },
) {
  const { encryptionKey } = input;
  const connections = subscriptionCoreAdministeredConnections(SUBSCRIPTION_CORE_CURSOR);
  const codec = SUBSCRIPTION_CORE_CURSOR.adapter.credential;
  const now = Date.now();
  for (const [id, at] of modelsDueAt) if (now >= at) modelsDueAt.delete(id);
  const due = (await readCursorAccounts(db, owner)).filter(
    (row) => row.status === "active" && !modelsDueAt.has(row.id),
  );
  // The full wait starts only when an account's list is known to be right.
  for (const row of due) modelsDueAt.set(row.id, now + MODELS_RETRY_MS);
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
      if (stored.size === modelIds.length && modelIds.every((id) => stored.has(id))) {
        modelsDueAt.set(row.id, now + MODELS_MAX_AGE_MS);
        return null;
      }
      const reconnect = { connectionId: row.id, expectedVersion: row.version };
      const saved = await keepingStoredLimits(db, owner, row.id, (tx, administration) =>
        connectSubscriptionCoreConnection(tx, SUBSCRIPTION_CORE_CURSOR, {
          ...owner,
          administration,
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
          reconnect,
        }),
      );
      if (saved.kind !== "connected") return null;
      modelsDueAt.set(row.id, now + MODELS_MAX_AGE_MS);
      return saved.wake;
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
