import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import type {
  SlackUserLinkAccessRequest,
  WorkspaceMember,
  WorkspaceMemberCandidate,
} from "@opengeni/react/app/types";

const workspaceA = "22222222-2222-4222-8222-222222222222";
const workspaceB = "33333333-3333-4333-8333-333333333333";

const slackRequest = {
  id: "11111111-1111-4111-8111-111111111111",
  workspaceId: workspaceA,
  workspaceDisplayName: "Workspace A",
  subjectLabel: "Slack Requester",
  status: "pending",
  version: 1,
  expiresAt: "2026-08-12T12:00:00.000Z",
  requestedAt: "2026-08-11T12:00:00.000Z",
  decidedAt: null,
  completedAt: null,
  createdAt: "2026-08-11T12:00:00.000Z",
  updatedAt: "2026-08-11T12:00:00.000Z",
} satisfies SlackUserLinkAccessRequest;

const callerMember = {
  subjectId: "user:caller",
  subjectLabel: "owner@example.com",
  role: "admin",
  permissions: ["workspace:read", "workspace:admin", "members:manage"],
  createdAt: "2026-08-10T12:00:00.000Z",
} satisfies WorkspaceMember;
const collaboratorMember = {
  subjectId: "user:collaborator",
  subjectLabel: "Ada Member",
  role: "viewer",
  permissions: [
    "workspace:read",
    "sessions:read",
    "stream:view",
    "files:read",
    "documents:search",
    "secrets:list",
    "connections:read",
    "rigs:use",
    "artifacts:read",
  ],
  createdAt: "2026-08-11T12:00:00.000Z",
} satisfies WorkspaceMember;
const listWorkspaceMembers = mock(async (): Promise<WorkspaceMember[]> => [
  callerMember,
  collaboratorMember,
]);
const candidateMember = {
  organizationMembershipId: "55555555-5555-4555-8555-555555555555",
  subjectId: "user:candidate",
  name: "Grace Hopper",
  email: "grace@example.com",
  organizationRole: "member",
} satisfies WorkspaceMemberCandidate;
const listWorkspaceMemberCandidates = mock(async (): Promise<WorkspaceMemberCandidate[]> => [
  candidateMember,
]);
const addWorkspaceMember = mock(async (): Promise<WorkspaceMember> => callerMember);
const updateWorkspaceMember = mock(async (): Promise<WorkspaceMember> => callerMember);
const removeWorkspaceMember = mock(async () => undefined);
const listSlackUserLinkAccessRequests = mock(
  async (_workspaceId: string): Promise<SlackUserLinkAccessRequest[]> => [slackRequest],
);
const approveSlackUserLinkAccessRequest = mock(async () => undefined);
const denySlackUserLinkAccessRequest = mock(async () => undefined);

const context = {
  client: {
    approveSlackUserLinkAccessRequest,
    addWorkspaceMember,
    denySlackUserLinkAccessRequest,
    listSlackUserLinkAccessRequests,
    listWorkspaceMemberCandidates,
    listWorkspaceMembers,
    removeWorkspaceMember,
    updateWorkspaceMember,
  },
  accessContext: { subjectId: "user:caller" },
};

mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("@tanstack/react-router", () => ({
  Link: ({
    children,
    className,
    to,
    search,
  }: {
    children: ReactNode;
    className?: string;
    to?: string;
    search?: { section?: string };
  }) => (
    <a href="#organization" className={className} data-to={to} data-section={search?.section}>
      {children}
    </a>
  ),
  useNavigate: () => () => undefined,
}));

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { MembersSection } = await import("./workspace-members-section");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  listWorkspaceMembers.mockClear();
  listWorkspaceMembers.mockImplementation(async () => [callerMember, collaboratorMember]);
  listWorkspaceMemberCandidates.mockClear();
  addWorkspaceMember.mockClear();
  updateWorkspaceMember.mockClear();
  removeWorkspaceMember.mockClear();
  listSlackUserLinkAccessRequests.mockClear();
  approveSlackUserLinkAccessRequest.mockClear();
  denySlackUserLinkAccessRequest.mockClear();
  listSlackUserLinkAccessRequests.mockImplementation(async () => [slackRequest]);
});

