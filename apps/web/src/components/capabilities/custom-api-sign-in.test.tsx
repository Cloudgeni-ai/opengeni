import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { customApiFlowReducer, initialCustomApiFlowState } from "./custom-api-flow";
import type { CustomApiSignIn } from "./custom-api-setup-dialog";
import type {
  ApiIntegrationInstallationSummary,
  ApiIntegrationPreview,
  ConnectionMetadata,
  CustomApiOAuthApp,
  SaveCustomApiOAuthAppRequest,
} from "@opengeni/react/app/types";

// Radix portals do not mount under happy-dom; render the frame inline so the
// real dialog body is exercised.
mock.module("@opengeni/react/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-dialog>{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <footer>{children}</footer>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const { CustomApiSetupDialog } = await import("./custom-api-setup-dialog");
const { CustomApiOAuthAppForm } = await import("./custom-api-oauth-app-form");

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => GlobalRegistrator.unregister());

const app: CustomApiOAuthApp = {
  providerDomain: "api.example.test",
  authorizationUrl: "https://login.example.test/authorize",
  tokenUrl: "https://login.example.test/token",
  clientId: "client-1",
  hasClientSecret: true,
  tokenEndpointAuthMethod: "client_secret_post",
  scopes: ["offline_access", "read"],
  sendResourceParameter: false,
  resource: null,
  redirectUri: "https://app.example.test/v1/integrations/provider-oauth/callback",
  version: 1,
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
};

function authState() {
  let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
  state = customApiFlowReducer(state, {
    type: "preview",
    preview: {
      name: "Example API",
      providerDomain: "api.example.test",
      auth: { kind: "oauth2", providerDomain: "api.example.test", scopes: ["read"] },
      tools: [],
      warnings: [],
    } as unknown as ApiIntegrationPreview,
  });
  return customApiFlowReducer(state, { type: "draft", patch: { ownership: "personal" } });
}

function dialog(signIn: Partial<CustomApiSignIn>) {
  const signedIn: string[] = [];
  const draftChanges: unknown[] = [];
  const element = (
    <CustomApiSetupDialog
      state={authState()}
      connections={[]}
      canManage
      onOpenChange={() => {}}
      onDraftChange={(patch) => draftChanges.push(patch)}
      onPreview={() => {}}
      onAuthenticate={() => {}}
      onInstall={() => {}}
      onBack={() => {}}
      onToggleTool={() => {}}
      signIn={{
        apps: [],
        redirectUri: app.redirectUri,
        canConfigure: false,
        signingIn: false,
        savingApp: false,
        onSignIn: (domain) => signedIn.push(domain),
        onSaveApp: async () => true,
        onDeleteApp: async () => true,
        ...signIn,
      }}
    />
  );
  return { element, signedIn, draftChanges };
}

const buttonNamed = (name: string, within: ParentNode = document.body) =>
  Array.from(within.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === name,
  );

const signInConnection = {
  id: "connection-1",
  accountId: "account-1",
  workspaceId: "workspace-1",
  subjectId: null,
  providerDomain: "api.example.test",
  kind: "oauth2",
  status: "needs_reauth",
  grantedScopes: [],
  expiresAt: null,
  lastRefreshAt: null,
  lastUsedAt: null,
  lastError: null,
  version: 1,
  metadata: { credentialRole: "custom_api_oauth", credentialLabel: "Finance sign-in" },
  createdBySubjectId: "subject-a",
  updatedBySubjectId: "subject-a",
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
} as ConnectionMetadata;

// An installed API whose OpenAPI spec lives on another host than the API itself.
const installed = {
  capabilityId: "api:finance",
  pluginKey: "integration/finance",
  instanceKey: "finance",
  displayName: "Finance API",
  serverId: "api_finance",
  protocol: "openapi",
  providerDomain: "api.example.test",
  baseUrl: "https://api.example.test/",
  sourceUrl: "https://docs.example.test/openapi.json",
  connectionId: "connection-1",
  ownership: "workspace",
} as unknown as ApiIntegrationInstallationSummary;

