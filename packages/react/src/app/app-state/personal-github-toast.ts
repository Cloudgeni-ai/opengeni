import { toast } from "../lib/toast";
import type { PersonalGitHubConnectionStatusResponse } from "../types";

/** The one "GitHub status unavailable" toast; a newer failure replaces it. */
export const GITHUB_STATUS_TOAST_ID = "opengeni-github-status";

/** The one "Your GitHub account is unavailable" toast. */
export const PERSONAL_GITHUB_STATUS_TOAST_ID = "opengeni-personal-github-status";

/** The one lasting "Reconnect your GitHub" toast. */
export const PERSONAL_GITHUB_RECONNECT_TOAST_ID = "opengeni-personal-github-reconnect";

/**
 * Whether a personal GitHub status asks the person to reconnect: the stored
 * grant stopped working (GitHub refused a refresh), not a disconnect.
 */
export function personalGitHubNeedsReconnect(
  connection: PersonalGitHubConnectionStatusResponse["connection"] | null | undefined,
): connection is NonNullable<PersonalGitHubConnectionStatusResponse["connection"]> {
  return Boolean(connection && connection.status !== "active" && connection.status !== "revoked");
}

export type PersonalGitHubReconnectToast = {
  /** The connection (id:version) the toast last appeared for. */
  shownFor: string | null;
};

/**
 * One lasting toast per stale grant: it stays until the person reconnects or
 * dismisses it, and the next background read does not bring it back.
 */
export function announcePersonalGitHubReconnect(
  state: PersonalGitHubReconnectToast,
  connection: NonNullable<PersonalGitHubConnectionStatusResponse["connection"]>,
  onReconnect: () => void,
): void {
  const key = `${connection.id}:${connection.version}`;
  if (state.shownFor === key) return;
  state.shownFor = key;
  const login =
    typeof connection.metadata.githubLogin === "string" && connection.metadata.githubLogin
      ? connection.metadata.githubLogin
      : null;
  showPersonalGitHubReconnectToast(login, onReconnect);
}

/** The lasting "Reconnect your GitHub" toast with its one action. */
export function showPersonalGitHubReconnectToast(
  githubLogin: string | null,
  onReconnect: () => void,
): void {
  toast.warning("Reconnect your GitHub", {
    id: PERSONAL_GITHUB_RECONNECT_TOAST_ID,
    description: `Opengeni can't work as ${githubLogin ? `@${githubLogin}` : "you"} until you reconnect.`,
    duration: Infinity,
    closeButton: true,
    action: { label: "Reconnect", onClick: onReconnect },
  });
}

export function clearPersonalGitHubReconnectToast(state: PersonalGitHubReconnectToast): void {
  if (state.shownFor === null) return;
  state.shownFor = null;
  toast.dismiss(PERSONAL_GITHUB_RECONNECT_TOAST_ID);
}
