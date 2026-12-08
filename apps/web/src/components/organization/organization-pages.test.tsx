import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ChatClient } from "@opengeni/sdk";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { OpenGeniApiError, type BillingPlanBalance } from "@opengeni/sdk";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import * as RouterPackage from "@tanstack/react-router";
import * as SonnerPackage from "sonner";

import * as DestructiveModule from "@opengeni/react/app/components/ui/destructive-confirm";
import * as DropdownModule from "@opengeni/react/ui/dropdown-menu";
import type { OrganizationAdminIdentity } from "@opengeni/react/app/lib/organization-admin";
import type {
  OrganizationAdministrationOverview,
  OrganizationInvitation,
  OrganizationMember,
} from "@opengeni/react/app/types";

const toastSuccess = mock((_message: string, _options?: unknown) => undefined);
const toastError = mock((_message: string, _options?: unknown) => undefined);
const undoToast = mock((_options: { title: ReactNode; onUndo: () => void }) => 1);
const navigate = mock((_options: unknown) => undefined);

mock.module("sonner", () => ({
  ...SonnerPackage,
  toast: Object.assign(
    mock((_message: string) => undefined),
    { error: toastError, success: toastSuccess, warning: mock(() => undefined) },
  ),
}));
mock.module("@tanstack/react-router", () => ({
  ...RouterPackage,
  Link: ({ children }: { children: ReactNode }) => <a href="#link">{children}</a>,
  useNavigate: () => navigate,
}));
mock.module("@opengeni/react/ui/dropdown-menu", () => ({
  ...DropdownModule,
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
}));
mock.module("@opengeni/react/app/components/ui/destructive-confirm", () => ({
  ...DestructiveModule,
  showUndoToast: undoToast,
  DestructiveConfirm: ({
    open,
    title,
    consequences,
    confirmLabel,
    onConfirm,
  }: {
    open: boolean;
    title: ReactNode;
    consequences?: ReactNode[];
    confirmLabel?: string;
    onConfirm?: () => unknown;
  }) =>
    open ? (
      <div data-testid="confirm">
        <h2>{title}</h2>
        <ul>
          {consequences?.map((line) => (
            <li key={String(line)}>{line}</li>
          ))}
        </ul>
        <button type="button" onClick={() => void onConfirm?.()}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { OrganizationDirectoryProvider, useOrganizationDirectory } =
  await import("./organization-directory");
const { OrganizationPeoplePage } = await import("./people-page");
const { OrganizationWorkspacesPage } = await import("./workspaces-page");
const { RouterFrame } = await import("@/lib/list-search-test-router");
const { forgetListSearches } = await import("@opengeni/react/app/lib/list-search");

const timestamp = "2026-08-20T10:00:00.000Z";
const identityA: OrganizationAdminIdentity = {
  principalGeneration: 1,
  subjectId: "user:owner",
  organizationId: "org-a",
  workspaceId: "workspace-a",
};
const identityB: OrganizationAdminIdentity = { ...identityA, organizationId: "org-b" };

function person(
  id: string,
  name: string,
  role: OrganizationMember["role"],
  extra: Partial<OrganizationMember> = {},
): OrganizationMember {
  return {
    id,
    organizationId: "org-a",
    subjectId: `user:${id}`,
    name,
    email: `${id}@example.test`,
    role,
    status: "active",
    authorizationRevision: 3,
    sharedWorkspaceAccess: [],
    sharedWorkspaceCount: extra.sharedWorkspaceAccess?.length ?? 0,
    revokedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...extra,
  } as OrganizationMember;
}

const owner = person("owner", "Olivia Owner", "owner", { subjectId: "user:owner" });
const maria = person("maria", "Maria Chen", "member", {
  sharedWorkspaceAccess: [
    {
      workspaceId: "ws-platform",
      workspaceName: "Platform engineering",
      membershipId: "wm-maria",
      role: "member",
      updatedAt: timestamp,
    },
  ],
});

function overview(name = "Acme Robotics"): OrganizationAdministrationOverview {
  return {
    organization: { id: "org-a", name, createdAt: timestamp, updatedAt: timestamp },
    roles: [
      {
        role: "viewer",
        label: "Viewer",
        description: "Can view.",
        permissions: ["workspace:read"],
      },
      {
        role: "member",
        label: "Member",
        description: "Can work.",
        permissions: ["workspace:read"],
      },
      {
        role: "admin",
        label: "Workspace admin",
        description: "Can manage.",
        permissions: ["workspace:read"],
      },
    ],
    workspaceCount: 1,
    nextCursor: null,
    workspaces: [
      {
        id: "ws-platform",
        name: "Platform engineering",
        slug: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        memberCount: 1,
        membersNextCursor: null,
        members: [
          {
            membershipId: "wm-maria",
            organizationMembershipId: "maria",
            subjectId: "user:maria",
            name: "Maria Chen",
            email: "maria@example.test",
            subjectLabel: null,
            principalKind: "human",
            organizationRole: "member",
            role: "member",
            permissions: [],
            createdAt: timestamp,
            updatedAt: "2026-08-21T10:00:00.000Z",
          },
        ],
      },
    ],
  } as OrganizationAdministrationOverview;
}

function invitation(role: OrganizationInvitation["role"]): OrganizationInvitation {
  return {
    id: `invite-${role}`,
    organizationId: "org-a",
    organizationName: "Acme Robotics",
    targetEmail: `${role}@example.test`,
    targetName: null,
    initialWorkspaceIds: [],
    role,
    status: "pending",
    revision: 1,
    expiresAt: "2026-09-30T10:00:00.000Z",
    acceptedMembershipId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    delivery: null,
  };
}

function makeClient(overrides: Record<string, unknown> = {}) {
  return {
    getOrganizationAdministrationOverview: mock(async () => overview()),
    listOrganizationAdministrationMembers: mock(async () => ({ members: [owner, maria] })),
    listOrganizationInvitationsForOrganization: mock(async () => ({
      invitations: [invitation("member"), invitation("owner")],
      nextCursor: null,
    })),
    updateOrganizationName: mock(async () => overview().organization),
    putOrganizationWorkspaceMember: mock(async () => ({})),
    revokeOrganizationWorkspaceMember: mock(async () => ({ removed: true, replay: false })),
    updateOrganizationMember: mock(async (_org: string, id: string, request: { kind: string }) => ({
      ...(id === "maria" ? maria : owner),
      status: request.kind === "suspend" ? "suspended" : "active",
    })),
    createOrganizationInvitation: mock(async (_org: string, request: { email: string }) => ({
      ...invitation("member"),
      id: `created-${request.email}`,
      targetEmail: request.email,
    })),
    revokeOrganizationInvitation: mock(async () => ({
      ...invitation("member"),
      status: "revoked",
    })),
    listOrganizationMemberNames: mock(async () => ({
      available: true,
      members: [
        { id: "maria", name: "Maria Chen", you: true },
        { id: "owner", name: "Olivia Owner", you: false },
        { id: "nameless", name: null, you: false },
      ],
    })),
    ...overrides,
  };
}

type Client = ReturnType<typeof makeClient>;
type InvitationRequest = Parameters<
  ChatClient<OpenGeniBrowserClient>["createOrganizationInvitation"]
>[1] &
  Pick<OrganizationInvitation, "role" | "initialWorkspaceIds">;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: async (next: ReactNode) => act(async () => root.render(next)),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
    initial: node,
  };
}

function Provider({
  client,
  identity = identityA,
  actorRole = "owner",
  singleUser = false,
  url,
  children,
}: {
  client: Client;
  identity?: OrganizationAdminIdentity;
  actorRole?: "owner" | "admin" | "member";
  singleUser?: boolean;
  /** The page's address, such as `/settings?q=maria` after Back. */
  url?: string;
  children: ReactNode;
}) {
  return (
    <RouterFrame url={url}>
      <OrganizationDirectoryProvider
        client={client as unknown as ChatClient<OpenGeniBrowserClient>}
        identity={identity}
        actorRole={actorRole}
        managedSession
        singleUser={singleUser}
        accessibleWorkspaceIds={new Set(["workspace-a"])}
        onAuthorityChanged={() => undefined}
        onCreateWorkspace={async () => "ws-new"}
        onDeleteWorkspace={async () => undefined}
      >
        {children}
      </OrganizationDirectoryProvider>
    </RouterFrame>
  );
}

function button(container: ParentNode, label: string | RegExp): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((candidate) => {
    const text = candidate.textContent?.trim() ?? "";
    const name = candidate.getAttribute("aria-label") ?? "";
    return typeof label === "string"
      ? text === label || name === label
      : label.test(text) || label.test(name);
  });
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing button: ${String(label)}`);
  return match;
}

let captured: ReturnType<typeof useOrganizationDirectory> | null = null;

/** Types into a list's search box the way React sees a person typing. */
async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const key = Object.keys(input).find((property) => property.startsWith("__reactProps$"))!;
    (
      input as unknown as Record<
        string,
        { onChange: (event: { target: HTMLInputElement }) => void }
      >
    )[key]!.onChange({ target: input });
  });
  await flush();
}

function searchBox(container: ParentNode, label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`Missing search: ${label}`);
  return input;
}
function Capture() {
  captured = useOrganizationDirectory();
  return null;
}

beforeEach(() => {
  toastSuccess.mockClear();
  toastError.mockClear();
  undoToast.mockClear();
  navigate.mockClear();
  captured = null;
  forgetListSearches();
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

describe("organization directory", () => {
  test("replays the complete committed invitation after a lost response and clock advance", async () => {
    let now = Date.parse("2026-09-28T12:00:00.000Z");
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const requests: InvitationRequest[] = [];
    const receipts = new Map<
      string,
      { request: InvitationRequest; invitation: OrganizationInvitation }
    >();
    let deliveries = 0;
    const create = mock(async (_org: string, request: InvitationRequest) => {
      requests.push(structuredClone(request));
      const receipt = receipts.get(request.operationId);
      if (receipt) {
        // The server hashes the whole command, not just the operation id.
        if (JSON.stringify(receipt.request) !== JSON.stringify(request)) {
          throw Object.assign(new Error("operation id reused with different input"), {
            status: 409,
          });
        }
        return receipt.invitation;
      }
      const committed = {
        ...invitation(request.role),
        id: `created-${request.email}`,
        targetEmail: request.email,
        initialWorkspaceIds: request.initialWorkspaceIds,
        expiresAt: request.expiresAt,
      };
      receipts.set(request.operationId, {
        request: structuredClone(request),
        invitation: committed,
      });
      deliveries += 1;
      throw Object.assign(new Error("response lost after commit"), { outcomeUnknown: true });
    });
    const client = makeClient({
      createOrganizationInvitation: create,
      listOrganizationInvitationsForOrganization: mock(async () => ({
        invitations: [...receipts.values()].map((receipt) => receipt.invitation),
        nextCursor: null,
      })),
    });
    const view = mount(null);
    try {
      await view.render(
        <Provider client={client}>
          <Capture />
        </Provider>,
      );
      await flush();
      const input = {
        emails: ["alex@example.test"],
        role: "member" as const,
        workspaceIds: ["ws-platform", "ws-design"],
      };
      let first!: Awaited<ReturnType<NonNullable<typeof captured>["invite"]>>;
      await act(async () => {
        first = await captured!.invite(input);
      });
      expect(first.sent).toHaveLength(0);
      expect(first.failed).toEqual([
        { email: "alex@example.test", message: expect.stringContaining("couldn't confirm") },
      ]);
      expect(receipts.size).toBe(1);
      expect(deliveries).toBe(1);

      now += 3 * 60 * 1000;
      let replay!: Awaited<ReturnType<NonNullable<typeof captured>["invite"]>>;
      await act(async () => {
        replay = await captured!.invite({
          ...input,
          workspaceIds: [...input.workspaceIds].reverse(),
        });
      });
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      expect(requests[1]!.operationId).toBe(requests[0]!.operationId);
      expect(requests[1]!.expiresAt).toBe("2026-09-30T12:00:00.000Z");
      expect(requests[1]!.initialWorkspaceIds).toEqual(["ws-design", "ws-platform"]);
      expect(replay.failed).toEqual([]);
      expect(replay.sent).toEqual([receipts.values().next().value!.invitation]);
      expect(receipts.size).toBe(1);
      expect(deliveries).toBe(1);
      expect(captured!.invitations.value.invitations).toHaveLength(1);
    } finally {
      await view.unmount();
      clock.mockRestore();
    }
  });

  test.each([
    { field: "email", change: { emails: ["blair@example.test"] } },
    { field: "role", change: { role: "admin" as const } },
    { field: "workspaces", change: { workspaceIds: ["ws-design"] } },
  ])(
    "a changed invitation $field starts a new request after an unknown outcome",
    async ({ change }) => {
      let now = Date.parse("2026-09-28T12:00:00.000Z");
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const requests: InvitationRequest[] = [];
      const create = mock(async (_org: string, request: InvitationRequest) => {
        requests.push(structuredClone(request));
        if (requests.length === 1) {
          throw Object.assign(new Error("response lost"), { outcomeUnknown: true });
        }
        return { ...invitation(request.role), targetEmail: request.email };
      });
      const client = makeClient({ createOrganizationInvitation: create });
      const view = mount(null);
      try {
        await view.render(
          <Provider client={client}>
            <Capture />
          </Provider>,
        );
        await flush();
        const input = {
          emails: ["alex@example.test"],
          role: "member" as const,
          workspaceIds: ["ws-platform"],
        };
        await act(async () => {
          await captured!.invite(input);
        });
        now += 3 * 60 * 1000;
        await act(async () => {
          const result = await captured!.invite({
            ...input,
            ...change,
            emails: [...(change.emails ?? input.emails)],
            workspaceIds: [...(change.workspaceIds ?? input.workspaceIds)],
          });
          expect(result.failed).toEqual([]);
          expect(result.sent).toHaveLength(1);
        });
        expect(requests).toHaveLength(2);
        expect(requests[1]!.operationId).not.toBe(requests[0]!.operationId);
        expect(requests[1]!.expiresAt).toBe("2026-09-30T12:03:00.000Z");
        expect(requests[1]).toMatchObject({
          email: (change.emails ?? input.emails)[0],
          role: change.role ?? input.role,
          initialWorkspaceIds: change.workspaceIds ?? input.workspaceIds,
        });
      } finally {
        await view.unmount();
        clock.mockRestore();
      }
    },
  );

  test("retries an outcome-unknown workspace role change with the same operation id", async () => {
    const outcomeUnknown = Object.assign(new Error("network"), { outcomeUnknown: true });
    const put = mock(async () => {
      throw outcomeUnknown;
    });
    const client = makeClient({ putOrganizationWorkspaceMember: put });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <Capture />
      </Provider>,
    );
    await flush();
    const request = {
      workspaceId: "ws-platform",
      organizationMembershipId: "maria",
      role: "admin" as const,
      current: overview().workspaces[0]!.members[0]!,
    };
    await expect(captured!.setWorkspaceRole(request)).rejects.toThrow(/couldn't confirm/);
    put.mockImplementation(async () => ({}) as never);
    await act(async () => captured!.setWorkspaceRole(request));
    const calls = put.mock.calls as unknown as Array<
      [string, string, string, { operationId: string; expectedUpdatedAt: string }]
    >;
    expect(calls).toHaveLength(2);
    expect(calls[0]![3].operationId).toBe(calls[1]![3].operationId);
    expect(calls[0]![3].expectedUpdatedAt).toBe("2026-08-21T10:00:00.000Z");
    await view.unmount();
  });

  test("drops a slow read that lands after the organization changed", async () => {
    let resolveSlow!: (value: OrganizationAdministrationOverview) => void;
    const slow = new Promise<OrganizationAdministrationOverview>((resolve) => {
      resolveSlow = resolve;
    });
    const client = makeClient({
      getOrganizationAdministrationOverview: mock(async (organizationId: string) =>
        organizationId === "org-a" ? slow : overview("Beta Org"),
      ),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <Capture />
      </Provider>,
    );
    await view.render(
      <Provider client={client} identity={identityB}>
        <Capture />
      </Provider>,
    );
    await flush();
    await act(async () => resolveSlow(overview("Late Acme")));
    await flush();
    expect(captured!.overview.value?.organization.name).toBe("Beta Org");
    await view.unmount();
  });

  test("single-user mode never loads people or invitations", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <StrictMode>
        <Provider client={client} singleUser>
          <Capture />
        </Provider>
      </StrictMode>,
    );
    await flush();
    expect(client.listOrganizationAdministrationMembers).not.toHaveBeenCalled();
    expect(client.listOrganizationInvitationsForOrganization).not.toHaveBeenCalled();
    expect(captured!.overview.value?.workspaces).toHaveLength(1);
    await view.unmount();
  });

  test("invites several addresses and reports the ones that failed", async () => {
    const create = mock(async (_org: string, request: { email: string; operationId: string }) => {
      if (request.email === "bad@example.test") throw new Error("rejected by the server");
      return { ...invitation("member"), id: `id-${request.email}`, targetEmail: request.email };
    });
    const client = makeClient({ createOrganizationInvitation: create });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <Capture />
      </Provider>,
    );
    await flush();
    let result!: Awaited<ReturnType<NonNullable<typeof captured>["invite"]>>;
    await act(async () => {
      result = await captured!.invite({
        emails: ["a@example.test", "bad@example.test"],
        role: "member",
        workspaceIds: ["ws-platform"],
      });
    });
    expect(result.sent.map((each) => each.targetEmail)).toEqual(["a@example.test"]);
    expect(result.failed).toEqual([
      { email: "bad@example.test", message: "rejected by the server" },
    ]);
    const first = (
      create.mock.calls[0] as unknown as [string, { initialWorkspaceIds: string[] }]
    )[1];
    expect(first.initialWorkspaceIds).toEqual(["ws-platform"]);
    await view.unmount();
  });

  test.each(["seat_limit_reached", "payment_required"])(
    "%s survives directory projection alongside partial invite success",
    async (code) => {
      const create = mock(async (_org: string, request: { email: string }) => {
        if (request.email === "full@example.test")
          throw Object.assign(new Error("Your plan has no seats left"), {
            status: 402,
            body: JSON.stringify({ error: code }),
          });
        return { ...invitation("member"), id: "new-seat", targetEmail: request.email };
      });
      const plan = {
        key: "free",
        label: "Free",
        status: "active",
        seatsUsed: 4,
        seatLimit: 5,
        creditGrantedMicros: 0,
        creditRemainingMicros: 0,
        periodResetAt: null,
        cancelAtPeriodEnd: false,
      } satisfies BillingPlanBalance;
      const client = makeClient({
        createOrganizationInvitation: create,
        getBilling: mock(async () => ({ balance: { plan } })),
        getBillingSubscriptionPlans: mock(async () => ({ plan })),
      });
      const view = mount(null);
      await view.render(
        <Provider client={client}>
          <Capture />
        </Provider>,
      );
      await flush();
      let result!: Awaited<ReturnType<NonNullable<typeof captured>["invite"]>>;
      await act(async () => {
        result = await captured!.invite({
          emails: ["fits@example.test", "full@example.test"],
          role: "member",
          workspaceIds: [],
        });
      });
      expect(result.sent.map((item) => item.targetEmail)).toEqual(["fits@example.test"]);
      expect(result.failed[0]).toMatchObject({
        email: "full@example.test",
        seatLimitReached: true,
      });
      await view.unmount();
    },
  );
});

describe("People page", () => {
  test("the search survives opening a person and coming back, by Back or ← People", async () => {
    const client = makeClient();
    // The browser's Back lands on the list's address, which keeps the search.
    const list = mount(null);
    await list.render(
      <Provider client={client} url="/settings?section=people&q=maria">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(searchBox(list.container, "Search people").value).toBe("maria");
    expect(list.container.textContent).toContain("Maria Chen");
    expect(list.container.textContent).not.toContain("Olivia Owner");
    // Typing replaces the address rather than adding a history entry per key.
    await typeInto(searchBox(list.container, "Search people"), "olivia");
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ replace: true, search: expect.objectContaining({ q: "olivia" }) }),
    );
    expect(list.container.textContent).toContain("Olivia Owner");
    expect(list.container.textContent).not.toContain("Maria Chen");
    await list.unmount();

    // A person's own "← Members" link returns to the same search.
    const page = mount(null);
    await page.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" person="owner" />
      </Provider>,
    );
    await flush();
    await act(async () => button(page.container, "Members").click());
    await page.unmount();
    const back = mount(null);
    await back.render(
      <Provider client={client} url="/settings?section=people">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(searchBox(back.container, "Search people").value).toBe("olivia");
    expect(back.container.textContent).not.toContain("Maria Chen");
    await back.unmount();
  });

  test.each(["seat_limit_reached", "payment_required", "status-only"])(
    "%s refusal shows the upgrade action with the verified full plan",
    async (code) => {
      const plan: BillingPlanBalance = {
        key: "free",
        label: "Free",
        status: "active",
        creditGrantedMicros: 10_000_000,
        creditRemainingMicros: 0,
        periodResetAt: null,
        seatsUsed: 5,
        seatLimit: 5,
        cancelAtPeriodEnd: false,
      };
      let resolveBilling!: (value: { balance: { plan: BillingPlanBalance } }) => void;
      const billing = new Promise<{ balance: { plan: BillingPlanBalance } }>((resolve) => {
        resolveBilling = resolve;
      });
      // Typed errors work even before billing arrives; old generic/status-only
      // refusals use the already verified seat context, not 402 alone.
      if (code !== "seat_limit_reached") resolveBilling({ balance: { plan } });
      const client = makeClient({
        getBilling: mock(() => billing),
        getBillingSubscriptionPlans: mock(async () => ({ plan })),
        createOrganizationInvitation: mock(async () => {
          if (code === "status-only")
            throw Object.assign(new Error("Request failed."), { status: 402 });
          throw new OpenGeniApiError(
            402,
            JSON.stringify({
              error: {
                status: 402,
                code,
                message: "Organization seat limit reached. Upgrade your plan to add people.",
                retryable: false,
                details: { action: { type: "upgrade", href: "/billing" } },
              },
            }),
            { mutation: true },
          );
        }),
      });
      const view = mount(null);
      try {
        await view.render(
          <Provider client={client}>
            <OrganizationPeoplePage workspaceId="workspace-a" view="invite" />
          </Provider>,
        );
        await flush();
        const paste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(paste, "clipboardData", {
          value: { getData: () => "new@example.test," },
        });
        await act(async () =>
          view.container.querySelector("input[type=email]")!.dispatchEvent(paste),
        );
        await act(async () =>
          view.container
            .querySelector("form")!
            .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
        );
        await flush();
        if (code === "seat_limit_reached") {
          expect(view.container.textContent).toContain("Couldn't send the invitation");
          expect(view.container.textContent).not.toContain("View upgrade options");
          await act(async () => resolveBilling({ balance: { plan } }));
          await flush();
        }
        expect(view.container.textContent).toContain("5 of 5 seats used");
        expect(view.container.textContent).toContain("View upgrade options");
        expect(view.container.textContent).not.toContain("Couldn't send the invitation");
        expect(view.container.textContent).toContain("new@example.test");
        await act(async () => button(view.container, "View upgrade options").click());
        expect(navigate).toHaveBeenCalledWith(
          expect.objectContaining({ search: { section: "billing" } }),
        );
      } finally {
        await view.unmount();
      }
    },
  );

  // Bendik's limits: Free 1, Pro 2, Max 10, Enterprise unlimited.
  const seatCatalog = [
    { key: "free", label: "Free", price: 0, seats: 1, selfService: false },
    { key: "pro", label: "Pro", price: 20_000_000, seats: 2, selfService: true },
    { key: "max", label: "Max", price: 100_000_000, seats: 10, selfService: true },
    { key: "enterprise", label: "Enterprise", price: null, seats: null, selfService: false },
  ].map((item) => ({
    key: item.key,
    label: item.label,
    monthlyPriceMicros: item.price,
    monthlyCreditMicros: 0,
    seatLimit: item.seats,
    freeCredit: item.key === "free",
    stripePriceId: item.selfService ? `price_${item.key}` : null,
    selfService: item.selfService,
  }));
  function seatPlan(key: string, seatsUsed: number): BillingPlanBalance {
    const item = seatCatalog.find((each) => each.key === key)!;
    return {
      key,
      label: item.label,
      status: "active",
      creditGrantedMicros: 0,
      creditRemainingMicros: 0,
      periodResetAt: null,
      seatsUsed,
      seatLimit: item.seatLimit,
      cancelAtPeriodEnd: false,
    };
  }
  async function invitePage(plan: BillingPlanBalance, canManageBilling: boolean, create?: unknown) {
    const client = makeClient({
      getBilling: mock(async () => ({ balance: { plan } })),
      getBillingSubscriptionPlans: mock(async () => ({ plan, plans: seatCatalog })),
      ...(create ? { createOrganizationInvitation: create } : {}),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage
          workspaceId="workspace-a"
          view="invite"
          canManageBilling={canManageBilling}
        />
      </Provider>,
    );
    await flush();
    return view;
  }

  test("a full plan names the one plan that adds a seat before anyone is invited", async () => {
    const view = await invitePage(seatPlan("pro", 2), true);
    try {
      expect(view.container.textContent).toContain("2 of 2 seats used");
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
      expect(view.container.textContent).not.toContain("View upgrade options");
      await act(async () => button(view.container, "Upgrade to Max").click());
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({ search: { section: "billing" } }),
      );
    } finally {
      await view.unmount();
    }
  });

  test("people without billing access are told to ask an owner, with no upgrade button", async () => {
    const view = await invitePage(seatPlan("free", 1), false);
    try {
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
      expect(view.container.textContent).not.toContain("to add more people");
      expect(view.container.textContent).toContain("Ask an organization owner to upgrade to Pro.");
      expect(
        [...view.container.querySelectorAll("button")].some((each) =>
          /Upgrade to|View upgrade options/.test(each.textContent ?? ""),
        ),
      ).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a plan with room shows no notice, and a refusal names the plan the server chose", async () => {
    const create = mock(async () => {
      throw new OpenGeniApiError(
        402,
        JSON.stringify({
          error: {
            status: 402,
            code: "seat_limit_reached",
            message: "Upgrade to Max to add more people.",
            retryable: false,
            details: {
              seatLimit: 2,
              seatsUsed: 2,
              upgradePlan: "max",
              upgradePlanLabel: "Max",
              action: { type: "upgrade", href: "/billing" },
            },
          },
        }),
        { mutation: true },
      );
    });
    // The directory still believes there is room, as when someone else took the seat.
    const view = await invitePage(seatPlan("pro", 1), true, create);
    try {
      expect(view.container.textContent).toContain("1 of 2 seats used");
      expect(view.container.textContent).not.toContain("seat limit is reached");
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "new@example.test," },
      });
      await act(async () =>
        view.container.querySelector("input[type=email]")!.dispatchEvent(paste),
      );
      await act(async () =>
        view.container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
      await flush();
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
      expect(button(view.container, "Upgrade to Max")).toBeDefined();
      expect(view.container.textContent).toContain("new@example.test");
    } finally {
      await view.unmount();
    }
  });

  test("several refused people get the plan with room for all of them, not the server's one-seat pick", async () => {
    const create = mock(async () => {
      throw new OpenGeniApiError(
        402,
        JSON.stringify({
          error: {
            status: 402,
            code: "seat_limit_reached",
            message: "Upgrade to Pro to add more people.",
            retryable: false,
            details: { upgradePlan: "pro", upgradePlanLabel: "Pro" },
          },
        }),
        { mutation: true },
      );
    });
    // One seat used of Free's one; three more people need four seats, which only Max has.
    const view = await invitePage(seatPlan("free", 1), true, create);
    try {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "a@example.test, b@example.test, c@example.test," },
      });
      await act(async () =>
        view.container.querySelector("input[type=email]")!.dispatchEvent(paste),
      );
      await act(async () =>
        view.container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
      await flush();
      expect(create).toHaveBeenCalledTimes(3);
      expect(button(view.container, "Upgrade to Max")).toBeDefined();
      expect(view.container.textContent).not.toContain("Upgrade to Pro");
    } finally {
      await view.unmount();
    }
  });

  const seatRefusal = () =>
    new OpenGeniApiError(
      402,
      JSON.stringify({
        error: {
          status: 402,
          code: "seat_limit_reached",
          message: "Upgrade to Pro to add more people.",
          retryable: false,
          details: { upgradePlan: "pro", upgradePlanLabel: "Pro" },
        },
      }),
      { mutation: true },
    );
  async function submitEmails(container: HTMLElement, text: string) {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => text } });
    await act(async () => container.querySelector("input[type=email]")!.dispatchEvent(paste));
    await act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await flush();
  }

  test("while the plan is re-read after invites, the seat notice stays and then shows the server's count", async () => {
    let seatsUsed = 1;
    let release: (() => void) | null = null;
    let hold = false;
    const create = mock(async (_org: string, request: { email: string }) => {
      hold = true;
      if (request.email === "a@example.test") {
        seatsUsed = 2;
        return { ...invitation("member"), id: "created-a", targetEmail: request.email };
      }
      throw seatRefusal();
    });
    const client = makeClient({
      // Reads after the invitations wait until the test releases them.
      getBilling: mock(async () => {
        if (hold) {
          const previous = release;
          await new Promise<void>((resolve) => {
            release = () => {
              previous?.();
              resolve();
            };
          });
        }
        return { balance: { plan: seatPlan("pro", seatsUsed) } };
      }),
      getBillingSubscriptionPlans: mock(async () => ({
        plan: seatPlan("pro", seatsUsed),
        plans: seatCatalog,
      })),
      createOrganizationInvitation: create,
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" view="invite" canManageBilling />
      </Provider>,
    );
    await flush();
    try {
      expect(view.container.textContent).toContain("1 of 2 seats used");
      await submitEmails(view.container, "a@example.test, b@example.test,");
      expect(create).toHaveBeenCalledTimes(2);
      // The re-read is in flight: the previous plan keeps the one notice up.
      expect(release).not.toBeNull();
      // No local guess at the count: it only changes once the server answers.
      expect(view.container.textContent).toContain("1 of 2 seats used");
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
      expect(view.container.textContent).not.toContain("Couldn't send the invitation");
      expect(button(view.container, "Upgrade to Max")).toBeDefined();
      await act(async () => release!());
      await flush();
      expect(view.container.textContent).toContain("2 of 2 seats used");
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
    } finally {
      await view.unmount();
    }
  });

  test("other failures stay visible beside the seat notice, and the plan follows the form", async () => {
    const create = mock(async (_org: string, request: { email: string }) => {
      if (request.email === "c@example.test") throw new Error("Request failed.");
      throw seatRefusal();
    });
    // Free is full; with three people still in the form, only Max has room.
    const view = await invitePage(seatPlan("free", 1), true, create);
    try {
      await submitEmails(view.container, "a@example.test, b@example.test, c@example.test,");
      expect(create).toHaveBeenCalledTimes(3);
      expect(view.container.textContent).toContain("Your plan's seat limit is reached");
      expect(button(view.container, "Upgrade to Max")).toBeDefined();
      expect(view.container.textContent).toContain("Couldn't invite c@example.test");
      // Down to one person, Pro has room.
      await act(async () => button(view.container, "Remove b@example.test").click());
      await act(async () => button(view.container, "Remove c@example.test").click());
      expect(button(view.container, "Upgrade to Pro")).toBeDefined();
      expect(view.container.textContent).not.toContain("Upgrade to Max");
    } finally {
      await view.unmount();
    }
  });

  test("a refused restore tells people without billing access to ask an owner", async () => {
    const plan = seatPlan("pro", 2);
    const suspended = person("member-x", "Xena Example", "member", { status: "suspended" });
    const client = makeClient({
      getBilling: mock(async () => ({ balance: { plan } })),
      getBillingSubscriptionPlans: mock(async () => ({ plan, plans: seatCatalog })),
      listOrganizationAdministrationMembers: mock(async () => ({ members: [owner, suspended] })),
      updateOrganizationMember: mock(async () => {
        throw new OpenGeniApiError(
          402,
          JSON.stringify({
            error: {
              status: 402,
              code: "seat_limit_reached",
              message: "Upgrade to Max to add more people.",
              retryable: false,
              details: { upgradePlan: "max", upgradePlanLabel: "Max" },
            },
          }),
          { mutation: true },
        );
      }),
    });
    const view = mount(null);
    try {
      await view.render(
        <Provider client={client}>
          <OrganizationPeoplePage
            workspaceId="workspace-a"
            person="member-x"
            canManageBilling={false}
          />
        </Provider>,
      );
      await flush();
      await act(async () => button(view.container, "Restore access").click());
      await flush();
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't restore Xena Example",
        expect.objectContaining({ description: "Ask an organization owner to upgrade to Max." }),
      );
    } finally {
      await view.unmount();
    }
  });

  test("names the person in the suspend confirmation and says access is removed", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("Maria Chen");
    expect(view.container.textContent).toContain("Platform engineering");
    await act(async () => button(view.container, "Suspend…").click());
    const confirm = view.container.querySelector('[data-testid="confirm"]')!;
    expect(confirm.textContent).toContain("Suspend Maria Chen?");
    expect(confirm.textContent).toContain(
      "Their access to Platform engineering is removed. Restoring doesn't bring it back.",
    );
    // The admin learns before confirming that the person's schedules stop.
    expect(confirm.textContent).toContain(
      "Schedules they own stop running and pause themselves. Each one says why on its Automations page.",
    );
    await act(async () => button(confirm, "Suspend").click());
    await flush();
    const call = client.updateOrganizationMember.mock.calls[0] as unknown as [
      string,
      string,
      { kind: string; expectedAuthorizationRevision: number },
    ];
    expect(call[1]).toBe("maria");
    expect(call[2]).toMatchObject({ kind: "suspend", expectedAuthorizationRevision: 3 });
    expect(toastSuccess).toHaveBeenCalledWith("Suspended Maria Chen", expect.anything());
    await view.unmount();
  });

  test("an admin can't revoke an owner's invitation", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <Provider client={client} actorRole="admin">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    const revokes = Array.from(view.container.querySelectorAll('[role="menuitem"]')).filter(
      (item) => item.textContent?.includes("Revoke invitation"),
    );
    expect(revokes).toHaveLength(1);
    await view.unmount();
  });

  test("an invitation row with no available actions has no empty ⋯ menu", async () => {
    const sent = {
      id: "00000000-0000-4000-8000-000000000001",
      state: "sent" as const,
      attemptCount: 1,
      revision: 1,
      errorClass: null,
      retryState: "unavailable" as const,
      sentAt: timestamp,
      updatedAt: timestamp,
    };
    // An admin can't revoke an owner's invitation, and a sent email can't be resent.
    const client = makeClient({
      listOrganizationInvitationsForOrganization: mock(async () => ({
        invitations: [
          { ...invitation("member"), delivery: sent },
          { ...invitation("owner"), delivery: sent },
        ],
        nextCursor: null,
      })),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client} actorRole="admin">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    const labels = Array.from(view.container.querySelectorAll("[aria-label]")).map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(labels).toContain("More actions for member@example.test");
    expect(labels).not.toContain("More actions for owner@example.test");
    await view.unmount();
  });

  test("the only owner's role is locked with the reason", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" person="owner" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain(
      "You're the only owner. Make someone else an owner first.",
    );
    await view.unmount();
  });

  test("a member sees colleagues by name only, never the administration list", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <Provider
        client={client}
        actorRole="member"
        identity={{ ...identityA, subjectId: "user:maria" }}
      >
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(client.listOrganizationMemberNames).toHaveBeenCalledWith("org-a");
    expect(client.listOrganizationAdministrationMembers).not.toHaveBeenCalled();
    expect(client.listOrganizationInvitationsForOrganization).not.toHaveBeenCalled();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Maria Chen");
    expect(text).toContain("You");
    expect(text).toContain("Olivia Owner");
    expect(text).toContain("Unnamed person");
    // No emails, roles, invitations or admin actions.
    expect(text).not.toContain("@example.test");
    for (const adminText of ["Admin", "Member", "Invite", "Suspend", "Platform engineering"]) {
      expect(text).not.toContain(adminText);
    }
    expect(view.container.querySelector('[role="menuitem"]')).toBeNull();
    await view.unmount();
  });

  test("a member sees why the list is empty while the server doesn't offer it", async () => {
    const client = makeClient({
      listOrganizationMemberNames: mock(async () => ({ available: false, members: [] })),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client} actorRole="member">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain(
      "Only owners and admins can see who's in this organization.",
    );
    expect(client.listOrganizationAdministrationMembers).not.toHaveBeenCalled();
    await view.unmount();
  });

  test("owners and admins keep the full directory and never load the names list", async () => {
    for (const actorRole of ["owner", "admin"] as const) {
      const client = makeClient();
      const view = mount(null);
      await view.render(
        <Provider client={client} actorRole={actorRole}>
          <OrganizationPeoplePage workspaceId="workspace-a" />
        </Provider>,
      );
      await flush();
      expect(client.listOrganizationMemberNames).not.toHaveBeenCalled();
      expect(client.listOrganizationAdministrationMembers).toHaveBeenCalled();
      expect(view.container.textContent).toContain("maria@example.test");
      await view.unmount();
    }
  });
});

describe("Product users", () => {
  // An end user a product manages through the API: an organization membership
  // with an `external_user:` subject, never a member.
  const kontaliMember = person("pu-1", "", "member", {
    subjectId: "external_user:9f0c2a1e-0000-4000-8000-000000000001",
    name: null,
    email: null,
  } as Partial<OrganizationMember>);
  const productUser = (
    id: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    organizationId: "org-a",
    subjectId: `external_user:${id}`,
    source: "kontali-edge-dev",
    externalId: `5816999${id}`,
    displayName: null,
    email: null,
    status: "active",
    authorizationRevision: 2,
    sharedWorkspaceAccess: [
      {
        workspaceId: `ws-${id}`,
        workspaceName: `kontali-dev:${id}`,
        membershipId: `wm-${id}`,
        role: "member",
        updatedAt: timestamp,
      },
    ],
    sharedWorkspaceCount: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...extra,
  });
  const page = (users: Record<string, unknown>[], nextCursor: string | null = null) => ({
    productUsers: users,
    nextCursor,
    total: users.length,
  });

  test("a product user is never listed as a member, and has no tab when there are none", async () => {
    const client = makeClient({
      listOrganizationAdministrationMembers: mock(async () => ({
        members: [owner, maria, kontaliMember],
      })),
      listOrganizationProductUsers: mock(async () => page([])),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("Maria Chen");
    expect(view.container.textContent).not.toContain("Unnamed person");
    // Members and invitations only: two people and two invitations.
    expect(button(view.container, /^All/).textContent).toContain("4");
    expect(view.container.querySelector('[role="tablist"]')).toBeNull();
    // Without tabs the list is the page, not a tab panel.
    expect(view.container.querySelector('[role="tabpanel"]')).toBeNull();
    await view.unmount();
  });

  test("Product users is its own tab: names, the product's id, the product, and no seats", async () => {
    const listOrganizationProductUsers = mock(
      async (_org: string, _query: { q?: string; cursor?: string; limit?: number }) =>
        page([
          productUser("a", { displayName: "Kari Nordmann", email: "kari@kontali.test" }),
          productUser("b"),
        ]),
    );
    const client = makeClient({ listOrganizationProductUsers });
    const members = mount(null);
    await members.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    const tabs = members.container.querySelector('[role="tablist"]');
    // The page is Members; its tabs never repeat that name or call product
    // users members.
    expect(tabs?.getAttribute("aria-label")).toBe("Members");
    expect(tabs?.textContent).toContain("Team");
    expect(tabs?.textContent).not.toContain("Members");
    expect(tabs?.textContent).toContain("Product users2");
    // The tabs control real panels.
    const panel = members.container.querySelector('[role="tabpanel"]');
    expect(panel?.textContent).toContain("Maria Chen");
    expect(panel?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(members.container.textContent).not.toContain("Kari Nordmann");
    await members.unmount();

    const view = mount(null);
    await view.render(
      <Provider client={client} url="/settings?section=people&tab=product-users">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Kari Nordmann");
    expect(text).toContain("kari@kontali.test");
    // No name from the product: its own id instead of "Unnamed person".
    expect(text).toContain("5816999b");
    expect(text).not.toContain("Unnamed person");
    expect(text).toContain("kontali-edge-dev");
    expect(text).toContain("kontali-dev:a");
    expect(text).toContain("Product users don't use seats.");
    // Roles and Maria belong to Members.
    expect(text).not.toContain("Maria Chen");
    expect(listOrganizationProductUsers).toHaveBeenCalledWith("org-a", { limit: 50 });

    await typeInto(searchBox(view.container, "Search product users"), "kari");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await flush();
    expect(listOrganizationProductUsers).toHaveBeenLastCalledWith("org-a", {
      q: "kari",
      limit: 50,
    });
    await view.unmount();
  });

  test("removing a product user ends their membership by id and takes their row away", async () => {
    let users = [productUser("a", { displayName: "Kari Nordmann" })];
    const listOrganizationProductUsers = mock(async () => page(users));
    const updateOrganizationMember = mock(
      async (_org: string, _id: string, _request: { kind: string }) => {
        users = [];
        return {};
      },
    );
    const client = makeClient({ listOrganizationProductUsers, updateOrganizationMember });
    const view = mount(null);
    await view.render(
      <Provider client={client} url="/settings?section=people&tab=product-users">
        <OrganizationPeoplePage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    await act(async () => button(view.container, "Remove…").click());
    const confirm = view.container.querySelector('[data-testid="confirm"]')!;
    expect(confirm.textContent).toContain("Remove Kari Nordmann?");
    expect(confirm.textContent).toContain("They lose access to kontali-dev:a right away.");
    expect(confirm.textContent).toContain(
      "Their saved tool sign-ins, and the name and email your product sent, are deleted.",
    );
    await act(async () => button(confirm, "Remove").click());
    await flush();
    expect(updateOrganizationMember.mock.calls[0]?.[1]).toBe("a");
    expect(updateOrganizationMember.mock.calls[0]?.[2]).toMatchObject({
      kind: "offboard",
      expectedAuthorizationRevision: 2,
    });
    expect(toastSuccess).toHaveBeenCalledWith("Removed Kari Nordmann");
    expect(view.container.textContent).toContain("No product users.");
    await view.unmount();
  });
});

describe("Workspace page", () => {
  test("removing someone's access offers Undo that gives the same role back", async () => {
    const client = makeClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-platform" />
      </Provider>,
    );
    await flush();
    const remove = Array.from(view.container.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes("Remove"),
    ) as HTMLButtonElement;
    await act(async () => remove.click());
    await flush();
    expect(client.revokeOrganizationWorkspaceMember).toHaveBeenCalledTimes(1);
    expect(undoToast).toHaveBeenCalledTimes(1);
    const undo = undoToast.mock.calls[0]![0];
    expect(String(undo.title)).toContain("Maria Chen no longer has access to Platform engineering");
    await act(async () => undo.onUndo());
    await flush();
    const put = client.putOrganizationWorkspaceMember.mock.calls.at(-1) as unknown as [
      string,
      string,
      string,
      { role: string; expectedUpdatedAt: string | null },
    ];
    expect(put[2]).toBe("maria");
    expect(put[3]).toMatchObject({ role: "member", expectedUpdatedAt: null });
    await view.unmount();
  });

  test("deleting a workspace names the Slack agents that go with it", async () => {
    const listOpenGeniSlackAgents = mock(async () => ({
      routingEnabled: true,
      agents: [
        { id: "agent-data", name: "Data team", targetWorkspaceId: "ws-platform" },
        { id: "agent-elsewhere", name: "Elsewhere", targetWorkspaceId: "ws-other" },
        { id: "agent-release", name: "Release", targetWorkspaceId: "ws-platform" },
        // The same agent in a second Slack installation is named once.
        { id: "agent-data", name: "Data team", targetWorkspaceId: "ws-platform" },
      ],
    }));
    const client = makeClient({ listOpenGeniSlackAgents });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-platform" />
      </Provider>,
    );
    await flush();
    expect(listOpenGeniSlackAgents).not.toHaveBeenCalled();
    const remove = Array.from(view.container.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes("Delete workspace"),
    ) as HTMLButtonElement;
    await act(async () => remove.click());
    await flush();
    expect(listOpenGeniSlackAgents).toHaveBeenCalledWith("workspace-a");
    const confirm = view.container.querySelector('[data-testid="confirm"]');
    expect(confirm?.textContent).toContain(
      "Its agents stop answering in Slack: Data team, Release.",
    );
    expect(confirm?.textContent).not.toContain("Elsewhere");
    await view.unmount();
  });

  test("deleting a workspace without Slack agents says nothing about them", async () => {
    const client = makeClient({
      listOpenGeniSlackAgents: mock(async () => {
        throw new Error("unavailable");
      }),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-platform" />
      </Provider>,
    );
    await flush();
    const remove = Array.from(view.container.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes("Delete workspace"),
    ) as HTMLButtonElement;
    await act(async () => remove.click());
    await flush();
    const confirm = view.container.querySelector('[data-testid="confirm"]');
    expect(confirm?.textContent).toContain("Its chats, files, automations, agents and knowledge");
    expect(confirm?.textContent).not.toContain("Slack agents");
    await view.unmount();
  });
});

describe("organization with many tenant workspaces", () => {
  // An embedding product provisions one shared workspace per tenant with its
  // organization key; none of them has a human member yet.
  function manyTenants(): OrganizationAdministrationOverview {
    const base = overview();
    const tenants = Array.from({ length: 12 }, (_, index) => ({
      id: `ws-tenant-${index}`,
      name: `Tenant ${String(index).padStart(2, "0")}`,
      slug: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      memberCount: 0,
      membersNextCursor: null,
      members: [],
    }));
    return {
      ...base,
      workspaceCount: base.workspaces.length + tenants.length,
      workspaces: [...base.workspaces, ...tenants],
    };
  }

  async function search(container: HTMLElement, label: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (!input) throw new Error(`Missing search: ${label}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      const key = Object.keys(input).find((property) => property.startsWith("__reactProps$"))!;
      (
        input as unknown as Record<
          string,
          { onChange: (event: { target: HTMLInputElement }) => void }
        >
      )[key]!.onChange({ target: input });
    });
    await flush();
  }

  test("the Workspaces search survives opening a workspace and coming back", async () => {
    const client = makeClient({
      getOrganizationAdministrationOverview: mock(async () => manyTenants()),
    });
    const list = mount(null);
    await list.render(
      <Provider client={client} url="/settings?section=workspaces&q=tenant%2007">
        <OrganizationWorkspacesPage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(searchBox(list.container, "Search workspaces").value).toBe("tenant 07");
    expect(list.container.textContent).toContain("Tenant 07");
    expect(list.container.textContent).not.toContain("Tenant 11");
    await typeInto(searchBox(list.container, "Search workspaces"), "tenant 11");
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        replace: true,
        search: expect.objectContaining({ q: "tenant 11" }),
      }),
    );
    await list.unmount();

    // The workspace's own "← Workspaces" link returns to the same search.
    const page = mount(null);
    await page.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-tenant-11" />
      </Provider>,
    );
    await flush();
    await act(async () => button(page.container, "Workspaces").click());
    await page.unmount();
    const back = mount(null);
    await back.render(
      <Provider client={client} url="/settings?section=workspaces">
        <OrganizationWorkspacesPage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(searchBox(back.container, "Search workspaces").value).toBe("tenant 11");
    expect(back.container.textContent).toContain("Tenant 11");
    expect(back.container.textContent).not.toContain("Tenant 07");
    await back.unmount();
  });

  test("the Workspaces list searches by name and offers Join on a key-created workspace", async () => {
    const client = makeClient({
      getOrganizationAdministrationOverview: mock(async () => manyTenants()),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("Tenant 11");
    await search(view.container, "Search workspaces", "tenant 07");
    expect(view.container.textContent).toContain("Tenant 07");
    expect(view.container.textContent).not.toContain("Tenant 11");
    expect(view.container.textContent).not.toContain("Platform engineering");
    expect(view.container.textContent).toContain("1 of 13 workspaces");

    // The key-created tenant has no human member, so its owner is offered Join.
    expect(
      view.container.querySelectorAll('button[aria-label="Join Tenant 07"]').length,
    ).toBeGreaterThan(0);

    await search(view.container, "Search workspaces", "nothing like this");
    expect(view.container.textContent).toContain("No workspaces match");
    await view.unmount();
  });

  test("a person's Workspace access lists every shared workspace with a search", async () => {
    const client = makeClient({
      getOrganizationAdministrationOverview: mock(async () => manyTenants()),
    });
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" person="owner" />
      </Provider>,
    );
    await flush();
    const rows = () =>
      view.container.querySelectorAll('[aria-label="Workspace access for Olivia Owner"] > li');
    expect(rows()).toHaveLength(13);
    await search(view.container, "Search workspaces for Olivia Owner", "Tenant 0");
    expect(rows()).toHaveLength(10);
    expect(view.container.textContent).toContain("10 of 13 workspaces");
    await search(view.container, "Search workspaces for Olivia Owner", "zzz");
    expect(view.container.textContent).toContain("No workspaces match.");
    await view.unmount();
  });
});

