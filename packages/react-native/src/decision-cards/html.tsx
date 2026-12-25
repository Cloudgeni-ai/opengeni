// @opengeni/react-native/decision-cards/html: the agent's own HTML in the
// middle of a card (docs/decision-cards.md). An entry of its own, for apps with
// `react-native-webview`; give it to the deck as `renderHtml`. Nothing its page
// tells can answer the card: the card's button does, and the finger the card
// itself follows. The page can only say where a finger must leave the card alone.
import { readDecisionCardControls } from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  decisionCardHtmlDocument,
  type DecisionCardHtmlColors,
} from "@opengeni/react/native-previews";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, PixelRatio, Platform, useWindowDimensions, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { opensOutside, useOpenNativeLink } from "../links";
import { useScreenReaderEnabled } from "../timeline/message-timeline/pressing";
import { useNativeTimelineTheme } from "../timeline/theme";
import type { DecisionCardHtmlProps, DecisionCardHold } from "./body";
import { useSlow } from "./slow";

/** The HTML never grows past this; the rest is cut. */
const MAX_HEIGHT = 6_000;
/** Until it has told what its controls say; then the card says it in words. */
const TELLS_WITHIN_MS = 8_000;
/** The phone may end a page to save memory, and it is drawn again. One that ends this soon, this often, breaks. */
const ENDS_SOON_MS = 60_000;
const ENDS_SOON_MAX = 2;
/** A link opens from the person's own touch; a page that opens one by itself gets nowhere. */
const OPENS_WITHIN_MS = 1_000;
/** A quick touch can be told a moment after the link it opens. */
const TOUCH_IS_TOLD_MS = 100;
/** Room around the page's text for its focus rings. */
const GUTTER = 3;

/** How high each page was, so that one drawn again takes its room at once. */
const heights = new Map<string, number>();

const isHold = (value: unknown): value is DecisionCardHold =>
  Array.isArray(value) && value.length === 4 && value.every((each) => typeof each === "number");

