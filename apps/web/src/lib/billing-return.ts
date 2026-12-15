/**
 * The workspace whose organization Billing a `/billing` return opens. A
 * return that names an organization (a card verification does) opens that
 * organization's Billing: through the default workspace when it belongs
 * there, else through another workspace of it the person can open. A return
 * that names none, or one the person has no workspace in, opens the default.
 */
export function billingReturnWorkspaceId(input: {
  defaultWorkspaceId: string | null | undefined;
  workspaces: readonly { id: string; accountId: string }[];
  /** A workspace the person holds a grant in, when the list names none. */
  grantedWorkspaceId: string | undefined;
  /** The organization the return names, if any. */
  accountId: string | undefined;
}): string | undefined {
  const fallback = input.defaultWorkspaceId ?? input.workspaces[0]?.id ?? input.grantedWorkspaceId;
  if (!input.accountId) return fallback;
  const inOrganization = input.workspaces.filter(
    (workspace) => workspace.accountId === input.accountId,
  );
  return (
    inOrganization.find((workspace) => workspace.id === input.defaultWorkspaceId)?.id ??
    inOrganization[0]?.id ??
    fallback
  );
}

/**
 * Where a `/billing` return goes. On a Console host a return that names its
 * organization opens that organization's Usage page directly: the host's own
 * redirect of a workspace's Billing page knows no organization, and Console
 * would open the one it remembers. Everywhere else it is the workspace's
 * organization Billing (which a Console host then turns into its Usage page).
 */
export function billingReturnDestination(input: {
  consoleHost: boolean;
  defaultWorkspaceId: string | null | undefined;
  workspaces: readonly { id: string; accountId: string }[];
  grantedWorkspaceId: string | undefined;
  accountId: string | undefined;
}): { page: "console-usage"; org: string } | { page: "billing"; workspaceId: string } | null {
  if (
    input.consoleHost &&
    input.accountId &&
    input.workspaces.some((workspace) => workspace.accountId === input.accountId)
  ) {
    return { page: "console-usage", org: input.accountId };
  }
  const workspaceId = billingReturnWorkspaceId(input);
  return workspaceId ? { page: "billing", workspaceId } : null;
}
