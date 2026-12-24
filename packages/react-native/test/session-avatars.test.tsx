import { expect, mock, test } from "bun:test";
import type { RetainedArtifactMetadata, Session, SessionAvatar } from "@opengeni/sdk";
import { sessionListEntry } from "@opengeni/sdk";
import {
  sessionAvatarFallbackHue,
  sessionAvatarTileHex,
} from "@opengeni/react/session-avatar-model";
import { createElement, type ReactNode } from "react";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A chat's and an agent's avatar on the phone, as the web SessionAvatar draws
 * it: emoji on a tint of their hue, icons and letters white on it, and image
 * avatars opened with the person's own access, showing the initials until
 * they load or when they cannot. Bun cannot parse react-native's Flow
 * sources, so host components are DOM stand-ins that keep the test id, the
 * tile colour and an image's source.
 */
type HostProps = {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  style?: { backgroundColor?: string; borderTopWidth?: number } | unknown;
};
function host(tag: string) {
  return function Host(props: HostProps) {
    const style = props.style as { backgroundColor?: string; borderTopWidth?: number } | undefined;
    return createElement(
      tag,
      {
        "data-testid": props.testID,
        "aria-label": props.accessibilityLabel,
        "data-bg": typeof style === "object" && style ? style.backgroundColor : undefined,
        "data-hairline": style?.borderTopWidth ? "" : undefined,
      },
      props.children,
    );
  };
}

mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: host("div"),
  Modal: host("div"),
  TextInput: host("input"),
  ActivityIndicator: () => null,
  Animated: {
    View: host("div"),
    Value: function AnimatedValue() {},
    timing: () => ({ start: () => {} }),
  },
  Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  Linking: { openURL: async () => {} },
  Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: () => {} },
  Pressable: (props: HostProps & { children?: unknown }) =>
    createElement(
      "button",
      {
        "aria-label": props.accessibilityLabel,
        "data-min-height":
          typeof props.style === "function"
            ? props.style({ pressed: false }).minHeight
            : (props.style as { minHeight?: number } | undefined)?.minHeight,
      },
      typeof props.children === "function"
        ? (props.children as (state: { pressed: boolean }) => ReactNode)({ pressed: false })
        : (props.children as ReactNode),
    ),
  Image: (props: { source?: { uri?: string } }) => createElement("img", { src: props.source?.uri }),
  ActionSheetIOS: { showActionSheetWithOptions: () => {} },
  Alert: { alert: () => {} },
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: ({ children }: { children?: ReactNode }) => createElement("svg", null, children),
    Circle: nothing,
    Ellipse: nothing,
    Line: nothing,
    Path: nothing,
    Polygon: nothing,
    Polyline: nothing,
    Rect: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: {
    bezier: () => (value: number) => value,
    linear: (value: number) => value,
    inOut: () => (value: number) => value,
  },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutDown: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: 0 } }),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { SessionAvatar: NativeAvatar, useNativeSessionIdentity } =
  await import("../src/timeline/session-avatar");
const { SessionHeaderTitle, SessionRow, SessionRowList } =
  await import("../src/timeline/session-list");
const { forgetCreatorLabels } = await import("@opengeni/react/app/lib/creator-names");
const { useSessionCreators } = await import("../src/timeline/session-creators");

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const IMAGE_ID = "44444444-4444-4444-8444-444444444444";

function avatarClient(options: { contentType?: string; available?: boolean } = {}) {
  const reads: string[] = [];
  const client = {
    getRetainedArtifact: async (workspaceId: string, artifactId: string) => {
      reads.push(`metadata:${workspaceId}:${artifactId}`);
      return {
        artifactId,
        available: options.available ?? true,
        contentType: options.contentType ?? "image/png",
      } as unknown as RetainedArtifactMetadata;
    },
    createRetainedArtifactDownloadUrl: async (
      _workspaceId: string,
      artifact: { artifactId: string },
    ) => {
      reads.push(`download:${artifact.artifactId}`);
      return {
        url: `https://files.example/${artifact.artifactId}?signed=1`,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      };
    },
  };
  return { client, reads };
}

function tile(container: HTMLElement) {
  const element = container.querySelector<HTMLElement>("[data-testid^='session-avatar-']");
  return {
    kind: element?.dataset.testid?.slice("session-avatar-".length) ?? null,
    color: element?.dataset.bg ?? null,
    text: element?.textContent ?? "",
    image: element?.querySelector("img")?.getAttribute("src") ?? null,
  };
}

