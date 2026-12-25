// @opengeni/react-native/decision-cards/html: the agent's own HTML in the
// middle of a card (docs/decision-cards.md). An entry of its own, for apps with
// `react-native-webview`; give it to the deck as `renderHtml`. It answers
// nothing: it tells the card what its controls say, and the card's button sends that.
import { readDecisionCardControls } from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  decisionCardHtmlDocument,
  type DecisionCardHtmlColors,
} from "@opengeni/react/native-previews";
import { useEffect, useMemo, useRef, useState } from "react";
import { PixelRatio, Platform, useWindowDimensions, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { opensOutside, useOpenNativeLink } from "../links";
import { useNativeTimelineTheme } from "../timeline/theme";
import type { DecisionCardHtmlProps, DecisionCardHold } from "./body";

/** The HTML never grows past this; the rest is cut. */
const MAX_HEIGHT = 6_000;
/** Without a sign of life by then, the card says it in words. */
const DRAWN_WITHIN_MS = 8_000;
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
  const [height, setHeight] = useState(() => heights.get(place));
  /** The page itself has answered, also when its height was known before. */
  const [here, setHere] = useState<string | null>(null);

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
    // Drawn again for a new version, other colors or another text size only.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [version, theme.scheme, c, fontScale]);

  const drawn = height !== undefined;
  useEffect(() => {
    if (drawn) latest.current.onDrawn();
  }, [drawn, version]);
  useEffect(() => {
    if (here === version) return;
    const timer = setTimeout(() => latest.current.onFill(null), DRAWN_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [here, version]);
  useEffect(
    () => () => {
      latest.current.onHolds([]);
      latest.current.onCaret(null);
    },
    [],
  );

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
      setHeight(now);
      setHere(version);
    } else if (type === "opengeni.card.controls") {
      const filled = readDecisionCardControls(message, t);
      if (filled) latest.current.onFill(filled);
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

  return (
    <View style={{ height: Math.max(0, (height ?? 0) - 2 * GUTTER) }}>
      <WebView
        source={{ html: page }}
        originWhitelist={["*"]}
        onMessage={hear}
        onError={() => props.onFill(null)}
        // iOS ends a page's process when memory is short, Android when it breaks.
        onContentProcessDidTerminate={() => props.onFill(null)}
        onRenderProcessGone={() => props.onFill(null)}
        onShouldStartLoadWithRequest={({ url, navigationType }) => {
          const outside = opensOutside(url, navigationType);
          if (outside) openLink(url);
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
