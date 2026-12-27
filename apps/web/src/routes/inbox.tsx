// The Inbox: everything an agent waits on the person for (questions,
// approvals, goals paused on them) and what agents chose to tell them. It is a
// to-do surface, not an archive: an item leaves once it is answered, resolved,
// withdrawn or dismissed, and it always stays in its session's timeline.
// Where a person has decision cards, the Inbox is their stack of cards, and
// what isn't a card yet is one click away (`view=more`).
import {
  inboxUrgentNote,
  openGeniConsolePath,
  type BillingCreditNotification,
  type InboxEntry,
  type SessionHumanInputRequest,
  type SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import {
  accessNeededWording,
  approvalAccessMissing,
  settleToolReviewDraft,
  toolReviewDraftEdits,
} from "@opengeni/react/approval-review-model";
import { HumanInputForm, OpenGeniLinkProvider } from "@opengeni/react/session-ui";
import {
  notificationPlainText,
  parseNotificationText,
  secretAnswerRefusalText,
  type NotificationSpan,
} from "@opengeni/react/timeline-model";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  BellIcon,
  BellRingIcon,
  CheckIcon,
  ChevronRightIcon,
  InboxIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";

import { t } from "@opengeni/react/app/lib/console-text";
import { Button } from "@opengeni/react/ui/button";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { BackLink } from "@opengeni/react/ui/detail-page";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@opengeni/react/ui/dialog";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { Notice } from "@opengeni/react/ui/notice";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { Toolbar } from "@opengeni/react/ui/toolbar";
import { useAppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { apiErrorFacts, userErrorText, userFacingError } from "@opengeni/react/ui/api-error";
import { RetryButton } from "@opengeni/react/ui/retry-button";
import { secretSaveTargets } from "@opengeni/react/app/lib/secrets-ui";
import { DecisionDeck } from "@opengeni/react/app/components/decision-cards/deck";
import {
  hasInbox,
  inboxBesideCards,
  inboxInScope,
  inboxItemSessionId,
  inboxLinkAppPath,
  inboxRailBadge,
  inboxWorkspaces,
  useDecisionCards,
  useInbox,
  useInboxOfWorkspace,
} from "@opengeni/react/app/lib/inbox";
import {
  ElsewhereLine,
  InboxWorkspaceMenu,
} from "@opengeni/react/app/components/decision-cards/workspaces";
import {
  DecisionStackStore,
  entriesBesideCards,
  entriesInScope,
} from "@opengeni/react/decision-cards-model";
import { inboxEntryNeedsYou } from "@opengeni/sdk";
import { groupInboxNotes } from "@opengeni/react/app/lib/inbox-groups";
import {
  billingGroupNeedsYou,
  groupBillingNotices,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { cn } from "@opengeni/react/app/lib/utils";
import { BillingInboxRow, BillingInboxSection } from "../components/billing-inbox";
import { ALSO_IN_INBOX, AlsoInInbox } from "../components/inbox-also";
import { InboxApprovalRow } from "../components/inbox-approval-row";
import { InboxList, InboxRow, KindIcon } from "../components/inbox-row";
import { INBOX_SETTINGS_ANCHOR } from "../components/settings/inbox-settings-sections";

/** How a question ended when the answer just sent came too late. */
type SettledQuestion = "answered" | "closed";

const KIND_WORD: Record<InboxEntry["kind"], string> = {
  question: "Question",
  approval: "Approval",
  goal_paused: "Goal paused",
  notification: "",
  reply: "Reply",
};

function Spans({ spans }: { spans: NotificationSpan[] }) {
  // Spans are the positional pieces of one parsed message and never reorder,
  // so their index is their identity.
  return spans.map((span, index) => {
    if (span.kind === "bold") {
      return (
        // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
        <strong key={index} className="font-medium text-fg">
          {span.text}
        </strong>
      );
    }
    if (span.kind === "code") {
      return (
        <code
          // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
          key={index}
          className="rounded-[4px] bg-surface-2 px-1 py-px font-mono text-[0.8125rem] text-fg"
        >
          {span.text}
        </code>
      );
    }
    if (span.kind === "link") {
      return (
        <a
          // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
          key={index}
          href={span.href}
          target="_blank"
          rel="noreferrer"
          className="pointer-events-auto relative z-10 text-fg underline decoration-border-strong underline-offset-2 hover:decoration-fg"
        >
          {span.text}
        </a>
      );
    }
    // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
    return <span key={index}>{span.text}</span>;
  });
}

/** True when the message links somewhere: its two-line preview is text only. */
function hasInlineLink(body: string): boolean {
  return parseNotificationText(body).some((block) =>
    (block.kind === "paragraph" ? [block.spans] : block.items).some((spans) =>
      spans.some((span) => span.kind === "link"),
    ),
  );
}

/**
 * The inbox keeps a reply's first 600 characters (after its title line); the
 * whole reply is in its session. Counted in characters, as the database does.
 */
const REPLY_BODY_LIMIT = 600;

function replyIsCut(item: InboxEntry): boolean {
  return item.kind === "reply" && [...item.body].length >= REPLY_BODY_LIMIT;
}

/**
 * An agent's whole note or reply: its message (short paragraphs and bullets)
 * and the facts it chose to show, as a quiet two-column list. The row shows
 * two lines of it until the person asks for the rest. A `cut` reply ends in
 * "…": the rest is in its session, which the row opens.
 */
function NotificationContent({ item, cut = false }: { item: InboxEntry; cut?: boolean }) {
  const blocks = parseNotificationText(cut ? `${item.body.trimEnd()}…` : item.body);
  if (blocks.length === 0 && item.facts.length === 0) return null;
  return (
    <div className="mt-0.5 flex min-w-0 flex-col gap-2">
      {blocks.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5 text-sm leading-5 text-fg-muted break-words">
          {blocks.map((block, index) =>
            block.kind === "paragraph" ? (
              // oxlint-disable-next-line react/no-array-index-key -- positional block of one message
              <p key={index} className="m-0 whitespace-pre-line">
                <Spans spans={block.spans} />
              </p>
            ) : (
              // oxlint-disable-next-line react/no-array-index-key -- positional block of one message
              <ul key={index} className="m-0 flex list-none flex-col gap-0.5 p-0">
                {block.items.map((spans, bullet) => (
                  // oxlint-disable-next-line react/no-array-index-key -- positional bullet of one list
                  <li key={bullet} className="relative pl-3.5">
                    <span
                      aria-hidden="true"
                      className="absolute left-0.5 top-[9px] size-1 rounded-full bg-fg-subtle"
                    />
                    <Spans spans={spans} />
                  </li>
                ))}
              </ul>
            ),
          )}
        </div>
      ) : null}
      {item.facts.length > 0 ? (
        <dl className="m-0 grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-[0.8125rem] leading-5">
          {item.facts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-fg-subtle">{fact.label}</dt>
              <dd className="m-0 min-w-0 truncate tabular-nums text-fg">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

function isSnoozed(item: InboxEntry, now: number): boolean {
  return item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now;
}

/** Tomorrow at 08:00 local time. */
function tomorrowMorning(): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(8, 0, 0, 0);
  return date;
}

function snoozeLabel(until: string): string {
  const date = new Date(until);
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sameDay
    ? `Snoozed until ${time}`
    : `Snoozed until ${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}
function InboxSkeleton() {
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label="Loading your inbox">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex gap-3">
          <Skeleton className="size-8 shrink-0 rounded-[10px]" />
          <div className="flex flex-1 flex-col gap-2 pt-1">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

export type InboxSearch = {
  /** A decision card to bring on screen. */
  card?: string;
  /** What waits beside the decision cards. */
  view?: "more";
};

export function InboxRoute({ workspaceId, card, view }: InboxSearch & { workspaceId: string }) {
  const { stack, store } = useDecisionCards(DecisionStackStore);
  const cards = store !== null && stack?.enabled === true;
  const { pick } = useInboxOfWorkspace(workspaceId, { page: true });
  return cards && view !== "more" ? (
    <CardsInbox workspaceId={workspaceId} store={store} askedCardId={card} onPick={pick} />
  ) : (
    <RowsInbox
      workspaceId={workspaceId}
      besideCards={cards ? stack : null}
      onPick={pick}
      onAll={() => store?.only(null)}
    />
  );
}

function CardsInbox(props: {
  workspaceId: string;
  store: NonNullable<ReturnType<typeof useDecisionCards>["store"]>;
  askedCardId: string | undefined;
  onPick: (workspaceId: string | null) => void;
}) {
  const { workspaceId } = props;
  const { accessContext, workspaces } = useAppContext();
  const inbox = useInbox({ pollMs: 10_000, workspaceId });
  const { stack } = useDecisionCards();
  // What isn't a card follows the same choice of workspace as the cards.
  const beside = inbox.data && inboxBesideCards(inbox.data, stack);
  const data = beside && inboxInScope(beside, stack);
  const showPurchasePrompts = useShowPurchasePrompts();
  const navigate = useNavigate();
  const needsYou = (group: BillingNoticeGroup) =>
    billingGroupNeedsYou(group, { showPurchasePrompts, workspaces });
  const { count, updates } = inboxRailBadge(data, needsYou);
  // A note that can't wait is told wherever it is from.
  const urgent = beside && inboxUrgentNote(beside.items);
  const away = urgent && !data?.items.includes(urgent) ? urgent.workspaceId : null;
  return (
    <DecisionDeck
      store={props.store}
      subjectId={accessContext.subjectId}
      askedCardId={props.askedCardId}
      onAsked={() =>
        void navigate({
          to: "/workspaces/$workspaceId/inbox",
          params: { workspaceId },
          search: {},
          replace: true,
        })
      }
      actions={<InboxSettingsButton workspaceId={workspaceId} />}
      above={
        <MoreInInbox
          workspaceId={workspaceId}
          count={count}
          updates={updates}
          urgent={urgent?.title ?? null}
          from={away && (workspaces.find((each) => each.id === away)?.name ?? null)}
          onOpen={away ? () => props.store.only(away) : undefined}
        />
      }
      scope={{
        workspaces: inboxWorkspaces(workspaceId, workspaces, beside?.items ?? []),
        elsewhere: inboxRailBadge(beside, needsYou).count - count,
        onPick: props.onPick,
      }}
      moreWaiting={count > 0}
      also={
        data && data.items.length + (data.billingNotifications?.length ?? 0) > 0 ? (
          <AlsoInInbox workspaceId={workspaceId} />
        ) : null
      }
    />
  );
}

/** What waits or is new outside the stack; nothing shows when there is none. */
function MoreInInbox(props: {
  workspaceId: string;
  count: number;
  updates: number;
  /** An unread note that can't wait: its title stands here instead of "New updates". */
  urgent: string | null;
  /** The note's workspace, when the page shows another. */
  from: string | null;
  /** Before the way there is taken. */
  onOpen: (() => void) | undefined;
}) {
  const { count, from, updates, urgent } = props;
  if (count === 0 && updates === 0 && !urgent) return null;
  const more =
    count === 0 ? null : count === 1 ? "1 more thing needs you" : `${count} more things need you`;
  const Bell = urgent ? BellRingIcon : BellIcon;
  return (
    <Link
      to="/workspaces/$workspaceId/inbox"
      params={{ workspaceId: props.workspaceId }}
      search={{ view: "more" }}
      onClick={props.onOpen}
      className={cn(
        "mb-2.5 flex min-h-11 items-center gap-2.5 rounded-[14px] bg-surface-2 px-3.5 py-2 text-[14px] leading-[19px] no-underline transition-colors duration-[120ms] hover:bg-surface-3",
        urgent || count > 0 ? "font-medium text-fg" : "text-fg-muted",
      )}
    >
      <Bell aria-hidden="true" className={cn("size-4 shrink-0", urgent && "text-status-waiting")} />
      <span className="min-w-0 flex-1">
        {from ? (
          <span className="block truncate text-[12px] leading-4 text-fg-muted">{from}</span>
        ) : null}
        <span className="line-clamp-2 break-words">{urgent ?? more ?? "New updates"}</span>
        {urgent && more ? (
          <span className="block text-[13px] leading-[18px] font-normal text-fg-muted">{more}</span>
        ) : null}
      </span>
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
    </Link>
  );
}

function InboxSettingsButton({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label="Inbox settings"
      title="Inbox settings"
      onClick={() =>
        void navigate({
          to: "/workspaces/$workspaceId/settings",
          params: { workspaceId },
          search: { section: "preferences" },
          hash: INBOX_SETTINGS_ANCHOR,
        })
      }
    >
      <SettingsIcon />
    </Button>
  );
}

function RowsInbox({
  workspaceId,
  besideCards,
  onPick,
  onAll,
}: {
  workspaceId: string;
  /** The person's stack of cards, when this shows what isn't in it. */
  besideCards: ReturnType<typeof useDecisionCards>["stack"];
  onPick: (workspaceId: string | null) => void;
  /** Look at every workspace for now. */
  onAll: () => void;
}) {
  const context = useAppContext();
  const navigate = useNavigate();
  const inbox = useInbox({ pollMs: 10_000, workspaceId });
  const [ownScope, setScope] = useState<"all" | "workspace">("all");
  // Beside the cards, the page shows the workspace they are from, picked in the same menu.
  const only = besideCards ? besideCards.here.workspaceId : null;
  const scope = besideCards ? (only ? "workspace" : "all") : ownScope;
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [answering, setAnswering] = useState<InboxEntry | null>(null);
  // Unread items keep their dot for this visit; the server learns they were seen.
  const unreadThisVisit = useRef(new Set<string>());
  const tapIds = useRef(new Map<string, string>());
  const now = Date.now();

  const listed = inbox.data?.items;
  const items = useMemo(
    () => [...entriesBesideCards<InboxEntry>(listed ?? [], besideCards)],
    [listed, besideCards],
  );
  const { patchItems } = inbox;
  const workspaceNames = useMemo(
    () => new Map(context.workspaces.map((workspace) => [workspace.id, workspace.name])),
    [context.workspaces],
  );
  const workspacesWithItems = new Set(items.map((item) => item.workspaceId));
  const listedBilling = inbox.data?.billingNotifications;
  const allBillingNotifications = useMemo(() => listedBilling ?? [], [listedBilling]);
  // Billing belongs to the organization, not this workspace. Keep the way
  // back to the all-workspaces view even when the last chat item disappears.
  const showScope =
    !besideCards &&
    (allBillingNotifications.length > 0 ||
      (items.length > 0 &&
        (workspacesWithItems.size > 1 || !workspacesWithItems.has(workspaceId))));
  const scoped = useMemo(
    () =>
      besideCards
        ? entriesInScope(items, besideCards)
        : items.filter((item) => scope === "all" || item.workspaceId === workspaceId),
    [besideCards, items, scope, workspaceId],
  );
  // What is never on screen isn't read either.
  const shown = besideCards ? scoped : items;
  const offered = besideCards ? inboxWorkspaces(workspaceId, context.workspaces, items) : [];
  const awake = scoped.filter((item) => !isSnoozed(item, now));
  // Most important first: what waits on the person, then what agents wanted
  // them to know, then replies.
  // A connection card the agent waits on needs the person, as an approval does.
  const needsYou = awake.filter((item) => item.needsYou ?? inboxEntryNeedsYou(item));
  // Repeats from the same chat (a schedule that reports every day) are one
  // row: the newest note, with how many there are.
  const fromAgents = groupInboxNotes(
    awake.filter(
      (item) => item.kind === "notification" && !(item.needsYou ?? inboxEntryNeedsYou(item)),
    ),
  );
  const replies = awake.filter((item) => item.kind === "reply");
  const snoozed = scoped.filter((item) => isSnoozed(item, now));
  // Snoozed together, they wait together: the same rows as above, kept apart
  // when they come back at different times.
  const snoozedRows = groupInboxNotes(snoozed, { apart: (item) => item.snoozedUntil ?? "" });
  const billingNotifications = useMemo(
    // The organization's own; beside the cards they stand whichever workspace is shown.
    () => (besideCards || scope === "all" ? allBillingNotifications : []),
    [besideCards, scope, allBillingNotifications],
  );
  // Repeats of a notice are one row. Only what blocks work (a failed top-up,
  // used-up credits) and the person can act on here joins what needs them;
  // the rest sits last, below replies.
  const showPurchasePrompts = useShowPurchasePrompts();
  const billingGroups = groupBillingNotices(billingNotifications);
  const billingNeedsYou = (group: BillingNoticeGroup) =>
    billingGroupNeedsYou(group, { showPurchasePrompts, workspaces: context.workspaces });
  const blockingBilling = billingGroups.filter(billingNeedsYou);
  const billingUpdates = billingGroups.filter((group) => !billingNeedsYou(group));
  const { markBillingRead, dismissBilling } = inbox;

  useEffect(() => {
    // A billing notice is read once shown, like an agent's note; its dot stays
    // for this visit.
    const unseen = billingNotifications.filter((notice) => !notice.read);
    if (unseen.length === 0) return;
    for (const notice of unseen) unreadThisVisit.current.add(notice.id);
    const timer = window.setTimeout(() => {
      for (const notice of unseen) void markBillingRead(notice).catch(() => undefined);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [billingNotifications, markBillingRead]);

  useEffect(() => {
    // An agent's note is read once its row is shown: its title and first lines
    // say what it is, and a row of repeats stands for all of its notes. A reply
    // is read once opened: in full here (More) or in its session.
    const unseen = shown.filter((item) => item.unread && item.kind !== "reply");
    if (unseen.length === 0) return;
    for (const item of unseen) unreadThisVisit.current.add(item.id);
    const timer = window.setTimeout(() => {
      for (const item of unseen) {
        void context.client.updateInboxItem(item.id, { seen: true }).catch(() => undefined);
      }
      patchItems((current) =>
        current.map((item) =>
          unseen.some((seen) => seen.id === item.id) ? { ...item, unread: false } : item,
        ),
      );
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [shown, context.client, patchItems]);

  // Opens on the moment the item was raised, not just the latest message.
  const markSeen = (item: InboxEntry) => {
    if (!item.unread) return;
    patchItems((current) =>
      current.map((each) => (each.id === item.id ? { ...each, unread: false } : each)),
    );
    void context.client.updateInboxItem(item.id, { seen: true }).catch(() => undefined);
  };

  const openSession = (item: InboxEntry) => {
    markSeen(item);
    if (item.sessionId === null) {
      // A notice about something other than a chat opens its link.
      if (!item.link) return;
      const path = inboxLinkAppPath(item.link.url, window.location.origin);
      if (path) void navigate({ href: path });
      else window.open(item.link.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (item.sessionAvailable === false) return;
    void navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: { workspaceId: item.workspaceId, sessionId: item.sessionId },
      search: item.eventSequence ? { at: item.eventSequence } : {},
    });
  };

  const leave = (item: InboxEntry) =>
    inbox.patchItems((current) => current.filter((candidate) => candidate.id !== item.id));

  const openBilling = (path: string, notices: BillingCreditNotification[]) => {
    for (const notice of notices) void markBillingRead(notice).catch(() => undefined);
    void navigate({ href: path });
  };

  const dismissBillingGroup = (group: BillingNoticeGroup) => {
    // Hidden at once; the store puts it back if the server refuses.
    void dismissBilling(group.notices).catch((error: unknown) => {
      toast.error(userErrorText(error, "Couldn't dismiss this notice. Try again."));
    });
  };

  const billingUnread = (group: BillingNoticeGroup) =>
    group.unread || group.notices.some((notice) => unreadThisVisit.current.has(notice.id));

  const billingRow = (group: BillingNoticeGroup) => (
    <BillingInboxRow
      key={group.latest.id}
      group={group}
      workspaces={context.workspaces}
      unread={billingUnread(group)}
      onOpen={openBilling}
      onDismiss={dismissBillingGroup}
    />
  );

  /**
   * Runs `action` for an item, or for every note of a row: each is busy until
   * it settles, so its row offers nothing that could race it.
   */
  const run = async (
    target: InboxEntry | InboxEntry[],
    label: string,
    action: () => Promise<unknown>,
  ) => {
    const ids = (Array.isArray(target) ? target : [target]).map((each) => each.id);
    setBusy((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, label])) }));
    try {
      await action();
      void inbox.refresh();
    } catch (error) {
      // Whatever the optimistic change hid comes back as it really is.
      void inbox.refresh();
      toast.error(userErrorText(error, "That didn't go through. Try again."));
    } finally {
      setBusy((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))),
      );
    }
  };

  const decide = (item: InboxEntry, decision: "approve" | "reject") =>
    void run(item, decision, async () => {
      // The row shows the agent's email. A version the person changed is read and sent in its chat.
      if (decision === "approve") {
        const version = toolReviewDraftEdits(item.sourceKey);
        if (!version.ok || version.edits) {
          openSession(item);
          return;
        }
      }
      const sessionId = inboxItemSessionId(item);
      if (decision === "approve" && !item.serverQuestion) {
        const missing = await approvalAccessMissing(context.client, {
          workspaceId: item.workspaceId,
          sessionId,
          approvalId: item.sourceKey,
        });
        if (missing) {
          // Its card in the chat asks the provider and approves in one press.
          toast.info(accessNeededWording(t, missing).missingLine);
          openSession(item);
          return;
        }
      }
      await context.client.sendApprovalDecision(item.workspaceId, sessionId, {
        approvalId: item.sourceKey,
        decision,
        // An MCP server's confirmation is answered for the question shown.
        ...(decision === "approve" && item.serverQuestion
          ? { elicitationRound: item.serverQuestion.round }
          : {}),
      });
      settleToolReviewDraft(item.sourceKey);
      leave(item);
      toast.success(
        decision === "reject" ? "Denied" : item.serverQuestion ? "Allowed" : "Approved",
        { description: item.sessionTitle ?? undefined },
      );
    });

  /**
   * Writes one change to every note of a row (or to one item), a few requests
   * at a time, and shows it at once. A read already on its way may have
   * started before the writes: once it lands, the change is put back over it,
   * and `run` then reads anew. A note the server refused comes back with that
   * read, and the toast says how many.
   */
  const writeNotes = (
    notes: InboxEntry[],
    label: string,
    update: Parameters<typeof context.client.updateInboxItem>[1],
    change: (ids: ReadonlySet<string>) => (items: InboxEntry[]) => InboxEntry[],
  ) => {
    if (notes.length === 0) return;
    void run(notes, label, async () => {
      inbox.patchItems(change(new Set(notes.map((note) => note.id))));
      const done = new Set<string>();
      let firstError: unknown;
      for (let start = 0; start < notes.length; start += 6) {
        const batch = notes.slice(start, start + 6);
        const results = await Promise.allSettled(
          batch.map((note) => context.client.updateInboxItem(note.id, update)),
        );
        results.forEach((result, index) => {
          if (result.status === "fulfilled") done.add(batch[index]!.id);
          else firstError ??= result.reason;
        });
      }
      await inbox.refresh();
      inbox.patchItems(change(done));
      const failed = notes.length - done.size;
      if (failed === notes.length) throw firstError;
      if (failed > 0) {
        throw userFacingError(
          firstError,
          `${failed} of ${notes.length} notes didn't go through. Try again.`,
        );
      }
    });
  };

  const dismissNotes = (notes: InboxEntry[]) =>
    writeNotes(
      notes,
      "dismiss",
      { dismissed: true },
      (ids) => (current) => current.filter((item) => !ids.has(item.id)),
    );

  const snoozeNotes = (notes: InboxEntry[], until: Date | null) => {
    const snoozedUntil = until ? until.toISOString() : null;
    writeNotes(
      notes,
      "snooze",
      { snoozedUntil },
      (ids) => (current) =>
        current.map((item) => (ids.has(item.id) ? { ...item, snoozedUntil } : item)),
    );
  };

  // One tap on an offered option answers the question, exactly as the form would.
  const choose = (item: InboxEntry, choice: { id: string; label: string }) =>
    void run(item, `choice:${choice.id}`, async () => {
      const request = await context.client.getHumanInputRequest(
        item.workspaceId,
        inboxItemSessionId(item),
        item.sourceKey,
      );
      const question = request.questions[0];
      const response: SubmitHumanInputResponseRequest | null = question
        ? { outcome: "answered", answers: [{ questionId: question.id, values: [choice.id] }] }
        : null;
      // Tapped before and the reply was lost: that tap may be what settled it.
      const tapped = response && tapIds.current.has(answerKey(item, response));
      if (!response || (request.status !== "pending" && !tapped)) {
        leave(item);
        toast("That question was already answered", {
          description: item.sessionTitle ?? undefined,
        });
        return;
      }
      const result = await sendAnswer(
        context.client,
        item,
        response,
        answerId(tapIds.current, item, response),
      );
      leave(item);
      if (result !== "sent") {
        toast(
          result === "answered"
            ? "That question was already answered"
            : "That question is no longer open",
          { description: item.sessionTitle ?? undefined },
        );
        return;
      }
      toast.success(`Answered: ${choice.label}`, { description: item.sessionTitle ?? undefined });
    });

  // Under the title: the agent's note or the reply, two lines at most.
  const description = (item: InboxEntry): ReactNode => {
    if (!item.body) return undefined;
    if (item.kind === "reply" || item.kind === "notification") {
      return notificationPlainText(item.body) || undefined;
    }
    return undefined;
  };

  // Where it comes from. The kind word is left out where the row already says it.
  const meta = (item: InboxEntry): string[] => {
    const parts: string[] = [];
    // Another member's agent sent it: say who, first.
    if (item.sender) parts.push(`From ${item.sender.label}`);
    if (item.kind === "approval" && item.serverQuestion) {
      parts.push(`${item.serverQuestion.server} asks`);
    }
    if (item.kind === "notification" && item.urgency === "time_sensitive") {
      parts.push("Time-sensitive");
    }
    if (item.kind === "goal_paused" || item.kind === "question" || item.kind === "reply") {
      parts.push(KIND_WORD[item.kind]);
    }
    // An approval's title says what it does; its body says where ("Gmail").
    // A server question's meta already says who asks.
    if (item.kind === "approval" && !item.serverQuestion) {
      parts.push(item.body || KIND_WORD.approval);
    }
    if (item.sessionAvailable !== false) parts.push(item.sessionTitle ?? "Untitled session");
    if (scope === "all" && workspacesWithItems.size > 1) {
      const name = workspaceNames.get(item.workspaceId);
      if (name) parts.push(name);
    }
    if (item.kind === "question" && item.body) parts.push(item.body);
    if (isSnoozed(item, now) && item.snoozedUntil) parts.push(snoozeLabel(item.snoozedUntil));
    return parts;
  };

  const control = (item: InboxEntry): ReactNode => {
    const pending = busy[item.id];
    if (item.kind === "approval" && item.serverQuestion) {
      // A plain confirmation is answered here; a form is answered in the
      // session, where its approval card shows the fields.
      return (
        <>
          <RowButton disabled={Boolean(pending)} onClick={() => decide(item, "reject")}>
            <XIcon />
            {pending === "reject" ? "Denying…" : "Deny"}
          </RowButton>
          {item.serverQuestion.kind === "confirm" ? (
            <RowButton disabled={Boolean(pending)} onClick={() => decide(item, "approve")}>
              <CheckIcon />
              {pending === "approve" ? "Allowing…" : "Allow"}
            </RowButton>
          ) : (
            <RowButton disabled={Boolean(pending)} onClick={() => openSession(item)}>
              Answer
            </RowButton>
          )}
        </>
      );
    }
    if (item.kind === "question") {
      if (item.choices.length > 0) {
        return item.choices.map((choice) => (
          <RowButton
            key={choice.id}
            disabled={Boolean(pending)}
            onClick={() => choose(item, choice)}
          >
            {pending === `choice:${choice.id}` ? "Sending…" : choice.label}
          </RowButton>
        ));
      }
      return (
        <RowButton disabled={Boolean(pending)} onClick={() => setAnswering(item)}>
          Answer
        </RowButton>
      );
    }
    if (item.kind === "notification" && item.link) {
      if (item.sessionId === null && inboxLinkAppPath(item.link.url, window.location.origin)) {
        return (
          <RowButton onClick={() => openSession(item)}>
            {item.link.label}
            <ArrowRightIcon />
          </RowButton>
        );
      }
      return (
        <RowButton asChild>
          <a href={item.link.url} target="_blank" rel="noreferrer">
            {item.link.label}
            <ArrowUpRightIcon />
          </a>
        </RowButton>
      );
    }
    return null;
  };

  /** One row: an item, or the newest of a chat's repeated notes standing for all of them. */
  const row = (item: InboxEntry, notes: InboxEntry[] = [item]) => {
    const grouped = notes.length > 1;
    const unread = notes.some((each) => each.unread || unreadThisVisit.current.has(each.id));
    const rowMeta = meta(item);
    // A schedule's note also stands for the earlier runs' notes it replaced
    // (they stay in their chats), so the row's one count includes them. Every
    // open note of a thread carries the whole thread's earlier count: count it
    // once per thread.
    const earlier = new Map<string, number>();
    for (const each of notes) {
      if (!each.thread) continue;
      earlier.set(
        each.thread.key,
        Math.max(earlier.get(each.thread.key) ?? 0, each.thread.earlierCount),
      );
    }
    const count = notes.length + [...earlier.values()].reduce((sum, value) => sum + value, 0);
    // The server counts a thread's earlier notes up to 1000, meaning 1000 or more.
    if ([...earlier.values()].some((value) => value >= 1000)) rowMeta.unshift("1000+ notes");
    else if (count > 1) rowMeta.unshift(`${count} notes`);
    const pending = notes.some((each) => Boolean(busy[each.id]));
    const shared = {
      icon: <KindIcon item={item} />,
      unread: (item.kind === "notification" || item.kind === "reply") && unread,
      title: item.title,
      subtitle: item.subtitle || undefined,
      meta: rowMeta,
      when: item.updatedAt,
      onOpen: () => openSession(item),
      canOpen: item.sessionAvailable !== false || (item.sessionId === null && !!item.link),
      menu: (
        <>
          {item.sessionAvailable !== false ? (
            <>
              <DropdownMenuItem onSelect={() => openSession(item)}>Open session</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          {/* While a row's notes are being snoozed or dismissed, nothing else may race them. */}
          {isSnoozed(item, now) ? (
            <DropdownMenuItem disabled={pending} onSelect={() => snoozeNotes(notes, null)}>
              Unsnooze
            </DropdownMenuItem>
          ) : (
            <>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => snoozeNotes(notes, new Date(Date.now() + 3_600_000))}
              >
                Snooze for 1 hour
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => snoozeNotes(notes, tomorrowMorning())}
              >
                Snooze until tomorrow
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem disabled={pending} onSelect={() => dismissNotes(notes)}>
            {item.kind === "notification" || item.kind === "reply"
              ? grouped
                ? `Dismiss all ${notes.length}`
                : "Dismiss"
              : "Remove from inbox"}
          </DropdownMenuItem>
        </>
      ),
    };
    if (item.kind === "approval" && !item.serverQuestion) {
      return (
        <InboxApprovalRow
          key={item.id}
          {...shared}
          client={context.client}
          item={item}
          pending={busy[item.id]}
          onDecide={(decision) => decide(item, decision)}
        />
      );
    }
    return (
      <InboxRow
        key={item.id}
        {...shared}
        body={description(item)}
        full={
          item.kind === "notification" || item.kind === "reply"
            ? {
                content: <NotificationContent item={item} cut={replyIsCut(item)} />,
                addsMore: item.facts.length > 0 || hasInlineLink(item.body),
                // A reply read in full here is read, as if opened.
                onOpen: item.kind === "reply" ? () => markSeen(item) : undefined,
              }
            : undefined
        }
        actions={control(item)}
        dismiss={
          item.kind === "notification" || item.kind === "reply"
            ? {
                label: grouped ? `Dismiss all ${notes.length}` : "Dismiss",
                pending,
                onDismiss: () => dismissNotes(notes),
              }
            : undefined
        }
      />
    );
  };

  const personal = hasInbox(context.accessContext);
  let body: ReactNode;
  if (!personal) {
    body = (
      <EmptyState
        variant="page"
        icon={<InboxIcon />}
        title="Only people have an inbox"
        description="Sign in as yourself to see what your agents are waiting on you for. API keys and services act through sessions instead."
      />
    );
  } else if (inbox.loading && !inbox.data) {
    body = <InboxSkeleton />;
  } else if (inbox.error && !inbox.data) {
    body = (
      <Notice
        tone="failed"
        title="Couldn't load your inbox"
        action={<RetryButton onRetry={() => inbox.refresh()} />}
      >
        {apiErrorFacts(inbox.error).serverMessage ?? "Something went wrong."}
      </Notice>
    );
  } else if (awake.length === 0 && snoozed.length === 0 && billingNotifications.length === 0) {
    body = (
      <EmptyState
        variant="page"
        icon={<InboxIcon />}
        title="Nothing is waiting on you"
        description={
          scope === "workspace"
            ? "Questions, approvals and agent updates in this workspace show up here."
            : "Questions, approvals, agent updates and billing notices show up here."
        }
      />
    );
  } else {
    body = (
      <SectionStack>
        {needsYou.length > 0 || blockingBilling.length > 0 ? (
          <Section title="Needs you">
            <InboxList label="Needs you">
              {blockingBilling.map(billingRow)}
              {needsYou.map((item) => row(item))}
            </InboxList>
          </Section>
        ) : null}
        {fromAgents.length > 0 ? (
          <Section title="From your agents">
            <InboxList label="From your agents">
              {fromAgents.map((group) => row(group.latest, group.notes))}
            </InboxList>
          </Section>
        ) : null}
        {replies.length > 0 ? (
          <Section title="Replies">
            <InboxList label="Replies">{replies.map((item) => row(item))}</InboxList>
          </Section>
        ) : null}
        <BillingInboxSection
          groups={billingUpdates}
          workspaces={context.workspaces}
          unread={billingUnread}
          onOpen={openBilling}
          onDismiss={dismissBillingGroup}
        />
        {awake.length === 0 && blockingBilling.length === 0 && snoozed.length > 0 ? (
          <p className="text-sm text-fg-muted">
            Nothing needs you right now. Snoozed items come back on their own.
          </p>
        ) : null}
        {snoozed.length > 0 ? (
          <div>
            <Disclosure title="Snoozed" summary={String(snoozedRows.length)}>
              <InboxList label="Snoozed">
                {snoozedRows.map((group) => row(group.latest, group.notes))}
              </InboxList>
            </Disclosure>
          </div>
        ) : null}
      </SectionStack>
    );
  }

  return (
    <ContentPage width="standard">
      <div className="min-w-0 pb-7">
        {besideCards ? (
          <BackLink
            back={{
              label: "Inbox",
              onClick: () =>
                void navigate({
                  to: "/workspaces/$workspaceId/inbox",
                  params: { workspaceId },
                  search: {},
                }),
            }}
          />
        ) : null}
        <PageHeader
          icon={<InboxIcon />}
          title={besideCards ? ALSO_IN_INBOX : "Inbox"}
          actionsInline
          actions={personal ? <InboxSettingsButton workspaceId={workspaceId} /> : null}
        />
        <div className="flex min-w-0 flex-col gap-4 pt-6">
          {showScope ? (
            <Toolbar>
              <SegmentedControl
                aria-label="Show items from"
                value={scope}
                onValueChange={setScope}
                options={[
                  { value: "all", label: "All workspaces" },
                  {
                    value: "workspace",
                    label: workspaceNames.get(workspaceId) ?? "This workspace",
                  },
                ]}
              />
            </Toolbar>
          ) : null}
          {offered.length > 1 ? (
            <div className="-mx-2.5 -mt-3 flex min-w-0">
              <InboxWorkspaceMenu
                align="start"
                only={only}
                workspaces={offered.map((id) => ({ id }))}
                workspaceName={(id) => workspaceNames.get(id) ?? null}
                onPick={onPick}
              />
            </div>
          ) : null}
          {body}
          {shown.length < items.length ? (
            <div className="-mx-2">
              <ElsewhereLine words="More in your other workspaces" onShow={onAll} />
            </div>
          ) : null}
        </div>
      </div>
      <AnswerDialog
        item={answering}
        onClose={() => setAnswering(null)}
        onAnswered={(item) => {
          leave(item);
          void inbox.refresh();
        }}
      />
    </ContentPage>
  );
}

const answerKeyStart = (item: InboxEntry) => `${JSON.stringify(item.id)}:`;
const answerKey = (item: InboxEntry, response: SubmitHumanInputResponseRequest) =>
  answerKeyStart(item) + JSON.stringify(response);

/**
 * The event id for one answer: the same answer sent again after a lost reply
 * keeps its id, so it is recognized as this person's own. A changed answer gets
 * a new one, or the server's copy of the first would pass for it.
 */
function answerId(
  ids: Map<string, string>,
  item: InboxEntry,
  response: SubmitHumanInputResponseRequest,
): string {
  const key = answerKey(item, response);
  const id = ids.get(key) ?? globalThis.crypto.randomUUID();
  ids.set(key, id);
  return id;
}

/** Drops a settled question's answers: their keys hold what the person wrote. */
function forgetAnswers(ids: Map<string, string>, item: InboxEntry): void {
  for (const key of ids.keys()) if (key.startsWith(answerKeyStart(item))) ids.delete(key);
}

/**
 * Sends an answer and says whether it is the one that counted. The server also
 * accepts an answer to a question someone else settled first, and returns that
 * earlier event: only our own `clientEventId` on it means ours was taken.
 */
async function sendAnswer(
  client: AppContextValue["client"],
  item: InboxEntry,
  response: SubmitHumanInputResponseRequest,
  clientEventId: string,
): Promise<"sent" | SettledQuestion> {
  const settled = async (): Promise<SettledQuestion | null> => {
    const request = await client.getHumanInputRequest(
      item.workspaceId,
      inboxItemSessionId(item),
      item.sourceKey,
    );
    if (request.status === "pending") return null;
    return request.status === "answered" || request.status === "skipped" ? "answered" : "closed";
  };
  try {
    const event = await client.submitHumanInputResponse(
      item.workspaceId,
      inboxItemSessionId(item),
      item.sourceKey,
      response,
      { clientEventId },
    );
    if (event.clientEventId === clientEventId) return "sent";
  } catch (error) {
    if (apiErrorFacts(error).status !== 409) throw error;
    const how = await settled().catch(() => null);
    if (!how) throw error;
    return how;
  }
  // Ours wasn't taken, whether or not this read says how the question ended.
  return (await settled().catch(() => null)) ?? "closed";
}

/** What the person typed, for an answer that wasn't sent. Never secret values. */
function typedAnswers(
  request: SessionHumanInputRequest,
  response: SubmitHumanInputResponseRequest,
): { id: string; prompt: string; text: string }[] {
  if (response.outcome !== "answered") return [];
  return request.questions.flatMap((question) => {
    const answer = response.answers.find((each) => each.questionId === question.id);
    const text = (question.kind === "text" ? answer?.values.join("\n") : answer?.other)?.trim();
    return text && question.kind !== "secret"
      ? [{ id: question.id, prompt: question.prompt, text }]
      : [];
  });
}

const UNSENT_REASON: Record<SettledQuestion, string> = {
  answered: "This question was already answered. Your answer wasn't sent.",
  closed: "This question is no longer open. Your answer wasn't sent.",
};

/** An answer that came too late: why it wasn't sent, and the typed text to keep. */
function UnsentAnswer({
  how,
  typed,
}: {
  how: SettledQuestion;
  typed: ReturnType<typeof typedAnswers>;
}) {
  return (
    <div className="grid gap-4">
      <Notice tone="waiting" live="assertive">
        {UNSENT_REASON[how]}
      </Notice>
      {typed.map((answer) => (
        <div key={answer.id} className="grid min-w-0 gap-1">
          <p className="text-xs text-fg-muted">{typed.length > 1 ? answer.prompt : "You wrote"}</p>
          <p className="max-h-60 overflow-y-auto text-sm whitespace-pre-wrap wrap-anywhere text-fg select-text">
            {answer.text}
          </p>
        </div>
      ))}
    </div>
  );
}

/** Answer a question without leaving the inbox: the same form as in the session. */
function AnswerDialog({
  item,
  onClose,
  onAnswered,
}: {
  item: InboxEntry | null;
  onClose: () => void;
  onAnswered: (item: InboxEntry) => void;
}) {
  const context = useAppContext();
  const [request, setRequest] = useState<SessionHumanInputRequest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<ComponentProps<typeof UnsentAnswer> | null>(null);
  // Kept when the question is closed and reopened: a send that failed here may
  // still have been saved, and the same answer again must count as this person's.
  const sentIds = useRef(new Map<string, string>());
  // The dialog stays open while an answer is on its way, so its result always
  // lands on the question it belongs to. Only leaving the page can miss it.
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The inbox behind the dialog refreshes while someone answers, with a new
  // callback each time. That must not load the question again: it would take
  // the form away mid-answer and start over at the first question.
  const latestOnAnswered = useRef(onAnswered);
  useEffect(() => {
    latestOnAnswered.current = onAnswered;
  }, [onAnswered]);

  useEffect(() => {
    setRequest(null);
    setLoadError(null);
    setSubmitError(null);
    setUnsent(null);
    if (!item) return;
    let current = true;
    void context.client
      .getHumanInputRequest(item.workspaceId, inboxItemSessionId(item), item.sourceKey)
      .then((loaded) => {
        if (!current) return;
        if (loaded.status !== "pending") {
          setLoadError("This question was already answered or is no longer open.");
          forgetAnswers(sentIds.current, item);
          latestOnAnswered.current(item);
          return;
        }
        setRequest(loaded);
      })
      .catch((error: unknown) => {
        if (current) setLoadError(userErrorText(error, "Couldn't load the question."));
      });
    return () => {
      current = false;
    };
  }, [item, context.client]);

  const submit = async (response: SubmitHumanInputResponseRequest) => {
    if (!item || !request || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await sendAnswer(
        context.client,
        item,
        response,
        answerId(sentIds.current, item, response),
      );
      forgetAnswers(sentIds.current, item);
      onAnswered(item);
      if (result !== "sent") {
        setUnsent({ how: result, typed: typedAnswers(request, response) });
        if (!mounted.current) {
          toast(UNSENT_REASON[result], { description: item.sessionTitle ?? undefined });
        }
        return;
      }
      onClose();
      toast.success(response.outcome === "skipped" ? "Skipped" : "Answer sent", {
        description: item.sessionTitle ?? undefined,
      });
    } catch (error) {
      const message =
        secretAnswerRefusalText(error) ??
        userErrorText(error, "Couldn't send your answer. Try again.");
      setSubmitError(message);
      if (!mounted.current) {
        toast.error(message, { description: item.sessionTitle ?? undefined });
      }
      // Reject so the form keeps the unsent answer (and its draft) for a retry.
      throw error;
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={item !== null}
      onOpenChange={(open) => (!open && !sending.current ? onClose() : undefined)}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Answer</DialogTitle>
          <DialogDescription>{item?.sessionTitle ?? "Untitled session"}</DialogDescription>
        </DialogHeader>
        {loadError ? (
          <Notice tone="failed">{loadError}</Notice>
        ) : unsent ? (
          <UnsentAnswer {...unsent} />
        ) : request ? (
          // Artifact links in the question open the workspace's pages, as in the session.
          <OpenGeniLinkProvider
            artifactScope={{ client: context.client, workspaceId: request.workspaceId }}
            resolveLink={(target) => {
              const href = openGeniConsolePath(target, request.workspaceId);
              return href ? { href } : null;
            }}
          >
            <HumanInputForm
              request={request}
              onSubmit={submit}
              submitting={submitting}
              error={submitError}
              allowedSaveTo={secretSaveTargets(context.accessContext, request.workspaceId)}
              decisionButtons
            />
          </OpenGeniLinkProvider>
        ) : (
          <div className="grid gap-3 py-2" aria-busy="true">
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