async function rendered(avatar: SessionAvatar, extra: Record<string, unknown> = {}) {
  const view = await renderComponent(
    createElement(NativeAvatar, {
      avatar,
      name: "Release desk",
      workspaceId: WORKSPACE_ID,
      ...extra,
    }),
  );
  await flush();
  return view;
}

test("emoji, icon and letter avatars draw the web's tiles", async () => {
  const emoji = await rendered({ kind: "emoji", emoji: "🦊", hue: 30 });
  expect(tile(emoji.container)).toMatchObject({
    kind: "emoji",
    text: "🦊",
    color: sessionAvatarTileHex("emojiLight", 30),
  });
  await emoji.unmount();

  const icon = await rendered({ kind: "icon", icon: "rocket", hue: 200 });
  expect(tile(icon.container)).toMatchObject({
    kind: "icon",
    color: sessionAvatarTileHex("solid", 200),
  });
  expect(icon.container.querySelector("svg")).not.toBeNull();
  await icon.unmount();

  const letters = await rendered({ kind: "letters", letters: "rd", hue: 120 });
  expect(tile(letters.container)).toMatchObject({
    kind: "letters",
    text: "RD",
    color: sessionAvatarTileHex("solid", 120),
  });
  await letters.unmount();
});

test("an image avatar loads with the person's access and is reused without a second read", async () => {
  const { client, reads } = avatarClient();
  const first = await renderComponent(
    createElement(NativeAvatar, {
      avatar: { kind: "image", artifactId: IMAGE_ID },
      name: "Release desk",
      workspaceId: WORKSPACE_ID,
      seed: SESSION_ID,
      client,
    }),
  );
  await flush();
  expect(tile(first.container)).toMatchObject({
    kind: "image",
    image: `https://files.example/${IMAGE_ID}?signed=1`,
  });
  await first.unmount();

  // Remounted (a scrolled or refreshed list), it shows the image at once.
  const again = await renderComponent(
    createElement(NativeAvatar, {
      avatar: { kind: "image", artifactId: IMAGE_ID },
      name: "Release desk",
      workspaceId: WORKSPACE_ID,
      client,
    }),
  );
  expect(tile(again.container).kind).toBe("image");
  await flush();
  expect(reads).toEqual([`metadata:${WORKSPACE_ID}:${IMAGE_ID}`, `download:${IMAGE_ID}`]);
  await again.unmount();
});

test("an image avatar the person cannot open, or that is not an image, shows the initials", async () => {
  for (const options of [{ available: false }, { contentType: "application/pdf" }]) {
    const { client } = avatarClient(options);
    const view = await rendered(
      { kind: "image", artifactId: crypto.randomUUID() },
      { client, seed: SESSION_ID },
    );
    // The chat's initials, on a colour kept stable by the chat's id.
    expect(tile(view.container)).toMatchObject({
      kind: "letters",
      text: "RD",
      color: sessionAvatarTileHex("solid", sessionAvatarFallbackHue(SESSION_ID)),
    });
    await view.unmount();
  }
  const withoutClient = await rendered({ kind: "image", artifactId: IMAGE_ID });
  expect(tile(withoutClient.container)).toMatchObject({ kind: "letters", text: "RD" });
  await withoutClient.unmount();
});

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    status: "idle",
    title: "Weekly release notes",
    titleSource: "user",
    model: "gpt-5",
    resources: [],
    metadata: {},
    updatedAt: "2026-11-08T10:00:00.000Z",
    ...overrides,
  } as unknown as Session;
}

test("a chat's row shows its avatar beside its title, and none without one", async () => {
  const withAvatar = await renderComponent(
    createElement(SessionRow, {
      session: session({ avatar: { kind: "emoji", emoji: "📣", hue: 280 } }),
      models: [],
      onPress: () => {},
    }),
  );
  expect(tile(withAvatar.container)).toMatchObject({ kind: "emoji", text: "📣" });
  await withAvatar.unmount();

  const plain = await renderComponent(
    createElement(SessionRow, { session: session(), models: [], onPress: () => {} }),
  );
  expect(tile(plain.container).kind).toBeNull();
  await plain.unmount();
});

function Header(props: { session: Session; client: unknown }) {
  const identity = useNativeSessionIdentity(props.session, props.client as never);
  return createElement(SessionHeaderTitle, {
    title: props.session.title ?? "",
    status: "idle",
    avatar: identity.avatar,
    agentName: identity.agentName,
  });
}

