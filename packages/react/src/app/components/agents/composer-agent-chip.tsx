/**
 * The new chat's agent chip, first in the setup strip: "Opengeni ▾", or the
 * agent this chat starts with. Its menu lists the agents to chat with and
 * ends with Browse agents. Picking one puts `?agent=<id>` in the URL, so the
 * choice survives a reload and can be linked.
 */
import { ChevronDownIcon, LayoutGridIcon } from "lucide-react";
import type { AgentSummary, SessionAvatar as SessionAvatarValue } from "@opengeni/sdk";

import { Button } from "../../../ui/button";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { Skeleton } from "../../../ui/skeleton";
import { agentAvatar } from "../../lib/agent-avatar";
import { AGENT_ONLY_ME_UNAVAILABLE } from "../../lib/composer-agent";
import { cn } from "../../lib/utils";
import { BrandMark } from "../brand-mark";
import { SessionAvatar } from "../session/session-avatar";

/** The agent a new chat starts with, as the chip shows it. */
export type ComposerAgentSelection =
  | { kind: "loading"; id: string }
  | { kind: "ready"; id: string; name: string; avatar: SessionAvatarValue }
  /** It can't start a chat: not found, not loaded, or not usable here (then with its name). */
  | {
      kind: "error";
      id: string;
      message: string;
      name?: string | undefined;
      avatar?: SessionAvatarValue | undefined;
    };

/** How many agents the menu lists when Browse agents opens the rest. */
const LISTED = 8;

/**
 * The chip's selection for an agent id among the listed agents: null for
 * Opengeni itself, loading while the list loads, an error when it isn't listed.
 */
export function composerAgentSelectionFor(
  agentId: string | null | undefined,
  agents: AgentSummary[] | undefined,
  unavailable: { message: string; name?: string | undefined },
): ComposerAgentSelection | null {
  if (!agentId) return null;
  const agent = agents?.find((entry) => entry.id === agentId);
  if (agent) return { kind: "ready", id: agent.id, name: agent.name, avatar: agentAvatar(agent) };
  if (agents === undefined) return { kind: "loading", id: agentId };
  return {
    kind: "error",
    id: agentId,
    message: unavailable.message,
    ...(unavailable.name ? { name: unavailable.name } : {}),
  };
}

export function ComposerAgentChip({
  workspaceId,
  agents,
  selection,
  disabled,
  onSelect,
  onBrowse,
  onlyMeUnavailable = false,
  className,
}: {
  workspaceId: string;
  /** The agents the reader can chat with; undefined while they load. */
  agents: AgentSummary[] | undefined;
  /** Null: Opengeni itself. */
  selection: ComposerAgentSelection | null;
  disabled: boolean;
  onSelect: (agentId: string | null) => void;
  /** Without it, the menu lists every agent (for forms that mustn't navigate away). */
  onBrowse?: (() => void) | undefined;
  /** Only me chats aren't available here, so Only me agents can't be chosen. */
  onlyMeUnavailable?: boolean | undefined;
  className?: string | undefined;
}) {
  const selectedId = selection?.id ?? null;
  const listed = onBrowse ? (agents ?? []).slice(0, LISTED) : (agents ?? []);
  // The chosen agent stays in the list even when it isn't among the first few.
  const chosen =
    selectedId && !listed.some((agent) => agent.id === selectedId)
      ? (agents ?? []).find((agent) => agent.id === selectedId)
      : undefined;
  const rows = chosen ? [chosen, ...listed] : listed;
  const label =
    selection === null
      ? "Opengeni"
      : selection.kind === "ready"
        ? selection.name
        : selection.kind === "error"
          ? (selection.name ?? "Agent unavailable")
          : "Agent";
  const avatar =
    selection?.kind === "ready" || selection?.kind === "error" ? selection.avatar : undefined;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-label={`Chat with: ${label}`}
          title={selection?.kind === "error" ? selection.message : "Chat with"}
          data-composer-agent=""
          className={cn(
            "h-8 min-w-0 max-w-[14rem] shrink gap-1.5 overflow-hidden rounded-full border border-transparent px-2.5 text-xs text-og-fg-muted hover:border-og-border hover:bg-og-surface-2 hover:text-og-fg data-[state=open]:border-og-border data-[state=open]:bg-og-surface-2 data-[state=open]:text-og-fg",
            selection !== null && "border-og-border bg-og-surface-1 text-og-fg",
            selection?.kind === "error" && "border-og-danger/50 text-og-danger",
            className,
          )}
        >
          {selection === null ? (
            <BrandMark className="w-3.5" />
          ) : avatar ? (
            <SessionAvatar
              avatar={avatar}
              name={label}
              workspaceId={workspaceId}
              seed={selection.id}
              size="xs"
            />
          ) : selection.kind === "loading" ? (
            <Skeleton className="size-4 rounded-[4px]" />
          ) : null}
          <span className="min-w-0 truncate">
            {selection?.kind === "loading" ? <Skeleton className="h-3 w-16" /> : label}
          </span>
          <ChevronDownIcon className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={8}
        className={cn("w-72", !onBrowse && "max-h-80 overflow-y-auto")}
      >
        <DropdownMenuLabel>Chat with</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onSelect(null)}>
          <BrandMark className="w-4" />
          <span className="min-w-0 flex-1 truncate">Opengeni</span>
          <DropdownMenuCheck checked={selectedId === null} />
        </DropdownMenuItem>
        {agents === undefined ? (
          <div className="flex items-center gap-2 px-2 py-1.5" aria-busy="true">
            <Skeleton className="size-4 rounded-[4px]" />
            <Skeleton className="h-3 w-32" />
          </div>
        ) : (
          rows.map((agent) => (
            <DropdownMenuItem
              key={agent.id}
              onSelect={() => onSelect(agent.id)}
              disabled={onlyMeUnavailable && agent.visibility === "private"}
              title={
                onlyMeUnavailable && agent.visibility === "private"
                  ? AGENT_ONLY_ME_UNAVAILABLE
                  : agent.description || undefined
              }
            >
              <SessionAvatar
                avatar={agentAvatar(agent)}
                name={agent.name}
                workspaceId={workspaceId}
                seed={agent.id}
                size="xs"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{agent.name}</span>
                {agent.description ? (
                  <span className="block truncate text-xs text-og-fg-muted">
                    {agent.description}
                  </span>
                ) : null}
              </span>
              <DropdownMenuCheck checked={selectedId === agent.id} />
            </DropdownMenuItem>
          ))
        )}
        {onBrowse ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onBrowse}>
              <LayoutGridIcon />
              Browse agents
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
