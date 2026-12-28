// An approval in the inbox says who the action reaches before it offers
// Approve: an email's recipients and subject, a meeting's guests, a channel.
// The facts come from the action's saved review, by the same rules and in the
// same words as the web Inbox and the chat's own card.
import {
  followApprovalReview,
  inboxApprovalState,
  isTargetFact,
  shortRecipients,
  useChangedToolReviews,
  type ApprovalReachFact,
  type ApprovalReviewOutcome,
  type InboxApprovalState,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import type { InboxEntry } from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Pressable, Text, View, useWindowDimensions, type Animated } from "react-native";

import { ClampedText } from "./decision-card";
import type { NativeInboxClient } from "./inbox-state";
import { withAlpha } from "./primitives";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { TEXT_CONTROL_SLOP } from "./touch-target";

/** Details are read once the row is this close to the screen, as on the web. */
const NEAR_SCREEN = 200;
/** A host whose client can't read details decides from the row's title, as it always has. */
const WITHOUT_DETAILS: InboxApprovalState = { facts: [], approve: "offered", deny: true };

/** Which of a row's facts show everyone they name, by the fact's path. */
export type ExpandedFacts = {
  has: (path: string) => boolean;
  toggle: (path: string) => void;
};

/**
 * An approval's row, with its review read once it is on screen (or about to
 * be) and kept while the row stays, so refreshing the inbox doesn't read it
 * again. Without `scrollOffset` it is read at once.
 */
export function InboxApproval({
  client,
  item,
  scrollOffset,
  children,
}: {
  client: NativeInboxClient;
  item: InboxEntry;
  scrollOffset: Animated.Value | undefined;
  children: (state: InboxApprovalState, expanded: ExpandedFacts) => ReactNode;
}) {
  const t = useOpenGeniText();
  const { height: screen } = useWindowDimensions();
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [near, setNear] = useState(scrollOffset === undefined);
  const [outcome, setOutcome] = useState<ApprovalReviewOutcome>();
  const [open, setOpen] = useState<readonly string[]>([]);
  const expanded: ExpandedFacts = {
    has: (path) => open.includes(path),
    toggle: (path) =>
      setOpen((paths) =>
        paths.includes(path) ? paths.filter((each) => each !== path) : [...paths, path],
      ),
  };
  const check = useCallback(() => {
    ref.current?.measureInWindow((_x, y, _width, height) => {
      // A row that can't be measured reads its details rather than waiting for good.
      if (!height || (y < screen + NEAR_SCREEN && y + height > -NEAR_SCREEN)) setNear(true);
    });
  }, [screen]);
  useEffect(() => {
    if (near || !scrollOffset) return;
    const id = scrollOffset.addListener(check);
    return () => scrollOffset.removeListener(id);
  }, [near, scrollOffset, check]);
  // The list can move without a scroll: rows above it leave, or a section shrinks.
  const laidOut = useRef(false);
  useEffect(() => {
    if (!near && laidOut.current) check();
  });
  const { workspaceId, sessionId, sourceKey } = item;
  const changed = useChangedToolReviews()(sourceKey);
  const readsDetails = client.getToolActionReview !== undefined;
  useEffect(() => {
    if (!near || !readsDetails) return;
    return followApprovalReview(
      sourceKey,
      async () => {
        if (!client.getToolActionReview || sessionId === null)
          throw new Error("This action's details can't be read here.");
        return client.getToolActionReview(workspaceId, sessionId, sourceKey);
      },
      setOutcome,
    );
  }, [client, near, readsDetails, workspaceId, sessionId, sourceKey]);
  return (
    <View
      ref={ref}
      // Kept as a native view on Android, so it can be measured.
      collapsable={false}
      onLayout={() => {
        laidOut.current = true;
        if (!near) check();
      }}
    >
      {children(
        readsDetails ? inboxApprovalState(outcome, t, { changed }) : WITHOUT_DETAILS,
        expanded,
      )}
    </View>
  );
}

/** Who a fact names, as the row starts out: "a, b, c" and how many more. */
function startOf(fact: ApprovalReachFact) {
  const { shown, more } = fact.people
    ? shortRecipients(fact.values)
    : { shown: fact.values, more: 0 };
  return { names: shown.join(", "), more };
}

/** What shows or hides the rest of a fact, in words that also make sense away from it. */
function expander(t: OpenGeniText, fact: ApprovalReachFact, expanded: ExpandedFacts) {
  if (!fact.people && !isTargetFact(fact)) return null;
  const { more } = startOf(fact);
  if (more === 0) return null;
  const open = expanded.has(fact.path);
  return {
    name: `expand:${fact.path}`,
    label: open
      ? t("approvalReach.labelShowLess", { label: fact.label })
      : t("approvalReach.labelAndMore", { label: fact.label, more }),
    open,
    more,
    onPress: () => expanded.toggle(fact.path),
  };
}

