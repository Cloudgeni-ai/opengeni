import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OrganizationUserSetupPreview } from "@opengeni/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { OrganizationInvitation } from "@opengeni/react/app/types";

/**
 * Onboarding connects Codex for the organization: its start and poll go
 * through the organization routes, answered here by the same fixture mocks.
 */
function withOrganizationCodex<T extends object>(client: T) {
  const codex = client as unknown as {
    codexConnectStart: () => Promise<unknown>;
    codexConnectPoll: (workspaceId: string, state: string) => Promise<unknown>;
  };
  const requestJson = mock(async (_method: string, path: string, body?: { state?: string }) => {
    if (path === "/v1/organizations/organization-a/codex/connect/start") {
      return codex.codexConnectStart();
    }
    if (path === "/v1/organizations/organization-a/codex/connect/poll") {
      return codex.codexConnectPoll("organization-a", body?.state ?? "");
    }
    throw new Error(`Unexpected request ${path}`);
  });
  return { ...client, requestJson };
}

const completeSetup = mock(
  async (_input: { token: string; name: string; password: string; operationId: string }) => ({
    status: "complete" as const,
  }),
);
const resendVerification = mock(async () => ({ status: true }));
const completeSelfServiceSetup = mock(async () => ({
  status: "complete" as const,
  organizationId: crypto.randomUUID(),
  personalWorkspaceId: crypto.randomUUID(),
}));
const previewSetup = mock(
  async (_input: { token: string }): Promise<OrganizationUserSetupPreview> => ({
    state: "pending",
    organizationId: "00000000-0000-4000-8000-000000000001",
    organizationName: "Test Organization",
    targetEmail: "invitee@example.test",
    targetName: null,
    organizationRole: "member",
    sharedWorkspaceAccess: [],
    expiresAt: "2026-09-01T00:00:00.000Z",
  }),
);
let currentAuthSession: {
  session: { id: string; userId: string; expiresAt: string };
  user: { id: string; name: string; email: string; emailVerified: boolean };
} | null = null;
const fetchSession = mock(async () => currentAuthSession);
const listSetupInvitations = mock(
  async (): Promise<{
    invitations: OrganizationInvitation[];
    nextCursor: null;
  }> => ({
    invitations: [],
    nextCursor: null,
  }),
);
const onboardingStatus = mock(
  async (): Promise<{ state: "required" | "invitation_pending" | "unavailable" | "complete" }> => ({
    state: "required" as const,
  }),
);
const acceptSetupInvitation = mock(async () => ({
  status: "complete" as const,
}));
const setupClient = {
  listOrganizationInvitations: listSetupInvitations,
  acceptOrganizationInvitation: acceptSetupInvitation,
  getBilling: mock(async () => ({
    mode: "stripe" as const,
    balance: { balanceMicros: 0 },
  })),
};

class TestAuthApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly field: string | null,
    message: string,
  ) {
    super(message);
  }
}

const changeSignupUseCase = mock(
  async (input: { organizationId: string; useCase: "everyday" | "embed" | "cloud" }) => ({
    useCase: input.useCase,
  }),
);

mock.module("@/api", () => ({
  AuthApiError: TestAuthApiError,
  changeSignupUseCase,
  apiBaseUrl: "",
  completeOrganizationUserSetup: completeSetup,
  createOpenGeniClient: () => setupClient,
  fetchAuthSession: fetchSession,
  managedActorMutationBusySnapshot: () => false,
  previewOrganizationUserSetup: previewSetup,
  completeSelfServiceOrganizationSetup: completeSelfServiceSetup,
  getSelfServiceOrganizationOnboardingStatus: onboardingStatus,
  sendVerificationEmail: resendVerification,
  requestPasswordReset: mock(async () => ({ status: true })),
  subscribeManagedActorInvalidation: () => () => undefined,
  subscribeManagedActorMutationBusy: () => () => undefined,
}));
mock.module("@tanstack/react-router", () => ({
  Link: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <a href="#signin" onClick={onClick}>
      {children}
    </a>
  ),
}));

const { ManagedAuthPanel } = await import("@/components/managed-auth-panel");
const { ModelAccessOnboardingPanel } = await import("@/components/model-access-onboarding");
const { onboardingPlanOffer, PLAN_OFFER_TIMEOUT_MS } =
  await import("@/components/onboarding-plan-offer");
const { DirectModelProviderForm } = await import("@/components/direct-model-provider-connection");
const { OrganizationOnboardingPanel } = await import("@/components/organization-onboarding-panel");
const { SetupAccountRoute, setupAccountTokenFromUrl } = await import("./setup-account");
const { takeBootstrappedSetupAccountToken } = await import("@/setup-account-token");
const { clearPendingDeveloperSetup, pendingDeveloperSetupFor } =
  await import("@/lib/pending-developer-setup");
const { signupStarterSet } = await import("@opengeni/react/app/lib/signup-starter-set");
const { SimplifiedInterfaceProvider } =
  await import("@opengeni/react/app/lib/simplified-interface");
const VALID_FRAGMENT_SETUP_TOKEN = "A".repeat(43);
const VALID_QUERY_SETUP_TOKEN = "B".repeat(43);

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

async function enter(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const onChange = (
      input as unknown as Record<
        string,
        { onChange?: (event: { target: HTMLInputElement }) => void }
      >
    )[reactPropsKey!]!.onChange;
    onChange!({ target: input });
  });
}

/** A provider row in the shared connect list, by its visible name. */
function providerRow(container: HTMLElement, title: string): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-row-action]")).find(
      (button) => button.textContent?.trim() === title,
    ) ?? null
  );
}

async function clickButton(container: HTMLElement, text: string): Promise<void> {
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === text)!
      .click(),
  );
}

