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
import {
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  SUBSCRIPTION_CORE_CURSOR,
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
