// What a card says: who asks, what they said before, the question, what the
// agent suggests, its text, pictures and choices, and what waiting does. It
// scrolls when it is longer than the card; the buttons below stay in reach.
import {
  decisionCardEarlierWords,
  useDecisionCardDraft,
  decisionCardSuggestion,
  decisionCardWithoutAnswer,
  type DecisionCardFill,
  type DecisionCardFilled,
} from "@opengeni/react/decision-cards-model";
import type { DecisionCardRequestsClient } from "@opengeni/react/decision-card-open-request";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  sessionAvatarFallbackHue,
  sessionAvatarInitials,
  useSessionAgentInfo,
  type SessionAgentClient,
} from "@opengeni/react/session-avatar-model";
import { useStoredFilePreview, type StoredFileSource } from "@opengeni/react/session";
import type {
  DecisionCard,
  DecisionCardChoice,
  DecisionCardPicture,
  DecisionCardPriority,
  OpenGeniClient,
  SessionAvatar as SessionAvatarValue,
} from "@opengeni/sdk";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentRef,
  type ReactNode,
  type Ref,
} from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  Text,
  useWindowDimensions,
  View,
  type LayoutRectangle,
  type TextStyle,
} from "react-native";
import type { ChoicesLaidOut } from "./choices-seen";
import { useOpenNativeLink } from "../links";
import { textScale } from "../text-scale";
import { NativeEditNotes, NativeEmailEditor } from "../timeline/decisions/review-content";
import { Icon } from "../timeline/icon";
import { LabelText } from "../timeline/label-text";
import { pictureId, useKeptPicture } from "../timeline/picture-store";
import type { NativeMarkdownRenderer } from "../timeline/message-timeline/types";
import {
  SessionAvatar,
  type SessionAvatarClient,
  type SessionAvatarSize,
} from "../timeline/session-avatar";
import {
  CARD_CONTROL_MAX_FONT_SCALE,
  fontStyle,
  HEADING_MAX_FONT_SCALE,
  useNativeTimelineTheme,
} from "../timeline/theme";
import type { DecisionCardCaret } from "./caret";

export type DecisionCardClient = SessionAvatarClient &
  SessionAgentClient &
  StoredFileSource["client"] &
  DecisionCardRequestsClient &
  Partial<Pick<OpenGeniClient, "readWorkspaceSkill">>;

/** What every card on screen needs from the app around it. */
export type DecisionCardHost = {
  client: DecisionCardClient;
  /** The signed-in person: what others said about a card carries their name. */
  subjectId: string;
  /** Renders a card's text; its links open as they would in the card's chat. */
  markdownFor: (card: DecisionCard) => NativeMarkdownRenderer;
  onOpenChat: (card: DecisionCard) => void;
  /** Names a workspace, for a stack that covers several. */
  workspaceName?: ((workspaceId: string) => string | null) | undefined;
  /**
   * Draws a card's own HTML: `renderDecisionCardHtml` from
   * `@opengeni/react-native/decision-cards/html`, for apps with
   * `react-native-webview`. Without it such a card says the same in words.
   */
  renderHtml?: ((props: DecisionCardHtmlProps) => ReactNode) | undefined;
};

/** Where a finger on the page works a control, so it doesn't move the card: left, top, right, bottom. */
export type DecisionCardHold = readonly [number, number, number, number];

export type DecisionCardHtmlProps = {
  card: DecisionCard;
  /** What its controls say; null until they are drawn. */
  fill: DecisionCardFill | null;
  /** Null when it can't be drawn. */
  onFill: (filled: DecisionCardFilled | null) => void;
  onHolds: (holds: readonly DecisionCardHold[]) => void;
  /** The line the person writes on in it; null when they write in none. */
  onCaret: (caret: DecisionCardCaret | null) => void;
  /** Its height is known: what comes below it can take its place. */
  onDrawn: () => void;
};

