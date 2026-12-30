import { expect, test } from "bun:test";
import type { ConnectAttempt } from "@opengeni/connect";
import {
  actRun,
  flush,
  registerDom,
  renderComponent,
  renderHook,
} from "../../../../test/render-hook";

registerDom();
const { useRouteConnections } = await import("./route-connections");

const COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
const CONSENT = "https://accounts.google.com/o/oauth2/v2/auth?scope=compose";
const account = {
  id: "conn-1",
  version: 1,
  providerId: "gmail",
  ownership: "personal" as const,
  label: "kari@example.com",
  status: "connected" as const,
};

/** The Connect API as the server answers for a healthy, read-only Gmail account. */
function server(owner: string, signIn: "authorize" | "choose" | "refuse") {
  const calls: string[] = [];
  let revision = 1;
  const attempt = (fields: Partial<ConnectAttempt>): ConnectAttempt =>
    ({
      id: "attempt-1",
      workspaceId: owner,
      providerId: "gmail",
      ownership: "personal",
      revision,
      credentialsCommitted: false,
      integrationInstalled: false,
      completionRequirement: "connection",
      expiresAt: "2030-01-01T00:00:00.000Z",
      requestedScopes: [COMPOSE],
      account: { ...account, status: "auth_needed" },
      ...fields,
    }) as ConnectAttempt;
  const transport = {
    accounts: async (workspaceId: string) => (workspaceId === owner ? [account] : []),
    pending: async () => [],
    begin: async (workspaceId: string) => {
      calls.push(`begin ${workspaceId}`);
      return attempt({
        state: "credential_input",
        nextAction: { type: "credentials", fields: [] },
      });
    },
    advance: async (workspaceId: string) => {
      calls.push(`advance ${workspaceId}`);
      revision = 2;
      return signIn !== "choose"
        ? attempt({
            state: "requires_user_action",
            nextAction: { type: "authorize", url: CONSENT },
          })
        : attempt({
            state: "account_selection",
            nextAction: { type: "select_account", accounts: [] },
          });
    },
    get: async () => {
      revision = 3;
      if (signIn === "refuse")
        return attempt({
          state: "cancelled",
          nextAction: { type: "none" },
          error: { code: "access_denied", message: "Sign-in was cancelled.", retryable: true },
        });
      return attempt({
        state: "complete",
        credentialsCommitted: true,
        nextAction: { type: "none" },
      });
    },
    cancel: async () => attempt({ state: "cancelled", nextAction: { type: "none" } }),
  };
  return { transport, calls };
}

async function chat(owner: string, signIn: "authorize" | "choose" | "refuse" = "authorize") {
  const { transport, calls } = server(owner, signIn);
  const opened: string[] = [];
  const previousOpen = window.open;
  window.open = (() => ({
    opener: null,
    closed: false,
    document: { title: "", body: null },
    location: {
      replace: (url: string) => void opened.push(url),
      assign: (url: string) => void opened.push(url),
      set href(url: string) {
        opened.push(url);
      },
    },
    close() {},
  })) as unknown as typeof window.open;
  const context = {
    client: {
      connectTransport: () => transport,
      listOwnConnectionAccounts: async () => [
        { id: account.id, subjectId: "user:kari", workspaceId: owner },
      ],
    },
    workspaceCapabilityCatalog: [],
    workspaceMcpCatalogReady: false,
  };
  const page = {
    href: () => "https://app.example/workspaces/chat-workspace/sessions/s",
    readQuery: () => new URLSearchParams(),
    replaceQuery: () => {},
    assign: () => {},
  };
  const attention = { oauthReturnHandled: { current: true } };
  const hook = await renderHook(
    () =>
      useRouteConnections({
        attention,
        workspaceId: "chat-workspace",
        sessionId: "s",
        context,
        page,
      } as unknown as Parameters<typeof useRouteConnections>[0]),
    undefined,
  );
  return {
    hook,
    calls,
    opened,
    done: async () => {
      window.open = previousOpen;
      await hook.unmount();
    },
  };
}

const access = {
  connectionId: account.id,
  providerDomain: "gmailmcp.googleapis.com",
  scopes: [COMPOSE],
};

