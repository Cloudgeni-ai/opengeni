/**
 * The chat header's agent chip: the agent's icon and name, opening the
 * agent's page. Eager (the header loads with every chat): no zod here.
 */
import { Link } from "../../lib/navigation";
import type { SessionAgentInfo } from "../../lib/session-agent";
import { cn } from "../../lib/utils";
import { SessionAvatar } from "../session/session-avatar";
import {
  TITLE_ITEM_CLASS,
  TITLE_ITEM_INTERACTIVE_CLASS,
  TITLE_ITEM_LABEL_CLASS,
} from "../session/private-session-indicator";

export function SessionAgentChip({
  agent,
  workspaceId,
  className,
  quiet = false,
}: {
  agent: SessionAgentInfo;
  workspaceId: string;
  className?: string | undefined;
  /**
   * The calm header's look: the avatar and muted name like the other items
   * beside the title, no fill, and just the avatar when narrow.
   */
  quiet?: boolean | undefined;
}) {
  const content = (
    <>
      <SessionAvatar
        avatar={agent.avatar}
        name={agent.name}
        workspaceId={workspaceId}
        seed={agent.id}
        size="xs"
      />
      <span
        data-session-agent=""
        className={quiet ? cn(TITLE_ITEM_LABEL_CLASS, "max-w-48") : "min-w-0 truncate"}
      >
        {agent.name}
      </span>
    </>
  );
  const chipClass = quiet
    ? cn(TITLE_ITEM_CLASS, "shrink", className)
    : cn(
        "inline-flex h-6 max-w-48 min-w-0 items-center gap-1.5 rounded-full bg-og-surface-2 py-0.5 pr-2.5 pl-0.5 text-xs font-medium text-og-fg-label",
        className,
      );
  // An agent that is gone (or that the reader can't open) still names itself, without a link.
  if (!agent.live) {
    return (
      <span
        className={chipClass}
        title={agent.name}
        {...(quiet ? { role: "img", "aria-label": agent.name } : {})}
      >
        {content}
      </span>
    );
  }
  return (
    <Link
      to="/workspaces/$workspaceId/agents/$agentId"
      params={{ workspaceId, agentId: agent.id }}
      title={`Open ${agent.name}`}
      // Its words hide when narrow; the link still says where it goes.
      aria-label={quiet ? `Open ${agent.name}` : undefined}
      className={cn(
        chipClass,
        quiet
          ? TITLE_ITEM_INTERACTIVE_CLASS
          : "outline-hidden transition-colors hover:bg-og-hover hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 pointer-coarse:h-11",
      )}
    >
      {content}
    </Link>
  );
}
