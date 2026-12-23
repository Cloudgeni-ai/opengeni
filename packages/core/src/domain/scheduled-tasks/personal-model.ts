import type { Settings } from "@opengeni/config";
import {
  EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
  type SessionAuthorizationSurface,
  type SubscriptionPersonalAuthorityV2,
} from "@opengeni/contracts";
import {
  type Database,
  getScheduledTaskSubscriptionAuthority,
  requireWorkspace,
  subscriptionModelNeedsPersonalConnection,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { connectedSubscriptionProvider } from "../../billing/limits";

/**
 * Whether the only account that serves this model is the person's own, which
 * the run may not use: a scheduled or event run uses a personal account only
 * when its frozen authority names it, and in a shared workspace it never does
 * (SUB-ELIG-05). True only on that positive evidence. A model a shared account
 * may serve, whatever that account's state right now, a model nothing serves,
 * or one on credits or a key, is false and keeps its usual checks.
 */
export async function scheduledModelNeedsPersonalAccount(
  db: Database,
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    model: string;
    /** The schedule's owner. */
    subjectId: string | null;
    acceptedPersonalAuthority: SubscriptionPersonalAuthorityV2;
  },
): Promise<boolean> {
  if (!input.subjectId) return false;
  const provider = connectedSubscriptionProvider(settings, input.model);
  if (!provider) return false;
  return await subscriptionModelNeedsPersonalConnection(db, {
    provider,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    productModelId: input.model,
    acceptedPersonalAuthority: input.acceptedPersonalAuthority,
  });
}

/**
 * Refuse saving a schedule whose own model every run would be refused on, so
 * the person choosing it is told at once. `task` is the saved schedule being
 * edited: every later save copies the accounts it froze when it was created
 * (EP-T15), so one connected since then never reaches its runs, and in a
 * Personal workspace creating it again is what helps. A new one there freezes
 * its owner's accounts as it is saved, so only a shared workspace is checked.
 */
export async function assertScheduledModelServesRuns(input: {
  db: Database;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  model: string | null | undefined;
  subjectId: string | null;
  authorizationSurface: SessionAuthorizationSurface | undefined;
  task?: { id: string; authorityRevision: number };
}): Promise<void> {
  // An agent's save is not told yet: that text is read by a model.
  if (!input.model || input.authorizationSurface === "first_party_mcp") return;
  const shared = (await requireWorkspace(input.db, input.workspaceId)).kind === "shared";
  if (!input.task && !shared) return;
  const acceptedPersonalAuthority =
    (input.task
      ? await getScheduledTaskSubscriptionAuthority(input.db, {
          workspaceId: input.workspaceId,
          taskId: input.task.id,
          taskAuthorityRevision: input.task.authorityRevision,
          revisionAuthorizerSubjectId: input.subjectId,
        })
      : null) ?? EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2;
  if (
    await scheduledModelNeedsPersonalAccount(input.db, input.settings, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      model: input.model,
      subjectId: input.subjectId,
      acceptedPersonalAuthority,
    })
  )
    throw new HTTPException(422, {
      message: shared
        ? "Only a personal account serves this model here, and this automation's runs can't use it. Choose another model."
        : "This automation's runs can only use accounts you had connected when you created it, so they can't use yours for this model. Create the automation again, or choose another model.",
    });
}