for (const owner of ["chat-workspace", "another-workspace"])
  test(`one press on an approval opens the consent page and then approves (account in ${owner})`, async () => {
    const view = await chat(owner);
    try {
      let allowed: boolean | undefined;
      await actRun(async () => {
        allowed = await view.hook.result.current.allowAccessForApproval(access);
      });
      expect(allowed).toBe(true);
      expect(view.opened).toEqual([CONSENT]);
      expect(view.calls).toEqual([`begin ${owner}`, `advance ${owner}`]);
      // No dialog in between.
      expect(view.hook.result.current.reconnectRequest).toBeNull();
    } finally {
      await view.done();
    }
  });

test("saying no on the consent page rejects with a line that says so", async () => {
  const view = await chat("another-workspace", "refuse");
  try {
    let failure: unknown;
    await actRun(async () => {
      failure = await view.hook.result.current
        .allowAccessForApproval(access)
        .catch((error: unknown) => error);
    });
    expect((failure as Error).message).toBe(
      "Google didn't give Opengeni the access, so nothing was done.",
    );
  } finally {
    await view.done();
  }
});

for (const finished of [true, false])
  test(`an approval that needs the setup dialog ${finished ? "goes through once it is done" : "keeps waiting when it is closed"}`, async () => {
    const view = await chat("another-workspace", "choose");
    try {
      let answer: Promise<boolean>;
      await actRun(() => {
        answer = view.hook.result.current.allowAccessForApproval(access);
      });
      await flush(20);
      const request = view.hook.result.current.reconnectRequest!;
      // The dialog works in the account's own workspace, not the chat's.
      expect(request.scope.workspaceId).toBe("another-workspace");
      await actRun(() => view.hook.result.current.settleWaitingApproval(request, finished));
      expect(await answer!).toBe(finished);
    } finally {
      await view.done();
    }
  });

for (const answer of ["Continue", "Cancel"])
  test(`a new sign-in on another site names it first (${answer})`, async () => {
    const assigned: string[] = [];
    const Chat = () => {
      const { onReconnect, signInSiteDialog } = useRouteConnections({
        attention: { oauthReturnHandled: { current: true } },
        workspaceId: "chat-workspace",
        sessionId: "s",
        context: {
          client: {
            connectTransport: () => ({ accounts: async () => [], pending: async () => [] }),
            listConnections: async () => [],
            listOwnConnectionAccounts: async () => [],
            startConnectionOAuth: async () => ({
              state: "s",
              authorizationUrl: "https://login.other.test/authorize",
            }),
          },
          workspaceCapabilityCatalog: [],
          workspaceMcpCatalogReady: false,
        },
        page: {
          href: () => "https://app.example/workspaces/chat-workspace/sessions/s",
          readQuery: () => new URLSearchParams(),
          replaceQuery: () => {},
          assign: (url: string) => void assigned.push(url),
        },
      } as unknown as Parameters<typeof useRouteConnections>[0]);
      const signIn = (connectionId?: string) =>
        void onReconnect({
          serverId: "notes",
          providerDomain: "notes.example.test",
          resource: "https://notes.example.test/mcp",
          scopes: [],
          ...(connectionId ? { connectionId } : {}),
        } as unknown as Parameters<typeof onReconnect>[0]);
      return (
        <>
          <button onClick={() => signIn()}>New</button>
          <button onClick={() => signIn("gone")}>Again</button>
          {signInSiteDialog}
        </>
      );
    };
    const press = async (name: string) => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === name,
      );
      expect(button).toBeDefined();
      await actRun(() => button!.click());
      await flush(20);
    };
    const view = await renderComponent(<Chat />);
    try {
      await press("New");
      expect(assigned).toEqual([]);
      expect(document.body.textContent).toContain("You'll sign in at login.other.test.");
      await press(answer);
      expect(document.body.textContent).not.toContain("sign in at");
      expect(assigned).toHaveLength(answer === "Continue" ? 1 : 0);

      // Signing in again to a connection never asks.
      assigned.length = 0;
      await press("Again");
      expect(assigned).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });
