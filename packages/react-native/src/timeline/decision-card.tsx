import { createContext, useContext, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  useWindowDimensions,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { CardButton } from "./card-button";
import { useDecisionFrame } from "./decision-frame";
import { Icon, type NativeIconName } from "./icon";
import { withAlpha } from "./primitives";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { LabelText } from "./label-text";

/* ----------------------------------------------------------------------------
   One card language for every moment the agent waits on the person, as on
   the web (components/decision-card.tsx): a calm neutral surface, the decision
   as the heading with a quiet status line, one strong action, and buttons
   that stack full width under the thumb while the card is narrow.
   -------------------------------------------------------------------------- */

/** Cards at least this wide put their actions on one line, as the web card does. */
const WIDE_CARD = 448;

/** Whether the surrounding actions row is on one line (buttons size to their label). */
const ActionsWide = createContext(false);
/** Whether the surrounding actions row is a side-by-side pair (buttons share the row). */
const ActionsPair = createContext(false);
/** Three buttons on a line of a card: each takes the room its name needs. */
const ActionsThree = createContext(false);

export function DecisionCard({
  children,
  settled = false,
  accessibilityLabel,
  style,
}: {
  children: ReactNode;
  /** A decided card drops its lift and reads as part of the conversation. */
  settled?: boolean | undefined;
  accessibilityLabel?: string | undefined;
  style?: ViewStyle | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={[
        {
          borderRadius: theme.radius.lg,
          borderWidth: 1,
          borderColor: c.border,
          // Opaque: the approval card floats over the scrolling conversation.
          backgroundColor: c["surface-1"],
        },
        settled
          ? null
          : {
              shadowColor: "#000",
              shadowOpacity: theme.scheme === "dark" ? 0.3 : 0.08,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
              elevation: 2,
            },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** The small square beside the heading. */
export function DecisionMark({ icon }: { icon: NativeIconName }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: 36,
        height: 36,
        borderRadius: theme.radius.md,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: withAlpha(c.fg, 0.06),
      }}
    >
      <Icon name={icon} size={18} color={c["fg-muted"]} />
    </View>
  );
}

/** "● Approval needed · Work account": a quiet status line under the heading. */
export function DecisionMeta({
  parts,
  waiting = false,
  trailing,
  numberOfLines,
}: {
  parts: readonly (string | null | undefined | false)[];
  waiting?: boolean | undefined;
  /** At the line's end, such as a stack's pager. */
  trailing?: ReactNode;
  numberOfLines?: number | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { fontScale } = useWindowDimensions();
  const text = parts.filter(Boolean).join(" · ");
  if (!text && !trailing) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
      {waiting ? (
        // Beside the first line, also where the text needs two.
        <View
          style={
            trailing
              ? null
              : { alignSelf: "flex-start", height: 18 * fontScale, justifyContent: "center" }
          }
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: c["status-waiting"],
            }}
          />
        </View>
      ) : null}
      <Text
        numberOfLines={numberOfLines}
        style={{
          ...fontStyle(theme),
          ...(trailing ? { flex: 1 } : { flexShrink: 1 }),
          fontSize: theme.size.sm,
          lineHeight: 18,
          color: c["fg-muted"],
        }}
      >
        {text}
      </Text>
      {trailing}
    </View>
  );
}

export type DecisionButtonKind = "primary" | "danger" | "secondary" | "quiet";

export function DecisionButton({
  kind = "secondary",
  label,
  onPress,
  busy = false,
  disabled = false,
  icon,
  accessibilityLabel,
}: {
  kind?: DecisionButtonKind | undefined;
  label: string;
  onPress?: (() => void) | undefined;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
  icon?: NativeIconName | undefined;
  accessibilityLabel?: string | undefined;
}) {
  const wide = useContext(ActionsWide);
  const pair = useContext(ActionsPair);
  const three = useContext(ActionsThree);
  const frame = useDecisionFrame();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const palette =
    kind === "primary"
      ? { bg: c.fg, border: c.fg, fg: c.bg }
      : kind === "danger"
        ? { bg: c["danger-fill"], border: c["danger-fill"], fg: c["danger-fg"] }
        : kind === "quiet"
          ? { bg: "transparent", border: "transparent", fg: c["fg-muted"] }
          : { bg: c["surface-1"], border: c.border, fg: c.fg };
  if (frame) {
    return (
      <CardButton
        primary={kind === "primary"}
        label={label}
        disabled={disabled || busy}
        onPress={() => {
          // A screen reader presses without a touch.
          if (frame.early) return;
          frame.onPressed(label);
          onPress?.();
        }}
        style={
          three
            ? { flexGrow: 1, flexShrink: 1, flexBasis: "auto", paddingHorizontal: 10 }
            : { flex: 1 }
        }
      />
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        ...(pair
          ? wide
            ? { minWidth: 112 }
            : { flex: 1, flexBasis: 0, minWidth: 0 }
          : { alignSelf: wide ? "auto" : "stretch" }),
        paddingHorizontal: 16,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: palette.border,
        backgroundColor: palette.bg,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        opacity: disabled && !busy ? 0.55 : pressed ? 0.8 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={palette.fg} />
      ) : icon ? (
        <Icon scaleWithText name={icon} size={15} color={palette.fg} />
      ) : null}
      <LabelText
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.base,
          lineHeight: 18,
          color: palette.fg,
        }}
      >
        {label}
      </LabelText>
    </Pressable>
  );
}

