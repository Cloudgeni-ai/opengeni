// The agent's own HTML on a card, in a frame of its own. It answers nothing: it
// tells the card what its controls say, and the card's button sends that.
import type { DecisionCard } from "@opengeni/sdk";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { PublishedHtmlArtifactFrame } from "../../../components/artifacts/published-html-artifact-frame";
import { decisionCardHtmlDocument, type DecisionCardHtmlColors } from "../../../decision-card-html";
import {
  readDecisionCardControls,
  type DecisionCardFill,
  type DecisionCardFilled,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";

/** A finger on the frame, which only the page in it sees. In screen coordinates. */
export type FrameDrag = {
  phase: "start" | "move" | "end" | "cancel";
  x: number;
  y: number;
  at: number;
};

/** The HTML never grows past this; an agent that writes more is told nothing, the rest is cut. */
const MAX_HEIGHT = 6_000;
/** Without a sign of life by then, the card says it in words. */
const DRAWN_WITHIN_MS = 8_000;
/** The page is drawn in the app's own font when that is here in time. */
const FONT_WITHIN_MS = 600;

const COLORS = {
  card: "--og-color-surface-1",
  fg: "--og-color-fg",
  muted: "--og-color-fg-muted",
  soft: "--og-color-surface-2",
  border: "--og-color-border",
  borderStrong: "--og-color-border-strong",
  accent: "--og-color-accent",
  accentFg: "--og-color-accent-fg",
  danger: "--og-color-danger",
} as const satisfies Record<keyof DecisionCardHtmlColors, string>;

type Font = { faces: string; family: string };

const asData = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** The app's font with its bytes in it: the frame has another origin and can't fetch it. */
async function readFont(from: Element): Promise<Font | null> {
  const family = getComputedStyle(from).fontFamily;
  const name = (value: string) => value.replaceAll(/["']/gu, "").trim();
  const first = name(family.split(",")[0]!);
  const own: CSSFontFaceRule[] = [];
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) {
        const range = rule.style.getPropertyValue("unicode-range");
        if (name(rule.style.getPropertyValue("font-family")) !== first) continue;
        if (rule.style.getPropertyValue("font-style") === "italic") continue;
        if (!range || /U\+0{1,4}-0{0,2}FF\b/iu.test(range)) own.push(rule);
      } else if ("cssRules" in rule) visit((rule as CSSGroupingRule).cssRules);
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      visit(sheet.cssRules);
    } catch {
      // Another origin's sheet can't be read.
    }
  }
  const faces = await Promise.all(
    own.map(async (rule) => {
      const url = /url\(["']?([^"')]+)["']?\)/u.exec(rule.style.getPropertyValue("src"))?.[1];
      if (!url) return "";
      const base = rule.parentStyleSheet?.href ?? document.baseURI;
      const response = await fetch(new URL(url, base));
      if (!response.ok) return "";
      const weight = rule.style.getPropertyValue("font-weight") || "400";
      return `@font-face{font-family:"${first}";font-weight:${weight};src:url(${await asData(await response.blob())})}`;
    }),
  );
  const css = faces.join("");
  return css ? { faces: css, family } : null;
}

let font: Promise<Font | null> | null = null;
/** The same font as a value, once it is here. */
let fontNow: Font | null | undefined;

function useFont(): Font | null | undefined {
  const [ready, setReady] = useState(fontNow);
  useEffect(() => {
    if (ready !== undefined) return;
    font ??= readFont(document.body)
      .catch(() => null)
      .then((read) => (fontNow = read));
    let here = true;
    const timer = setTimeout(() => setReady(null), FONT_WITHIN_MS);
    void font.then((read) => {
      if (here) setReady(read);
    });
    return () => {
      here = false;
      clearTimeout(timer);
    };
  }, [ready]);
  return ready;
}

/** From the first render: a frame drawn in the wrong colors first would load twice. */
const useScheme = (): "light" | "dark" =>
  useSyncExternalStore(
    (changed) => {
      const watch = new MutationObserver(changed);
      const attributeFilter = ["data-og-theme"];
      watch.observe(document.documentElement, { attributeFilter, subtree: true });
      return () => watch.disconnect();
    },
    () =>
      document.querySelector("[data-og-theme]")?.getAttribute("data-og-theme") === "light"
        ? "light"
        : "dark",
    () => "dark",
  );

