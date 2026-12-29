import { assertOrganizationIntegrationAllowed } from "@opengeni/contracts";
import { type Database, claimConnectOperation, finishConnectOperation } from "@opengeni/db";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";

/** Policy is the outermost lock. Receipt replay still runs normal authorization,
 * but the DB calls authorizeAcquisition only for uncommitted progress. Provider
 * requests must happen after this transaction, never inside either wrapper. */
export async function claimOAuthAcquisition(
  db: Database,
  scope: Parameters<typeof claimConnectOperation>[1],
  input: Parameters<typeof claimConnectOperation>[2],
  integrationKey: string | null,
  acquiring = true,
) {
  if (!acquiring) return claimConnectOperation(db, scope, input);
  return withOrganizationIntegrationPolicyFence(db, scope, (tx, policy) =>
    claimConnectOperation(tx, scope, {
      ...input,
      authorizeAcquisition: async (locked, attempt) => {
        assertOrganizationIntegrationAllowed(policy, integrationKey);
        await input.authorizeAcquisition?.(locked, attempt);
      },
    }),
  );
}

export async function finishOAuthAcquisition(
  db: Database,
  scope: Parameters<typeof finishConnectOperation>[1],
  input: Parameters<typeof finishConnectOperation>[2],
  integrationKey: string | null,
) {
  return withOrganizationIntegrationPolicyFence(db, scope, (tx, policy) =>
    finishConnectOperation(tx, scope, {
      ...input,
      authorizeAcquisition: async (locked, attempt) => {
        assertOrganizationIntegrationAllowed(policy, integrationKey);
        await input.authorizeAcquisition?.(locked, attempt);
      },
    }),
  );
}