async function flush(): Promise<void> {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

/** Engineering's first question, before the model: a job's card, or Skip (null). */
async function pickFirstAgent(container: HTMLElement, templateKey: string | null): Promise<void> {
  expect(container.querySelector("h1")!.textContent).toBe("What should your first agent do?");
  if (templateKey === null) await clickButton(container, "Skip");
  else
    await act(async () =>
      container.querySelector<HTMLButtonElement>(`[data-first-agent='${templateKey}']`)!.click(),
    );
  await flush();
}

const baseModel = {
  api: "responses",
  credentialReadiness: {
    status: "ready",
    reason: null,
    basis: "configuration",
    checkedAt: null,
  },
  policyAllowed: true,
  availability: { status: "available", selectable: true, reason: null, checkedAt: null },
  capabilities: {
    reasoning: {
      upstream: "supported",
      runnable: true,
      efforts: ["low"],
      defaultEffort: "low",
      required: false,
    },
    functionCalling: { upstream: "supported", runnable: true },
    structuredOutput: { upstream: "supported", runnable: true },
    hostedTools: {
      webSearch: { upstream: "unsupported", runnable: false },
      xSearch: { upstream: "unsupported", runnable: false },
      codeExecution: { upstream: "unsupported", runnable: false },
    },
    inputModalities: ["text"],
    outputModalities: ["text"],
    transports: {
      sse: { upstream: "supported", runnable: true },
      responsesWebSocket: { upstream: "unsupported", runnable: false },
      realtimeAudio: { upstream: "unsupported", runnable: false },
    },
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  },
};

const emptyNewSessionDraft = {
  revision: 4,
  text: "",
  resources: [],
  tools: [],
  toolsProvided: false,
  model: "credits-model",
  reasoningEffort: "low",
  latencyMode: "standard",
  options: {},
  selectionHistory: { projects: [] },
  updatedAt: null,
};

describe("organization onboarding UI", () => {
  test("self-service signup submits only ordinary account fields", async () => {
    const submitted = mock(async () => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(<ManagedAuthPanel initialMode="signup" onSubmit={submitted} />),
      );
      expect(container.textContent).not.toContain("Organization name");
      expect(container.textContent).not.toContain("First workspace");
      await enter(container.querySelector("#managed-auth-name")!, "Ada Lovelace");
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await enter(container.querySelector("#managed-auth-password")!, "password1234");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Create account")!
          .click(),
      );
      await flush();
      expect(submitted).toHaveBeenCalledWith("signup", {
        name: "Ada Lovelace",
        email: "ada@example.test",
        password: "password1234",
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      sessionStorage.clear();
    }
  });

  test("anchors invitation sign-in to the invited email until the user dismisses it", async () => {
    const onDismissInvitation = mock(() => undefined);
    const onSocialSubmit = mock(async () => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ManagedAuthPanel
            invitation={{
              organizationName: "Northwind Research",
              targetEmail: "invited@example.test",
            }}
            onDismissInvitation={onDismissInvitation}
            socialProviders={["google", "github"]}
            onSocialSubmit={onSocialSubmit}
            onSubmit={async () => undefined}
          />,
        ),
      );
      const email = container.querySelector<HTMLInputElement>("#managed-auth-email")!;
      expect(email.value).toBe("invited@example.test");
      expect(email.readOnly).toBeTrue();
      expect(container.textContent).toContain(
        "Sign in as invited@example.test to continue joining Northwind Research",
      );
      expect(container.textContent).not.toContain("Continue with Google");
      expect(container.textContent).not.toContain("Continue with GitHub");

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find(
            (button) =>
              button.textContent?.trim() === "Use another account without this invitation",
          )!
          .click(),
      );
      expect(onDismissInvitation).toHaveBeenCalledTimes(1);
      expect(email.value).toBe("");
      expect(email.readOnly).toBeFalse();
      expect(container.textContent).toContain("Continue with Google");
      expect(container.textContent).toContain("Continue with GitHub");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("broker registration reveals resend only after signup succeeds", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ManagedAuthPanel
            initialMode="signup"
            allowedModes={["signup"]}
            presentation="embedded"
            onSubmit={async () => undefined}
          />,
        ),
      );
      expect(container.textContent).toContain("Create account");
      expect(container.textContent).not.toContain("Resend verification email");
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (button) => button.textContent?.trim() === "Sign in",
        ),
      ).toBe(false);
      await enter(container.querySelector("#managed-auth-name")!, "Ada Lovelace");
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await enter(container.querySelector("#managed-auth-password")!, "password1234");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(container.textContent).toContain("Resend verification email");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("submit and resend keep identity controls fixed until the request settles", async () => {
    let resolveSubmit!: () => void;
    const submitted = mock(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(<ManagedAuthPanel initialMode="signup" onSubmit={submitted} />),
      );
      await enter(container.querySelector("#managed-auth-name")!, "Ada Lovelace");
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await enter(container.querySelector("#managed-auth-password")!, "password1234");

      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      expect(container.querySelector<HTMLInputElement>("#managed-auth-email")!.disabled).toBeTrue();
      expect(
        Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.trim() === "Sign in",
        )!.disabled,
      ).toBeTrue();

      await act(async () => resolveSubmit());
      await flush();
      expect(container.textContent).toContain("Resend verification email");

      let resolveResend!: (value: { status: true }) => void;
      resendVerification.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveResend = resolve;
          }),
      );
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Resend verification email")!
          .click(),
      );
      expect(container.querySelector<HTMLInputElement>("#managed-auth-email")!.disabled).toBeTrue();
      expect(
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
      ).toBeTrue();

      await act(async () => resolveResend({ status: true }));
      await flush();
      expect(
        container.querySelector<HTMLInputElement>("#managed-auth-email")!.disabled,
      ).toBeFalse();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("ordinary sign-in hides resend until the account is known to be unverified", async () => {
    const submitted = mock(async () => {
      throw new TestAuthApiError(403, "EMAIL_NOT_VERIFIED", null, "Email not verified");
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ManagedAuthPanel onSubmit={submitted} />));
      expect(container.textContent).not.toContain("Resend verification email");
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await enter(container.querySelector("#managed-auth-password")!, "password1234");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(container.textContent).toContain("Verify your email before signing in.");
      expect(container.textContent).toContain("Resend verification email");

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Resend verification email")!
          .click(),
      );
      await flush();
      expect(resendVerification).toHaveBeenCalledWith({ email: "ada@example.test" });

      await enter(container.querySelector("#managed-auth-email")!, "other@example.test");
      expect(container.textContent).not.toContain("Resend verification email");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the developer path asks only for an organization name", async () => {
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="embed"
            previewState="required"
            activeName="Anna Berg"
            onComplete={onComplete}
          />,
        ),
      );
      expect(container.textContent).toContain("Create your organization");
      expect(container.textContent).toContain("Organization name");
      expect(container.textContent).not.toContain("Workspace name");
      expect(container.textContent).not.toContain("Choose how to power your chats");
      expect(container.querySelectorAll("input")).toHaveLength(1);
      expect(completeSelfServiceSetup).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("someone on their own gets an organization named after them without a form", async () => {
    completeSelfServiceSetup.mockClear();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="cloud"
            client={setupClient as never}
            activeName="Anna Berg"
            activeEmail="anna@example.test"
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      await flush();
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(1);
      expect(
        (completeSelfServiceSetup.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0],
      ).toMatchObject({ organizationName: "Anna Berg", useCase: "cloud" });
      expect(container.querySelector("#organization-onboarding-name")).toBeNull();
      expect(container.textContent).not.toContain("Create your organization");
      await pickFirstAgent(container, null);
      expect(container.textContent).toContain("Choose how to power your chats");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("if the automatic organization can't be created, the name form takes over prefilled", async () => {
    completeSelfServiceSetup.mockClear();
    completeSelfServiceSetup.mockImplementationOnce(async () => {
      throw new Error("temporarily unavailable");
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="cloud"
            client={setupClient as never}
            activeName={null}
            activeEmail="anna.berg@example.test"
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      await flush();
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(1);
      const name = container.querySelector<HTMLInputElement>("#organization-onboarding-name");
      expect(name).not.toBeNull();
      expect(name!.value).toBe("anna.berg");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(2);
      await pickFirstAgent(container, null);
      expect(container.textContent).toContain("Choose how to power your chats");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("after organization create, the model-access step stays until skip", async () => {
    completeSelfServiceSetup.mockClear();
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="cloud"
            client={setupClient as never}
            billingMode="stripe"
            codexEnabled
            supergrokEnabled
            previewState="required"
            activeName="Northwind Research"
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      expect(completeSelfServiceSetup).not.toHaveBeenCalled();
      // Engineering first asks what the first agent should do; one is picked.
      await pickFirstAgent(container, "optimizer");
      expect(container.textContent).toContain("Choose how to power your chats");
      expect(providerRow(container, "Codex")).not.toBeNull();
      expect(providerRow(container, "SuperGrok")).not.toBeNull();
      expect(providerRow(container, "Opengeni credits")).not.toBeNull();
      expect(setupClient.getBilling).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      // The provider gateways sit behind one row, and stay one click away.
      expect(providerRow(container, "Vercel AI Gateway")).toBeNull();
      await act(async () => providerRow(container, "Use your own provider account")!.click());
      await act(async () => providerRow(container, "Vercel AI Gateway")!.click());
      await enter(container.querySelector("#onboarding-provider-key")!, "vercel-secret");
      await act(async () => providerRow(container, "OpenRouter")!.click());
      expect(container.querySelector<HTMLInputElement>("#onboarding-provider-key")!.value).toBe("");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Skip for now")!
          .click(),
      );
      expect(onComplete).toHaveBeenCalledTimes(1);
      // The picked agent's guided setup opens, even without a model yet.
      expect(onComplete.mock.calls[0]).toEqual([
        { workspaceId: "preview-workspace", agentSetup: "optimizer" },
      ] as never);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the model-access step omits subscription providers disabled by the deployment", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="cloud"
            client={setupClient as never}
            previewState="required"
            activeName="Northwind Research"
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      await pickFirstAgent(container, null);
      expect(container.textContent).toContain("Choose how to power your chats");
      expect(providerRow(container, "Codex")).toBeNull();
      expect(providerRow(container, "SuperGrok")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a connected provider stays in onboarding until its model becomes selectable", async () => {
    const onComplete = mock(() => undefined);
    const createConnection = mock(async () => undefined);
    const client = {
      createConnection,
      getWorkspaceModelCatalog: mock(async () => ({ models: [] })),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Use your own provider account")!.click());
      await act(async () => providerRow(container, "Vercel AI Gateway")!.click());
      await enter(container.querySelector("#onboarding-provider-key")!, "vercel-secret");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Connect Vercel AI Gateway")!
          .click(),
      );
      await flush();
      expect(createConnection).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Your service is connected");
      expect(container.textContent).toContain("Try again");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("Opper onboarding saves a workspace key and selects an Opper model", async () => {
    const onComplete = mock(() => undefined);
    const createConnection = mock(async () => undefined);
    const saveNewSessionDraft = mock(async () => emptyNewSessionDraft);
    const opperModel = {
      id: "workspace-opper/aws/claude-sonnet-4-6-eu",
      label: "Claude Sonnet 4.6 (EU)",
      provider: "workspace-opper",
      providerLabel: "Your Opper",
      api: "chat",
      cost: "workspace",
      credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
      credentialReadiness: { status: "ready", reason: null, basis: "connection", checkedAt: null },
      availability: { status: "available", selectable: true, reason: null, checkedAt: null },
    };
    const client = {
      createConnection,
      getWorkspaceModelCatalog: mock(async () => ({ models: [opperModel] })),
      getNewSessionDraft: mock(async () => emptyNewSessionDraft),
      saveNewSessionDraft,
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Use your own provider account")!.click());
      await act(async () => providerRow(container, "Opper")!.click());
      expect(container.textContent).toContain("Create one at platform.opper.ai under API keys.");
      await enter(container.querySelector("#onboarding-provider-key")!, "opper-secret");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Connect Opper")!
          .click(),
      );
      await flush();
      expect(createConnection).toHaveBeenCalledWith(
        "personal-workspace",
        expect.objectContaining({
          providerDomain: "api.opper.ai",
          kind: "api_key",
          subjectId: null,
          credential: { apiKey: "opper-secret" },
          metadata: { credentialRole: "opper", credentialLabel: "Opper" },
        }),
      );
      expect(saveNewSessionDraft).toHaveBeenCalledWith(
        "personal-workspace",
        expect.objectContaining({
          model: "workspace-opper/aws/claude-sonnet-4-6-eu",
          modelProvided: true,
        }),
      );
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("Azure onboarding saves a scoped customer key and deployment, clears the key, and waits for model selection", async () => {
    const onComplete = mock(() => undefined);
    const createConnection = mock(async (_workspace: string, request: Record<string, unknown>) => ({
      ...request,
      id: "00000000-0000-4000-8000-000000000001",
      version: 1,
      status: "active",
    }));
    const client = {
      createConnection,
      getWorkspaceModelCatalog: mock(async () => ({ models: [] })),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="org"
            workspaceId="personal-workspace"
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Use your own provider account")!.click());
      expect(providerRow(container, "OpenAI")).not.toBeNull();
      await act(async () => providerRow(container, "Azure OpenAI")!.click());
      await enter(
        container.querySelector('input[placeholder="https://your-resource.openai.azure.com"]')!,
        "https://customer.openai.azure.com",
      );
      await enter(
        container.querySelector('input[placeholder="Your model deployment name"]')!,
        "my-deployment",
      );
      await enter(container.querySelector('input[type="password"]')!, "azure-customer-secret");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent === "Connect Azure OpenAI")!
          .click(),
      );
      await flush();
      expect(createConnection).toHaveBeenCalledWith(
        "personal-workspace",
        expect.objectContaining({
          providerDomain: "customer.openai.azure.com",
          subjectId: null,
          credential: { apiKey: "azure-customer-secret" },
          metadata: {
            credentialRole: "direct_azure_openai",
            credentialLabel: "Azure OpenAI",
            directModelProvider: {
              provider: "azure_openai",
              model: "my-deployment",
              endpoint: "https://customer.openai.azure.com/openai/v1",
            },
          },
          operationId: expect.any(String),
          verifyModelAccess: true,
        }),
      );
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
      expect(container.textContent).toMatch(
        /Usage is billed directly to your\s+Azure OpenAI\s+account/,
      );
      expect(container.textContent).toContain("Your service is connected");
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("OpenAI needs only a key, preserves it on failure, and selects the verified connection", async () => {
    let reject = true;
    const onConnected = mock(() => undefined);
    const createConnection = mock(async (_workspace: string, request: Record<string, unknown>) => {
      if (reject) throw new Error("Your provider didn’t accept this API key.");
      return {
        ...request,
        id: "00000000-0000-4000-8000-000000000001",
        version: 1,
        status: "active",
      };
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <DirectModelProviderForm
            client={{ createConnection } as never}
            workspaceId="workspace"
            provider="openai"
            onConnected={onConnected}
          />,
        ),
      );
      expect(container.querySelectorAll("input")).toHaveLength(1);
      const key = container.querySelector<HTMLInputElement>('input[type="password"]')!;
      await enter(key, "customer-key");
      const connect = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Connect OpenAI",
      )!;
      await act(async () => connect.click());
      await flush();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("didn’t accept");
      expect(key.value).toBe("customer-key");
      expect(onConnected).not.toHaveBeenCalled();
      reject = false;
      await act(async () => connect.click());
      await flush();
      expect(createConnection).toHaveBeenLastCalledWith(
        "workspace",
        expect.objectContaining({
          verifyModelAccess: true,
          metadata: expect.objectContaining({
            directModelProvider: { provider: "openai", model: "gpt-6-sol" },
          }),
        }),
      );
      expect(onConnected).toHaveBeenCalledWith(
        "workspace-openai-00000000-0000-4000-8000-000000000001/1/gpt-6-sol",
      );
      expect(key.value).toBe("");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an OpenAI-compatible endpoint connects for the organization and selects its model", async () => {
    const onConnected = mock(() => undefined);
    const createConnection = mock(async () => {
      throw new Error("must not connect a workspace-only endpoint");
    });
    const createOrganizationCompatibleEndpoint = mock(
      async (_organization: string, request: Record<string, unknown>) => ({
        id: "00000000-0000-4000-8000-0000000000e1",
        status: "active",
        version: 1,
        baseUrl: request.baseUrl,
        api: request.api,
        label: request.label ?? null,
        models: [],
      }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <DirectModelProviderForm
            client={{ createConnection, createOrganizationCompatibleEndpoint } as never}
            workspaceId="workspace"
            organizationId="organization"
            provider="openai_compatible"
            onConnected={onConnected}
          />,
        ),
      );
      expect(container.textContent).toContain("everyone in your organization can use it");
      const [baseUrl, key, model] = Array.from(container.querySelectorAll("input"));
      await enter(baseUrl!, "https://api.example.com/v1/chat/completions");
      await enter(key!, "sk-endpoint");
      await enter(model!, "org/model-9b");
      const connect = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Connect endpoint",
      )!;
      await act(async () => connect.click());
      await flush();
      expect(createConnection).not.toHaveBeenCalled();
      expect(createOrganizationCompatibleEndpoint).toHaveBeenCalledWith(
        "organization",
        expect.objectContaining({
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-endpoint",
          model: "org/model-9b",
          api: "chat",
        }),
      );
      expect(onConnected).toHaveBeenCalledWith(
        "organization-compatible-00000000-0000-4000-8000-0000000000e1/org/model-9b",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an OpenAI-compatible endpoint connects without a key, and the server decides its address", async () => {
    const refusal =
      "Opengeni’s servers call this URL, so localhost and private addresses mean our network, not yours. Use a public HTTPS URL, for example through a tunnel.";
    let refuse = true;
    const createOrganizationCompatibleEndpoint = mock(
      async (_organization: string, request: Record<string, unknown>) => {
        if (refuse) throw new Error(refusal);
        return {
          id: "00000000-0000-4000-8000-0000000000e2",
          status: "active",
          version: 1,
          baseUrl: request.baseUrl,
          api: request.api,
          label: null,
          models: [],
        };
      },
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <DirectModelProviderForm
            client={{ createOrganizationCompatibleEndpoint } as never}
            workspaceId="workspace"
            organizationId="organization"
            provider="openai_compatible"
          />,
        ),
      );
      expect(container.textContent).toContain("API key (optional)");
      const [baseUrl, , model] = Array.from(container.querySelectorAll("input"));
      await enter(baseUrl!, "http://localhost:11434/v1");
      await enter(model!, "llama3.2");
      const connect = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Connect endpoint",
      )!;
      // No key and a local address are not refused here: the server decides.
      expect(connect.disabled).toBe(false);
      await act(async () => connect.click());
      await flush();
      expect(container.textContent).toContain(refusal);
      // A self-hosted server that allows it connects the same request, with no key in it.
      refuse = false;
      await act(async () => connect.click());
      await flush();
      expect(createOrganizationCompatibleEndpoint).toHaveBeenCalledTimes(2);
      const sent = createOrganizationCompatibleEndpoint.mock.calls[1]![1];
      expect(sent).toMatchObject({ baseUrl: "http://localhost:11434/v1", model: "llama3.2" });
      expect(sent).not.toHaveProperty("apiKey");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("SuperGrok onboarding connects for the whole organization", async () => {
    const organizationSupergrokConnectStart = mock(async (_organizationId: string) => ({
      state: "state-a",
      userCode: "CODE-1234",
      verificationUri: "https://example.test/authorize",
      verificationUriComplete: null,
      intervalSeconds: 60,
      expiresInSeconds: 600,
      scope: "user" as const,
    }));
    const client = {
      organizationSupergrokConnectStart,
      organizationSupergrokConnectPoll: mock(async () => ({ status: "pending" as const })),
    };
    const priorOpen = window.open;
    window.open = mock(() => null) as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            supergrokEnabled
            onComplete={() => undefined}
          />,
        ),
      );
      await act(async () => providerRow(container, "SuperGrok")!.click());
      await clickButton(container, "Sign in with xAI");
      await flush();
      // Not the Personal workspace's "Only me" scope, which the API refuses there.
      expect(organizationSupergrokConnectStart).toHaveBeenCalledWith("organization-a");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      window.open = priorOpen;
    }
  });

  test("Codex device login keeps Skip available, explains the ChatGPT setting, and cancels", async () => {
    // Free organizations hear which plan using it needs before signing in.
    const plan = { key: "pro", label: "Pro", monthlyPriceMicros: 20_000_000 };
    for (const ownSubscriptionPlan of [plan, undefined]) {
      const client = withOrganizationCodex({
        getWorkspaceModelCatalog: mock(async () => ({ models: [], ownSubscriptionPlan })),
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <ModelAccessOnboardingPanel
              client={client as never}
              organizationId="organization-a"
              workspaceId="personal-workspace"
              codexEnabled
              onComplete={() => undefined}
            />,
          ),
        );
        await flush();
        await act(async () => providerRow(container, "Codex")!.click());
        expect(
          container.querySelector('[data-testid="own-subscription-plan-note"]')?.textContent ??
            null,
        ).toBe(ownSubscriptionPlan ? "Using your own subscription needs Pro ($20/month)." : null);
        expect(client.getWorkspaceModelCatalog).toHaveBeenCalledWith("personal-workspace", {
          signal: expect.any(AbortSignal),
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }

    const codexConnectStart = mock(async () => ({
      state: "state-a",
      userCode: "CODE-1234",
      verificationUri: "https://example.test/authorize",
      intervalSeconds: 60,
    }));
    const codexConnectPoll = mock(async () => ({ status: "pending" as const }));
    const client = withOrganizationCodex({ codexConnectStart, codexConnectPoll });
    const onComplete = mock(() => undefined);
    const priorOpen = window.open;
    window.open = mock(() => null) as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            codexEnabled
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Codex")!.click());
      await clickButton(container, "Sign in with ChatGPT");
      await flush();
      expect(codexConnectStart).toHaveBeenCalledTimes(1);
      // For the organization its creator owns, not the Personal workspace.
      expect(client.requestJson).toHaveBeenCalledWith(
        "POST",
        "/v1/organizations/organization-a/codex/connect/start",
        {},
      );
      // One calm step: the code, its two actions and one waiting line. The
      // ChatGPT setting that can block it shows only once it takes long.
      expect(container.textContent).toContain("Enter this code on the ChatGPT page that opened.");
      expect(container.textContent?.split("Waiting for you to sign in").length).toBe(2);
      expect(container.textContent).toContain("Open sign-in page");
      expect(container.textContent).not.toContain("Still waiting?");
      expect(
        container.querySelector<HTMLAnchorElement>(
          'a[href="https://chatgpt.com/#settings/Security"]',
        ),
      ).toBeNull();
      expect(
        Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Skip for now",
        )!.disabled,
      ).toBe(false);

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Cancel")!
          .click(),
      );
      expect(container.textContent).not.toContain("Waiting for you to sign in");
      expect(providerRow(container, "Codex")).not.toBeNull();
      expect(onComplete).not.toHaveBeenCalled();
      expect(codexConnectPoll).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      window.open = priorOpen;
    }
  });

  test("a long device login shows troubleshooting and Skip leaves while it is pending", async () => {
    const client = {
      organizationSupergrokConnectStart: mock(async () => ({
        state: "state-a",
        userCode: "CODE-1234",
        verificationUri: "https://example.test/authorize",
        verificationUriComplete: null,
        intervalSeconds: 60,
        expiresInSeconds: 600,
        scope: "user" as const,
      })),
      organizationSupergrokConnectPoll: mock(async () => ({ status: "pending" as const })),
    };
    const onComplete = mock(() => undefined);
    const priorOpen = window.open;
    const priorSetTimeout = globalThis.setTimeout;
    window.open = mock(() => null) as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // Fire the troubleshooting timer immediately; leave other timers untouched.
      globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) =>
        priorSetTimeout(handler, delay === 60_000 ? 0 : delay, ...rest)) as typeof setTimeout;
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            supergrokEnabled
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "SuperGrok")!.click());
      await clickButton(container, "Sign in with xAI");
      await flush();
      await flush();
      expect(container.textContent).toContain("Still waiting?");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Skip for now")!
          .click(),
      );
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.setTimeout = priorSetTimeout;
      await act(async () => root.unmount());
      container.remove();
      window.open = priorOpen;
    }
  });

  test("a free deployment default makes starting to chat the primary path", async () => {
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={{} as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            codexEnabled
            supergrokEnabled
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            onComplete={onComplete}
          />,
        ),
      );
      expect(container.querySelector("h1")!.textContent).toBe("Start chatting for free");
      expect(container.textContent).toContain("Free Model is set up and free to use");
      expect(container.textContent).not.toContain("Choose how to power your chats");
      expect(container.textContent).toContain("Want a more capable model? (optional)");
      expect(providerRow(container, "Codex")).not.toBeNull();
      expect(providerRow(container, "Opengeni credits")).not.toBeNull();
      const buttons = Array.from(container.querySelectorAll("button"));
      const start = buttons.find(
        (button) => button.textContent?.trim() === "Start chatting for free",
      )!;
      const buy = providerRow(container, "Opengeni credits")!;
      // The free path precedes every paid option in reading order.
      expect(start.compareDocumentPosition(buy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await act(async () => buy.click());
      const buyButton = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("in credits"),
      )!;
      expect(buyButton.getAttribute("data-analytics-action")).toBe("buy_credits");
      await act(async () => start.click());
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("connecting Codex selects the Codex model, not the free default, for the next chat", async () => {
    const saveNewSessionDraft = mock(async () => undefined);
    const client = withOrganizationCodex({
      codexConnectStart: mock(async () => ({
        state: "state-a",
        userCode: "CODE-1234",
        verificationUri: "https://example.test/authorize",
        intervalSeconds: 1,
      })),
      codexConnectPoll: mock(async () => ({ status: "connected" as const, plan: "Plus" })),
      getWorkspaceModelCatalog: mock(async () => ({
        models: [
          {
            ...baseModel,
            id: "free-model",
            label: "Free Model",
            provider: "openrouter",
            providerLabel: "OpenRouter",
            cost: "free",
            billing: { upstreamPayer: "deployment", metering: "external" },
          },
          {
            ...baseModel,
            id: "codex/model",
            label: "Codex Model",
            provider: "codex",
            providerLabel: "Codex",
            source: "codex",
            cost: "subscription",
            billing: { upstreamPayer: "connected_subscription", metering: "external" },
          },
        ],
      })),
      getNewSessionDraft: mock(async () => ({
        revision: 1,
        text: "",
        resources: [],
        tools: [],
        toolsProvided: false,
        model: "free-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        options: {},
      })),
      saveNewSessionDraft,
    });
    const onComplete = mock(() => undefined);
    const priorOpen = window.open;
    const priorSetTimeout = globalThis.setTimeout;
    window.open = mock(() => null) as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // Skip the provider's minimum two-second polling interval.
      globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) =>
        priorSetTimeout(handler, delay === 2_000 ? 0 : delay, ...rest)) as typeof setTimeout;
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            codexEnabled
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Codex")!.click());
      await clickButton(container, "Sign in with ChatGPT");
      await flush();
      await flush();
      await flush();
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(1);
      expect(
        (saveNewSessionDraft.mock.calls[0] as unknown as [string, { model: string }])[1].model,
      ).toBe("codex/model");
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.setTimeout = priorSetTimeout;
      await act(async () => root.unmount());
      container.remove();
      window.open = priorOpen;
    }
  });

  test("the included free path waits for the new workspace catalog to confirm the model", async () => {
    const modelDefaults = {
      defaultModel: "free-model",
      models: [{ id: "free-model", label: "Free Model", cost: "free" }],
    } as never;
    for (const selectable of [true, false]) {
      const getWorkspaceModelCatalog = mock(async (_workspaceId: string) => ({
        models: [
          {
            ...baseModel,
            id: "free-model",
            label: "Free Model",
            provider: "openrouter",
            providerLabel: "OpenRouter",
            cost: "free",
            availability: selectable
              ? { status: "available", selectable: true, reason: null, checkedAt: null }
              : {
                  status: "unavailable",
                  selectable: false,
                  reason: "missing_credential",
                  checkedAt: null,
                },
          },
        ],
      }));
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <OrganizationOnboardingPanel
              initialUseCase="cloud"
              client={{ ...setupClient, getWorkspaceModelCatalog } as never}
              billingMode="stripe"
              modelDefaults={modelDefaults}
              activeName="Northwind Research"
              onComplete={() => undefined}
            />,
          ),
        );
        await flush();
        await flush();
        await flush();
        await pickFirstAgent(container, null);
        const created = (await completeSelfServiceSetup.mock.results.at(-1)!.value) as {
          personalWorkspaceId: string;
        };
        // The signup answer is stored with the organization.
        expect(
          (completeSelfServiceSetup.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0],
        ).toMatchObject({ organizationName: "Northwind Research", useCase: "cloud" });
        expect(getWorkspaceModelCatalog).toHaveBeenCalledWith(created.personalWorkspaceId);
        if (selectable) {
          expect(container.querySelector("h1")!.textContent).toBe("Start chatting for free");
        } else {
          // Client config alone never claims a model the workspace cannot use.
          expect(container.querySelector("h1")!.textContent).toBe("Choose how to power your chats");
          expect(container.textContent).not.toContain("free to use");
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  });

  test("credits the organization already holds lead the step with the real balance", async () => {
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={{} as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            codexEnabled
            supergrokEnabled
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            startingCredits={{
              balance: { balanceMicros: 7_250_000, currency: "usd" },
              model: { id: "credits-model", label: "Credits Model", reasoningEffort: "xhigh" },
            }}
            onComplete={onComplete}
          />,
        ),
      );
      expect(container.querySelector("h1")!.textContent).toBe("You got $7.25 in free credits");
      expect(container.textContent).toContain("Start chatting. No card or API key needed.");
      expect(container.textContent).not.toContain("Credits Model");
      expect(container.textContent).not.toContain("Start chatting for free");
      expect(container.textContent).not.toContain("free to use. No card");
      // With credits there is nothing to connect here: no subscriptions, keys
      // or buying more, just the way on.
      expect(container.textContent).not.toContain("Other ways to pay");
      expect(providerRow(container, "Codex")).toBeNull();
      expect(providerRow(container, "OpenRouter")).toBeNull();
      expect(providerRow(container, "Buy more Opengeni credits")).toBeNull();
      const buttons = Array.from(container.querySelectorAll("button"));
      expect(buttons.find((button) => button.textContent?.includes("in credits"))).toBeUndefined();
      const start = buttons.find((button) => button.textContent?.trim() === "Start chatting")!;
      await act(async () => start.click());
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("monthly Free credit explains recurring covered funding without calling top-ups a bonus", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={{} as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            startingCredits={{
              balance: {
                balanceMicros: 32_000_000,
                currency: "usd",
                plan: {
                  key: "free",
                  label: "Free",
                  status: "active",
                  creditGrantedMicros: 10_000_000,
                  creditRemainingMicros: 7_000_000,
                  creditScoped: true,
                  periodResetAt: "2026-11-19T00:00:00Z",
                  seatLimit: 5,
                  seatsUsed: 1,
                  cancelAtPeriodEnd: false,
                },
              },
              model: { id: "gpt-6-luna", label: "GPT-6 Luna", reasoningEffort: "none" },
            }}
            onComplete={() => undefined}
          />,
        ),
      );
      expect(container.querySelector("h1")!.textContent).toBe("$10 in free credits every month");
      expect(container.textContent).toContain("For the free-credit models");
      expect(container.textContent).toContain("Unused credit doesn't roll over");
      expect(container.textContent).toContain("Monthly Free credit");
      expect(container.querySelector("[data-slot=credits-prize]")?.textContent).not.toContain("32");
      expect(container.textContent).not.toContain("You got");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the mounted onboarding revalidates zero funds when monthly maintenance grants credit", async () => {
    let funded = false;
    const refreshes: { run: () => void; cancel: () => void }[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number, ...args: unknown[]) => {
      const timer = originalSetTimeout(handler, delay, ...args);
      if (delay === 15_000) refreshes.push({ run: handler, cancel: () => clearTimeout(timer) });
      return timer;
    }) as typeof setTimeout;
    const getWorkspaceModelCatalog = mock(async () => ({
      models: [
        {
          ...baseModel,
          id: "credits-model",
          label: "Credits Model",
          cost: "credits",
          creditFunding: funded ? "promotional" : "unavailable",
          billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
        },
      ],
      defaultSelection: { model: "credits-model", reasoningEffort: "none", source: "deployment" },
    }));
    const getBilling = mock(async () => ({
      mode: "stripe",
      balance: {
        balanceMicros: funded ? 10_000_000 : 0,
        currency: "usd",
        plan: funded
          ? {
              key: "free",
              label: "Free",
              status: "active",
              creditGrantedMicros: 10_000_000,
              creditRemainingMicros: 10_000_000,
              creditScoped: true,
              periodResetAt: "2026-11-19T00:00:00Z",
              seatLimit: 5,
              seatsUsed: 1,
              cancelAtPeriodEnd: false,
            }
          : null,
      },
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            initialUseCase="cloud"
            client={{ ...setupClient, getWorkspaceModelCatalog, getBilling } as never}
            billingMode="stripe"
            activeName="Monthly Research"
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      await flush();
      await pickFirstAgent(container, null);
      expect(container.querySelector("h1")!.textContent).toBe("Choose how to power your chats");
      expect(container.textContent).not.toContain("$10 in free credits every month");
      expect(refreshes).toHaveLength(1);
      funded = true;
      refreshes[0]!.cancel();
      await act(async () => refreshes[0]!.run());
      await flush();
      expect(getWorkspaceModelCatalog).toHaveBeenCalledTimes(2);
      expect(getBilling).toHaveBeenCalledTimes(1);
      expect(container.querySelector("h1")!.textContent).toBe("$10 in free credits every month");
      expect(container.textContent).toContain("For the free-credit models");
      expect(refreshes).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      for (const refresh of refreshes) refresh.cancel();
      globalThis.setTimeout = originalSetTimeout;
      container.remove();
    }
  });

  test("an unreadable balance confirms credits without promising a model or amount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={{} as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            startingCredits={{
              balance: null,
              model: { id: "credits-model", label: "Credits Model", reasoningEffort: "none" },
            }}
            onComplete={() => undefined}
          />,
        ),
      );
      expect(container.querySelector("h1")!.textContent).toBe("You got free Opengeni credits");
      expect(container.textContent).toContain("Start chatting. No card or API key needed.");
      expect(container.textContent).not.toContain("Credits Model");
      // Without a free default there is nothing to name for after the credits.
      expect(container.textContent).not.toContain("When your credits run out");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("after organization create, a positive balance on the credits default replaces the free copy", async () => {
    const freeModelDefaults = {
      defaultModel: "free-model",
      models: [{ id: "free-model", label: "Free Model", cost: "free" }],
    } as never;
    // A deployment whose own default is billed in credits (no free default).
    const creditsModelDefaults = {
      defaultModel: "credits-model",
      models: [{ id: "credits-model", label: "Credits Model", cost: "credits" }],
    } as never;
    const freeModel = {
      ...baseModel,
      id: "free-model",
      label: "Free Model",
      provider: "openrouter",
      providerLabel: "OpenRouter",
      cost: "free",
      billing: { upstreamPayer: "deployment", metering: "external" },
    };
    const creditsModel = {
      ...baseModel,
      id: "credits-model",
      label: "Credits Model",
      provider: "openai",
      providerLabel: "OpenAI",
      cost: "credits",
      billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    };
    const scenarios = [
      {
        name: "trial credits",
        billingMode: "stripe" as const,
        modelDefaults: freeModelDefaults,
        defaultSelection: { model: "credits-model", reasoningEffort: "xhigh", source: "credits" },
        balanceMicros: 10_000_000,
        heading: "You got $10 in free credits",
        billingRead: true,
      },
      {
        // Once the balance reaches zero the server resolves the free
        // deployment default again, so no balance read is needed.
        name: "credits spent",
        billingMode: "stripe" as const,
        modelDefaults: freeModelDefaults,
        defaultSelection: { model: "free-model", reasoningEffort: "low", source: "deployment" },
        balanceMicros: 0,
        heading: "Start chatting for free",
        billingRead: false,
      },
      {
        name: "credits-billed deployment default with zero balance",
        billingMode: "stripe" as const,
        modelDefaults: creditsModelDefaults,
        defaultSelection: {
          model: "credits-model",
          reasoningEffort: "xhigh",
          source: "deployment",
        },
        balanceMicros: 0,
        heading: "Choose how to power your chats",
        billingRead: true,
      },
      {
        name: "free default",
        billingMode: "stripe" as const,
        modelDefaults: freeModelDefaults,
        defaultSelection: { model: "free-model", reasoningEffort: "low", source: "deployment" },
        balanceMicros: 10_000_000,
        heading: "Start chatting for free",
        billingRead: false,
      },
      {
        name: "self-hosted",
        billingMode: "disabled" as const,
        modelDefaults: freeModelDefaults,
        defaultSelection: { model: "credits-model", reasoningEffort: "xhigh", source: "credits" },
        balanceMicros: 10_000_000,
        heading: "Start chatting for free",
        billingRead: false,
      },
    ];
    for (const scenario of scenarios) {
      const getWorkspaceModelCatalog = mock(async (_workspaceId: string) => ({
        models: [freeModel, creditsModel],
        defaultSelection: scenario.defaultSelection,
      }));
      const getBilling = mock(async (_options: { accountId?: string }) => ({
        mode: "stripe" as const,
        balance: { balanceMicros: scenario.balanceMicros, currency: "usd" },
      }));
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <OrganizationOnboardingPanel
              initialUseCase="cloud"
              client={{ ...setupClient, getWorkspaceModelCatalog, getBilling } as never}
              billingMode={scenario.billingMode}
              modelDefaults={scenario.modelDefaults}
              activeName="Northwind Research"
              onComplete={() => undefined}
            />,
          ),
        );
        await flush();
        await flush();
        await flush();
        await pickFirstAgent(container, null);
        const created = (await completeSelfServiceSetup.mock.results.at(-1)!.value) as {
          organizationId: string;
          personalWorkspaceId: string;
        };
        expect(getWorkspaceModelCatalog).toHaveBeenCalledWith(created.personalWorkspaceId);
        expect({
          scenario: scenario.name,
          heading: container.querySelector("h1")!.textContent,
        }).toEqual({ scenario: scenario.name, heading: scenario.heading });
        if (scenario.billingRead) {
          expect(getBilling).toHaveBeenCalledWith({ accountId: created.organizationId });
        } else {
          expect(getBilling).not.toHaveBeenCalled();
        }
        if (scenario.heading === "You got $10 in free credits") {
          expect(container.textContent).toContain("Start chatting. No card or API key needed.");
          expect(container.textContent).not.toContain("Credits Model");
        } else if (scenario.heading === "Start chatting for free") {
          expect(container.textContent).toContain("Free Model is set up and free to use");
          expect(container.textContent).not.toContain("in free credits");
        } else {
          expect(container.textContent).not.toContain("in free credits");
          expect(container.textContent).not.toContain("free to use");
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  });

  test("leaving is held while a connected model is saved for the next chat", async () => {
    let releaseSave: () => void = () => undefined;
    const saveNewSessionDraft = mock(
      () => new Promise<void>((resolve) => (releaseSave = () => resolve())),
    );
    const client = withOrganizationCodex({
      codexConnectStart: mock(async () => ({
        state: "state-a",
        userCode: "CODE-1234",
        verificationUri: "https://example.test/authorize",
        intervalSeconds: 1,
      })),
      codexConnectPoll: mock(async () => ({ status: "connected" as const, plan: "Plus" })),
      getWorkspaceModelCatalog: mock(async () => ({
        models: [
          {
            ...baseModel,
            id: "codex/model",
            label: "Codex Model",
            provider: "codex",
            providerLabel: "Codex",
            source: "codex",
            cost: "subscription",
            billing: { upstreamPayer: "connected_subscription", metering: "external" },
          },
        ],
      })),
      getNewSessionDraft: mock(async () => ({
        revision: 1,
        text: "",
        resources: [],
        tools: [],
        toolsProvided: false,
        model: "free-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        options: {},
      })),
      saveNewSessionDraft,
    });
    const onComplete = mock(() => undefined);
    const priorOpen = window.open;
    const priorSetTimeout = globalThis.setTimeout;
    window.open = mock(() => null) as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) =>
        priorSetTimeout(handler, delay === 2_000 ? 0 : delay, ...rest)) as typeof setTimeout;
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            codexEnabled
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () => providerRow(container, "Codex")!.click());
      await clickButton(container, "Sign in with ChatGPT");
      await flush();
      await flush();
      await flush();
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(1);
      const start = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Start chatting for free",
      )!;
      expect(start.disabled).toBe(true);
      await act(async () => start.click());
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => releaseSave());
      await flush();
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.setTimeout = priorSetTimeout;
      await act(async () => root.unmount());
      container.remove();
      window.open = priorOpen;
    }
  });

  test("signup asks what the person does first, and the engineer path then asks for a first agent, before the model", async () => {
    const onComplete = mock((_destination?: unknown) => undefined);
    const createOrganizationApiKey = mock(async () => {
      throw new Error("the cloud path creates no key");
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={{ ...setupClient, createOrganizationApiKey } as never}
            previewState="required"
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            activeName="Northwind Research"
            onComplete={onComplete}
          />,
        ),
      );
      expect(container.querySelector("h1")!.textContent).toBe("How will you use Opengeni?");
      expect(container.querySelector("#organization-onboarding-name")).toBeNull();
      const choices = Array.from(container.querySelectorAll("li button")).map(
        (button) => button.querySelector("span.font-medium")?.textContent,
      );
      expect(choices).toEqual(["For engineering", "For everything else"]);
      // Adding agents to a product is a small link, not a third choice.
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (button) => button.textContent === "Opengeni inside your product",
        ),
      ).toBe(true);
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For engineering"))!
          .click(),
      );
      // No organization form: one named after the person is created right away.
      expect(container.querySelector("#organization-onboarding-name")).toBeNull();
      await flush();
      // First and optional: the three jobs, each a ready-made agent's guided setup.
      expect(container.querySelector("h1")!.textContent).toBe("What should your first agent do?");
      const cards = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button[data-first-agent]"),
      );
      expect(cards.map((card) => card.dataset.firstAgent)).toEqual([
        "incident-responder",
        "optimizer",
        "pr-reviewer",
      ]);
      await act(async () => cards[2]!.click());
      // Picking one adds nothing yet: the model step comes next.
      expect(onComplete).not.toHaveBeenCalled();
      expect(container.querySelector("h1")!.textContent).not.toBe(
        "What should your first agent do?",
      );
      // Its guided setup follows, so the model step says Continue, not Start chatting.
      expect(
        Array.from(container.querySelectorAll("button")).some((button) =>
          button.textContent?.trim().startsWith("Start chatting"),
        ),
      ).toBe(false);
      await clickButton(container, "Continue");
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0]).toEqual([
        { workspaceId: "preview-workspace", agentSetup: "pr-reviewer" },
      ]);
      expect(createOrganizationApiKey).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("Skip on the first agent question goes on to the model step, then the new workspace's New session", async () => {
    const onComplete = mock((_destination?: unknown) => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={setupClient as never}
            previewState="required"
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            activeName="Northwind Research"
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For engineering"))!
          .click(),
      );
      await flush();
      await pickFirstAgent(container, null);
      expect(onComplete).not.toHaveBeenCalled();
      // Nothing follows the model step now, so it starts chatting.
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (button) => button.textContent?.trim() === "Continue",
        ),
      ).toBe(false);
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim().startsWith("Start chatting"))!
          .click(),
      );
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0]).toEqual([{ workspaceId: "preview-workspace" }]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the picked job survives the model step's Back, and can be changed or skipped", async () => {
    const onComplete = mock((_destination?: unknown) => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={setupClient as never}
            previewState="required"
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            activeName="Northwind Research"
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For engineering"))!
          .click(),
      );
      await flush();
      await pickFirstAgent(container, "incident-responder");
      // Back from the model step asks the job again; nothing was finished.
      await clickButton(container, "Back");
      expect(onComplete).not.toHaveBeenCalled();
      await pickFirstAgent(container, "optimizer");
      await clickButton(container, "Continue");
      expect(onComplete.mock.calls).toEqual([
        [{ workspaceId: "preview-workspace", agentSetup: "optimizer" }],
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("Back from the cloud model step returns to the question and keeps the one organization", async () => {
    completeSelfServiceSetup.mockClear();
    const onComplete = mock((_destination?: unknown) => undefined);
    const createOrganizationApiKey = mock(async (_organizationId: string, _request: unknown) => ({
      apiKey: { id: "key-1", prefix: "ogk_setup12" },
      token: "ogk_setup12_secret-token-value",
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={{ ...setupClient, createOrganizationApiKey } as never}
            billingMode="stripe"
            activeName="Anna Berg"
            activeEmail="anna@example.test"
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For engineering"))!
          .click(),
      );
      await flush();
      await flush();
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(1);
      await pickFirstAgent(container, null);
      expect(container.textContent).toContain("Choose how to power your chats");
      // The person is told what their organization is called and that it can change.
      expect(container.textContent).toContain(
        "Your organization is called Anna Berg. You can rename it any time in Organization settings.",
      );
      await clickButton(container, "Back");
      // Back from the model step asks the job again; Back from there asks the use case.
      expect(container.querySelector("h1")!.textContent).toBe("What should your first agent do?");
      await clickButton(container, "Back");
      expect(container.querySelector("h1")!.textContent).toBe("How will you use Opengeni?");
      // Choosing the developer path now skips its name form: the organization exists.
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("Opengeni inside your product"))!
          .click(),
      );
      await flush();
      expect(container.querySelector("#organization-onboarding-name")).toBeNull();
      expect(container.textContent).toContain("Choose how to power your chats");
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(1);
      // The changed answer is the one remembered: the new chat leads with the
      // product suggestions, and a reload resumes the developer path.
      const created = (await completeSelfServiceSetup.mock.results[0]!.value) as {
        organizationId: string;
      };
      expect(signupStarterSet("anna@example.test", created.organizationId)).toBe("product");
      // The server keeps the changed answer, so other devices follow it too,
      // and this tab's pre-organization storage holds nothing that would
      // skip the question for the next sign-up after a sign-out.
      expect(changeSignupUseCase).toHaveBeenLastCalledWith({
        organizationId: created.organizationId,
        useCase: "embed",
      });
      expect(window.sessionStorage.getItem("opengeni.onboardingUseCase.v1")).toBeNull();
      expect(pendingDeveloperSetupFor("anna@example.test")?.organizationId).toBe(
        created.organizationId,
      );
      await clickButton(container, "Back");
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For engineering"))!
          .click(),
      );
      await flush();
      expect(signupStarterSet("anna@example.test", created.organizationId)).toBe("general");
      expect(changeSignupUseCase).toHaveBeenLastCalledWith({
        organizationId: created.organizationId,
        useCase: "cloud",
      });
      expect(window.sessionStorage.getItem("opengeni.onboardingUseCase.v1")).toBeNull();
      expect(pendingDeveloperSetupFor("anna@example.test")).toBeNull();
      await clickButton(container, "Back");
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("Opengeni inside your product"))!
          .click(),
      );
      await flush();
      await clickButton(container, "Skip for now");
      await flush();
      expect(onComplete).not.toHaveBeenCalled();
      expect(container.querySelector("h1")!.textContent).toBe("Add AI agents to your product");
      expect(createOrganizationApiKey).toHaveBeenCalledTimes(1);
    } finally {
      // The answer and the developer path were remembered for a reload;
      // later tests start fresh.
      clearPendingDeveloperSetup();
      window.sessionStorage.clear();
      window.localStorage.removeItem("opengeni.signupUseCase.v1");
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("everyday help goes straight to the model step with an organization named after the person", async () => {
    completeSelfServiceSetup.mockClear();
    const onComplete = mock((_destination?: unknown) => undefined);
    const createOrganizationApiKey = mock(async () => {
      throw new Error("everyday help creates no key");
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={{ ...setupClient, createOrganizationApiKey } as never}
            billingMode="stripe"
            activeName="Anna Berg"
            activeEmail="anna@example.test"
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For everything else"))!
          .click(),
      );
      await flush();
      await flush();
      expect(container.querySelector("#organization-onboarding-name")).toBeNull();
      expect(completeSelfServiceSetup).toHaveBeenCalledTimes(1);
      // The organization keeps the answer as itself.
      expect(
        (completeSelfServiceSetup.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0],
      ).toMatchObject({ organizationName: "Anna Berg", useCase: "everyday" });
      expect(container.textContent).toContain("Choose how to power your chats");
      expect(providerRow(container, "Opengeni credits")).not.toBeNull();
      expect(providerRow(container, "Use your own provider account")).not.toBeNull();
      await clickButton(container, "Skip for now");
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(createOrganizationApiKey).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("For everything else turns the simplified interface on in this browser, and keeps the product link", async () => {
    window.localStorage.removeItem("opengeni.simplifiedInterface");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SimplifiedInterfaceProvider>
            <OrganizationOnboardingPanel
              client={setupClient as never}
              billingMode="stripe"
              activeName="Anna Berg"
              activeEmail="anna@example.test"
              onComplete={() => undefined}
            />
          </SimplifiedInterfaceProvider>,
        ),
      );
      await flush();
      expect(container.textContent).toContain("Opengeni inside your product");
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("For everything else"))!
          .click(),
      );
      await flush();
      expect(window.localStorage.getItem("opengeni.simplifiedInterface")).toBe("on");
    } finally {
      window.localStorage.removeItem("opengeni.simplifiedInterface");
      window.localStorage.removeItem("opengeni.signupUseCase.v1");
      window.sessionStorage.clear();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("adding agents to a product creates one setup key and readies a setup chat without it in history", async () => {
    const token = "ogk_setup12_secret-token-value";
    const onComplete = mock((_destination?: unknown) => undefined);
    const createOrganizationApiKey = mock(async (_organizationId: string, _request: unknown) => ({
      apiKey: { id: "key-1", prefix: "ogk_setup12" },
      token,
    }));
    const createWorkspace = mock(async (_request: unknown) => ({ id: "setup-workspace" }));
    const createVault = mock(async (_request: unknown) => ({ id: "vault-private" }));
    const createItem = mock(async (_vaultId: string, _request: unknown) => ({ id: "item-1" }));
    const vaults = mock((_workspaceId: string) => ({
      listVaults: async () => [],
      createVault,
      createItem,
    }));
    const saveNewSessionDraft = mock(
      async (_workspaceId: string, _request: Record<string, unknown>) => undefined,
    );
    const writeText = mock(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={
              {
                ...setupClient,
                createOrganizationApiKey,
                createWorkspace,
                vaults,
                getNewSessionDraft: async () => emptyNewSessionDraft,
                saveNewSessionDraft,
              } as never
            }
            previewState="required"
            billingMode="stripe"
            startingCredits={{
              balance: { balanceMicros: 10_000_000, currency: "usd" },
              model: { id: "credits-model", label: "Credits Model", reasoningEffort: "none" },
            }}
            onComplete={onComplete}
          />,
        ),
      );
      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent?.includes("Opengeni inside your product"))!
          .click(),
      );
      expect(createOrganizationApiKey).not.toHaveBeenCalled();
      await enter(container.querySelector("#organization-onboarding-name")!, "Northwind");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(container.querySelector("h1")!.textContent).toBe("You got $10 in free credits");
      expect(createOrganizationApiKey).not.toHaveBeenCalled();
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Continue")!
          .click(),
      );
      await flush();
      expect(onComplete).not.toHaveBeenCalled();
      expect(container.querySelector("h1")!.textContent).toBe("Add AI agents to your product");
      expect(createOrganizationApiKey).toHaveBeenCalledTimes(1);
      expect(createOrganizationApiKey.mock.calls[0]).toEqual([
        "preview-organization",
        {
          name: "Setup (full access)",
          description:
            "Created at signup so an agent can set up Opengeni in your product end to end.",
          access: "full",
          expiresAt: expect.any(String),
        },
      ]);
      // The signup key lasts 30 days, not the preset's 24-hour default.
      const keyLifetimeMs =
        Date.parse(
          (createOrganizationApiKey.mock.calls[0]![1] as { expiresAt: string }).expiresAt,
        ) - Date.now();
      expect(keyLifetimeMs).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
      expect(keyLifetimeMs).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
      expect(container.textContent).toContain("expires in 30 days");
      // Shown once, in its own copy step; the prompt never carries it.
      expect(container.querySelector("[data-slot=developer-setup-key]")!.textContent).toBe(token);
      expect(container.textContent).toContain("1. Copy your key");
      expect(container.querySelector("pre")!.textContent).not.toContain(token);
      expect(container.querySelector("pre")!.textContent).toContain(
        "server-only .env as OPENGENI_API_KEY",
      );

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Copy key")!
          .click(),
      );
      await flush();
      expect(writeText.mock.calls).toEqual([[token]]);
      expect(container.textContent).toContain("Key copied");

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Copy prompt")!
          .click(),
      );
      await flush();
      expect(writeText).toHaveBeenCalledTimes(2);
      const prompt = writeText.mock.calls[1]![0];
      expect(prompt).not.toContain(token);
      expect(prompt).toContain("server-only .env as OPENGENI_API_KEY");
      expect(prompt).toContain("claude plugin install opengeni@opengeni");

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.includes("Let Opengeni implement it"))!
          .click(),
      );
      await flush();
      expect(createWorkspace.mock.calls).toEqual([
        [{ accountId: "preview-organization", name: "Opengeni setup" }],
      ]);
      expect(vaults.mock.calls[0]![0]).toBe("setup-workspace");
      expect(createVault.mock.calls).toEqual([[{ name: "Private", ownerKind: "user" }]]);
      expect(createItem.mock.calls[0]![0]).toBe("vault-private");
      expect(createItem.mock.calls[0]![1]).toEqual({
        type: "api_key",
        name: "Opengeni setup API key",
        fields: [{ name: "value", value: token }],
      });
      // No chat starts yet: its new-chat page opens with the message ready to
      // send, so this works before any model or credits exist.
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(1);
      const [draftWorkspaceId, draft] = saveNewSessionDraft.mock.calls[0]! as [
        string,
        {
          text: string;
          expectedRevision: number;
          options: { agent?: { instructions?: string } };
        },
      ];
      expect(draftWorkspaceId).toBe("setup-workspace");
      expect(draft.text).toBe("I want to add AI agents to my product. Help me set it up.");
      expect(draft.expectedRevision).toBe(emptyNewSessionDraft.revision);
      const context = String(draft.options.agent?.instructions);
      expect(context).toContain("I chose to let Opengeni implement it.");
      expect(context).toContain("Organization: Northwind (ID preview-organization)");
      expect(context).toContain("builtin:opengeni-client");
      expect(context).toContain("{{secret:Opengeni setup API key}}");
      expect(context).toContain("GitHub");
      // The key is in the vault, never in model-visible history.
      expect(JSON.stringify(draft)).not.toContain(token);
      expect(onComplete.mock.calls).toEqual([[{ workspaceId: "setup-workspace" }]]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("a coupon code redeems its full amount in a new tab and celebrates it in place", async () => {
    const onComplete = mock(() => undefined);
    let rejectSave!: (reason: Error) => void;
    const saveNewSessionDraft = mock(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    const creditSelectionClient = {
      getWorkspaceModelCatalog: mock(async () => ({
        models: [
          {
            ...baseModel,
            id: "covered-model",
            label: "Covered model",
            cost: "credits",
            creditFunding: "promotional",
          },
        ],
        defaultSelection: { model: "covered-model", reasoningEffort: "low", source: "credits" },
      })),
      getNewSessionDraft: mock(async () => ({
        revision: 1,
        text: "",
        resources: [],
        tools: [],
        toolsProvided: false,
        options: {},
      })),
      saveNewSessionDraft,
    };
    const createBillingCheckout = mock(async (_request: Record<string, unknown>) => ({
      checkoutSessionId: "cs_test_coupon",
      url: "https://checkout.stripe.test/c/pay/cs_test_coupon",
      amountUsd: 100,
    }));
    const getBillingCheckout = mock(async () => ({
      checkoutSessionId: "cs_test_coupon",
      status: "complete" as const,
      credit: { state: "granted" as const, amountMicros: 100_000_000, currency: "usd", free: true },
      balance: {
        accountId: "preview-organization",
        balanceMicros: 110_000_000,
        currency: "usd",
        updatedAt: "2026-10-02T00:00:00.000Z",
      },
    }));
    const tab = {
      opener: {},
      location: { href: "" },
      close: mock(() => undefined),
      document: { title: "", body: { style: { cssText: "" }, textContent: "" } },
    };
    const open = mock(() => tab);
    const originalOpen = window.open;
    window.open = open as unknown as typeof window.open;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={
              {
                ...setupClient,
                ...creditSelectionClient,
                createBillingCheckout,
                getBillingCheckout,
              } as never
            }
            previewState="required"
            billingMode="stripe"
            initialUseCase="cloud"
            startingCredits={{
              balance: { balanceMicros: 10_000_000, currency: "usd" },
              model: { id: "credits-model", label: "Credits Model", reasoningEffort: "none" },
            }}
            activeName="Northwind"
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      await pickFirstAgent(container, "pr-reviewer");
      expect(container.querySelector("h1")!.textContent).toBe("You got $10 in free credits");
      expect(container.querySelector("[data-slot=credits-prize]")).not.toBeNull();
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.includes("Have a code?"))!
          .click(),
      );
      await enter(
        container.querySelector<HTMLInputElement>("input[placeholder='Enter your code']")!,
        "launch100",
      );
      await act(async () =>
        container
          .querySelector<HTMLInputElement>("input[placeholder='Enter your code']")!
          .closest("form")!
          .requestSubmit(),
      );
      await flush();
      await flush();
      // The tab opened inside the click; checkout carries the code, not an amount.
      expect(open).toHaveBeenCalledTimes(1);
      expect(createBillingCheckout.mock.calls[0]![0]).toMatchObject({
        accountId: "preview-organization",
        promotionCode: "launch100",
      });
      expect(createBillingCheckout.mock.calls[0]![0]).not.toHaveProperty("amountUsd");
      expect(tab.location.href).toBe("https://checkout.stripe.test/c/pay/cs_test_coupon");
      expect(getBillingCheckout).toHaveBeenCalledWith("cs_test_coupon", {
        accountId: "preview-organization",
      });
      expect(container.querySelector("h1")!.textContent).toBe("You got $100 in free credits");
      expect(container.textContent).toContain("Your balance is now $110");
      expect(container.textContent).toContain("Coupon redeemed");
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(1);
      const start = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Continue",
      )!;
      expect(start.disabled).toBe(true);
      await act(async () => start.click());
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => rejectSave(new Error("Temporary save failure")));
      expect(start.disabled).toBe(true);
      expect(container.textContent).toContain("Your credits are ready");
      saveNewSessionDraft.mockImplementation(async () => undefined);
      await clickButton(container, "Try again");
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(2);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0]).toEqual([
        { workspaceId: "preview-workspace", agentSetup: "pr-reviewer" },
      ] as never);
    } finally {
      window.open = originalOpen;
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("returning to the setup step reuses a live setup key and replaces it only when asked", async () => {
    const createOrganizationApiKey = mock(async (_organizationId: string, _request: unknown) => ({
      apiKey: { id: "key-2", prefix: "ogk_new4567" },
      token: "ogk_new4567_secret",
    }));
    const listOrganizationApiKeys = mock(async (_organizationId: string) => [
      {
        id: "key-1",
        name: "Setup (full access)",
        prefix: "ogk_old1234",
        revokedAt: null,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      { id: "key-x", name: "Production", prefix: "ogk_prod999", revokedAt: null, expiresAt: null },
    ]);
    const deleteOrganizationApiKey = mock(async (_organizationId: string, id: string) => ({ id }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={
              {
                ...setupClient,
                createOrganizationApiKey,
                listOrganizationApiKeys,
                deleteOrganizationApiKey,
                getNewSessionDraft: async () => emptyNewSessionDraft,
              } as never
            }
            previewState="required"
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            initialUseCase="embed"
            onComplete={() => undefined}
          />,
        ),
      );
      await enter(container.querySelector("#organization-onboarding-name")!, "Northwind");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Continue")!
          .click(),
      );
      await flush();
      expect(listOrganizationApiKeys).toHaveBeenCalledTimes(1);
      expect(createOrganizationApiKey).not.toHaveBeenCalled();
      expect(container.textContent).toContain("You already created a setup key (ogk_old1234…)");
      expect(container.querySelector("[data-slot=developer-setup-key]")).toBeNull();
      expect(container.textContent).toContain("replace the key above first");

      await clickButton(container, "Replace it with a new key");
      await flush();
      expect(deleteOrganizationApiKey.mock.calls).toEqual([["preview-organization", "key-1"]]);
      expect(createOrganizationApiKey).toHaveBeenCalledTimes(1);
      expect(container.querySelector("[data-slot=developer-setup-key]")!.textContent).toBe(
        "ogk_new4567_secret",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a setup chat that couldn't be readied retries without a second workspace or key", async () => {
    const onComplete = mock((_destination?: unknown) => undefined);
    const createOrganizationApiKey = mock(async () => ({
      apiKey: { id: "key-1", prefix: "ogk_retry123" },
      token: "ogk_retry123_secret",
    }));
    const createWorkspace = mock(async () => ({ id: "setup-workspace" }));
    const createItem = mock(async () => {
      throw new Error("vaults unavailable");
    });
    const vaults = mock((_workspaceId: string) => ({
      listVaults: async () => [
        { id: "vault-private", ownerKind: "user", isDefault: true, canWrite: true },
      ],
      createVault: async () => ({ id: "unused" }),
      createItem,
    }));
    let draftAttempts = 0;
    const saveNewSessionDraft = mock(
      async (_workspaceId: string, _request: Record<string, unknown>) => {
        draftAttempts += 1;
        if (draftAttempts === 1) throw new Error("temporarily unavailable");
      },
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={
              {
                ...setupClient,
                createOrganizationApiKey,
                createWorkspace,
                vaults,
                getNewSessionDraft: async () => emptyNewSessionDraft,
                saveNewSessionDraft,
              } as never
            }
            previewState="required"
            includedModel={{ id: "free-model", label: "Free Model", free: true }}
            initialUseCase="embed"
            onComplete={onComplete}
          />,
        ),
      );
      await enter(container.querySelector("#organization-onboarding-name")!, "Northwind");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Continue")!
          .click(),
      );
      await flush();
      const implement = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
          button.textContent?.includes("Let Opengeni implement it"),
        )!;
      await act(async () => implement().click());
      await flush();
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => implement().click());
      await flush();
      expect(createOrganizationApiKey).toHaveBeenCalledTimes(1);
      expect(createWorkspace).toHaveBeenCalledTimes(1);
      expect(createItem).toHaveBeenCalledTimes(1);
      expect(saveNewSessionDraft).toHaveBeenCalledTimes(2);
      const second = saveNewSessionDraft.mock.calls[1]![1] as {
        options: { agent?: { instructions?: string } };
      };
      // Without the saved key the chat says so instead of claiming one.
      expect(String(second.options.agent?.instructions)).toContain(
        "No API key is attached to this chat.",
      );
      expect(onComplete.mock.calls).toEqual([[{ workspaceId: "setup-workspace" }]]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an organization-setup status failure offers Retry instead of spinning forever", async () => {
    onboardingStatus.mockImplementationOnce(async () => {
      throw new Error("Service unavailable");
    });
    const onComplete = mock(() => undefined);
    const onSignOut = mock(async () => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            activeEmail="ada@example.test"
            onSignOut={onSignOut}
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      expect(container.textContent).toContain("We couldn't load your account setup");
      expect(container.textContent).toContain("Service unavailable");
      expect(container.textContent).toContain("Signed in as ada@example.test");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Retry")!
          .click(),
      );
      await flush();
      expect(container.textContent).toContain("How will you use Opengeni?");
      expect(container.textContent).toContain("Signed in as ada@example.test");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Sign out or use another account")!
          .click(),
      );
      await flush();
      expect(onSignOut).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("sign in offers account creation without revealing whether an email exists", async () => {
    const submitted = mock(async () => {
      throw new TestAuthApiError(401, "INVALID_EMAIL_OR_PASSWORD", null, "Invalid");
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ManagedAuthPanel onSubmit={submitted} />));
      expect(container.textContent).toContain("New here?");
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await enter(container.querySelector("#managed-auth-password")!, "password1234");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(container.textContent).toContain("Email or password is incorrect.");
      expect(container.textContent).not.toContain("No account");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Create an account")!
          .click(),
      );
      expect(container.querySelector("#managed-auth-name")).not.toBeNull();
      expect(container.querySelector('button[type="submit"]')!.textContent?.trim()).toBe(
        "Create account",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the page query opens Sign up for marketing links and the resend form for expired links", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ManagedAuthPanel
            search="?mode=signup&utm_source=opengeni.ai&utm_medium=website&utm_campaign=hero"
            onSubmit={async () => undefined}
          />,
        ),
      );
      expect(container.querySelector("#managed-auth-name")).not.toBeNull();
      expect(container.querySelector('button[type="submit"]')!.textContent?.trim()).toBe(
        "Create account",
      );
      await act(async () => root.unmount());
      const next = createRoot(container);
      await act(async () =>
        next.render(
          <ManagedAuthPanel search="?error=INVALID_TOKEN" onSubmit={async () => undefined} />,
        ),
      );
      expect(container.textContent).toContain("That verification link is no longer valid");
      expect(container.querySelector("#managed-auth-password")).toBeNull();
      await act(async () => next.unmount());
    } finally {
      container.remove();
    }
  });

  test("an expired verification link offers a new link instead of a generic error", async () => {
    resendVerification.mockClear();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ManagedAuthPanel verificationLinkError="expired" onSubmit={async () => undefined} />,
        ),
      );
      expect(container.textContent).toContain("Get a new verification link");
      expect(container.textContent).toContain("That verification link has expired");
      expect(container.querySelector("#managed-auth-password")).toBeNull();
      await enter(container.querySelector("#managed-auth-email")!, "ada@example.test");
      await act(async () => container.querySelector<HTMLFormElement>("form")!.requestSubmit());
      await flush();
      expect(resendVerification).toHaveBeenCalledWith({ email: "ada@example.test" });
      expect(container.textContent).toContain("If this email still needs verification");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Back to sign in")!
          .click(),
      );
      expect(container.querySelector("#managed-auth-password")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("terminal organization access shows a bounded unavailable state without a setup gate", async () => {
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel previewState="unavailable" onComplete={onComplete} />,
        ),
      );
      expect(container.textContent).toContain("Organization access unavailable");
      expect(container.textContent).toContain("Ask an organization administrator");
      expect(container.textContent).not.toContain("Create your organization");
      expect(container.querySelector("form")).toBeNull();
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("keeps multiple registered-user invitations explicit and accepts only the chosen one", async () => {
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    const firstOrganizationId = crypto.randomUUID();
    const secondOrganizationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const acceptOrganizationInvitation = mock(async () => ({ status: "complete" }));
    const client = {
      listOrganizationInvitations: mock(async () => ({
        invitations: [
          {
            id: firstId,
            organizationId: firstOrganizationId,
            organizationName: "Northwind Research",
            targetEmail: "grace@example.test",
            targetName: "Grace",
            initialWorkspaceIds: [],
            role: "member" as const,
            status: "pending" as const,
            revision: 2,
            expiresAt: now,
            acceptedMembershipId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: secondId,
            organizationId: secondOrganizationId,
            organizationName: "Contoso Engineering",
            targetEmail: "grace@example.test",
            targetName: "Grace",
            initialWorkspaceIds: [],
            role: "admin" as const,
            status: "pending" as const,
            revision: 4,
            expiresAt: now,
            acceptedMembershipId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        nextCursor: null,
      })),
      acceptOrganizationInvitation,
    };
    const onComplete = mock(() => undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={client as never}
            previewState="invitation_pending"
            onComplete={onComplete}
          />,
        ),
      );
      await flush();
      expect(container.textContent).toContain("Northwind Research");
      expect(container.textContent).toContain("Contoso Engineering");
      expect(container.textContent).not.toContain(firstOrganizationId.slice(0, 8));
      expect(container.textContent).not.toContain(secondOrganizationId.slice(0, 8));
      const joinButtons = Array.from(container.querySelectorAll("button")).filter(
        (button) => button.textContent?.trim() === "Join organization",
      );
      expect(joinButtons).toHaveLength(2);
      await act(async () => joinButtons[1]!.click());
      await flush();
      expect(acceptOrganizationInvitation).toHaveBeenCalledTimes(1);
      expect(acceptOrganizationInvitation).toHaveBeenCalledWith(secondId, {
        expectedRevision: 4,
        operationId: expect.any(String),
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("focuses the exact continued invitation across every page before the onboarding gate", async () => {
    sessionStorage.clear();
    const exactId = crypto.randomUUID();
    const exactOrganizationId = crypto.randomUUID();
    const unrelatedOrganizationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const exactInvitation = {
      id: exactId,
      organizationId: exactOrganizationId,
      organizationName: "Northwind Research",
      targetEmail: "grace@example.test",
      targetName: "Grace",
      initialWorkspaceIds: [],
      role: "member" as const,
      status: "pending" as const,
      revision: 2,
      expiresAt: "2026-09-08T00:00:00.000Z",
      acceptedMembershipId: null,
      createdAt: now,
      updatedAt: now,
    };
    const listOrganizationInvitations = mock(
      async (options: { cursor?: string; limit?: number }) =>
        options.cursor
          ? { invitations: [exactInvitation], nextCursor: null }
          : {
              invitations: [
                {
                  ...exactInvitation,
                  id: crypto.randomUUID(),
                  organizationId: unrelatedOrganizationId,
                  organizationName: "Contoso Engineering",
                },
              ],
              nextCursor: "page-2",
            },
    );
    const client = {
      listOrganizationInvitations,
      acceptOrganizationInvitation: mock(async () => ({ status: "complete" as const })),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={client as never}
            previewState="required"
            activeEmail="grace@example.test"
            invitation={{
              organizationId: exactOrganizationId,
              organizationName: exactInvitation.organizationName,
              targetEmail: exactInvitation.targetEmail,
              expiresAt: exactInvitation.expiresAt,
              createdAt: Date.parse("2026-09-01T12:00:00.000Z"),
            }}
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      expect(listOrganizationInvitations.mock.calls).toEqual([
        [{ limit: 100 }],
        [{ cursor: "page-2", limit: 100 }],
      ]);
      expect(container.textContent).toContain("Join Northwind Research");
      expect(container.textContent).not.toContain("Contoso Engineering");
      expect(
        Array.from(container.querySelectorAll("button")).filter(
          (button) => button.textContent?.trim() === "Join organization",
        ),
      ).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      sessionStorage.clear();
    }
  });

  test("keeps unrelated invitations hidden while a no-workspace user switches accounts", async () => {
    sessionStorage.clear();
    const onUseInvitedAccount = mock(() => undefined);
    const targetOrganizationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const client = {
      listOrganizationInvitations: mock(async () => ({
        invitations: [
          {
            id: crypto.randomUUID(),
            organizationId: crypto.randomUUID(),
            organizationName: "Unrelated Organization",
            targetEmail: "other@example.test",
            targetName: null,
            initialWorkspaceIds: [],
            role: "member" as const,
            status: "pending" as const,
            revision: 1,
            expiresAt: "2026-09-08T00:00:00.000Z",
            acceptedMembershipId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        nextCursor: null,
      })),
      acceptOrganizationInvitation: mock(async () => ({ status: "complete" as const })),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <OrganizationOnboardingPanel
            client={client as never}
            previewState="required"
            activeEmail="other@example.test"
            invitation={{
              organizationId: targetOrganizationId,
              organizationName: "Northwind Research",
              targetEmail: "grace@example.test",
              expiresAt: "2026-09-08T00:00:00.000Z",
              createdAt: Date.parse("2026-09-01T12:00:00.000Z"),
            }}
            onUseInvitedAccount={onUseInvitedAccount}
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      expect(container.textContent).toContain("This invitation is for grace@example.test");
      expect(container.textContent).toContain("You're signed in as other@example.test");
      expect(container.textContent).not.toContain("Unrelated Organization");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Switch account")!
          .click(),
      );
      expect(onUseInvitedAccount).toHaveBeenCalledWith("grace@example.test");
      expect(
        sessionStorage.getItem("opengeni:organization-invitation-continuation:v1"),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      sessionStorage.clear();
    }
  });

  test("invited-user setup requires confirmation and creates no implicit sign-in UI", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<SetupAccountRoute token="setup-token" />));
      await flush();
      expect(container.textContent).toContain("Join Test Organization");
      expect(container.textContent).toContain("create an account to accept this invitation");
      expect(container.textContent).toContain("This invitation is for invitee@example.test");
      expect(container.textContent).toContain("you don't need to enter the email again");
      const existingAccountLink = Array.from(container.querySelectorAll("a")).find(
        (link) => link.textContent?.trim() === "Sign in as invitee@example.test",
      )!;
      await act(async () => existingAccountLink.click());
      expect(sessionStorage.getItem("opengeni:organization-invitation-continuation:v1")).toContain(
        "Test Organization",
      );
      await enter(container.querySelector("#setup-account-name")!, "Grace Hopper");
      await enter(container.querySelector("#setup-account-password")!, "password1234");
      await enter(container.querySelector("#setup-account-confirm")!, "password1234");
      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Create account and join")!
          .click(),
      );
      await flush();
      expect(completeSetup).toHaveBeenCalledTimes(1);
      expect(completeSetup.mock.calls[0]?.[0]).toMatchObject({
        token: "setup-token",
        name: "Grace Hopper",
        password: "password1234",
      });
      expect(container.textContent).toContain("Account ready");
      expect(container.textContent).toContain("Sign in");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      sessionStorage.clear();
    }
  });

  test("lets the invited signed-in account accept directly without account creation", async () => {
    const invitationId = crypto.randomUUID();
    const otherInvitationId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const otherWorkspaceId = crypto.randomUUID();
    const now = new Date().toISOString();
    previewSetup.mockImplementationOnce(async () => ({
      state: "pending",
      organizationId: "00000000-0000-4000-8000-000000000001",
      organizationName: "Test Organization",
      targetEmail: "invitee@example.test",
      targetName: "Grace Hopper",
      organizationRole: "member",
      sharedWorkspaceAccess: [{ workspaceId, workspaceName: "Expected workspace", role: "member" }],
      expiresAt: now,
    }));
    currentAuthSession = {
      session: { id: "session-1", userId: "user-1", expiresAt: now },
      user: {
        id: "user-1",
        name: "Grace Hopper",
        email: "INVITEE@example.test",
        emailVerified: true,
      },
    };
    listSetupInvitations.mockImplementationOnce(async () => ({
      invitations: [
        {
          id: otherInvitationId,
          organizationId: "00000000-0000-4000-8000-000000000001",
          organizationName: "Test Organization",
          targetEmail: "invitee@example.test",
          targetName: "Grace Hopper",
          initialWorkspaceIds: [otherWorkspaceId],
          role: "admin" as const,
          status: "pending" as const,
          revision: 3,
          expiresAt: now,
          acceptedMembershipId: null,
          createdAt: now,
          updatedAt: now,
          delivery: null,
        },
        {
          id: invitationId,
          organizationId: "00000000-0000-4000-8000-000000000001",
          organizationName: "Test Organization",
          targetEmail: "invitee@example.test",
          targetName: "Grace Hopper",
          initialWorkspaceIds: [workspaceId],
          role: "member" as const,
          status: "pending" as const,
          revision: 7,
          expiresAt: now,
          acceptedMembershipId: null,
          createdAt: now,
          updatedAt: now,
          delivery: null,
        },
      ],
      nextCursor: null,
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<SetupAccountRoute token="signed-in-token" />));
      await flush();
      await flush();
      expect(container.textContent).toContain("Signed in as INVITEE@example.test");
      expect(container.textContent).toContain("No new account or password is needed");
      expect(container.querySelector("#setup-account-password")).toBeNull();
      const acceptButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Accept and join",
      )!;
      await act(async () => acceptButton.click());
      await flush();
      expect(acceptSetupInvitation).toHaveBeenCalledWith(invitationId, {
        expectedRevision: 7,
        operationId: expect.any(String),
      });
      expect(completeSetup).not.toHaveBeenCalledWith(
        expect.objectContaining({ token: "signed-in-token" }),
      );
      expect(container.textContent).toContain("Invitation accepted");
      expect(container.textContent).toContain("Open Opengeni");
    } finally {
      currentAuthSession = null;
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("keeps setup credentials absent across loading, failure, and every terminal preview", async () => {
    let resolveLoading!: (preview: OrganizationUserSetupPreview) => void;
    previewSetup.mockImplementationOnce(
      () =>
        new Promise<OrganizationUserSetupPreview>((resolve) => {
          resolveLoading = resolve;
        }),
    );
    const loadingContainer = document.createElement("div");
    document.body.appendChild(loadingContainer);
    const loadingRoot = createRoot(loadingContainer);
    try {
      await act(async () => loadingRoot.render(<SetupAccountRoute token="loading-token" />));
      expect(loadingContainer.textContent).toContain("Checking this invitation");
      expect(loadingContainer.querySelector("form")).toBeNull();
      expect(loadingContainer.querySelector("#setup-account-password")).toBeNull();
      await act(async () =>
        resolveLoading({
          state: "unavailable",
        }),
      );
      await flush();
    } finally {
      await act(async () => loadingRoot.unmount());
      loadingContainer.remove();
    }

    previewSetup.mockImplementationOnce(async () => {
      throw new Error("preview offline");
    });
    const failedContainer = document.createElement("div");
    document.body.appendChild(failedContainer);
    const failedRoot = createRoot(failedContainer);
    try {
      await act(async () => failedRoot.render(<SetupAccountRoute token="failed-token" />));
      await flush();
      expect(failedContainer.textContent).toContain("We couldn't check this invitation");
      expect(failedContainer.querySelector("form")).toBeNull();
      expect(failedContainer.querySelector("#setup-account-password")).toBeNull();
    } finally {
      await act(async () => failedRoot.unmount());
      failedContainer.remove();
    }

    for (const [state, title] of [
      ["unavailable", "This setup link is unavailable"],
      ["expired", "This setup link has expired"],
      ["revoked", "This invitation was revoked"],
      ["completed", "This account is already set up"],
    ] as const) {
      previewSetup.mockImplementationOnce(async () => ({ state }));
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => root.render(<SetupAccountRoute token={`${state}-token`} />));
        await flush();
        expect(container.textContent).toContain(title);
        expect(container.querySelector("form")).toBeNull();
        expect(container.querySelector("#setup-account-name")).toBeNull();
        expect(container.querySelector("#setup-account-password")).toBeNull();
        expect(container.querySelector("#setup-account-confirm")).toBeNull();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  });

  test("accepts one canonical fragment or compatibility query bearer and scrubs every URL token", () => {
    expect(
      setupAccountTokenFromUrl(
        `https://opengeni.test/setup-account?preview=1#token=${VALID_FRAGMENT_SETUP_TOKEN}&tab=invite`,
      ),
    ).toEqual({
      token: VALID_FRAGMENT_SETUP_TOKEN,
      scrubbedPath: "/setup-account?preview=1#tab=invite",
    });
    expect(
      setupAccountTokenFromUrl(
        `https://opengeni.test/setup-account?token=${VALID_QUERY_SETUP_TOKEN}&preview=1`,
      ),
    ).toEqual({ token: VALID_QUERY_SETUP_TOKEN, scrubbedPath: "/setup-account?preview=1" });
    expect(
      setupAccountTokenFromUrl(
        `https://opengeni.test/setup-account?token=${VALID_QUERY_SETUP_TOKEN}#token=${VALID_FRAGMENT_SETUP_TOKEN}`,
      ),
    ).toEqual({ token: null, scrubbedPath: "/setup-account" });
    expect(
      setupAccountTokenFromUrl(
        `https://opengeni.test/setup-account?token=${VALID_QUERY_SETUP_TOKEN}&token=${VALID_QUERY_SETUP_TOKEN}`,
      ),
    ).toEqual({ token: null, scrubbedPath: "/setup-account" });
    expect(setupAccountTokenFromUrl("https://opengeni.test/setup-account?token=logged")).toEqual({
      token: null,
      scrubbedPath: "/setup-account",
    });
    expect(
      setupAccountTokenFromUrl(`https://opengeni.test/setup-account#token=${"x".repeat(2_049)}`),
    ).toEqual({ token: null, scrubbedPath: "/setup-account" });
  });

  test("takes the early bootstrap bearer exactly once and revalidates its canonical shape", () => {
    Object.defineProperty(window, "__OPENGENI_SETUP_ACCOUNT_TOKEN__", {
      configurable: true,
      value: VALID_QUERY_SETUP_TOKEN,
    });
    expect(takeBootstrappedSetupAccountToken(window)).toBe(VALID_QUERY_SETUP_TOKEN);
    expect(takeBootstrappedSetupAccountToken(window)).toBeNull();
    Object.defineProperty(window, "__OPENGENI_SETUP_ACCOUNT_TOKEN__", {
      configurable: true,
      value: "malformed",
    });
    expect(takeBootstrappedSetupAccountToken(window)).toBeNull();
    expect("__OPENGENI_SETUP_ACCOUNT_TOKEN__" in window).toBe(false);
  });

  test("keeps the scrubbed fragment bearer across the lazy-route history remount only until preview settles", async () => {
    const previewCallCount = previewSetup.mock.calls.length;
    let resolveSecondPreview!: (preview: OrganizationUserSetupPreview) => void;
    previewSetup.mockImplementationOnce(
      () => new Promise<OrganizationUserSetupPreview>(() => undefined),
    );
    previewSetup.mockImplementationOnce(
      () =>
        new Promise<OrganizationUserSetupPreview>((resolve) => {
          resolveSecondPreview = resolve;
        }),
    );
    window.history.replaceState(null, "", "/setup-account");
    window.location.hash = `token=${VALID_FRAGMENT_SETUP_TOKEN}`;
    expect(window.location.hash).toBe(`#token=${VALID_FRAGMENT_SETUP_TOKEN}`);

    const firstContainer = document.createElement("div");
    document.body.appendChild(firstContainer);
    const firstRoot = createRoot(firstContainer);
    await act(async () => firstRoot.render(<SetupAccountRoute />));
    expect(window.location.href).not.toContain(VALID_FRAGMENT_SETUP_TOKEN);
    expect(firstContainer.textContent).toContain("Checking this invitation");
    await act(async () => firstRoot.unmount());
    firstContainer.remove();

    const secondContainer = document.createElement("div");
    document.body.appendChild(secondContainer);
    const secondRoot = createRoot(secondContainer);
    try {
      await act(async () => secondRoot.render(<SetupAccountRoute />));
      expect(secondContainer.textContent).toContain("Checking this invitation");
      expect(previewSetup.mock.calls.slice(-2).map(([request]) => request)).toEqual([
        { token: VALID_FRAGMENT_SETUP_TOKEN },
        { token: VALID_FRAGMENT_SETUP_TOKEN },
      ]);
      await act(async () =>
        resolveSecondPreview({
          state: "pending",
          organizationId: "00000000-0000-4000-8000-000000000001",
          organizationName: "Test Organization",
          targetEmail: "invitee@example.test",
          targetName: null,
          organizationRole: "member",
          sharedWorkspaceAccess: [],
          expiresAt: "2026-09-01T00:00:00.000Z",
        }),
      );
      await flush();
      expect(secondContainer.querySelector("#setup-account-password")).not.toBeNull();
      expect(secondContainer.textContent).not.toContain("This link is incomplete");
    } finally {
      await act(async () => secondRoot.unmount());
      secondContainer.remove();
    }

    const settledContainer = document.createElement("div");
    document.body.appendChild(settledContainer);
    const settledRoot = createRoot(settledContainer);
    try {
      await act(async () => settledRoot.render(<SetupAccountRoute />));
      expect(settledContainer.textContent).toContain("This link is incomplete");
      expect(previewSetup).toHaveBeenCalledTimes(previewCallCount + 2);
    } finally {
      await act(async () => settledRoot.unmount());
      settledContainer.remove();
    }
  });
});

describe("onboarding leads with Pro where plans are sold", () => {
  const M = 1_000_000;
  const catalogPlan = (
    key: string,
    label: string,
    price: number | null,
    credit: number,
    seats: number | null,
  ) => ({
    key,
    label,
    stripePriceId: price ? `price_${key}` : null,
    monthlyPriceMicros: price === null ? null : price * M,
    monthlyCreditMicros: credit * M,
    seatLimit: seats,
    freeCredit: key === "free",
    selfService: Boolean(price),
  });
  const catalog = {
    accountId: "organization-a",
    revision: 38,
    plans: [
      catalogPlan("free", "Free", 0, 10, 3),
      catalogPlan("pro", "Pro", 20, 100, 5),
      catalogPlan("max", "Max", 100, 500, 10),
      catalogPlan("enterprise", "Enterprise", null, 0, null),
    ],
    plan: null,
  };

  async function renderChoice(client: Record<string, unknown>, checkoutReturnPath?: string) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (path: string | undefined) =>
      act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={client as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            codexEnabled
            supergrokEnabled
            checkoutReturnPath={path}
            onComplete={() => undefined}
          />,
        ),
      );
    await render(checkoutReturnPath);
    await flush();
    return {
      container,
      rerender: render,
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  test("with a first agent picked, checkout returns to its guided setup, with the same return keys", async () => {
    const setupPath = (key: string) =>
      `/workspaces/personal-workspace/agents/setup?template=${key}`;
    const getWorkspaceModelCatalog = mock(async () => ({
      models: [],
      creditsSelection: { source: "credits", model: "gpt-6-luna", reasoningEffort: "xhigh" },
    }));
    const createSubscriptionCheckout = mock(async (_request: Record<string, unknown>) => {
      throw new Error("Stripe is unavailable in this test");
    });
    const { container, rerender, unmount } = await renderChoice(
      {
        getBillingSubscriptionPlans: mock(async () => catalog),
        createSubscriptionCheckout,
        getWorkspaceModelCatalog,
      },
      setupPath("optimizer"),
    );
    try {
      const page = window as unknown as { happyDOM: { setURL(url: string): void } };
      page.happyDOM.setURL("https://app.example.test/onboarding");
      await clickButton(container, "Get Pro");
      await flush();
      const first = createSubscriptionCheckout.mock.calls[0]![0];
      const success = new URL(String(first.successUrl));
      expect(success.pathname).toBe("/workspaces/personal-workspace/agents/setup");
      expect(success.searchParams.get("template")).toBe("optimizer");
      // The app confirms the plan from these keys on whatever page it returns to.
      expect(success.searchParams.get("checkoutReturn")).toBe("success");
      expect(success.searchParams.get("checkoutAccount")).toBe("organization-a");
      expect(success.searchParams.get("checkoutPlan")).toBe("pro");
      // Cancelled: the same setup, as Skip for now opens it (onboarding won't show
      // again once the organization exists), with no return keys or model.
      expect(String(first.cancelUrl)).toBe(
        "https://app.example.test/workspaces/personal-workspace/agents/setup?template=optimizer",
      );
      // The setup chat starts on the credits model the plan pays for, as New session would.
      expect(success.searchParams.get("model")).toBe("gpt-6-luna");
      expect(success.searchParams.get("effort")).toBe("xhigh");
      expect(success.searchParams.has("modelSource")).toBe(false);
      // Another job picked after Back is another checkout: never the old return.
      await rerender(setupPath("pr-reviewer"));
      await clickButton(container, "Get Pro");
      await flush();
      const second = createSubscriptionCheckout.mock.calls[1]![0];
      expect(new URL(String(second.successUrl)).searchParams.get("template")).toBe("pr-reviewer");
      expect(new URL(String(second.cancelUrl)).searchParams.get("template")).toBe("pr-reviewer");
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      // Skipped: New session, as before.
      await rerender(undefined);
      await clickButton(container, "Get Pro");
      await flush();
      const skipped = createSubscriptionCheckout.mock.calls[2]![0];
      expect(new URL(String(skipped.successUrl)).pathname).toBe(
        "/workspaces/personal-workspace/sessions",
      );
      expect(String(skipped.cancelUrl)).toBe("https://app.example.test/onboarding");
      expect(skipped.idempotencyKey).not.toBe(first.idempotencyKey);
    } finally {
      await unmount();
    }
  });

  test("with a first agent picked, a credit purchase returns to its guided setup", async () => {
    const createBillingCheckout = mock(async (_request: Record<string, unknown>) => {
      throw new Error("Stripe is unavailable in this test");
    });
    const { container, rerender, unmount } = await renderChoice(
      {
        getBillingSubscriptionPlans: mock(async () => {
          throw Object.assign(new Error("subscription plans are not enabled"), { status: 404 });
        }),
        createBillingCheckout,
        getWorkspaceModelCatalog: mock(async () => ({ models: [] })),
      },
      "/workspaces/personal-workspace/agents/setup?template=incident-responder",
    );
    try {
      const page = window as unknown as { happyDOM: { setURL(url: string): void } };
      page.happyDOM.setURL("https://app.example.test/onboarding");
      const buy = () =>
        act(async () =>
          Array.from(container.querySelectorAll("button"))
            .find((button) => button.textContent?.includes("in credits"))!
            .click(),
        );
      await buy();
      await flush();
      const request = createBillingCheckout.mock.calls[0]![0];
      expect(request).toMatchObject({ accountId: "organization-a", amountUsd: 25 });
      const success = String(request.successUrl);
      expect(success).toStartWith(
        "https://app.example.test/workspaces/personal-workspace/agents/setup?template=incident-responder&checkoutReturn=success&checkoutAccount=organization-a",
      );
      // No credits model in this catalog: the setup chat keeps its own choice.
      expect(new URL(success).searchParams.has("model")).toBe(false);
      // Stripe fills in the session; the app confirms the credits from it.
      expect(success).toEndWith("&checkoutSession={CHECKOUT_SESSION_ID}");
      expect(String(request.cancelUrl)).toBe(
        "https://app.example.test/workspaces/personal-workspace/agents/setup?template=incident-responder",
      );
      // Skipped: New session with the credits model, as before.
      await rerender(undefined);
      await buy();
      await flush();
      expect(String(createBillingCheckout.mock.calls[1]![0].successUrl)).toStartWith(
        "https://app.example.test/workspaces/personal-workspace/sessions",
      );
      expect(String(createBillingCheckout.mock.calls[1]![0].cancelUrl)).toBe(
        "https://app.example.test/onboarding",
      );
    } finally {
      await unmount();
    }
  });

  test("Pro is the primary action with its price and what it includes; top-up is not prompted", async () => {
    const getBillingSubscriptionPlans = mock(async () => catalog);
    const createSubscriptionCheckout = mock(async (_request: Record<string, unknown>) => {
      throw new Error("Stripe is unavailable in this test");
    });
    const { container, unmount } = await renderChoice({
      getBillingSubscriptionPlans,
      createSubscriptionCheckout,
      getWorkspaceModelCatalog: mock(async () => ({ models: [] })),
    });
    try {
      expect(getBillingSubscriptionPlans).toHaveBeenCalledWith({ accountId: "organization-a" });
      expect(container.querySelector("h1")!.textContent).toBe("Start with Pro");
      const offer = container.querySelector("[data-testid=onboarding-plan-offer]")!;
      expect(offer.textContent).toContain("$20");
      expect(offer.textContent).toContain("$100 credit every month");
      expect(offer.textContent).toContain("Your own AI subscriptions, no fee");
      expect(offer.textContent).toContain("5 seats");
      const getPro = Array.from(offer.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Get Pro",
      )!;
      expect(getPro.getAttribute("data-analytics-action")).toBe("upgrade_plan");
      // Buying credits is still one row away, but closed and after Pro.
      const credits = providerRow(container, "Opengeni credits")!;
      expect(credits).not.toBeNull();
      expect(
        getPro.compareDocumentPosition(credits) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        Array.from(container.querySelectorAll("button")).some((button) =>
          button.textContent?.includes("in credits"),
        ),
      ).toBe(false);
      expect(container.textContent).not.toContain("Opengeni credits are the simplest way to start");

      const page = window as unknown as { happyDOM: { setURL(url: string): void } };
      page.happyDOM.setURL("https://app.example.test/onboarding");
      await act(async () => getPro.click());
      await flush();
      expect(createSubscriptionCheckout).toHaveBeenCalledTimes(1);
      const first = createSubscriptionCheckout.mock.calls[0]![0];
      expect(first).toMatchObject({ accountId: "organization-a", planKey: "pro" });
      expect(String(first.successUrl)).toContain("/workspaces/personal-workspace/sessions");
      // The new-chat page confirms the plan once it is active; cancelling returns plainly.
      const success = new URL(String(first.successUrl)).searchParams;
      expect(success.get("checkoutReturn")).toBe("success");
      expect(success.get("checkoutAccount")).toBe("organization-a");
      expect(success.get("checkoutPlan")).toBe("pro");
      expect(String(first.cancelUrl)).not.toContain("checkout");
      // A retry of the same plan reuses its key; Max is its own checkout.
      await act(async () => getPro.click());
      await flush();
      expect(createSubscriptionCheckout.mock.calls[1]![0].idempotencyKey).toBe(
        first.idempotencyKey,
      );
      expect(createSubscriptionCheckout.mock.calls[1]![0].successUrl).toBe(first.successUrl);
      expect(createSubscriptionCheckout.mock.calls[1]![0].cancelUrl).toBe(first.cancelUrl);
      await clickButton(container, "Or Max for $100 / month");
      await flush();
      const max = createSubscriptionCheckout.mock.calls[2]![0];
      expect(max).toMatchObject({ planKey: "max" });
      expect(new URL(String(max.successUrl)).searchParams.get("checkoutPlan")).toBe("max");
      expect(max.idempotencyKey).not.toBe(first.idempotencyKey);
    } finally {
      await unmount();
    }
  });

  test("without subscription plans the step keeps opening credits", async () => {
    const { container, unmount } = await renderChoice({
      getBillingSubscriptionPlans: mock(async () => {
        throw Object.assign(new Error("subscription plans are not enabled"), { status: 404 });
      }),
    });
    try {
      expect(container.querySelector("[data-testid=onboarding-plan-offer]")).toBeNull();
      expect(container.querySelector("h1")!.textContent).toBe("Choose how to power your chats");
      expect(
        Array.from(container.querySelectorAll("button")).some((button) =>
          button.textContent?.includes("in credits"),
        ),
      ).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("a slow plan read shows the usual screen, and a late answer doesn't switch it", async () => {
    let answer: (value: typeof catalog) => void = () => undefined;
    const realSetTimeout = globalThis.setTimeout;
    const fallbacks: (() => void)[] = [];
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      if (ms === PLAN_OFFER_TIMEOUT_MS) {
        fallbacks.push(handler);
        return 0;
      }
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout;
    try {
      const { container, unmount } = await renderChoice({
        getBillingSubscriptionPlans: mock(
          () => new Promise<typeof catalog>((resolve) => (answer = resolve)),
        ),
      });
      try {
        expect(container.querySelector("h1")).toBeNull();
        await act(async () => fallbacks.forEach((fallback) => fallback()));
        await flush();
        expect(container.querySelector("h1")!.textContent).toBe("Choose how to power your chats");
        await act(async () => answer(catalog));
        await flush();
        expect(container.querySelector("[data-testid=onboarding-plan-offer]")).toBeNull();
      } finally {
        await unmount();
      }
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test("an organization that already has a paid plan is not offered one", async () => {
    const { container, unmount } = await renderChoice({
      getBillingSubscriptionPlans: mock(async () => ({
        ...catalog,
        plan: { key: "pro", label: "Pro", status: "active" },
      })),
    });
    try {
      expect(container.querySelector("[data-testid=onboarding-plan-offer]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("the offer follows Billing's checkout rule for the current plan", () => {
    const free = { key: "free", label: "Free", status: "active", cancelAtPeriodEnd: false };
    expect(onboardingPlanOffer({ ...catalog, plan: free as never })?.primary.key).toBe("pro");
    expect(onboardingPlanOffer({ ...catalog, plan: null })?.alternative?.key).toBe("max");
    for (const plan of [
      { ...free, status: "past_due" },
      { ...free, cancelAtPeriodEnd: true },
      { ...free, key: "enterprise", label: "Enterprise" },
      { ...free, key: "max", label: "Max" },
    ])
      expect(onboardingPlanOffer({ ...catalog, plan: plan as never })).toBeNull();
    expect(
      onboardingPlanOffer({ ...catalog, plans: [catalog.plans[0]!, catalog.plans[3]!] }),
    ).toBeNull();
  });

  test("starting credits keep their screen and never read plans", async () => {
    const getBillingSubscriptionPlans = mock(async () => catalog);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ModelAccessOnboardingPanel
            client={{ getBillingSubscriptionPlans } as never}
            organizationId="organization-a"
            workspaceId="personal-workspace"
            billingMode="stripe"
            startingCredits={{
              balance: { balanceMicros: 10_000_000, currency: "usd" },
              model: { id: "credits-model", label: "Credits Model", reasoningEffort: "none" },
            }}
            onComplete={() => undefined}
          />,
        ),
      );
      await flush();
      expect(container.querySelector("h1")!.textContent).toBe("You got $10 in free credits");
      expect(getBillingSubscriptionPlans).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
