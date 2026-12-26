import type { ClientModel, ChatSession as Session, SessionListEntry } from "@opengeni/sdk";
import {
  SESSION_STATUS_BADGE,
  SESSION_STATUS_PRESENTATION,
  type SessionDisplayStatus,
} from "@opengeni/react/timeline-model";
import {
  creatorAnnouncement,
  creatorHue,
  creatorInitials,
  type CreatorRef,
} from "@opengeni/react/app/lib/creator-initials";
import { MODEL_MARK_PATHS, modelMarkVendor } from "@opengeni/react/model-mark-paths";
import { oklchToHex } from "@opengeni/react/session-avatar-model";
import { projectClientModelRows } from "@opengeni/react/model-policy";
import {
  recentSessionModelPresentation,
  recentSessionStatus,
  relativeTimeLabel,
  scheduledRunsOf,
  scheduledTaskIdOf,
  sessionDisplayTitle,
  sessionRepoLabel,
  type SessionListRow,
  type SessionStatusTone,
} from "@opengeni/react/session-list-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useEffect, useMemo } from "react";
import {
  ActionSheetIOS,
  Alert,
  Platform,
  Pressable,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { Icon, useTextScale } from "./icon";
import { useNativeTimelineMessages } from "./messages";
import { withAlpha } from "./primitives";
import { SessionAvatar, type SessionAvatarClient, type SessionAvatarProps } from "./session-avatar";
import { BAR_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme, type WebColorToken } from "./theme";
import { LabelText } from "./label-text";
import { MIN_TOUCH_TARGET } from "./touch-target";

/* ----------------------------------------------------------------------------
   The web app's session list rows at phone width (Recent sessions on the
   home canvas): status dot, title, maker mark + catalog model label, and a
   compact relative time. Ordering and labels come from the shared
   session-list model so web and native read identically.
   -------------------------------------------------------------------------- */

const TONE_COLOR: Record<SessionStatusTone, WebColorToken> = {
  queued: "status-queued",
  running: "status-running",
  waiting: "status-waiting",
  idle: "status-idle",
  failed: "status-failed",
  cancelled: "status-cancelled",
};

/** The web StatusDot: an 8pt dot with a gentle pulse for live states. */
export function StatusDot({
  tone,
  pulse,
  size = 8,
}: {
  tone: SessionStatusTone;
  pulse?: boolean;
  size?: number;
}) {
  const theme = useNativeTimelineTheme();
  const reduceMotion = useReducedMotion();
  const opacity = useSharedValue(1);
  useEffect(() => {
    if (!pulse || reduceMotion) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    // Tailwind animate-pulse: 2s, cubic-bezier(0.4, 0, 0.6, 1), 1 → 0.5 → 1.
    opacity.value = withRepeat(
      withTiming(0.5, { duration: 1000, easing: Easing.bezier(0.4, 0, 0.6, 1) }),
      -1,
      true,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, pulse, reduceMotion]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: theme.colors[TONE_COLOR[tone]],
        },
        style,
      ]}
    />
  );
}

/** The model maker's logo (OpenAI, Claude, Grok) with the web's neutral fallback. */
export function ModelMark({
  model,
  size = 12,
  color,
  scaleWithText,
}: {
  model: string;
  size?: number;
  color: string;
  /** Grow with the system text size beside a label, as {@link Icon} does. */
  scaleWithText?: boolean | number | undefined;
}) {
  const scaled = useTextScale(typeof scaleWithText === "number" ? scaleWithText : undefined);
  const vendor = modelMarkVendor(model);
  if (!vendor)
    return <Icon name="sparkles" size={size} color={color} scaleWithText={scaleWithText} />;
  const shown = scaleWithText ? scaled(size) : size;
  return (
    <Svg width={shown} height={shown} viewBox="0 0 24 24" accessibilityElementsHidden>
      <Path d={MODEL_MARK_PATHS[vendor]} fill={color} />
    </Svg>
  );
}

/**
 * The round chip saying who started a chat, as the web sidebar draws it.
 * Nothing for automations, API keys and people without a name. Its row says
 * the name to screen readers.
 */
