import {
  type AccessGrant,
  type AppSyncAccountChoice,
  type AppSyncAction,
  AppSyncOptInRequest,
  type AppSyncOptInReview,
} from "@opengeni/contracts";
import {
  clearAppSyncKeys,
  getAppSyncSubscriptionsForSubject,
  setAppSyncSubscription,
} from "@opengeni/db";
import { type SiteDataSurface, resolveSiteDataAccess } from "../site-data/service";
import {
  type AppSyncDeps,
  forbidden,
  invalid,
  parseOrInvalid,
  readInventory,
  requireSyncTask,
  syncTargetName,
} from "./context";
import { appSyncAccountChoices, choiceList } from "./tool-routes";

/** The person's accounts for a personal sync; null when they can't be read. */
async function ownAccountChoices(
  deps: AppSyncDeps,
  grant: AccessGrant,
  action: AppSyncAction,
): Promise<{ connector: string | null; accounts: AppSyncAccountChoice[] } | null> {
  try {
    return appSyncAccountChoices(await readInventory(deps, grant), action, "personal");
  } catch {
    return null;
  }
}

/**
 * Opt the person (or the person an agent acts for) in to a personal sync,
 * or out. `account` picks one of their accounts of the sync's connector;
 * without it an earlier choice is kept while still theirs, else runs use
 * their first own account (as before), and several accounts are listed in
 * the answer. Every run checks a chosen account is still theirs. Refused from inside an App's frame: an App
 * asks the platform host, which confirms with the person first.
 */
export async function setAppSyncOptIn(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
  optedIn: boolean,
  surface: SiteDataSurface = {},
  input: unknown = {},
): Promise<{
  syncId: string;
  optedIn: boolean;
  account: string | null;
  accounts?: AppSyncAccountChoice[];
}> {
  if (surface.frameSiteId !== undefined && surface.frameSiteId !== null)
    throw forbidden("Opt in to a sync from Opengeni, not from inside the app.");
  const request = parseOrInvalid(AppSyncOptInRequest, input ?? {});
  const access = await resolveSiteDataAccess(deps, grant, siteId);
  if (!access.subjectId) throw forbidden("Only a person can opt in to a personal sync.");
  const { task, action } = await requireSyncTask(deps, grant, siteId, syncId);
  if (action.mode !== "personal")
    throw invalid(
      "This sync fills shared data and runs for everyone; there is nothing to opt in to.",
    );
  // Undefined keeps the stored choice; null clears it (runs use the default).
  let account: string | null | undefined;
  let current: string | null = null;
  let accounts: AppSyncAccountChoice[] | undefined;
  if (optedIn) {
    const choices = await ownAccountChoices(deps, grant, action);
    if (request.account) {
      if (!choices) throw forbidden("Couldn't check your connected accounts. Try again shortly.");
      if (!choices.accounts.some((choice) => choice.id === request.account))
        throw invalid(
          `That account isn't one of yours for ${choices.connector ?? "this tool"}.${
            choices.accounts.length > 0 ? ` Pick one of: ${choiceList(choices.accounts)}.` : ""
          }`,
          { accounts: choices.accounts },
        );
      account = request.account;
      current = account;
    } else {
      // No choice given: keep the earlier one while it is still theirs, else
      // runs use their first own account, as before choosing existed.
      current =
        (
          await getAppSyncSubscriptionsForSubject(
            deps.db,
            task.workspaceId,
            [task.id],
            access.subjectId,
          )
        ).get(task.id)?.account ?? null;
      if (current && choices && !choices.accounts.some((choice) => choice.id === current)) {
        account = null;
        current = null;
      }
      // Several accounts: say which, so the caller can pick one later.
      if (choices && choices.accounts.length > 1) accounts = choices.accounts;
    }
  }
  await setAppSyncSubscription(deps.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    subjectId: access.subjectId,
    optedIn,
    ...(optedIn && account !== undefined ? { account } : {}),
    ...(optedIn && access.caller.limitedCredential ? { limitedCredential: true } : {}),
  });
  // Opted out: the keys this sync wrote for them no longer matter.
  if (!optedIn)
    await clearAppSyncKeys(deps.db, task.workspaceId, task.id, access.subjectId).catch(
      () => undefined,
    );
  return { syncId, optedIn, account: current, ...(accounts ? { accounts } : {}) };
}

/**
 * What the platform's opt-in confirmation shows for a personal sync: its
 * name, the tool it calls, where it writes and the person's own accounts of
 * the connector. Read by the host (the console, or a published App's shell),
 * never by the App's page.
 */
export async function appSyncOptInReview(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
  surface: SiteDataSurface = {},
): Promise<AppSyncOptInReview> {
  if (surface.frameSiteId !== undefined && surface.frameSiteId !== null)
    throw forbidden("Opt in to a sync from Opengeni, not from inside the app.");
  const access = await resolveSiteDataAccess(deps, grant, siteId);
  if (!access.subjectId) throw forbidden("Only a person can opt in to a personal sync.");
  const { task, action } = await requireSyncTask(deps, grant, siteId, syncId);
  const own = await getAppSyncSubscriptionsForSubject(
    deps.db,
    task.workspaceId,
    [task.id],
    access.subjectId,
  );
  const subscription = own.get(task.id);
  const choices = action.mode === "personal" ? await ownAccountChoices(deps, grant, action) : null;
  const connector = choices?.connector ?? null;
  const accounts = choices?.accounts ?? [];
  const blocked =
    action.mode !== "personal"
      ? "This sync fills shared data and runs for everyone; there is nothing to opt in to."
      : task.status !== "active"
        ? "This sync is paused."
        : connector && accounts.length === 0
          ? `Connect your own ${connector} account in Opengeni first.`
          : null;
  return {
    syncId: task.id,
    name: task.name,
    mode: action.mode,
    collection: syncTargetName(action),
    tool: { toolName: action.tool.toolName, connector },
    accounts,
    account: subscription?.account ?? null,
    optedIn: subscription !== undefined,
    blocked,
  };
}
