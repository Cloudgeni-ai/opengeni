import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { StoredFileClientLike, StoredFileSource } from "@opengeni/react/session";
import { act, createElement, type ReactNode, type Ref, useImperativeHandle } from "react";
import {
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";

/*
 * Full-screen images against a storage that behaves like the real one: a link
 * works for five minutes and is then refused. Bun can't parse react-native's
 * Flow sources, so its components are DOM stand-ins; an image loads or fails
 * when the test says so.
 */
const MINUTE = 60_000;
const LINK_LIFETIME = 5 * MINUTE;

type Host = { children?: ReactNode; accessibilityLabel?: string };
const host = (tag: string) => (props: Host) =>
  createElement(tag, { "aria-label": props.accessibilityLabel }, props.children);

let window = { width: 400, height: 800 };
let scrolledTo: number[] = [];
let zoomTo: (scale: number) => void = () => {};
let pagesTurn = true;
let turnPage: (page: number) => void = () => {};
let appState: (state: string) => void = () => {};
const shared: unknown[] = [];

mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: (props: Host & { onScroll: (event: unknown) => void }) => {
    zoomTo = (zoomScale) => props.onScroll({ nativeEvent: { zoomScale } });
    return createElement("div", null, props.children);
  },
  Modal: (props: Host & { visible: boolean }) =>
    props.visible ? createElement("section", null, props.children) : null,
  ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
  Pressable: (props: Host & { onPress?: (event: unknown) => void; disabled?: boolean }) =>
    createElement(
      "button",
      {
        type: "button",
        "aria-label": props.accessibilityLabel,
        disabled: props.disabled,
        onClick: () => props.onPress?.({ nativeEvent: { locationX: 0, locationY: 0 } }),
      },
      props.children,
    ),
  Image: (props: {
    source: { uri: string };
    onLoad?: (event: unknown) => void;
    onError?: () => void;
  }) =>
    createElement("img", {
      src: props.source.uri,
      onLoad: () => props.onLoad?.({ nativeEvent: { source: { width: 300, height: 600 } } }),
      onError: () => props.onError?.(),
    }),
  // Every page is drawn, in its own box.
  FlatList: (props: {
    data: unknown[];
    ref?: Ref<unknown>;
    scrollEnabled: boolean;
    renderItem: (entry: { item: unknown; index: number }) => ReactNode;
    keyExtractor: (item: unknown, index: number) => string;
    onMomentumScrollEnd: (event: unknown) => void;
  }) => {
    useImperativeHandle(props.ref, () => ({
      scrollToOffset: ({ offset }: { offset: number }) => scrolledTo.push(offset),
    }));
    pagesTurn = props.scrollEnabled;
    turnPage = (page) =>
      props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: page * window.width } } });
    return props.data.map((item, index) =>
      createElement(
        "article",
        { key: props.keyExtractor(item, index) },
        props.renderItem({ item, index }),
      ),
    );
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState = listener;
      return { remove: () => (appState = () => {}) };
    },
  },
  PixelRatio: { get: () => 3 },
  Platform: { OS: "ios" },
  Share: { share: async (content: unknown) => shared.push(content) },
  StatusBar: () => null,
  useWindowDimensions: () => window,
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("../src/timeline/icon", () => ({ Icon: () => null }));

/** What storage has: the picture's bytes, by the link that reads it. */
let online = true;
let deleted = new Set<string>();
/** What each picture weighs; a few bytes when it isn't given. */
let weight = 0;
const downloads: string[] = [];
const files = new Map<string, string>();

class FakeFile {
  uri: string;
  constructor(...parts: (string | { uri: string })[]) {
    this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
  }
  get exists() {
    return files.has(this.uri);
  }
  get size() {
    return weight || (files.get(this.uri)?.length ?? 0);
  }
  delete() {
    files.delete(this.uri);
  }
  copySync(target: FakeFile) {
    files.set(target.uri, files.get(this.uri)!);
  }
  static async downloadFileAsync(url: string, target: FakeFile) {
    downloads.push(url);
    const { searchParams, pathname } = new URL(url);
    if (!online) throw new Error("The network connection was lost.");
    if (Number(searchParams.get("until")) <= Date.now()) throw new Error("status 400");
    if (deleted.has(pathname.slice(1))) throw new Error("status 404");
    files.set(target.uri, `bytes of ${pathname}`);
    return target;
  }
}
class FakeDirectory {
  uri: string;
  constructor(...parts: string[]) {
    this.uri = parts.join("/");
  }
  exists = true;
  create() {}
  delete() {
    for (const uri of files.keys()) if (uri.startsWith(this.uri)) files.delete(uri);
  }
}
mock.module("expo-file-system", () => ({
  File: FakeFile,
  Directory: FakeDirectory,
  Paths: { cache: "file:///cache" },
}));

