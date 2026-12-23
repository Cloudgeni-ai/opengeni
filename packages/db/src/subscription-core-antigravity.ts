import {
  antigravitySubscriptionOffersModel,
  type EnvironmentsEncryptionKey,
  type Settings,
} from "@opengeni/config";
import { withRlsContext, type Database } from "./database";
import { encryptEnvironmentValue } from "./environment-crypto";
import {
  listSubscriptionCorePersonalConnectionRowsInTransaction,
  readSubscriptionCorePersonalConnectionVersionsInTransaction,
} from "./subscription-core/administration";
import { projectSubscriptionCoreAccountUsage } from "./subscription-core/account-usage-presentation";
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
  SUBSCRIPTION_CORE_ANTIGRAVITY,
  antigravityVerifiedModelIds,
  subscriptionCoreAntigravityProvider,
} from "./subscription-core-antigravity-adapter";
import {
  AntigravityReloginRequired,
  type AntigravityFetch,
  type AntigravitySignIn,
  type AntigravityTokens,
} from "./subscription-core-antigravity-oauth";

export const ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS = 5 * 60_000;
export type SubscriptionCoreAntigravityTokenSnapshot = {
  accessToken: string;
  projectId: string;
  credentialVersion: number;
};

type Owner = { accountId: string; workspaceId: string; subjectId: string };

/** Ids only: used to hide disabled accounts in the generic grants surface. */
export async function readAntigravityAccountIds(db: Database, owner: Owner) {
  return await withRlsContext(db, owner, async (tx) => {
    const versions = await readSubscriptionCorePersonalConnectionVersionsInTransaction(
      tx,
      SUBSCRIPTION_CORE_ANTIGRAVITY,
      owner,
    );
    return new Set(versions.keys());
  });
}

export async function readAntigravityAccounts(db: Database, owner: Owner) {
  return await withRlsContext(db, owner, async (tx) => {
    const rows = await listSubscriptionCorePersonalConnectionRowsInTransaction(
      tx,
      SUBSCRIPTION_CORE_ANTIGRAVITY,
      owner,
    );
    const versions = await readSubscriptionCorePersonalConnectionVersionsInTransaction(
      tx,
      SUBSCRIPTION_CORE_ANTIGRAVITY,
      owner,
    );
    // The usage windows are the last quota summary a turn read (no live probe).
    return rows.map((row) => ({
      ...row,
      version: versions.get(row.id),
      usage: projectSubscriptionCoreAccountUsage(row),
    }));
  });
}

export async function connectSubscriptionCoreAntigravityConnection(
  db: Database,
  input: Owner & {
    signIn: AntigravitySignIn;
    encryptionKey: EnvironmentsEncryptionKey;
    reconnect?: SubscriptionCoreReconnectTarget;
  },
) {
  const { signIn, encryptionKey, ...owner } = input;
  const codec = SUBSCRIPTION_CORE_ANTIGRAVITY.adapter.credential;
  return await connectSubscriptionCoreConnection(db, SUBSCRIPTION_CORE_ANTIGRAVITY, {
    ...owner,
    personal: true,
    connectedBySubjectId: owner.subjectId,
    credentialEncrypted: encryptEnvironmentValue(encryptionKey, codec.encode(signIn.tokens)),
    credentialFormat: codec.format(signIn.tokens),
    providerAccountId: signIn.subject,
    providerSubjectId: signIn.subject,
    planType: signIn.plan,
    providerState: { modelIds: signIn.modelIds, signedInAt: new Date().toISOString() },
    expiresAt: signIn.expiresAt,
    lastRefreshAt: new Date(),
    accountEmail: signIn.email,
    label: signIn.email,
  });
}

export function buildSubscriptionCoreAntigravityTokenResolver(
  db: Database,
  settings: Settings,
  identity: SubscriptionCoreTurnIdentity,
  lease: SubscriptionCoreLeaseRef,
  deps: SubscriptionCoreRefreshDeps & { modelId: string; fetch?: AntigravityFetch },
) {
  const { modelId, fetch: send, ...refresh } = deps;
  const provider = subscriptionCoreAntigravityProvider(settings, send);
  if (!antigravitySubscriptionOffersModel(settings, modelId)) throw provider.errors.accessLost();
  return buildSubscriptionCoreTurnTokenResolver(
    db,
    settings,
    provider,
    identity,
    lease,
    {
      snapshot(credential): SubscriptionCoreAntigravityTokenSnapshot {
        if (
          credential.ownership !== "personal" ||
          !credential.providerAccountId ||
          !antigravityVerifiedModelIds(credential.providerState).includes(modelId)
        )
          throw provider.errors.accessLost();
        const { accessToken, projectId } = credential.credential as AntigravityTokens;
        return { accessToken, projectId, credentialVersion: credential.refreshGeneration };
      },
      relogin: () => new AntigravityReloginRequired(),
    },
    refresh,
  );
}
