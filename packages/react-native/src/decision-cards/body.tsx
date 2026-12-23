// What a card says: who asks, what they said before, the question, its
// pictures and choices, and what the agent suggests. It scrolls when it is
// longer than the card; the buttons below stay in reach.
import { decisionCardEarlierAnswer, decisionCardWhen } from "@opengeni/react/decision-cards-model";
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
import { ActivityIndicator, Image, Pressable, Text, View, type TextStyle } from "react-native";
import { useOpenNativeLink } from "../links";
import { Icon } from "../timeline/icon";
import { LabelText } from "../timeline/label-text";
import type { NativeMarkdownRenderer } from "../timeline/message-timeline/types";
import {
  SessionAvatar,
  type SessionAvatarClient,
  type SessionAvatarSize,
} from "../timeline/session-avatar";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";

export type DecisionCardClient = SessionAvatarClient &
  SessionAgentClient &
  StoredFileSource["client"];

/** What every card on screen needs from the app around it. */
export type DecisionCardHost = {
  client: DecisionCardClient;
  /** The signed-in person: what others said about a card carries their name. */
  subjectId: string;
  /** Renders a card's text; its links open as they would in the card's chat. */
  markdownFor: (card: DecisionCard) => NativeMarkdownRenderer;
  onOpenChat: (card: DecisionCard) => void;
};

const HostContext = createContext<DecisionCardHost | null>(null);
export const DecisionCardHostProvider = HostContext.Provider;

export function useDecisionCardHost(): DecisionCardHost {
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

/** The agent's line on top of the card; it opens the chat. */
export function DecisionCardWho({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { onOpenChat } = useDecisionCardHost();
  const asker = useDecisionCardAsker(card);
  const text: TextStyle = { ...fontStyle(theme), fontSize: 13, lineHeight: 24 };
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[t("decisionCards.openChat"), asker.name, asker.chat]
        .filter(Boolean)
        .join(", ")}
      onPress={() => onOpenChat(card)}
      hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <DecisionCardAvatar card={card} asker={asker} />
      {asker.name ? (
        <LabelText style={{ ...text, ...fontStyle(theme, 500), flexShrink: 0, color: c.fg }}>
          {asker.name}
        </LabelText>
      ) : null}
      {asker.chat ? (
        <LabelText style={{ ...text, flexShrink: 1, color: c["fg-muted"] }}>{asker.chat}</LabelText>
      ) : null}
      <View style={{ flex: 1 }} />
      <Icon name="chevron-right" size={16} color={c["fg-subtle"]} />
    </Pressable>
  );
}

