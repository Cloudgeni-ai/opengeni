import { describe, expect, test } from "bun:test";
import type { ConnectAttempt, ConnectNavigation } from "@opengeni/connect";
import {
  ConnectionStepUpNotFinishedError,
  moreAccessFailure,
  runConnectionStepUp,
  stepUpFromCard,
} from "./connection-step-up";
import { t } from "./console-text";

const MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const ACCOUNT = {
  id: "conn-1",
  providerId: "gmail",
  ownership: "personal" as const,
  label: "kari@example.com",
};

function attempt(overrides: Partial<ConnectAttempt> = {}): ConnectAttempt {
  return {
    id: "attempt-1",
    workspaceId: "workspace-1",
    providerId: "gmail",
    ownership: "personal",
    revision: 1,
    state: "authorizing",
    credentialsCommitted: false,
    integrationInstalled: false,
    completionRequirement: "connection",
    nextAction: { type: "authorize", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" },
    expiresAt: "2030-01-01T00:00:00.000Z",
    requestedScopes: [MODIFY],
    ...overrides,
  } as ConnectAttempt;
}

/** What the server answers when a Google account's reconnect starts: nothing to fill in. */
function begun(overrides: Partial<ConnectAttempt> = {}): ConnectAttempt {
  return attempt({
    state: "credential_input",
    nextAction: { type: "credentials", fields: [] },
    account: { ...ACCOUNT, version: 1, status: "auth_needed" },
    ...overrides,
  });
}

function harness(states: ConnectAttempt[], first = begun(), pending: ConnectAttempt[] = []) {
  const workspaces = new Set<string>();
  const advances: { id: string; input: unknown }[] = [];
  const begins: unknown[] = [];
  const opened: string[] = [];
  const cancels: string[] = [];
  let closed = 0;
  const queue = [...states];
  const transport = {
    begin: async (workspaceId: string, input: unknown) => {
      workspaces.add(workspaceId);
      begins.push(input);
      return first;
    },
    // The server makes the sign-in link only once the attempt is continued.
    advance: async (workspaceId: string, id: string, input: unknown) => {
      workspaces.add(workspaceId);
      advances.push({ id, input });
      return attempt({ id, revision: 2 });
    },
    pending: async () => pending,
    get: async (_workspaceId: string, _id: string) => queue.shift() ?? states.at(-1)!,
    cancel: async (_workspaceId: string, attemptId: string) => {
      cancels.push(attemptId);
      return attempt({ state: "cancelled", nextAction: { type: "none" } });
    },
  };
  const navigation: ConnectNavigation = {
    openPopup: (url) => {
      opened.push(url);
      return { close: () => undefined };
    },
    redirect: () => {
      throw new Error("a step-up never leaves the chat");
    },
  };
  const window = {
    navigation,
    close: () => {
      closed += 1;
    },
  };
  const begin = {
    providerId: "gmail",
    ownership: "personal" as const,
    returnUrl: "https://app.example/workspaces/w/sessions/s",
    idempotencyKey: "key-1",
    reconnectAccountId: "conn-1",
    requestedScopes: [MODIFY],
  };
  return {
    transport,
    window,
    begin,
    begins,
    opened,
    advances,
    workspaces,
    cancels,
    closed: () => closed,
  };
}

describe("runConnectionStepUp", () => {
  test("goes straight to the provider's consent and reports when the account has the access", async () => {
    const h = harness([
      attempt({ revision: 2 }),
      attempt({ revision: 3, state: "complete", nextAction: { type: "none" } }),
    ]);
    const outcome = await runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
    });
    expect(outcome.status).toBe("allowed");
    // The sign-in ends on the closing page, never a second copy of the chat.
    expect(h.begins).toEqual([{ ...h.begin, finishInPopup: true }]);
    // One press also passes the details step that asks for nothing.
    expect(h.advances).toEqual([
      {
        id: "attempt-1",
        input: expect.objectContaining({
          expectedRevision: 1,
          action: { type: "credentials", values: {} },
        }),
      },
    ]);
    expect(h.opened).toEqual(["https://accounts.google.com/o/oauth2/v2/auth?x=1"]);
    expect(h.closed()).toBeGreaterThan(0);
  });

  test("a provider that answers with its consent page at once is followed as it is", async () => {
    const h = harness(
      [attempt({ revision: 2, state: "complete", nextAction: { type: "none" } })],
      attempt(),
    );
    const outcome = await runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
    });
    expect(outcome.status).toBe("allowed");
    expect(h.advances).toEqual([]);
    expect(h.opened).toHaveLength(1);
  });

  test("details the person must fill in are never sent empty", async () => {
    const form = begun({
      nextAction: {
        type: "credentials",
        fields: [{ name: "mcpUrl", label: "Server URL", secret: false, required: true }],
      },
    });
    const h = harness([], form);
    const outcome = await runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
    });
    expect(outcome).toEqual({ status: "needs_setup", attempt: form });
    expect(h.advances).toEqual([]);
  });

  test("a new press clears the same account's earlier tries, and nothing else", async () => {
    const h = harness(
      [attempt({ revision: 3, state: "complete", nextAction: { type: "none" } })],
      begun(),
      [
        begun(),
        begun({ id: "earlier-1" }),
        begun({ id: "earlier-2" }),
        begun({ id: "plain-repair", requestedScopes: [] }),
        begun({
          id: "other-account",
          account: { ...ACCOUNT, id: "conn-2", version: 1, status: "auth_needed" },
        }),
      ],
    );
    await runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.cancels.sort()).toEqual(["earlier-1", "earlier-2"]);
  });

  test("a sign-in link the server can't make is an error, not silence", async () => {
    const h = harness([]);
    h.transport.advance = async () => {
      throw new Error("provider unavailable");
    };
    await expect(
      runConnectionStepUp({
        transport: h.transport,
        workspaceId: "workspace-1",
        begin: h.begin,
        window: h.window,
      }),
    ).rejects.toThrow("provider unavailable");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.cancels).toEqual(["attempt-1"]);
    expect(h.closed()).toBeGreaterThan(0);
  });

  test("a declined consent is reported, and the reserved window is released", async () => {
    const h = harness([
      attempt({
        revision: 2,
        state: "cancelled",
        nextAction: { type: "none" },
        error: { code: "provider_denied", message: "Not allowed", retryable: false },
      }),
    ]);
    await expect(
      runConnectionStepUp({
        transport: h.transport,
        workspaceId: "workspace-1",
        begin: h.begin,
        window: h.window,
      }),
    ).rejects.toBeInstanceOf(ConnectionStepUpNotFinishedError);
    expect(h.closed()).toBeGreaterThan(0);
  });

  test("a step the card can't do in one go hands the same attempt to the full setup", async () => {
    const chooser = attempt({
      state: "account_selection",
      nextAction: { type: "select_account", accounts: [] },
    } as Partial<ConnectAttempt>);
    const h = harness([], chooser);
    const outcome = await runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
    });
    expect(outcome).toEqual({ status: "needs_setup", attempt: chooser });
    expect(h.opened).toEqual([]);
    expect(h.closed()).toBe(1);
  });

  test("pressing again stops following this attempt and cancels it", async () => {
    const h = harness([attempt({ revision: 2 })]);
    const press = new AbortController();
    const running = runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
      signal: press.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    press.abort(new Error("pressed again"));
    await expect(running).rejects.toThrow("pressed again");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.cancels).toEqual(["attempt-1"]);
    expect(h.closed()).toBeGreaterThan(0);
  });

  test("pressing again while the attempt is still starting cancels it once it exists", async () => {
    const h = harness([attempt({ revision: 2 })]);
    const press = new AbortController();
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (started = resolve));
    const begin = h.transport.begin;
    h.transport.begin = async (workspaceId, input) => {
      press.abort(new Error("pressed again"));
      await gate;
      return begin(workspaceId, input);
    };
    const running = runConnectionStepUp({
      transport: h.transport,
      workspaceId: "workspace-1",
      begin: h.begin,
      window: h.window,
      signal: press.signal,
    });
    started();
    await expect(running).rejects.toThrow("pressed again");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.opened).toEqual([]);
    expect(h.cancels).toEqual(["attempt-1"]);
    expect(h.closed()).toBe(1);
  });

  test("an attempt it could no longer follow is cancelled, not left pending", async () => {
    const h = harness([]);
    h.transport.get = async () => {
      throw new Error("network down");
    };
    await expect(
      runConnectionStepUp({
        transport: h.transport,
        workspaceId: "workspace-1",
        begin: h.begin,
        window: h.window,
      }),
    ).rejects.toThrow("network down");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.cancels).toEqual(["attempt-1"]);
    expect(h.closed()).toBe(1);
  });
});