describe("custom API sign-in", () => {
  test("Cancel stays while the found Connection's preview is in flight", async () => {
    // As the route does: the signed-in Connection is found, then the preview starts.
    let state = customApiFlowReducer(authState(), {
      type: "connection",
      connection: { ...signInConnection, status: "active" },
    });
    state = customApiFlowReducer(state, { type: "phase", phase: "previewing" });
    expect(state.draft.connectionMode).toBe("existing");
    let cancelled = 0;
    const base = dialog({
      apps: [app],
      signingIn: true,
      onCancelSignIn: () => (cancelled += 1),
    }).element;
    const rendered = await render(<base.type {...base.props} state={state} />);
    try {
      expect(document.body.querySelector("#custom-api-url")).toBeNull();
      expect(buttonNamed("Waiting for sign-in…")!.disabled).toBe(true);
      await act(async () => buttonNamed("Cancel")!.click());
      expect(cancelled).toBe(1);
    } finally {
      await rendered.unmount();
    }
  });

  test("Reconnect offers the installed API's sign-in, not one for its spec's host", async () => {
    const state = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "reconnect",
      instance: installed,
      connection: signInConnection,
    });
    const signedIn: string[] = [];
    const base = dialog({ apps: [app], onSignIn: (domain) => signedIn.push(domain) }).element;
    const rendered = await render(<base.type {...base.props} state={state} />);
    try {
      await act(async () => buttonNamed("Sign in")!.click());
      expect(signedIn).toEqual(["api.example.test"]);
    } finally {
      await rendered.unmount();
    }
  });

  test("Reconnect of a sign-in says it renews that Connection with its own ownership", async () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "reconnect",
      instance: installed,
      connection: signInConnection,
    });
    // Choosing Personal does not change what Sign in renews.
    state = customApiFlowReducer(state, { type: "draft", patch: { ownership: "personal" } });
    const base = dialog({ apps: [app] }).element;
    const rendered = await render(
      <base.type {...base.props} state={state} connections={[signInConnection]} />,
    );
    try {
      expect(document.body.textContent).toContain(
        "Sign in again to renew Finance sign-in. It stays a workspace Connection",
      );
    } finally {
      await rendered.unmount();
    }
  });

  test("a member signs in through the workspace's app for this API", async () => {
    const { element, signedIn } = dialog({ apps: [app] });
    const rendered = await render(element);
    try {
      expect(buttonNamed("Sign-in app settings")).toBeUndefined();
      await act(async () => buttonNamed("Sign in")!.click());
      expect(signedIn).toEqual(["api.example.test"]);
      // Pasting a token stays available beside the sign-in.
      expect(document.body.querySelector("#custom-credential-value")).not.toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("while the sign-in window is open the member can stop waiting", async () => {
    let cancelled = 0;
    const rendered = await render(
      dialog({ apps: [app], signingIn: true, onCancelSignIn: () => (cancelled += 1) }).element,
    );
    try {
      expect(buttonNamed("Waiting for sign-in…")!.disabled).toBe(true);
      await act(async () => buttonNamed("Cancel")!.click());
      expect(cancelled).toBe(1);
    } finally {
      await rendered.unmount();
    }
  });

  test("a refreshed list without the app never hides a pending sign-in's Cancel", async () => {
    let cancelled = 0;
    const pending = (apps: CustomApiOAuthApp[] | null) =>
      dialog({ apps, signingIn: true, onCancelSignIn: () => (cancelled += 1) }).element;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(pending([app])));
      // An administrator removed the app; the opening read now returns without it.
      await act(async () => root.render(pending([])));
      expect(buttonNamed("Waiting for sign-in…")!.disabled).toBe(true);
      await act(async () => buttonNamed("Cancel")!.click());
      expect(cancelled).toBe(1);
      await act(async () => root.render(pending(null)));
      expect(buttonNamed("Cancel")).toBeDefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      document.body.replaceChildren();
    }
  });

  test("the preview after a sign-in keeps the sign-in's Cancel and no source form", async () => {
    const previewing = { ...authState(), phase: "previewing" as const };
    const base = dialog({ apps: [app], signingIn: true, onCancelSignIn: () => {} }).element;
    const rendered = await render(<base.type {...base.props} state={previewing} />);
    try {
      expect(document.body.querySelector("#custom-api-url")).toBeNull();
      expect(buttonNamed("Find tools")).toBeUndefined();
      expect(buttonNamed("Waiting for sign-in…")!.disabled).toBe(true);
      expect(buttonNamed("Cancel")).toBeDefined();
    } finally {
      await rendered.unmount();
    }
  });

  test("ownership and the credential source stay as they are until a pending sign-in settles", async () => {
    const pending = dialog({ apps: [app], signingIn: true, onCancelSignIn: () => {} });
    let rendered = await render(pending.element);
    try {
      for (const name of ["Workspace", "Personal", "Create a new Connection"]) {
        const choice = Array.from(document.body.querySelectorAll("button")).find((button) =>
          button.textContent?.startsWith(name),
        )!;
        expect(choice.disabled).toBe(true);
        await act(async () => choice.click());
      }
      expect(pending.draftChanges).toEqual([]);
      expect(buttonNamed("Cancel")).toBeDefined();
      // The pasted-credential fields (and the method choice among them) are
      // locked too, so nothing can hide the pending sign-in and its Cancel.
      const label = document.body.querySelector<HTMLInputElement>("#custom-account-label")!;
      expect(label.closest("fieldset")!.disabled).toBe(true);
    } finally {
      await rendered.unmount();
    }
    // With no sign-in pending, the member chooses freely.
    const idle = dialog({ apps: [app] });
    rendered = await render(idle.element);
    try {
      const workspace = Array.from(document.body.querySelectorAll("button")).find((button) =>
        button.textContent?.startsWith("Workspace"),
      )!;
      await act(async () => workspace.click());
      expect(idle.draftChanges).toEqual([{ ownership: "workspace", existingConnectionId: "" }]);
      const label = document.body.querySelector<HTMLInputElement>("#custom-account-label")!;
      expect(label.closest("fieldset")!.disabled).toBe(false);
    } finally {
      await rendered.unmount();
    }
  });

  test("without an app a member sees only the token field; an administrator may set one up", async () => {
    let rendered = await render(dialog({}).element);
    try {
      expect(buttonNamed("Sign in")).toBeUndefined();
      expect(buttonNamed("Set up sign-in")).toBeUndefined();
    } finally {
      await rendered.unmount();
    }
    rendered = await render(dialog({ canConfigure: true }).element);
    try {
      await act(async () => buttonNamed("Set up sign-in")!.click());
      expect(document.body.textContent).toContain("Redirect URI to register");
      expect(
        document.body.querySelector<HTMLInputElement>("#custom-oauth-redirect-uri")!.value,
      ).toBe(app.redirectUri);
      // A new app starts from the scopes the API declares.
      expect(document.body.querySelector<HTMLInputElement>("#custom-oauth-scopes")!.value).toBe(
        "read",
      );
    } finally {
      await rendered.unmount();
    }
  });

  test("editing an app never shows the stored secret", async () => {
    const rendered = await render(dialog({ apps: [app], canConfigure: true }).element);
    try {
      await act(async () => buttonNamed("Sign-in app settings")!.click());
      const secret = document.body.querySelector<HTMLInputElement>("#custom-oauth-client-secret")!;
      expect(secret.value).toBe("");
      expect(secret.placeholder).toContain("Stored");
    } finally {
      await rendered.unmount();
    }
  });

  test("settings opened from an older revision never save over a newer one", async () => {
    const newer: CustomApiOAuthApp = {
      ...app,
      authorizationUrl: "https://login.example.test/v2/authorize",
      version: 2,
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const saved: SaveCustomApiOAuthAppRequest[] = [];
    const form = (current: CustomApiOAuthApp | null) => (
      <CustomApiOAuthAppForm
        providerDomain={app.providerDomain}
        app={current}
        redirectUri={app.redirectUri}
        declaredScopes={[]}
        busy={false}
        onSave={(request) => saved.push(request)}
        onDelete={async () => true}
        onCancel={() => {}}
      />
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const authorizationUrl = () =>
      document.body.querySelector<HTMLInputElement>("#custom-oauth-authorization-url")!.value;
    try {
      // Opened from the cached list, then the fresh list brings a newer revision.
      await act(async () => root.render(form(app)));
      await act(async () => root.render(form(newer)));
      expect(authorizationUrl()).toBe(app.authorizationUrl);
      expect(buttonNamed("Save sign-in app")!.disabled).toBe(true);
      expect(buttonNamed("Remove sign-in app")!.disabled).toBe(true);
      await act(async () => buttonNamed("Save sign-in app")!.closest("form")!.requestSubmit());
      expect(saved).toEqual([]);

      await act(async () => buttonNamed("Load current settings")!.click());
      expect(authorizationUrl()).toBe(newer.authorizationUrl);
      await act(async () => buttonNamed("Save sign-in app")!.click());
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        authorizationUrl: newer.authorizationUrl,
        expectedVersion: 2,
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      document.body.replaceChildren();
    }
  });

  test("removing a sign-in app asks first, naming the API and what members lose", async () => {
    const deleted: CustomApiOAuthApp[] = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <CustomApiOAuthAppForm
            providerDomain={app.providerDomain}
            app={app}
            redirectUri={app.redirectUri}
            declaredScopes={[]}
            busy={false}
            onSave={() => {}}
            onDelete={async (removed) => {
              deleted.push(removed);
              return true;
            }}
            onCancel={() => {}}
          />,
        ),
      );
      await act(async () => buttonNamed("Remove sign-in app")!.click());
      expect(deleted).toEqual([]);
      const confirmation = document.body.querySelector("[data-dialog]");
      expect(confirmation?.textContent).toContain(app.providerDomain);
      expect(confirmation?.textContent).toContain("signs in again");
      // Cancel removes nothing.
      await act(async () => buttonNamed("Cancel", confirmation!)!.click());
      expect(deleted).toEqual([]);
      await act(async () => buttonNamed("Remove sign-in app")!.click());
      const again = document.body.querySelector("[data-dialog]")!;
      await act(async () => buttonNamed("Remove sign-in app", again)!.click());
      expect(deleted).toEqual([app]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      document.body.replaceChildren();
    }
  });

  test("an API that takes an API key offers no sign-in", async () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "preview",
      preview: {
        name: "Example API",
        providerDomain: "api.example.test",
        auth: {
          kind: "api_key",
          providerDomain: "api.example.test",
          carrier: "header",
          name: "X-Key",
        },
        tools: [],
        warnings: [],
      } as unknown as ApiIntegrationPreview,
    });
    const base = dialog({ apps: [app], canConfigure: true }).element;
    const rendered = await render(<base.type {...base.props} state={state} />);
    try {
      expect(buttonNamed("Sign in")).toBeUndefined();
      expect(buttonNamed("Sign-in app settings")).toBeUndefined();
    } finally {
      await rendered.unmount();
    }
  });
});

async function render(element: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      document.body.replaceChildren();
    },
  };
}
