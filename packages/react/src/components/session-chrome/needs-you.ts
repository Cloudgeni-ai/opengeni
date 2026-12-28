import type { OpenGeniText } from "../../messages/runtime";
import type { SessionChromeNeedsYou } from "./types";

/** The "needs you" chip's words: its status and the card's title, and both as one label. */
export function sessionChromeNeedsYouPresentation(
  t: OpenGeniText,
  needs: Pick<SessionChromeNeedsYou, "kind" | "title" | "count">,
): { label: string; title: string; accessibleLabel: string } {
  const label =
    needs.kind === "question"
      ? t("sessionChrome.needsYouAnswer")
      : t("sessionChrome.needsYouApproval");
  const first = needs.title.replace(/\s+/gu, " ").trim();
  // Worded as the session list's waiting reason: "Attach acme/api (+2 more)".
  const title =
    first && needs.count > 1
      ? t("sessionChrome.needsYouMore", { title: first, count: needs.count - 1 })
      : first;
  return {
    label,
    title,
    accessibleLabel: title ? t("sessionChrome.needsYouLabel", { label, title }) : label,
  };
}
