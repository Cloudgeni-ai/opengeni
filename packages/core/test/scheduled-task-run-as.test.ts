import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { DEFAULT_FIRST_PARTY_MCP_PERMISSIONS, type AccessGrant } from "@opengeni/contracts";
import {
  assertScheduledTaskFitsWorkspaceRun,
  assertWorkspaceRunResourceScope,
  isSignedInSchedulePerson,
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunCreatorPermissions,
  workspaceRunTargetExceedsCeiling,
} from "../src/domain/scheduled-task-run-as";
import type { AccessGrantAuthorization } from "../src/access";
import { scheduledTaskAuthorityUpdateForGrant } from "../src/domain/scheduled-tasks/update";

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
  test("an existing chat is compared with legacy permission names counted as current ones", () => {
    const ceiling = ["workspace:read", "secrets:use"] as const;
    // An older chat still stores the legacy name of a permission the schedule holds.
    expect(
      workspaceRunTargetExceedsCeiling(
        { firstPartyMcpPermissions: ["workspace:read", "variable-sets:use"] },
        [...ceiling],
      ),
    ).toBe(false);
    expect(
      workspaceRunTargetExceedsCeiling({ firstPartyMcpPermissions: ["secrets:use"] }, [
        "variable-sets:use",
      ]),
    ).toBe(false);
    expect(
      workspaceRunTargetExceedsCeiling(
        { firstPartyMcpPermissions: ["workspace:read", "variable-sets:use", "sessions:control"] },
        [...ceiling],
      ),
    ).toBe(true);
    expect(workspaceRunTargetExceedsCeiling(null, [...ceiling])).toBe(false);
  });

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

  test("an edit by a person or their agent keeps a schedule nobody owns under its own service subject", () => {
    const ownerless = { id: "task-1", ownerSubjectId: null };
    const serviceUpdate = {
      refreshPersonalResourceAuthority: true,
      authorityUpdatedBy: {
        kind: "service",
        subjectId: "scheduled-task:task-1",
        label: "Ada Berg",
      },
      authorityUpdatedByContext: {},
      authorityUpdatedByActor: null,
    };
    const person = grant({ subjectLabel: "Ada Berg" });
    expect(scheduledTaskAuthorityUpdateForGrant(person, ownerless)).toEqual(serviceUpdate);
    // Her agent's attempt: recording it would make her the revision's
    // authority, and the worker refuses every run of an ownerless schedule
    // whose authority names someone.
    const agent = grant({
      subjectLabel: "Ada Berg",
      metadata: {
        sessionId: "00000000-0000-4000-8000-0000000000c1",
        turnId: "00000000-0000-4000-8000-0000000000c2",
        attemptId: "00000000-0000-4000-8000-0000000000c3",
        executionGeneration: 1,
      },
    });
    expect(scheduledTaskAuthorityUpdateForGrant(agent, ownerless)).toEqual(serviceUpdate);
    // An owned schedule still records its editor, person or agent.
    const owned = { id: "task-1", ownerSubjectId: "user:ada" };
    expect(scheduledTaskAuthorityUpdateForGrant(person, owned).authorityUpdatedBy).toMatchObject({
      kind: "subject",
      subjectId: "user:ada",
    });
    expect(
      scheduledTaskAuthorityUpdateForGrant(agent, owned).authorityUpdatedByActor,
    ).toMatchObject({ type: "agent_attempt" });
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
