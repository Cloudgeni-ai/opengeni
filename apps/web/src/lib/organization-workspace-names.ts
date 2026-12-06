/**
 * Every shared workspace of an organization by id and name, read page by page
 * without access rosters. For pickers that offer the whole organization; each
 * request stays one bounded page, so this works at any organization size.
 */
export async function listOrganizationWorkspaceNames(
  readPage: (page: { cursor?: string; limit: number; memberLimit: number }) => Promise<{
    workspaces: readonly { id: string; name: string }[];
    nextCursor?: string | null;
  }>,
): Promise<{ id: string; name: string }[]> {
  const workspaces: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await readPage({ ...(cursor ? { cursor } : {}), limit: 200, memberLimit: 0 });
    for (const { id, name } of page.workspaces) {
      if (seen.has(id)) continue;
      seen.add(id);
      workspaces.push({ id, name });
    }
    const next = page.nextCursor ?? undefined;
    // A cursor that doesn't move would never end.
    cursor = next === cursor ? undefined : next;
  } while (cursor);
  return workspaces;
}
