import { expect, mock, test } from "bun:test";
import { useState } from "react";
import type { ConnectAttempt, ConnectTransport } from "@opengeni/connect";
import {
  registerDom,
  renderComponent,
  flush,
  actRun,
} from "../../../../../packages/react/test/render-hook";

registerDom();
const { NativeConnectSetup, nativeConnectApiInput } =
  await import("@opengeni/react/app/components/capabilities/native-connect-setup");

const attempt: ConnectAttempt = {
  id: "attempt",
  workspaceId: "workspace",
  providerId: "slack-bot",
  ownership: "workspace",
  revision: 1,
  state: "requires_user_action",
  credentialsCommitted: false,
  integrationInstalled: false,
  completionRequirement: "provider_setup",
  nextAction: { type: "authorize", url: "https://slack.com/oauth/authorize" },
  expiresAt: "2030-01-01T00:00:00Z",
};
function transport(pending: ConnectAttempt[]) {
  return {
    catalog: mock(async () => []),
    accounts: mock(async () => []),
    pending: mock(async () => pending),
    begin: mock(
      async (_workspaceId: string, _input: Parameters<ConnectTransport["begin"]>[1]) => attempt,
    ),
    get: mock(async (_workspaceId: string, id: string) => ({ ...attempt, id })),
    advance: mock(
      async (
        _workspaceId: string,
        _id: string,
        _input: Parameters<ConnectTransport["advance"]>[2],
      ) => attempt,
    ),
    cancel: mock(async () => ({ ...attempt, state: "cancelled" as const })),
    disconnect: mock(async () => {}),
  } satisfies ConnectTransport;
}

test("native setup hands the exact completed account receipt to its completion handler", async () => {
  const api = transport([]);
  const completed: ConnectAttempt = {
    ...attempt,
    providerId: "slack-personal",
    state: "complete",
    credentialsCommitted: true,
    completionRequirement: "connection",
    nextAction: { type: "none" },
    account: {
      id: "account",
      version: 1,
      providerId: "slack-personal",
      ownership: "workspace",
      label: "Slack",
      status: "connected",
    },
  };
  api.begin.mockImplementation(async () => completed);
  const onComplete = mock(() => {});
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={{
        scope: { workspaceId: "workspace", transport: api },
        providerId: "slack-personal",
        ownership: "workspace",
        returnUrl: "http://localhost/plugins",
        idempotencyKey: "complete",
      }}
      onClose={() => {}}
      onComplete={onComplete}
    />,
  );
  try {
    await flush(20);
    expect(onComplete).toHaveBeenCalledWith(completed);
    expect(onComplete).toHaveBeenCalledTimes(1);
  } finally {
    await view.unmount();
  }
});

for (const count of [0, 1, 2])
  test(`native setup with ${count} matching pending attempts preserves explicit provider authorization`, async () => {
    const api = transport(
      Array.from({ length: count }, (_, i) => ({ ...attempt, id: `attempt-${i}` })),
    );
    const request = {
      scope: { workspaceId: "workspace", transport: api },
      providerId: "slack-bot",
      ownership: "workspace" as const,
      returnUrl: "http://localhost/plugins",
      idempotencyKey: "key",
      displayName: "Slack",
      logoUrl: "https://example.test/slack.png",
      authorizeLabel: "Continue to Slack",
    };
    const view = await renderComponent(
      <NativeConnectSetup
        transport={api}
        workspaceId="workspace"
        request={request}
        onClose={() => {}}
        onComplete={() => {}}
      />,
    );
    try {
      await flush(20);
      expect(api.begin).toHaveBeenCalledTimes(count === 0 ? 1 : 0);
      expect(api.get).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
      if (count === 1) expect(api.get.mock.calls[0]?.[1]).toBe("attempt-0");
      expect(api.advance).not.toHaveBeenCalled();
      expect(api.cancel).not.toHaveBeenCalled();
      expect(nativeConnectApiInput(request)).not.toHaveProperty("logoUrl");
      expect(nativeConnectApiInput(request)).not.toHaveProperty("authorizeLabel");
    } finally {
      await view.unmount();
    }
  });

