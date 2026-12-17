import type { SessionVisibility } from "@opengeni/sdk";
import { Loader2Icon, LockIcon, UsersIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import { cn } from "../../lib/utils";

/*
 * Chats in a Personal workspace are private to its owner (docs/organization-
 * tenancy.md): organization owners and admins get no access to another
 * member's Personal workspace, and billing readers see only its usage amounts
 * in Insights, never the chats. These say that, calmly and read-only.
 */

export const PRIVATE_SESSION_EXPLANATION =
  "Only you can see this chat. Organization admins can't open it; Insights shows only usage amounts.";

/** Who can see a chat, in the words the sidebar and the new-chat setup use. */
export function sessionVisibilityLabel(visibility: SessionVisibility): string {
  return visibility === "private" ? "Only me" : "Workspace";
}

/**
 * The quiet items beside a chat's title (who can see it, its agent) share one
 * look: an icon and, for the agent, a few muted words, no fill, 24px tall and
 * at least 44px each way to touch. On a touch screen the item's own box is
 * 44px tall, not a wider hit area around it, so a tap probe of the box finds
 * all of it; with no fill or border at rest, it looks the same. The box is
 * square there, since a browser hit-tests the rounding and a round box would
 * drop its corners. Phones and narrow title bars keep just the icon.
 */
export const TITLE_ITEM_CLASS =
  "relative inline-flex h-6 min-w-0 shrink-0 items-center justify-center gap-1 rounded-full px-1.5 text-xs whitespace-nowrap text-og-fg-muted transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:rounded-none";
/** A title item that opens something answers the pointer. */
export const TITLE_ITEM_INTERACTIVE_CLASS = "hover:bg-og-hover hover:text-og-fg";
/** A title item's words: gone on phones and in narrow title bars. */
export const TITLE_ITEM_LABEL_CLASS =
  "hidden min-w-0 truncate sm:block @max-[34rem]/titlebar:hidden!";

/**
 * Who can see the chat, as a small quiet icon beside its title: a lock for
 * Only me, people for Workspace, at every width and 44px to touch. Whatever
 * holds it names it ("Only me" / "Workspace") for its tooltip and for
 * assistive technology. The same face everywhere: the header, a pane's header
 * and the read-only mark while the access control loads.
 */
export function SessionVisibilityFace({
  visibility,
  busy = false,
  interactive = false,
  alert,
}: {
  visibility: SessionVisibility;
  /** A change is being saved. */
  busy?: boolean | undefined;
  /** It opens the access menu: it answers the pointer. */
  interactive?: boolean | undefined;
  /** A mark after the icon, such as a failed change. */
  alert?: ReactNode;
}) {
  const onlyMe = visibility === "private";
  return (
    <span
      data-session-visibility={visibility}
      className={cn(TITLE_ITEM_CLASS, interactive && TITLE_ITEM_INTERACTIVE_CLASS)}
    >
      {busy ? (
        <Loader2Icon
          className="size-3.5 shrink-0 animate-og-tw-spin motion-reduce:animate-none"
          aria-hidden
        />
      ) : onlyMe ? (
        <LockIcon className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <UsersIcon className="size-3.5 shrink-0" aria-hidden />
      )}
      {alert}
    </span>
  );
}

/**
 * Who can see the chat, read-only (while the access control loads, or where
 * it can't act): its icon, named for its tooltip and for assistive technology.
 */
export function SessionVisibilityMark({ visibility }: { visibility: SessionVisibility }) {
  return (
    <span
      role="img"
      aria-label={`Who can see it: ${sessionVisibilityLabel(visibility)}`}
      title={sessionVisibilityLabel(visibility)}
      className="inline-flex shrink-0"
    >
      <SessionVisibilityFace visibility={visibility} />
    </span>
  );
}

/** The session header's read-only mark for a chat in a Personal workspace. */
export function PrivateSessionIndicator() {
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            tabIndex={0}
            aria-label={`Only me. ${PRIVATE_SESSION_EXPLANATION}`}
            className="inline-flex shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-og-accent/55 pointer-coarse:rounded-none"
          >
            <SessionVisibilityFace visibility="private" />
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64">
          Only me. {PRIVATE_SESSION_EXPLANATION}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
