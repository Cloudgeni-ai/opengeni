import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  useRef,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  ConnectController,
  ConnectPopupClosedError,
  type ConnectAttempt,
  type ConnectTransport,
} from "@opengeni/connect";
import type { AuthNeededItem, PendingApproval } from "@opengeni/react/session";
import { registerDom, renderComponent, type RenderedComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements. The cards and the shared connect model under
 * test are the real ones.
 */
function hostElement(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
  }) {
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-testid": props.testID,
      },
      props.children,
    );
  };
}

mock.module("react-native", () => {
  const TextInput = forwardRef(function TextInput(props: Record<string, unknown>, ref) {
    const node = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => ({
      clear: () => {
        if (node.current) node.current.value = "";
      },
      measureInWindow: () => undefined,
    }));
    return createElement("input", {
      ref: node,
      "aria-label": props.accessibilityLabel,
      placeholder: props.placeholder,
      disabled: props.editable === false,
      onChange: (event: { target: { value: string } }) =>
        (props.onChangeText as ((value: string) => void) | undefined)?.(event.target.value),
    });
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: hostElement("div"),
    Text: hostElement("span"),
    ScrollView: hostElement("div"),
    ActivityIndicator: () => null,
    Pressable,
    TextInput,
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    // Bun keeps one "react-native" module per test process: expose every
    // export a later test file's component graph links against.
    Modal: hostElement("div"),
    KeyboardAvoidingView: hostElement("div"),
    Animated: {
      View: hostElement("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    Alert: { alert: () => {} },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    FlatList: hostElement("div"),
    Image: (props: { source?: { uri?: string } }) =>
      createElement("img", { src: props.source?.uri, "data-mark": "image" }),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
// A connection's SVG mark, with the markup it was given.
mock.module("react-native-svg/css", () => ({
  SvgCss: (props: { xml: string }) => createElement("svg", { "data-xml": props.xml }),
  SvgCssUri: (props: { uri: string }) => createElement("svg", { "data-uri": props.uri }),
}));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    Circle: nothing,
    Defs: nothing,
    Line: nothing,
    LinearGradient: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
    Stop: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: hostElement("div"), Text: hostElement("span"), ScrollView: hostElement("div") },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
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

const {
  NativeAuthNeededRow,
  NativeConnectSetup,
  NativeIntegrationCapabilityCard,
  NativeMcpCapabilityCard,
  nativeConnectWindowHost,
  useNativeInChatConnect,
} =
  (await import("../src/timeline/in-chat-connect")) as typeof import("../src/timeline/in-chat-connect");
const { ConnectionMark, nativeConnectionLogos } =
  (await import("../src/timeline/connection-mark")) as typeof import("../src/timeline/connection-mark");
const { SERVICE_MARKS } = await import("../../react/src/service-marks");
const { configureContentHosting } = await import("../../react/src/lib/content-hosting");
const { forgetRemoteLogos } = await import("../src/passive-svg");
const { ApprovalStrip } = (await import("../src/timeline/decisions")) as {
  ApprovalStrip: ComponentType<{
    approvals: PendingApproval[];
    onDecide: (id: string, decision: "approve" | "reject", content?: unknown) => Promise<void>;
  }>;
};

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  const current = mounted;
  mounted = null;
  await current?.unmount();
});

function authItem(overrides: Partial<AuthNeededItem> = {}): AuthNeededItem {
  return {
    kind: "auth-needed",
    id: "auth-1",
    turnId: "turn-1",
    serverId: null,
    providerDomain: "linear.app",
    connectionId: null,
    reason: "expired",
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    occurredAt: "2026-10-25T12:00:00.000Z",
    ...overrides,
  };
}

const buttonLabels = () =>
  [...mounted!.container.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent?.trim(),
  );

describe("native connection row", () => {
  test("a first-time connection says connect, never reconnect", async () => {
    mounted = await renderComponent(
      <NativeAuthNeededRow item={authItem({ reason: "missing_connection" })} />,
    );
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Connect Linear");
    expect(text).not.toMatch(/reconnect/i);
  });

  test("a lapsed connection with a link offers to reconnect", async () => {
    const opened: string[] = [];
    mounted = await renderComponent(
      <NativeAuthNeededRow
        item={authItem({ connectionId: "conn-1", authorizationUrl: "https://linear.app/auth" })}
        openUrl={(url) => opened.push(url)}
      />,
    );
    expect(mounted.container.textContent).toContain("Reconnect Linear");
    await act(async () => {
      [...mounted!.container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Reconnect"))!
        .click();
    });
    expect(opened).toEqual(["https://linear.app/auth"]);
  });

  test("a computer request says it connects from that computer and shares this chat", async () => {
    const computer = authItem({
      reason: "missing_connection",
      providerDomain: "opengeni.ai",
      capability: {
        id: "api:connected-machine",
        name: "Connected Machine",
        kind: "api",
        source: "built_in",
        action: "connect",
        rationale: "Connect the laptop at home.",
        requiredVariables: [],
      },
    } as Partial<AuthNeededItem>);
    let shared = 0;
    mounted = await renderComponent(
      <NativeAuthNeededRow item={computer} onShareConversation={() => (shared += 1)} />,
    );
    expect(mounted.container.textContent).toContain(
      "A computer connects from the computer itself.",
    );
    await act(async () => {
      [...mounted!.container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Share link to this chat"))!
        .click();
    });
    expect(shared).toBe(1);
    await mounted.unmount();

    // A host without a conversation link keeps the plain explanation.
    mounted = await renderComponent(<NativeAuthNeededRow item={computer} />);
    expect(mounted.container.textContent).toContain("This app hasn't enabled computer setup here.");
    expect(buttonLabels()).toEqual([]);
  });
});

describe("native connection logos", () => {
  const api = {
    catalogAssetUrl: (path: string | null) => (path ? `https://api.test/v1/${path}` : null),
  };
  // Remote logos are fetched once, to learn their type and draw their bytes:
  // these all answer with the same PNG, whatever their address says.
  const PNG_BYTES = new Uint8Array([137, 80, 78, 71]);
  const PNG_DATA = "data:image/png;base64,iVBORw==";
  let fetched: string[] = [];
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    fetched = [];
    globalThis.fetch = (async (url: string) => {
      fetched.push(url);
      return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    forgetRemoteLogos();
  });
  const entry = (fields: Record<string, unknown>) =>
    ({
      kind: "mcp",
      source: "registry",
      logoAssetPath: null,
      metadata: {},
      providerDomain: null,
      connectionRef: null,
      ...fields,
    }) as never;
  const marks = () =>
    [...mounted!.container.querySelectorAll("[data-mark], svg")].map(
      (node) =>
        node.getAttribute("src") ?? node.getAttribute("data-uri") ?? node.getAttribute("data-xml"),
    );

  test("each connection finds its real logo as the web does, and only loads what the app may", () => {
    const logos = nativeConnectionLogos(
      [
        entry({
          id: "mcp:integrations-sh:calendarmcp-googleapis-com-5c1f0e2a7b44",
          mcpUrl: "https://calendarmcp.googleapis.com/mcp/v1",
          providerDomain: "calendarmcp.googleapis.com",
          runtime: { available: true, mcpServerId: "calendar" },
        }),
        entry({
          id: "mcp:slack",
          providerDomain: "slack.com",
          logoAssetPath: "catalog-assets/slack.png",
        }),
        // Only an upstream address: without an image proxy ticket it isn't loaded.
        entry({
          id: "mcp:vendor",
          providerDomain: "vendor.io",
          metadata: { originalLogoUrl: "https://logos.vendor.io/mark.png" },
        }),
        entry({
          id: "mcp:opengeni-production",
          source: "manual",
          endpointUrl: "https://app.opengeni.ai/v1/workspaces/ws-1/mcp",
        }),
      ],
      api,
    );
    expect(logos.forServer("calendar")).toBe(SERVICE_MARKS["google-calendar"]);
    expect(logos.forDomain("gmailmcp.googleapis.com")).toBe(SERVICE_MARKS.gmail);
    expect(logos.forServer("mcp:slack")).toBe("https://api.test/v1/catalog-assets/slack.png");
    expect(logos.forServer("mcp:vendor")).toBeNull();
    expect(logos.forServer("mcp:opengeni-production")).toBeNull();
  });

  test("with the image proxy, a workspace's own MCP shows its site icon on its connect card", async () => {
    configureContentHosting({
      imageProxy: {
        url: "https://api.test/v1/image-proxy",
        directOrigins: ["https://api.test"],
        ticket: "t.sig",
      },
    });
    try {
      const client = {
        ...api,
        getClientConfig: async () => ({ chatConnections: true }),
        getAccessContext: async () => ({ workspaceGrants: [] }),
        listCapabilities: async () => ({
          items: [
            entry({
              id: "mcp:opengeni-production",
              name: "Opengeni Production",
              source: "manual",
              endpointUrl: "https://app.opengeni.ai/v1/workspaces/ws-1/mcp",
            }),
          ],
        }),
      };
      const request = authItem({
        source: "capability",
        reason: "missing_connection",
        providerDomain: "app.opengeni.ai",
        capability: {
          id: "mcp:opengeni-production",
          name: "Opengeni Production",
          kind: "mcp",
          source: "manual",
          action: "connect",
          rationale: "To read production.",
          requiredVariables: [],
        },
      } as Partial<AuthNeededItem>);
      mounted = await renderComponent(<ConnectHarness client={client} item={request} />);
      await flush();
      await flush();
      // Fetched once through the proxy, and drawn from those bytes.
      expect(fetched).toEqual([
        "https://api.test/v1/image-proxy?url=https%3A%2F%2Fopengeni.ai%2Ffavicon.ico&ticket=t.sig",
      ]);
      expect(marks()).toEqual([PNG_DATA]);
    } finally {
      configureContentHosting({});
    }
  });

  test("a mark draws the logo it is given, and its letters only without one", async () => {
    mounted = await renderComponent(
      <>
        <ConnectionMark name="Google Calendar" logo={SERVICE_MARKS["google-calendar"]} />
        <ConnectionMark name="Gmail" logo={SERVICE_MARKS.gmail} />
        <ConnectionMark name="Opengeni Production" logo={null} />
      </>,
    );
    expect(marks()).toEqual([
      decodeURIComponent(SERVICE_MARKS["google-calendar"].slice("data:image/svg+xml,".length)),
      SERVICE_MARKS.gmail,
    ]);
    expect(mounted.container.textContent).toBe("OP");
  });

  test("a remote logo is drawn by the type in its bytes, and an active SVG never", async () => {
    const passive = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const bodies: Record<string, Response> = {
      "https://api.test/logo/svg": new Response(passive, {
        headers: { "content-type": "image/svg+xml" },
      }),
      // A legacy icon address that serves an SVG.
      "https://api.test/logo/icon.png": new Response(passive, {
        headers: { "content-type": "image/svg+xml" },
      }),
      "https://api.test/logo/png": new Response(PNG_BYTES, {
        headers: { "content-type": "image/png" },
      }),
      "https://api.test/logo/active.svg": new Response(
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://tracker.example/p.png"/></svg>',
        { headers: { "content-type": "image/svg+xml" } },
      ),
    };
    globalThis.fetch = (async (url: string) => bodies[url]!) as unknown as typeof fetch;
    mounted = await renderComponent(
      <>
        <ConnectionMark name="Extensionless" logo="https://api.test/logo/svg" />
        <ConnectionMark name="Legacy icon" logo="https://api.test/logo/icon.png" />
        <ConnectionMark name="Raster" logo="https://api.test/logo/png" />
        <ConnectionMark name="Tracker" logo="https://api.test/logo/active.svg" />
      </>,
    );
    await flush();
    await flush();
    expect(marks()).toEqual([passive, passive, PNG_DATA]);
    expect(mounted.container.textContent).toBe("TR");
  });

  test("a prepared setup for a new server shows its site icon through the proxy", async () => {
    configureContentHosting({
      imageProxy: {
        url: "https://api.test/v1/image-proxy",
        directOrigins: ["https://api.test"],
        ticket: "t.sig",
      },
    });
    try {
      const client = {
        ...api,
        getClientConfig: async () => ({ chatConnections: true }),
        getAccessContext: async () => ({ workspaceGrants: [] }),
        listCapabilities: async () => ({ items: [] }),
      };
      const mcpSetup = {
        name: "Records MCP",
        endpointUrl: "https://mcp.records.io/mcp",
        headers: [{ name: "X-API-Key", secret: "key" }],
        secretFields: [{ id: "key", label: "API key" }],
      };
      const request = authItem({
        source: "capability",
        reason: "missing_connection",
        providerDomain: "mcp.records.io",
        setupRequest: {
          kind: "mcp",
          name: mcpSetup.name,
          endpointUrl: mcpSetup.endpointUrl,
          rationale: "Find records.",
          ownership: "personal",
          mcpSetup,
        },
      } as Partial<AuthNeededItem>);
      mounted = await renderComponent(<ConnectHarness client={client} item={request} />);
      await flush();
      await flush();
      // Fetched once through the proxy, and drawn from those bytes.
      expect(fetched).toEqual([
        "https://api.test/v1/image-proxy?url=https%3A%2F%2Frecords.io%2Ffavicon.ico&ticket=t.sig",
      ]);
      expect(marks()).toEqual([PNG_DATA]);
    } finally {
      configureContentHosting({});
    }
  });

  test("a sign-in row shows its service's mark, never its letters", async () => {
    mounted = await renderComponent(
      <NativeAuthNeededRow item={authItem({ providerDomain: "gmailmcp.googleapis.com" })} />,
    );
    expect(marks()).toEqual([SERVICE_MARKS.gmail]);
  });

  test("a connect request finds its connector's logo in the catalog it reads", async () => {
    const client = {
      ...api,
      getClientConfig: async () => ({ chatConnections: true }),
      getAccessContext: async () => ({ workspaceGrants: [] }),
      listCapabilities: async () => ({
        items: [
          entry({
            id: "mcp:slack",
            name: "Slack",
            providerDomain: "slack.com",
            logoAssetPath: "catalog-assets/slack.png",
          }),
        ],
      }),
    };
    const request = authItem({
      source: "capability",
      reason: "missing_connection",
      providerDomain: "slack.com",
      capability: {
        id: "mcp:slack",
        name: "Slack",
        kind: "mcp",
        source: "registry",
        action: "connect",
        rationale: "To read the channel.",
        requiredVariables: [],
      },
    } as Partial<AuthNeededItem>);
    mounted = await renderComponent(<ConnectHarness client={client} item={request} />);
    await flush();
    await flush();
    expect(fetched).toEqual(["https://api.test/v1/catalog-assets/slack.png"]);
    expect(marks()).toEqual([PNG_DATA]);
  });
});

describe("native sign-in window host", () => {
  test("opens the system sign-in browser and reports it closed once it returns", async () => {
    let finish: () => void = () => undefined;
    const opened: string[] = [];
    let dismissed = 0;
    const host = nativeConnectWindowHost({
      openAuthSession: (url) => {
        opened.push(url);
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
      dismiss: () => {
        dismissed += 1;
      },
    });
    const reserved = host.reserve();
    const popup = reserved.navigation.openPopup("https://provider.example/authorize");
    await Promise.resolve();
    await Promise.resolve();
    expect(opened).toEqual(["https://provider.example/authorize"]);
    expect(popup?.closed).toBe(false);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(popup?.closed).toBe(true);
    // Already back in the app: nothing left to dismiss.
    reserved.close();
    expect(dismissed).toBe(0);
  });

  test("closing an open sign-in dismisses the browser, and plain HTTP is refused", () => {
    let dismissed = 0;
    const host = nativeConnectWindowHost({
      openAuthSession: () => new Promise(() => undefined),
      dismiss: () => {
        dismissed += 1;
      },
    });
    const reserved = host.reserve();
    reserved.navigation.openPopup("https://provider.example/authorize");
    reserved.close();
    expect(dismissed).toBe(1);
    expect(() => host.open().redirect("http://provider.example/authorize")).toThrow();
  });
});

describe("native approval card", () => {
  test("an app action reads as one plain question with Allow and Cancel", async () => {
    const decided: string[] = [];
    const args = {
      id: "createOrganizationInvitation",
      pathParameters: { organizationId: "org-1" },
      body: { email: "anna@example.com", role: "member" },
    };
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[
          {
            id: "call-invite",
            name: "opengeni__admin_action_call",
            arguments: args,
            display: {
              toolName: "admin_action_call",
              title: "Invite anna@example.com to your organization?",
            },
          } as PendingApproval,
        ]}
        onDecide={async (id, decision) => {
          decided.push(`${id}:${decision}`);
        }}
      />,
    );
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Invite anna@example.com to your organization?");
    expect(text).toContain("anna@example.com");
    // The raw call waits behind Details.
    expect(text).not.toContain("createOrganizationInvitation");
    const labels = buttonLabels();
    expect(labels).toContain("Allow");
    expect(labels).toContain("Cancel");
    expect(labels).toContain("Details");
    await act(async () => {
      [...mounted!.container.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Allow")!
        .click();
    });
    expect(decided).toEqual(["call-invite:approve"]);
  });
});

/* ------------------------------------------------------- connect flows -- */

function attempt(overrides: Partial<ConnectAttempt> = {}): ConnectAttempt {
  return {
    id: "attempt-1",
    workspaceId: "workspace",
    providerId: "example-keys",
    ownership: "personal",
    revision: 1,
    state: "credential_input",
    credentialsCommitted: false,
    integrationInstalled: false,
    completionRequirement: "connection",
    nextAction: {
      type: "credentials",
      fields: [{ name: "apiKey", label: "API key", secret: true, required: true }],
    },
    expiresAt: "2030-01-01T00:00:00Z",
    ...overrides,
  } as ConnectAttempt;
}

/** A transport that answers from a script and records what it was sent. */
function fakeTransport(script: {
  begin?: () => ConnectAttempt;
  get?: (id: string) => ConnectAttempt;
  cancel?: (id: string) => ConnectAttempt;
}) {
  const advanced: unknown[] = [];
  const transport = {
    catalog: async () => [],
    accounts: async () => [],
    pending: async () => [],
    begin: async () => script.begin!(),
    get: async (_workspace: string, id: string) => script.get!(id),
    advance: async (_workspace: string, id: string, input: unknown) => {
      advanced.push(input);
      return attempt({ id, revision: 9, state: "provider_wait", nextAction: { type: "none" } });
    },
    cancel: async (_workspace: string, id: string) => script.cancel!(id),
    disconnect: async () => undefined,
  } as unknown as ConnectTransport;
  return { transport, advanced };
}

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({
    target: input,
  });
}

function buttonNamed(label: string): HTMLButtonElement | undefined {
  return [...mounted!.container.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === label,
  );
}

describe("native connect setup", () => {
  test("a key typed for a cancelled setup never reaches the next one", async () => {
    let next = 0;
    const { transport, advanced } = fakeTransport({
      begin: () => attempt({ id: `attempt-${++next}` }),
      cancel: (id) =>
        attempt({ id, revision: 2, state: "cancelled", nextAction: { type: "none" } }),
    });
    const controller = new ConnectController(transport, "workspace");
    await controller.begin({
      providerId: "example-keys",
      ownership: "personal",
      returnUrl: "https://console.example/return",
      idempotencyKey: "one",
    });
    mounted = await renderComponent(
      <NativeConnectSetup controller={controller} onAuthorize={() => undefined} />,
    );
    const field = () => mounted!.container.querySelector("input") as HTMLInputElement;
    // The field's placeholder names the key it wants.
    expect(field().getAttribute("placeholder")).toBe("API key");
    await act(async () => typeInto(field(), "old-secret"));
    expect(buttonNamed("Continue")?.disabled).toBe(false);
    await act(async () => {
      await controller.cancel(crypto.randomUUID());
    });
    await act(async () => {
      await controller.begin({
        providerId: "example-keys",
        ownership: "personal",
        returnUrl: "https://console.example/return",
        idempotencyKey: "two",
      });
    });
    await flush();
    expect(field().value).toBe("");
    expect(buttonNamed("Continue")?.disabled).toBe(true);
    await act(async () => buttonNamed("Continue")?.click());
    expect(advanced).toEqual([]);
    await act(async () => typeInto(field(), "new-secret"));
    await act(async () => buttonNamed("Continue")!.click());
    await flush();
    expect(advanced).toHaveLength(1);
    expect(JSON.stringify(advanced[0])).toContain('"apiKey":"new-secret"');
    expect(JSON.stringify(advanced[0])).not.toContain("old-secret");
  });

  test("closing the sign-in browser says so and offers to sign in again", async () => {
    const authorize = attempt({
      state: "requires_user_action",
      nextAction: { type: "authorize", url: "https://provider.example/authorize" },
    } as Partial<ConnectAttempt>);
    const { transport } = fakeTransport({ begin: () => authorize });
    const controller = new ConnectController(transport, "workspace");
    await controller.begin({
      providerId: "example-oauth",
      ownership: "personal",
      returnUrl: "https://console.example/return",
      idempotencyKey: "one",
    });
    mounted = await renderComponent(
      <NativeConnectSetup
        controller={controller}
        authorizeLabel="Sign in"
        onAuthorize={() => Promise.reject(new ConnectPopupClosedError())}
      />,
    );
    await act(async () => buttonNamed("Sign in")!.click());
    await flush();
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Sign-in window closed. You can try connecting again.");
    expect(text).not.toContain("could not continue");
    expect(buttonNamed("Try signing in again")).toBeDefined();
  });

  test("a new connection to a custom server says where the person signs in", async () => {
    const waiting = attempt({
      providerId: "mcp-oauth",
      state: "requires_user_action",
      nextAction: { type: "authorize", url: "https://login.other.test/authorize" },
    } as Partial<ConnectAttempt>);
    const { transport } = fakeTransport({ begin: () => waiting });
    const controller = new ConnectController(transport, "workspace");
    await controller.begin({
      providerId: "mcp-oauth",
      ownership: "personal",
      returnUrl: "https://console.example/return",
      idempotencyKey: "one",
    });
    mounted = await renderComponent(
      <NativeConnectSetup
        controller={controller}
        authorizeLabel="Sign in"
        onAuthorize={() => {}}
      />,
    );
    expect(mounted.container.textContent).toContain("You'll sign in at login.other.test.");
    expect(buttonNamed("Sign in")).toBeDefined();
  });
});

function connectRequest(): AuthNeededItem {
  return authItem({
    source: "capability",
    reason: "missing_connection",
    providerDomain: "calendar.example.com",
    capability: {
      id: "api:integration:example-calendar",
      name: "Example Calendar",
      kind: "api",
      source: "library",
      action: "connect",
      rationale: "To read your calendar.",
      requiredVariables: [],
    },
  } as Partial<AuthNeededItem>);
}

const noBrowser = async () => undefined;

function ConnectHarness({
  client,
  item,
  openAuthSession = noBrowser,
}: {
  client: unknown;
  item: AuthNeededItem;
  openAuthSession?: (url: string) => Promise<unknown>;
}) {
  const render = useNativeInChatConnect({
    client: client as never,
    workspaceId: "workspace",
    sessionId: "session",
    items: [item],
    options: {
      browser: { openAuthSession },
      returnUrl: "https://console.example/return",
    },
  });
  return <>{render?.(item)}</>;
}

const COMPOSE = "https://www.googleapis.com/auth/gmail.compose";

/**
 * What the server answers for a Google account that lives in another
 * workspace than the chat: its details step asks for nothing, and the
 * sign-in link comes once the attempt is continued.
 */
function googleStepUp(end: "allowed" | "closed" | "declined" | "unknown") {
  const calls: string[] = [];
  const begins: unknown[] = [];
  const account = {
    id: "conn-1",
    providerId: "gmail",
    ownership: "personal",
    label: "kari@example.com",
    version: 1,
    status: "connected",
  };
  let done = false;
  const answer = (revision: number, overrides: Partial<ConnectAttempt>) =>
    ({
      id: "attempt-1",
      workspaceId: "home",
      providerId: "gmail",
      ownership: "personal",
      revision,
      state: "authorizing",
      credentialsCommitted: false,
      integrationInstalled: false,
      completionRequirement: "connection",
      nextAction: { type: "authorize", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" },
      expiresAt: "2030-01-01T00:00:00.000Z",
      requestedScopes: [COMPOSE],
      ...overrides,
    }) as ConnectAttempt;
  const transport = {
    accounts: async (workspaceId: string) =>
      workspaceId === "home" && end !== "unknown" ? [account] : [],
    pending: async () => [],
    begin: async (workspaceId: string, input: unknown) => {
      calls.push(`begin:${workspaceId}`);
      begins.push(input);
      return answer(1, {
        state: "credential_input",
        nextAction: { type: "credentials", fields: [] },
        account: { ...account, status: "auth_needed" } as NonNullable<ConnectAttempt["account"]>,
      });
    },
    advance: async (workspaceId: string) => {
      calls.push(`advance:${workspaceId}`);
      return answer(2, {});
    },
    get: async () =>
      done && end === "allowed"
        ? answer(3, { state: "complete", nextAction: { type: "none" } })
        : done && end === "declined"
          ? answer(3, { state: "failed", nextAction: { type: "none" } })
          : answer(2, {}),
    cancel: async (workspaceId: string) => {
      calls.push(`cancel:${workspaceId}`);
      return answer(3, { state: "cancelled", nextAction: { type: "none" } });
    },
  } as unknown as ConnectTransport;
  const client = {
    getClientConfig: async () => ({ chatConnections: true }),
    connectTransport: () => transport,
    listOwnConnectionAccounts: async () => [
      { id: "conn-1", workspaceId: "home", subjectId: "person" },
    ],
    continueAfterCapabilitySetup: async (
      workspaceId: string,
      sessionId: string,
      input: { connectionId: string },
    ) => {
      calls.push(`continue:${workspaceId}:${sessionId}:${input.connectionId}`);
    },
  };
  const openAuthSession = async (url: string) => {
    calls.push(`open:${url}`);
    done = true;
  };
  return { client, calls, begins, openAuthSession };
}

describe("native request for more access", () => {
  const request = () =>
    authItem({
      reason: "insufficient_scope",
      providerDomain: "gmailmcp.googleapis.com",
      connectionId: "conn-1",
      scopes: [COMPOSE],
    });
  async function press(h: ReturnType<typeof googleStepUp>) {
    mounted = await renderComponent(
      <ConnectHarness client={h.client} item={request()} openAuthSession={h.openAuthSession} />,
    );
    await flush();
    expect(mounted.container.textContent).toContain(
      "Allow Opengeni to write and send email from your Gmail",
    );
    await act(async () => buttonNamed("Allow in Google")!.click());
    for (let pass = 0; pass < 60 && buttonNamed("Waiting for Google…"); pass += 1)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  }

  test("one press opens Google for an account from another workspace, and the agent carries on", async () => {
    const h = googleStepUp("allowed");
    await press(h);
    expect(h.calls).toEqual([
      "begin:home",
      "advance:home",
      "open:https://accounts.google.com/o/oauth2/v2/auth?x=1",
      "continue:workspace:session:conn-1",
    ]);
    // The sign-in browser closes on the page that hands back to the app.
    expect(h.begins).toEqual([
      expect.objectContaining({
        returnUrl: "https://console.example/return",
        reconnectAccountId: "conn-1",
        requestedScopes: [COMPOSE],
      }),
    ]);
    expect(h.begins[0]).not.toHaveProperty("finishInPopup");
    expect(mounted!.container.textContent).toContain("Allowed");
    expect(buttonLabels()).toEqual([]);
  });

  for (const end of ["closed", "declined"] as const)
    test(`${end} without allowing: the card says so and can be pressed again`, async () => {
      const h = googleStepUp(end);
      await press(h);
      expect(mounted!.container.textContent).toContain(
        "Google didn't give Opengeni the access, so nothing was done.",
      );
      expect(buttonNamed("Allow in Google")).toBeDefined();
      expect(h.calls.some((call) => call.startsWith("continue"))).toBe(false);
    });

  test("an account the phone can't ask for says where to do it", async () => {
    const h = googleStepUp("unknown");
    await press(h);
    expect(mounted!.container.textContent).toContain(
      "This access can't be allowed here. Open the chat on a computer to allow it.",
    );
  });
});

/** A chat whose Gmail sign-in lapsed: `permissions` is what this person may do there. */
function lapsedGmail(permissions: string[], connector: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const begins: unknown[] = [];
  let active = false;
  const url = "https://gmailmcp.googleapis.com/mcp/v1";
  const item = {
    id: "mcp:gmail",
    kind: "mcp",
    source: "library",
    stale: false,
    authKind: "oauth2",
    metadata: {},
    runtime: { available: true, mcpServerId: "gmail" },
    name: "Gmail",
    description: "Read and send email.",
    providerDomain: "gmailmcp.googleapis.com",
    mcpUrl: url,
    enabled: true,
    connectionRef: {
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    },
    tools: [],
    ...connector,
  };
  const connection = () => ({
    id: "conn-1",
    workspaceId: "workspace",
    subjectId: "user:me",
    providerDomain: "gmailmcp.googleapis.com",
    kind: "oauth2",
    status: active ? "active" : "needs_reauth",
    metadata: { mcpUrl: url, email: "kari@example.com" },
  });
  // As the server answers for Google: the details step asks for nothing, and
  // the sign-in link comes once the attempt is continued.
  const { transport: base } = fakeTransport({
    get: () =>
      attempt({
        providerId: "mcp-oauth",
        revision: 3,
        state: "complete",
        credentialsCommitted: true,
        account: { id: "conn-1", label: "kari@example.com" } as never,
        nextAction: { type: "none" },
      }),
  });
  const transport = {
    ...base,
    begin: async (_workspace: string, input: unknown) => {
      begins.push(input);
      return attempt({
        providerId: "mcp-oauth",
        state: "credential_input",
        nextAction: { type: "credentials", fields: [] },
      });
    },
    advance: async () => {
      calls.push("advance");
      return attempt({
        providerId: "mcp-oauth",
        revision: 2,
        state: "requires_user_action",
        nextAction: { type: "authorize", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" },
      });
    },
  } as unknown as ConnectTransport;
  let reads = 0;
  const client = {
    getClientConfig: async () => ({ chatConnections: true }),
    getAccessContext: async () => ({
      workspaceGrants: [{ workspaceId: "workspace", permissions }],
    }),
    listCapabilities: async () => {
      reads += 1;
      return { items: [item] };
    },
    listConnections: async () => [connection()],
    listOwnConnectionAccounts: async () => [connection()],
    getSession: async () => ({
      toolPolicy: { mode: "explicit", selectedIds: [] },
      tools: [{ kind: "mcp", id: "gmail" }],
      firstPartyMcpTools: [],
    }),
    updateSessionToolPolicy: async () => ({}),
    connectTransport: () => transport,
    continueAfterCapabilitySetup: async () => void calls.push("continue"),
  };
  const openAuthSession = async (opened: string) => {
    calls.push(`open:${opened}`);
    active = true;
  };
  /** The same account signed in to again on another device. */
  const reconnectElsewhere = () => void (active = true);
  return { client, calls, begins, openAuthSession, reconnectElsewhere, catalogReads: () => reads };
}

describe("native reconnect of an account that stopped working", () => {
  const notice = (overrides: Partial<AuthNeededItem> = {}) =>
    authItem({
      serverId: "gmail",
      providerDomain: "gmailmcp.googleapis.com",
      connectionId: "conn-1",
      reason: "refresh_failed",
      ...overrides,
    });
  const show = async (h: ReturnType<typeof lapsedGmail>, item: AuthNeededItem) => {
    mounted = await renderComponent(
      <ConnectHarness client={h.client} item={item} openAuthSession={h.openAuthSession} />,
    );
    for (let pass = 0; pass < 8; pass += 1) await flush();
  };
  const ALL = ["workspace:read", "sessions:control", "connections:read", "connections:write"];

  test("one press opens the provider's sign-in for that exact account", async () => {
    const h = lapsedGmail(ALL);
    await show(h, notice());
    await act(async () => buttonNamed("Reconnect Gmail")!.click());
    // The card follows the attempt's durable state, which it polls.
    for (let pass = 0; pass < 60 && !h.calls.includes("continue"); pass += 1)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(h.begins).toEqual([expect.objectContaining({ reconnectAccountId: "conn-1" })]);
    // The agent carries on by itself once the account works again.
    expect(h.calls).toEqual([
      "advance",
      "open:https://accounts.google.com/o/oauth2/v2/auth?x=1",
      "continue",
    ]);
    expect(buttonLabels()).toEqual([]);
  });

  test("an account that works again already never opens the provider's sign-in", async () => {
    const h = lapsedGmail(ALL);
    await show(h, notice());
    h.reconnectElsewhere();
    await act(async () => buttonNamed("Reconnect Gmail")!.click());
    for (let pass = 0; pass < 8; pass += 1) await flush();
    expect(h.begins).toEqual([]);
    expect(h.calls.filter((call) => call.startsWith("open:"))).toEqual([]);
    expect(buttonNamed("Reconnect Gmail")).toBeUndefined();
    expect(mounted!.container.textContent).toContain("Connected");
  });

  test("an automation without access to the person's account keeps its reason", async () => {
    const h = lapsedGmail(ALL);
    await show(
      h,
      notice({ reason: "personal_authority_unavailable", connectionSubjectScope: "subject" }),
    );
    expect(buttonLabels()).toEqual([]);
    expect(mounted!.container.textContent).toContain(
      "This automation was not granted access to your personal connection.",
    );
  });

  test("a connector that uses a key, which the chat can't reconnect, keeps its reason", async () => {
    const h = lapsedGmail(ALL, { authKind: "api_key" });
    await show(h, notice({ reason: "revoked" as never }));
    expect(buttonLabels()).toEqual([]);
    expect(mounted!.container.textContent).toContain("Reconnect Gmail");
    expect(mounted!.container.textContent).toContain("Its connection needs attention");
  });

  test("tools that can't work here keep the plain row, and nothing is read for them", async () => {
    const h = lapsedGmail(ALL);
    await show(h, notice({ reason: "account_scope_fixed" }));
    expect(buttonLabels()).toEqual([]);
    expect(h.catalogReads()).toBe(0);
  });

  test("a notice that matches no connector here keeps the plain row", async () => {
    const h = lapsedGmail(ALL);
    await show(h, notice({ serverId: "other", connectionId: "conn-9" }));
    expect(buttonLabels()).toEqual([]);
    expect(mounted!.container.textContent).toContain("Reconnect Gmail");
  });
});

describe("native in-chat connect requests", () => {
  test("a failed read of the person's access offers a retry, not a dead end", async () => {
    let reads = 0;
    const client = {
      getClientConfig: async () => ({ chatConnections: true }),
      getAccessContext: async () => {
        reads += 1;
        throw new Error("network down");
      },
      listCapabilities: async () => ({ items: [] }),
    };
    mounted = await renderComponent(<ConnectHarness client={client} item={connectRequest()} />);
    await flush();
    await flush();
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Couldn't load this connection. Try again.");
    expect(text).not.toMatch(/management access|reconnect/i);
    expect(reads).toBe(1);
    await act(async () => buttonNamed("Retry")!.click());
    await flush();
    expect(reads).toBe(2);
  });

  test("a session proxy that owns chat setup keeps the plain row", async () => {
    const client = {
      getClientConfig: async () => ({ chatConnections: false }),
      getAccessContext: async () => {
        throw new Error("must not be read");
      },
      listCapabilities: async () => ({ items: [] }),
    };
    mounted = await renderComponent(<ConnectHarness client={client} item={connectRequest()} />);
    await flush();
    await flush();
    expect(mounted.container.textContent).toContain("Example Calendar");
    expect(mounted.container.textContent).not.toContain("Couldn't load this connection");
    expect(buttonNamed("Retry")).toBeUndefined();
  });

  test("a sign-in finished while the app was closed still lets the agent continue", async () => {
    const stored = new Map([
      [
        "opengeni:session-integration-connect:workspace:session:api:integration:example-calendar",
        "attempt-done",
      ],
    ]);
    const continued: unknown[] = [];
    const complete = attempt({
      id: "attempt-done",
      revision: 5,
      state: "complete",
      credentialsCommitted: true,
      integrationInstalled: true,
      completionRequirement: "integration",
      nextAction: { type: "none" },
    });
    const { transport } = fakeTransport({ get: () => complete });
    const client = {
      connectTransport: () => transport,
      listApiIntegrations: async () => ({ integrations: [] }),
      continueAfterCapabilitySetup: async (...args: unknown[]) => {
        continued.push(args);
        return { outcome: "continued" };
      },
    };
    mounted = await renderComponent(
      <NativeIntegrationCapabilityCard
        client={client as never}
        workspaceId="workspace"
        sessionId="session"
        capabilityId="api:integration:example-calendar"
        name="Example Calendar"
        rationale="To read your calendar."
        options={{
          browser: { openAuthSession: async () => undefined },
          returnUrl: "https://console.example/return",
          attemptHints: {
            read: (key) => stored.get(key) ?? null,
            remember: (key, id) => void stored.set(key, id),
            forget: (key) => void stored.delete(key),
          },
        }}
      />,
    );
    for (let pass = 0; pass < 4; pass += 1) await flush();
    expect(continued).toEqual([
      ["workspace", "session", { capabilityId: "api:integration:example-calendar" }],
    ]);
    expect(stored.size).toBe(0);
    expect(mounted.container.textContent).toContain("Your account is connected");
  });
});

describe("native saved sign-in attempts", () => {
  test("a cancelled or failed attempt is forgotten, so the next setup starts fresh", async () => {
    for (const state of ["cancelled", "failed"] as const) {
      const key =
        "opengeni:session-integration-connect:workspace:session:api:integration:example-calendar";
      const stored = new Map([[key, "attempt-old"]]);
      const settled = attempt({
        id: "attempt-old",
        revision: 4,
        state,
        completionRequirement: "integration",
        nextAction: { type: "none" },
      });
      const { transport } = fakeTransport({ get: () => settled });
      const client = {
        connectTransport: () => transport,
        listApiIntegrations: async () => ({ integrations: [] }),
      };
      mounted = await renderComponent(
        <NativeIntegrationCapabilityCard
          client={client as never}
          workspaceId="workspace"
          sessionId="session"
          capabilityId="api:integration:example-calendar"
          name="Example Calendar"
          rationale="To read your calendar."
          options={{
            browser: { openAuthSession: async () => undefined },
            returnUrl: "https://console.example/return",
            attemptHints: {
              read: (entry) => stored.get(entry) ?? null,
              remember: (entry, id) => void stored.set(entry, id),
              forget: (entry) => void stored.delete(entry),
            },
          }}
        />,
      );
      for (let pass = 0; pass < 4; pass += 1) await flush();
      expect({ state, saved: stored.size }).toEqual({ state, saved: 0 });
      await mounted.unmount();
      mounted = null;
    }
  });
});

describe("native MCP saved sign-in attempts", () => {
  test("a cancelled or expired attempt is forgotten once the card picks it up", async () => {
    for (const state of ["cancelled", "expired"] as const) {
      const key = "opengeni:session-connect:workspace:session:mcp:example-calendar";
      const stored = new Map([[key, "attempt-old"]]);
      const settled = attempt({
        id: "attempt-old",
        providerId: "example-calendar",
        revision: 4,
        state,
        nextAction: { type: "none" },
      });
      const item = {
        id: "mcp:example-calendar",
        kind: "mcp",
        source: "library",
        stale: false,
        authKind: "oauth2",
        metadata: {},
        name: "Example Calendar",
        description: "Read and plan your calendar.",
        providerDomain: "calendar.example.com",
        mcpUrl: "https://calendar.example.com/mcp",
        enabled: false,
        connectionRef: null,
      };
      const client = new Proxy(
        {
          listCapabilities: async () => ({ items: [item] }),
          listConnections: async () => [],
          // No own login to offer instead of a sign-in.
          listOwnConnectionAccounts: async () => [],
          connectTransport: () => fakeTransport({ get: () => settled }).transport,
          getSession: async () => ({ toolPolicy: { mode: "custom" }, tools: [] }),
        },
        { get: (target, name) => (name in target ? Reflect.get(target, name) : async () => ({})) },
      );
      mounted = await renderComponent(
        <NativeMcpCapabilityCard
          client={client as never}
          workspaceId="workspace"
          sessionId="session"
          capabilityId="mcp:example-calendar"
          name="Example Calendar"
          rationale="To read your calendar."
          personalOnly={false}
          options={{
            browser: { openAuthSession: async () => undefined },
            returnUrl: "https://console.example/return",
            attemptHints: {
              read: (entry) => stored.get(entry) ?? null,
              remember: (entry, id) => void stored.set(entry, id),
              forget: (entry) => void stored.delete(entry),
            },
          }}
        />,
      );
      for (let pass = 0; pass < 3; pass += 1) await flush();
      expect(stored.size).toBe(1);
      await act(async () => buttonNamed("Connect Example Calendar")!.click());
      for (let pass = 0; pass < 4; pass += 1) await flush();
      expect({ state, saved: stored.size }).toEqual({ state, saved: 0 });
      await mounted.unmount();
      mounted = null;
    }
  });
});

describe("native approval without recorded arguments", () => {
  test("keeps Approve, as before", async () => {
    const decided: string[] = [];
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[{ id: "call-old", name: "example_tool" } as PendingApproval]}
        onDecide={async (id, decision) => {
          decided.push(`${id}:${decision}`);
        }}
      />,
    );
    expect(mounted.container.textContent).not.toContain("can't be approved");
    const approve = [...mounted.container.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === "Approve",
    );
    expect(approve).toBeDefined();
    await act(async () => approve!.click());
    expect(decided).toEqual(["call-old:approve"]);
  });

  test("rapid taps on one approval send one decision, and the next card stays decidable", async () => {
    const decided: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[
          { id: "call-delete-a", name: "example_tool" } as PendingApproval,
          { id: "call-delete-b", name: "example_tool" } as PendingApproval,
        ]}
        onDecide={async (id, decision) => {
          decided.push(`${id}:${decision}`);
          if (id === "call-delete-a") await held;
        }}
      />,
    );
    const approveButtons = () =>
      [...mounted!.container.querySelectorAll("button")].filter(
        (entry) => entry.textContent?.trim() === "Approve",
      );
    const [first] = approveButtons();
    await act(async () => {
      first!.click();
      first!.click();
    });
    expect(decided).toEqual(["call-delete-a:approve"]);
    await act(async () => {
      release();
      await held;
    });
    const second = approveButtons().find((entry) => !(entry as HTMLButtonElement).disabled);
    expect(second).toBeDefined();
    await act(async () => second!.click());
    expect(decided).toEqual(["call-delete-a:approve", "call-delete-b:approve"]);
  });
});

describe("native MCP service card", () => {
  test("a service card shows its provider and no kind badge", async () => {
    const render = async (source: string) => {
      const item = {
        id: "mcp:example-calendar",
        kind: "mcp",
        source,
        stale: false,
        authKind: "oauth2",
        metadata: {},
        name: "Example Calendar",
        description: "Read and plan your calendar.",
        providerDomain: "calendar.example.com",
        mcpUrl: "https://calendar.example.com/mcp",
        enabled: false,
        connectionRef: null,
      };
      const client = new Proxy(
        {
          listCapabilities: async () => ({ items: [item] }),
          listConnections: async () => [],
          connectTransport: () => fakeTransport({}).transport,
        },
        { get: (target, key) => (key in target ? Reflect.get(target, key) : async () => ({})) },
      );
      const view = await renderComponent(
        <NativeMcpCapabilityCard
          client={client as never}
          workspaceId="workspace"
          sessionId="session"
          capabilityId="mcp:example-calendar"
          name="Example Calendar"
          rationale="To read your calendar."
          personalOnly={false}
          options={{
            browser: { openAuthSession: async () => undefined },
            returnUrl: "https://console.example/return",
          }}
        />,
      );
      for (let pass = 0; pass < 3; pass += 1) await flush();
      const text = view.container.textContent ?? "";
      await view.unmount();
      return {
        label: text.includes("MCP server"),
        provider: text.includes("calendar.example.com"),
      };
    };
    expect(await render("library")).toEqual({ label: false, provider: true });
    expect(await render("manual")).toEqual({ label: false, provider: true });
  });
});

describe("native MCP server question", () => {
  const asked = (properties: Record<string, unknown>, required: string[] = []) =>
    ({
      id: "call-share",
      name: "docs__share",
      arguments: { doc: "plan" },
      elicitation: {
        server: "Docs",
        round: 2,
        requests: [
          {
            id: "q1",
            message: "Share the plan with the whole team?",
            requestedSchema: { type: "object", properties, required },
          },
        ],
      },
    }) as PendingApproval;

  test("a confirmation reads as the server's question, answered with Allow", async () => {
    const decided: unknown[] = [];
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[asked({})]}
        onDecide={async (...decision) => {
          decided.push(decision);
        }}
      />,
    );
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Docs asks");
    expect(text).toContain("Share the plan with the whole team?");
    expect(buttonLabels()).toEqual(expect.arrayContaining(["Decline", "Allow"]));
    await act(async () => buttonNamed("Allow")!.click());
    // The same empty answer the web card sends for a plain confirmation,
    // naming the question it answers.
    expect(decided).toEqual([
      ["call-share", "approve", { content: { q1: {} }, elicitationRound: 2 }],
    ]);
  });

  test("a form is filled in place, checked like the server checks it, then sent", async () => {
    const decided: unknown[] = [];
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[
          asked(
            {
              folder: {
                type: "string",
                title: "Folder",
                oneOf: [
                  { const: "finance", title: "Finance" },
                  { const: "planning", title: "Planning" },
                ],
              },
              copies: { type: "integer", title: "Copies", minimum: 1 },
              notify: { type: "boolean", title: "Notify the team" },
            },
            ["folder"],
          ),
        ]}
        onDecide={async (...decision) => {
          decided.push(decision);
        }}
      />,
    );
    // Nothing chosen yet: the problem shows and nothing is sent.
    await act(async () => buttonNamed("Send answer")!.click());
    expect(mounted.container.textContent).toContain("Folder is required");
    expect(decided).toEqual([]);
    await act(async () => buttonNamed("Planning")!.click());
    await act(async () => buttonNamed("Notify the team")!.click());
    const copies = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Copies"]')!;
    await act(async () => typeInto(copies, "0"));
    await act(async () => buttonNamed("Send answer")!.click());
    expect(mounted.container.textContent).toContain("Copies must be at least 1");
    await act(async () => typeInto(copies, "3"));
    await act(async () => buttonNamed("Send answer")!.click());
    expect(decided).toEqual([
      [
        "call-share",
        "approve",
        { content: { q1: { folder: "planning", copies: 3, notify: true } }, elicitationRound: 2 },
      ],
    ]);
  });

  test("Decline rejects the call", async () => {
    const decided: unknown[] = [];
    mounted = await renderComponent(
      <ApprovalStrip
        approvals={[asked({ folder: { type: "string", title: "Folder" } })]}
        onDecide={async (...decision) => {
          decided.push(decision);
        }}
      />,
    );
    await act(async () => buttonNamed("Decline")!.click());
    expect(decided).toEqual([["call-share", "reject"]]);
  });
});