test("a pending setup for a different installation target does not replace the requested target", async () => {
  const api = transport([
    { ...attempt, installationTarget: { instanceKey: "older", displayName: "Older bot" } },
  ]);
  const request = {
    scope: { workspaceId: "workspace", transport: api },
    providerId: "slack-bot",
    ownership: "workspace" as const,
    returnUrl: "http://localhost/plugins",
    idempotencyKey: "new-key",
    installationTarget: { instanceKey: "new", displayName: "New bot" },
  };
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={request}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.begin).toHaveBeenCalledTimes(1);
    expect(api.begin.mock.calls[0]).toContainEqual(nativeConnectApiInput(request));
    expect(api.advance).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

test("a reconnect that asks for more access sends it and never resumes a plain reconnect", async () => {
  const compose = "https://www.googleapis.com/auth/gmail.compose";
  const account = {
    id: "gmail-account",
    version: 1,
    providerId: "gmail",
    ownership: "personal" as const,
    label: "Gmail",
    status: "auth_needed" as const,
  };
  // An older plain reconnect of the same account is still pending.
  const api = transport([{ ...attempt, providerId: "gmail", ownership: "personal", account }]);
  const request = {
    scope: { workspaceId: "workspace", transport: api },
    providerId: "gmail",
    ownership: "personal" as const,
    returnUrl: "http://localhost/session",
    idempotencyKey: "more-access",
    reconnectAccountId: account.id,
    requestedScopes: [compose],
  };
  expect(nativeConnectApiInput(request)).toMatchObject({
    reconnectAccountId: account.id,
    requestedScopes: [compose],
  });
  // Additional access only ever travels with a reconnect.
  expect(nativeConnectApiInput({ ...request, reconnectAccountId: undefined })).not.toHaveProperty(
    "requestedScopes",
  );
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={request}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.begin).toHaveBeenCalledTimes(1);
    expect(api.begin.mock.calls[0]).toContainEqual(nativeConnectApiInput(request));
  } finally {
    await view.unmount();
  }
});