export function DecisionCardHtml(props: DecisionCardHtmlProps) {
  const { card } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const openLink = useOpenNativeLink();
  const { width, fontScale } = useWindowDimensions();
  const latest = useRef(props);
  latest.current = props;
  const version = `${card.id}@${card.revision}`;
  const place = `${version}:${Math.round(width)}:${fontScale}`;
  const known = heights.get(place);
  /** The last page's height keeps the room until this one has told its own. */
  const [last, setLast] = useState({ height: known });
  const height = known ?? last.height;
  /** Each page there has been: a new one after the phone has ended the last. */
  const [attempt, setAttempt] = useState(0);
  const drawing = `${version}:${attempt}`;
  /** The page that is there, not just the room it had before. */
  const [here, setHere] = useState<string | null>(null);
  const slow = useSlow(here !== drawing, 250);
  /** The page that has told what its controls say. */
  const [told, setTold] = useState<string | null>(null);
  const began = useRef(0);
  const endedSoon = useRef(0);
  const touched = useRef(-Infinity);
  const screenReader = useScreenReaderEnabled();

  const c = theme.colors;
  const page = useMemo(() => {
    const colors: DecisionCardHtmlColors = {
      card: c["surface-1"],
      fg: c.fg,
      muted: c["fg-muted"],
      soft: c["surface-2"],
      border: c.border,
      borderStrong: c["border-strong"],
      accent: c.accent,
      accentFg: c["accent-fg"],
      danger: c.danger,
    };
    const { card: shown, fill } = latest.current;
    return decisionCardHtmlDocument({
      html: shown.html ?? "",
      // What the person had set, when this page replaces an earlier one.
      saved: fill?.edited ? fill.fields : null,
      colors,
      scheme: theme.scheme,
      // Android's web view follows the person's text size by itself.
      textScale: Platform.OS === "ios" ? PixelRatio.getFontScale() : 1,
    });
    // Drawn again for a new version, other colors, another text size or a lost page only.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [version, theme.scheme, c, fontScale, attempt]);

  const drawn = known !== undefined;
  useEffect(() => {
    if (drawn) latest.current.onDrawn();
  }, [drawn, version]);
  useEffect(() => {
    began.current = Date.now();
  }, [drawing]);
  useEffect(() => {
    if (told === drawing) return;
    const timer = setTimeout(() => latest.current.onFill(null), TELLS_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [told, drawing]);
  useEffect(
    () => () => {
      latest.current.onHolds([]);
      latest.current.onCaret(null);
    },
    [],
  );

  /** iOS ends a page when memory is short, Android also when it breaks. */
  const lost = () => {
    props.onHolds([]);
    props.onCaret(null);
    endedSoon.current = Date.now() - began.current < ENDS_SOON_MS ? endedSoon.current + 1 : 0;
    if (told === drawing && endedSoon.current <= ENDS_SOON_MAX) setAttempt(attempt + 1);
    else props.onFill(null);
  };

  const hear = (event: WebViewMessageEvent) => {
    let message: Record<string, unknown> | null;
    try {
      message = JSON.parse(event.nativeEvent.data) as Record<string, unknown> | null;
    } catch {
      return;
    }
    const type = message?.["type"];
    if (type === "opengeni.card.height") {
      const said = message!["height"];
      if (typeof said !== "number" || !(said > 0)) return;
      const now = Math.min(MAX_HEIGHT, said);
      heights.set(place, now);
      setLast({ height: now });
      setHere(drawing);
    } else if (type === "opengeni.card.controls") {
      const filled = readDecisionCardControls(message, t);
      if (!filled) return;
      setTold(drawing);
      latest.current.onFill(filled);
    } else if (type === "opengeni.card.holds" && Array.isArray(message!["held"])) {
      latest.current.onHolds(message!["held"].filter(isHold));
    } else if (type === "opengeni.card.caret") {
      const at = message!["at"];
      const lines = Array.isArray(at) && typeof at[0] === "number" && typeof at[1] === "number";
      latest.current.onCaret(lines ? [at[0], at[1]] : null);
    } else if (type === "opengeni.preview.failed" && message!["failed"] === true) {
      latest.current.onFill(null);
    }
  };

  const touch = () => {
    touched.current = Date.now();
  };
  const follow = (url: string) => {
    // A screen reader presses a link without touching the page.
    const theirs = () => screenReader || Date.now() - touched.current < OPENS_WITHIN_MS;
    setTimeout(() => theirs() && openLink(url), TOUCH_IS_TOLD_MS);
  };
  return (
    <View
      style={{ height: Math.max(0, (height ?? 0) - 2 * GUTTER) }}
      onTouchStart={touch}
      onTouchEnd={touch}
    >
      {slow ? (
        <ActivityIndicator
          size="small"
          color={c["fg-muted"]}
          style={{ position: "absolute", top: 0, left: 0 }}
        />
      ) : null}
      <WebView
        // What an earlier version's page still says is not about this one.
        key={drawing}
        source={{ html: page }}
        originWhitelist={["*"]}
        onMessage={hear}
        onError={() => props.onFill(null)}
        onContentProcessDidTerminate={lost}
        onRenderProcessGone={lost}
        onShouldStartLoadWithRequest={({ url, navigationType }) => {
          const outside = opensOutside(url, navigationType);
          if (outside) follow(url);
          return !outside && url.startsWith("about:");
        }}
        accessibilityLabel={card.title}
        setSupportMultipleWindows={false}
        allowFileAccess={false}
        allowsLinkPreview={false}
        // The card scrolls and follows the finger; the page never does.
        scrollEnabled={false}
        bounces={false}
        overScrollMode="never"
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        containerStyle={{
          position: "absolute",
          top: -GUTTER,
          right: -GUTTER,
          bottom: -GUTTER,
          left: -GUTTER,
        }}
        style={{ backgroundColor: "transparent" }}
      />
    </View>
  );
}

/** For the deck's `renderHtml`. */
export const renderDecisionCardHtml = (props: DecisionCardHtmlProps) => (
  <DecisionCardHtml {...props} />
);
