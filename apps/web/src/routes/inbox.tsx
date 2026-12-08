// The Inbox: everything an agent waits on the person for (questions,
// approvals, goals paused on them) and what agents chose to tell them. It is a
// to-do surface, not an archive: an item leaves once it is answered, resolved,
// withdrawn or dismissed, and it always stays in its session's timeline.
import {
  openGeniConsolePath,
  type BillingCreditNotification,
  type InboxEntry,
  type InboxSettings,
  type InboxTidyPolicy,
  type SessionHumanInputRequest,
  type SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { HumanInputForm, OpenGeniLinkProvider } from "@opengeni/react/session-ui";
import {
  notificationPlainText,
  parseNotificationText,
  type NotificationSpan,
} from "@opengeni/react/timeline-model";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  InboxIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@opengeni/react/ui/button";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@opengeni/react/ui/dialog";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { Notice } from "@opengeni/react/ui/notice";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { Switch } from "@opengeni/react/ui/switch";
import { Toolbar } from "@opengeni/react/ui/toolbar";
import { useAppContext } from "@opengeni/react/app/app-context";
import { apiErrorFacts, userErrorText } from "@opengeni/react/ui/api-error";
import { secretSaveTargets } from "@opengeni/react/app/lib/secrets-ui";
import {
  hasInbox,
  inboxItemSessionId,
  inboxLinkAppPath,
  isNeedsYouKind,
  useInbox,
} from "@opengeni/react/app/lib/inbox";
import {
  billingGroupNeedsYou,
  groupBillingNotices,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { BillingInboxRow, BillingInboxSection } from "../components/billing-inbox";
import { InboxList, InboxRow, KindIcon } from "../components/inbox-row";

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

/**
 * A note's facts under its two-line summary. The full message is one click
 * away in its chat, so the inbox never grows a row past a few lines.
 */
function NotificationContent({ item, summary }: { item: InboxEntry; summary?: boolean }) {
  const blocks = summary ? [] : parseNotificationText(item.body);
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

export function InboxRoute({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const inbox = useInbox({ pollMs: 10_000, workspaceId });
  const [scope, setScope] = useState<"all" | "workspace">("all");
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [answering, setAnswering] = useState<InboxEntry | null>(null);
  // Unread items keep their dot for this visit; the server learns they were seen.
  const unreadThisVisit = useRef(new Set<string>());
  const now = Date.now();

  const listed = inbox.data?.items;
  const items = useMemo(() => listed ?? [], [listed]);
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
    allBillingNotifications.length > 0 ||
    (items.length > 0 && (workspacesWithItems.size > 1 || !workspacesWithItems.has(workspaceId)));
  const scoped = items.filter((item) => scope === "all" || item.workspaceId === workspaceId);
  const awake = scoped.filter((item) => !isSnoozed(item, now));
  // Most important first: what waits on the person, then what agents wanted
  // them to know, then replies.
  const needsYou = awake.filter((item) => isNeedsYouKind(item.kind));
  const fromAgents = awake.filter((item) => item.kind === "notification");
  // Repeats from the same chat (a schedule that reports every day) are one
  // row: the newest note, with how many there are.
  const agentGroups = (() => {
    const groups = new Map<string, InboxEntry[]>();
    for (const item of fromAgents) {
      const key = `${item.workspaceId}:${item.sessionTitle ?? item.sessionId ?? item.id}`;
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
    return [...groups.values()];
  })();
  const replies = awake.filter((item) => item.kind === "reply");
  const snoozed = scoped.filter((item) => isSnoozed(item, now));
  const billingNotifications = useMemo(
    () => (scope === "all" ? allBillingNotifications : []),
    [scope, allBillingNotifications],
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
    // An agent's note is read once shown in full; a reply shows only its start,
    // so it is read once opened (here or in its session).
    const unseen = items.filter((item) => item.unread && item.kind !== "reply");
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
  }, [items, context.client, patchItems]);

  // Opens on the moment the item was raised, not just the latest message.
  const openSession = (item: InboxEntry) => {
    if (item.unread) {
      patchItems((current) =>
        current.map((each) => (each.id === item.id ? { ...each, unread: false } : each)),
      );
      void context.client.updateInboxItem(item.id, { seen: true }).catch(() => undefined);
    }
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

  const run = async (item: InboxEntry, label: string, action: () => Promise<unknown>) => {
    setBusy((current) => ({ ...current, [item.id]: label }));
    try {
      await action();
      void inbox.refresh();
    } catch (error) {
      toast.error(userErrorText(error, "That didn't go through. Try again."));
    } finally {
      setBusy(({ [item.id]: _done, ...rest }) => rest);
    }
  };

  const decide = (item: InboxEntry, decision: "approve" | "reject") =>
    void run(item, decision, async () => {
      await context.client.sendApprovalDecision(item.workspaceId, inboxItemSessionId(item), {
        approvalId: item.sourceKey,
        decision,
        // An MCP server's confirmation is answered for the question shown.
        ...(decision === "approve" && item.serverQuestion
          ? { elicitationRound: item.serverQuestion.round }
          : {}),
      });
      leave(item);
      toast.success(
        decision === "reject" ? "Denied" : item.serverQuestion ? "Allowed" : "Approved",
        { description: item.sessionTitle ?? undefined },
      );
    });

  const snooze = (item: InboxEntry, until: Date | null) =>
    void run(item, "snooze", async () => {
      const snoozedUntil = until ? until.toISOString() : null;
      inbox.patchItems((current) =>
        current.map((candidate) =>
          candidate.id === item.id ? { ...candidate, snoozedUntil } : candidate,
        ),
      );
      await context.client.updateInboxItem(item.id, { snoozedUntil });
    });

  const dismiss = (item: InboxEntry) =>
    void run(item, "dismiss", async () => {
      leave(item);
      await context.client.updateInboxItem(item.id, { dismissed: true });
    });

  // One tap on an offered option answers the question, exactly as the form would.
  const choose = (item: InboxEntry, choice: { id: string; label: string }) =>
    void run(item, `choice:${choice.id}`, async () => {
      const request = await context.client.getHumanInputRequest(
        item.workspaceId,
        inboxItemSessionId(item),
        item.sourceKey,
      );
      const question = request.questions[0];
      if (request.status !== "pending" || !question) {
        leave(item);
        toast("That question was already answered", {
          description: item.sessionTitle ?? undefined,
        });
        return;
      }
      await context.client.submitHumanInputResponse(
        item.workspaceId,
        inboxItemSessionId(item),
        item.sourceKey,
        { outcome: "answered", answers: [{ questionId: question.id, values: [choice.id] }] },
      );
      leave(item);
      toast.success(`Answered: ${choice.label}`, { description: item.sessionTitle ?? undefined });
    });

  // Under the title: what exactly is asked for, or the agent's note.
  const description = (item: InboxEntry): ReactNode => {
    if (!item.body) return undefined;
    if (item.kind === "reply" || item.kind === "notification")
      return notificationPlainText(item.body) || undefined;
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
    if (item.kind === "approval") {
      return (
        <>
          <RowButton disabled={Boolean(pending)} onClick={() => decide(item, "reject")}>
            <XIcon />
            {pending === "reject" ? "Denying…" : "Deny"}
          </RowButton>
          <RowButton disabled={Boolean(pending)} onClick={() => decide(item, "approve")}>
            <CheckIcon />
            {pending === "approve" ? "Approving…" : "Approve"}
          </RowButton>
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

  const row = (item: InboxEntry, repeats: InboxEntry[] = []) => {
    const group = [item, ...repeats];
    const unread = group.some((each) => each.unread || unreadThisVisit.current.has(each.id));
    const rowMeta = meta(item);
    if (repeats.length > 0) rowMeta.unshift(`${group.length} notes`);
    return (
      <InboxRow
        key={item.id}
        icon={<KindIcon item={item} />}
        unread={(item.kind === "notification" || item.kind === "reply") && unread}
        title={item.title}
        subtitle={item.subtitle || undefined}
        body={description(item)}
        content={
          item.kind === "notification" ? <NotificationContent item={item} summary /> : undefined
        }
        meta={rowMeta}
        when={item.updatedAt}
        actions={control(item)}
        onOpen={() => openSession(item)}
        canOpen={item.sessionAvailable !== false || (item.sessionId === null && !!item.link)}
        dismiss={
          item.kind === "notification" || item.kind === "reply"
            ? {
                label: repeats.length > 0 ? `Dismiss ${group.length}` : "Dismiss",
                pending: Boolean(busy[item.id]),
                onDismiss: () => group.forEach(dismiss),
              }
            : undefined
        }
        menu={
          <>
            {item.sessionAvailable !== false ? (
              <>
                <DropdownMenuItem onSelect={() => openSession(item)}>Open session</DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            ) : null}
            {isSnoozed(item, now) ? (
              <DropdownMenuItem onSelect={() => snooze(item, null)}>Unsnooze</DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuItem onSelect={() => snooze(item, new Date(Date.now() + 3_600_000))}>
                  Snooze for 1 hour
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => snooze(item, tomorrowMorning())}>
                  Snooze until tomorrow
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem onSelect={() => group.forEach(dismiss)}>
              {item.kind === "notification" || item.kind === "reply"
                ? "Dismiss"
                : "Remove from inbox"}
            </DropdownMenuItem>
          </>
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
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => void inbox.refresh()}>
            Try again
          </Button>
        }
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
        {agentGroups.length > 0 ? (
          <Section title="From your agents">
            <InboxList label="From your agents">
              {agentGroups.map(([first, ...repeats]) => row(first!, repeats))}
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
            <Disclosure title="Snoozed" summary={String(snoozed.length)}>
              <InboxList label="Snoozed">{snoozed.map((item) => row(item))}</InboxList>
            </Disclosure>
          </div>
        ) : null}
      </SectionStack>
    );
  }

  return (
    <ContentPage width="standard">
      <div className="min-w-0 pb-7">
        <PageHeader
          icon={<InboxIcon />}
          title="Inbox"
          actions={
            personal ? (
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
                  })
                }
              >
                <Settings2Icon />
              </Button>
            ) : null
          }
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
          {body}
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

/**
 * The person's inbox settings. Paused goals are off by default: a goal the
 * agent paused usually reads like its reply, and the reply is already in the
 * session. The tidy policy decides which agents may remove items; answering
 * and approving stay with the person either way.
 */
export function InboxSettingsSections({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const context = useAppContext();
  const [settings, setSettings] = useState<InboxSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const members = useMemberNotifications(workspaceId);
  useEffect(() => {
    let current = true;
    void context.client
      .getInboxSettings()
      .then((loaded) => {
        if (current) setSettings(loaded);
      })
      .catch(() => {
        if (current)
          setSettings({
            tidyPolicy: "own_sessions",
            pausedGoals: false,
            replies: false,
            timeSensitiveNeedsYou: false,
          });
      });
    return () => {
      current = false;
    };
  }, [context.client]);

  const change = async (next: Partial<InboxSettings>) => {
    const previous = settings;
    if (!previous) return;
    const wanted = { ...previous, ...next };
    setSettings(wanted);
    setSaving(true);
    try {
      setSettings(await context.client.updateInboxSettings(wanted));
    } catch (error) {
      setSettings(previous);
      toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Section title="What reaches your inbox">
        {settings === null ? (
          <div className="grid gap-3 pt-1" aria-busy="true">
            <Skeleton className="h-5 w-1/2" />
          </div>
        ) : (
          <SettingRowGroup>
            <SettingRow
              label="Paused goals"
              description="When an agent pauses a goal it's working on for you. Off keeps them in their sessions only."
              control={
                <Switch
                  checked={settings.pausedGoals ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ pausedGoals: checked })}
                />
              }
            />
            <SettingRow
              label="Replies"
              description="Each session's latest reply, below what needs you. It stays, read or not, until you dismiss it."
              control={
                <Switch
                  checked={settings.replies ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ replies: checked })}
                />
              }
            />
            {members.shared ? (
              <SettingRow
                label="From teammates' agents"
                description={`Let agents working for other members of ${workspaceName} notify you. You'll see who each one is from.`}
                control={
                  <Switch
                    checked={members.allowOthers ?? false}
                    pending={members.saving || members.allowOthers === null}
                    onCheckedChange={(checked) => void members.change(checked)}
                  />
                }
              />
            ) : null}
          </SettingRowGroup>
        )}
      </Section>
      <Section
        title="Phone alerts"
        description="For the Opengeni app on your phone. Choose which alerts it sends in the app's settings."
      >
        {settings === null ? (
          <div className="grid gap-3 pt-1" aria-busy="true">
            <Skeleton className="h-5 w-1/2" />
          </div>
        ) : (
          <SettingRowGroup>
            <SettingRow
              label="Questions and approvals are time-sensitive"
              description="They break through Focus on iPhone, since the agent waits until you answer."
              control={
                <Switch
                  checked={settings.timeSensitiveNeedsYou ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ timeSensitiveNeedsYou: checked })}
                />
              }
            />
          </SettingRowGroup>
        )}
      </Section>
      <Section
        title="What agents can do here"
        description="Agents never answer or approve for you. This decides what they may see, snooze and clear."
      >
        {settings === null ? (
          <div className="grid gap-3 pt-1" aria-busy="true">
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-5 w-1/2" />
          </div>
        ) : (
          <ChoiceCards
            variant="list"
            aria-label="What agents can do here"
            value={settings.tidyPolicy}
            disabled={saving}
            onValueChange={(value) => void change({ tidyPolicy: value as InboxTidyPolicy })}
          >
            <ChoiceCard
              value="own_sessions"
              title="Clear their own notes"
              description="An agent's notes can be cleared by it or the sessions that started it."
            />
            <ChoiceCard
              value="any_agent"
              title="Tidy any agent's notes"
              description="Any agent working for you can clear notes that are done."
            />
            <ChoiceCard
              value="full_access"
              title="Full access"
              description="Any agent working for you can see all chat items here, including questions and replies, and snooze or clear them. Ask one to catch you up."
            />
          </ChoiceCards>
        )}
      </Section>
    </>
  );
}

/**
 * The person's own choice, per workspace, to let other members' agents notify
 * them (off by default). Only offered where there are other members to hear from.
 */
function useMemberNotifications(workspaceId: string) {
  const context = useAppContext();
  const [state, setState] = useState<{
    workspaceId: string;
    shared: boolean;
    allowOthers: boolean | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void Promise.all([
      context.client
        .listWorkspaceMembers(workspaceId)
        // People only: a product's end users and services aren't someone to notify.
        .then(
          (members) => members.filter((member) => member.subjectId.startsWith("user:")).length > 1,
        )
        // Unknown membership: still offer the setting.
        .catch(() => true),
      context.client
        .getMemberNotifications(workspaceId)
        .then((setting) => setting.allowOthers)
        .catch(() => null),
    ]).then(([shared, allowOthers]) => {
      if (current) setState({ workspaceId, shared: shared && allowOthers !== null, allowOthers });
    });
    return () => {
      current = false;
    };
  }, [context.client, workspaceId]);
  const loaded = state?.workspaceId === workspaceId ? state : null;
  const change = async (allowOthers: boolean) => {
    if (!loaded) return;
    setState({ ...loaded, allowOthers });
    setSaving(true);
    try {
      const saved = await context.client.updateMemberNotifications(workspaceId, { allowOthers });
      setState({ ...loaded, allowOthers: saved.allowOthers });
    } catch (error) {
      setState(loaded);
      toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  };
  return {
    shared: loaded?.shared ?? false,
    allowOthers: loaded?.allowOthers ?? null,
    saving,
    change,
  };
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

  useEffect(() => {
    setRequest(null);
    setLoadError(null);
    setSubmitError(null);
    if (!item) return;
    let current = true;
    void context.client
      .getHumanInputRequest(item.workspaceId, inboxItemSessionId(item), item.sourceKey)
      .then((loaded) => {
        if (!current) return;
        if (loaded.status !== "pending") {
          setLoadError("This question was already answered or is no longer open.");
          onAnswered(item);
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
  }, [item, context.client, onAnswered]);

  const submit = async (response: SubmitHumanInputResponseRequest) => {
    if (!item) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await context.client.submitHumanInputResponse(
        item.workspaceId,
        inboxItemSessionId(item),
        item.sourceKey,
        response,
      );
      onAnswered(item);
      onClose();
      toast.success(response.outcome === "skipped" ? "Skipped" : "Answer sent", {
        description: item.sessionTitle ?? undefined,
      });
    } catch (error) {
      setSubmitError(userErrorText(error, "Couldn't send your answer. Try again."));
      // Reject so the form keeps the unsent answer (and its draft) for a retry.
      throw error;
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={item !== null} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Answer</DialogTitle>
          <DialogDescription>{item?.sessionTitle ?? "Untitled session"}</DialogDescription>
        </DialogHeader>
        {loadError ? (
          <Notice tone="failed">{loadError}</Notice>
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