/** What the person said last time, and what is different since. */
function Again({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { subjectId } = useDecisionCardHost();
  const earlier = decisionCardEarlierAnswer(card);
  if (!earlier && !card.changed) return null;
  const said = earlier
    ? earlier.agentSessionId
      ? t("decisionCards.answeredForYou", { said: earlier.said })
      : earlier.by.subjectId === subjectId
        ? t("decisionCards.youSaid", { said: earlier.said })
        : t("decisionCards.personSaid", { name: earlier.by.label, said: earlier.said })
    : null;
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

/** "today at 14:30" on a line of its own. */
const capital = (text: string, locale: string | undefined): string =>
  text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);

/** Labels in one column, what they say beside them. */
function Rows({ rows, border }: { rows: [label: string, value: string][]; border?: boolean }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  if (rows.length === 0) return null;
  return (
    <View
      style={{
        gap: 8,
        ...(border ? { paddingTop: 14, borderTopWidth: 1, borderTopColor: c.border } : {}),
      }}
    >
      {rows.map(([label, value]) => (
        <View key={label} accessible style={{ flexDirection: "row", gap: 12 }}>
          <Text
            style={{
              ...fontStyle(theme),
              width: 82,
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
              flex: 1,
              fontSize: 15,
              lineHeight: 21,
              color: c.fg,
              fontVariant: ["tabular-nums"],
            }}
          >
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function Draft({ draft }: { draft: NonNullable<DecisionCard["draft"]> }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const text: TextStyle = { ...fontStyle(theme), fontSize: 14, lineHeight: 21, color: c.fg };
  const head = (label: string, value: string) => (
    <View accessible style={{ flexDirection: "row", gap: 8 }}>
      <Text style={{ ...text, minWidth: 52, color: c["fg-muted"] }}>{label}</Text>
      <Text style={{ ...text, flex: 1 }}>{value}</Text>
    </View>
  );
  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: c.border }}>
      {draft.to || draft.subject ? (
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          {draft.to ? head(t("decisionCards.to"), draft.to) : null}
          {draft.subject ? head(t("decisionCards.subject"), draft.subject) : null}
        </View>
      ) : null}
      <Text selectable style={{ ...text, paddingHorizontal: 14, paddingVertical: 12 }}>
        {draft.text}
      </Text>
    </View>
  );
}

/** Tall phone screenshots stay readable without taking the whole card. */
const PICTURE_MAX_HEIGHT = 420;
/** Until the picture says how tall it is. */
const PICTURE_ASPECT = 4 / 3;

export type OpenDecisionCardPicture = (picture: DecisionCardPicture) => void;

/**
 * One picture, whole and never cropped, at its own shape. `onLoaded` hands
 * its address to the full-screen viewer.
 */
function Picture(props: {
  card: DecisionCard;
  picture: DecisionCardPicture;
  selected?: boolean;
  onPress: OpenDecisionCardPicture;
  onUrl: (fileId: string, url: string) => void;
}) {
  const { card, picture, onUrl } = props;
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
  const { url } = preview;
  useEffect(() => {
    if (url) onUrl(picture.fileId, url);
  }, [onUrl, picture.fileId, url]);
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={t("decisionCards.openPicture", { label: picture.shows })}
      disabled={!url}
      onPress={() => props.onPress(picture)}
      style={({ pressed }) => ({
        // The chosen picture's ring, drawn outside it without moving anything.
        margin: -4,
        padding: 2,
        borderRadius: 16,
        borderWidth: 2,
        borderColor: props.selected ? c.accent : "transparent",
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <View
        style={{
          width: "100%",
          maxHeight: PICTURE_MAX_HEIGHT,
          aspectRatio: aspect ?? PICTURE_ASPECT,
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
            onError={preview.onError}
            style={{ width: "100%", height: "100%" }}
          />
        ) : null}
        {preview.failed ? (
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
  on: boolean;
  boxed: boolean;
  onPick: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { choice, on, boxed } = props;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: on }}
      accessibilityLabel={[choice.label, choice.note].filter(Boolean).join(", ")}
      onPress={props.onPick}
      style={({ pressed }) => ({
        minHeight: 48,
        flexDirection: "row",
        alignItems: "center",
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
        {choice.note ? (
          <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c["fg-muted"] }}>
            {choice.note}
          </Text>
        ) : null}
      </View>
    </Pressable>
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

/** Every picture of a card, in the order it shows them. */
export function decisionCardPictures(card: DecisionCard): DecisionCardPicture[] {
  return [
    ...card.pictures,
    ...card.choices.flatMap((choice) => (choice.picture ? [choice.picture] : [])),
  ];
}

export function DecisionCardBody(props: {
  card: DecisionCard;
  /** The agent's line, which the deck fades while the card is dragged. */
  who: ReactNode;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  onOpenPicture: OpenDecisionCardPicture;
  onPictureUrl: (fileId: string, url: string) => void;
  titleRef?: Ref<ComponentRef<typeof Text>> | undefined;
}) {
  const { card, choiceId } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const openLink = useOpenNativeLink();
  const { markdownFor } = useDecisionCardHost();
  const pictured = card.choices.some((choice) => choice.picture);
  const muted: TextStyle = {
    ...fontStyle(theme),
    fontSize: 13,
    lineHeight: 18,
    color: c["fg-muted"],
  };
  const why: [string, string][] = [
    ...(card.suggestion
      ? ([
          [t("decisionCards.iSuggest"), card.suggestion.pick],
          ...(card.suggestion.downside
            ? [[t("decisionCards.downside"), card.suggestion.downside]]
            : []),
        ] as [string, string][])
      : []),
    ...(card.decideBy
      ? ([
          [
            t("decisionCards.answerBy"),
            capital(decisionCardWhen(new Date(card.decideBy), t), t.locale),
          ],
        ] as [string, string][])
      : []),
    ...(card.ifYouWait
      ? ([[t("decisionCards.ifYouWait"), card.ifYouWait]] as [string, string][])
      : []),
  ];
  return (
    <>
      {props.who}
      <Again card={card} />
      <Text
        ref={props.titleRef}
        accessibilityRole="header"
        style={{
          ...fontStyle(theme, 600),
          fontSize: 20,
          lineHeight: 26,
          letterSpacing: -0.24,
          color: c.fg,
        }}
      >
        {card.title}
      </Text>
      {card.body ? (
        <View>
          {markdownFor(card)(card.body, {
            tone: "body",
            textStyle: {
              ...fontStyle(theme),
              fontSize: 15,
              lineHeight: 22,
              color: c["fg-label"],
            },
          })}
        </View>
      ) : null}
      {card.draft ? <Draft draft={card.draft} /> : null}
      {card.pictures.length > 0 ? (
        <Columns>
          {card.pictures.map((picture) => (
            <View key={picture.fileId} style={{ ...column(card.pictures.length), gap: 10 }}>
              <Picture
                card={card}
                picture={picture}
                onPress={props.onOpenPicture}
                onUrl={props.onPictureUrl}
              />
              <Text style={muted}>{picture.shows}</Text>
            </View>
          ))}
        </Columns>
      ) : null}
      {card.choices.length > 0 ? (
        <View accessibilityRole="radiogroup">
          {pictured ? (
            <Columns>
              {card.choices.map((choice) => (
                <View key={choice.id} style={{ ...column(card.choices.length), gap: 8 }}>
                  {choice.picture ? (
                    <Picture
                      card={card}
                      picture={choice.picture}
                      selected={choice.id === choiceId}
                      onPress={props.onOpenPicture}
                      onUrl={props.onPictureUrl}
                    />
                  ) : null}
                  <ChoiceRow
                    choice={choice}
                    boxed={false}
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
                  boxed
                  on={choice.id === choiceId}
                  onPick={() => props.onPick(choice.id)}
                />
              ))}
            </View>
          )}
        </View>
      ) : null}
      <Rows rows={card.facts.map((fact) => [fact.label, fact.value])} />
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
      <Rows border rows={why} />
    </>
  );
}