registerDom();
const { NativeImageViewer } = await import("../src/timeline/image-viewer");
const {
  forgetPictures,
  keepPicture,
  keptPicture,
  loadPicture,
  pictureId,
  storedPicture,
  useKeptPicture,
} = await import("../src/timeline/picture-store");
const { readStoredFilePreviewUrl } = await import("@opengeni/react/session");

function storage(): StoredFileSource {
  return {
    workspaceId: "workspace",
    client: {
      createFileDownloadUrl: async (_workspaceId: string, fileId: string) => {
        if (!online) throw new Error("offline");
        const until = Date.now() + LINK_LIFETIME;
        return {
          url: `https://storage.example/${fileId}?until=${until}`,
          expiresAt: new Date(until).toISOString(),
        };
      },
    } as unknown as StoredFileClientLike,
  };
}

const NAMES = ["first", "second", "third"];
const gallery = (source: StoredFileSource, names = NAMES) =>
  names.map((name) => storedPicture(source, name, { alt: name, filename: `${name}.png` }));

/** What a thumbnail did: show the picture, and so leave its copy on the phone. */
async function thumbnail(source: StoredFileSource, name: string): Promise<void> {
  await keepPicture(
    pictureId(source.client, source.workspaceId, name),
    await readStoredFilePreviewUrl(source, name),
  );
}

let view: RenderedComponent | null = null;
let closed = 0;
async function open(source: StoredFileSource, index = 0, names = NAMES) {
  view = await renderComponent(
    <NativeImageViewer
      images={gallery(source, names)}
      index={index}
      visible
      onClose={() => (closed += 1)}
    />,
  );
  await flush();
}
/** What it says; the space that keeps "2 of 3" on one line is an ordinary one here. */
const text = () => view!.container.textContent!.replaceAll("\u00a0", " ");
const page = (index: number) => view!.container.querySelectorAll("article")[index]!;
const drawn = (index: number) => page(index).querySelector("img")?.getAttribute("src") ?? null;
const button = (name: string) =>
  [...view!.container.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
  )!;
const fire = async (target: Element, event: string) => {
  await act(async () => {
    target.dispatchEvent(new Event(event, { bubbles: event === "click" }));
  });
  await flush();
};

let now = 0;
const later = (milliseconds: number) => setSystemTime(new Date((now += milliseconds)));
beforeEach(() => {
  now = Date.parse("2026-12-26T12:00:00Z");
  later(0);
  online = true;
  deleted = new Set();
  weight = 0;
  window = { width: 400, height: 800 };
  forgetPictures();
  files.clear();
  downloads.length = 0;
  shared.length = 0;
  scrolledTo = [];
  closed = 0;
});
afterEach(async () => {
  await view?.unmount();
  view = null;
  setSystemTime();
});

test("a picture whose link ran out opens at once from the thumbnail's copy", async () => {
  const source = storage();
  await thumbnail(source, "first");
  later(LINK_LIFETIME + MINUTE);
  online = false;
  downloads.length = 0;
  await open(source, 0, ["first"]);
  expect(drawn(0)).toStartWith("file:///cache/");
  expect(downloads).toEqual([]);
});

test("without a copy, a link that ran out is replaced before the picture is fetched", async () => {
  const source = storage();
  await readStoredFilePreviewUrl(source, "first");
  later(LINK_LIFETIME + MINUTE);
  await open(source, 0, ["first"]);
  expect(drawn(0)).toStartWith("file:///cache/");
  expect(downloads).toEqual([`https://storage.example/first?until=${now + LINK_LIFETIME}`]);
});

