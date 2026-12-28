import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, createElement, type ComponentType, type ReactNode } from "react";
import type { ToolCallItem } from "@opengeni/react/session";
import {
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";

/* A tool row whose result holds pictures kept with the session. Host components are DOM stand-ins. */
type Host = { children?: ReactNode; accessibilityLabel?: string };
const host = (tag: string) => (props: Host) =>
  createElement(tag, { "aria-label": props.accessibilityLabel }, props.children);
const nothing = () => null;

mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: host("div"),
  ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
  Pressable: (
    props: Omit<Host, "children"> & {
      children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      onPress?: () => void;
      disabled?: boolean;
    },
  ) =>
    createElement(
      "button",
      {
        type: "button",
        "aria-label": props.accessibilityLabel,
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    ),
  Image: (props: { source: { uri: string }; onError?: () => void }) =>
    createElement("img", { src: props.source.uri, onError: () => props.onError?.() }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
}));
mock.module("react-native-reanimated", () => {
  const layout = { duration: () => layout, delay: () => layout };
  return {
    default: { View: host("div"), Text: host("span") },
    cancelAnimation: () => {},
    Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
    FadeIn: layout,
    FadeInDown: layout,
    FadeOut: layout,
    LinearTransition: layout,
    interpolateColor: () => "#000",
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: (value: unknown) => ({ value }),
    withRepeat: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});
mock.module("../src/timeline/icon", () => ({
  Icon: nothing,
  useTextScale: () => (n: number) => n,
}));
mock.module("../src/timeline/image-viewer", () => ({
  NativeImageViewer: (props: { images: { alt: string }[]; index: number; visible: boolean }) =>
    props.visible ? createElement("section", null, props.images[props.index]!.alt) : null,
}));

const files = new Map<string, unknown>();
class FakeFile {
  uri: string;
  constructor(...parts: (string | { uri: string })[]) {
    this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
  }
  get exists() {
    return files.has(this.uri);
  }
  get size() {
    return (files.get(this.uri) as Uint8Array).byteLength;
  }
  write(bytes: Uint8Array) {
    files.set(this.uri, bytes);
  }
  delete() {
    files.delete(this.uri);
  }
}
class FakeDirectory {
  exists = true;
  uri: string;
  constructor(...parts: string[]) {
    this.uri = parts.join("/");
  }
  create() {}
  delete() {
    files.clear();
  }
}
mock.module("expo-file-system", () => ({
  File: FakeFile,
  Directory: FakeDirectory,
  Paths: { cache: "file:///cache" },
}));

registerDom();
const { ActivityRow, NativeActivityOptionsProvider } =
  (await import("../src/timeline/activity")) as unknown as {
    ActivityRow: ComponentType<{ item: ToolCallItem }>;
    NativeActivityOptionsProvider: ComponentType<{ value: object; children: ReactNode }>;
  };
const { createToolPicturesRenderer } = await import("../src/timeline/tool-pictures");
const { forgetPictures, keepPictureBytes, keptPicture } =
  await import("../src/timeline/picture-store");

const receipt = (id: string) => ({
  available: true,
  artifactId: id,
  kind: "computer_screenshot",
  contentType: "image/png",
  originalBytes: 3,
  sha256: "a".repeat(64),
  dimensions: { width: 300, height: 200 },
  retention: { policy: "session_screenshot" },
});

let reads: string[] = [];
let online = true;
let expired = false;
const client = {
  downloadRetainedScreenshot: async (_workspace: string, session: string, id: string) => {
    reads.push(`${session}/${id}`);
    if (!online) throw new Error("offline");
    if (expired) return { metadata: { available: false, reason: "expired" }, bytes: null };
    return { metadata: receipt(id), bytes: new Uint8Array([1, 2, 3]) };
  },
};

const renderToolPictures = createToolPicturesRenderer({
  client: client as never,
  workspaceId: "w",
  sessionId: "s",
});

let view: RenderedComponent | null = null;
const row = (output: unknown, options: object = {}) => {
  const item = {
    kind: "tool-call",
    id: "tool-1",
    callId: "call-1",
    name: "desk__cua_get_desktop_state",
    status: "complete",
    arguments: {},
    output,
  } as unknown as ToolCallItem;
  return (
    <NativeActivityOptionsProvider value={{ renderToolPictures, ...options }}>
      <ActivityRow item={item} />
    </NativeActivityOptionsProvider>
  );
};
async function openRow(output: unknown, options: object = {}) {
  view = await renderComponent(row(output, options));
  expect(reads).toEqual([]);
  await press(view.container.querySelector("button")!);
}
async function press(target: Element) {
  await act(async () => (target as HTMLButtonElement).click());
  await flush();
}
const images = () => [...view!.container.querySelectorAll("img")];
const text = () => view!.container.textContent!;

beforeEach(() => {
  reads = [];
  online = true;
  expired = false;
  forgetPictures();
});
afterEach(async () => {
  await view?.unmount();
  view = null;
});

test("an opened screenshot step shows the picture, not the data about it", async () => {
  await openRow(receipt("one"));
  expect(reads).toEqual(["s/one"]);
  expect(images()).toHaveLength(1);
  expect(images()[0]!.getAttribute("src")).toMatch(/^file:\/\/\/cache\/.+\.png$/u);
  expect(text()).not.toContain("sha256");
  expect(text()).not.toContain("RESULT");
  await press(images()[0]!.parentElement!);
  expect(view!.container.querySelector("section")!.textContent).toBe("Looked at the screen");
});

test("text and pictures in one result are both shown, and each picture has its own name", async () => {
  await openRow({
    content: [{ type: "text", text: "Page title" }, receipt("one"), receipt("two")],
  });
  expect(images()).toHaveLength(2);
  expect(text()).toContain("Page title");
  await press(images()[1]!.parentElement!);
  expect(view!.container.querySelector("section")!.textContent).toBe(
    "Looked at the screen, Image 2",
  );
});

test("a picture that can't be read says so and is read again on request", async () => {
  online = false;
  await openRow(receipt("one"));
  expect(images()).toHaveLength(0);
  expect(text()).toContain("Image unavailable");
  online = true;
  await press(view!.container.querySelector('[aria-label="Image unavailable. Retry"]')!);
  expect(images()).toHaveLength(1);
});

test("updates of the chat don't read a picture again that couldn't be read", async () => {
  online = false;
  await openRow(receipt("one"));
  expect(reads).toHaveLength(1);
  // The timeline makes new items on every event.
  for (let update = 0; update < 5; update += 1) {
    await view!.rerender(row(receipt("one")));
    await flush();
  }
  expect(reads).toHaveLength(1);
});

test("a picture the server has deleted offers no retry", async () => {
  expired = true;
  await openRow(receipt("one"));
  expect(reads).toHaveLength(1);
  expect(text()).toContain("Image unavailable");
  expect(view!.container.querySelector('[aria-label="Image unavailable. Retry"]')).toBeNull();
});

test("the same picture twice in one result is drawn twice", async () => {
  await openRow({ content: [receipt("one"), receipt("one")] });
  expect(images()).toHaveLength(2);
});

test("a picture that is no longer kept says so without offering to try again", async () => {
  await openRow({ available: false, artifactId: "one", reason: "expired" });
  expect(text()).toContain("Image unavailable");
  expect(text()).not.toContain("expired");
  expect(view!.container.querySelector('[aria-label="Image unavailable. Retry"]')).toBeNull();
  expect(reads).toEqual([]);
});

test("without a source the row reads as before", async () => {
  await openRow(receipt("one"), { renderToolPictures: undefined });
  expect(images()).toHaveLength(0);
  expect(text()).toContain("sha256");
});

test("bytes that arrive after signing out are not kept", async () => {
  let arrive: (bytes: Uint8Array) => void = () => {};
  const kept = keepPictureBytes("late", "image/png", () => new Promise((done) => (arrive = done)));
  forgetPictures();
  arrive(new Uint8Array([1]));
  await expect(kept).rejects.toThrow("signed out");
  expect(keptPicture("late")).toBeNull();
  expect(files.size).toBe(0);
});