describe("organization with more shared workspaces than one page", () => {
  // The server pages shared workspaces 200 at a time in name order.
  function tenant(index: number) {
    return {
      id: `ws-tenant-${index}`,
      name: `Tenant ${String(index).padStart(3, "0")}`,
      slug: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      memberCount: 0,
      membersNextCursor: null,
      members: [],
    };
  }
  function range(from: number, to: number) {
    return Array.from({ length: to - from }, (_, index) => tenant(from + index));
  }
  function page(
    workspaces: ReturnType<typeof tenant>[],
    nextCursor: string | null,
  ): OrganizationAdministrationOverview {
    return { ...overview(), workspaceCount: 250, nextCursor, workspaces };
  }
  function pagedClient() {
    const getOrganizationWorkspace = mock(
      async (_organizationId: string, workspaceId: string, _options?: unknown) => {
        if (workspaceId === "ws-tenant-249") return tenant(249);
        throw Object.assign(new Error("organization resource not found"), { status: 404 });
      },
    );
    const client = makeClient({
      getOrganizationAdministrationOverview: mock(
        async (_organizationId: string, options: { cursor?: string; query?: string } = {}) => {
          if (options.query) {
            const needle = options.query.toLocaleLowerCase();
            return page(
              range(0, 250).filter((each) => each.name.toLocaleLowerCase().includes(needle)),
              null,
            );
          }
          return options.cursor === "page-2"
            ? page(range(200, 250), null)
            : page(range(0, 200), "page-2");
        },
      ),
    });
    return Object.assign(client, { getOrganizationWorkspace });
  }
  async function waitForSearch() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await flush();
  }

  test("the Workspaces list shows the first page and reads the next on Show more", async () => {
    const client = pagedClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("Tenant 199");
    expect(view.container.textContent).not.toContain("Tenant 249");
    expect(view.container.textContent).toContain("200 of 250 workspaces");
    await act(async () => button(view.container, "Show more workspaces").click());
    await flush();
    expect(client.getOrganizationAdministrationOverview).toHaveBeenCalledWith("org-a", {
      cursor: "page-2",
    });
    expect(view.container.textContent).toContain("Tenant 249");
    expect(() => button(view.container, "Show more workspaces")).toThrow();
    await view.unmount();
  });

  test("the Workspaces search finds a workspace beyond the loaded pages", async () => {
    const client = pagedClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" />
      </Provider>,
    );
    await flush();
    await typeInto(searchBox(view.container, "Search workspaces"), "tenant 249");
    await waitForSearch();
    expect(client.getOrganizationAdministrationOverview).toHaveBeenCalledWith(
      "org-a",
      expect.objectContaining({ query: "tenant 249" }),
    );
    expect(view.container.textContent).toContain("Tenant 249");
    expect(view.container.textContent).not.toContain("Tenant 001");
    await view.unmount();
  });

  test("a workspace beyond the loaded pages opens by its id", async () => {
    const client = pagedClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-tenant-249" />
      </Provider>,
    );
    await flush();
    await flush();
    expect(client.getOrganizationWorkspace).toHaveBeenCalledWith("org-a", "ws-tenant-249", {
      memberLimit: 200,
    });
    expect(view.container.textContent).toContain("Tenant 249");
    expect(view.container.textContent).not.toContain("This workspace is gone");
    await view.unmount();

    const gone = mount(null);
    await gone.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage workspaceId="workspace-a" workspace="ws-deleted" />
      </Provider>,
    );
    await flush();
    await flush();
    expect(gone.container.textContent).toContain("This workspace is gone");
    await gone.unmount();
  });

  test("a person's Workspace access reads their own access page by page", async () => {
    const client = pagedClient();
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationPeoplePage workspaceId="workspace-a" person="owner" />
      </Provider>,
    );
    await flush();
    expect(client.getOrganizationAdministrationOverview).toHaveBeenCalledWith(
      "org-a",
      expect.objectContaining({ organizationMembershipId: "owner" }),
    );
    const rows = () =>
      view.container.querySelectorAll('[aria-label="Workspace access for Olivia Owner"] > li');
    expect(rows()).toHaveLength(200);
    expect(view.container.textContent).toContain("200 of 250 workspaces");
    await act(async () => button(view.container, "Show more workspaces").click());
    await flush();
    expect(rows()).toHaveLength(250);
    // Every page read: the search filters here, without asking the server.
    await typeInto(searchBox(view.container, "Search workspaces for Olivia Owner"), "Tenant 24");
    expect(rows()).toHaveLength(10);
    await view.unmount();
  });
});

