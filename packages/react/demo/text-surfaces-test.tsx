/* ----------------------------------------------------------------------------
   Text on raised surfaces harness.

   Real rows, a real menu and real choice cards inside an embedded root, so the
   browser test can read the colour every text is painted in and the fill it
   ends up on, at rest, hovered and highlighted. `theme=dark` or `theme=light`
   picks the theme and `bg=<colour>` the host page's background; without `bg`
   the stock surfaces are used. `tinted` shows text on washes of a tone instead.
   -------------------------------------------------------------------------- */
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { SlashCommand } from "../src/commands/types";
import { defaultChatComposerMessages } from "../src/composer-messages";
import { ConfirmBar } from "../src/components/composer/confirmations";
import { ConnectionStatusPill } from "../src/components/machine-status-pill";
import { SessionStatus } from "../src/components/session-status";
import { useHostTheme } from "../src/lib/host-theme";
import { useOpenGeniText } from "../src/messages/runtime";
import { ChoiceCard, ChoiceCards } from "../src/ui/choice-cards";
import { ListRow, RowList } from "../src/ui/list-row";
import { StandaloneOverlayRoot } from "../src/ui/portal-container";
import { SegmentedControl } from "../src/ui/segmented-control";
import { SelectMenu } from "../src/ui/select-menu";
import "@opengeni/react/compiled.css";

export type PaintedText = {
  text: string;
  /** Contrast between the text and what it is painted on. */
  ratio: number;
  ink: string;
  fill: string;
  /** The text colour the theme resolved to here, painted. */
  themeText: string;
};
declare global {
  interface Window {
    textSurfaces?: { read: () => PaintedText[] };
  }
}

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const background = params.get("bg");
document.body.style.background = background ?? (theme === "dark" ? "#0d0d0d" : "#ffffff");

type Color = readonly [number, number, number, number];
const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext(
  "2d",
  { willReadFrequently: true },
)!;
/** Any CSS colour as the browser paints it. */
function paint(value: string): Color {
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = "transparent";
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  return [red!, green!, blue!, alpha! / 255];
}
const over = (top: Color, bottom: Color): Color => {
  const mix = (index: 0 | 1 | 2) => top[index] * top[3] + bottom[index] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
};
function luminance([red, green, blue]: Color): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}
const name = (color: Color) => color.slice(0, 3).map(Math.round).join(",");

/** What is painted behind an element: every fill up to the first solid one. */
function fillBehind(element: Element): Color {
  const layers: Color[] = [];
  for (let at: Element | null = element; at; at = at.parentElement) {
    const style = getComputedStyle(at);
    // A flat wash laid over a fill of its own, such as a row's hover layer.
    const wash = /^linear-gradient\((.+\)), \1\)$/.exec(style.backgroundImage);
    if (wash) layers.push(paint(wash[1]!));
    const fill = paint(style.backgroundColor);
    layers.push(fill);
    if (fill[3] === 1) break;
  }
  return layers.reduceRight((below, layer) => over(layer, below), [255, 255, 255, 1] as Color);
}

window.textSurfaces = {
  read: () => {
    const texts: PaintedText[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement!;
      const text = node.textContent!.trim();
      if (!text || element.closest("script, .sr-only") || !element.checkVisibility()) continue;
      const fill = fillBehind(element);
      const style = getComputedStyle(element);
      const ink = over(paint(style.color), fill);
      const [lighter, darker] = [luminance(ink), luminance(fill)].sort((a, b) => b - a);
      texts.push({
        text,
        ratio: (lighter! + 0.05) / (darker! + 0.05),
        ink: name(ink),
        fill: name(fill),
        themeText: name(over(paint(style.getPropertyValue("--og-color-fg")), fill)),
      });
    }
    return texts;
  },
};

const OPTIONS = [
  { value: "daily", label: "Every day", description: "At nine in the morning", meta: "365 a year" },
  { value: "weekly", label: "Every week", description: "On Mondays", meta: "52 a year" },
  { value: "monthly", label: "Every month", description: "On the first", meta: "12 a year" },
];

const FILTERS = [
  { value: "open", label: "Open", count: 12 },
  { value: "done", label: "Done", count: 48 },
];

const CLEAR: SlashCommand = {
  name: "clear",
  description: "Clears the list",
  run: () => ({ status: "ok" }),
};

/** Text on washes of a tone, on every surface a component can lie on. */
function TintedTexts() {
  const messages = defaultChatComposerMessages(useOpenGeniText());
  return ["bg", "surface-1", "surface-2"].map((surface) => (
    <section
      key={surface}
      aria-label={surface}
      style={{
        background: `var(--og-color-${surface})`,
        border: "1px solid var(--og-color-border)",
        borderRadius: 12,
        padding: 16,
        display: "grid",
        gap: 12,
      }}
    >
      <SegmentedControl
        aria-label="Reports"
        variant="outlined"
        options={FILTERS}
        defaultValue="open"
      />
      <div style={{ display: "flex", gap: 8 }}>
        <SessionStatus status="cancelled" />
        <SessionStatus status="archived" />
        <SessionStatus status="failed" />
        <ConnectionStatusPill status="offline" />
      </div>
      <ConfirmBar
        command={CLEAR}
        messages={messages}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />
    </section>
  ));
}

function Harness() {
  const root = useRef<HTMLDivElement>(null);
  const host = useHostTheme(root, { theme, surface: background ? "host" : "theme" });
  const [source, setSource] = useState<HTMLElement | null>(null);
  const [schedule, setSchedule] = useState("weekly");
  return (
    <div
      ref={root}
      className="og-root"
      data-og-host-theme=""
      data-og-theme={host.attribute}
      style={host.style}
    >
      <main ref={setSource} style={{ padding: 24, display: "grid", gap: 24, maxWidth: 520 }}>
        {params.has("tinted") ? (
          <TintedTexts />
        ) : (
          <>
            <RowList label="Reports">
              <ListRow
                title="Water the office plants"
                description="Every Monday"
                meta={["Updated yesterday"]}
                onOpen={() => undefined}
              />
              <ListRow
                title="Collect the lunch orders"
                description="Every Friday"
                meta={["Updated today"]}
                selected
                onOpen={() => undefined}
              />
            </RowList>
            <StandaloneOverlayRoot source={source}>
              <SelectMenu
                aria-label="Schedule"
                variant="menu"
                options={OPTIONS}
                value={schedule}
                onValueChange={setSchedule}
              />
            </StandaloneOverlayRoot>
            <ChoiceCards aria-label="Frequency" value={schedule} onValueChange={setSchedule}>
              {OPTIONS.map(({ value, label, description }) => (
                <ChoiceCard key={value} value={value} title={label} description={description} />
              ))}
            </ChoiceCards>
          </>
        )}
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