type AccessViewProp = import("./workspace-members-section").AccessView;

/** Whether a person's role control is locked (null when it isn't shown at all). */
function roleLocked(container: HTMLElement, name: string): boolean | null {
  const control = container.querySelector(`[aria-label^="Role for ${name}:"]`);
  return control ? control.hasAttribute("data-locked") : null;
}

async function renderMembers(
  canManage: boolean,
  workspaceId = workspaceA,
  view?: AccessViewProp,
  changesOwnAccess = false,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async (nextWorkspaceId: string, nextCanManage: boolean) => {
    await act(async () => {
      root.render(
        <MembersSection
          workspaceId={nextWorkspaceId}
          canManage={nextCanManage}
          changesOwnAccess={changesOwnAccess}
          {...(view !== undefined ? { view, onViewChange: () => undefined } : {})}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  await render(workspaceId, canManage);
  return {
    container,
    render,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("workspace access settings convergence", () => {
  test("lists the local owner and hides API-key subjects", async () => {
    listWorkspaceMembers.mockImplementation(async () => [
      {
        subjectId: "dev",
        subjectLabel: "Local dev",
        role: "owner",
        permissions: ["workspace:read", "workspace:admin", "members:manage"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
      {
        subjectId: "api_key:ci",
        subjectLabel: "CI key",
        role: "member",
        permissions: ["workspace:read"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
    ]);
    const rendered = await renderMembers(false);
    try {
      expect(rendered.container.textContent).toContain("Local dev");
      expect(rendered.container.textContent).toContain("Owner");
      expect(rendered.container.textContent).not.toContain("Custom access");
      expect(rendered.container.textContent).not.toContain("CI key");
      expect(rendered.container.textContent).not.toContain("No members yet");
    } finally {
      await rendered.unmount();
    }
  });

  test("lists everyone with access on the shared access list", async () => {
    const rendered = await renderMembers(true);
    try {
      const list = rendered.container.querySelector('ul[aria-label^="People with access"]');
      expect(list).not.toBeNull();
      expect(list?.textContent).toContain("owner@example.com");
      expect(list?.textContent).toContain("Ada Member");
      expect(rendered.container.textContent).toContain("To invite someone new to");
      // The workspace's list points to the organization's own list, by its name.
      const pointer = Array.from(rendered.container.querySelectorAll("a")).find(
        (link) => link.textContent === "Organization > Members",
      );
      expect(pointer?.getAttribute("data-to")).toBe("/workspaces/$workspaceId/organization");
      expect(pointer?.getAttribute("data-section")).toBe("people");
      expect(rendered.container.textContent).not.toContain("Organization > People");
      expect(rendered.container.textContent).not.toContain("Fine-tune");
      expect(rendered.container.textContent).not.toContain("permanently owned");
      expect(listWorkspaceMembers).toHaveBeenCalledWith(workspaceA);
      expect(updateWorkspaceMember).not.toHaveBeenCalled();
      expect(removeWorkspaceMember).not.toHaveBeenCalled();
    } finally {
      await rendered.unmount();
    }
  });

  test("always lists owners, and never as custom access", async () => {
    listWorkspaceMembers.mockImplementationOnce(async () => [
      {
        subjectId: "dev",
        subjectLabel: "Local dev",
        role: "owner",
        permissions: ["workspace:read", "workspace:admin", "members:manage", "billing:manage"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
      { ...collaboratorMember },
      {
        subjectId: "api_key:ci",
        subjectLabel: "CI key",
        role: "member",
        permissions: ["workspace:read"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
    ]);
    const rendered = await renderMembers(true);
    try {
      const text = rendered.container.textContent ?? "";
      expect(text).toContain("Local dev");
      expect(text).toContain("Owner");
      expect(text).not.toContain("Custom");
      // API keys live on the API keys page.
      expect(text).not.toContain("CI key");
    } finally {
      await rendered.unmount();
    }
  });

  test("adds existing organization members from the Add people page", async () => {
    const rendered = await renderMembers(true, workspaceA, { kind: "add" });
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(listWorkspaceMemberCandidates).toHaveBeenCalledWith(workspaceA);
      expect(document.body.textContent).toContain("Grace Hopper");
      expect(document.body.textContent).toContain("grace@example.com");
      expect(document.body.querySelector('input[type="email"]')).toBeNull();

      const checkbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
      await act(async () => checkbox?.click());
      const submit = Array.from(document.body.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Add 1 person",
      );
      expect(submit).toBeDefined();
      await act(async () => {
        submit?.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      expect(addWorkspaceMember).toHaveBeenCalledWith(
        workspaceA,
        expect.objectContaining({
          organizationMembershipId: candidateMember.organizationMembershipId,
          role: "member",
        }),
      );
    } finally {
      await rendered.unmount();
    }
  });

  test("a refused candidate list is not requested again when the page remounts", async () => {
    const { OpenGeniApiError } = await import("@opengeni/sdk");
    listWorkspaceMemberCandidates.mockImplementation(async () => {
      throw new OpenGeniApiError(403, '{"error":"workspace member management is not allowed"}');
    });
    try {
      for (let mount = 0; mount < 3; mount += 1) {
        const rendered = await renderMembers(true, workspaceB, { kind: "add" });
        try {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
          });
          expect(document.body.textContent).toContain("You can't add people");
        } finally {
          await rendered.unmount();
        }
      }
      expect(listWorkspaceMemberCandidates).toHaveBeenCalledTimes(1);
    } finally {
      listWorkspaceMemberCandidates.mockImplementation(async () => [candidateMember]);
    }
  });

  test("shows manager-only Slack access requests above the people", async () => {
    const rendered = await renderMembers(true);
    try {
      expect(listSlackUserLinkAccessRequests).toHaveBeenCalledWith(workspaceA);
      expect(rendered.container.textContent).toContain("Requests");
      expect(rendered.container.textContent).toContain("Slack Requester");
      expect(rendered.container.textContent).toContain("Review");
    } finally {
      await rendered.unmount();
    }
  });

  test("does not enumerate Slack requests without member-management authority", async () => {
    const rendered = await renderMembers(false);
    try {
      expect(listSlackUserLinkAccessRequests).not.toHaveBeenCalled();
      expect(listWorkspaceMembers).toHaveBeenCalledWith(workspaceA);
      expect(rendered.container.textContent).toContain("Only admins can change");
      expect(rendered.container.textContent).not.toContain("Slack Requester");
      expect(rendered.container.querySelector('[aria-label^="More actions"]')).toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("an organization admin who is a plain member changes their own role like anyone else's", async () => {
    const plainCaller = { ...collaboratorMember, subjectId: "user:caller", subjectLabel: "Bendik" };
    listWorkspaceMembers.mockImplementation(async () => [
      plainCaller,
      { ...callerMember, subjectId: "user:admin", subjectLabel: "Workspace admin" },
      { ...callerMember, subjectId: "user:admin-2", subjectLabel: "Second admin" },
    ]);
    const locked = (container: HTMLElement, name: string) => roleLocked(container, name);

    const workspaceOnly = await renderMembers(true);
    try {
      // Someone who manages people only through the workspace can't.
      expect(locked(workspaceOnly.container, "Bendik")).toBe(true);
      expect(locked(workspaceOnly.container, "Workspace admin")).toBe(false);
    } finally {
      await workspaceOnly.unmount();
    }

    const rendered = await renderMembers(true, workspaceA, undefined, true);
    try {
      expect(locked(rendered.container, "Bendik")).toBe(false);
      expect(rendered.container.textContent).not.toContain("You can't change your own role");
      // Their ⋯ offers Custom permissions too (removing themselves stays with
      // another admin; see toAccessMember).
      expect(
        rendered.container.querySelector('[aria-label="More actions for Bendik"]'),
      ).not.toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("the only member who manages people keeps that role, for everyone", async () => {
    listWorkspaceMembers.mockImplementation(async () => [
      { ...callerMember },
      { ...collaboratorMember },
    ]);
    const rendered = await renderMembers(true, workspaceA, undefined, true);
    try {
      expect(roleLocked(rendered.container, "owner@example.com")).toBe(true);
      expect(rendered.container.textContent).toContain("This workspace needs at least one admin.");
    } finally {
      await rendered.unmount();
    }

    // An API key that manages people counts, though it isn't listed here.
    listWorkspaceMembers.mockImplementation(async () => [
      { ...callerMember },
      { ...collaboratorMember },
      {
        subjectId: "api_key:ops",
        subjectLabel: "Ops key",
        role: "admin",
        permissions: ["workspace:admin"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
    ]);
    const withKey = await renderMembers(true, workspaceA, undefined, true);
    try {
      expect(roleLocked(withKey.container, "owner@example.com")).toBe(false);
      expect(withKey.container.textContent).not.toContain("Ops key");
    } finally {
      await withKey.unmount();
    }
  });

  test("a bookmarked Custom permissions link for the only admin opens the list instead", async () => {
    listWorkspaceMembers.mockImplementation(async () => [
      { ...callerMember, subjectId: "user:admin", subjectLabel: "Only admin" },
      { ...collaboratorMember },
    ]);
    const rendered = await renderMembers(true, workspaceA, {
      kind: "custom",
      subjectId: "user:admin",
    });
    try {
      expect(rendered.container.textContent).not.toContain("Custom permissions for Only admin");
      expect(rendered.container.textContent).toContain("This workspace needs at least one admin.");
    } finally {
      await rendered.unmount();
    }

    // API keys aren't listed here, so a link to one opens the list too.
    listWorkspaceMembers.mockImplementation(async () => [
      { ...callerMember },
      {
        subjectId: "api_key:ops",
        subjectLabel: "Ops key",
        role: "member",
        permissions: ["workspace:read"],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
    ]);
    const keyLink = await renderMembers(true, workspaceA, {
      kind: "custom",
      subjectId: "api_key:ops",
    });
    try {
      expect(keyLink.container.textContent).not.toContain("Custom permissions for");
      expect(keyLink.container.textContent).not.toContain("Ops key");
    } finally {
      await keyLink.unmount();
    }
  });

  test("a refused Slack request list leaves the section out, with no error", async () => {
    const { OpenGeniApiError } = await import("@opengeni/sdk");
    listSlackUserLinkAccessRequests.mockImplementation(async () => {
      throw new OpenGeniApiError(403, '{"error":"You don\'t have permission to do this."}');
    });
    const rendered = await renderMembers(true);
    try {
      expect(listSlackUserLinkAccessRequests).toHaveBeenCalledWith(workspaceA);
      expect(rendered.container.textContent).not.toContain("Couldn't load access requests");
      expect(rendered.container.textContent).not.toContain("Requests");
      expect(rendered.container.textContent).toContain("Ada Member");
    } finally {
      await rendered.unmount();
    }

    // Anything else still says so, with a retry.
    listSlackUserLinkAccessRequests.mockImplementation(async () => {
      throw new OpenGeniApiError(503, '{"error":"unavailable"}');
    });
    const failed = await renderMembers(true);
    try {
      expect(failed.container.textContent).toContain("Couldn't load access requests from Slack");
    } finally {
      await failed.unmount();
    }
  });

  test("discards a stale Slack response after switching workspaces", async () => {
    let resolveStale!: (value: SlackUserLinkAccessRequest[]) => void;
    const stale = new Promise<SlackUserLinkAccessRequest[]>((resolve) => {
      resolveStale = resolve;
    });
    const current = {
      ...slackRequest,
      id: "44444444-4444-4444-8444-444444444444",
      workspaceId: workspaceB,
      subjectLabel: "Current applicant",
    };
    listSlackUserLinkAccessRequests.mockImplementation((workspaceId) =>
      workspaceId === workspaceA ? stale : Promise.resolve([current]),
    );
    const rendered = await renderMembers(true, workspaceA);
    try {
      await rendered.render(workspaceB, true);
      expect(rendered.container.textContent).toContain("Current applicant");
      await act(async () => {
        resolveStale([slackRequest]);
        await stale;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(rendered.container.textContent).toContain("Current applicant");
      expect(rendered.container.textContent).not.toContain("Slack Requester");
    } finally {
      await rendered.unmount();
    }
  });
});
