import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";

/** What isn't a card: the page, and the line in the list of cards that opens it. */
export const ALSO_IN_INBOX = "Also in your inbox";

/** The way back to notes that were read and replies: they stay until they are dismissed. */
export function AlsoInInbox({ workspaceId }: { workspaceId: string }) {
  return (
    <Link
      to="/workspaces/$workspaceId/inbox"
      params={{ workspaceId }}
      search={{ view: "more" }}
      className="flex min-h-9 items-center gap-1.5 rounded-[10px] px-2 text-[13px] leading-5 text-fg-muted no-underline transition-colors duration-[120ms] hover:bg-surface-2 hover:text-fg pointer-coarse:min-h-11"
    >
      <span className="min-w-0 flex-1">{ALSO_IN_INBOX}</span>
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0" />
    </Link>
  );
}