test("resuming a single attempt retains the choice to start another account", async () => {
  const api = transport([attempt]);
  const request = {
    scope: { workspaceId: "workspace", transport: api },
    providerId: "slack-bot",
    ownership: "workspace" as const,
    returnUrl: "http://localhost/plugins",
    idempotencyKey: "new-key",
  };
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={request}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    const button = Array.from(document.querySelectorAll("button")).find((node) =>
      node.textContent?.includes("Connect a different account"),
    );
    expect(button).toBeDefined();
    button!.click();
    await flush(20);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.begin).toHaveBeenCalledTimes(1);
    expect(api.advance).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

test("a new connection never resumes the repair of a linked account, and a repair resumes only its own", async () => {
  const account = {
    id: "github-installation:81",
    providerId: "github-app",
    ownership: "workspace" as const,
    label: "benyhh",
    status: "auth_needed" as const,
  };
  // An unfinished repair of benyhh is still pending.
  const repair = { ...attempt, id: "repair", providerId: "github-app", account };
  const request = {
    providerId: "github-app",
    ownership: "workspace" as const,
    returnUrl: "http://localhost/integrations/github",
    idempotencyKey: "install-another",
  };
  const fresh = transport([repair]);
  let view = await renderComponent(
    <NativeConnectSetup
      transport={fresh}
      workspaceId="workspace"
      request={{ ...request, scope: { workspaceId: "workspace", transport: fresh } }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    expect(fresh.get).not.toHaveBeenCalled();
    expect(fresh.begin).toHaveBeenCalledTimes(1);
  } finally {
    await view.unmount();
  }
  const again = transport([repair]);
  view = await renderComponent(
    <NativeConnectSetup
      transport={again}
      workspaceId="workspace"
      request={{
        ...request,
        scope: { workspaceId: "workspace", transport: again },
        reconnectAccountId: account.id,
      }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    expect(again.get).toHaveBeenCalledTimes(1);
    expect(again.begin).not.toHaveBeenCalled();
    // Starting again repeats this repair; it is not another account.
    expect(document.body.textContent).toContain("Start over");
    expect(document.body.textContent).not.toContain("Connect a different account");
  } finally {
    await view.unmount();
  }
});

test("a repair GitHub can't be asked to start says so and checks the same repair again", async () => {
  const api = transport([]);
  const unreachable = Object.assign(new Error("GitHub couldn't be reached. Check again."), {
    status: 503,
    code: "upstream_unavailable",
    details: { code: "provider_unreachable", provider: "github" },
  });
  api.begin.mockImplementationOnce(async () => {
    throw unreachable;
  });
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={{
        scope: { workspaceId: "workspace", transport: api },
        providerId: "github-app",
        ownership: "workspace",
        returnUrl: "http://localhost/integrations/github",
        idempotencyKey: "repair-octocat",
        reconnectAccountId: "github-installation:81",
        title: "Reinstall on octocat",
        unreachableTitle: "GitHub couldn't be reached",
        description: "The Opengeni app was removed on GitHub. Install it again.",
        authorizeLabel: "Reinstall on GitHub",
      }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    const title = document.querySelector("[role=dialog] h2")!;
    expect(title.textContent).toBe("GitHub couldn't be reached");
    // One line and one action: no Reinstall, no generic chooser or failure.
    const buttons = [...document.querySelectorAll("[role=dialog] button")]
      .map((button) => button.textContent?.trim())
      .filter((label) => label && label !== "Close");
    expect(buttons).toEqual(["Check again"]);
    expect(document.body.textContent).not.toContain("Could not start setup");
    const check = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Check again",
    )!;
    await actRun(() => check.click());
    await flush(20);
    // The same repair, retried: same account and idempotency key.
    expect(api.begin).toHaveBeenCalledTimes(2);
    expect(api.begin.mock.calls[1]![1]).toMatchObject({
      reconnectAccountId: "github-installation:81",
      idempotencyKey: "repair-octocat",
    });
    expect(document.querySelector("[role=dialog] h2")!.textContent).toBe("Reinstall on octocat");
    expect(document.body.textContent).not.toContain("Check again");
  } finally {
    await view.unmount();
  }
});

test("a setup that fails for another reason keeps the generic retry", async () => {
  const api = transport([]);
  api.begin.mockImplementationOnce(async () => {
    throw Object.assign(new Error("Request failed."), { status: 500, code: "internal_error" });
  });
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={{
        scope: { workspaceId: "workspace", transport: api },
        providerId: "github-app",
        ownership: "workspace",
        returnUrl: "http://localhost/integrations/github",
        idempotencyKey: "repair-octocat",
        reconnectAccountId: "github-installation:81",
        title: "Reinstall on octocat",
        unreachableTitle: "GitHub couldn't be reached",
      }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    expect(document.querySelector("[role=dialog] h2")!.textContent).toBe("Reinstall on octocat");
    expect(document.body.textContent).toContain("Could not start setup.");
    expect(document.body.textContent).not.toContain("Check again");
  } finally {
    await view.unmount();
  }
});

test("closing the dialog while a built-in integration finishes setup still completes it", async () => {
  // The account is saved; the tools are still being added ("Finishing setup…").
  const connected: ConnectAttempt = {
    ...attempt,
    providerId: "microsoft-sharepoint",
    ownership: "personal",
    revision: 2,
    state: "connected_but_incomplete",
    credentialsCommitted: true,
    completionRequirement: "integration",
    nextAction: { type: "none" },
    installationTarget: { instanceKey: "account-sharepoint", displayName: "SharePoint" },
    account: {
      id: "account",
      providerId: "microsoft-sharepoint",
      ownership: "personal",
      label: "Bendik Nyheim",
      status: "connected",
    },
  };
  const preview: ConnectAttempt = {
    ...connected,
    revision: 3,
    state: "preview",
    nextAction: {
      type: "preview",
      previewId: "preview",
      contentHash: "hash",
      operations: [{ id: "listSites", label: "List sites", kind: "read" }],
    },
  };
  const complete: ConnectAttempt = {
    ...connected,
    revision: 4,
    state: "complete",
    integrationInstalled: true,
  };
  // A server: the dialog's in-flight step is applied even though the closed
  // dialog never reads its answer; a stale revision is refused.
  let server = connected;
  let releaseFirst: () => void = () => {};
  const api = transport([connected]);
  api.get.mockImplementation(async () => server);
  api.advance.mockImplementation(async (_workspaceId, _id, input) => {
    if (input.expectedRevision !== server.revision) throw new Error("409 stale revision");
    if (input.action.type === "retry") {
      server = preview;
      if (input.expectedRevision === 2 && api.advance.mock.calls.length === 1)
        await new Promise<void>((resolve) => (releaseFirst = resolve));
      return server;
    }
    if (input.action.type === "install") {
      expect(input.action.operationIds).toEqual(["listSites"]);
      server = complete;
      return server;
    }
    throw new Error("unexpected step");
  });
  const onClose = mock(() => {});
  const onComplete = mock((_attempt: ConnectAttempt) => {});
  const request = {
    scope: { workspaceId: "workspace", transport: api },
    providerId: "microsoft-sharepoint",
    ownership: "personal" as const,
    returnUrl: "http://localhost/capabilities",
    idempotencyKey: "sharepoint",
    displayName: "SharePoint",
    installationTarget: { instanceKey: "account-sharepoint", displayName: "SharePoint" },
  };
  // Like every host: closing removes the dialog (and its controller).
  function Host() {
    const [open, setOpen] = useState(true);
    return open ? (
      <NativeConnectSetup
        transport={api}
        workspaceId="workspace"
        request={request}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
        onComplete={onComplete}
      />
    ) : null;
  }
  const view = await renderComponent(<Host />);
  try {
    await flush(20);
    expect(document.body.textContent).toContain("Finishing setup");
    expect(api.advance).toHaveBeenCalledTimes(1);
    // The person presses X mid-finish.
    const close = Array.from(document.querySelectorAll("button")).find(
      (node) => node.textContent?.trim() === "Close",
    );
    expect(close).toBeDefined();
    close!.click();
    await flush(20);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Finishing setup");
    releaseFirst();
    for (let i = 0; i < 40 && onComplete.mock.calls.length === 0; i++) {
      await flush(5);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(api.cancel).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
      state: "complete",
      integrationInstalled: true,
    });
    expect(server).toEqual(complete);
  } finally {
    await view.unmount();
  }
});

const compose = "https://www.googleapis.com/auth/gmail.compose";
const gmailAccount = {
  id: "gmail-account",
  version: 1,
  providerId: "gmail",
  ownership: "personal" as const,
  label: "kari@example.com",
  status: "auth_needed" as const,
};
/** A Gmail reconnect as the server starts it: a details step with nothing to fill in. */
const started = (id: string, minute: number): ConnectAttempt => ({
  ...attempt,
  id,
  providerId: "gmail",
  ownership: "personal",
  state: "credential_input",
  completionRequirement: "connection",
  nextAction: { type: "credentials", fields: [] },
  requestedScopes: [compose],
  account: gmailAccount,
  expiresAt: `2030-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
});
function gmailTransport(pending: ConnectAttempt[]) {
  const api = transport(pending);
  api.begin.mockImplementation(async () => started("fresh", 59));
  api.get.mockImplementation(async (_workspaceId, id) => started(id, 1));
  api.advance.mockImplementation(async (_workspaceId, id) => ({
    ...started(id, 1),
    revision: 2,
    state: "requires_user_action",
    nextAction: { type: "authorize", url: "https://accounts.google.com/o/oauth2/v2/auth" },
  }));
  return api;
}
const buttons = () =>
  Array.from(document.querySelectorAll("button")).map((node) => node.textContent?.trim());

for (const count of [0, 1, 16])
  test(`giving an account more access with ${count} leftovers goes straight to the provider's button`, async () => {
    const api = gmailTransport(
      Array.from({ length: count }, (_, index) => started(`attempt-${index}`, index)),
    );
    const view = await renderComponent(
      <NativeConnectSetup
        transport={api}
        workspaceId="workspace"
        request={{
          scope: { workspaceId: "workspace", transport: api },
          providerId: "gmail",
          ownership: "personal",
          reconnectAccountId: gmailAccount.id,
          requestedScopes: [compose],
          displayName: gmailAccount.label,
          returnUrl: "http://localhost/session",
          idempotencyKey: "more-access",
        }}
        onClose={() => {}}
        onComplete={() => {}}
      />,
    );
    try {
      await flush(20);
      expect(api.begin).toHaveBeenCalledTimes(count === 0 ? 1 : 0);
      // The newest leftover carries on and the others are dropped.
      const used = count === 0 ? "fresh" : `attempt-${count - 1}`;
      expect(api.advance).toHaveBeenCalledTimes(1);
      expect(api.advance.mock.calls[0]?.[1]).toBe(used);
      expect(api.advance.mock.calls[0]?.[2].action).toEqual({ type: "credentials", values: {} });
      expect(api.cancel).toHaveBeenCalledTimes(Math.max(0, count - 1));
      const text = document.body.textContent ?? "";
      expect(text).toContain("Allow Opengeni to write and send email from your Gmail");
      expect(text).toContain("This includes writing drafts and sending mail as you.");
      expect(text).toContain(gmailAccount.label);
      expect(buttons()).toContain("Allow in Google");
      for (const wrong of [
        "Resume",
        "Start over",
        "credential input",
        "different account",
        "Connect kari",
        "Enter connection details",
      ])
        expect(text).not.toContain(wrong);
    } finally {
      await view.unmount();
    }
  });

test("identical unfinished connections are one choice, in words a person knows", async () => {
  const leftover = (id: string): ConnectAttempt => {
    const { account: _account, requestedScopes: _scopes, ...rest } = started(id, 1);
    return rest;
  };
  const api = gmailTransport([leftover("a"), leftover("b"), leftover("c")]);
  const view = await renderComponent(
    <NativeConnectSetup
      transport={api}
      workspaceId="workspace"
      request={{
        scope: { workspaceId: "workspace", transport: api },
        providerId: "gmail",
        ownership: "personal",
        returnUrl: "http://localhost/plugins",
        idempotencyKey: "connect",
        displayName: "Gmail",
      }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  try {
    await flush(20);
    const resume = Array.from(document.querySelectorAll("button")).filter((node) =>
      node.textContent?.startsWith("Resume"),
    );
    expect(resume).toHaveLength(1);
    expect(document.body.textContent).not.toContain("credential input");
    await actRun(() => resume[0]!.click());
    await flush(20);
    // Nothing to fill in, so the next thing shown is the provider's sign-in.
    expect(api.advance).toHaveBeenCalledTimes(1);
    expect(buttons()).not.toContain("Continue");
  } finally {
    await view.unmount();
  }
});