test("an agent's chat header shows the agent's current icon and name", async () => {
  const { client } = avatarClient();
  const agentReads: string[] = [];
  const withAgent = {
    ...client,
    getAgent: async (workspaceId: string, agentId: string) => {
      agentReads.push(`${workspaceId}:${agentId}`);
      return {
        id: agentId,
        name: "Release desk",
        avatar: { kind: "icon", icon: "megaphone", hue: 40 },
      };
    },
  };
  const view = await renderComponent(
    createElement(Header, {
      session: session({
        agentId: AGENT_ID,
        // The chat's own copy of the icon it started with is not what the header shows.
        avatar: { kind: "emoji", emoji: "🐢", hue: 10 },
      } as Partial<Session>),
      client: withAgent,
    }),
  );
  await flush();
  expect(agentReads).toEqual([`${WORKSPACE_ID}:${AGENT_ID}`]);
  expect(tile(view.container)).toMatchObject({
    kind: "icon",
    color: sessionAvatarTileHex("solid", 40),
  });
  expect(view.container.querySelector("[data-testid='session-header-agent']")?.textContent).toBe(
    "Release desk",
  );
  await view.unmount();
});

test("an ordinary chat header shows the chat's own avatar and no agent", async () => {
  const view = await renderComponent(
    createElement(Header, {
      session: session({ avatar: { kind: "letters", letters: "WR", hue: 90 } }),
      client: avatarClient().client,
    }),
  );
  await flush();
  expect(tile(view.container)).toMatchObject({ kind: "letters", text: "WR" });
  expect(view.container.querySelector("[data-testid='session-header-agent']")).toBeNull();
  await view.unmount();
});

test("a restored search title and a summary without resources or a model both name their workspace", async () => {
  const title = {
    id: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    displayTitle: "Garden project",
    updatedAt: "2026-11-08T10:00:00.000Z",
  };
  const view = await renderComponent(
    createElement(SessionRow, {
      session: title,
      workspaceName: "Design",
      models: [],
      onPress: () => {},
    }),
  );
  expect(view.container.querySelector("button")?.getAttribute("aria-label")).toBe(
    "Garden project, Design",
  );
  await view.rerender(
    createElement(SessionRow, {
      session: sessionListEntry(session({ title: "Garden plans", model: "", archived: true })),
      workspaceName: "Design",
      models: [],
      onPress: () => {},
    }),
  );
  expect(view.container.querySelector("button")?.getAttribute("aria-label")).toBe(
    "Garden plans, Archived, Design",
  );
  await view.unmount();
});

test("a search row says which chat a sub-agent chat is in, and that an archived chat is archived", async () => {
  const worker = await renderComponent(
    createElement(SessionRow, {
      session: session({ title: "Deploy worker", parentSessionId: AGENT_ID } as Partial<Session>),
      models: [],
      onPress: () => {},
      parentTitle: "Release lead",
    }),
  );
  expect(worker.container.textContent).toContain("in Release lead");
  expect(worker.container.querySelector("button")?.getAttribute("aria-label")).toBe(
    "Deploy worker, in Release lead",
  );
  await worker.unmount();

  const archived = await renderComponent(
    createElement(SessionRow, {
      session: session({ archived: true } as Partial<Session>),
      models: [],
      onPress: () => {},
    }),
  );
  expect(archived.container.textContent).toContain("Archived");
  expect(archived.container.textContent).not.toContain("in ");
  await archived.unmount();
});

test("a list separates its rows with hairlines unless its rows are plain", async () => {
  const sessions = ["a", "b", "c"].map((id) => session({ id } as Partial<Session>));
  const hairlines = async (variant?: "plain") => {
    const view = await renderComponent(
      createElement(SessionRowList, { sessions, models: [], onOpen: () => {}, variant }),
    );
    const count = view.container.querySelectorAll("[data-hairline]").length;
    await view.unmount();
    return count;
  };
  expect(await hairlines()).toBe(2);
  expect(await hairlines("plain")).toBe(0);
});

test("a plain row keeps a full touch target", async () => {
  const view = await renderComponent(
    createElement(SessionRowList, {
      sessions: [session()],
      models: [],
      onOpen: () => {},
      variant: "plain",
    }),
  );
  const row = view.container.querySelector("button");
  expect(Number(row?.getAttribute("data-min-height"))).toBeGreaterThanOrEqual(44);
  await view.unmount();
});

const person = (label?: string, subjectId = "user:maya") =>
  ({ kind: "subject", subjectId, ...(label ? { label } : {}) }) as const;

