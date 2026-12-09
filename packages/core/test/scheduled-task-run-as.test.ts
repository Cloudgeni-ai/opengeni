import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { DEFAULT_FIRST_PARTY_MCP_PERMISSIONS, type AccessGrant } from "@opengeni/contracts";
import {
  assertScheduledTaskFitsWorkspaceRun,
  assertWorkspaceRunResourceScope,
  isSignedInSchedulePerson,
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunCreatorPermissions,
} from "../src/domain/scheduled-task-run-as";
import type { AccessGrantAuthorization } from "../src/access";

const WORKSPACE = "00000000-0000-4000-8000-0000000000aa";

function grant(overrides: Partial<AccessGrant> = {}): AccessGrant {
  return {
    accountId: "00000000-0000-4000-8000-0000000000bb",
    workspaceId: WORKSPACE,
    subjectId: "user:ada",
    principalKind: "human_session",
    permissions: ["scheduled_tasks:manage"],
    metadata: {},
    ...overrides,
  };
}

function status(work: () => void): number | null {
  try {
    work();
    return null;
  } catch (error) {
    return error instanceof HTTPException ? error.status : -1;
  }
}

describe("Runs as: The workspace", () => {
  test("a personal Connected Machine or Sandbox Environment is refused; workspace ones are fine", () => {
    expect(status(() => assertWorkspaceRunResourceScope("machine", "user"))).toBe(422);
    expect(status(() => assertWorkspaceRunResourceScope("rig", "user"))).toBe(422);
    expect(status(() => assertWorkspaceRunResourceScope("machine", "workspace"))).toBeNull();
    expect(status(() => assertWorkspaceRunResourceScope("rig", undefined))).toBeNull();
  });

  test("an Only me audience, a private chat and a creator lock are refused", () => {
    expect(status(() => assertScheduledTaskFitsWorkspaceRun({ agentConfig: {} }))).toBeNull();
    expect(
      status(() => assertScheduledTaskFitsWorkspaceRun({ agentConfig: {}, visibility: "private" })),
    ).toBe(422);
    expect(
      status(() => assertScheduledTaskFitsWorkspaceRun({ agentConfig: {}, privateChat: true })),
    ).toBe(422);
    expect(
      status(() => assertScheduledTaskFitsWorkspaceRun({ agentConfig: {}, creatorLocked: true })),
    ).toBe(422);
  });

  test("its runs never get Opengeni permissions the person lacks", () => {
    expect(
      workspaceRunCreatorPermissions(
        grant({ permissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS] }),
      ),
    ).toBeNull();
    const some = workspaceRunCreatorPermissions(grant({ permissions: ["sessions:read"] }));
    expect(some).toEqual(
      DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) => permission === "sessions:read"),
    );
  });

  test("its creator subject names the task, never a person", () => {
    expect(scheduledTaskWorkspaceRunSubjectId("task-1")).toBe("scheduled-task:task-1");
  });

  test("only a canonical signed-in session counts as a person", () => {
    const person: AccessGrantAuthorization = {
      grant: grant(),
      accountGrant: null,
      authenticatedSubjectId: "user:ada",
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
      canonicalLocalHumanSession: false,
    } as AccessGrantAuthorization;
    expect(isSignedInSchedulePerson(person, WORKSPACE)).toBe(true);
    expect(isSignedInSchedulePerson(person, "another-workspace")).toBe(false);
    expect(
      isSignedInSchedulePerson({ ...person, canonicalManagedHumanSession: false }, WORKSPACE),
    ).toBe(false);
    expect(
      isSignedInSchedulePerson(
        { ...person, grant: grant({ metadata: { delegated: true } }) },
        WORKSPACE,
      ),
    ).toBe(false);
  });
});
