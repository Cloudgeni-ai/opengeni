import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ChatClient, ClientConfig } from "@opengeni/sdk";
import { forwardRef } from "react";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";

import { actRun, flush, registerDom, renderHook } from "../../test/render-hook";
import { createSlackLinkPrepareController } from "./app-state/slack-link";
import { useAppState } from "./app-state";
import { type AppStateHost } from "./app-state/types";
import { ApiError } from "./lib/app-api";
import { configurePageAppHost } from "./lib/app-host";
import { browserPage, type NavigationHost } from "./lib/navigation";

registerDom();

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const location = { pathname: "/", search: {}, searchStr: "", hash: "", state: {} };
configurePageAppHost({
  navigation: {
    useNavigate: () => async () => {},
    useLocation: () => location,
    useRouterState: ({ select }: { select: (state: { location: typeof location }) => unknown }) =>
      select({ location }),
    useRouter: () => ({ state: { location } }),
    useSearch: () => ({}),
    Link: forwardRef<HTMLAnchorElement>((props, ref) => <a ref={ref} {...props} />),
    stringifySearch: () => "",
    page: { ...browserPage, assign: () => {} },
  } as unknown as NavigationHost,
});

const managedConfig = {
  deploymentRevision: "rev-1",
  defaultModel: "gpt-5.6-sol",
  allowedModels: ["gpt-5.6-sol"],
  models: [],
  defaultReasoningEffort: "medium",
  allowedReasoningEfforts: ["medium"],
  mcpServers: [],
  fileUploads: { enabled: true, maxSizeBytes: 1024 },
  auth: { mode: "managedSession" },
  managedAuthSessionSetMode: "legacy",
} as unknown as ClientConfig;

const signedIn = {
  user: { id: "user-1", email: "person@example.test", name: "Person" },
  session: { id: "auth-session-1" },
};

/** An app whose configuration answers only when the test says so. */
function host(options: {
  expected?: () => boolean;
  authority?: "app" | "host";
  readSession?: (read: number) => Promise<typeof signedIn | null>;
}) {
  let sessionReads = 0;
  let answerConfig!: (config: ClientConfig) => void;
  const config = new Promise<ClientConfig>((resolve) => (answerConfig = resolve));
  const client = new Proxy(
    {
      getAccessContext: async () => ({
        subjectId: "user:user-1",
        defaultWorkspaceId: WORKSPACE_ID,
        grants: [],
      }),
      listWorkspaces: async () => [{ id: WORKSPACE_ID, name: "Platform", settings: {} }],
    } as Record<string, unknown>,
    { get: (target, key) => target[key as string] ?? (async () => ({})) },
  ) as unknown as ChatClient<OpenGeniBrowserClient>;
  const noop = async () => {};
  const fetchClientConfig = mock(() => config);
  const appHost = {
    authority: options.authority ?? "app",
    createOpenGeniClient: () => client,
    fetchClientConfig,
    captureProductEvent: () => {},
    fetchAuthSession: () => {
      sessionReads++;
      return options.readSession?.(sessionReads) ?? Promise.resolve(signedIn);
    },
    ...(options.expected ? { managedSignInExpected: options.expected } : {}),
    signInEmail: noop,
    signUpEmail: noop,
    signOutManaged: noop,
    startManagedSocialSignIn: noop,
    configureManagedActorEpoch: () => {},
    getStoredAccessKey: () => null,
    setStoredAccessKey: () => {},
    clearStoredAccessKey: () => {},
    slackLink: createSlackLinkPrepareController(null),
    initialInvalidSlackLinkQueryWorkspaceId: null,
  } as unknown as AppStateHost;
  return {
    appHost,
    answerConfig: (answer: ClientConfig = managedConfig) => actRun(() => answerConfig(answer)),
    configReads: () => fetchClientConfig.mock.calls.length,
    sessionReads: () => sessionReads,
  };
}

