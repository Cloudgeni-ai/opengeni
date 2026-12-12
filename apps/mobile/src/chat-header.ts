/*
 * A chat's header: the title (no run state), then the ⋯ menu. The empty
 * composer's call button starts a call, and Call leads the ⋯ menu, so the
 * header shows a call button only while this chat is on a call: a green
 * "Return to call". The title takes the room that frees.
 * Kept free of React Native so it is tested directly.
 */

/** The ⋯ menu item that calls this chat. */
export const CALL_ACTION = "opengeni.call";

/** Whether the header shows the green "Return to call" button. */
export function chatHeaderShowsReturnToCall(onCall: boolean): boolean {
  return onCall;
}

/**
 * The run status shown under the title: none. A chat header carries no status
 * ("Working", "Paused"); the chat list, the conversation and the composer
 * already show it.
 */
export function chatHeaderTitleStatus(): null {
  return null;
}

/**
 * Room a centred title keeps clear on each side, so a long title truncates
 * instead of running under the bar's buttons: the ⋯ button alone takes about
 * the room of the back button (72pt); on a call, the green button joins it
 * (116pt, the title's default).
 */
export function chatHeaderTitleInset(onCall: boolean): number {
  return onCall ? 116 : 72;
}

/**
 * The ⋯ menu's leading items: Call first while this chat isn't on a call, so
 * a chat with messages (no empty composer) can still start one. On a call,
 * the header's green button is the way back.
 */
export function chatMenuCallActions(
  onCall: boolean,
): { id: typeof CALL_ACTION; title: string; image: "phone" }[] {
  return onCall ? [] : [{ id: CALL_ACTION, title: "Call", image: "phone" }];
}
