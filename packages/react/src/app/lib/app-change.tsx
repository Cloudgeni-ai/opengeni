import type { SessionAvatar } from "@opengeni/sdk";

/**
 * What the server just saved for an app: its pin or its icon (null: removed).
 * Each change is its own object, the same one for every listener.
 */
export type AppChange = {
  readonly appId: string;
  readonly pinned?: boolean;
  readonly avatar?: SessionAvatar | null;
};

/** The app as it is after a change. */
export function withAppChange<T extends { pinned?: boolean; avatar?: SessionAvatar }>(
  app: T,
  change: AppChange,
): T {
  const next = { ...app };
  if (change.pinned !== undefined) next.pinned = change.pinned;
  if (change.avatar) next.avatar = change.avatar;
  else if (change.avatar === null) delete next.avatar;
  return next;
}
