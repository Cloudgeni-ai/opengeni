// The inbox at phone width: what agents wait on the person for (questions,
// approvals, goals paused on them) and what they chose to tell them. The same
// rules as the web Inbox page: rows are messages, approvals decide in place, a
// single short choice answers in one tap, everything else opens its session.
import {
  notificationPlainText,
  parseNotificationText,
  type NotificationSpan,
} from "@opengeni/react/timeline-model";
import {
  accessNeededWording,
  approvalAccessMissing,
  approvalRowState,
  isTargetFact,
  shortRecipients,
  useListedApprovalOutcomes,
  type ApprovalReachFact,
  type ApprovalRowState,
} from "@opengeni/react/approval-review-model";
import type { InboxEntry } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActionSheetIOS,
  Alert,
  Animated,
  PanResponder,
  Platform,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";

import { useOpenNativeLink } from "../links";
import { Button } from "./controls";
import { Icon, type NativeIconName } from "./icon";
import { inboxRowMeta, inboxRowSpokenLabel, inboxRowWhen } from "./inbox-row-text";
import { withAlpha } from "./primitives";
import { SectionLabel } from "./session-list";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import { inboxEntryNeedsYou } from "@opengeni/sdk";
import {
  isNeedsYouKind,
  snoozedNow,
  type NativeInboxClient,
  type useNativeInbox,
} from "./inbox-state";

export {
  isNeedsYouKind,
  nativeInboxAttentionCount,
  useNativeInbox,
  type NativeInboxClient,
} from "./inbox-state";
import { LabelText } from "./label-text";

const KIND_ICON: Record<InboxEntry["kind"], NativeIconName> = {
  question: "message-circle-question",
  approval: "shield-check",
  goal_paused: "circle-pause",
  notification: "bell",
  reply: "message-square-text",
};

function kindIcon(item: InboxEntry): NativeIconName {
  // An MCP server's question is an approval of its call, but reads as a question.
  if (item.kind === "approval" && item.serverQuestion) return "message-circle-question";
  return item.kind === "notification" && item.urgency === "time_sensitive"
    ? "bell-ring"
    : (KIND_ICON[item.kind] ?? "bell");
}

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

function Spans({ spans }: { spans: NotificationSpan[] }) {
  const theme = useNativeTimelineTheme();
  const openLink = useOpenNativeLink();
  const c = theme.colors;
  // Spans are the positional pieces of one parsed message and never reorder,
  // so their index is their identity.
  return spans.map((span, index) =>
    span.kind === "bold" ? (
      // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
      <Text key={index} style={{ ...fontStyle(theme, 500), color: c.fg }}>
        {span.text}
      </Text>
    ) : span.kind === "code" ? (
      // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
      <Text key={index} style={{ fontFamily: MONO, fontSize: 13, color: c.fg }}>
        {span.text}
      </Text>
    ) : span.kind === "link" ? (
      <Text
        // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
        key={index}
        accessibilityRole="link"
        onPress={() => openLink(span.href)}
        style={{ color: c.link, textDecorationLine: "underline" }}
      >
        {span.text}
      </Text>
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- positional span of one message
      <Text key={index}>{span.text}</Text>
    ),
  );
}

/**
 * An agent's notification under its title: the subtitle, the message (short
 * paragraphs and bullets) and its facts as a quiet two-column list.
 */
