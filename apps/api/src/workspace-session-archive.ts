import { sessionArchiveMaxIdleDays, type Settings } from "@opengeni/config";
import { HTTPException } from "hono/http-exception";

/** Refuses an idle time before archiving above the deployment's maximum. */
export function requireAllowedSessionArchiveIdleDays(
  settings: Settings,
  patch: { sessionArchiveIdleDays?: number | null | undefined },
): void {
  const maximum = sessionArchiveMaxIdleDays(settings);
  if (patch.sessionArchiveIdleDays == null || patch.sessionArchiveIdleDays <= maximum) return;
  throw new HTTPException(422, {
    message: `Chats can be idle for at most ${maximum} ${maximum === 1 ? "day" : "days"} before they are archived here. Set sessionArchiveIdleDays to ${maximum} or less.`,
  });
}