describe("New workspace page", () => {
  async function createNamed(container: HTMLElement, name: string) {
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
      const key = Object.keys(input).find((property) => property.startsWith("__reactProps$"))!;
      (
        input as unknown as Record<
          string,
          { onChange: (event: { target: HTMLInputElement }) => void }
        >
      )[key]!.onChange({ target: input });
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
  }

  test("from the Workspaces list, a created workspace opens as its page there", async () => {
    const client = makeClient();
    const entered = mock((_workspaceId: string) => undefined);
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage
          workspaceId="workspace-a"
          view="new-workspace"
          onEnterWorkspace={entered}
        />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("Workspaces");
    await createNamed(view.container, "Research");
    expect(entered).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({
      to: "/workspaces/$workspaceId/organization",
      params: { workspaceId: "workspace-a" },
      search: { section: "workspaces", workspace: "ws-new" },
    });
    await view.unmount();
  });

  test("from the workspace picker, Back returns there and a created workspace opens itself", async () => {
    const client = makeClient();
    const entered = mock((_workspaceId: string) => undefined);
    const view = mount(null);
    await view.render(
      <Provider client={client}>
        <OrganizationWorkspacesPage
          workspaceId="workspace-a"
          view="new-workspace"
          returnTo={{ path: "/workspaces/workspace-a/sessions", label: "Design preview" }}
          onEnterWorkspace={entered}
        />
      </Provider>,
    );
    await flush();
    expect(view.container.textContent).toContain("New workspace");
    expect(view.container.textContent).toContain("Design preview");
    expect(view.container.textContent).toContain("A shared space for a team in Acme Robotics");
    await createNamed(view.container, "Research");
    expect(entered).toHaveBeenCalledWith("ws-new");
    expect(navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ search: { section: "workspaces", workspace: "ws-new" } }),
    );
    await view.unmount();
  });
});