/** The "and 9 more" buttons of a row, as a screen reader's actions on it. */
export function inboxApprovalExpanders(
  t: OpenGeniText,
  state: InboxApprovalState,
  expanded: ExpandedFacts,
) {
  return state.facts.flatMap((fact) => expander(t, fact, expanded) ?? []);
}

/**
 * The facts and lines as VoiceOver hears them with the row. Everyone is named,
 * whether or not the row shows them all.
 */
export function inboxApprovalSpoken(t: OpenGeniText, state: InboxApprovalState): string[] {
  return [
    ...state.facts.map((fact) => `${fact.label}: ${fact.values.join(", ")}`),
    ...[state.message, state.consequence, state.note, state.more].flatMap((line) =>
      line ? [line.replace(/\.$/, "")] : [],
    ),
  ];
}

/** A press within the row's text, as the web's inline links look. */
const underlined = (color: string) => ({
  color,
  textDecorationLine: "underline" as const,
  textDecorationColor: withAlpha(color, 0.4),
});

function FactValue({ fact, expanded }: { fact: ApprovalReachFact; expanded: ExpandedFacts }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const text = { ...fontStyle(theme), fontSize: 13, lineHeight: 20, color: c.fg };
  // Never clipped when it may list people.
  if (!fact.people && !isTargetFact(fact)) {
    return (
      <ClampedText
        text={fact.values.join(", ")}
        lines={3}
        style={text}
        showAll={t("toolActionReview.showAll")}
        showLess={t("toolActionReview.showLess")}
      />
    );
  }
  const rest = expander(t, fact, expanded);
  return (
    <>
      <Text style={text}>{rest?.open ? fact.values.join(", ") : startOf(fact).names}</Text>
      {rest ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={rest.label}
          accessibilityState={{ expanded: rest.open }}
          hitSlop={TEXT_CONTROL_SLOP}
          onPress={rest.onPress}
          style={({ pressed }) => ({ alignSelf: "flex-start", opacity: pressed ? 0.7 : 1 })}
        >
          <Text
            style={{
              ...text,
              ...fontStyle(theme, 500),
              ...underlined(c["fg-muted"]),
            }}
          >
            {rest.open
              ? t("toolActionReview.showLess")
              : t("approvalReach.andMore", { more: rest.more })}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

/** Who the action reaches, what it warns of, why Approve isn't offered and what the row leaves out. */
export function InboxApprovalFacts({
  state,
  expanded,
  onOpen,
}: {
  state: InboxApprovalState;
  expanded: ExpandedFacts;
  /** Opens the chat; without it nothing leads there. */
  onOpen: (() => void) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { fontScale = 1 } = useWindowDimensions();
  const text = { ...fontStyle(theme), fontSize: 13, lineHeight: 20 };
  // One label column for every fact, as wide as the longest label needs.
  const longest = Math.max(0, ...state.facts.map((fact) => fact.label.length));
  const labelWidth = Math.min(132, Math.max(56, Math.ceil(longest * 7.4) + 4)) * fontScale;
  return (
    <>
      {state.facts.length > 0 ? (
        <View style={{ marginTop: 4, marginBottom: 2, gap: 2 }}>
          {state.facts.map((fact) => (
            <View key={fact.path} style={{ flexDirection: "row", gap: 16 }}>
              <Text style={{ ...text, width: labelWidth, maxWidth: "45%", color: c["fg-subtle"] }}>
                {fact.label}
              </Text>
              <View style={{ flex: 1, minWidth: 0 }}>
                <FactValue fact={fact} expanded={expanded} />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {state.message ? (
        <Text style={{ ...text, marginTop: 2, color: c.fg }}>{state.message}</Text>
      ) : null}
      {state.consequence ? (
        <Text style={{ ...text, marginTop: 2, color: c.fg }}>{state.consequence}</Text>
      ) : null}
      {state.note ? (
        <Text style={{ ...text, marginTop: 2, color: c["fg-muted"] }}>{state.note}</Text>
      ) : null}
      {state.more && onOpen ? (
        <Pressable
          accessibilityRole="link"
          hitSlop={TEXT_CONTROL_SLOP}
          onPress={onOpen}
          style={({ pressed }) => ({
            alignSelf: "flex-start",
            marginTop: 2,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Text style={{ ...text, ...fontStyle(theme, 500), ...underlined(c["fg-muted"]) }}>
            {state.more}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}
