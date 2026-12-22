import type { CodexFetch } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import { sql } from "drizzle-orm";
import type { CodexAuthDeps } from "../codex-token-resolver";
import { type Database, withRlsContext } from "../database";
import {
  buildOrganizationCodexConnectionTokenResolver,
  findOrganizationCodexConnection,
  readOrganizationCodexUsage,
} from "../organization-codex-usage";
import {
  assertOrganizationAdministrationAuthority,
  listAllOrganizationAdministrationWorkspaces,
} from "../organization-membership-lifecycle";
import { setSubscriptionAdministrationSubject } from "../subscription-core/account-administrator";

/**
 * The organization membership lifecycle fence in shared mode. Every lifecycle
 * writer takes this key exclusively, so none can commit while a holder acts
 * on what it read, but holders do not wait for each other: reads of one
 * organization's different subscription accounts run side by side. Take it
 * first in the transaction and never ask for it exclusively afterwards.
 */
async function lockOrganizationMembershipLifecycleShared(
  scopedDb: Database,
  accountId: string,
): Promise<void> {
  await scopedDb.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${accountId}`}, 0))`,
  );
}

export class CodexSubscriptionSourceChangeBlockedError extends Error {
  readonly code = "codex_subscription_source_change_blocked";

  constructor() {
    super("Codex subscription source cannot change while active turns are using it");
    this.name = "CodexSubscriptionSourceChangeBlockedError";
  }
}

export async function withOrganizationCodexAdministrator<T>(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
  use: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      // Shared-workspace creation and every organization membership lifecycle
      // writer take this canonical prefix exclusively. Hold it (shared) before
      // the administration overview and before any Codex workspace inventory
      // so a new workspace cannot commit after the source snapshot was
      // captured. Shared: administrator reads of the organization's accounts
      // never queue behind each other, only behind a lifecycle writer.
      await lockOrganizationMembershipLifecycleShared(scopedDb, input.organizationId);
      // An account administrator the request proved (for example the
      // deployment's configured key) has no organization membership for the
      // overview to find; its recorded authority is the check instead.
      const accountAdministrator = await setSubscriptionAdministrationSubject(scopedDb, {
        accountId: input.organizationId,
        subjectId: input.actorSubjectId,
      });
      if (!accountAdministrator) {
        await assertOrganizationAdministrationAuthority(
          scopedDb,
          input.organizationId,
          input.actorSubjectId,
        );
      }
      return await use(scopedDb);
    },
  );
}

export async function fetchOrganizationCodexUsageForAccount(
  db: Database,
  settings: Settings,
  input: {
    organizationId: string;
    actorSubjectId: string;
    credentialId: string;
  },
  fetchImpl: CodexFetch = fetch,
  refresh?: CodexAuthDeps["refresh"],
) {
  return await readOrganizationCodexUsage(
    db,
    settings,
    input,
    (targetDb, use) => withOrganizationCodexAdministrator(targetDb, input, use),
    fetchImpl,
    refresh,
  );
}

/**
 * One organization-managed Codex connection (canonical id or legacy alias)
 * for an organization administrator; null when the id is not one.
 */
export async function findOrganizationCodexConnectionForAdministrator(
  db: Database,
  settings: Settings,
  input: { organizationId: string; actorSubjectId: string; credentialId: string },
) {
  return await findOrganizationCodexConnection(db, settings, input, (targetDb, use) =>
    withOrganizationCodexAdministrator(targetDb, input, use),
  );
}

/**
 * The bearer of one organization-managed Codex connection for an
 * organization administrator (usage limit resets on the organization page).
 */
export function buildOrganizationCodexAdministratorTokenResolver(
  db: Database,
  settings: Settings,
  input: { organizationId: string; actorSubjectId: string; credentialId: string },
  refresh?: CodexAuthDeps["refresh"],
) {
  return buildOrganizationCodexConnectionTokenResolver(
    db,
    settings,
    input,
    (targetDb, use) => withOrganizationCodexAdministrator(targetDb, input, use),
    refresh,
  );
}

/**
 * The workspace that files an organization administrator's usage limit reset
 * redemptions for organization-managed accounts (the redemption ledger is
 * kept per workspace): the oldest workspace they belong to, else the
 * organization's oldest. The choice is stable, so prepare, redeem and the
 * overview's recovery read all see the same attempts; the cross-workspace
 * credit fence still keeps one logical redemption per provider credit.
 */
export async function resolveOrganizationCodexRedemptionWorkspace(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<string | null> {
  // Each workspace's roster holds only the actor's own access.
  const workspaces = await listAllOrganizationAdministrationWorkspaces(db, {
    ...input,
    memberLimit: 1,
    subjectId: input.actorSubjectId,
  });
  const ordered = [...workspaces].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
  const own = ordered.find((workspace) => workspace.members.length > 0);
  return (own ?? ordered[0])?.id ?? null;
}

/**
 * The organization administrator check of the organization Codex routes on
 * its own: the generic administration overview (42501 not authorized, P0002
 * unknown organization) with no read of the legacy Codex tables, which 0680
 * left read-only and blanked. The route reads the cutover row after this.
 */
export async function assertOrganizationCodexAdministrator(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<void> {
  await withOrganizationCodexAdministrator(db, input, async () => undefined);
}
