// The subagent-lineage surface: the shared pieces that render a session's
// spawned workers. It is deliberately DECOUPLED from goals — a session's agent
// tree is orthogonal to whether it carries a goal. One compact tree component
// ({@link SubagentTree}) backs its single home:
//   - SessionChrome agents segment (production) — host passes SubagentTree as
//     `agentsPanel`; the dock chip opens that panel in-place.
// SpawnedByBreadcrumb is the inverse link a child session shows back to the
// manager that spawned it.
//
// Design language: one dense line per agent — a single status-tone dot + a
// truncated title + a quiet relative-time hint — the whole row a hover-lit
// deep-link. Grandchildren thread off a hairline rail (one level, expandable),
// never boxes. Calm at rest; the chevron affordance lifts on hover.
//
// Copy doctrine: human language only. Internal status slugs (requires_action,
// active, …) never leak into a rendered string.
import { t } from "../../lib/console-text";
import { formatRelativeTime } from "../../../lib/format";
import { sessionDisplayStatus, type SessionDisplayStatus } from "../../../timeline-model";
import { sessionAgentAttention } from "../../../session-agents-model";
import type {
  ChatLineageNode as LineageNode,
  SessionStatus,
  ChatSession as SessionSummary,
} from "@opengeni/sdk";
import { Link } from "../../lib/navigation";
import { BotIcon, ChevronLeftIcon, ChevronRightIcon, EllipsisIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { STATUS_META, StatusDot, type StatusTone } from "../../../ui/status-dot";
import { Button } from "../../../ui/button";
import { sessionDisplayTitle } from "../../lib/session-rename";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { cn } from "../../lib/utils";
import { sessionControlPaused } from "../../lib/session-rail";

/** Children (depth 0) plus one level of grandchildren (depth 1) — the tree goes
    exactly one level deeper, so a depth-1 row never draws its own expander. */
const MAX_DEPTH = 1;

/**
 * The loud trailing word for a row a manager must act on. A child waiting on a
 * human also says for HOW LONG ("Needs you · 10h", from the server's
 * `requiresActionSince`), so a parked child is visible at a glance and the row
 * links straight to where the human answers. Null for calm rows.
 */
export function subagentAttentionHint(
  session: Pick<SessionSummary, "status" | "requiresActionSince" | "admissionBlock">,
  paused: boolean,
  now: Date = new Date(),
): { word: string; waitingFor: string; title?: string | undefined } | null {
  const attention = sessionAgentAttention(t, session, paused, now);
  if (!attention) return null;
  const { tone: _tone, ...hint } = attention;
  return hint;
}

/** Map a session lifecycle status onto the six-tone status language. */
export function sessionStatusTone(status: SessionDisplayStatus): StatusTone {
  switch (status) {
    case "requires_action":
      return "waiting";
    case "blocked":
      return "failed";
    case "running":
      return "running";
    case "queued":
      return "queued";
    case "failed":
      return "failed";
    case "cancelled":
    case "archived":
      return "cancelled";
    default:
      return "idle";
  }
}

function isLiveStatus(status: SessionStatus): boolean {
  return status === "running";
}

/* --- the shared compact tree ------------------------------------------------ */

/** The lineage tree, shared verbatim by the chip popover and the dock tab. */
export function SubagentTree({
  workspaceId,
  nodes,
  onNavigate,
}: {
  workspaceId: string;
  nodes: LineageNode[];
  onNavigate?: (() => void) | undefined;
}) {
  // Flat fleets (no grandchildren) skip the expander gutter so chrome stays dense.
  const showLead = nodes.some((node) => node.children.length > 0);
  return (
    <ul className="flex flex-col gap-px">
      {nodes.map((node) => (
        <SubagentRow
          key={node.session.id}
          node={node}
          workspaceId={workspaceId}
          depth={0}
          showLead={showLead}
          onNavigate={onNavigate}
        />
      ))}
    </ul>
  );
}

function SubagentRow({
  node,
  workspaceId,
  depth,
  showLead,
  onNavigate,
}: {
  node: LineageNode;
  workspaceId: string;
  depth: number;
  showLead: boolean;
  onNavigate?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const title = sessionDisplayTitle(node.session);
  const displayStatus = sessionDisplayStatus(node.session);
  // Archiving stops (and so pauses) a chat's work; it reads as archived, not paused.
  const paused = displayStatus !== "archived" && sessionControlPaused(node.session);
  const tone = paused ? "waiting" : sessionStatusTone(displayStatus);
  const live = !paused && isLiveStatus(node.session.status);
  const canExpand = depth < MAX_DEPTH && node.children.length > 0;

  // The trailing hint stays calm and compact for the common case (relative
  // time), and turns loud ONLY for the two rows a manager must act on: a failed
  // agent and one waiting on you spell the word out in their own status tone, so
  // they don't hide behind a color dot in a long list.
  const attention = subagentAttentionHint(node.session, paused);
  const attentionWord = attention?.word ?? null;
  const hint = attentionWord ?? formatRelativeTime(t, node.session.updatedAt);
  const hintClass = attentionWord ? cn(STATUS_META[tone].text, "font-medium") : "text-og-fg-subtle";
  const hintTitle = attention?.title;
  const waitingFor = attention?.waitingFor ?? "";

  return (
    <li>
      {/* The container owns the hover wash + focus ring so the WHOLE row lights
          as one target; the Link inside covers dot→title→hint (the nav hit
          area), the chevron toggles without navigating. */}
      <div className="group/row flex h-7 items-center gap-1.5 rounded-og-md pr-1.5 transition-colors hover:bg-og-surface-2 has-[a:focus-visible]:bg-og-surface-2 max-sm:h-11">
        {/* Lead cluster: expand chevron + child-count. Omitted entirely for
            flat fleets so the chrome agents panel stays dense. */}
        {showLead ? (
          <span className="flex w-7 shrink-0 items-center gap-0.5">
            {canExpand ? (
              <>
                <button
                  type="button"
                  aria-label={open ? "Collapse" : "Expand"}
                  onClick={() => setOpen((prev) => !prev)}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-og-md text-og-fg-subtle/50 outline-hidden transition-colors hover:text-og-fg group-hover/row:text-og-fg-subtle focus-visible:text-og-fg max-sm:size-11"
                >
                  <ChevronRightIcon
                    className={cn("size-3 transition-transform", open && "rotate-90")}
                  />
                </button>
                <span className="text-og-2xs leading-none tabular-nums text-og-fg-subtle/60">
                  {node.children.length}
                </span>
              </>
            ) : null}
          </span>
        ) : null}
        <Link
          to="/workspaces/$workspaceId/sessions/$sessionId"
          params={{ workspaceId, sessionId: node.session.id }}
          onClick={() => onNavigate?.()}
          title={title}
          className="flex h-full min-w-0 flex-1 items-center gap-2 text-xs text-og-fg-muted outline-hidden group-hover/row:text-og-fg"
        >
          <StatusDot tone={tone} pulse={live} className="size-1.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {hint ? (
            <span
              className={cn("shrink-0 text-og-2xs tabular-nums", hintClass)}
              title={hintTitle}
              data-subagent-waiting={waitingFor || undefined}
            >
              {hint}
            </span>
          ) : null}
        </Link>
      </div>
      {canExpand && open ? (
        // Grandchildren thread off a hairline rail aligned under the parent's
        // chevron column — a descending line, not a box.
        <ul className="ml-2 mt-px flex flex-col gap-px border-l border-og-border/60 pl-2.5">
          {node.children.map((child) => (
            <SubagentRow
              key={child.session.id}
              node={child}
              workspaceId={workspaceId}
              depth={depth + 1}
              showLead={showLead}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** The quiet section label both homes wear above the tree. */
export function SubagentsLabel({ count }: { count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-1.5 pt-1 text-xs leading-4.5 font-medium text-og-fg-muted">
      <BotIcon className="size-3.5" />
      Agents
      {count > 0 ? <span className="tabular-nums">· {count}</span> : null}
    </div>
  );
}

/* --- "spawned by" breadcrumb (child sessions link back to their parent) ----- */

/**
 * A small line above the child chat's title, so the header keeps one height
 * with or without it and the title keeps its row. Narrow headers show
 * "‹ Parent"; wider ones show the parent with earlier sessions in a menu
 * before it. The chat header hides it on phones (`hideOnPhones`): a 16px line
 * can't hold a 44px touch target, so their way back is SessionBackButton at
 * the start of the title row, or SessionBackMenuItem when the row has no
 * room. The title row's 44px touch boxes reach up into this line, so only its
 * links and menu button take a tap there; the rest, separators included,
 * passes to the row below.
 */
const CRUMB_NAV =
  "pointer-events-none relative z-10 flex h-4 min-w-0 items-center gap-0.5 text-og-2xs leading-4 text-og-fg-muted";
/** Phones show SessionBackButton or SessionBackMenuItem instead. */
const CRUMB_OFF_PHONES = "max-sm:hidden";
const WIDE_CRUMB = "hidden min-w-0 items-center gap-0.5 sm:flex @max-[34rem]/titlebar:hidden!";
const NARROW_CRUMB = "sm:hidden @max-[34rem]/titlebar:inline-flex!";
const CRUMB_LINK =
  "pointer-events-auto inline-flex min-w-0 max-w-60 items-center gap-0.5 rounded-og-sm outline-hidden transition-colors hover:text-og-fg focus-visible:ring-1 focus-visible:ring-og-accent/55";

function CrumbSeparator() {
  return <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-og-fg-subtle" />;
}

/**
 * Where a child chat's way back leads, and what it says, once known or while
 * loading; null when there is nowhere to go back to.
 */
export function sessionBackTarget({
  parentSessionId,
  ancestors,
  loading,
  error,
}: {
  parentSessionId: string | null;
  ancestors: SessionSummary[];
  loading?: boolean | undefined;
  error?: Error | null | undefined;
}): { sessionId: string; label: string; title?: string } | null {
  if (parentSessionId && (loading || error)) {
    return {
      sessionId: parentSessionId,
      label: `Back to parent session; ancestry ${error ? "unavailable" : "loading"}`,
    };
  }
  const parent = ancestors.at(-1);
  if (error || !parent) return null;
  const parentLabel = lineageLabel(parent);
  return { sessionId: parent.id, label: `Back to ${parentLabel}`, title: parentLabel };
}

/**
 * A child chat's way back on phones: one 44px back icon at the start of the
 * title row, like the navigation button beside it, in place of the
 * breadcrumb line. Its tooltip names the parent.
 */
export function SessionBackButton({
  workspaceId,
  ...lineage
}: {
  workspaceId: string;
  parentSessionId: string | null;
  ancestors: SessionSummary[];
  loading?: boolean | undefined;
  error?: Error | null | undefined;
}): ReactNode {
  const target = sessionBackTarget(lineage);
  if (!target) return null;
  return (
    <Button
      asChild
      variant="ghost"
      size="icon-sm"
      className={cn("size-11 sm:hidden", lineage.error && "text-og-status-failed")}
    >
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: target.sessionId }}
        aria-label={target.label}
        title={target.title ?? target.label}
        data-session-back=""
      >
        <ChevronLeftIcon aria-hidden className="size-4" />
      </Link>
    </Button>
  );
}

/**
 * A child chat's way back on a phone whose header row has no room for the
 * back icon: the first item in the header's "…" menu.
 */
export function SessionBackMenuItem({
  workspaceId,
  ...lineage
}: {
  workspaceId: string;
  parentSessionId: string | null;
  ancestors: SessionSummary[];
  loading?: boolean | undefined;
  error?: Error | null | undefined;
}): ReactNode {
  const target = sessionBackTarget(lineage);
  if (!target) return null;
  return (
    <DropdownMenuItem asChild className="sm:hidden">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: target.sessionId }}
        aria-label={target.label}
        data-session-back-menu=""
      >
        <ChevronLeftIcon aria-hidden />
        <bdi dir="auto" className="min-w-0 truncate">
          {target.title ? `Back to ${target.title}` : "Back to parent session"}
        </bdi>
      </Link>
    </DropdownMenuItem>
  );
}

/**
 * Where a child chat came from, on a small line above its title: "‹ Release
 * manager" in a narrow header, "… › Release manager" with the earlier sessions
 * in a menu in a wider one.
 */
export function SessionAncestryBreadcrumb({
  workspaceId,
  parentSessionId,
  ancestors,
  loading,
  error,
  hideOnPhones = false,
}: {
  workspaceId: string;
  /** Known from the current session even before the lineage request settles. */
  parentSessionId: string | null;
  /** Root-to-direct-parent order. */
  ancestors: SessionSummary[];
  loading?: boolean | undefined;
  error?: Error | null | undefined;
  /** Phones show the chat header's back icon (or its menu item) instead. */
  hideOnPhones?: boolean | undefined;
}): ReactNode {
  const navClass = cn(CRUMB_NAV, hideOnPhones && CRUMB_OFF_PHONES);
  if (parentSessionId && (loading || error)) {
    const state = error ? "unavailable" : "loading";
    return (
      <nav aria-label="Session ancestry" className={navClass}>
        <Link
          to="/workspaces/$workspaceId/sessions/$sessionId"
          params={{ workspaceId, sessionId: parentSessionId }}
          aria-label={`Back to parent session; ancestry ${state}`}
          className={cn(CRUMB_LINK, error && "text-og-status-failed")}
        >
          <ChevronLeftIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">Parent {state}</span>
        </Link>
      </nav>
    );
  }
  if (error) {
    return (
      <span className="flex h-4 items-center text-og-2xs text-og-status-failed">
        Session ancestry unavailable
      </span>
    );
  }
  if (ancestors.length === 0) {
    return null;
  }
  const parent = ancestors.at(-1)!;
  const parentLabel = lineageLabel(parent);
  const earlier = ancestors.slice(0, -1);
  return (
    <nav aria-label="Session ancestry" className={navClass}>
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: parent.id }}
        aria-label={`Back to ${parentLabel}`}
        title={parentLabel}
        className={cn(CRUMB_LINK, NARROW_CRUMB)}
      >
        <ChevronLeftIcon aria-hidden className="size-3 shrink-0" />
        <bdi dir="auto" className="min-w-0 truncate">
          {parentLabel}
        </bdi>
      </Link>
      <div className={WIDE_CRUMB}>
        {earlier.length > 0 ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="pointer-events-auto inline-flex size-4 shrink-0 items-center justify-center rounded-og-sm text-og-fg-subtle hover:bg-og-surface-2 hover:text-og-fg"
                  aria-label={
                    earlier.length === 1
                      ? "1 earlier session"
                      : `${earlier.length} earlier sessions`
                  }
                >
                  <EllipsisIcon className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-w-80">
                {earlier.map((session) => (
                  <DropdownMenuItem key={session.id} asChild>
                    <Link
                      to="/workspaces/$workspaceId/sessions/$sessionId"
                      params={{ workspaceId, sessionId: session.id }}
                      dir="auto"
                      className="min-w-0"
                    >
                      {lineageLabel(session)}
                    </Link>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <CrumbSeparator />
          </>
        ) : null}
        <BreadcrumbLink workspaceId={workspaceId} session={parent} />
      </div>
    </nav>
  );
}

function BreadcrumbLink({
  workspaceId,
  session,
}: {
  workspaceId: string;
  session: SessionSummary;
}) {
  const label = lineageLabel(session);
  return (
    <Link
      to="/workspaces/$workspaceId/sessions/$sessionId"
      params={{ workspaceId, sessionId: session.id }}
      title={label}
      className={CRUMB_LINK}
    >
      <bdi dir="auto" className="min-w-0 truncate">
        {label}
      </bdi>
    </Link>
  );
}

function lineageLabel(session: SessionSummary): string {
  return sessionDisplayTitle(session);
}