function NotificationContent({ item }: { item: InboxEntry }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const blocks = parseNotificationText(item.body);
  // One label column for every fact, as wide as the longest label needs.
  const longest = Math.max(0, ...item.facts.map((fact) => fact.label.length));
  const labelWidth = Math.min(132, Math.max(56, Math.ceil(longest * 7.4) + 4));
  const text = { ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: c["fg-muted"] };
  return (
    <>
      {item.subtitle ? (
        <LabelText
          style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 20, color: c["fg-subtle"] }}
        >
          {item.subtitle}
        </LabelText>
      ) : null}
      {blocks.length > 0 ? (
        <View style={{ gap: 6, marginTop: 2 }}>
          {blocks.map((block, index) =>
            block.kind === "paragraph" ? (
              // oxlint-disable-next-line react/no-array-index-key -- positional block of one message
              <Text key={index} style={text}>
                <Spans spans={block.spans} />
              </Text>
            ) : (
              // oxlint-disable-next-line react/no-array-index-key -- positional block of one message
              <View key={index} style={{ gap: 2 }}>
                {block.items.map((spans, bullet) => (
                  // oxlint-disable-next-line react/no-array-index-key -- positional bullet of one list
                  <View key={bullet} style={{ flexDirection: "row", gap: 8 }}>
                    <View
                      style={{
                        width: 4,
                        height: 4,
                        borderRadius: 2,
                        marginTop: 8,
                        marginLeft: 2,
                        backgroundColor: c["fg-subtle"],
                      }}
                    />
                    <Text style={[text, { flex: 1 }]}>
                      <Spans spans={spans} />
                    </Text>
                  </View>
                ))}
              </View>
            ),
          )}
        </View>
      ) : null}
      {item.facts.length > 0 ? (
        <View style={{ marginTop: 8, gap: 2 }}>
          {item.facts.map((fact) => (
            <View key={fact.label} style={{ flexDirection: "row", gap: 16 }}>
              <LabelText
                style={{
                  ...fontStyle(theme),
                  width: labelWidth,
                  fontSize: 13,
                  lineHeight: 20,
                  color: c["fg-subtle"],
                }}
              >
                {fact.label}
              </LabelText>
              <LabelText
                style={{
                  ...fontStyle(theme),
                  flex: 1,
                  fontSize: 13,
                  lineHeight: 20,
                  color: c.fg,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {fact.value}
              </LabelText>
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}

/** Each revealed swipe action's width. */
const SWIPE_ACTION = 76;
/** A partial swipe past this opens the actions. */
const SWIPE_OPEN = 56;
/** A long swipe past this dismisses outright: just beyond the open actions,
 * so dismissing never needs a drag across the whole row. */
const SWIPE_FULL = SWIPE_ACTION * 2 + 20;
/** A quick leftward flick past one action's width also dismisses. */
const FLICK_VELOCITY = 1.1;

type SwipeAction = { label: string; icon: NativeIconName; color: string; onPress: () => void };

/**
 * A row that swipes like Mail: drag left to reveal Snooze and Dismiss, or keep
 * going to dismiss in one motion (a light haptic marks the point). Drags to the
 * right stay with the system back gesture.
 */
function SwipeRow(props: {
  children: ReactNode;
  snooze: SwipeAction;
  dismiss: SwipeAction;
  onThreshold?: (() => void) | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const x = useRef(new Animated.Value(0)).current;
  const width = useRef(0);
  const base = useRef(0);
  const full = useRef(false);
  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const settle = useCallback(
    (to: number) => {
      base.current = to;
      setOpen(to !== 0);
      Animated.spring(x, { toValue: to, useNativeDriver: true, bounciness: 0, speed: 18 }).start(
        () => {
          if (to === 0) setDragging(false);
        },
      );
    },
    [x],
  );
  const responder = useMemo(
    () =>
      PanResponder.create({
        // Clearly horizontal drags only: to the left from rest, either way once open.
        onMoveShouldSetPanResponderCapture: (_event, gesture) =>
          Math.abs(gesture.dx) > 10 &&
          Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.6 &&
          (gesture.dx < 0 || base.current !== 0),
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          x.stopAnimation();
          setDragging(true);
        },
        onPanResponderMove: (_event, gesture) => {
          const next = Math.min(0, base.current + gesture.dx);
          x.setValue(next);
          const past = next < -SWIPE_FULL;
          if (past !== full.current) {
            full.current = past;
            if (past) latest.current.onThreshold?.();
          }
        },
        onPanResponderRelease: (_event, gesture) => {
          const end = Math.min(0, base.current + gesture.dx);
          const flicked = gesture.vx < -FLICK_VELOCITY && end < -SWIPE_ACTION;
          if (full.current || flicked) {
            full.current = false;
            Animated.timing(x, {
              toValue: -(width.current || 400),
              duration: 160,
              useNativeDriver: true,
            }).start(() => {
              latest.current.dismiss.onPress();
              // Back in place in case the row stays (the dismissal failed).
              setTimeout(() => {
                x.setValue(0);
                base.current = 0;
                setOpen(false);
                setDragging(false);
              }, 800);
            });
            return;
          }
          settle(end < -SWIPE_OPEN && gesture.vx <= 0.3 ? -SWIPE_ACTION * 2 : 0);
        },
        onPanResponderTerminate: () => {
          full.current = false;
          settle(0);
        },
      }),
    [settle, x],
  );
  // Snooze rides along with the row's edge on a long swipe, then fades as
  // Dismiss takes the whole strip.
  const snoozeShift = x.interpolate({
    inputRange: [-SWIPE_ACTION * 2 - 1, -SWIPE_ACTION * 2, 0],
    outputRange: [-1, 0, 0],
    extrapolateLeft: "extend",
    extrapolateRight: "clamp",
  });
  const snoozeOpacity = x.interpolate({
    // Fully shown up to the Dismiss threshold, gone 24pt past it (ranges must increase).
    inputRange: [-SWIPE_FULL - 24, -SWIPE_FULL, 0],
    outputRange: [0, 1, 1],
    extrapolate: "clamp",
  });
  const button = (action: SwipeAction, after: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      onPress={() => {
        after();
        action.onPress();
      }}
      style={{
        width: SWIPE_ACTION,
        height: "100%",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        backgroundColor: action.color,
      }}
    >
      <Icon name={action.icon} size={18} color="#ffffff" />
      <Text style={{ ...fontStyle(theme, 600), fontSize: 13, color: "#ffffff" }}>
        {action.label}
      </Text>
    </Pressable>
  );
  return (
    <View
      onLayout={(event: LayoutChangeEvent) => {
        width.current = event.nativeEvent.layout.width;
      }}
      style={{ overflow: "hidden", borderRadius: theme.radius.md }}
    >
      {dragging || open ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            flexDirection: "row",
            justifyContent: "flex-end",
            backgroundColor: props.dismiss.color,
          }}
        >
          <Animated.View
            style={{ opacity: snoozeOpacity, transform: [{ translateX: snoozeShift }] }}
          >
            {button(props.snooze, () => settle(0))}
          </Animated.View>
          {button(props.dismiss, () => undefined)}
        </View>
      ) : null}
      <Animated.View
        {...responder.panHandlers}
        style={{ transform: [{ translateX: x }], backgroundColor: theme.colors.bg }}
      >
        {props.children}
        {open ? (
          // While open, a tap on the row closes the actions instead of opening it.
          <Pressable
            accessibilityLabel={t("native.timeline.inbox.closeActions")}
            onPress={() => settle(0)}
            style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
          />
        ) : null}
      </Animated.View>
    </View>
  );
}

function tomorrowMorning(): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(8, 0, 0, 0);
  return date;
}

export interface NativeInboxListProps {
  client: NativeInboxClient;
  inbox: ReturnType<typeof useNativeInbox>;
  /** Open the item's session (and its question or approval there). */
  onOpenSession: (item: InboxEntry) => void;
  /** Names for the workspace line when items span workspaces. */
  workspaceNames?: ReadonlyMap<string, string> | undefined;
  /** A short confirmation after an action ("Approved"). */
  onNotice?: ((message: string) => void) | undefined;
  /** A light haptic when a swipe passes the point where letting go acts. */
  onSwipeThreshold?: (() => void) | undefined;
}

/** What an approval's row adds to what a screen reader hears. */
function approvalSpoken(t: OpenGeniText, state: ApprovalRowState | null): string[] {
  if (!state) return [];
  return [
    ...state.facts.map((fact) => {
      const { shown, more } = shortRecipients(fact.people ? fact.values : []);
      const people = more > 0 ? [...shown, t("approvalRow.andMore", { more })] : shown;
      return `${fact.label}: ${(fact.people ? people : fact.values).join(", ")}`;
    }),
    ...[state.consequence, state.note].flatMap((line) => (line ? [line.replace(/\.$/, "")] : [])),
  ];
}

/** Who a waiting action reaches, what it warns of and why the row can't approve it. */
function ApprovalFacts({ state }: { state: ApprovalRowState | null }) {
  const theme = useNativeTimelineTheme();
  if (!state || (state.facts.length === 0 && !state.consequence && !state.note)) return null;
  const line = { ...fontStyle(theme), fontSize: 14, lineHeight: 20 };
  return (
    <View style={{ marginTop: 2, gap: 2 }}>
      {state.facts.map((fact) => (
        <ApprovalFact key={fact.path} fact={fact} />
      ))}
      {state.consequence ? (
        <Text style={{ ...line, color: theme.colors.fg }}>{state.consequence}</Text>
      ) : null}
      {state.note ? (
        <Text style={{ ...line, color: theme.colors["fg-muted"] }}>{state.note}</Text>
      ) : null}
    </View>
  );
}

function ApprovalFact({ fact }: { fact: ApprovalReachFact }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const [all, setAll] = useState(false);
  const { shown, more } = shortRecipients(fact.values);
  const short = fact.people && more > 0;
  return (
    <Text
      style={{ ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: c.fg }}
      // Never clipped when it may list people.
      {...(fact.people || isTargetFact(fact) ? {} : { numberOfLines: 3 })}
    >
      <Text style={{ color: c["fg-subtle"] }}>{fact.label}: </Text>
      {(short && !all ? shown : fact.values).join(", ")}
      {short ? (
        <>
          {" "}
          <Text
            accessibilityRole="button"
            onPress={() => setAll(!all)}
            style={{
              ...fontStyle(theme, 500),
              color: c["fg-muted"],
              textDecorationLine: "underline",
            }}
          >
            {all ? t("approvalRow.showLess") : t("approvalRow.andMore", { more })}
          </Text>
        </>
      ) : null}
    </Text>
  );
}

/** The Inbox's sections and rows; the host supplies the screen around it. */
export function NativeInboxList({
  client,
  inbox,
  onOpenSession,
  workspaceNames,
  onNotice,
  onSwipeThreshold,
}: NativeInboxListProps) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const openLink = useOpenNativeLink();
  const [busy, setBusy] = useState<Record<string, string>>({});
  // The row whose actions button has keyboard focus (Android keyboard or D-pad).
  const [keyboardMenu, setKeyboardMenu] = useState<string | null>(null);
  const now = Date.now();
  const items = useMemo(() => inbox.data?.items ?? [], [inbox.data]);
  // What each waiting action would do, so nobody approves it from its name alone.
  const approvals = useMemo(
    () =>
      items
        .filter((item) => item.kind === "approval" && !item.serverQuestion)
        .flatMap((item) =>
          item.sessionId === null
            ? []
            : {
                id: item.id,
                workspaceId: item.workspaceId,
                sessionId: item.sessionId,
                approvalId: item.sourceKey,
              },
        ),
    [items],
  );
  const outcomes = useListedApprovalOutcomes(client, approvals);
  /** What a waiting action's row says and offers, by the web inbox's rule. */
  const approvalState = (item: InboxEntry): ApprovalRowState | null =>
    item.kind === "approval" && !item.serverQuestion
      ? approvalRowState(outcomes[item.id], t)
      : null;
  const awake = items.filter((item) => !snoozedNow(item, now));
  // Most important first: what waits on the person, then agents' notes, then replies.
  // A connection card the agent waits on needs the person, as an approval does.
  const needsYou = awake.filter((item) => item.needsYou ?? inboxEntryNeedsYou(item));
  const fromAgents = awake.filter(
    (item) => item.kind === "notification" && !(item.needsYou ?? inboxEntryNeedsYou(item)),
  );
  const replies = awake.filter((item) => item.kind === "reply");
  const snoozed = items.filter((item) => snoozedNow(item, now));
  const spansWorkspaces = new Set(items.map((item) => item.workspaceId)).size > 1;

  // An agent's note is read once shown in full here (the dot stays for this
  // visit). A reply shows only its start, so it is read once opened, here or
  // in its session; reading never removes it.
  const shownUnread = useRef(new Set<string>());
  useEffect(() => {
    const unseen = items.filter(
      (item) => item.unread && item.kind !== "reply" && !shownUnread.current.has(item.id),
    );
    if (unseen.length === 0) return;
    for (const item of unseen) shownUnread.current.add(item.id);
    const timer = setTimeout(() => {
      for (const item of unseen)
        void client.updateInboxItem(item.id, { seen: true }).catch(() => undefined);
    }, 1500);
    return () => clearTimeout(timer);
  }, [client, items]);

  const leave = (item: InboxEntry) =>
    inbox.patch((current) => current.filter((each) => each.id !== item.id));

  // Opening an item reads it.
  const open = (item: InboxEntry) => {
    if (item.unread) {
      inbox.patch((current) =>
        current.map((each) => (each.id === item.id ? { ...each, unread: false } : each)),
      );
      void client.updateInboxItem(item.id, { seen: true }).catch(() => undefined);
    }
    // A notice about something other than a chat opens its link.
    if (item.sessionId === null) {
      if (item.link && /^https:\/\//iu.test(item.link.url)) openLink(item.link.url);
      return;
    }
    // Another member's private session would not open for this person.
    if (item.sessionAvailable === false) return;
    onOpenSession(item);
  };

  // Questions and approvals always come from a chat.
  const chatOf = (item: InboxEntry): string => {
    if (item.sessionId === null) throw new Error(t("native.timeline.inbox.tryAgain"));
    return item.sessionId;
  };

  const run = async (item: InboxEntry, label: string, action: () => Promise<void>) => {
    setBusy((current) => ({ ...current, [item.id]: label }));
    try {
      await action();
      void inbox.refresh();
    } catch (error) {
      Alert.alert(
        t("native.timeline.inbox.thatDidnTGoThrough"),
        error instanceof Error ? error.message : t("native.timeline.inbox.tryAgain"),
      );
    } finally {
      setBusy(({ [item.id]: _done, ...rest }) => rest);
    }
  };

  const decide = (item: InboxEntry, decision: "approve" | "reject") =>
    void run(item, decision, async () => {
      // Its account lacks the access: approving would use the decision up on a
      // call that is sure to fail. The chat can ask the provider first.
      const { getToolActionReview } = client;
      const missing =
        decision === "approve" && !item.serverQuestion && getToolActionReview
          ? await approvalAccessMissing(
              { getToolActionReview: getToolActionReview.bind(client) },
              {
                workspaceId: item.workspaceId,
                sessionId: chatOf(item),
                approvalId: item.sourceKey,
              },
            )
          : null;
      if (missing) {
        onNotice?.(accessNeededWording(t, missing).missingLine);
        open(item);
        return;
      }
      await client.sendApprovalDecision(item.workspaceId, chatOf(item), {
        approvalId: item.sourceKey,
        decision,
        // An MCP server's confirmation is answered for the question shown.
        ...(decision === "approve" && item.serverQuestion
          ? { elicitationRound: item.serverQuestion.round }
          : {}),
      });
      leave(item);
      onNotice?.(
        decision === "reject"
          ? t("native.timeline.inbox.denied")
          : item.serverQuestion
            ? t("native.timeline.inbox.allowed")
            : t("native.timeline.inbox.approved"),
      );
    });

  const choose = (item: InboxEntry, choice: { id: string; label: string }) =>
    void run(item, `choice:${choice.id}`, async () => {
      const request = await client.getHumanInputRequest(
        item.workspaceId,
        chatOf(item),
        item.sourceKey,
      );
      const question = request.questions[0];
      if (request.status !== "pending" || !question) {
        leave(item);
        onNotice?.(t("native.timeline.inbox.alreadyAnswered"));
        return;
      }
      await client.submitHumanInputResponse(item.workspaceId, chatOf(item), item.sourceKey, {
        outcome: "answered",
        answers: [{ questionId: question.id, values: [choice.id] }],
      });
      leave(item);
      onNotice?.(t("native.timeline.inbox.answeredLabel", { label: choice.label }));
    });

  const snooze = (item: InboxEntry, until: Date | null) =>
    void run(item, "snooze", async () => {
      const snoozedUntil = until ? until.toISOString() : null;
      inbox.patch((current) =>
        current.map((each) => (each.id === item.id ? { ...each, snoozedUntil } : each)),
      );
      await client.updateInboxItem(item.id, { snoozedUntil });
    });

  const dismiss = (item: InboxEntry) =>
    void run(item, "dismiss", async () => {
      leave(item);
      await client.updateInboxItem(item.id, { dismissed: true });
    });

  const showSheet = (
    title: string,
    actions: Array<{ label: string; run: () => void; destructive?: boolean }>,
  ) => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          options: [...actions.map((action) => action.label), t("native.timeline.inbox.cancel")],
          cancelButtonIndex: actions.length,
          destructiveButtonIndex: actions.findIndex((action) => action.destructive),
        },
        (index) => actions[index]?.run(),
      );
      return;
    }
    Alert.alert(title, undefined, [
      ...actions.map((action) => ({
        text: action.label,
        style: action.destructive ? ("destructive" as const) : ("default" as const),
        onPress: action.run,
      })),
      { text: t("native.timeline.inbox.cancel"), style: "cancel" as const },
    ]);
  };

  // A swipe toward the right snoozes: pick how long, or bring a snoozed one back.
  const swipeSnooze = (item: InboxEntry) => {
    if (snoozedNow(item, Date.now())) {
      snooze(item, null);
      onNotice?.(t("native.timeline.inbox.backInYourInbox"));
      return;
    }
    showSheet(t("native.timeline.inbox.snooze"), [
      {
        label: t("native.timeline.inbox.for1Hour"),
        run: () => snooze(item, new Date(Date.now() + 3_600_000)),
      },
      {
        label: t("native.timeline.inbox.untilTomorrowMorning"),
        run: () => snooze(item, tomorrowMorning()),
      },
    ]);
  };

  const openMenu = (item: InboxEntry) => {
    const isSnoozed = snoozedNow(item, Date.now());
    const actions: Array<{ label: string; run: () => void; destructive?: boolean }> = [
      { label: t("native.timeline.inbox.openSession"), run: () => open(item) },
      ...(isSnoozed
        ? [{ label: t("native.timeline.inbox.unsnooze"), run: () => snooze(item, null) }]
        : [
            {
              label: t("native.timeline.inbox.snoozeFor1Hour"),
              run: () => snooze(item, new Date(Date.now() + 3_600_000)),
            },
            {
              label: t("native.timeline.inbox.snoozeUntilTomorrow"),
              run: () => snooze(item, tomorrowMorning()),
            },
          ]),
      {
        label: isNeedsYouKind(item.kind)
          ? t("native.timeline.inbox.removeFromInbox")
          : t("native.timeline.inbox.dismiss"),
        run: () => dismiss(item),
        destructive: true,
      },
    ];
    showSheet(item.title, actions);
  };

  // Where it comes from; the time sits apart so a long session title never hides it.
  const meta = (item: InboxEntry): string =>
    inboxRowMeta(t, item, spansWorkspaces ? workspaceNames?.get(item.workspaceId) : undefined);

  const actions = (item: InboxEntry) => {
    const pending = busy[item.id];
    if (item.kind === "approval" && item.serverQuestion) {
      // A plain confirmation is answered here; fields are filled in the session.
      return (
        <>
          <Button
            label={
              pending === "reject"
                ? t("native.timeline.inbox.denying")
                : t("native.timeline.inbox.deny")
            }
            icon="x"
            disabled={Boolean(pending)}
            onPress={() => decide(item, "reject")}
          />
          {item.serverQuestion.kind === "confirm" ? (
            <Button
              label={
                pending === "approve"
                  ? t("native.timeline.inbox.allowing")
                  : t("native.timeline.inbox.allow")
              }
              icon="check"
              disabled={Boolean(pending)}
              onPress={() => decide(item, "approve")}
            />
          ) : (
            <Button
              label={t("native.timeline.inbox.answer")}
              disabled={Boolean(pending)}
              onPress={() => onOpenSession(item)}
            />
          )}
        </>
      );
    }
    const approval = approvalState(item);
    if (approval) {
      const { approve, deny } = approval;
      return (
        <>
          {deny ? (
            <Button
              label={
                pending === "reject"
                  ? t("native.timeline.inbox.denying")
                  : t("native.timeline.inbox.deny")
              }
              icon="x"
              disabled={Boolean(pending)}
              onPress={() => decide(item, "reject")}
            />
          ) : null}
          {approve === "offered" || approve === "loading" ? (
            <Button
              label={
                pending === "approve"
                  ? t("native.timeline.inbox.approving")
                  : t("native.timeline.inbox.approve")
              }
              icon="check"
              // Nobody approves an action before its row says what it does.
              disabled={approve === "loading" || Boolean(pending)}
              onPress={() => decide(item, "approve")}
            />
          ) : approve === "open-session" ? (
            <Button
              label={t("native.timeline.inbox.openSession")}
              disabled={Boolean(pending)}
              onPress={() => open(item)}
            />
          ) : null}
        </>
      );
    }
    if (item.kind === "question" && item.choices.length > 0) {
      return item.choices.map((choice) => (
        <Button
          key={choice.id}
          label={
            pending === `choice:${choice.id}` ? t("native.timeline.inbox.sending") : choice.label
          }
          disabled={Boolean(pending)}
          onPress={() => choose(item, choice)}
        />
      ));
    }
    if (item.kind === "question") {
      return (
        <Button
          label={t("native.timeline.inbox.answer")}
          disabled={Boolean(pending)}
          onPress={() => onOpenSession(item)}
        />
      );
    }
    if (item.kind === "notification" && item.link) {
      const url = item.link.url;
      return <Button label={item.link.label} icon="arrow-up-right" onPress={() => openLink(url)} />;
    }
    return null;
  };

  const row = (item: InboxEntry, index: number) => {
    const unread = !isNeedsYouKind(item.kind) && (item.unread || shownUnread.current.has(item.id));
    const rowActions = actions(item);
    return (
      <View key={item.id}>
        {index > 0 ? (
          <View style={{ height: 1, marginLeft: 48, backgroundColor: c.border }} />
        ) : null}
        <SwipeRow
          onThreshold={onSwipeThreshold}
          snooze={{
            label: snoozedNow(item, now)
              ? t("native.timeline.inbox.unsnooze")
              : t("native.timeline.inbox.snooze"),
            icon: "alarm-clock",
            color: c["status-waiting"],
            onPress: () => swipeSnooze(item),
          }}
          dismiss={{
            label: isNeedsYouKind(item.kind)
              ? t("native.timeline.inbox.remove")
              : t("native.timeline.inbox.dismiss"),
            icon: "x",
            color: c["danger-fill"],
            onPress: () => dismiss(item),
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[
              inboxRowSpokenLabel(t, item, meta(item), inboxRowWhen(t, item)),
              ...approvalSpoken(t, approvalState(item)),
            ].join(". ")}
            accessibilityHint={t("native.timeline.inbox.opensTheSession")}
            accessibilityActions={[
              {
                name: "snooze",
                label: snoozedNow(item, now)
                  ? t("native.timeline.inbox.unsnooze")
                  : t("native.timeline.inbox.snooze"),
              },
              {
                name: "dismiss",
                label:
                  item.kind === "notification"
                    ? t("native.timeline.inbox.dismiss")
                    : t("native.timeline.inbox.removeFromInbox"),
              },
            ]}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === "snooze") swipeSnooze(item);
              if (event.nativeEvent.actionName === "dismiss") dismiss(item);
            }}
            onPress={() => open(item)}
            onLongPress={() => openMenu(item)}
            style={({ pressed }) => ({
              flexDirection: "row",
              gap: 12,
              paddingVertical: 14,
              paddingHorizontal: 4,
              borderRadius: theme.radius.md,
              backgroundColor: pressed ? c.hover : "transparent",
            })}
          >
            <View style={{ width: 32, height: 32, marginTop: 1 }}>
              <View
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 10,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c["surface-2"],
                }}
              >
                <Icon
                  name={kindIcon(item)}
                  size={16}
                  color={
                    item.kind === "notification" && item.urgency === "time_sensitive"
                      ? c["status-waiting"]
                      : c["fg-muted"]
                  }
                />
              </View>
              {unread ? (
                <View
                  accessibilityLabel={t("native.timeline.inbox.unread")}
                  style={{
                    position: "absolute",
                    top: -3,
                    right: -3,
                    width: 10,
                    height: 10,
                    borderRadius: 5,
                    borderWidth: 2,
                    borderColor: c.bg,
                    backgroundColor: c.accent,
                  }}
                />
              ) : null}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              {/* The time sits beside the title, like Mail, so it never truncates. */}
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                <LabelText
                  lines={2}
                  style={{
                    ...fontStyle(theme, 500),
                    flex: 1,
                    fontSize: 15,
                    lineHeight: 20,
                    color: c.fg,
                  }}
                >
                  {item.title}
                </LabelText>
                <LabelText
                  // The time beside the title never crowds it out at large text sizes.
                  maxFontSizeMultiplier={1.5}
                  style={{
                    ...fontStyle(theme),
                    flexShrink: 0,
                    fontSize: 12,
                    lineHeight: 20,
                    fontVariant: ["tabular-nums"],
                    color: c["fg-subtle"],
                  }}
                >
                  {inboxRowWhen(t, item, { short: true })}
                </LabelText>
              </View>
              {item.kind === "notification" ? (
                <NotificationContent item={item} />
              ) : item.kind === "reply" && item.body ? (
                <Text
                  numberOfLines={2}
                  style={{
                    ...fontStyle(theme),
                    fontSize: 14,
                    lineHeight: 20,
                    color: c["fg-muted"],
                  }}
                >
                  {notificationPlainText(item.body)}
                </Text>
              ) : null}
              <ApprovalFacts state={approvalState(item)} />
              {meta(item) ? (
                <LabelText
                  style={{
                    ...fontStyle(theme),
                    marginTop: 2,
                    fontSize: 12,
                    lineHeight: 18,
                    color: c["fg-subtle"],
                  }}
                >
                  {meta(item)}
                </LabelText>
              ) : null}
              {rowActions ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                  {rowActions}
                </View>
              ) : null}
            </View>
            {Platform.OS === "android" ? (
              // A keyboard or D-pad can't long-press or swipe, and TalkBack has the
              // row's actions: this button shows only while it has keyboard focus.
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("native.timeline.inbox.moreActionsForTitle", {
                  title: item.title,
                })}
                importantForAccessibility="no"
                focusable
                onFocus={() => setKeyboardMenu(item.id)}
                onBlur={() => setKeyboardMenu((id) => (id === item.id ? null : id))}
                onPress={() => openMenu(item)}
                style={{
                  width: 32,
                  height: 32,
                  marginTop: -4,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 10,
                  backgroundColor: c["surface-3"],
                  // Focused, it takes its own slot at the end of the row, so
                  // the title and time stay visible. Unfocused it takes no room
                  // and no taps: a tap there opens the row as before.
                  ...(keyboardMenu === item.id
                    ? {}
                    : {
                        position: "absolute" as const,
                        top: 8,
                        right: 0,
                        opacity: 0,
                        pointerEvents: "none" as const,
                      }),
                }}
              >
                <Icon name="ellipsis" size={16} color={c.fg} />
              </Pressable>
            ) : null}
          </Pressable>
        </SwipeRow>
      </View>
    );
  };

  const section = (title: string, list: InboxEntry[], first: boolean) =>
    list.length === 0 ? null : (
      <View key={title} style={{ marginTop: first ? 16 : 32 }}>
        <View style={{ paddingHorizontal: 2 }}>
          <SectionLabel>{title}</SectionLabel>
        </View>
        {list.map(row)}
      </View>
    );

  // A failed first load says so, rather than claiming nothing waits.
  if (!inbox.data && inbox.error && !inbox.loading) {
    return (
      <View style={{ alignItems: "center", paddingTop: 72, paddingHorizontal: 32, gap: 12 }}>
        <Text style={{ ...fontStyle(theme, 600), fontSize: 16, color: c.fg, textAlign: "center" }}>
          {t("native.timeline.inbox.couldnTLoadYourInbox")}
        </Text>
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 14,
            lineHeight: 20,
            color: c["fg-muted"],
            textAlign: "center",
          }}
        >
          {t("native.timeline.inbox.checkYourConnectionOrThis")}
        </Text>
        <Button label={t("native.timeline.inbox.tryAgain")} onPress={() => void inbox.refresh()} />
      </View>
    );
  }

  if (awake.length === 0 && snoozed.length === 0) {
    return (
      <View style={{ alignItems: "center", paddingTop: 72, paddingHorizontal: 32, gap: 10 }}>
        <View
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: withAlpha(c["fg-muted"], 0.08),
          }}
        >
          <Icon name="inbox" size={20} color={c["fg-muted"]} />
        </View>
        <Text style={{ ...fontStyle(theme, 600), fontSize: 16, color: c.fg, textAlign: "center" }}>
          {inbox.loading
            ? t("native.timeline.inbox.loadingYourInbox")
            : t("native.timeline.inbox.nothingIsWaitingOnYou")}
        </Text>
        {inbox.loading ? null : (
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 14,
              lineHeight: 20,
              color: c["fg-muted"],
              textAlign: "center",
            }}
          >
            {t("native.timeline.inbox.whenAnAgentAsksYou")}
          </Text>
        )}
      </View>
    );
  }

  return (
    <View>
      {section(t("native.timeline.inbox.needsYou"), needsYou, true)}
      {section(t("native.timeline.inbox.fromYourAgents"), fromAgents, needsYou.length === 0)}
      {section(
        t("native.timeline.inbox.replies"),
        replies,
        needsYou.length === 0 && fromAgents.length === 0,
      )}
      {awake.length === 0 ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 14,
            color: c["fg-muted"],
            marginTop: 8,
            paddingHorizontal: 4,
          }}
        >
          {t("native.timeline.inbox.nothingNeedsYouRightNow")}
        </Text>
      ) : null}
      {section(t("native.timeline.inbox.snoozed"), snoozed, awake.length === 0)}
    </View>
  );
}
