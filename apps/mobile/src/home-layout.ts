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
 * The composer's bottom inset on Home: none, since the tab bar under it
 * already clears the home indicator. The lifted column and the composer both
 * use it, so they agree on the composer's resting room.
 */
export const HOME_COMPOSER_BOTTOM_INSET = 0;

/** The list's bottom padding, so its last row scrolls clear of the composer. */
export function homeListBottomPadding(composerHeight: number): number {
  return Math.max(0, Math.round(composerHeight)) + HOME_LIST_COMPOSER_GAP;
}