/** How high each page was, so that one drawn again takes its room at once. */
const heights = new Map<string, number>();

type Page = { version: string; scheme: string; html: string; seal: string };

/** What a page's own script can't know, so it can't pass for the person's finger. */
const newSeal = (): string => crypto.getRandomValues(new Uint32Array(4)).join("-");

const isDrag = (message: Record<string, unknown>): boolean =>
  typeof message["x"] === "number" &&
  typeof message["y"] === "number" &&
  typeof message["at"] === "number" &&
  ["start", "move", "end", "cancel"].includes(message["phase"] as string);

export default function DecisionCardHtml(props: {
  card: DecisionCard;
  fill: DecisionCardFill | null;
  /** Null when it can't be drawn. */
  onFill: (filled: DecisionCardFilled | null) => void;
  onDrag: (drag: FrameDrag) => void;
  /** Its height is known: what comes below it can take its place. */
  onDrawn: () => void;
}) {
  const { card } = props;
  const t = useOpenGeniText();
  const scheme = useScheme();
  const face = useFont();
  const holder = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const version = `${card.id}@${card.revision}`;
  const [page, setPage] = useState<Page | null>(null);
  const [drawn, setDrawn] = useState(heights.has(version));
  /** The page itself has answered, also when its height was known before. */
  const [here, setHere] = useState<string | null>(null);

  // Drawn again for a new version or other colors, with what the person had set.
  useEffect(() => {
    if (face === undefined || !holder.current) return;
    const style = getComputedStyle(holder.current);
    const colors = Object.fromEntries(
      Object.entries(COLORS).map(([key, token]) => [key, style.getPropertyValue(token).trim()]),
    ) as DecisionCardHtmlColors;
    const { card: shown, fill } = latest.current;
    const seal = newSeal();
    setPage({
      version,
      scheme,
      seal,
      html: decisionCardHtmlDocument({
        html: shown.html ?? "",
        saved: fill?.edited ? fill.fields : null,
        seal,
        colors,
        scheme,
        font: face ?? undefined,
      }),
    });
  }, [face, scheme, version]);

  useEffect(() => {
    if (drawn) latest.current.onDrawn();
  }, [drawn, version]);
  useEffect(() => {
    if (here === version) return;
    const timer = setTimeout(() => latest.current.onFill(null), DRAWN_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [here, version]);

  const hear = (message: Record<string, unknown>) => {
    if (message["type"] === "opengeni.preview.height") {
      const height = message["height"];
      if (typeof height !== "number" || !(height > 0)) return;
      heights.set(version, Math.min(MAX_HEIGHT, height));
      setDrawn(true);
      setHere(version);
    } else if (message["type"] === "opengeni.card.controls") {
      const filled = readDecisionCardControls(message, t);
      if (filled) latest.current.onFill(filled);
    } else if (message["seal"] !== page?.seal) {
      // Not from a finger or a key: a script in the page wrote it.
      return;
    } else if (message["type"] === "opengeni.card.drag" && isDrag(message)) {
      latest.current.onDrag(message as FrameDrag);
    } else if (message["type"] === "opengeni.card.key" && typeof message["key"] === "string") {
      holder.current?.dispatchEvent(
        new KeyboardEvent("keydown", { key: message["key"], bubbles: true, cancelable: true }),
      );
    }
  };

  const height = heights.get(version);
  return (
    <div ref={holder} data-decision-card-html className="-m-[3px]" style={{ minHeight: height }}>
      {page?.version === version ? (
        <PublishedHtmlArtifactFrame
          key={`${page.version}:${page.scheme}`}
          html={page.html}
          title={card.title}
          theme={scheme}
          autoHeight
          minAutoHeight={1}
          maxAutoHeight={MAX_HEIGHT}
          onMessage={hear}
          onFailed={() => props.onFill(null)}
          onContentFailed={(failed) => {
            if (failed) props.onFill(null);
          }}
          // Never faded in: Safari doesn't paint a frame that starts out invisible.
          className="block w-full border-0 bg-transparent"
          style={{ height: height ?? 1 }}
        />
      ) : null}
    </div>
  );
}