describe("native MCP card with your own login", () => {
  const SUBJECT_BINDING = {
    providerDomain: "calendar.example.com",
    kind: "oauth2",
    subjectScope: "subject",
  };
  function ownLogin(overrides: Record<string, unknown> = {}) {
    return {
      id: "connection-own-calendar",
      workspaceId: "workspace-personal",
      subjectId: "user:me",
      authorityId: "authority-own-calendar",
      providerDomain: "calendar.example.com",
      kind: "oauth2",
      status: "active",
      metadata: { mcpUrl: "https://calendar.example.com/mcp", email: "me@calendar.example" },
      turnedOnHere: false,
      turnedOnHereGrantId: null,
      ...overrides,
    };
  }
  // A shareable connector that isn't turned on in this workspace yet.
  async function render(login: ReturnType<typeof ownLogin>) {
    const base = {
      id: "mcp:example-calendar",
      kind: "mcp",
      source: "library",
      stale: false,
      authKind: "oauth2",
      metadata: {},
      name: "Example Calendar",
      description: "Read and plan your calendar.",
      providerDomain: "calendar.example.com",
      mcpUrl: "https://calendar.example.com/mcp",
      enabled: false,
      connectionRef: null as unknown,
      tools: [],
    };
    let item = base;
    const enabled: unknown[] = [];
    const issued: unknown[] = [];
    const signIns: unknown[] = [];
    const continued: unknown[] = [];
    const client = new Proxy(
      {
        listCapabilities: async () => ({ items: [item] }),
        listConnections: async () => [],
        listOwnConnectionAccounts: async () => [login],
        enableCapability: async (_workspace: string, capabilityId: string, body: unknown) => {
          enabled.push({ capabilityId, body });
          item = { ...base, enabled: true, connectionRef: SUBJECT_BINDING };
          return {};
        },
        issueUserResourceGrant: async (_workspace: string, authorityId: string, body: unknown) => {
          issued.push({ authorityId, body });
          return { grant: { grantId: "grant-new" } };
        },
        getSession: async () => ({ toolPolicy: { mode: "explicit", selectedIds: [] }, tools: [] }),
        updateSessionToolPolicy: async () => ({}),
        continueAfterCapabilitySetup: async (
          _workspace: string,
          _session: string,
          body: unknown,
        ) => {
          continued.push(body);
          return {};
        },
        connectTransport: () =>
          fakeTransport({
            begin: () => {
              signIns.push("begin");
              return attempt({ providerId: "example-calendar" });
            },
          }).transport,
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : async () => ({})) },
    );
    mounted = await renderComponent(
      <NativeMcpCapabilityCard
        client={client as never}
        workspaceId="workspace"
        sessionId="session"
        capabilityId="mcp:example-calendar"
        name="Example Calendar"
        rationale="To read your calendar."
        personalOnly={false}
        options={{
          browser: {
            openAuthSession: async () => {
              signIns.push("browser");
              return undefined;
            },
          },
          returnUrl: "https://console.example/return",
        }}
      />,
    );
    for (let pass = 0; pass < 4; pass += 1) await flush();
    return { enabled, issued, signIns, continued };
  }
  const settle = async () => {
    for (let pass = 0; pass < 8; pass += 1) await flush();
  };

  test("your login already on here is used for a connector not set up here, in one tap", async () => {
    const { enabled, issued, signIns, continued } = await render(
      ownLogin({ turnedOnHere: true, turnedOnHereGrantId: "grant-standing" }),
    );
    const text = mounted!.container.textContent ?? "";
    expect(buttonNamed("Use my Example Calendar here")).toBeDefined();
    expect(buttonNamed("Connect Example Calendar")).toBeUndefined();
    expect(text).toContain("You added me@calendar.example in another workspace.");
    expect(text).not.toContain("Who can use this connection?");
    expect(text).not.toContain("Review access before signing in");
    // Sharing with everyone stays a secondary choice.
    expect(buttonNamed("Connect an account for everyone instead")).toBeDefined();
    await act(async () => buttonNamed("Use my Example Calendar here")!.click());
    await settle();
    // Turned on for each person's own account; the login was already on here.
    expect(enabled).toEqual([
      { capabilityId: "mcp:example-calendar", body: { connectionRef: SUBJECT_BINDING } },
    ]);
    expect(issued).toEqual([]);
    expect(signIns).toEqual([]);
    expect(continued).toEqual([{ capabilityId: "mcp:example-calendar" }]);
    expect(buttonNamed("Use my Example Calendar here")).toBeUndefined();
  });

  test("your login that is off here is turned on as well, still without a sign-in", async () => {
    const { enabled, issued, signIns } = await render(ownLogin());
    await act(async () => buttonNamed("Use my Example Calendar here")!.click());
    await settle();
    expect(enabled).toEqual([
      { capabilityId: "mcp:example-calendar", body: { connectionRef: SUBJECT_BINDING } },
    ]);
    expect(issued).toEqual([
      {
        authorityId: "authority-own-calendar",
        body: {
          scope: "user",
          resourceKind: "connection",
          mode: "always",
          context: "workspace_shared",
          workspaceSharedAcknowledged: true,
        },
      },
    ]);
    expect(signIns).toEqual([]);
  });

  test("connecting an account for everyone instead asks who can use it and drops your login", async () => {
    const { enabled, signIns } = await render(
      ownLogin({ turnedOnHere: true, turnedOnHereGrantId: "grant-standing" }),
    );
    await act(async () => buttonNamed("Connect an account for everyone instead")!.click());
    await settle();
    const text = mounted!.container.textContent ?? "";
    expect(text).toContain("Who can use this connection?");
    expect(buttonNamed("Use my Example Calendar here")).toBeUndefined();
    expect(buttonNamed("Continue to Example Calendar")).toBeDefined();
    expect(enabled).toEqual([]);
    expect(signIns).toEqual([]);
  });

  test("a card whose first check fails offers Retry, never Connect, and Retry settles it", async () => {
    let failures = 2;
    const client = new Proxy(
      {
        listCapabilities: async () => ({
          items: [
            {
              id: "mcp:example-calendar",
              kind: "mcp",
              source: "library",
              stale: false,
              authKind: "oauth2",
              metadata: {},
              name: "Example Calendar",
              description: "Read and plan your calendar.",
              providerDomain: "calendar.example.com",
              mcpUrl: "https://calendar.example.com/mcp",
              enabled: true,
              connectionRef: SUBJECT_BINDING,
              tools: [],
            },
          ],
        }),
        listOwnConnectionAccounts: async () => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("Network request failed");
          }
          return [ownLogin({ turnedOnHere: true, turnedOnHereGrantId: "grant-standing" })];
        },
        getSession: async () => ({ toolPolicy: { mode: "explicit", selectedIds: [] }, tools: [] }),
        connectTransport: () => fakeTransport({}).transport,
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : async () => ({})) },
    );
    mounted = await renderComponent(
      <NativeMcpCapabilityCard
        client={client as never}
        workspaceId="workspace-retry"
        sessionId="session-retry"
        capabilityId="mcp:example-calendar"
        name="Example Calendar"
        rationale="To read your calendar."
        personalOnly={false}
        options={{
          browser: { openAuthSession: async () => undefined },
          returnUrl: "https://console.example/return",
        }}
      />,
    );
    await settle();
    const actions = () =>
      buttonLabels().filter((label) => /^(Connect|Reconnect)/.test(label ?? ""));
    expect(buttonNamed("Retry")).toBeDefined();
    expect(actions()).toEqual([]);
    await act(async () => buttonNamed("Retry")!.click());
    await settle();
    expect(buttonNamed("Retry")).toBeUndefined();
    expect(actions()).toEqual([]);
  });
});