/**
 * The actions row. Give the primary first. Narrow cards stack full-width
 * buttons with the primary on top and the `lead` (details, hint) last; wide
 * cards put the lead at the start and the buttons on one line at the end,
 * primary last.
 */
export function DecisionActions({
  primary,
  middle,
  secondary,
  lead,
  style,
  pair = false,
}: {
  primary?: ReactNode;
  /** Between the two of a `pair`, such as Edit. */
  middle?: ReactNode;
  secondary?: ReactNode;
  lead?: ReactNode;
  style?: ViewStyle | undefined;
  /**
   * An approval's Decline and Approve: side by side at every width, equal
   * and 44 pt tall, the primary on the trailing side; the `lead` gets its
   * own line above them while the card is narrow.
   */
  pair?: boolean | undefined;
}) {
  const [width, setWidth] = useState(0);
  const wide = width >= WIDE_CARD;
  const frame = useDecisionFrame();
  const three = Boolean(middle);
  if (frame)
    return (
      <ActionsThree.Provider value={three}>
        <View style={{ flexDirection: "row", alignItems: "stretch", gap: 10 }}>
          {secondary}
          {middle}
          {primary}
        </View>
      </ActionsThree.Provider>
    );
  if (pair)
    return (
      <ActionsWide.Provider value={wide}>
        <ActionsPair.Provider value>
          <View
            onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
            style={[
              wide
                ? { flexDirection: "row", alignItems: "center", gap: 8 }
                : { flexDirection: "column", alignItems: "stretch", gap: 8 },
              style,
            ]}
          >
            {lead ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  flexShrink: 1,
                  gap: 12,
                }}
              >
                {lead}
              </View>
            ) : null}
            {wide ? <View style={{ flex: 1 }} /> : null}
            <View style={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
              {secondary}
              {middle}
              {primary}
            </View>
          </View>
        </ActionsPair.Provider>
      </ActionsWide.Provider>
    );
  return (
    <ActionsWide.Provider value={wide}>
      <View
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={[
          wide
            ? { flexDirection: "row", alignItems: "center", gap: 8 }
            : { flexDirection: "column", alignItems: "stretch", gap: 8 },
          style,
        ]}
      >
        {wide ? (
          <>
            {lead ? (
              <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, gap: 12 }}>
                {lead}
              </View>
            ) : null}
            <View style={{ flex: 1 }} />
            {secondary}
            {primary}
          </>
        ) : (
          <>
            {primary}
            {secondary}
            {lead ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 12,
                }}
              >
                {lead}
              </View>
            ) : null}
          </>
        )}
      </View>
    </ActionsWide.Provider>
  );
}

/**
 * A quiet text action for the lead slot (Details, Skip). `standalone` is for
 * one that is a choice of its own: full-strength text and a full touch target.
 */
export function DecisionLink({
  label,
  onPress,
  disabled = false,
  standalone = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean | undefined;
  standalone?: boolean | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const color = standalone ? c.fg : c["fg-muted"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => ({
        minHeight: standalone ? 44 : 36,
        justifyContent: "center",
        // The words line up with the text above them; `hitSlop` widens the target.
        opacity: disabled ? 0.55 : pressed ? 0.7 : 1,
      })}
    >
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.sm,
          color,
          textDecorationLine: "underline",
          textDecorationColor: withAlpha(color, 0.4),
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Text cut to `lines` lines with a "Show all" toggle, shown only when the
 * text is longer than that.
 *
 * The visible text is always clamped until opened (text that fits is
 * unchanged by the clamp), and a hidden, unclamped copy at the same width
 * counts the lines. iOS reports a text's lines only when it lays the text
 * out again, so the count comes from that copy's own layout passes: every
 * change of width (rotation, resize), text size or text lays it out again
 * and reports, with no measurement to keep in step with `onLayout`.
 */
export function ClampedText({
  text,
  lines,
  style,
  showAll,
  showLess,
}: {
  text: string;
  lines: number;
  style: TextStyle;
  showAll: string;
  showLess: string;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  // The card around it scrolls, so what the person answers is there in full.
  const whole = useDecisionFrame() !== null;
  if (whole) return <Text style={style}>{text}</Text>;
  return (
    <View style={{ alignItems: "flex-start" }}>
      <Text
        style={[style, { position: "absolute", top: 0, left: 0, right: 0, opacity: 0 }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
        pointerEvents="none"
        onTextLayout={(event) => setOverflows(event.nativeEvent.lines.length > lines)}
      >
        {text}
      </Text>
      <Text
        style={[style, { alignSelf: "stretch" }]}
        numberOfLines={open && overflows ? undefined : lines}
      >
        {text}
      </Text>
      {overflows ? (
        <DecisionLink
          label={open ? showLess : showAll}
          onPress={() => setOpen((value) => !value)}
        />
      ) : null}
    </View>
  );
}
