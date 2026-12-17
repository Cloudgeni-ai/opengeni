import { Link } from "../../lib/navigation";
import { PanelsTopLeftIcon } from "lucide-react";
import { sessionSiteOrigin } from "../../lib/session-site-origin";
import type { RailSession as Session } from "../../lib/session-list-entry";
import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { cn } from "../../lib/utils";

function siteOriginTarget(session: Session) {
  const origin = sessionSiteOrigin(session);
  if (!origin) return null;
  return {
    origin,
    link: {
      to: "/workspaces/$workspaceId/sites/$siteId",
      params: { workspaceId: session.workspaceId, siteId: origin.siteId },
      search: session.parentSessionId === null ? { conversation: session.id } : undefined,
    },
  } as const;
}

/** Where a session came from: opens its Site view with this conversation selected. */
export function SiteOriginLink({
  session,
  compact = false,
  touchTarget = false,
}: {
  session: Session;
  compact?: boolean | undefined;
  /** In a header row with room for it: on touch, the link's own box is 44px each way. */
  touchTarget?: boolean | undefined;
}) {
  const target = siteOriginTarget(session);
  if (!target) return null;
  const { origin, link } = target;
  return (
    <Link
      {...link}
      title={`Created through ${origin.title}`}
      aria-label={`Created through ${origin.title}. Open app`}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-og-md px-1 py-1 text-xs text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-surface-2",
        touchTarget &&
          "justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:rounded-none",
      )}
    >
      <PanelsTopLeftIcon aria-hidden="true" className="size-3.5" />
      {/* Narrow chat headers keep the icon; its name says which Site. */}
      {!compact && (
        <span className="max-w-40 truncate max-sm:hidden @max-[34rem]/titlebar:hidden">
          {origin.title}
        </span>
      )}
    </Link>
  );
}

/** The same link as a menu item, for a header with no room for it. */
export function SiteOriginMenuItem({ session }: { session: Session }) {
  const target = siteOriginTarget(session);
  if (!target) return null;
  return (
    <DropdownMenuItem asChild>
      <Link {...target.link} aria-label={`Created through ${target.origin.title}. Open app`}>
        <PanelsTopLeftIcon aria-hidden="true" />
        <span className="min-w-0 truncate">{target.origin.title}</span>
      </Link>
    </DropdownMenuItem>
  );
}