test("a sidebar row says who started the chat; automations and lists that don't ask show nobody", async () => {
  const chip = async (creator?: unknown) => {
    const view = await renderComponent(
      createElement(SessionRowList, {
        sessions: [session()],
        models: [],
        onOpen: () => {},
        variant: "plain",
        ...(creator === undefined ? {} : { creatorOf: () => creator as never }),
      }),
    );
    const shown = {
      initials: view.container.querySelector("[data-testid='session-creator']")?.textContent,
      label: view.container.querySelector("button")?.getAttribute("aria-label"),
    };
    await view.unmount();
    return shown;
  };
  const maya = await chip(person("Maya Lindqvist"));
  expect(maya.initials).toBe("ML");
  expect(maya.label).toContain("Created by Maya Lindqvist");
  for (const nobody of [
    undefined,
    null,
    person(),
    { kind: "service", subjectId: "scheduler", label: "Scheduler" },
    { kind: "subject", subjectId: "api_key:1", label: "Deploy key" },
  ]) {
    const none = await chip(nobody);
    expect(none.initials).toBeUndefined();
    expect(none.label).not.toContain("Created by");
  }
});

test("people without a stored name get theirs from the account or one read of the members", async () => {
  const names = async (creators: unknown[], extra: Partial<Session> = {}) => {
    let reads = 0;
    // A client of its own, since the read is kept per client and workspace.
    const client = {
      listWorkspaceMembers: async () => {
        reads += 1;
        return [{ subjectId: "user:omar", subjectLabel: "Omar Haddad" }] as never;
      },
    };
    const self = { subjectId: "user:maya", subjectLabel: "Maya Lindqvist" };
    const sessions = creators.map((createdBy, index) =>
      session({ id: `chat-${index}`, parentSessionId: null, createdBy, ...extra } as never),
    );
    function List() {
      const creatorOf = useSessionCreators({ client, workspaceId: WORKSPACE_ID, self, sessions });
      return createElement("p", null, sessions.map((each) => creatorOf(each)?.label ?? "-").join());
    }
    const view = await renderComponent(createElement(List));
    await flush();
    const text = view.container.textContent;
    await view.unmount();
    return { text, reads };
  };
  expect(
    await names([person(), person(undefined, "user:omar"), person(undefined, "user:omar")]),
  ).toEqual({ text: "Maya Lindqvist,Omar Haddad,Omar Haddad", reads: 1 });
  // Names that came with the chats need no read, and a sub-agent has none, as on web.
  expect(await names([person(), person("Ines Costa", "user:ines")])).toEqual({
    text: "Maya Lindqvist,Ines Costa",
    reads: 0,
  });
  expect(await names([person(undefined, "user:omar")], { parentSessionId: AGENT_ID })).toEqual({
    text: "-",
    reads: 0,
  });
});

test("a name belongs to the workspace it was read in, and a failed read is tried again", async () => {
  const OTHER = "99999999-9999-4999-8999-999999999999";
  let reads = 0;
  const reader = (answers: boolean) => ({
    listWorkspaceMembers: async () => {
      reads += 1;
      if (!answers) throw new Error("offline");
      return [{ subjectId: "user:omar", subjectLabel: "Omar Haddad" }] as never;
    },
  });
  const chats = () =>
    [WORKSPACE_ID, OTHER].map((workspaceId) =>
      session({
        id: workspaceId,
        workspaceId,
        parentSessionId: null,
        createdBy: person(undefined, "user:omar"),
      } as never),
    );
  type ListProps = { client: ReturnType<typeof reader>; sessions: Session[] };
  function List({ client, sessions }: ListProps) {
    const creatorOf = useSessionCreators({
      client,
      workspaceId: WORKSPACE_ID,
      self: null,
      sessions,
    });
    return createElement("p", null, sessions.map((each) => creatorOf(each)?.label ?? "-").join());
  }
  const working = await renderComponent(
    createElement(List, { client: reader(true), sessions: chats() }),
  );
  await flush();
  expect(working.container.textContent).toBe("Omar Haddad,-");
  await working.unmount();

  reads = 0;
  let answers = false;
  const client = { listWorkspaceMembers: () => reader(answers).listWorkspaceMembers() };
  const view = await renderComponent(createElement(List, { client, sessions: chats() }));
  await flush();
  expect([view.container.textContent, reads]).toEqual(["-,-", 1]);
  // The shared answer lapses after a minute; the next refresh of the list asks again.
  forgetCreatorLabels();
  answers = true;
  await view.rerender(createElement(List, { client, sessions: chats() }));
  await flush();
  expect([view.container.textContent, reads]).toEqual(["Omar Haddad,-", 2]);
  await view.unmount();
});
