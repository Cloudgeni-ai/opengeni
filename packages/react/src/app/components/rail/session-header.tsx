import { useOptionalAppContext } from "../../app-context";
import {
  archiveActionLabel,
  NEVER_ARCHIVE_LABEL,
  neverArchivedAutomatically,
} from "../../lib/archive-session";
import { useWaitingOnLabel } from "../../lib/waiting-on";
// The session header bar — the slim canvas top strip's contents on a session
// route. Split out of the session shell as a PURE, presentational component: it takes
// plain session data + callbacks and renders the two-line identity block
// (breadcrumb → title) on the left and the action cluster on the right
// (provider+model·effort·speed, sandbox, pin, connection, status, panel).
// The live children that need their own hooks — the sandbox switcher and the
// subscription account control — arrive as slots so the whole bar can be rendered
// (and screenshotted) in isolation. `CanvasTopStrip` in session-shell owns the
// data wiring and passes the real slots.
import { t } from "../../lib/console-text";
import { cn } from "../../lib/utils";
import { inertProps } from "../../../lib/inert";
import { useWindowLayerIsOpen } from "../../../lib/window-layer";
import { OPEN_WORKSTREAM_CONTROL_EVENT } from "../../../workstream-control-event";
import {
  SessionStatus as SessionStatusBadge,
  SESSION_STATUS_META,
  StatusDot,
  StatusPill,
} from "../../../components/session-status";
import { sessionDisplayStatus, type SessionDisplayStatus } from "../../../session-status-model";
import { ModelMark } from "../../../components/model-mark";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import type { SessionEventsConnectionState } from "../../../hooks/use-session-events/types";
import type { ChatSession as SessionSummary } from "@opengeni/sdk";
import { SiteOriginLink, SiteOriginMenuItem } from "../session/site-origin-link";
import { sessionSiteOrigin } from "../../lib/session-site-origin";
import {
  sessionAgentRef,
  sessionAgentSourceLine,
  useSessionAgentState,
} from "../../lib/session-agent";
import { SessionAgentChip } from "../agents/session-agent-chip";
import {
  ArchiveIcon,
  ArchiveXIcon,
  BellIcon,
  BellOffIcon,
  BotIcon,
  CalendarClockIcon,
  CopyIcon,
  GaugeIcon,
  KeyRoundIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PauseIcon,
  PencilIcon,
  PinIcon,
  SearchIcon,
  Share2Icon,
  ShareIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  SmartphoneIcon,
  UserRoundPenIcon,
  ZapIcon,
  ZapOffIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Popover } from "radix-ui";

import { BillingClassMark, type BillingClass } from "../billing-class-mark";
import { TITLE_ITEM_CLASS, TITLE_ITEM_LABEL_CLASS } from "../session/private-session-indicator";
import { ConnectionPill } from "../common";
import {
  GrantSessionAdminAccessDialog,
  SessionAdminAccessIndicator,
  SessionAdminAccessMenuItems,
  type SessionAdminAccessControl,
} from "../session/session-admin-access";
import { activeSessionAccess } from "../../../session-admin-access-model";
import {
  SessionAncestryBreadcrumb,
  SessionBackButton,
  SessionBackMenuItem,
  sessionBackTarget,
} from "../session/subagents";
import { ShareChatDialog } from "../session/share-chat-dialog";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import {
  SESSION_HEADER_PARTS,
  useSessionHeaderOverflow,
  type SessionHeaderPart,
} from "./session-header-overflow";
import { Button } from "../../../ui/button";
import { MENU_BUTTON_CLASS, MENU_META_CLASS, MENU_SURFACE_CLASS } from "../../../ui/menu-styles";
import { containedPortal } from "../../../ui/portal-container";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../../ui/context-menu";
import { copyTitle } from "../../lib/copy-link";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { useActionShortcut } from "../../lib/actions/actions-provider";
import { MenuControlRow } from "./menu-control-row";
import { useChatOperations } from "../../lib/actions/chat-operations";
import { RENAME_CURRENT_CHAT_EVENT } from "../../lib/actions/events";
import { Skeleton } from "../../../ui/skeleton";
import { requestConversationFind } from "../../lib/conversation-find-event";
import { currentPhoneAppPlatform, openInAppUrl } from "../../lib/open-in-app";
import { sessionControlPaused, sessionInputWait } from "../../lib/session-rail";
import {
  sessionAutomationWaitLines,
  sessionAutomationWaitWords,
} from "../../../components/automations/automation-model";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../../../ui/hover-card";
import { useSessionStartup } from "../../../lib/session-startup";
import { billingClassForMissingSelection } from "../../../model-picker-model";
import {
  SESSION_TITLE_MAX_LENGTH,
  sessionDisplayTitle,
  useInlineRename,
  type InlineRename,
} from "../../lib/session-rename";
import { pinLiveAnnouncement } from "../../lib/pin-live-announcement";
import { repliesMuteLabel, type SessionRepliesMute } from "../../lib/inbox";
import { labelEffort, type IntelligenceEffort } from "../../lib/session-tools";
import type { LatencyMode, Session } from "../../types";
import { usePage } from "../../lib/navigation";
import { paneDragProps, usePaneChrome } from "../../lib/workbench-pane";
import { PaneCloseButton } from "./pane-close-button";
import { SessionAvatar } from "../session/session-avatar";
import {
  SessionProfileEditorDialog,
  type UpdateSessionProfileFn,
} from "../session/session-profile-editor";
import { useUiEventTarget } from "../../lib/ui-events";

const SharePopoverPortal = containedPortal(Popover.Portal);

const SUBSCRIPTION_RAILS: ReadonlySet<BillingClass> = new Set([
  "codex_subscription",
  "claude_subscription",
  "supergrok_subscription",
  "antigravity_subscription",
  "cursor_subscription",
]);

/**
 * The calm workbench header (`workbench` feature): the title with who can see
 * the chat (an icon) and its agent beside it; on the right, a subscription
 * chat's account and model, then Share, the panel and "…". The header says
 * nothing about the chat's state: the sidebar, the conversation and the
 * composer already do. Find keeps its key and sits in "…"; the machine is
 * under the composer's + > Runs on and in the panel's Details. Clearing a
 * saved access key is an action, so it sits in "…" too (with a key, never a
 * lock: the lock beside the title means Only me).
 */
export const CALM_HEADER_MENU_PARTS: ReadonlySet<SessionHeaderPart> = new Set([
  "machine",
  "find",
  "status",
  "accessKey",
]);

/**
 * What stays in the calm header's row: who can see the chat (a lock or
 * people) and its agent beside the title, a subscription chat's account
 * control, and the panel button. The title truncates first, so they don't
 * move into "…", which holds actions only. The one exception is a viewport
 * below 13rem, where who can see the chat and the panel button move there.
 */
export const CALM_HEADER_PINNED_PARTS: ReadonlySet<SessionHeaderPart> = new Set([
  "panel",
  "access",
  "agent",
  "model",
]);