/** What the parts of the deck need besides. */
export type DecisionDeckHost = DecisionCardHost & {
  /** Cards from several workspaces are mixed, so each says where it is from. */
  mixed: boolean;
  onPriority: (card: DecisionCard, priority: DecisionCardPriority) => void;
  /** An answer here already gave this card's chat full access. */
  accessGiven: (card: DecisionCard) => boolean;
  /** The stack no longer says what is true; read it again. */
  onStale: () => void;
};

const HostContext = createContext<DecisionDeckHost | null>(null);
export const DecisionCardHostProvider = HostContext.Provider;

export function useDecisionCardHost(): DecisionDeckHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("Decision cards need DecisionCardHostProvider");
  return host;
}

/** Who asks: the chat's agent, or the chat itself when it has none. */
export function useDecisionCardAsker(card: DecisionCard): {
  name: string | null;
  chat: string | null;
  avatar: SessionAvatarValue;
} {
  const { client } = useDecisionCardHost();
  const agent = useSessionAgentInfo(
    card.workspaceId,
    card.agentId ? { id: card.agentId, name: null } : null,
    () => client,
  );
  const name = agent?.name || null;
  const title = card.sessionTitle?.trim() || null;
  return {
    name,
    chat: title === name ? null : title,
    avatar: agent?.avatar ??
      card.sessionAvatar ?? {
        kind: "letters",
        letters: sessionAvatarInitials(name ?? title ?? card.title),
        hue: sessionAvatarFallbackHue(card.agentId ?? card.sessionId),
      },
  };
}

export function DecisionCardAvatar({
  card,
  asker,
  size = "sm",
}: {
  card: DecisionCard;
  asker: ReturnType<typeof useDecisionCardAsker>;
  size?: SessionAvatarSize;
}) {
  const { client } = useDecisionCardHost();
  return (
    <SessionAvatar
      avatar={asker.avatar}
      name={asker.name ?? asker.chat ?? card.title}
      seed={card.agentId ?? card.sessionId}
      workspaceId={card.workspaceId}
      client={client}
      size={size}
    />
  );
}

/** Under this width, at ordinary text size, a card's top line has no room for the workspace's name. */
const NARROW = 360;

/** The agent's line on top of the card; it opens the chat. */
export function DecisionCardWho(props: {
  card: DecisionCard;
  /** Where a screen reader goes when the card comes up and its own title can't take it. */
  ref?: Ref<ComponentRef<typeof View>> | undefined;
}) {
  const { card } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { fontScale, width } = useWindowDimensions();
  const roomy = width / textScale(fontScale, CARD_CONTROL_MAX_FONT_SCALE) >= NARROW;
  const { mixed, onOpenChat, workspaceName } = useDecisionCardHost();
  const asker = useDecisionCardAsker(card);
  const workspace = mixed ? (workspaceName?.(card.workspaceId) ?? null) : null;
  const text: TextStyle = { ...fontStyle(theme), fontSize: 13, lineHeight: 18 };
  const strong: TextStyle = { ...text, ...fontStyle(theme, 500), color: c.fg };
  return (
    <Pressable
      ref={props.ref}
      accessibilityRole="link"
      accessibilityLabel={[t("decisionCards.openChat"), asker.name, asker.chat, workspace]
        .filter(Boolean)
        .join(", ")}
      onPress={() => onOpenChat(card)}
      hitSlop={{ top: 6, bottom: 6, left: 8, right: 4 }}
      style={({ pressed }) => ({
        minHeight: 36,
        flexShrink: 1,
        marginLeft: -6,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 8,
        paddingRight: 8,
        paddingVertical: 4,
        borderRadius: 18,
        backgroundColor: pressed ? c["surface-3"] : c["surface-2"],
      })}
    >
      <DecisionCardAvatar card={card} asker={asker} />
      {asker.name ? (
        <LabelText
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{ ...strong, flexShrink: asker.chat ? 0 : 1 }}
        >
          {asker.name}
        </LabelText>
      ) : null}
      {asker.chat ? (
        <LabelText
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={
            asker.name
              ? { ...text, flexShrink: 1, color: c["fg-muted"] }
              : { ...strong, flexShrink: 1 }
          }
        >
          {asker.chat}
        </LabelText>
      ) : null}
      {workspace && roomy ? (
        <LabelText
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{ ...text, flexShrink: 0, maxWidth: 96, marginLeft: -4, color: c["fg-muted"] }}
        >
          {`\u00b7 ${workspace}`}
        </LabelText>
      ) : null}
      <View style={{ marginLeft: -4 }}>
        <Icon name="chevron-right" size={16} color={c["fg-subtle"]} />
      </View>
    </Pressable>
  );
}

