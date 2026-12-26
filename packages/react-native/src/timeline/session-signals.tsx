import type {
  ClientModel,
  ChatLineageNode as LineageNode,
  SessionBackgroundCommand,
} from "@opengeni/sdk";
import type { UseGoalResult } from "@opengeni/react/session";
import {
  sessionAgentAttention,
  sessionAgentsSignal,
  sessionGoalStateLabel,
} from "@opengeni/react/session-agents-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  Text,
  View,
  type TextStyle,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { Button } from "./controls";
import { Icon, type NativeIconName } from "./icon";
import { SessionRow } from "./session-list";
import { BottomSheet, BottomSheetScrollView } from "./sheet";
import { useLiquidGlass } from "./scroll-edge";
import { fontStyle, useNativeTimelineTheme, type NativeTimelineTheme } from "./theme";
import { useNativeTimelineMessages } from "./messages";
import { sessionArchived } from "@opengeni/react/timeline-model";
import { TEXT_CONTROL_SLOP } from "./touch-target";
import { blendOver } from "./primitives";

/** True where the signals share their row (beside the queue): icon chips only. */
export const CompactSignalsContext = createContext(false);
/**
 * Room around the chips inside their scrolling row, so it never clips their
 * shadows or their touch slop: a 30pt chip plus 7pt on each side is a whole
 * 44pt target (a scroll view drops touches outside its own bounds).
 */
export const SIGNAL_SHADOW_ROOM_PX = 7;

/* ----------------------------------------------------------------------------
   The web session chrome's goal, agents and commands segments: one row of
   quiet chips above the composer, each opening its panel as a sheet. A chip
   appears only when there is something to show.
   -------------------------------------------------------------------------- */

export interface SessionCommandsSource {
  commands: SessionBackgroundCommand[];
  loading: boolean;
  error: Error | null;
  cancel: (commandId: string) => Promise<void>;
}

/** What waits for the person in a chat and the chats below it, for a host that has decision cards. */
export type SessionWaitingCards = {
  count: number;
  /** Shows them. */
  onOpen: () => void;
};

export function SessionSignals(props: {
  /** Leads the row while something waits. */
  waitingCards?: SessionWaitingCards | null | undefined;
  goal?: UseGoalResult | null | undefined;
  agents: readonly LineageNode[];
  commandsCount: number;
  /** Mounted only while the commands sheet is open, so a closed chip never polls. */
  renderCommands: (close: () => void) => ReactNode;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  models?: readonly ClientModel[] | undefined;
  readOnly?: boolean | undefined;
}) {
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  // Beside the queue the row is shared: chips keep only their icon, count and dot.
  const compact = useContext(CompactSignalsContext);
  const [open, setOpen] = useState<"goal" | "agents" | "commands" | null>(null);
  const goal = props.goal?.goal ?? null;
  const agents = sessionAgentsSignal(t, props.agents);
  const cards = props.waitingCards?.count ? props.waitingCards : null;
  if (!cards && !goal && !agents && props.commandsCount === 0) return null;
  const close = () => setOpen(null);
  return (
    <>
      <ChipRow>
        {cards ? (
          <Chip
            icon="layers"
            label={t("decisionCards.chatCards", { count: cards.count })}
            spoken={t("decisionCards.chatCardsLabel", { count: cards.count })}
            count={cards.count}
            tone="waiting"
            compact={compact}
            onPress={cards.onOpen}
          />
        ) : null}
        {goal ? (
          <Chip
            icon="target"
            label={m.goal}
            detail={sessionGoalStateLabel(t, goal)}
            tone={goal.status === "active" ? "running" : "neutral"}
            compact={compact}
            onPress={() => setOpen("goal")}
          />
        ) : null}
        {agents ? (
          <Chip
            icon="bot"
            label={t("counts.agents", { count: agents.count })}
            count={agents.count}
            detail={agents.detail}
            tone={agents.tone}
            compact={compact}
            onPress={() => setOpen("agents")}
          />
        ) : null}
        {props.commandsCount > 0 ? (
          <Chip
            icon="terminal"
            label={t("counts.commands", { count: props.commandsCount })}
            count={props.commandsCount}
            detail={m.running}
            tone="running"
            compact={compact}
            onPress={() => setOpen("commands")}
          />
        ) : null}
      </ChipRow>

      <BottomSheet open={open === "goal"} onClose={close} accessibilityLabel={m.goal}>
        {goal && props.goal ? <GoalPanel goal={props.goal} readOnly={props.readOnly} /> : null}
      </BottomSheet>
      <BottomSheet open={open === "agents"} onClose={close} accessibilityLabel={m.agents}>
        <SheetTitle>{m.agents}</SheetTitle>
        <BottomSheetScrollView style={{ paddingHorizontal: 12 }}>
          {/* Newest first, as the server lists them and the sidebar orders chats. */}
          {props.agents.map((node) => (
            <AgentNode
              key={node.session.id}
              node={node}
              models={props.models ?? []}
              onOpen={(sessionId) => {
                close();
                props.onOpenSession?.(sessionId);
              }}
            />
          ))}
        </BottomSheetScrollView>
      </BottomSheet>
      <BottomSheet open={open === "commands"} onClose={close} accessibilityLabel={m.commands}>
        <SheetTitle>{m.commands}</SheetTitle>
        {open === "commands" ? props.renderCommands(close) : null}
      </BottomSheet>
    </>
  );
}