/** Narrower than 13rem: the complement of Tailwind's `max-[13rem]:` (a 320px phone at 200% zoom). */
const TINY_VIEWPORT_QUERY = "not all and (min-width: 13rem)";

/**
 * Whether the viewport is narrower than 13rem, tracked as it resizes. A menu
 * item that only belongs there is mounted rather than hidden with CSS, so it
 * can't catch the menu's type-ahead at other widths.
 */
function useTinyViewport(enabled: boolean): boolean {
  const [tiny, setTiny] = useState(false);
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setTiny(false);
      return;
    }
    const query = window.matchMedia(TINY_VIEWPORT_QUERY);
    const apply = () => setTiny(query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [enabled]);
  return tiny;
}

export function SessionHeader({
  session,
  ancestors,
  onOpenAutomations,
  lineageLoading,
  lineageError,
  connectionState,
  status,
  keyAuthRequired,
  onForgetAccessKey,
  inspectorOpen,
  inspectorHint = false,
  onToggleInspector,
  onRename,
  onPin,
  onUpdateProfile,
  onMakeAgent,
  onArchive,
  repliesMute,
  adminAccess,
  onOpenUsageLimit,
  sandboxSlot,
  accountSlot,
  accessSlot,
  leading,
  lastStartedModel,
  lastStartedReasoningEffort,
  lastStartedLatencyMode,
  billingClass,
  modelLabel,
  modelLogoUrl,
  policyLoading,
  accountForNextModel = false,
}: {
  session: Session;
  /** Root-to-direct-parent order. */
  ancestors: SessionSummary[];
  /**
   * Present only when an automation posts into this session. Opens the
   * Automations page filtered to this chat, so the reader can see or edit what
   * puts runs here.
   */
  onOpenAutomations?: ((() => void) | null) | undefined;
  lineageLoading?: boolean | undefined;
  lineageError?: Error | null | undefined;
  connectionState: SessionEventsConnectionState;
  status: Session["status"];
  keyAuthRequired: boolean;
  onForgetAccessKey: () => void;
  inspectorOpen: boolean;
  /** Something new is waiting in the closed panel: a small dot on the toggle. */
  inspectorHint?: boolean | undefined;
  /** Absent: the surface shows no session panel, so no toggle. */
  onToggleInspector?: (() => void) | undefined;
  onRename: (workspaceId: string, sessionId: string, title: string) => Promise<Session | null>;
  onPin: (session: Session, pinned: boolean) => Promise<Session | null>;
  /** Saves the chat's name, description and avatar. Absent hides Edit profile. */
  onUpdateProfile?: UpdateSessionProfileFn | null | undefined;
  /** Opens New agent prefilled from this chat. Absent hides Make this an agent. */
  onMakeAgent?: (() => void) | null | undefined;
  /** Archives or restores this root session. Absent hides the action. */
  onArchive?: ((session: Session, archived: boolean) => Promise<void>) | undefined;
  /**
   * The signed-in person's mute on this session's replies. Absent hides the
   * action (sub-agents, people without an inbox, servers without it).
   */
  repliesMute?: SessionRepliesMute | null | undefined;
  /**
   * This session's full access, when the viewer can see it on or give it.
   * Absent hides the shield and the menu action.
   */
  adminAccess?: SessionAdminAccessControl | null | undefined;
  /**
   * Opens this chat's usage limit (Agent tab > Usage). Absent hides the menu
   * item, for servers without usage limits.
   */
  onOpenUsageLimit?: ((() => void) | null) | undefined;
  /** The "Run on <machine>" control — a live component in production. */
  sandboxSlot?: ReactNode | undefined;
  /**
   * Replaces the static provider mark when the session runs on a subscription
   * (Codex, Claude, SuperGrok): the same mark, clickable for the account and
   * its usage. Absent for other payment rails.
   */
  accountSlot?: ReactNode | undefined;
  /** Compact session access state/menu, lazy-mounted by the route shell. */
  accessSlot?: ReactNode | undefined;
  /** Leading control (the mobile hamburger); absent on desktop. */
  leading?: ReactNode | undefined;
  /**
   * Model·effort·latency from the newest turn that durably emitted `turn.started`.
   * Historical — does not follow the composer next-turn picker. Falls back to
   * session creation defaults before any turn has admitted.
   */
  lastStartedModel?: string | undefined;
  lastStartedReasoningEffort?: IntelligenceEffort | undefined;
  lastStartedLatencyMode?: LatencyMode | undefined;
  /** Billing rail: subscription account chip, or the mark for makers without a logo. */
  billingClass?: BillingClass | undefined;
  /** Product model label (e.g. GPT-5.6 Luna). */
  modelLabel?: string | undefined;
  modelLogoUrl?: string | undefined;
  /**
   * True while last-started policy and/or model catalog are still resolving.
   * Avoids flashing session defaults (wrong provider) before admitted truth.
   */
  policyLoading?: boolean | undefined;
  /**
   * The account control is for the next message's model, on another provider
   * than the last run: the run's model words are left out beside it.
   */
  accountForNextModel?: boolean | undefined;
}) {
  const uiEvents = useUiEventTarget("document");
  const page = usePage();
  // A session the runtime could not start reads as stuck, not "Waiting on you",
  // and an archived chat reads as archived, never as its last run state.
  const displayStatus = sessionDisplayStatus({
    status,
    admissionBlock: session.admissionBlock,
    awaitingConnectionSince: session.awaitingConnectionSince,
    archived: session.archived,
    retention: session.retention,
  });
  const archived = displayStatus === "archived";
  // Archiving stops the chat's work, which also pauses it and settles its waits:
  // the header names the archive, not a pause or a wait.
  const waiting = archived ? null : sessionInputWait({ ...session, status });
  // "Waiting on <person>": an open question or approval, or the agent's own
  // set_waiting_on. Live status wins over an older projection.
  const waitingOnLabel = useWaitingOnLabel(
    session.workspaceId,
    displayStatus !== "idle" && displayStatus !== "requires_action" ? null : session.waitingOn,
  );
  const paused = !archived && sessionControlPaused(session);
  const startup = useSessionStartup({ ...session, status });
  const startupLabel = archived
    ? undefined
    : startup === "starting"
      ? "Starting"
      : startup === "delayed" || startup === "retrying"
        ? "Waiting to start"
        : undefined;
  const modelId = lastStartedModel?.trim() || session.model;
  // Without a catalog row (still loading, failed, or no longer listed) the
  // model id says which rail it is on, including Claude and SuperGrok
  // subscriptions, so their account control never goes missing.
  const resolvedBilling: BillingClass = billingClass ?? billingClassForMissingSelection(modelId);
  const resolvedModel = modelLabel?.trim() || modelDisplayName(modelId);
  const displayEffort: IntelligenceEffort = lastStartedReasoningEffort ?? session.reasoningEffort;
  const displayLatency: LatencyMode = lastStartedLatencyMode ?? session.latencyMode;
  // Subscription rails → clickable account chip, the same for every provider.
  // Other rails → static provider icon only (never invent a text
  // "Opengeni"/"BYOK" word). Don't key off `accountSlot != null`.
  const isSubscriptionRail = accountForNextModel || SUBSCRIPTION_RAILS.has(resolvedBilling);
  const policyBits = [
    resolvedModel,
    labelEffort(displayEffort),
    displayLatency === "fast"
      ? "Fast"
      : displayLatency === "ultrafast"
        ? "Ultrafast"
        : displayLatency === "priority"
          ? "Priority"
          : null,
  ].filter((bit): bit is string => Boolean(bit));
  const rename = useInlineRename(session, onRename);
  const pin = useSessionPinToggle(session, onPin);
  const context = useOptionalAppContext();
  // An archived chat is restored from its own notice, so it offers no
  // archive action, and only people who can control the chat archive it.
  const canArchive =
    Boolean(onArchive) &&
    session.parentSessionId === null &&
    !session.archived &&
    (context ? archiveActionLabel(context, session) !== null : true);
  const neverArchived = context !== null && neverArchivedAutomatically(context, session);
  // An archived chat cannot be pinned.
  const canPin = !session.archived;
  const [grantAdminOpen, setGrantAdminOpen] = useState(false);
  const shareLinksFeature = useSessionUiFeature("shareLinks");
  const calm = useSessionUiFeature("workbench");
  // Side by side with other panes: the header ends with close and moves its
  // pane when dragged. Share and the panel wait in "…", so every pane's
  // header shows the same few controls.
  const pane = usePaneChrome();
  // Only the person who started a top-level chat can share it; the server
  // decides whether links are on at all and says so in the dialog.
  const canShare =
    shareLinksFeature &&
    context !== null &&
    session.parentSessionId === null &&
    session.createdBy?.kind === "subject" &&
    session.createdBy.subjectId === context.accessContext.subjectId;
  const [shareOpen, setShareOpen] = useState(false);
  const [sharePopoverOpen, setSharePopoverOpen] = useState(false);
  const canEditProfile = Boolean(onUpdateProfile);
  const [profileOpen, setProfileOpen] = useState(false);
  // Menu actions that move focus (rename input, find field) run after the menu
  // has closed, so its focus restoration cannot steal focus back to the trigger.
  const afterMenuClose = useRef<(() => void) | null>(null);
  const runAfterMenuClose = (event: Event) => {
    const action = afterMenuClose.current;
    if (!action) return;
    afterMenuClose.current = null;
    event.preventDefault();
    action();
  };
  const chatOps = useChatOperations();
  const neverArchive = chatOps.neverArchive?.(session) ?? null;
  const findKeys = useActionShortcut("chat.find");
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const pinKeys = useActionShortcut("chat.pin");
  const renameKeys = useActionShortcut("chat.rename");
  const archiveKeys = useActionShortcut("chat.archive");
  const panelKeys = useActionShortcut("view.workspacePanel");
  const hasCrumb =
    Boolean(session.parentSessionId) || ancestors.length > 0 || Boolean(lineageError);
  // On phones the breadcrumb line gives way to a back icon in the title row,
  // whenever there is somewhere to go back to.
  const hasBack =
    sessionBackTarget({
      parentSessionId: session.parentSessionId,
      ancestors,
      loading: lineageLoading,
      error: lineageError,
    }) !== null;
  // A chat with an agent names it beside the title; the agent's icon is on the chip.
  const agentRef = sessionAgentRef(session);
  const { info: agent, loading: agentLoading } = useSessionAgentState(
    session.workspaceId,
    agentRef,
  );
  // Where it started, when not here: "Started in Slack by Kari".
  const sourceLine = sessionAgentSourceLine(session);
  const hasSubline = !hasCrumb && sourceLine !== null;
  // A full-window layer (the workspace panel on a phone or tablet, a maximized
  // panel, a full-window artifact) is drawn over this header: under it, the
  // header takes no tap or focus, like the rest of the chat.
  const coveredByWindowLayer = useWindowLayerIsOpen();
  const accessOn = adminAccess ? activeSessionAccess(adminAccess.state) !== null : false;
  const overflow = useSessionHeaderOverflow({
    present: SESSION_HEADER_PARTS.filter((part) => {
      if (calm && (CALM_HEADER_MENU_PARTS.has(part) || CALM_HEADER_PINNED_PARTS.has(part))) {
        return false;
      }
      switch (part) {
        case "back":
          return hasBack;
        case "panel":
          return Boolean(onToggleInspector);
        case "access":
          return Boolean(accessSlot);
        case "fullAccess":
          return accessOn;
        case "automations":
          return Boolean(onOpenAutomations);
        case "machine":
          return Boolean(sandboxSlot);
        case "site":
          return sessionSiteOrigin(session) !== null;
        case "agent":
          return agent !== null;
        case "accessKey":
          return keyAuthRequired;
        case "neverArchive":
          return neverArchived;
        default:
          return true;
      }
    }),
    contentKey: sessionDisplayTitle(session),
    resetKey: session.id,
    frozen: rename.editing,
  });
  // In the "…" menu instead of the row (see SESSION_HEADER_PARTS).
  const inMenu = (part: SessionHeaderPart) =>
    calm
      ? CALM_HEADER_MENU_PARTS.has(part) ||
        (pane !== null && part === "panel") ||
        (!CALM_HEADER_PINNED_PARTS.has(part) && overflow.collapsed.has(part))
      : overflow.collapsed.has(part);
  const part = overflow.partRef;
  const backInRow = hasBack && !inMenu("back");
  // Who can see the chat, the panel button and "…" don't fit beside the
  // navigation button below 13rem (a 320px phone at 200% zoom): there the
  // first two move into "…", so nothing lies over the title and every
  // control stays on screen. A subscription chat's account control can't go
  // into a menu, so it stays.
  const tiny = useTinyViewport(calm);
  // "Rename" from the ⌘K menu or the desktop menu bar edits this title.
  const startRenaming = rename.startEditing;
  useEffect(() => {
    const start = () => startRenaming();
    uiEvents.addEventListener(RENAME_CURRENT_CHAT_EVENT, start);
    return () => uiEvents.removeEventListener(RENAME_CURRENT_CHAT_EVENT, start);
  }, [uiEvents, startRenaming]);
  const providerControl = isSubscriptionRail ? (
    (accountSlot ?? (
      <BillingClassMark
        billingClass={resolvedBilling}
        className="size-3.5 shrink-0 text-og-fg-muted"
        aria-label=""
      />
    ))
  ) : (
    // The model maker's logo; the payment rail only when the maker has none.
    <ModelMark
      model={{ id: modelId, logoUrl: modelLogoUrl }}
      className="size-3.5 text-og-fg-muted"
      fallback={<BillingClassMark billingClass={resolvedBilling} className="size-3.5 shrink-0" />}
    />
  );
  return (
    // An elevated band, not just canvas-with-a-hairline: reading as a real top
    // bar was the light-theme fix — a near-white header on a near-white canvas
    // needs its own surface + a crisp divider to look intentional (and it lifts
    // the dark bar a touch above the canvas too).
    <header
      data-window-drag={pane ? undefined : ""}
      data-titlebar
      {...paneDragProps(pane, !rename.editing)}
      aria-hidden={coveredByWindowLayer || undefined}
      {...inertProps(coveredByWindowLayer)}
      className="@container/titlebar isolate flex min-h-14 min-w-0 shrink-0 items-center gap-1 border-b border-og-border bg-og-canvas/80 pb-1 pl-[max(clamp(0.5rem,2.5vw,1.25rem),env(safe-area-inset-left))] pr-[max(clamp(0.5rem,2.5vw,1.25rem),env(safe-area-inset-right))] pt-[max(0.375rem,env(safe-area-inset-top))] backdrop-blur supports-[backdrop-filter]:bg-og-canvas/65"
    >
      {leading}
      {/* Every chat's header is one row of the same height. A child chat's
          way back is a small line above its title; on phones, where that
          line is too small to tap, it is one back icon that opens the title
          row. The title keeps a readable width: when the row is too narrow,
          the least important parts move into the "…" menu, and the back icon
          follows them only when even the title's minimum doesn't fit
          (SESSION_HEADER_PARTS). */}
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <SessionAncestryBreadcrumb
          workspaceId={session.workspaceId}
          parentSessionId={session.parentSessionId}
          ancestors={ancestors}
          loading={lineageLoading}
          error={lineageError}
          hideOnPhones
        />
        <div
          ref={overflow.rowRef}
          data-session-title-row=""
          className={cn(
            "flex min-w-0 items-center gap-1",
            (hasCrumb || hasSubline) && "h-7",
            // Phones have no breadcrumb line: the way back is in the row or "…".
            hasBack && "max-sm:h-auto",
          )}
        >
          {backInRow ? (
            <span ref={part("back")} className="flex shrink-0 sm:hidden">
              <SessionBackButton
                workspaceId={session.workspaceId}
                parentSessionId={session.parentSessionId}
                ancestors={ancestors}
                loading={lineageLoading}
                error={lineageError}
              />
            </span>
          ) : null}
          <div
            ref={overflow.titleRef}
            className={cn(
              "flex min-w-0 items-center gap-1.5",
              // The title gives way first, down to a few words; the quiet
              // items beside it shrink only after that. A 320px phone keeps
              // the title, both items and the panel button in one row.
              // An agent chat on a subscription has one more control at the
              // top right, so on a phone its title may give way further:
              // every control keeps its whole touch target, whether the
              // agent's place shows the agent, its loading or "unavailable".
              // A child chat's back icon on a phone takes 44px of the row, so
              // its title may go down to the back icon's floor (40px).
              calm &&
                ((agent || agentRef) && isSubscriptionRail
                  ? "min-w-4 shrink-[100] sm:min-w-20"
                  : backInRow
                    ? "min-w-10 shrink-[100] sm:min-w-20"
                    : "min-w-16 shrink-[100] max-[13rem]:min-w-0 sm:min-w-20"),
              rename.editing && "flex-1",
            )}
          >
            {/* A chat's own avatar travels with its title; an agent's is on its chip. */}
            {session.avatar && !agent ? (
              <button
                type="button"
                aria-label="Edit profile"
                title="Edit profile"
                disabled={!canEditProfile}
                onClick={() => setProfileOpen(true)}
                className="-mr-0.5 flex shrink-0 items-center justify-center rounded-[6px] outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 enabled:hover:opacity-85 pointer-coarse:size-11"
              >
                <SessionAvatar
                  avatar={session.avatar}
                  name={sessionDisplayTitle(session)}
                  workspaceId={session.workspaceId}
                  seed={session.id}
                  size="sm"
                />
              </button>
            ) : null}
            <SessionTitleEditor
              session={session}
              rename={rename}
              onCopyLink={() => void chatOps.copyLink(session)}
            />
          </div>
          {/* Below lg (or when the full badge has no room) the lifecycle is a
              dot beside the title. The calm header shows no state at all. */}
          {calm ? null : (
            <CompactSessionStatus
              paused={paused}
              waiting={Boolean(waiting) || waitingOnLabel !== null}
              waitingLabel={waitingOnLabel}
              status={displayStatus}
              label={startupLabel}
              always={inMenu("status")}
            />
          )}
          {accessSlot && !inMenu("access") ? (
            <span
              ref={part("access")}
              className={cn("flex shrink-0 items-center", calm && "max-[13rem]:hidden")}
            >
              {accessSlot}
            </span>
          ) : null}
          {adminAccess && accessOn && !inMenu("fullAccess") ? (
            <span ref={part("fullAccess")} className="flex shrink-0 items-center">
              <SessionAdminAccessIndicator
                control={adminAccess}
                onChangeTimeLimit={() => setGrantAdminOpen(true)}
              />
            </span>
          ) : null}
          {sessionSiteOrigin(session) && !inMenu("site") ? (
            <span ref={part("site")} className="flex shrink-0 items-center">
              <SiteOriginLink session={session} touchTarget />
            </span>
          ) : null}
          {agent && !inMenu("agent") ? (
            <span
              ref={part("agent")}
              // The title gives way first; the agent shortens only once it is
              // at its least, and never below its avatar's touch target.
              className={cn(
                "flex items-center",
                calm ? "min-w-7 shrink-[0.01] pointer-coarse:min-w-11" : "min-w-0 shrink-0",
              )}
            >
              <SessionAgentChip agent={agent} workspaceId={session.workspaceId} quiet={calm} />
            </span>
          ) : null}
          {calm && agentRef && !agent && agentLoading ? (
            // The agent's place while its name loads, never the model first.
            <span
              data-session-agent-loading=""
              role="status"
              className={TITLE_ITEM_CLASS}
              aria-busy="true"
              aria-label="Loading agent"
            >
              <Skeleton className="size-4 shrink-0 rounded-full" />
              <Skeleton className={cn(TITLE_ITEM_LABEL_CLASS, "h-3 w-20")} />
            </span>
          ) : null}
          {calm && agentRef && !agent && !agentLoading ? (
            // An agent chat whose agent can't be read (deleted, or out of
            // reach) still runs on that agent: say so, never offer the model.
            <span
              data-session-agent-unavailable=""
              role="img"
              aria-label="Agent unavailable"
              title="Agent unavailable"
              className={TITLE_ITEM_CLASS}
            >
              <BotIcon className="size-3.5 shrink-0" aria-hidden />
              <span className={TITLE_ITEM_LABEL_CLASS}>Agent unavailable</span>
            </span>
          ) : null}
          {onOpenAutomations && !inMenu("automations") ? (
            // The first to give way: its words shorten to its icon before
            // anything moves into the menu. The weight is high enough that
            // the title keeps every pixel until then (a sliver would already
            // truncate it).
            <span
              ref={part("automations")}
              className="flex min-w-6 shrink-[100000] items-center pointer-coarse:min-w-11"
            >
              <AutomationWaitChip session={session} onOpen={onOpenAutomations} />
            </span>
          ) : null}
          {/* With no room for it, the "…" menu's check mark says the same. */}
          {neverArchived && !inMenu("neverArchive") ? (
            <span
              ref={part("neverArchive")}
              data-session-never-archive=""
              role="img"
              aria-label="Never archived automatically"
              title="Never archived automatically"
              className="flex shrink-0 items-center text-og-fg-subtle"
            >
              <ArchiveXIcon className="size-3.5" aria-hidden />
            </span>
          ) : null}
        </div>
        {hasSubline ? (
          <p
            data-session-source=""
            className="min-w-0 truncate text-og-2xs leading-4 text-og-fg-muted"
            title={sourceLine ?? undefined}
          >
            {sourceLine}
          </p>
        ) : null}
      </div>
      {/* Above the title column, within the header's own layer (`isolate`):
          when even the title's minimum and the pinned controls can't fit (a
          phone at 200% zoom), the title row runs under this cluster, and "…"
          (with the way back) stays tappable. */}
      <div
        ref={overflow.clusterRef}
        className="relative z-10 flex shrink-0 items-center gap-0.5 lg:gap-2"
      >
        {/* Provider + model · effort · speed stay one cluster on the action side.
            The calm header shows it only for a subscription chat, at every
            width (just the account control on a phone): its account control
            opens what is left on each subscription account. A chat on
            Opengeni credits or a key shows nothing here; the composer names
            its model. */}
        {(calm && !isSubscriptionRail) || inMenu("model") ? null : (
          <div
            ref={part("model")}
            data-session-header-account={calm ? "" : undefined}
            className={cn(
              "max-w-[18rem] items-center gap-1.5 text-og-2xs leading-4 text-og-fg-muted xl:max-w-[22rem]",
              calm ? "flex min-w-0" : "hidden overflow-hidden lg:flex",
            )}
          >
            {policyLoading ? (
              <span
                className="inline-flex items-center gap-1.5"
                aria-busy="true"
                aria-label="Loading model"
              >
                <Skeleton className="h-6 w-11 shrink-0 rounded-full" />
                <Skeleton
                  className={cn("h-3 w-36", calm && "hidden @min-[40rem]/titlebar:block")}
                />
              </span>
            ) : (
              <span
                className={cn(
                  "inline-flex min-w-0 items-center gap-1.5 font-medium text-og-fg-muted",
                  !calm && "truncate",
                )}
              >
                {providerControl}
                {/* The words only where the header itself has room (a chat
                    beside another narrows it): the title keeps its space. */}
                {accountForNextModel ? null : (
                  <span
                    className={cn(
                      "min-w-0 truncate font-normal",
                      calm && "hidden @min-[40rem]/titlebar:block",
                    )}
                  >
                    {policyBits.map((bit, index) => (
                      <span key={bit}>
                        {index > 0 ? " · " : null}
                        {bit}
                      </span>
                    ))}
                  </span>
                )}
              </span>
            )}
          </div>
        )}
        {/* Below lg, machine and find live in the "…" menu; pin is always there. */}
        {sandboxSlot && !inMenu("machine") ? (
          <span ref={part("machine")} className="hidden items-center lg:flex">
            {sandboxSlot}
          </span>
        ) : null}
        {inMenu("find") ? null : (
          <Button
            ref={part("find")}
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => requestConversationFind(uiEvents)}
            aria-label="Find in conversation"
            data-conversation-find-trigger=""
            title="Find in conversation (Ctrl/Cmd+F)"
            className="hidden pointer-coarse:size-11 lg:inline-flex"
          >
            <SearchIcon className="size-4" />
          </Button>
        )}
        <span className="sr-only" aria-live="polite" aria-atomic="true">
          {pin.announcement}
        </span>
        {inMenu("status") ? null : (
          <div ref={part("status")} className="hidden items-center gap-2 lg:flex">
            <ConnectionPill state={connectionState} />
            {/* Admission vs lifecycle are different axes, but showing both when
                control is Active (Running + Active) is redundant noise. When
                paused, admission is the headline — hide lifecycle so we don't
                imply the session is still "Running"/"Idle" under a pause gate. */}
            {!paused ? (
              waitingOnLabel ? (
                <StatusPill
                  className="max-w-56 border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting"
                  data-session-waiting-on=""
                  title={
                    session.waitingOn?.reason
                      ? `${waitingOnLabel}: ${session.waitingOn.reason}`
                      : waitingOnLabel
                  }
                >
                  <span className="truncate">{waitingOnLabel}</span>
                </StatusPill>
              ) : waiting ? (
                <StatusPill
                  className="border-og-border bg-og-surface-1 text-og-fg-muted"
                  data-session-wait-badge=""
                >
                  Waiting
                </StatusPill>
              ) : (
                <SessionStatusBadge status={displayStatus} label={startupLabel} />
              )
            ) : (
              <WorkstreamControlIndicator session={session} />
            )}
          </div>
        )}
        {calm ? null : (
          <span className={cn("sr-only", !inMenu("status") && "lg:hidden")}>
            Connection {connectionState}.
          </span>
        )}
        {keyAuthRequired && !inMenu("accessKey") ? (
          <Button
            ref={part("accessKey")}
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onForgetAccessKey}
            aria-label="Clear access key"
            className="pointer-coarse:size-11"
          >
            <KeyRoundIcon className="size-4" />
          </Button>
        ) : null}
        {calm && !pane ? (
          // The chat's link, behind one quiet icon; phones keep it in "…". Who
          // can see the chat is beside the title.
          <Popover.Root open={sharePopoverOpen} onOpenChange={setSharePopoverOpen}>
            <Popover.Trigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Share"
                title="Share"
                data-session-share-trigger=""
                className="hidden pointer-coarse:size-11 sm:inline-flex"
              >
                <ShareIcon className="size-4" />
              </Button>
            </Popover.Trigger>
            <SharePopoverPortal>
              <Popover.Content
                side="bottom"
                align="end"
                sideOffset={6}
                collisionPadding={12}
                aria-label="Share"
                data-session-share-panel=""
                className={cn(MENU_SURFACE_CLASS, "z-50 w-72 outline-hidden")}
                onCloseAutoFocus={runAfterMenuClose}
              >
                <button
                  type="button"
                  className={MENU_BUTTON_CLASS}
                  aria-keyshortcuts={copyLinkKeys?.ariaKeys}
                  onClick={() => {
                    setSharePopoverOpen(false);
                    void chatOps.copyLink(session);
                  }}
                >
                  <LinkIcon />
                  Copy link
                  {copyLinkKeys ? (
                    <span
                      aria-hidden
                      className={cn(MENU_META_CLASS, "tracking-widest pointer-coarse:hidden")}
                    >
                      {copyLinkKeys.label}
                    </span>
                  ) : null}
                </button>
                {canShare ? (
                  <button
                    type="button"
                    className={MENU_BUTTON_CLASS}
                    onClick={() => {
                      afterMenuClose.current = () => setShareOpen(true);
                      setSharePopoverOpen(false);
                    }}
                  >
                    <Share2Icon />
                    Share link…
                  </button>
                ) : null}
              </Popover.Content>
            </SharePopoverPortal>
          </Popover.Root>
        ) : null}
        {onToggleInspector && !inMenu("panel") ? (
          <Button
            ref={part("panel")}
            type="button"
            variant={inspectorOpen ? "secondary" : "ghost"}
            size="icon-sm"
            onClick={onToggleInspector}
            aria-label={inspectorOpen ? "Hide workspace" : "Open workspace"}
            aria-description={inspectorHint && !inspectorOpen ? "Something new" : undefined}
            aria-keyshortcuts={panelKeys?.ariaKeys}
            title={
              (inspectorOpen ? "Hide workspace" : "Open workspace") +
              (panelKeys ? ` (${panelKeys.label})` : "")
            }
            className={cn("relative pointer-coarse:size-11", calm && "max-[13rem]:hidden")}
            data-inspector-hint={inspectorHint && !inspectorOpen ? "" : undefined}
          >
            {inspectorOpen ? (
              <PanelRightCloseIcon className="size-4" />
            ) : (
              <PanelRightOpenIcon className="size-4" />
            )}
            {inspectorHint && !inspectorOpen ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-1.5 rounded-full bg-og-accent shadow-[0_0_0_2px_var(--og-color-bg)] motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:fade-in-0"
              />
            ) : null}
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="More session actions"
              title="More"
              className="pointer-coarse:size-11"
            >
              <MoreHorizontalIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72" onCloseAutoFocus={runAfterMenuClose}>
            {hasBack && inMenu("back") ? (
              <SessionBackMenuItem
                workspaceId={session.workspaceId}
                parentSessionId={session.parentSessionId}
                ancestors={ancestors}
                loading={lineageLoading}
                error={lineageError}
              />
            ) : null}
            {onToggleInspector && (inMenu("panel") || tiny) ? (
              <DropdownMenuItem
                aria-keyshortcuts={panelKeys?.ariaKeys}
                onSelect={() => {
                  afterMenuClose.current = onToggleInspector;
                }}
              >
                {inspectorOpen ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
                {inspectorOpen ? "Hide workspace" : "Open workspace"}
                {panelKeys ? <DropdownMenuShortcut>{panelKeys.label}</DropdownMenuShortcut> : null}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              className={inMenu("find") ? undefined : "lg:hidden"}
              aria-keyshortcuts={findKeys?.ariaKeys}
              onSelect={() => {
                afterMenuClose.current = () => requestConversationFind(uiEvents);
              }}
            >
              <SearchIcon />
              Find
              {findKeys ? <DropdownMenuShortcut>{findKeys.label}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              aria-keyshortcuts={renameKeys?.ariaKeys}
              onSelect={() => {
                afterMenuClose.current = rename.startEditing;
              }}
            >
              <PencilIcon />
              Rename
              {renameKeys ? <DropdownMenuShortcut>{renameKeys.label}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
            {canEditProfile ? (
              <DropdownMenuItem
                onSelect={() => {
                  afterMenuClose.current = () => setProfileOpen(true);
                }}
              >
                <UserRoundPenIcon />
                Edit profile…
              </DropdownMenuItem>
            ) : null}
            {onMakeAgent && !agent ? (
              <DropdownMenuItem
                onSelect={() => {
                  afterMenuClose.current = onMakeAgent;
                }}
              >
                <BotIcon />
                Make this an agent
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              className={calm && !pane ? "sm:hidden" : undefined}
              aria-keyshortcuts={copyLinkKeys?.ariaKeys}
              onSelect={() => void chatOps.copyLink(session)}
            >
              <LinkIcon />
              Copy link
              {copyLinkKeys ? (
                <DropdownMenuShortcut>{copyLinkKeys.label}</DropdownMenuShortcut>
              ) : null}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyTitle(sessionDisplayTitle(session))}>
              <CopyIcon />
              Copy title
            </DropdownMenuItem>
            {canShare ? (
              <DropdownMenuItem
                className={calm && !pane ? "sm:hidden" : undefined}
                onSelect={() => {
                  afterMenuClose.current = () => setShareOpen(true);
                }}
              >
                <Share2Icon />
                Share…
              </DropdownMenuItem>
            ) : null}
            {canPin ? (
              <DropdownMenuItem
                aria-keyshortcuts={pinKeys?.ariaKeys}
                disabled={pin.busy}
                onSelect={() => pin.toggle()}
              >
                <PinIcon className={session.pinned ? "fill-current" : undefined} />
                {session.pinned ? "Unpin" : "Pin"}
                {pinKeys ? <DropdownMenuShortcut>{pinKeys.label}</DropdownMenuShortcut> : null}
              </DropdownMenuItem>
            ) : null}
            {currentPhoneAppPlatform() ? (
              <DropdownMenuItem
                onSelect={() => {
                  page.assign(openInAppUrl(page.href()));
                }}
              >
                <SmartphoneIcon />
                Open in app
              </DropdownMenuItem>
            ) : null}
            {sandboxSlot && !calm ? (
              <div
                className={cn(
                  "flex min-h-9 items-center px-2 empty:hidden",
                  !inMenu("machine") && "lg:hidden",
                )}
              >
                {sandboxSlot}
              </div>
            ) : null}
            {/* Parts with no room in the header row (SESSION_HEADER_PARTS). */}
            {accessSlot && (inMenu("access") || tiny) ? (
              <MenuControlRow
                data-session-menu-access=""
                className="justify-between text-og-fg-muted"
              >
                Access
                {accessSlot}
              </MenuControlRow>
            ) : null}
            {onOpenAutomations && inMenu("automations") ? (
              <AutomationWaitMenuItem
                session={session}
                onOpen={() => {
                  afterMenuClose.current = onOpenAutomations;
                }}
              />
            ) : null}
            {inMenu("site") ? <SiteOriginMenuItem session={session} /> : null}
            {agent && inMenu("agent") ? (
              <div className="flex min-h-9 min-w-0 items-center px-1.5">
                <SessionAgentChip agent={agent} workspaceId={session.workspaceId} />
              </div>
            ) : null}
            {keyAuthRequired && inMenu("accessKey") ? (
              <DropdownMenuItem onSelect={onForgetAccessKey}>
                <KeyRoundIcon />
                Clear access key
              </DropdownMenuItem>
            ) : null}
            {repliesMute ? (
              <DropdownMenuItem disabled={repliesMute.busy} onSelect={() => repliesMute.toggle()}>
                {repliesMute.muted ? <BellIcon /> : <BellOffIcon />}
                {repliesMuteLabel(repliesMute)}
              </DropdownMenuItem>
            ) : null}
            {onOpenUsageLimit ? (
              <DropdownMenuItem
                onSelect={() => {
                  afterMenuClose.current = onOpenUsageLimit;
                }}
              >
                <GaugeIcon />
                Usage limit
              </DropdownMenuItem>
            ) : null}
            {adminAccess && accessOn && inMenu("fullAccess") ? (
              <>
                <DropdownMenuSeparator />
                <SessionAdminAccessMenuItems
                  control={adminAccess}
                  onChangeTimeLimit={() => setGrantAdminOpen(true)}
                  runAfterClose={(action) => {
                    afterMenuClose.current = action;
                  }}
                />
              </>
            ) : adminAccess && accessOn && adminAccess.state.canRevoke ? (
              <DropdownMenuItem disabled={adminAccess.busy} onSelect={() => adminAccess.revoke()}>
                <ShieldOffIcon />
                Turn off full access
              </DropdownMenuItem>
            ) : adminAccess && !accessOn && adminAccess.state.canGrant ? (
              <DropdownMenuItem
                disabled={adminAccess.busy}
                onSelect={() => {
                  afterMenuClose.current = () => setGrantAdminOpen(true);
                }}
              >
                <ShieldCheckIcon />
                Give full access…
              </DropdownMenuItem>
            ) : null}
            {canArchive || neverArchive !== null ? <DropdownMenuSeparator /> : null}
            {canArchive ? (
              <DropdownMenuItem
                aria-keyshortcuts={archiveKeys?.ariaKeys}
                onSelect={() => void onArchive?.(session, true)}
              >
                <ArchiveIcon />
                Archive
                {archiveKeys ? (
                  <DropdownMenuShortcut>{archiveKeys.label}</DropdownMenuShortcut>
                ) : null}
              </DropdownMenuItem>
            ) : null}
            {neverArchive !== null ? (
              <DropdownMenuCheckboxItem
                checked={neverArchive}
                onCheckedChange={(next) => void chatOps.setNeverArchive?.(session, next === true)}
              >
                <ArchiveXIcon />
                {NEVER_ARCHIVE_LABEL}
              </DropdownMenuCheckboxItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {pane ? <PaneCloseButton onClose={pane.close} /> : null}
        {canShare && context ? (
          <ShareChatDialog
            client={context.client}
            workspaceId={session.workspaceId}
            sessionId={session.id}
            open={shareOpen}
            onOpenChange={setShareOpen}
          />
        ) : null}
        {onUpdateProfile && profileOpen ? (
          <SessionProfileEditorDialog
            session={session}
            update={onUpdateProfile}
            open={profileOpen}
            onOpenChange={setProfileOpen}
          />
        ) : null}
        {adminAccess ? (
          <GrantSessionAdminAccessDialog
            control={adminAccess}
            open={grantAdminOpen}
            onOpenChange={setGrantAdminOpen}
          />
        ) : null}
      </div>
    </header>
  );
}

/**
 * The automations that post into this chat: what they wait for in a few
 * words, every wait on hover, and their settings on click. A paused or
 * finished automation still links to its settings, marked inactive. Narrow
 * headers keep only the icon; its name always carries the whole wait.
 */
function AutomationWaitChip({ session, onOpen }: { session: Session; onOpen: () => void }) {
  const now = new Date();
  const wait = sessionAutomationWaitWords(t, session, { now });
  const lines = sessionAutomationWaitLines(t, session, { now });
  const kind = wait?.kind ?? "none";
  return (
    <HoverCard openDelay={150} closeDelay={80}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          onClick={onOpen}
          data-automation-wait={kind}
          aria-label={t("automations.wait.openPanel", {
            wait: wait?.label ?? t("automations.wait.none"),
          })}
          className="inline-flex min-w-0 max-w-60 items-center justify-center gap-1 rounded-full px-1.5 text-og-2xs text-og-fg-muted transition-colors hover:text-og-fg focus-visible:outline-2 focus-visible:outline-og-accent/55 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          <AutomationWaitIcon kind={kind} />
          <span className="hidden min-w-0 truncate sm:block @max-[34rem]/titlebar:hidden!">
            {wait?.short ?? t("sessionChrome.automation")}
          </span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        collisionPadding={8}
        className="w-auto min-w-56 max-w-[min(22rem,calc(100vw-16px))] p-3"
      >
        <div data-automation-wait-details="" className="grid min-w-0 gap-2.5">
          <p className="text-xs font-medium text-og-fg">{t("automations.wait.details.heading")}</p>
          <ul className="grid min-w-0 gap-1.5">
            {lines.map((line) => (
              <li
                key={line.text}
                className="flex min-w-0 items-start gap-2 text-xs leading-4 text-og-fg-muted"
              >
                <span className="flex size-4 shrink-0 items-center justify-center text-og-fg-subtle">
                  <AutomationWaitIcon kind={line.kind} />
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{line.text}</span>
              </li>
            ))}
          </ul>
          <p className="border-t border-og-border pt-2 text-og-2xs text-og-fg-subtle">
            {t("automations.wait.details.open")}
          </p>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

function AutomationWaitIcon({ kind }: { kind: "event" | "schedule" | "none" }) {
  return kind === "event" ? (
    <ZapIcon aria-hidden className="size-3 shrink-0" />
  ) : kind === "schedule" ? (
    <CalendarClockIcon aria-hidden className="size-3 shrink-0" />
  ) : (
    <ZapOffIcon aria-hidden className="size-3 shrink-0" />
  );
}

/** The automation chip as a "…" menu item, for a header with no room for it. */
function AutomationWaitMenuItem({ session, onOpen }: { session: Session; onOpen: () => void }) {
  const wait = sessionAutomationWaitWords(t, session, { now: new Date() });
  return (
    <DropdownMenuItem
      onSelect={onOpen}
      aria-label={t("automations.wait.openPanel", {
        wait: wait?.label ?? t("automations.wait.none"),
      })}
    >
      <AutomationWaitIcon kind={wait?.kind ?? "none"} />
      <span className="min-w-0 truncate">{wait?.short ?? t("sessionChrome.automation")}</span>
    </DropdownMenuItem>
  );
}

/**
 * Small-screen status: a dot beside the title, named for assistive tech.
 * `always` keeps it on wide screens too, when the full badge has no room.
 */
function CompactSessionStatus({
  paused,
  waiting,
  waitingLabel = null,
  status,
  label,
  always = false,
}: {
  paused: boolean;
  waiting: boolean;
  waitingLabel?: string | null | undefined;
  status: SessionDisplayStatus;
  label?: string | undefined;
  always?: boolean | undefined;
}) {
  const className = cn("inline-flex shrink-0 items-center", !always && "lg:hidden");
  if (paused) {
    return (
      <span data-compact-session-status="paused" title="Paused" className={className}>
        <PauseIcon aria-hidden className="size-2.5 shrink-0 fill-current text-og-status-waiting" />
        <span className="sr-only">Paused</span>
      </span>
    );
  }
  if (waiting) {
    return (
      <span
        data-compact-session-status="waiting"
        title={waitingLabel ?? "Waiting"}
        className={className}
      >
        <span aria-hidden className="size-2 rounded-full bg-og-status-waiting" />
        <span className="sr-only">{waitingLabel ?? "Waiting"}</span>
      </span>
    );
  }
  const name = label ?? SESSION_STATUS_META(t)[status].label;
  return (
    <span
      data-compact-session-status={status}
      data-status={status}
      title={name}
      className={className}
    >
      <StatusDot status={status} className="size-2" />
      <span className="sr-only">{name}</span>
    </span>
  );
}

/** Pause-only header chip (Active is not shown — lifecycle status covers “go”). */
function WorkstreamControlIndicator({ session }: { session: Session }) {
  const control = session.effectiveControl;
  if (control.state !== "paused" || session.status === "cancelled") {
    return null;
  }
  const blocker = control.primaryBlocker;
  const label =
    blocker?.kind === "workspace"
      ? "Workspace paused"
      : control.directState === "paused" || blocker?.sessionId === session.id
        ? "Paused here"
        : `Paused by ${blocker?.displayName ?? "parent"}`;
  return (
    <button
      type="button"
      aria-label={`${label}. Open workstream controls`}
      title={`${label} · open workstream controls`}
      onClick={() => {
        document.dispatchEvent(new Event(OPEN_WORKSTREAM_CONTROL_EVENT));
      }}
      className="inline-flex min-w-0 max-w-48 items-center gap-1.5 rounded-full border border-og-status-waiting/35 bg-og-status-waiting/10 px-2 py-0.5 text-xs font-medium text-og-fg hover:bg-og-status-waiting/15"
    >
      <PauseIcon className="size-3 shrink-0 fill-current text-og-status-waiting" />
      <span className="hidden truncate sm:inline">{label}</span>
      {control.additionalBlockerCount > 0 ? (
        <span className="hidden shrink-0 sm:inline">+{control.additionalBlockerCount}</span>
      ) : null}
    </button>
  );
}

/** Pin toggle shared by the desktop pin button and the phone "…" menu item. */
function useSessionPinToggle(
  session: Session,
  onPin: (session: Session, pinned: boolean) => Promise<Session | null>,
) {
  const [busy, setBusy] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const announcementSequence = useRef(0);
  const announce = useCallback((message: string) => {
    announcementSequence.current += 1;
    setAnnouncement(pinLiveAnnouncement(message, announcementSequence.current));
  }, []);
  const toggle = useCallback(() => {
    if (busy) return;
    const nextPinned = !session.pinned;
    setBusy(true);
    void onPin(session, nextPinned)
      .then((updated) => {
        announce(
          updated
            ? `Session ${nextPinned ? "pinned" : "unpinned"}.`
            : `Session was not ${nextPinned ? "pinned" : "unpinned"}.`,
        );
      })
      .catch(() => {
        announce(`Session was not ${nextPinned ? "pinned" : "unpinned"}.`);
      })
      .finally(() => setBusy(false));
  }, [announce, busy, onPin, session]);
  return { busy, toggle, announcement };
}

/**
 * The session header title — display by default, click the title (or the
 * hover pencil / "…" > Rename) to rename inline. Prefers the durable session.title
 * (agent- or user-set), falling back to the initial message / "Untitled
 * session" exactly like the rail list. Enter saves, Esc cancels, blur saves; an
 * empty/unchanged value is a no-op cancel. The live title (context.session)
 * flows in through the session.title_set SSE event the react useSession hook
 * applies, so cross-client renames and agent titling reflect here without a
 * reload. The shared `useInlineRename` hook keeps this behaviour identical to
 * the rail row's rename.
 */
export function SessionTitleEditor(props: {
  session: Session;
  rename: InlineRename;
  onCopyLink: () => void;
}) {
  const display = sessionDisplayTitle(props.session);
  const rename = props.rename;
  const afterMenuClose = useRef<(() => void) | null>(null);

  if (rename.editing) {
    return (
      // A calm in-place edit: same size and position as the display title, a
      // soft surface tint + hairline instead of a loud focus ring. The global
      // focus-ring rule is what painted the old blue box; opting out here keeps
      // the rename feeling like editing the text, not filling in a form field.
      <input
        ref={rename.inputRef}
        data-session-title-current={display}
        value={rename.draft}
        onChange={(event) => rename.setDraft(event.target.value)}
        onBlur={() => void rename.commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void rename.commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            rename.cancel();
          }
        }}
        maxLength={SESSION_TITLE_MAX_LENGTH}
        aria-label="Session title"
        dir="auto"
        className="-mx-1.5 w-full min-w-0 truncate rounded-og-md bg-og-surface-2/70 px-1.5 text-[15px] font-semibold leading-6 tracking-[-0.01em] outline-hidden ring-1 ring-og-border-strong focus:outline-hidden focus-visible:outline-hidden"
        style={{ outline: "none" }}
      />
    );
  }

  return (
    // With two chats side by side, the one not in use reads quieter.
    <div className="group/title flex min-w-0 items-center gap-0.5 transition-opacity group-data-[pane-unfocused]/pane:opacity-55">
      {/* Right-click (or long-press) the title to copy it or the chat's link. */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            onClick={rename.startEditing}
            title={`${display} · click to rename`}
            dir="auto"
            data-session-title-text=""
            className="min-w-0 shrink truncate rounded-og-sm text-left text-[15px] font-semibold leading-6 tracking-[-0.01em] text-og-fg hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-og-accent/40 pointer-coarse:min-h-11 pointer-coarse:px-2"
          >
            {display}
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="min-w-40"
          data-session-title-menu=""
          onCloseAutoFocus={(event) => {
            // Rename starts once the menu has handed focus back, so the
            // field keeps it.
            const action = afterMenuClose.current;
            if (!action) return;
            afterMenuClose.current = null;
            event.preventDefault();
            action();
          }}
        >
          <ContextMenuItem onSelect={() => void copyTitle(display)}>
            <CopyIcon className="size-4" />
            Copy title
          </ContextMenuItem>
          <ContextMenuItem onSelect={props.onCopyLink}>
            <LinkIcon className="size-4" />
            Copy link
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => {
              afterMenuClose.current = rename.startEditing;
            }}
          >
            <PencilIcon className="size-4" />
            Rename
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {/* The pencil earns its pixels only when relevant: hidden at rest and
          revealed on hover/focus. Touch screens rename by tapping the title
          (or "…" > Rename), so the title keeps the row's width. */}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        onClick={rename.startEditing}
        aria-label="Rename session"
        className="shrink-0 text-og-fg-subtle opacity-0 transition-opacity hover:text-og-fg focus-visible:opacity-100 group-hover/title:opacity-100 pointer-coarse:hidden"
      >
        <PencilIcon className="size-3" />
      </Button>
    </div>
  );
}