test("a link that storage refuses although it should still work is replaced once", async () => {
  const source = storage();
  const refused = `https://storage.example/first?until=${now - 1}`;
  const good = `https://storage.example/first?until=${now + LINK_LIFETIME}`;
  const asked: boolean[] = [];
  view = await renderComponent(
    <NativeImageViewer
      images={[
        {
          url: refused,
          alt: "first",
          id: pictureId(source.client, "workspace", "first"),
          link: async ({ refresh }) => {
            asked.push(refresh);
            return refresh ? good : refused;
          },
        },
      ]}
      index={0}
      visible
      onClose={() => {}}
    />,
  );
  await flush();
  expect(asked).toEqual([false, true]);
  expect(downloads).toEqual([refused, good]);
  expect(drawn(0)).toStartWith("file:///cache/");
});

test("a link that runs out between two pictures is replaced for the next one", async () => {
  const source = storage();
  for (const name of NAMES) await readStoredFilePreviewUrl(source, name);
  await open(source, 0, ["first"]);
  expect(drawn(0)).not.toBeNull();
  later(LINK_LIFETIME + MINUTE);
  // The list mounts the next page when the person gets near it.
  await view!.rerender(
    <NativeImageViewer images={gallery(source)} index={0} visible onClose={() => {}} />,
  );
  await flush();
  await act(async () => turnPage(1));
  expect(drawn(1)).toStartWith("file:///cache/");
  expect(downloads.at(-1)).toContain(`until=${now + LINK_LIFETIME}`);
  expect(text()).toContain("2 of 3");
});

test("Share hands over the file under its own name, long after the link ran out", async () => {
  const source = storage();
  await open(source, 1);
  later(LINK_LIFETIME + MINUTE);
  online = false;
  await fire(button("Share"), "click");
  expect(shared).toEqual([{ url: "file:///cache/opengeni-share/second.png" }]);
  expect(files.get("file:///cache/opengeni-share/second.png")).toBe("bytes of /second");
});

test("a picture that can't load says so, closes, and loads when tried again", async () => {
  const source = storage();
  deleted.add("first");
  await open(source, 0, ["first"]);
  expect(text()).toContain("Couldn't load this image.");
  expect(page(0).querySelector("[data-spinner]")).toBeNull();
  await fire(button("Close"), "click");
  expect(closed).toBe(1);
  await fire(button("Share"), "click");
  expect(shared).toEqual([]);
  expect(text()).toContain("Couldn't share this image.");
  await fire(button("Try again"), "click");
  expect(text()).toContain("Couldn't load this image.");
  deleted.clear();
  await fire(button("Try again"), "click");
  expect(drawn(0)).toStartWith("file:///cache/");
  expect(text()).not.toContain("Couldn't load this image.");
});

test("a picture that failed without a network loads when the person is back in the app", async () => {
  const source = storage();
  online = false;
  await open(source, 0, ["first"]);
  expect(text()).toContain("Couldn't load this image.");
  online = true;
  await act(async () => appState("active"));
  await flush();
  expect(drawn(0)).toStartWith("file:///cache/");
});

test("a host's plain link that doesn't load never leaves a spinner", async () => {
  view = await renderComponent(
    <NativeImageViewer
      images={[{ url: "https://host.example/gone.png", alt: "gone" }]}
      index={0}
      visible
      onClose={() => {}}
    />,
  );
  await fire(page(0).querySelector("img")!, "error");
  expect(drawn(0)).toBe("https://host.example/gone.png");
  await fire(page(0).querySelector("img")!, "error");
  expect(text()).toContain("Couldn't load this image.");
  expect(page(0).querySelector("[data-spinner]")).toBeNull();
});

test("a copy that can't be drawn is fetched again", async () => {
  const source = storage();
  await thumbnail(source, "first");
  await open(source, 0, ["first"]);
  const broken = drawn(0);
  await fire(page(0).querySelector("img")!, "error");
  expect(drawn(0)).toStartWith("file:///cache/");
  expect(drawn(0)).not.toBe(broken);
});

test("the open picture stays when others arrive before it, and when the phone turns", async () => {
  const source = storage();
  const show = (names: string[]) => (
    <NativeImageViewer images={gallery(source, names)} index={0} visible onClose={() => {}} />
  );
  view = await renderComponent(show(["second", "third"]));
  await act(async () => turnPage(1));
  expect(text()).toContain("2 of 2");
  await view.rerender(show(NAMES));
  expect(text()).toContain("3 of 3");
  expect(scrolledTo).toEqual([800]);
  window = { width: 800, height: 400 };
  await view.rerender(show(NAMES));
  expect(text()).toContain("3 of 3");
  expect(scrolledTo).toEqual([800, 1600]);
});

