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
