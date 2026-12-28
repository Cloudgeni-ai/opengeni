import type { SessionAvatar } from "@opengeni/contracts";
import { storedSessionAvatar } from "./sessions/session-rows";

/** An app's stored avatar as an optional field: absent when it has none this version can read. */
export function appAvatarField(stored: unknown): { avatar?: SessionAvatar } {
  const avatar = storedSessionAvatar(stored);
  return avatar ? { avatar } : {};
}
