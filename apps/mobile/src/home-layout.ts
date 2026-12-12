/*
 * Home's layout rules: the person's chats fill the screen above a composer at
 * the bottom, and the welcome line is only for a workspace with no chats.
 * Kept free of React Native so it is tested directly.
 */

/**
 * Whether Home shows its welcome line: only once the workspace's chats are
 * known (cached or loaded) and there are none, so it never flashes in before
 * the list arrives or while a load fails.
 */
export function homeWelcomeVisible(input: { listKnown: boolean; chatCount: number }): boolean {
  return input.listKnown && input.chatCount === 0;
}

/** Room between the last chat and the composer floating over the list's bottom. */
export const HOME_LIST_COMPOSER_GAP = 12;

/**
 * Home's chats as one snapshot of the workspace they belong to, with whether
 * they are known (cached or loaded), so a workspace switch can never show or
 * save one workspace's chats, or its empty welcome, under another.
 */
export type HomeListsSnapshot<Lists> = {
  workspaceId: string | null;
  lists: Lists;
  known: boolean;
};

/** A workspace's snapshot from its cached lists: unknown until cached. */
export function homeListsFromCache<Lists>(
  workspaceId: string | null,
  cached: Lists | undefined,
  empty: Lists,
): HomeListsSnapshot<Lists> {
  return { workspaceId, lists: cached ?? empty, known: cached !== undefined };
}

/**
 * The snapshot Home shows for the workspace in use: its own when it belongs
 * to that workspace, else that workspace's cache (right after a switch,
 * before the state catches up).
 */
export function homeListsOnScreen<Lists>(
  snapshot: HomeListsSnapshot<Lists>,
  workspaceId: string | null,
  fromCache: () => HomeListsSnapshot<Lists>,
): HomeListsSnapshot<Lists> {
  return snapshot.workspaceId === workspaceId ? snapshot : fromCache();
}

/**
 * The composer's bottom inset on Home: none, since the tab bar under it
 * already clears the home indicator. The lifted column and the composer both
 * use it, so they agree on the composer's resting room.
 */
export const HOME_COMPOSER_BOTTOM_INSET = 0;

/** The list's bottom padding, so its last row scrolls clear of the composer. */
export function homeListBottomPadding(composerHeight: number): number {
  return Math.max(0, Math.round(composerHeight)) + HOME_LIST_COMPOSER_GAP;
}