async function start(fixture: ReturnType<typeof host>) {
  const rendered = await renderHook(
    () => useAppState(fixture.appHost, { bootstrapSuspended: false }),
    undefined,
  );
  await flush(10);
  expect(fixture.configReads()).toBe(1);
  return rendered;
}

async function untilOpen(rendered: Awaited<ReturnType<typeof start>>) {
  for (let i = 0; i < 40 && !rendered.result.current.appContext; i++) await flush(10);
  expect(rendered.result.current.authSession?.user.id).toBe("user-1");
  expect(rendered.result.current.appContext).toBeTruthy();
}

beforeEach(() => window.sessionStorage.clear());

describe("reading the sign-in while the app starts", () => {
  test("reads the session beside the configuration, once, where managed sign-in is expected", async () => {
    const fixture = host({ expected: () => true });
    const rendered = await start(fixture);
    try {
      expect(fixture.sessionReads()).toBe(1);
      // The configuration decides how people sign in: nothing is shown before it.
      expect(rendered.result.current.authSession).toBeUndefined();
      await fixture.answerConfig();
      await untilOpen(rendered);
      expect(fixture.sessionReads()).toBe(1);
    } finally {
      await rendered.unmount();
    }
  });

  test("reads the session after the configuration on a first visit", async () => {
    for (const expected of [undefined, () => false]) {
      const fixture = host(expected ? { expected } : {});
      const rendered = await start(fixture);
      try {
        expect(fixture.sessionReads()).toBe(0);
        await fixture.answerConfig();
        await untilOpen(rendered);
        expect(fixture.sessionReads()).toBe(1);
      } finally {
        await rendered.unmount();
      }
    }
  });

  test("never reads the app's session where the host signs people in", async () => {
    const fixture = host({ expected: () => true, authority: "host" });
    const rendered = await start(fixture);
    try {
      await fixture.answerConfig();
      await flush(20);
      expect(fixture.sessionReads()).toBe(0);
    } finally {
      await rendered.unmount();
    }
  });

  test("reads the session again at once when the early read failed", async () => {
    // A server error would otherwise count as signed out, and a network error
    // would wait for the reconnect delay.
    for (const failure of [
      new ApiError(500, "Internal error"),
      new ApiError(429, "Too many requests"),
      new TypeError("Failed to fetch"),
    ]) {
      const fixture = host({
        expected: () => true,
        readSession: async (read) => {
          if (read === 1) throw failure;
          return signedIn;
        },
      });
      const rendered = await start(fixture);
      try {
        expect(fixture.sessionReads()).toBe(1);
        await fixture.answerConfig();
        expect(fixture.sessionReads()).toBe(2);
        await untilOpen(rendered);
        expect(fixture.sessionReads()).toBe(2);
      } finally {
        await rendered.unmount();
      }
    }
  });

  test("does not trust an early read once the configuration took long to answer", async () => {
    const fixture = host({
      expected: () => true,
      // The first answer is from before the person signed out and in again.
      readSession: async (read) =>
        read === 1 ? { ...signedIn, user: { ...signedIn.user, id: "user-0" } } : signedIn,
    });
    const rendered = await start(fixture);
    const now = Date.now;
    try {
      Date.now = () => now() + 10_001;
      await fixture.answerConfig();
      await untilOpen(rendered);
      expect(fixture.sessionReads()).toBe(2);
    } finally {
      Date.now = now;
      await rendered.unmount();
    }
  });
});

test("the configuration keeps its identity while the open chat changes", async () => {
  const fixture = host({});
  const rendered = await start(fixture);
  try {
    await fixture.answerConfig();
    await untilOpen(rendered);
    const before = rendered.result.current.appContext!;
    await actRun(() => before.setConnectionState("reconnecting"));
    const after = rendered.result.current.appContext!;
    expect(after.connectionState).toBe("reconnecting");
    expect(after).not.toBe(before);
    expect(after.clientConfig).toBe(before.clientConfig);
  } finally {
    await rendered.unmount();
  }
});