/** The agent's line and how much waiting costs, on one line. */
export function DecisionCardTop({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      {children}
    </View>
  );
}

/** What the person said last time, and what is different since. */
function Again({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { subjectId } = useDecisionCardHost();
  if (card.state === "assumed" && card.assumed) {
    const { pick, because } = card.assumed;
    const line = { ...fontStyle(theme), fontSize: 15, lineHeight: 21 };
    return (
      <View
        style={{
          gap: 4,
          borderRadius: 12,
          paddingHorizontal: 14,
          paddingVertical: 12,
          backgroundColor: c["surface-2"],
        }}
      >
        <Text style={{ ...line, color: c.fg }}>{t("decisionCards.assumedForYou", { pick })}</Text>
        {because ? (
          <Text style={{ ...line, color: c["fg-muted"] }}>
            {t("decisionCards.assumedBecause", { because })}
          </Text>
        ) : null}
      </View>
    );
  }
  const said = decisionCardEarlierWords(card, subjectId, t);
  if (!said && !card.changed) return null;
  return (
    <View
      style={{
        gap: 4,
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 12,
        backgroundColor: c["surface-2"],
      }}
    >
      {said ? (
        <View style={{ flexDirection: "row", gap: 7 }}>
          <View style={{ marginTop: 3 }}>
            <Icon name="rotate-ccw" size={14} color={c["fg-muted"]} />
          </View>
          <Text
            numberOfLines={4}
            style={{
              ...fontStyle(theme),
              flex: 1,
              fontSize: 13,
              lineHeight: 20,
              color: c["fg-muted"],
            }}
          >
            {said}
          </Text>
        </View>
      ) : null}
      {card.changed ? (
        <Text style={{ ...fontStyle(theme), fontSize: 15, lineHeight: 21, color: c.fg }}>
          {card.changed}
        </Text>
      ) : null}
    </View>
  );
}

/** Room for the longest word of a label in its own column, which grows with the text. */
const LABEL_WIDTH = 82;
/** From this text size the column would leave too little beside it. */
const ROWS_STACK_FROM = 1.35;

/** Labels in one column, what they say beside them, or below them in large text. */
function Rows({ rows, border }: { rows: { label: string; value: string }[]; border?: boolean }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { fontScale } = useWindowDimensions();
  const stacked = fontScale >= ROWS_STACK_FROM;
  if (rows.length === 0) return null;
  return (
    <View
      style={{
        gap: stacked ? 12 : 8,
        ...(border ? { paddingTop: 14, borderTopWidth: 1, borderTopColor: c.border } : {}),
      }}
    >
      {rows.map(({ label, value }) => (
        <View key={label} accessible style={stacked ? null : { flexDirection: "row", gap: 12 }}>
          <Text
            style={{
              ...fontStyle(theme),
              ...(stacked ? {} : { width: Math.ceil(LABEL_WIDTH * Math.max(1, fontScale)) }),
              fontSize: 13,
              lineHeight: 21,
              color: c["fg-muted"],
            }}
          >
            {label}
          </Text>
          <Text
            style={{
              ...fontStyle(theme),
              ...(stacked ? {} : { flex: 1 }),
              fontSize: 15,
              lineHeight: 21,
              color: c.fg,
            }}
          >
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The text a yes sends: the person can change it first, where the server takes their version. */
function Draft(props: { card: DecisionCard; draft: NonNullable<DecisionCard["draft"]> }) {
  const t = useOpenGeniText();
  const { subjectId } = useDecisionCardHost();
  const own = useDecisionCardDraft(props.card, subjectId);
  const draft = own?.shown ?? props.draft;
  const editing = own?.edit.editing ?? false;
  const noted = own !== null && (own.edit.earlier !== null || own.edit.changed.length > 0);
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const stacked = useWindowDimensions().fontScale >= ROWS_STACK_FROM;
  const text: TextStyle = { ...fontStyle(theme), fontSize: 14, lineHeight: 21, color: c.fg };
  const head = (label: string, value: string) => (
    <View accessible style={stacked ? null : { flexDirection: "row", gap: 8 }}>
      <Text style={{ ...text, ...(stacked ? {} : { minWidth: 52 }), color: c["fg-muted"] }}>
        {label}
      </Text>
      <Text style={{ ...text, ...(stacked ? {} : { flex: 1 }) }}>{value}</Text>
    </View>
  );
  const heads = !editing && (draft.to || draft.subject) && (
    <>
      {draft.to ? head(t("decisionCards.to"), draft.to) : null}
      {draft.subject ? head(t("decisionCards.subject"), draft.subject) : null}
    </>
  );
  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: c.border }}>
      {own || heads ? (
        <View
          style={{
            // In large text the button has its own line, below what it changes.
            ...(stacked ? {} : { flexDirection: "row", gap: 8 }),
            alignItems: "flex-start",
            paddingLeft: stacked ? 0 : 14,
            paddingRight: stacked ? 0 : own ? 4 : 14,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          <View
            style={
              stacked
                ? { gap: 12, paddingHorizontal: 14, paddingTop: 10, paddingBottom: own ? 0 : 10 }
                : { flex: 1, paddingVertical: 10 }
            }
          >
            {heads || (
              <Text style={{ ...text, color: c["fg-muted"] }}>
                {t(editing ? "decisionCards.draftEditing" : "toolActionReview.edit.body")}
              </Text>
            )}
          </View>
          {own ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: editing }}
              testID="og-decision-draft-edit"
              onPress={editing ? own.edit.finish : own.edit.start}
              style={({ pressed }) => ({
                minHeight: 44,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                marginVertical: -1,
                ...(stacked ? { marginLeft: 4, paddingVertical: 8 } : {}),
                paddingHorizontal: 10,
                borderRadius: 10,
                backgroundColor: pressed ? c["surface-2"] : "transparent",
              })}
            >
              <Icon scaleWithText name={editing ? "check" : "pencil"} size={16} color={c.fg} />
              <Text style={{ ...text, ...fontStyle(theme, 600) }}>
                {t(editing ? "toolActionReview.edit.done" : "toolActionReview.edit")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {own && (editing || noted) ? (
        <View
          style={{
            gap: 12,
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: editing ? 14 : 0,
          }}
        >
          <NativeEditNotes
            edit={own.edit}
            disabled={false}
            choices={props.card.choices.length > 0}
          />
          {editing ? (
            <NativeEmailEditor
              key={own.review.revision}
              review={own.review}
              edit={own.edit}
              disabled={false}
            />
          ) : null}
        </View>
      ) : null}
      {editing ? null : (
        <Text selectable style={{ ...text, paddingHorizontal: 14, paddingVertical: 12 }}>
          {draft.text}
        </Text>
      )}
    </View>
  );
}

/** Tall phone screenshots stay readable without taking the whole card. */
const PICTURE_MAX_HEIGHT = 420;
/**
 * What the title, the text and the choices' names take of the card's visible
 * part. A choice's picture gets the rest, so the names show without scrolling.
 */
const AROUND_CHOICE_PICTURES = 296;
const CHOICE_PICTURE_MIN_HEIGHT = 120;

/** How tall a choice's picture may be, by how much of the card shows; 0 until that is known. */
export const choicePictureHeight = (viewHeight: number): number =>
  viewHeight
    ? Math.min(
        PICTURE_MAX_HEIGHT,
        Math.max(CHOICE_PICTURE_MIN_HEIGHT, viewHeight - AROUND_CHOICE_PICTURES),
      )
    : PICTURE_MAX_HEIGHT;

/** Until the picture says how tall it is. */
const PICTURE_ASPECT = 4 / 3;

export type OpenDecisionCardPicture = (picture: DecisionCardPicture) => void;

/** One picture, whole and never cropped, at its own shape. */
function Picture(props: {
  card: DecisionCard;
  picture: DecisionCardPicture;
  selected?: boolean;
  maxHeight?: number;
  onPress: OpenDecisionCardPicture;
}) {
  const { card, picture } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { client } = useDecisionCardHost();
  const [aspect, setAspect] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const preview = useStoredFilePreview(
    { client, workspaceId: card.workspaceId },
    { id: picture.fileId, contentType: "image/*" },
  );
  const { url, onError } = useKeptPicture(
    pictureId(client, card.workspaceId, picture.fileId),
    preview.url,
    preview.onError,
  );
  const maxHeight = props.maxHeight ?? PICTURE_MAX_HEIGHT;
  const shape = aspect ?? PICTURE_ASPECT;
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={t("decisionCards.openPicture", { label: picture.shows })}
      onPress={() => props.onPress(picture)}
      style={({ pressed }) => ({
        // The chosen picture's ring, drawn outside it without moving anything.
        margin: -4,
        padding: 2,
        // A tall picture stops at its height, and the ring stays close to it.
        maxWidth: maxHeight * shape + 8,
        borderRadius: 16,
        borderWidth: 2,
        borderColor: props.selected ? c.accent : "transparent",
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <View
        style={{
          width: "100%",
          maxHeight,
          aspectRatio: shape,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: c["border-strong"],
          backgroundColor: c["surface-2"],
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {url ? (
          <Image
            source={{ uri: url }}
            resizeMode="contain"
            accessibilityIgnoresInvertColors
            onLoad={({ nativeEvent }) => {
              setLoaded(true);
              // Not every platform says how large the picture is.
              const source = nativeEvent.source as typeof nativeEvent.source | undefined;
              if (source?.width && source.height) setAspect(source.width / source.height);
            }}
            onError={onError}
            style={{ width: "100%", height: "100%" }}
          />
        ) : null}
        {preview.failed && !url ? (
          <Text
            style={{
              ...fontStyle(theme),
              padding: 12,
              fontSize: 13,
              lineHeight: 18,
              textAlign: "center",
              color: c["fg-muted"],
            }}
          >
            {t("decisionCards.couldnTOpenPicture")}
          </Text>
        ) : !loaded ? (
          <View style={{ position: "absolute" }}>
            <ActivityIndicator size="small" color={c["fg-muted"]} />
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

/** A round mark that is filled for the picked choice. */
function Radio({ on }: { on: boolean }) {
  const c = useNativeTimelineTheme().colors;
  return (
    <View
      style={{
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: on ? 6 : 1.5,
        borderColor: on ? c.accent : c["border-strong"],
        backgroundColor: c["surface-1"],
      }}
    />
  );
}

function ChoiceRow(props: {
  choice: DecisionCardChoice;
  /** It is what the agent suggests. */
  suggested: boolean;
  on: boolean;
  boxed: boolean;
  onLayout: (box: LayoutRectangle) => void;
  onPick: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  const { choice, on, boxed } = props;
  const suggested = props.suggested ? t("decisionCards.suggested") : null;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: on }}
      accessibilityLabel={[choice.label, suggested, choice.note].filter(Boolean).join(", ")}
      onPress={props.onPick}
      onLayout={(event) => props.onLayout(event.nativeEvent.layout)}
      style={({ pressed }) => ({
        minHeight: 48,
        flexDirection: "row",
        // Side by side under their pictures, the names stay on one line.
        alignItems: boxed ? "center" : "flex-start",
        gap: 10,
        ...(boxed
          ? {
              // A thicker edge without moving the text.
              borderWidth: on ? 2 : 1,
              paddingHorizontal: on ? 13 : 14,
              paddingVertical: on ? 9 : 10,
              borderRadius: 12,
              borderColor: on ? c.accent : c.border,
              backgroundColor: pressed ? c["surface-2"] : "transparent",
            }
          : { opacity: pressed ? 0.6 : 1 }),
      })}
    >
      <Radio on={on} />
      <View style={{ flex: 1 }}>
        <Text style={{ ...fontStyle(theme, 500), fontSize: 15, lineHeight: 20, color: c.fg }}>
          {choice.label}
        </Text>
        {suggested || choice.note ? (
          <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c["fg-muted"] }}>
            {suggested ? (
              <Text style={{ ...fontStyle(theme, 500), color: c["fg-label"] }}>{suggested}</Text>
            ) : null}
            {suggested && choice.note ? " · " : null}
            {choice.note}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/** The card's question. */
export function DecisionCardTitle(props: {
  children: string;
  ref?: Ref<ComponentRef<typeof Text>> | undefined;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      ref={props.ref}
      accessibilityRole="header"
      maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
      style={{
        ...fontStyle(theme, 600),
        fontSize: 20,
        lineHeight: 26,
        letterSpacing: -0.24,
        color: theme.colors.fg,
      }}
    >
      {props.children}
    </Text>
  );
}

/** The card's own words; its links open as they would in its chat. */
export function DecisionCardText({ card }: { card: DecisionCard }) {
  const theme = useNativeTimelineTheme();
  const { markdownFor } = useDecisionCardHost();
  if (!card.body) return null;
  return (
    <View>
      {markdownFor(card)(card.body, {
        tone: "body",
        textStyle: {
          ...fontStyle(theme),
          fontSize: 15,
          lineHeight: 22,
          color: theme.colors["fg-label"],
        },
      })}
    </View>
  );
}

function Columns({ children }: { children: ReactNode[] }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14, rowGap: 16 }}>{children}</View>
  );
}

const column = (count: number) =>
  count > 1
    ? ({ flexBasis: "44%", flexGrow: 1, flexShrink: 1 } as const)
    : { width: "100%" as const };

export function DecisionCardBody(props: {
  card: DecisionCard;
  /** The agent's line, which the deck fades while the card is dragged. */
  who: ReactNode;
  /** How much of the card shows without scrolling; 0 until it is laid out. */
  viewHeight: number;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  onOpenPicture: OpenDecisionCardPicture;
  /** Told where the choices are. */
  laidOut: ChoicesLaidOut;
  titleRef?: Ref<ComponentRef<typeof Text>> | undefined;
  fill: DecisionCardFill | null;
  onFill: (filled: DecisionCardFilled | null) => void;
  /** Which version's own page has its room, so that what is below it stands where it will. */
  onRoom: (revision: number | null) => void;
  onHolds: (holds: readonly DecisionCardHold[]) => void;
  /** The line the person writes on in it; null when they write in none. */
  onCaret: (caret: DecisionCardCaret | null) => void;
  /** Where the page is on the screen, for the finger that moves the card. */
  frameRef: Ref<ComponentRef<typeof View>>;
}) {
  const { card, choiceId, fill, laidOut } = props;
  const { renderHtml } = useDecisionCardHost();
  const [drawn, setDrawn] = useState<number | null>(null);
  const html = card.html && renderHtml && !fill?.failed ? renderHtml : null;
  /** What stands below the page waits for its height, so nothing jumps. */
  const settling = html !== null && drawn !== card.revision;
  const { onFill, onRoom } = props;
  useEffect(() => onRoom(settling ? null : card.revision), [card.revision, onRoom, settling]);
  const undrawable = Boolean(card.html) && !renderHtml && !fill;
  useEffect(() => {
    // Its words stand instead, and a yes doesn't wait for controls that never come.
    if (undrawable) onFill(null);
    // Once for each card.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [undrawable]);
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const openLink = useOpenNativeLink();
  const pictured = card.choices.some((choice) => choice.picture);
  const muted: TextStyle = {
    ...fontStyle(theme),
    fontSize: 13,
    lineHeight: 18,
    color: c["fg-muted"],
  };
  const below = (
    <>
      {card.draft ? <Draft card={card} draft={card.draft} /> : null}
      {card.pictures.length > 0 ? (
        <Columns>
          {card.pictures.map((picture) => (
            <View key={picture.fileId} style={{ ...column(card.pictures.length), gap: 10 }}>
              <Picture card={card} picture={picture} onPress={props.onOpenPicture} />
              <Text style={muted}>{picture.shows}</Text>
            </View>
          ))}
        </Columns>
      ) : null}
      {card.choices.length > 0 ? (
        <View
          accessibilityRole="radiogroup"
          onLayout={(event) => laidOut.onGroup(event.nativeEvent.layout)}
        >
          {pictured ? (
            <Columns>
              {card.choices.map((choice) => (
                <View
                  key={choice.id}
                  onLayout={(event) => laidOut.onCell(choice.id, event.nativeEvent.layout)}
                  style={{ ...column(card.choices.length), gap: 8 }}
                >
                  {choice.picture ? (
                    <Picture
                      card={card}
                      picture={choice.picture}
                      maxHeight={choicePictureHeight(props.viewHeight)}
                      selected={choice.id === choiceId}
                      onPress={props.onOpenPicture}
                    />
                  ) : null}
                  <ChoiceRow
                    choice={choice}
                    suggested={choice.id === card.suggestedChoiceId}
                    boxed={false}
                    onLayout={(box) => laidOut.onRow(choice.id, box)}
                    on={choice.id === choiceId}
                    onPick={() => props.onPick(choice.id)}
                  />
                </View>
              ))}
            </Columns>
          ) : (
            <View style={{ gap: 8 }}>
              {card.choices.map((choice) => (
                <ChoiceRow
                  key={choice.id}
                  choice={choice}
                  suggested={choice.id === card.suggestedChoiceId}
                  boxed
                  onLayout={(box) => laidOut.onCell(choice.id, box)}
                  on={choice.id === choiceId}
                  onPick={() => props.onPick(choice.id)}
                />
              ))}
            </View>
          )}
        </View>
      ) : null}
      <Rows rows={card.facts} />
      {card.link ? (
        <Pressable
          accessibilityRole="link"
          onPress={() => openLink(card.link!.url)}
          hitSlop={8}
          style={({ pressed }) => ({
            alignSelf: "flex-start",
            minHeight: 32,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text
            style={{
              ...fontStyle(theme, 500),
              flexShrink: 1,
              fontSize: 15,
              lineHeight: 22,
              color: c.link,
            }}
          >
            {card.link.label}
          </Text>
          <Icon name="external-link" size={14} color={c.link} />
        </Pressable>
      ) : null}
      <Rows border rows={decisionCardWithoutAnswer(card, t)} />
    </>
  );
  return (
    <>
      {props.who}
      <Again card={card} />
      <DecisionCardTitle ref={props.titleRef}>{card.title}</DecisionCardTitle>
      {/* Before the text, or a long one keeps it from the person who decides. */}
      <Rows rows={decisionCardSuggestion(card, t)} />
      {html ? (
        <View ref={props.frameRef} collapsable={false}>
          {html({
            card,
            fill,
            onFill,
            onHolds: props.onHolds,
            onCaret: props.onCaret,
            onDrawn: () => setDrawn(card.revision),
          })}
        </View>
      ) : (
        <DecisionCardText card={card} />
      )}
      {card.html ? (
        <View
          onLayout={(event) => laidOut.onBelow(event.nativeEvent.layout)}
          style={{ gap: 14, opacity: settling ? 0 : 1 }}
        >
          {below}
        </View>
      ) : (
        below
      )}
    </>
  );
}