function CreatorChip({ creator }: { creator: CreatorRef }) {
  const theme = useNativeTimelineTheme();
  const initials = creatorInitials(creator);
  if (!initials) return null;
  return (
    <View
      testID="session-creator"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: 16,
        height: 16,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: oklchToHex(0.45, 0.06, creatorHue(creator.subjectId)),
      }}
    >
      <Text
        allowFontScaling={false}
        style={{
          ...fontStyle(theme, 600),
          fontSize: 8,
          lineHeight: 10,
          color: withAlpha("#ffffff", 0.9),
        }}
      >
        {initials}
      </Text>
    </View>
  );
}

// A restored title can open a chat before a fresh row with live status arrives.
type RowData =
  | SessionListRow
  | Pick<
      SessionListEntry,
      | "id"
      | "workspaceId"
      | "displayTitle"
      | "updatedAt"
      | "pinned"
      | "archived"
      | "avatar"
      | "model"
    >;

/** The runs an automation's row from a folded read stands for; a restored title has none. */
function runsOfRow(row: RowData) {
  return "status" in row ? scheduledRunsOf(row) : null;
}

/** The automation a folded row's runs belong to, or null. */
function runsTaskOfRow(row: RowData) {
  return "status" in row && scheduledRunsOf(row) ? scheduledTaskIdOf(row) : null;
}

/** `divided` (the default) separates rows with hairlines; `plain` rows stand alone, as in the web sidebar. */
type SessionRowVariant = "divided" | "plain";

export interface SessionRowProps<Row extends RowData = Session> {
  session: Row;
  /** The deployment's client model catalog, for catalog labels. */
  models: readonly ClientModel[];
  onPress: () => void;
  /**
   * Pin or unpin this chat for the person (the same personal pin as the web).
   * When set, a long press offers Pin or Unpin, and so does an accessibility action.
   */
  onTogglePin?: (() => void) | undefined;
  /**
   * Lists every run an automation's row stands for. When set, a long press
   * offers it, and so does an accessibility action.
   */
  onShowRuns?: (() => void) | undefined;
  /** The workspace the chat lives in, when it is not the one on screen (search results). */
  workspaceName?: string | undefined;
  /**
   * The chat a sub-agent chat belongs to, said quietly as "in …" (search
   * results), so two workers with similar names can be told apart.
   */
  parentTitle?: string | undefined;
  /**
   * A word the person must act on (a sub-agent that failed, is stuck, needs
   * them or is paused). It replaces the last-update time and sets the dot's tone.
   */
  attention?: { word: string; tone: "failed" | "waiting" } | null | undefined;
  /**
   * Loads image avatars with the person's own access. Without it a chat's
   * image avatar shows its initials; emoji, icon and letter avatars need none.
   */
  avatarClient?: SessionAvatarClient | null | undefined;
  /** Who started the chat: their initials show before its time, as in the web sidebar. */
  creator?: CreatorRef | null | undefined;
  /** `plain`: a sidebar row, with room between its text and its pressed fill. */
  variant?: SessionRowVariant | undefined;
  now?: Date | undefined;
}

