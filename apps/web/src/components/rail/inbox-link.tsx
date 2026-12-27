import { Link, useRouterState } from "@tanstack/react-router";
import { InboxIcon } from "lucide-react";

import { CountBadge, countBadgeAriaLabel } from "@opengeni/react/app/components/rail/count-badge";
import { useRail } from "@opengeni/react/app/components/rail/rail-context";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  hasInbox,
  inboxNeedsYouAnywhere,
  inboxRailBadge,
  useDecisionCards,
  useInbox,
  useInboxOfWorkspace,
} from "@opengeni/react/app/lib/inbox";
import { billingGroupNeedsYou } from "@opengeni/react/app/lib/inbox-billing";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { cn } from "@opengeni/react/app/lib/utils";

/**
 * The Inbox entry: visible to a signed-in person, with how many things wait on them, or a dot
 * for unread updates. With decision cards that is about what the Inbox shows. When the person's
 * layout hides it, it still shows while something waits in any workspace or the Inbox is open.
 */
export function InboxLink({ hiddenUnlessNeeded = false }: { hiddenUnlessNeeded?: boolean }) {
  const { accessContext } = useAppContext();
  return hasInbox(accessContext) ? (
    <PersonInboxLink hiddenUnlessNeeded={hiddenUnlessNeeded} />
  ) : null;
}

function PersonInboxLink({ hiddenUnlessNeeded }: { hiddenUnlessNeeded: boolean }) {
  const rail = useRail();
  const { workspaces } = useAppContext();
  const showPurchasePrompts = useShowPurchasePrompts();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const active = pathname === `/workspaces/${rail.workspaceId}/inbox`;
  const { data } = useInbox({ workspaceId: rail.workspaceId });
  const { stack } = useDecisionCards();
  const { open } = useInboxOfWorkspace(rail.workspaceId);
  const { count, updates } = inboxRailBadge(
    data,
    (group) => billingGroupNeedsYou(group, { showPurchasePrompts, workspaces }),
    stack,
  );
  const dot = updates > 0;
  const label = countBadgeAriaLabel("Inbox", count, dot);
  if (hiddenUnlessNeeded && count === 0 && !active && !inboxNeedsYouAnywhere(data, stack)) {
    return null;
  }
  return (
    <Link
      to="/workspaces/$workspaceId/inbox"
      params={{ workspaceId: rail.workspaceId }}
      data-active={active ? "true" : undefined}
      aria-label={label}
      title={rail.collapsed ? label : undefined}
      onClick={() => {
        rail.setDrawerOpen(false);
        open();
      }}
      className={cn(
        "group relative flex h-8 items-center rounded-md text-sm font-normal text-fg-label outline-none transition-colors pointer-coarse:h-10",
        "hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring/50",
        "data-[active=true]:bg-selection data-[active=true]:text-fg data-[active=true]:hover:bg-selection",
        rail.collapsed ? "w-8 justify-center pointer-coarse:w-10" : "gap-2.5 px-2.5",
      )}
    >
      <span
        aria-hidden="true"
        className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-brand opacity-0 transition-opacity group-data-[active=true]:opacity-100"
      />
      <InboxIcon className="size-4 shrink-0" />
      {rail.collapsed ? null : <span className="min-w-0 truncate">Inbox</span>}
      <CountBadge count={count} dot={dot} corner={rail.collapsed} />
    </Link>
  );
}