const EDGE_PX = 20;

/** The chips in one row that scrolls sideways, fading out where more of it follows. */
function ChipRow({ children }: { children: ReactNode }) {
  const glass = useLiquidGlass();
  const at = useRef({ x: 0, room: 0, width: 0 });
  const [more, setMore] = useState({ before: false, after: false });
  const measured = (now: Partial<typeof at.current>) => {
    const { room, width, x } = Object.assign(at.current, now);
    // The room around the chips has nothing to show.
    const before = x > SIGNAL_SHADOW_ROOM_PX;
    const after = room > 0 && x + room < width - SIGNAL_SHADOW_ROOM_PX;
    setMore((was) => (was.before === before && was.after === after ? was : { before, after }));
  };
  return (
    <View style={{ flexGrow: 0, flexShrink: 1 }}>
      <ScrollView
        horizontal
        // A chip works at the first tap while the person is writing too.
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={32}
        onLayout={(event) => measured({ room: event.nativeEvent.layout.width })}
        onContentSizeChange={(width) => measured({ width })}
        onScroll={(event) => measured({ x: event.nativeEvent.contentOffset.x })}
        contentContainerStyle={{ gap: 6, alignItems: "center", padding: SIGNAL_SHADOW_ROOM_PX }}
        style={{ flexGrow: 0, flexShrink: 1 }}
      >
        {children}
      </ScrollView>
      {/* Only over the screen's own fade: it would show as a patch over the conversation. */}
      {glass && more.before ? <Edge side="left" /> : null}
      {glass && more.after ? <Edge side="right" /> : null}
    </View>
  );
}

function Edge({ side }: { side: "left" | "right" }) {
  const { bg } = useNativeTimelineTheme().colors;
  const id = useId();
  const [from, to] = side === "left" ? [1, 0] : [0, 1];
  return (
    <Svg
      pointerEvents="none"
      width={EDGE_PX}
      height="100%"
      style={{ position: "absolute", top: 0, bottom: 0, [side]: 0 }}
    >
      <Defs>
        <LinearGradient id={id} x1="0" y1="0" x2="1" y2="0">
          <Stop offset="0" stopColor={bg} stopOpacity={from} />
          <Stop offset="1" stopColor={bg} stopOpacity={to} />
        </LinearGradient>
      </Defs>
      <Rect x="0" y="0" width={EDGE_PX} height="100%" fill={`url(#${id})`} />
    </Svg>
  );
}

