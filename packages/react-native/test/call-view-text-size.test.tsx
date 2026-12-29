import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, useEffect, type ReactNode } from "react";
import type { NativeRealtimeCall } from "../src/realtime/native-call";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The call screen at the largest accessibility text size on the smallest
 * phone (iOS AX5, React Native's font scale 3.571, on a 375×667 iPhone SE),
 * and the failed state a call that could not use the microphone ends in.
 *
 * Bun cannot lay out native views, so host components are DOM stand-ins that
 * record what layout depends on: a text's size, its size cap and line limit,
 * and what scrolls. Widths come from the view's own styles: 24 pt screen
 * padding and 88 pt columns, which share the whole width at large text.
 */
let fontScale = 1;
const openedSettings: string[] = [];
const announced: string[] = [];
type Style = { fontSize?: number };
function flatten(style: unknown): Style {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return (style ?? {}) as Style;
}
function host(tag: string) {
  return function Host(props: { children?: ReactNode; testID?: string }) {
    return createElement(tag, { "data-testid": props.testID }, props.children);
  };
}
/** Layouts the call screen measures, by test id (Bun lays nothing out). */
const LAYOUTS: Record<string, { x: number; y: number; width: number; height: number }> = {
  "opengeni-call": { x: 0, y: 0, width: 375, height: 667 },
  "opengeni-call-header": { x: 24, y: 0, width: 327, height: 52 },
  "opengeni-call-controls": { x: 24, y: 520, width: 327, height: 115 },
};
function View(props: {
  children?: ReactNode;
  testID?: string;
  onLayout?: (event: { nativeEvent: { layout: (typeof LAYOUTS)[string] } }) => void;
}) {
  const { onLayout, testID } = props;
  useEffect(() => {
    const layout = testID ? LAYOUTS[testID] : undefined;
    if (layout) onLayout?.({ nativeEvent: { layout } });
  }, [onLayout, testID]);
  return createElement("div", { "data-testid": testID }, props.children);
}
mock.module("react-native", () => ({
  View,
  ScrollView: host("section"),
  Text: (props: {
    children?: ReactNode;
    numberOfLines?: number;
    maxFontSizeMultiplier?: number;
    style?: unknown;
    testID?: string;
    accessibilityRole?: string;
  }) =>
    createElement(
      "span",
      {
        "data-testid": props.testID,
        "data-lines": props.numberOfLines === undefined ? "none" : String(props.numberOfLines),
        "data-max-scale":
          props.maxFontSizeMultiplier === undefined ? "none" : String(props.maxFontSizeMultiplier),
        "data-size": String(flatten(props.style).fontSize ?? 0),
        role: props.accessibilityRole,
      },
      props.children,
    ),
  Pressable: (props: {
    accessibilityLabel?: string;
    onPress?(): void;
    disabled?: boolean;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  }) =>
    createElement(
      "button",
      { "aria-label": props.accessibilityLabel, disabled: props.disabled, onClick: props.onPress },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    ),
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => void announced.push(words),
  },
  Linking: {
    openSettings: async () => void openedSettings.push("settings"),
  },
  useWindowDimensions: () => ({ width: 375, height: 667, fontScale }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("../src/timeline/icon", () => ({ Icon: () => null }));
const tiles: Array<{ area: unknown; facing: string }> = [];
mock.module("../src/realtime/call-video-tile", () => ({
  NativeCallVideoTile: (props: {
    area: unknown;
    facing: string;
    labels: { stop: string; flip: string };
    onStop(): void;
    onFlip?: () => void;
  }) => {
    tiles.push({ area: props.area, facing: props.facing });
    return createElement(
      "aside",
      { "data-testid": "tile" },
      createElement("button", { "aria-label": props.labels.stop, onClick: props.onStop }),
      props.onFlip
        ? createElement("button", { "aria-label": props.labels.flip, onClick: props.onFlip })
        : null,
    );
  },
}));
mock.module("../src/timeline/thinking-orb", () => ({
  ThinkingOrb: (props: { state: string; displaySize: number }) =>
    createElement("i", { "data-orb": props.state, "data-size": String(props.displaySize) }),
}));

registerDom();

const { OpenGeniNativeCallView } = await import("../src/realtime/call-view");

/** React Native's multiplier at iOS's largest accessibility size (AX5). */
const AX5 = 3.571;
const SCREEN = 375;
const CONTENT = SCREEN - 2 * 24;
const COLUMN_LABEL = 88;
/**
 * An average advance per glyph, in ems: the system font's lowercase Latin
 * averages about 0.53 em at medium weight; this leaves some room above it.
 */
const EM_PER_GLYPH = 0.56;

/** The labels and title from the report, as a Norwegian host words them. */
const labels = {
  connecting: "Kobler til…",
  failed: "Samtalen mislyktes",
  mute: "Slå av mikrofonen",
  unmute: "Slå på mikrofonen",
  speaker: "Høyttaler",
  camera: "Kamera",
  end: "Avslutt",
  close: "Lukk",
  openSettings: "Åpne Innstillinger",
  minimize: "Tilbake til chatten",
  stopCamera: "Slutt å dele kameraet",
  switchCamera: "Bytt kamera",
  cameraNotAllowed: "Kameraet er ikke tillatt. Samtalen fortsetter med tale.",
};
const permissionError =
  "Appen har ikke tilgang til mikrofonen. Slå på mikrofonen for appen i Innstillinger, og prøv igjen.";

function call(overrides: Partial<NativeRealtimeCall> = {}): NativeRealtimeCall {
  return {
    phase: "connecting",
    muted: false,
    speaker: true,
    route: "speaker",
    error: null,
    systemCall: true,
    canStart: false,
    start: async () => undefined,
    end: async () => undefined,
    setMuted: () => undefined,
    setSpeaker: () => undefined,
    ...overrides,
  };
}

const failedCall = (microphoneFailure: NativeRealtimeCall["microphoneFailure"]) =>
  call({ phase: "failed", error: permissionError, microphoneFailure });

async function render(
  scale: number,
  value: NativeRealtimeCall,
  handlers: { onClose?: () => void; onMinimize?: () => void } = {},
) {
  fontScale = scale;
  const rendered = await renderComponent(
    createElement(OpenGeniNativeCallView, {
      call: value,
      title: "Ny samtale",
      labels,
      onMinimize: handlers.onMinimize ?? (() => undefined),
      onClose: handlers.onClose,
    }),
  );
  return { root: rendered.container as HTMLElement, unmount: rendered.unmount };
}

function textOf(root: HTMLElement, text: string): HTMLElement {
  const span = [...root.querySelectorAll<HTMLElement>("span[data-size]")]
    .filter((node) => node.textContent === text)
    .at(-1);
  if (!span) throw new Error(`No text "${text}"`);
  return span;
}

/** The size a text draws at: its size grown with the text size, up to its cap. */
function shownSize(span: HTMLElement): number {
  const cap = span.getAttribute("data-max-scale");
  const scale = cap === "none" ? fontScale : Math.min(fontScale, Number(cap));
  return Number(span.getAttribute("data-size")) * scale;
}

/** Whether every word of a text fits its line whole, so lines break only between words. */
function wordsFit(span: HTMLElement, width: number): boolean {
  const longest = Math.max(...(span.textContent ?? "").split(/\s+/).map((word) => word.length));
  return longest * EM_PER_GLYPH * shownSize(span) <= width;
}

const buttons = (root: HTMLElement) =>
  [...root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

const precedes = (first: Element, second: Element) =>
  (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("call screen at accessibility text sizes", () => {
  afterEach(() => {
    fontScale = 1;
    openedSettings.length = 0;
  });

  test("at AX5 on an iPhone SE the texts scroll, the controls stay in view and every word stays whole", async () => {
    const { root, unmount } = await render(AX5, call({ error: permissionError }));
    // The title, status and error stack and scroll instead of overflowing.
    const scroll = root.querySelector('[data-testid="opengeni-call-scroll"]')!;
    expect(scroll).not.toBeNull();
    for (const id of ["opengeni-call-status", "opengeni-call-error"]) {
      expect(scroll.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    // Hanging up never needs a scroll.
    expect(scroll.querySelector('[data-testid="opengeni-call-controls"]')).toBeNull();
    for (const label of [labels.mute, labels.speaker, labels.end]) {
      expect(scroll.querySelector(`button[aria-label="${label}"]`)).toBeNull();
    }
    // What went wrong comes first, in the orb's room, so it is read without a scroll.
    expect(root.querySelector("i[data-orb]")).toBeNull();
    expect(precedes(textOf(root, permissionError), textOf(root, "Ny samtale"))).toBe(true);

    // The title wraps, grown like a heading, and its words fit the screen.
    const title = textOf(root, "Ny samtale");
    expect(title.getAttribute("data-lines")).toBe("none");
    expect(title.getAttribute("data-max-scale")).toBe("2");
    expect(wordsFit(title, CONTENT)).toBe(true);

    // A control's label wraps between words: no "mikr ofo nen".
    for (const label of [labels.mute, labels.speaker, labels.end]) {
      const span = textOf(root, label);
      expect(span.getAttribute("data-lines")).toBe("none");
      expect(wordsFit(span, CONTENT / 3)).toBe(true);
    }
    // Status and error stay body text: they grow fully and wrap.
    expect(textOf(root, labels.connecting).getAttribute("data-max-scale")).toBe("none");
    expect(textOf(root, permissionError).getAttribute("data-max-scale")).toBe("none");
    await unmount();
  });

  test("at AX5 the line about a muted voice comes first, in the orb's room", async () => {
    const { root, unmount } = await render(AX5, call({ phase: "active", voiceQuiet: true }));
    const line = root.querySelector('[data-testid="opengeni-call-voice-quiet"]')!;
    expect(precedes(line, textOf(root, "Ny samtale"))).toBe(true);
    expect(root.querySelector("i[data-orb]")).toBeNull();
    await unmount();
  });

  test("at AX5 a call with nothing to say keeps a smaller orb over its title", async () => {
    const { root, unmount } = await render(AX5, call({ phase: "active" }));
    const orb = root.querySelector("i[data-orb]")!;
    expect(orb.getAttribute("data-size")).toBe("96");
    expect(precedes(orb, textOf(root, "Ny samtale"))).toBe(true);
    await unmount();
  });

  test("at the default size the screen keeps its layout", async () => {
    const { root, unmount } = await render(1, call({ phase: "active" }));
    expect(root.querySelector('[data-testid="opengeni-call-scroll"]')).toBeNull();
    expect(root.querySelector("i[data-orb]")?.getAttribute("data-size")).toBe("176");
    expect(textOf(root, "Ny samtale").getAttribute("data-lines")).toBe("2");
    for (const label of [labels.mute, labels.speaker, labels.end]) {
      const span = textOf(root, label);
      // Under its round button, not inside it.
      expect(span.closest("button")).toBeNull();
      expect(shownSize(span)).toBe(13);
      expect(wordsFit(span, COLUMN_LABEL)).toBe(true);
    }
    await unmount();
  });

  test("at the largest ordinary size, labels under the buttons keep whole words", async () => {
    const { root, unmount } = await render(1.353, call({ phase: "active" }));
    expect(root.querySelector('[data-testid="opengeni-call-scroll"]')).toBeNull();
    for (const label of [labels.mute, labels.speaker, labels.end]) {
      expect(wordsFit(textOf(root, label), COLUMN_LABEL)).toBe(true);
    }
    await unmount();
  });
});

describe("a call a busy voice service makes wait", () => {
  test("says so in place of the status, once, and End cancels it", async () => {
    announced.length = 0;
    let ended = 0;
    let retryAt: number | null = Date.now() + 58_000;
    const waiting = () =>
      call({ busy: { retryAt }, end: async () => void (ended += 1), speaker: ended === 0 });
    const view = (value: NativeRealtimeCall) =>
      createElement(OpenGeniNativeCallView, { call: value, title: "Ny samtale", labels });
    const { container, rerender, unmount } = await renderComponent(view(waiting()));
    const root = container as HTMLElement;
    const status = () =>
      root
        .querySelector('[data-testid="opengeni-call-status"]')
        ?.textContent?.replaceAll("\u00a0", " ");
    expect(status()).toBe("Voice calls are busy.\nTrying again in about 60 s");
    // A new time, or none, changes what is shown but isn't read out again.
    retryAt = Date.now() + 31_000;
    await rerender(view(waiting()));
    expect(status()).toBe("Voice calls are busy.\nTrying again in about 35 s");
    retryAt = null;
    await rerender(view(waiting()));
    expect(status()).toBe("Voice calls are busy.\nTrying again…");
    expect(announced).toEqual(["Voice calls are busy. Trying again…"]);
    await act(async () =>
      root.querySelector<HTMLButtonElement>(`button[aria-label="${labels.end}"]`)!.click(),
    );
    expect(ended).toBe(1);
    await rerender(view(call({ busy: { retryAt: null }, phase: "reconnecting" })));
    expect(status()).toBe("Voice calls are busy.\nReconnecting…");
    await rerender(view(call({ phase: "active" })));
    expect(root.textContent).not.toContain("busy");
    expect(announced).toHaveLength(2);
    await unmount();
  });
});

describe("a failed call", () => {
  afterEach(() => {
    fontScale = 1;
    openedSettings.length = 0;
  });

  test.each([1, AX5])(
    "at text size %p, a denied microphone shows the failure and the way out",
    async (scale) => {
      const closed: string[] = [];
      const { root, unmount } = await render(scale, failedCall("permission_denied"), {
        onClose: () => closed.push("close"),
      });
      // The failure is the screen's state, not a call still connecting.
      expect(root.textContent).toContain(labels.failed);
      expect(root.textContent).not.toContain(labels.connecting);
      expect(textOf(root, permissionError).getAttribute("role")).toBe("alert");
      // At accessibility sizes the reason has the orb's room.
      const orb = root.querySelector("i[data-orb]");
      expect(orb?.getAttribute("data-orb") ?? null).toBe(scale === 1 ? "breathing" : null);
      // The call controls give way to Open Settings and Close.
      expect(buttons(root)).toEqual([labels.minimize, labels.openSettings, labels.close]);
      await act(async () =>
        root
          .querySelector<HTMLButtonElement>(`button[aria-label="${labels.openSettings}"]`)!
          .click(),
      );
      expect(openedSettings).toEqual(["settings"]);
      await act(async () =>
        root.querySelector<HTMLButtonElement>(`button[aria-label="${labels.close}"]`)!.click(),
      );
      expect(closed).toEqual(["close"]);
      await unmount();
    },
  );

  test("a failure settings cannot fix offers only Close, which defaults to minimizing", async () => {
    const minimized: string[] = [];
    const { root, unmount } = await render(1, failedCall("device_not_found"), {
      onMinimize: () => minimized.push("minimize"),
    });
    expect(buttons(root)).toEqual([labels.minimize, labels.close]);
    await act(async () =>
      root.querySelector<HTMLButtonElement>(`button[aria-label="${labels.close}"]`)!.click(),
    );
    expect(minimized).toEqual(["minimize"]);
    await unmount();
  });
});

describe("the camera on a call", () => {
  afterEach(() => {
    fontScale = 1;
  });

  test("a call without a camera source shows no camera control", async () => {
    const { root, unmount } = await render(1, call({ phase: "active" }));
    expect(buttons(root)).not.toContain(labels.camera);
    await unmount();
  });

  test("a model without video shows no camera control", async () => {
    const { root, unmount } = await render(
      1,
      call({
        phase: "active",
        camera: { available: false, on: false, facing: "back", track: null, denied: false },
        setCamera: async () => undefined,
      }),
    );
    expect(buttons(root)).not.toContain(labels.camera);
    await unmount();
  });

  test.each([1, AX5])(
    "at text size %p the camera sits with the call controls and turns sharing on and off",
    async (scale) => {
      const presses: boolean[] = [];
      const value = (on: boolean) =>
        call({
          phase: "active",
          camera: { available: true, on, facing: "back", track: null, denied: false },
          setCamera: async (next) => void presses.push(next),
        });
      const off = await render(scale, value(false));
      expect(buttons(off.root)).toEqual([
        labels.minimize,
        labels.mute,
        labels.speaker,
        labels.camera,
        labels.end,
      ]);
      await act(async () =>
        off.root.querySelector<HTMLButtonElement>(`button[aria-label="${labels.camera}"]`)!.click(),
      );
      await off.unmount();
      const on = await render(scale, value(true));
      await act(async () =>
        on.root.querySelector<HTMLButtonElement>(`button[aria-label="${labels.camera}"]`)!.click(),
      );
      expect(presses).toEqual([true, false]);
      // The label keeps whole words under its button, like the others.
      expect(wordsFit(textOf(on.root, labels.camera), Math.min(COLUMN_LABEL, CONTENT / 4))).toBe(
        true,
      );
      await on.unmount();
    },
  );

  test("a shared camera floats in a self-view above the controls, and its X stops sharing like the camera button", async () => {
    tiles.length = 0;
    const presses: boolean[] = [];
    let flips = 0;
    const sharing = await render(
      1,
      call({
        phase: "active",
        camera: { available: true, on: true, facing: "back", track: null, denied: false },
        setCamera: async (next) => void presses.push(next),
        flipCamera: async () => void (flips += 1),
      }),
    );
    // Between the header and the controls, across the whole screen.
    expect(tiles.at(-1)).toEqual({
      area: { x: 0, y: 52, width: 375, height: 468 },
      facing: "back",
    });
    await act(async () =>
      sharing.root
        .querySelector<HTMLButtonElement>(`button[aria-label="${labels.stopCamera}"]`)!
        .click(),
    );
    await act(async () =>
      sharing.root
        .querySelector<HTMLButtonElement>(`button[aria-label="${labels.camera}"]`)!
        .click(),
    );
    // The X and the camera button do the same: stop sharing.
    expect(presses).toEqual([false, false]);
    await act(async () =>
      sharing.root
        .querySelector<HTMLButtonElement>(`button[aria-label="${labels.switchCamera}"]`)!
        .click(),
    );
    expect(flips).toBe(1);
    await sharing.unmount();

    tiles.length = 0;
    const off = await render(
      1,
      call({
        phase: "active",
        camera: { available: true, on: false, facing: "back", track: null, denied: true },
        setCamera: async () => undefined,
      }),
    );
    expect(tiles).toEqual([]);
    // A refused camera keeps the call on voice and says why.
    expect(off.root.querySelector('[data-testid="opengeni-call-camera-denied"]')?.textContent).toBe(
      labels.cameraNotAllowed,
    );
    await off.unmount();
  });

  test("a recorded call says so quietly, and plainly when recording is interrupted", async () => {
    const mark = (root: HTMLElement) =>
      root.querySelector<HTMLElement>('[data-testid="opengeni-call-recording"]');
    const plain = await render(1, call({ phase: "active" }));
    expect(mark(plain.root)).toBeNull();
    await plain.unmount();

    const recording = await render(1, call({ phase: "active", recording: "recording" }));
    expect(mark(recording.root)?.textContent).toBe("Recording");
    await recording.unmount();

    const interrupted = await render(1, call({ phase: "active", recording: "interrupted" }));
    expect(mark(interrupted.root)?.textContent).toBe("Recording interrupted");
    await interrupted.unmount();

    // Not while the call is ending.
    const ending = await render(1, call({ phase: "ending", recording: "recording" }));
    expect(mark(ending.root)).toBeNull();
    await ending.unmount();
  });
});
