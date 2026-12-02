import { englishMessages } from "../messages/en";
import type { OpenGeniText } from "../messages/runtime";
import type { UserMessageItem } from "./types";

const FILE_ONLY_MESSAGE_KEY = "hooks.useComposer.seeAttachedContext";

/**
 * Whether a message's text is only the stand-in a send without words carries
 * ("(see attached context)"). The wire needs non-empty text, so the agent
 * still receives it; people see the attachments alone. Matches the current
 * catalog and English, the two catalogs the sender most likely used.
 */
export function isFileOnlyPlaceholderText(t: OpenGeniText, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    trimmed === t(FILE_ONLY_MESSAGE_KEY).trim() ||
    trimmed === englishMessages[FILE_ONLY_MESSAGE_KEY]
  );
}

/** The words a sent message shows: none when it only carried attachments. */
export function displayedUserMessageText(
  t: OpenGeniText,
  item: Pick<UserMessageItem, "text" | "resources">,
): string {
  const showsAttachments = (item.resources ?? []).some((resource) => resource.kind === "file");
  return showsAttachments && isFileOnlyPlaceholderText(t, item.text) ? "" : item.text;
}