function Chip(props: {
  icon: NativeIconName;
  label: string;
  count?: number | undefined;
  /** What a screen reader says after the label. */
  detail?: string | undefined;
  /** What it says instead of both. */
  spoken?: string | undefined;
  tone: "running" | "waiting" | "neutral";
  compact?: boolean | undefined;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const toneColor =
    props.tone === "running"
      ? c["status-running"]
      : props.tone === "waiting"
        ? c["status-waiting"]
        : c["fg-subtle"];
  // Compact on the phone: the status reads from the dot (and the sheet); the
  // word stays in the accessibility label. 30pt tall, 44pt to touch.
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.spoken ?? `${props.label}, ${props.detail ?? ""}`}
      onPress={() => {
        // What it opens comes over the message box.
        Keyboard.dismiss();
        props.onPress();
      }}
      hitSlop={{ top: 7, bottom: 7, left: 3, right: 3 }}
      style={({ pressed }) => [
        signalChipStyle(theme, pressed),
        props.compact ? { paddingHorizontal: 9, gap: 4 } : null,
      ]}
    >
      <Icon scaleWithText name={props.icon} size={13} color={c["fg-muted"]} />
      {props.compact ? (
        props.count !== undefined ? (
          <Text style={signalChipText(theme)}>{props.count}</Text>
        ) : null
      ) : (
        <Text style={signalChipText(theme)}>{props.label}</Text>
      )}
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor }} />
    </Pressable>
  );
}

/**
 * One sub-agent, as the web agents panel lists it: its status, title, model and
 * last update, or the word to act on (Needs you · 10h, Failed, Stuck, Paused).
 * Its own agents fold under it behind a count, one level deep like the web.
 */
function AgentNode(props: {
  node: LineageNode;
  models: readonly ClientModel[];
  onOpen: (sessionId: string) => void;
  nested?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const [expanded, setExpanded] = useState(false);
  const { session, children } = props.node;
  // Cancel and Archive also pause the chat's work; neither reads as paused.
  const paused =
    session.status !== "cancelled" &&
    !sessionArchived(session) &&
    session.effectiveControl.state !== "active";
  const attention = sessionAgentAttention(t, session, paused);
  const count = children.length;
  return (
    <View style={props.nested ? { paddingLeft: 18 } : undefined}>
      <SessionRow
        session={session}
        models={props.models}
        attention={attention}
        onPress={() => props.onOpen(session.id)}
      />
      {count > 0 && !props.nested ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={t("counts.agents", { count })}
            onPress={() => setExpanded((value) => !value)}
            hitSlop={TEXT_CONTROL_SLOP}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              alignSelf: "flex-start",
              marginLeft: 24,
              marginBottom: 6,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: theme.radius.md,
              backgroundColor: pressed ? c.hover : "transparent",
            })}
          >
            <Icon
              scaleWithText
              name={expanded ? "chevron-down" : "chevron-right"}
              size={12}
              color={c["fg-subtle"]}
            />
            <Text style={{ ...fontStyle(theme, 500), fontSize: 12, color: c["fg-muted"] }}>
              {t("counts.agents", { count })}
            </Text>
          </Pressable>
          {expanded
            ? children.map((child) => (
                <AgentNode
                  key={child.session.id}
                  node={child}
                  models={props.models}
                  onOpen={props.onOpen}
                  nested
                />
              ))
            : null}
        </>
      ) : null}
    </View>
  );
}

function SheetTitle({ children }: { children: string }) {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      accessibilityRole="header"
      style={{
        ...fontStyle(theme, 600),
        fontSize: 17,
        color: theme.colors.fg,
        paddingHorizontal: 20,
        paddingBottom: 8,
      }}
    >
      {children}
    </Text>
  );
}