describe("stepUpFromCard", () => {
  const account = ACCOUNT;
  function card(
    h: ReturnType<typeof harness>,
    target: Parameters<typeof stepUpFromCard>[0]["findTarget"],
  ) {
    const continued: string[] = [];
    const run = stepUpFromCard({
      connectionId: "conn-1",
      scopes: [MODIFY],
      window: h.window,
      transport: h.transport as never,
      findTarget: target,
      returnUrl: "https://app.example/workspaces/w/sessions/s",
      continueAfterSetup: async () => {
        continued.push("conn-1");
      },
    });
    return { run, continued };
  }

  test("allowed: asks that exact account's provider for the card's access, then the agent carries on", async () => {
    const h = harness([attempt({ revision: 2, state: "complete", nextAction: { type: "none" } })]);
    const { run, continued } = card(h, async () => ({
      account,
      workspaceId: "workspace-1",
      via: "native",
    }));
    expect(await run).toEqual({ status: "allowed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.begins).toEqual([
      expect.objectContaining({
        providerId: "gmail",
        reconnectAccountId: "conn-1",
        requestedScopes: [MODIFY],
        finishInPopup: true,
      }),
    ]);
    expect(h.opened).toHaveLength(1);
    expect(continued).toEqual(["conn-1"]);
    expect(h.closed()).toBeGreaterThan(0);
  });

  test("an account of another workspace is asked in that workspace", async () => {
    const h = harness([attempt({ revision: 3, state: "complete", nextAction: { type: "none" } })]);
    const { run } = card(h, async () => ({
      account,
      workspaceId: "workspace-2",
      via: "native",
    }));
    expect(await run).toEqual({ status: "allowed" });
    expect(h.opened).toHaveLength(1);
    expect([...h.workspaces]).toEqual(["workspace-2"]);
  });

  test("an account held by a connector, or not found, is handed back with the window closed", async () => {
    for (const target of [
      async () => ({ account, workspaceId: "workspace-1", via: "connector" as const }),
      async () => null,
    ]) {
      const h = harness([]);
      const { run, continued } = card(h, target);
      expect(await run).toEqual({ status: "not_handled" });
      expect(h.begins).toEqual([]);
      expect(continued).toEqual([]);
      expect(h.closed()).toBe(1);
    }
  });

  test("a step the card can't finish goes to the dialog with the same request, not a new one", async () => {
    const chooser = attempt({
      state: "account_selection",
      nextAction: { type: "select_account", accounts: [] },
    } as Partial<ConnectAttempt>);
    const h = harness([], chooser);
    const { run, continued } = card(h, async () => ({
      account,
      workspaceId: "workspace-1",
      via: "native",
    }));
    const outcome = await run;
    expect(outcome.status).toBe("resume_in_dialog");
    if (outcome.status !== "resume_in_dialog") return;
    expect(h.begins).toEqual([
      expect.objectContaining({ idempotencyKey: outcome.request.idempotencyKey }),
    ]);
    expect(outcome.request).toMatchObject({
      reconnectAccountId: "conn-1",
      requestedScopes: [MODIFY],
      finishInPopup: true,
    });
    expect(continued).toEqual([]);
    expect(h.closed()).toBeGreaterThan(0);
  });
});

describe("moreAccessFailure", () => {
  const line = (code: string, state: ConnectAttempt["state"] = "failed") =>
    moreAccessFailure(
      t,
      new ConnectionStepUpNotFinishedError(
        attempt({
          state,
          nextAction: { type: "none" },
          account: { ...ACCOUNT, version: 1, status: "auth_needed" },
          error: { code, message: "The server's own line.", retryable: true },
        }),
      ),
      "Google",
    ).message;

  test("someone else signed in: names the account to choose", () => {
    expect(line("account_mismatch")).toBe(
      `That was a different account, so nothing was done. Choose ${ACCOUNT.label} on Google's page.`,
    );
  });

  test("a permission left unticked says to tick them all", () => {
    for (const code of ["insufficient_scope", "scope_not_granted"])
      expect(line(code)).toBe(
        "Not every permission was allowed on the sign-in page. Try again and tick them all.",
      );
  });

  test("any other failure keeps the server's reason, and a refusal never does", () => {
    expect(line("persist_failed")).toBe("The server's own line.");
    expect(line("access_denied", "cancelled")).toContain("didn't give Opengeni the access");
  });
});