/** One recent-session row, as the web home canvas renders it. */
export function SessionRow({
  session,
  models,
  onPress,
  onTogglePin,
  onShowRuns,
  workspaceName,
  parentTitle,
  attention,
  avatarClient,
  creator,
  variant = "divided",
  now,
}: SessionRowProps<RowData>) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const t = useOpenGeniText();
  const scaled = useTextScale();
  const rows = useMemo(() => projectClientModelRows(t, [...models]), [t, models]);
  const title = "displayTitle" in session ? session.displayTitle : sessionDisplayTitle(session);
  const recent = "status" in session ? recentSessionStatus(session) : null;
  const status = attention ? { tone: attention.tone, pulse: false } : recent;
  const model = session.model ? recentSessionModelPresentation(session.model, rows) : null;
  const repo = "resources" in session ? sessionRepoLabel(session) : null;
  // An automation's row (a folded list read) stands for its runs, this one included.
  const runs = runsOfRow(session);
  const runsLabel =
    runs && runs.count > 1
      ? runs.truncated
        ? t("native.timeline.sessionList.runsAtLeast", { count: runs.count })
        : t("native.timeline.sessionList.runs", { count: runs.count })
      : null;
  const meta = [model?.label, runsLabel, repo].filter(Boolean).join(" · ");
  const metaStyle = {
    ...fontStyle(theme, 400),
    fontSize: 11,
    lineHeight: 16,
    color: c["fg-subtle"],
  };
  const pinned = Boolean(session.pinned);
  // Search finds archived chats too; they say so instead of when they last changed.
  const archived = Boolean(session.archived);
  const parentLabel = parentTitle
    ? t("native.timeline.sessionList.inParent", { parent: parentTitle })
    : null;
  const creatorName = creatorAnnouncement(creator ?? null);
  const pinLabel = pinned ? m.unpin : m.pin;
  const showRunsLabel = t("native.timeline.sessionList.showRuns");
  const actions = [
    ...(onTogglePin ? [{ name: "pin", label: pinLabel, run: onTogglePin }] : []),
    ...(onShowRuns ? [{ name: "runs", label: showRunsLabel, run: onShowRuns }] : []),
  ];
  const offerActions = () => {
    if (actions.length === 0) return;
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          options: [
            ...actions.map((action) => action.label),
            t("native.timeline.sessionList.cancel"),
          ],
          cancelButtonIndex: actions.length,
        },
        (index) => {
          actions[index]?.run();
        },
      );
      return;
    }
    Alert.alert(title, undefined, [
      ...actions.map((action) => ({ text: action.label, onPress: action.run })),
      { text: t("native.timeline.sessionList.cancel"), style: "cancel" },
    ]);
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        title,
        runsLabel,
        parentLabel,
        pinned ? m.pinned : null,
        archived ? t("native.timeline.sessionList.archived") : null,
        workspaceName ?? null,
        creatorName ? t("native.timeline.sessionList.createdBy", { name: creatorName }) : null,
      ]
        .concat(attention ? [attention.word] : [])
        .filter(Boolean)
        .join(", ")}
      accessibilityActions={
        actions.length > 0
          ? actions.map((action) => ({ name: action.name, label: action.label }))
          : undefined
      }
      onAccessibilityAction={(event) => {
        actions.find((action) => action.name === event.nativeEvent.actionName)?.run();
      }}
      onPress={onPress}
      onLongPress={actions.length > 0 ? offerActions : undefined}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: variant === "plain" ? 8 : 4,
        paddingVertical: variant === "plain" ? 8 : 10,
        ...(variant === "plain" ? { minHeight: MIN_TOUCH_TARGET } : null),
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      {status ? (
        <StatusDot tone={status.tone} pulse={status.pulse} />
      ) : (
        <View style={{ width: 8 }} />
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {/* A chat's avatar travels with its title, as in the web sidebar. */}
          {session.avatar ? (
            <SessionAvatar
              avatar={session.avatar}
              name={title}
              workspaceId={session.workspaceId}
              seed={session.id}
              size="sm"
              client={avatarClient}
            />
          ) : null}
          <LabelText
            style={{
              ...fontStyle(theme, 400),
              flexShrink: 1,
              fontSize: 14,
              lineHeight: 20,
              color: c.fg,
            }}
          >
            {title}
          </LabelText>
        </View>
        {meta || workspaceName || parentLabel ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
            {parentLabel ? (
              <>
                <Icon scaleWithText name="corner-down-right" size={11} color={c["fg-muted"]} />
                <LabelText style={{ ...metaStyle, color: c["fg-muted"], flexShrink: 3 }}>
                  {parentLabel}
                </LabelText>
                {workspaceName || meta ? <Text style={metaStyle}>·</Text> : null}
              </>
            ) : null}
            {workspaceName ? (
              <>
                <Icon scaleWithText name="folder" size={11} color={c["fg-muted"]} />
                <LabelText style={{ ...metaStyle, color: c["fg-muted"], flexShrink: 2 }}>
                  {workspaceName}
                </LabelText>
                {meta ? <Text style={metaStyle}>·</Text> : null}
              </>
            ) : null}
            {meta ? (
              <>
                {session.model ? (
                  <ModelMark model={session.model} size={12} color={c["fg-muted"]} scaleWithText />
                ) : null}
                <LabelText style={{ ...metaStyle, flexShrink: 1 }}>{meta}</LabelText>
              </>
            ) : null}
          </View>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {pinned ? <Icon scaleWithText name="pin" size={11} color={c["fg-subtle"]} /> : null}
        {creator && creatorName ? <CreatorChip creator={creator} /> : null}
        <Text
          style={{
            // Room for the usual times, so the chips line up down the list.
            ...(creatorName ? { minWidth: scaled(26), textAlign: "right" as const } : null),
            ...fontStyle(theme, attention ? 500 : 400),
            fontSize: 11,
            lineHeight: 16,
            color: attention
              ? attention.tone === "failed"
                ? c["status-failed"]
                : c["status-waiting"]
              : c["fg-subtle"],
            fontVariant: ["tabular-nums"],
          }}
        >
          {attention
            ? attention.word
            : archived
              ? t("native.timeline.sessionList.archived")
              : relativeTimeLabel(t, session.updatedAt, now)}
        </Text>
      </View>
    </Pressable>
  );
}

/** A small-caps section label (web: text-2xs semibold uppercase tracking-wider). */
export function SectionLabel({ children }: { children: string }) {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      accessibilityRole="header"
      style={{
        ...fontStyle(theme, 600),
        fontSize: 11,
        lineHeight: 16,
        letterSpacing: 0.55,
        textTransform: "uppercase",
        color: theme.colors.fg,
        paddingHorizontal: 2,
        marginBottom: 6,
      }}
    >
      {children}
    </Text>
  );
}

/** The web's divided list: rows separated by a hairline in border/60, or plain rows for a sidebar. */
export function SessionRowList<Row extends RowData = Session>(props: {
  sessions: readonly Row[];
  models: readonly ClientModel[];
  onOpen: (sessionId: string) => void;
  /** Pin or unpin a chat from its row (long press); omitted, rows offer no pin. */
  onTogglePin?: ((session: Row) => void) | undefined;
  /** Lists every run of an automation's row (long press); only an automation's folded row offers it. */
  onShowRuns?: ((session: Row) => void) | undefined;
  /** Labels rows from another workspace with that workspace's name. */
  workspaceNameOf?: ((session: Row) => string | undefined) | undefined;
  /** Names the chat each sub-agent chat belongs to ("in …"). */
  parentTitleOf?: ((session: Row) => string | undefined) | undefined;
  /** Loads image avatars with the person's own access (see {@link SessionRowProps.avatarClient}). */
  avatarClient?: SessionAvatarClient | null | undefined;
  /** Who started each chat (`useSessionCreators`); omitted, rows show no initials. */
  creatorOf?: ((session: Row) => CreatorRef | null) | undefined;
  /** How rows are set apart; hairlines unless `plain`. */
  variant?: SessionRowVariant | undefined;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <View>
      {props.sessions.map((session, index) => (
        <View
          key={session.id}
          style={
            index > 0 && props.variant !== "plain"
              ? {
                  borderTopWidth: 1,
                  borderColor: theme.colors.border,
                  borderTopColor: withAlpha(theme.colors.border, 0.6),
                }
              : undefined
          }
        >
          <SessionRow
            session={session}
            models={props.models}
            onPress={() => props.onOpen(session.id)}
            onTogglePin={props.onTogglePin ? () => props.onTogglePin?.(session) : undefined}
            onShowRuns={
              props.onShowRuns && runsTaskOfRow(session)
                ? () => props.onShowRuns?.(session)
                : undefined
            }
            workspaceName={props.workspaceNameOf?.(session)}
            parentTitle={props.parentTitleOf?.(session)}
            avatarClient={props.avatarClient}
            creator={props.creatorOf?.(session)}
            variant={props.variant}
          />
        </View>
      ))}
    </View>
  );
}

/** The web session status badge: tinted pill, breathing dot for live states. */
export function SessionStatusBadge({
  status,
  label,
}: {
  status: SessionDisplayStatus;
  label?: string;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  const presentation = SESSION_STATUS_PRESENTATION(t)[status];
  const badge = SESSION_STATUS_BADGE[status];
  const color = (token: string) => c[token as WebColorToken] ?? c["fg-muted"];
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={`Status: ${label ?? presentation.label}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: withAlpha(color(badge.border), badge.borderAlpha),
        backgroundColor: withAlpha(color(badge.fill), 0.1),
      }}
    >
      <StatusDot tone={presentation.tone} pulse={presentation.pulse} size={6} />
      <Text
        style={{ ...fontStyle(theme, 500), fontSize: 12, lineHeight: 16, color: color(badge.text) }}
      >
        {label ?? presentation.label}
      </Text>
    </View>
  );
}

/**
 * A native navigation-bar title for a session: the title on one line and, under
 * it, the run state as a status dot and quiet label (the web header badge's
 * information without boxing a pill inside the bar's glass).
 */
export function SessionHeaderTitle({
  title,
  status,
  statusLabel,
  align = Platform.OS === "ios" ? "center" : "left",
  sideInset = 116,
  fullAccess = false,
  avatar,
  agentName,
}: {
  title: string;
  /** The display status: pass `blocked` for an admission-blocked session. */
  status: SessionDisplayStatus | null;
  /** Override the label ("Paused" for a paused workstream). */
  statusLabel?: string | undefined;
  align?: "center" | "left";
  /**
   * Room kept clear on each side of a centered title: the wider of the bar's
   * leading and trailing buttons plus their margin (a back button and a
   * two-button pill take about 116pt), so a long title truncates instead of
   * running under them.
   */
  sideInset?: number | undefined;
  /**
   * The session has full access (its agent acts as the person who gave it):
   * a small shield and "Full access" on the status line, as on the web header;
   * `"workspace"` when it covers only its own workspace.
   */
  fullAccess?: boolean | "workspace" | undefined;
  /**
   * The avatar beside the title: the agent's for a chat with one, otherwise
   * the chat's own. `useNativeSessionIdentity` gives both this and `agentName`.
   */
  avatar?: Omit<SessionAvatarProps, "size"> | null | undefined;
  /** The agent the chat belongs to, named first on the line under the title. */
  agentName?: string | null | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  const viewport = useWindowDimensions();
  const presentation = status ? SESSION_STATUS_PRESENTATION(t)[status] : null;
  // A settled, idle session needs no status line: the title stands alone, as in
  // native messaging apps. Running, waiting, paused and failed states still say so.
  const label = statusLabel ?? (status === "idle" ? undefined : presentation?.label);
  // Live and attention states take their status colour; settled ones stay quiet.
  const emphasized =
    presentation?.tone === "running" ||
    presentation?.tone === "waiting" ||
    presentation?.tone === "failed";
  const fullAccessText =
    fullAccess === "workspace"
      ? "Full access in this workspace is on"
      : fullAccess
        ? "Full access is on"
        : undefined;
  const spoken = [title, agentName, label, fullAccessText].filter(Boolean).join(", ");
  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={spoken}
      // iOS sizes a custom title view once, often before the session (and its
      // title) has loaded; a fixed width keeps a late title from collapsing to
      // "H…". Centered, it stays clear of the wider side's buttons on both sides.
      style={
        align === "center"
          ? {
              alignItems: "center",
              width: Math.max(120, Math.min(260, viewport.width - 2 * sideInset)),
            }
          : { alignItems: "flex-start", maxWidth: 240 }
      }
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" }}>
        {avatar ? <SessionAvatar {...avatar} size="sm" /> : null}
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme, 600),
            flexShrink: 1,
            fontSize: 16,
            lineHeight: 20,
            color: c.fg,
          }}
        >
          {title}
        </Text>
      </View>
      {(presentation && label) || fullAccess || agentName ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 1 }}>
          {agentName ? (
            <Text
              testID="session-header-agent"
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
              style={{
                ...fontStyle(theme, 500),
                fontSize: 12,
                lineHeight: 15,
                flexShrink: 1,
                color: c["fg-muted"],
                marginRight: presentation && label ? 3 : 0,
              }}
            >
              {agentName}
            </Text>
          ) : null}
          {presentation && label ? (
            <>
              <StatusDot tone={presentation.tone} pulse={presentation.pulse} size={6} />
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                style={{
                  ...fontStyle(theme, 500),
                  fontSize: 12,
                  lineHeight: 15,
                  flexShrink: 1,
                  color: emphasized ? c[TONE_COLOR[presentation.tone]] : c["fg-muted"],
                }}
              >
                {label}
              </Text>
            </>
          ) : null}
          {fullAccess ? (
            <View
              testID="session-full-access-badge"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                marginLeft: presentation && label ? 3 : 0,
              }}
            >
              <Icon
                name="shield-check"
                size={11}
                color={c["status-waiting"]}
                scaleWithText={BAR_MAX_FONT_SCALE}
              />
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                style={{
                  ...fontStyle(theme, 500),
                  fontSize: 12,
                  lineHeight: 15,
                  color: c["fg-muted"],
                }}
              >
                {fullAccess === "workspace" ? "Full access here" : "Full access"}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