function GoalPanel({ goal, readOnly }: { goal: UseGoalResult; readOnly?: boolean | undefined }) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  const c = theme.colors;
  const record = goal.goal!;
  const body = { ...fontStyle(theme, 400), fontSize: 15, lineHeight: 22, color: c.fg };
  const label = { ...fontStyle(theme, 600), fontSize: 12, color: c["fg-subtle"] };
  return (
    <BottomSheetScrollView
      contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 12, gap: 14 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ ...fontStyle(theme, 600), fontSize: 17, color: c.fg }}>{m.goal}</Text>
        <Text style={{ ...fontStyle(theme, 500), fontSize: 13, color: c["fg-muted"] }}>
          {sessionGoalStateLabel(t, record)}
        </Text>
      </View>
      <View style={{ gap: 4 }}>
        <Text style={label}>{t("native.timeline.sessionSignals.objective")}</Text>
        <Text style={body} selectable>
          {record.text}
        </Text>
      </View>
      {record.successCriteria ? (
        <View style={{ gap: 4 }}>
          <Text style={label}>{t("native.timeline.sessionSignals.doneWhen")}</Text>
          <Text style={body} selectable>
            {record.successCriteria}
          </Text>
        </View>
      ) : null}
      {record.status === "paused" && record.rationale ? (
        <View style={{ gap: 4 }}>
          <Text style={label}>{t("native.timeline.sessionSignals.whyItPaused")}</Text>
          <Text style={body}>{record.rationale}</Text>
        </View>
      ) : null}
      {record.status === "completed" && record.evidence ? (
        <View style={{ gap: 4 }}>
          <Text style={label}>{t("native.timeline.sessionSignals.evidence")}</Text>
          <Text style={body}>{record.evidence}</Text>
        </View>
      ) : null}
      {!readOnly && record.status !== "completed" ? (
        <View style={{ flexDirection: "row", gap: 8 }}>
          {record.status === "active" ? (
            <Button
              label={m.pauseGoal}
              icon="pause"
              busy={goal.updating}
              onPress={() => void goal.pause()}
            />
          ) : (
            <Button
              label={m.resumeGoal}
              icon="play"
              variant="primary"
              busy={goal.updating}
              onPress={() => void goal.resume()}
            />
          )}
        </View>
      ) : null}
      {goal.mutationError ? (
        <Text style={{ ...body, color: c["status-failed"] }}>{goal.mutationError.message}</Text>
      ) : null}
    </BottomSheetScrollView>
  );
}

/** The web commands panel: each running command with its state and a Stop action. */
export function SessionCommandsList({
  commands,
  readOnly,
}: {
  commands: SessionCommandsSource;
  readOnly?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  if (commands.loading && commands.commands.length === 0) {
    return <ActivityIndicator style={{ padding: 24 }} />;
  }
  if (commands.commands.length === 0) {
    return (
      <Text style={{ ...fontStyle(theme, 400), color: c["fg-muted"], padding: 20 }}>
        {t("native.timeline.sessionSignals.noCommandsAreRunning")}
      </Text>
    );
  }
  return (
    <BottomSheetScrollView
      contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 12 }}
    >
      {commands.commands.map((command) => {
        const running = command.state === "running";
        return (
          <View
            key={command.id}
            style={{
              gap: 6,
              padding: 12,
              borderRadius: theme.radius.md,
              backgroundColor: c["surface-2"],
            }}
          >
            <Text
              numberOfLines={3}
              style={{ ...fontStyle(theme, 400, "mono"), fontSize: 13, color: c.fg }}
            >
              {`$ ${command.commandPreview}`}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                style={{ ...fontStyle(theme, 400), fontSize: 12, color: c["fg-muted"], flex: 1 }}
              >
                {command.provider === "connected_machine" ? m.onMachine : m.inSandbox} ·{" "}
                {command.state === "stopping" ? m.stopping : running ? m.running : m.finished}
              </Text>
              {running && !readOnly ? (
                <Button
                  label={m.stop}
                  icon="square"
                  size="sm"
                  onPress={() => void commands.cancel(command.id)}
                />
              ) : null}
            </View>
          </View>
        );
      })}
    </BottomSheetScrollView>
  );
}

/**
 * The compact signal chip shared by goal, agents, commands and the queue. It
 * floats over the conversation, so it stays opaque when pressed and carries
 * the jump buttons' quiet edge and shadow.
 */
export function signalChipStyle(theme: NativeTimelineTheme, pressed: boolean) {
  const c = theme.colors;
  return {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 5,
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: pressed ? c["border-strong"] : c.border,
    backgroundColor: pressed ? blendOver(c["surface-2"], c.fg, 0.06) : c["surface-2"],
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  };
}

export function signalChipText(theme: NativeTimelineTheme): TextStyle {
  return { ...fontStyle(theme, 500), fontSize: 13, color: theme.colors.fg };
}