test("the last picture can be removed while it is open", async () => {
  const source = storage();
  const show = (names: string[]) => (
    <NativeImageViewer images={gallery(source, names)} index={2} visible onClose={() => {}} />
  );
  view = await renderComponent(show(NAMES));
  await flush();
  expect(text()).toContain("3 of 3");
  await view.rerender(show(["first", "second"]));
  expect(text()).toContain("2 of 2");
  await fire(button("Share"), "click");
  expect(shared).toEqual([{ url: "file:///cache/opengeni-share/second.png" }]);
});

test("a zoomed picture stops the pages from turning, also after the phone turned", async () => {
  const source = storage();
  const show = () => (
    <NativeImageViewer
      images={gallery(source, ["first", "second"])}
      index={0}
      visible
      onClose={() => {}}
    />
  );
  view = await renderComponent(show());
  await flush();
  await act(async () => zoomTo(3));
  expect(pagesTurn).toBe(false);
  window = { width: 800, height: 400 };
  await view.rerender(show());
  expect(pagesTurn).toBe(true);
  await act(async () => zoomTo(3));
  expect(pagesTurn).toBe(false);
});

test("beyond the limit, the picture used longest ago goes, and never an open one", async () => {
  weight = 80 * 1024 * 1024;
  const source = storage();
  const id = (name: string) => pictureId(source.client, "workspace", name);
  await open(source, 0, ["first"]);
  await thumbnail(source, "second");
  await thumbnail(source, "third");
  expect(NAMES.map((name) => keptPicture(id(name)) !== null)).toEqual([true, false, true]);
  await view!.unmount();
  view = null;
  // Used again, so "third" is now the one used longest ago.
  await loadPicture(storedPicture(source, "first", { alt: "" }));
  await thumbnail(source, "second");
  expect(NAMES.map((name) => keptPicture(id(name)) !== null)).toEqual([true, true, false]);
});

test("pictures from an earlier run are deleted, also when this run showed none", () => {
  files.set("file:///cache/opengeni-pictures/1.png", "left behind");
  files.set("file:///cache/opengeni-share/first.png", "left behind");
  forgetPictures();
  expect([...files.keys()]).toEqual([]);
});

test("a picture that was loading at sign-out leaves nothing behind", async () => {
  const source = storage();
  const picture = storedPicture(source, "first", { alt: "" });
  let answer = () => {};
  const waits = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  const loading = loadPicture({
    ...picture,
    link: async (options) => {
      asked += 1;
      await waits;
      return await picture.link!(options);
    },
  });
  forgetPictures();
  answer();
  await expect(loading).rejects.toThrow("signed out");
  expect(asked).toBe(1);
  expect([...files.keys()]).toEqual([]);
});

test("two accounts never share a copy, and signing out deletes them", async () => {
  const mine = storage();
  await thumbnail(mine, "first");
  const theirs = storage();
  const id = pictureId(mine.client, "workspace", "first");
  expect(keptPicture(id)).not.toBeNull();
  expect(keptPicture(pictureId(theirs.client, "workspace", "first"))).toBeNull();
  forgetPictures();
  expect(keptPicture(id)).toBeNull();
  expect([...files.keys()]).toEqual([]);
});

test("a thumbnail draws the copy, and the link itself when no copy can be made", async () => {
  const source = storage();
  const id = pictureId(source.client, "workspace", "first");
  let errors = 0;
  function Thumbnail(props: { link: string }) {
    const picture = useKeptPicture(id, props.link, () => (errors += 1));
    return picture.url ? <img alt="" src={picture.url} onError={picture.onError} /> : null;
  }
  const refused = `https://storage.example/first?until=${now - 1}`;
  view = await renderComponent(<Thumbnail link={refused} />);
  await flush();
  const image = () => view!.container.querySelector("img")!;
  expect(image().getAttribute("src")).toBe(refused);
  await fire(image(), "error");
  expect(errors).toBe(1);
  await view.rerender(
    <Thumbnail link={`https://storage.example/first?until=${now + LINK_LIFETIME}`} />,
  );
  await flush();
  expect(image().getAttribute("src")).toStartWith("file:///cache/");
});
