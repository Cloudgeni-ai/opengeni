import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type AccessGrant,
  type FirstPartyMcpToolName,
  type Permission,
} from "@opengeni/contracts";
import { GOOGLE_DRIVE_PUBLICATION_SERVER_ID } from "@opengeni/contracts/google-drive";
import { testSettings } from "@opengeni/testing/settings";
import type { AccessGrantAuthorization } from "../src/access";
import {
  isScheduledTaskAccessRefreshHuman,
  orderScheduledTaskAccessAttention,
  planScheduledTaskPinnedAccounts,
  planScheduledTaskAccounts,
  planScheduledTaskConnectors,
  planScheduledTaskOpenGeniTools,
  scheduledTaskAccountPlanState,
  scheduledTaskAccessSource,
  scheduledTaskAttentionScope,
  scheduledTaskPolicyDriftHasChanges,
  scheduledTaskRunAccessFailures,
} from "../src/domain/scheduled-task-access";

const names = new Map([
  ["linear", "Linear"],
  ["gmail", "Gmail"],
  ["notion", "Notion"],
  ["slack", "Slack"],
]);

describe("scheduled task connector drift", () => {
  test("adds the workspace defaults a new schedule gets and names them", () => {
    const plan = planScheduledTaskConnectors({
      taskTools: [{ kind: "mcp", id: "linear" }],
      defaultTools: [
        { kind: "mcp", id: "linear", optional: true },
        { kind: "mcp", id: "gmail", optional: true },
        { kind: "mcp", id: "opengeni", optional: true },
      ],
      availableServerIds: new Set(["linear", "gmail", "opengeni"]),
      names,
    });
    expect(plan.missing).toEqual([{ id: "gmail", name: "Gmail" }]);
    expect(plan.unavailable).toEqual([]);
    // The task's own strict choice stays strict; the added default stays optional.
    expect(plan.tools).toEqual([
      { kind: "mcp", id: "linear" },
      { kind: "mcp", id: "gmail", optional: true },
    ]);
  });

  test("leaves out the defaults the owner chose to keep off, and only those", () => {
    const plan = planScheduledTaskConnectors({
      taskTools: [{ kind: "mcp", id: "linear" }],
      defaultTools: [
        { kind: "mcp", id: "gmail", optional: true },
        { kind: "mcp", id: "notion", optional: true },
      ],
      availableServerIds: new Set(["linear", "gmail", "notion"]),
      names,
      // A connector the task already has is never removed by leaving it out.
      leaveOut: new Set(["gmail", "linear"]),
    });
    expect(plan.missing).toEqual([{ id: "notion", name: "Notion" }]);
    expect(plan.tools).toEqual([
      { kind: "mcp", id: "linear" },
      { kind: "mcp", id: "notion", optional: true },
    ]);
  });

  test("drops only connectors the workspace no longer sets up and never removes a kept one", () => {
    const plan = planScheduledTaskConnectors({
      taskTools: [
        { kind: "mcp", id: "linear" },
        { kind: "mcp", id: "retired-crm" },
        { kind: "mcp", id: "opengeni" },
      ],
      defaultTools: [],
      availableServerIds: new Set(["linear"]),
      names,
    });
    expect(plan.unavailable).toEqual([{ id: "retired-crm", name: "retired-crm" }]);
    expect(plan.missing).toEqual([]);
    expect(plan.tools).toEqual([
      { kind: "mcp", id: "linear" },
      { kind: "mcp", id: "opengeni" },
    ]);
  });
});

describe("scheduled task pinned accounts", () => {
  const binding = (canonicalServerId: string, connectionId: string) => ({
    canonicalServerId,
    connectionId,
  });

  test("keeps a usable pin exactly", () => {
    const plan = planScheduledTaskPinnedAccounts({
      pins: [{ serverId: "linear", connectionId: "c-1" }],
      connectionServerIds: ["linear"],
      availableBindings: [binding("linear", "c-1"), binding("linear", "c-2")],
      names,
    });
    expect(plan).toEqual({
      kept: [{ serverId: "linear", connectionId: "c-1" }],
      unavailable: [],
      dropped: [],
    });
  });

  test("reports a pin that can no longer be used and never substitutes another account", () => {
    const plan = planScheduledTaskPinnedAccounts({
      pins: [{ serverId: "slack", connectionId: "revoked" }],
      connectionServerIds: ["slack"],
      availableBindings: [binding("slack", "reconnected")],
      names,
    });
    expect(plan.unavailable).toEqual([{ id: "slack", name: "Slack" }]);
    expect(plan.kept).toEqual([{ serverId: "slack", connectionId: "revoked" }]);
  });

  test("names a connector once when one of its two pins is gone", () => {
    const plan = planScheduledTaskPinnedAccounts({
      pins: [
        { serverId: "gmail", connectionId: "work" },
        { serverId: "gmail", connectionId: "gone" },
      ],
      connectionServerIds: ["gmail"],
      availableBindings: [binding("gmail", "work"), binding("gmail", "personal")],
      names,
    });
    expect(plan.unavailable).toEqual([{ id: "gmail", name: "Gmail" }]);
  });

  test("an unpinned connector is never reported, whatever accounts exist", () => {
    const plan = planScheduledTaskPinnedAccounts({
      pins: [],
      connectionServerIds: ["slack", "gmail"],
      availableBindings: [binding("slack", "s-1"), binding("gmail", "g-1")],
      names,
    });
    expect(plan).toEqual({ kept: [], unavailable: [], dropped: [] });
  });

  test("passes special surfaces through and drops pins for connectors the task no longer uses", () => {
    const plan = planScheduledTaskPinnedAccounts({
      pins: [
        { serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID, connectionId: "drive" },
        { serverId: "retired-crm", connectionId: "crm" },
      ],
      connectionServerIds: [],
      availableBindings: [],
      names,
    });
    expect(plan.kept).toEqual([
      { serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID, connectionId: "drive" },
    ]);
    expect(plan.dropped).toEqual([{ id: "retired-crm", name: "retired-crm" }]);
  });
});

describe("scheduled task account plan", () => {
  const account = (
    canonicalServerId: string,
    connectionId: string,
    subjectScope: "subject" | "workspace" = "subject",
  ) => ({
    canonicalServerId,
    connectionId,
    accountLabel: `${connectionId}@example.com`,
    subjectScope,
  });

  test("an unpinned connector lists every account the owner can use now", () => {
    const plan = planScheduledTaskAccounts({
      connectionServerIds: ["slack"],
      pins: [],
      bindings: [account("slack", "mine"), account("slack", "team", "workspace")],
      names,
    });
    expect(plan).toEqual({
      connectors: [
        {
          id: "slack",
          name: "Slack",
          state: "ready",
          mode: "default",
          accounts: [
            { connectionId: "mine", label: "mine@example.com", scope: "personal" },
            { connectionId: "team", label: "team@example.com", scope: "shared" },
          ],
          unavailablePins: [],
          signedOutAccounts: [],
        },
      ],
    });
  });

  test("a pinned connector uses only its pins and names the ones that are gone", () => {
    const plan = planScheduledTaskAccounts({
      connectionServerIds: ["gmail", "linear"],
      pins: [
        { serverId: "gmail", connectionId: "billing" },
        { serverId: "gmail", connectionId: "revoked" },
      ],
      bindings: [account("gmail", "billing"), account("gmail", "personal"), account("linear", "l")],
      names,
    });
    expect(plan.connectors).toEqual([
      {
        id: "gmail",
        name: "Gmail",
        state: "pin_unavailable",
        mode: "pinned",
        accounts: [{ connectionId: "billing", label: "billing@example.com", scope: "personal" }],
        unavailablePins: [{ connectionId: "revoked" }],
        signedOutAccounts: [],
      },
      {
        id: "linear",
        name: "Linear",
        state: "ready",
        mode: "default",
        accounts: [{ connectionId: "l", label: "l@example.com", scope: "personal" }],
        unavailablePins: [],
        signedOutAccounts: [],
      },
    ]);
  });

  test("a connector without a usable account is listed with none, and special surfaces are left out", () => {
    const plan = planScheduledTaskAccounts({
      connectionServerIds: ["notion", GOOGLE_DRIVE_PUBLICATION_SERVER_ID],
      pins: [{ serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID, connectionId: "drive" }],
      bindings: [account(GOOGLE_DRIVE_PUBLICATION_SERVER_ID, "drive")],
      names,
    });
    expect(plan.connectors).toEqual([
      {
        id: "notion",
        name: "Notion",
        state: "not_connected",
        mode: "default",
        accounts: [],
        unavailablePins: [],
        signedOutAccounts: [],
      },
    ]);
  });

  // Two connectors of one service read the same by name; the address and a
  // signed-out state tell them apart and say what to do.
  const signedOut = (
    canonicalServerId: string,
    connectionId: string,
    status: "needs_reauth" | "error" = "needs_reauth",
  ) => ({
    canonicalServerId,
    connectionId,
    accountLabel: `${connectionId}@contoso.com`,
    subjectScope: "subject" as const,
    status,
  });

  test("an expired sign-in reads as signed out, with the account and the connector's address", () => {
    const plan = planScheduledTaskAccounts({
      connectionServerIds: ["dynamics-sales", "dynamics-service"],
      pins: [],
      bindings: [account("dynamics-service", "service")],
      names: new Map([
        ["dynamics-sales", "Microsoft Dynamics"],
        ["dynamics-service", "Microsoft Dynamics"],
      ]),
      signedOut: [signedOut("dynamics-sales", "jorgen")],
      addresses: new Map([
        ["dynamics-sales", "contoso.crm4.dynamics.com"],
        ["dynamics-service", "contoso-service.crm4.dynamics.com"],
      ]),
    });
    expect(plan.connectors).toEqual([
      {
        id: "dynamics-sales",
        name: "Microsoft Dynamics",
        address: "contoso.crm4.dynamics.com",
        state: "signed_out",
        mode: "default",
        accounts: [],
        unavailablePins: [],
        signedOutAccounts: [
          {
            connectionId: "jorgen",
            label: "jorgen@contoso.com",
            scope: "personal",
            status: "needs_reauth",
          },
        ],
      },
      {
        id: "dynamics-service",
        name: "Microsoft Dynamics",
        address: "contoso-service.crm4.dynamics.com",
        state: "ready",
        mode: "default",
        accounts: [{ connectionId: "service", label: "service@example.com", scope: "personal" }],
        unavailablePins: [],
        signedOutAccounts: [],
      },
    ]);
  });

  test("a pinned connector names only its own signed-out pins", () => {
    const plan = planScheduledTaskAccounts({
      connectionServerIds: ["gmail"],
      pins: [{ serverId: "gmail", connectionId: "billing" }],
      bindings: [account("gmail", "personal")],
      names,
      signedOut: [signedOut("gmail", "billing", "error"), signedOut("gmail", "other")],
    });
    expect(plan.connectors[0]).toMatchObject({
      state: "signed_out",
      mode: "pinned",
      accounts: [],
      unavailablePins: [{ connectionId: "billing" }],
      signedOutAccounts: [
        { connectionId: "billing", label: "billing@contoso.com", status: "error" },
      ],
    });
    expect(plan.connectors[0]).not.toHaveProperty("address");
  });

  test("the state says the one thing that explains the connector", () => {
    const state = (input: Partial<Parameters<typeof scheduledTaskAccountPlanState>[0]>) =>
      scheduledTaskAccountPlanState({
        pinned: false,
        accounts: 0,
        unavailablePins: [],
        signedOut: [],
        ...input,
      });
    expect(state({})).toBe("not_connected");
    expect(state({ accounts: 1 })).toBe("ready");
    // In Default, a working account is enough; a signed-out one only explains none.
    expect(state({ accounts: 1, signedOut: ["a"] })).toBe("ready");
    expect(state({ signedOut: ["a"] })).toBe("signed_out");
    // With pins, a signed-out pin is the fix to name, before a pin that is simply gone.
    expect(state({ pinned: true, accounts: 1 })).toBe("ready");
    expect(state({ pinned: true, unavailablePins: ["gone"] })).toBe("pin_unavailable");
    expect(state({ pinned: true, unavailablePins: ["gone", "a"], signedOut: ["a"] })).toBe(
      "signed_out",
    );
    expect(state({ pinned: true })).toBe("not_connected");
  });
});

describe("agent-created task Opengeni tools (migration 0428 creator policy)", () => {
  const settings = testSettings({
    defaultFirstPartyMcpTools: ["sessions_list", "rig_list", "browser_read"],
  });
  // The API passes its MCP registration table; this mirrors those three rows.
  const requirements: Partial<Record<FirstPartyMcpToolName, Permission[]>> = {
    sessions_list: ["sessions:read"],
    rig_list: ["rigs:use"],
    browser_read: ["sessions:read"],
  };
  const permissionsRequiredByTools = (tools: readonly FirstPartyMcpToolName[]) =>
    tools.flatMap((tool) => requirements[tool] ?? []);

  test("a human-created task has no frozen policy and nothing to refresh", () => {
    expect(
      planScheduledTaskOpenGeniTools({
        creatorPolicy: { firstPartyMcpTools: null, firstPartyMcpPermissions: null },
        settings,
        grantPermissions: ["workspace:admin"],
        permissionsRequiredByTools,
      }),
    ).toEqual({ missing: [], policy: null });
  });

  test("names the newer default tools and adds only what they need, within the person's grant", () => {
    const frozenPermissions = ["sessions:read", "secrets:read"] as Permission[];
    const personHolds: Permission[] = ["sessions:read", "files:read", "rigs:use"];
    const plan = planScheduledTaskOpenGeniTools({
      creatorPolicy: {
        firstPartyMcpTools: ["sessions_list"] as FirstPartyMcpToolName[],
        firstPartyMcpPermissions: frozenPermissions,
      },
      settings,
      grantPermissions: personHolds,
      permissionsRequiredByTools,
    });
    expect(plan.missing).toEqual(["rig_list", "browser_read"]);
    expect(plan.policy?.firstPartyMcpTools).toEqual(["sessions_list", "rig_list", "browser_read"]);
    // A frozen permission the person lacks is dropped; rig_list's rigs:use is
    // added; files:read is held by the person but no added tool needs it.
    expect(plan.policy?.firstPartyMcpPermissions).toEqual(["sessions:read", "rigs:use"]);
  });

  test("a tool's permission the person does not hold is not added", () => {
    const plan = planScheduledTaskOpenGeniTools({
      creatorPolicy: {
        firstPartyMcpTools: ["sessions_list"] as FirstPartyMcpToolName[],
        firstPartyMcpPermissions: ["sessions:read"],
      },
      settings,
      grantPermissions: ["sessions:read"],
      permissionsRequiredByTools,
    });
    expect(plan.missing).toEqual(["rig_list", "browser_read"]);
    expect(plan.policy?.firstPartyMcpPermissions).toEqual(["sessions:read"]);
  });
  test("an explicit admin permission cannot widen scheduled task tools on refresh", () => {
    const plan = planScheduledTaskOpenGeniTools({
      creatorPolicy: {
        firstPartyMcpTools: ["sessions_list"],
        firstPartyMcpPermissions: ["sessions:read", "rigs:use"],
      },
      settings,
      grantPermissions: ["workspace:admin", "sessions:read"],
      grantPermissionMode: "explicit",
      permissionsRequiredByTools,
    });
    expect(plan.policy?.firstPartyMcpPermissions).toEqual(["sessions:read"]);
  });

  test("a narrowed permission boundary is never lifted when no tool is added", () => {
    // An operator-narrowed session (read-only here) created the task. The
    // refreshing person holds everything, but the refresh adds no tool, so it
    // must not hand the schedule the rest of the default worker set.
    expect(
      planScheduledTaskOpenGeniTools({
        creatorPolicy: {
          firstPartyMcpTools: ["sessions_list", "rig_list", "browser_read"],
          firstPartyMcpPermissions: ["sessions:read"],
        },
        settings,
        grantPermissions: ["workspace:admin"],
        permissionsRequiredByTools,
      }),
    ).toEqual({ missing: [], policy: null });
  });

  test("a tool the owner kept off is neither added nor given its permissions", () => {
    const plan = planScheduledTaskOpenGeniTools({
      creatorPolicy: {
        firstPartyMcpTools: ["sessions_list"] as FirstPartyMcpToolName[],
        firstPartyMcpPermissions: ["sessions:read"],
      },
      settings,
      grantPermissions: ["sessions:read", "rigs:use"],
      permissionsRequiredByTools,
      leaveOut: new Set<FirstPartyMcpToolName>(["rig_list"]),
    });
    expect(plan.missing).toEqual(["browser_read"]);
    expect(plan.policy?.firstPartyMcpTools).toEqual(["sessions_list", "browser_read"]);
    expect(plan.policy?.firstPartyMcpPermissions).toEqual(["sessions:read"]);
    // Keeping every new tool off leaves nothing to change.
    expect(
      planScheduledTaskOpenGeniTools({
        creatorPolicy: {
          firstPartyMcpTools: ["sessions_list"] as FirstPartyMcpToolName[],
          firstPartyMcpPermissions: ["sessions:read"],
        },
        settings,
        grantPermissions: ["sessions:read", "rigs:use"],
        permissionsRequiredByTools,
        leaveOut: new Set<FirstPartyMcpToolName>(["rig_list", "browser_read"]),
      }),
    ).toEqual({ missing: [], policy: null });
  });

  test("an up-to-date policy the person fully holds is left alone", () => {
    const tools = ["sessions_list", "rig_list", "browser_read"] as FirstPartyMcpToolName[];
    const permissions = [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS] as Permission[];
    expect(
      planScheduledTaskOpenGeniTools({
        creatorPolicy: { firstPartyMcpTools: tools, firstPartyMcpPermissions: permissions },
        settings,
        grantPermissions: ["workspace:admin"],
        permissionsRequiredByTools,
      }),
    ).toEqual({ missing: [], policy: null });
  });
});

describe("scheduled run access failures", () => {
  test("folds a run's auth-needed facts per connector and reason, leaving setup suggestions out", () => {
    const failures = scheduledTaskRunAccessFailures(
      [
        {
          occurredAt: "2026-09-17T08:00:10.000Z",
          payload: {
            serverId: "slack__acct",
            canonicalServerId: "slack",
            providerDomain: "slack.com",
            reason: "personal_authority_unavailable",
            toolName: "slack_send_message",
          },
        },
        {
          occurredAt: "2026-09-17T08:00:05.000Z",
          payload: {
            serverId: "slack",
            providerDomain: "slack.com",
            reason: "personal_authority_unavailable",
          },
        },
        {
          occurredAt: "2026-09-17T08:00:20.000Z",
          payload: { serverId: "crm", providerDomain: "crm.example.com", reason: "expired" },
        },
        {
          occurredAt: "2026-09-17T08:00:30.000Z",
          payload: {
            serverId: "linear",
            providerDomain: "linear.app",
            reason: "missing_connection",
            capability: { id: "linear", action: "connect" },
          },
        },
        { occurredAt: "2026-09-17T08:00:40.000Z", payload: { malformed: true } },
      ],
      names,
    );
    expect(failures).toEqual([
      {
        serverId: "slack",
        name: "Slack",
        providerDomain: "slack.com",
        reason: "personal_authority_unavailable",
        count: 2,
        firstOccurredAt: "2026-09-17T08:00:05.000Z",
      },
      {
        serverId: "crm",
        name: "crm.example.com",
        providerDomain: "crm.example.com",
        reason: "expired",
        count: 1,
        firstOccurredAt: "2026-09-17T08:00:20.000Z",
      },
    ]);
  });

  test("a fixed-access account is reported by its exact account reason", () => {
    const failures = scheduledTaskRunAccessFailures(
      [
        {
          occurredAt: "2026-09-17T08:00:10.000Z",
          payload: {
            serverId: "gmail",
            providerDomain: "gmailmcp.googleapis.com",
            reason: "unsupported_auth",
            accountReason: "account_scope_fixed",
            toolName: "create_draft",
          },
        },
      ],
      names,
    );
    expect(failures.map((failure) => failure.reason)).toEqual(["account_scope_fixed"]);
  });
});

describe("who sees and refreshes scheduled task access", () => {
  const workspaceId = crypto.randomUUID();
  const grant = (overrides: Partial<AccessGrant> = {}): AccessGrant => ({
    accountId: crypto.randomUUID(),
    workspaceId,
    subjectId: "user:owner",
    principalKind: "human_session",
    permissions: ["scheduled_tasks:manage", "scheduled_tasks:run"],
    ...overrides,
  });
  const authorization = (
    overrides: Partial<AccessGrantAuthorization> = {},
    grantOverrides: Partial<AccessGrant> = {},
  ): AccessGrantAuthorization => ({
    grant: grant(grantOverrides),
    accountGrant: null,
    authenticatedSubjectId: grantOverrides.subjectId ?? "user:owner",
    contextIntegrity: true,
    canonicalManagedHumanSession: true,
    canonicalLocalHumanSession: false,
    ...overrides,
  });

  test("the owner sees its own task; another member, an agent or a delegated bearer does not", () => {
    const task = { ownerSubjectId: "user:owner" };
    expect(scheduledTaskAccessSource(task, grant())).toEqual({
      kind: "subject",
      subjectId: "user:owner",
      accountId: expect.any(String),
    });
    expect(scheduledTaskAccessSource(task, grant({ subjectId: "user:other" }))).toBeNull();
    expect(scheduledTaskAccessSource(task, grant({ principalKind: "agent_attempt" }))).toBeNull();
    expect(scheduledTaskAccessSource(task, grant({ metadata: { delegated: true } }))).toBeNull();
  });

  test("a task without an owner is visible to people who manage schedules", () => {
    const task = { ownerSubjectId: null };
    expect(scheduledTaskAccessSource(task, grant())).toEqual({ kind: "none" });
    expect(
      scheduledTaskAccessSource(task, grant({ permissions: ["scheduled_tasks:run"] })),
    ).toBeNull();
  });

  test("only a signed-in person may refresh, by provenance rather than grant shape", () => {
    expect(isScheduledTaskAccessRefreshHuman(authorization(), workspaceId)).toBe(true);
    expect(
      isScheduledTaskAccessRefreshHuman(
        authorization({ canonicalManagedHumanSession: false }),
        workspaceId,
      ),
    ).toBe(false);
    expect(
      isScheduledTaskAccessRefreshHuman(
        authorization({ canonicalManagedHumanSession: false }, { principalKind: "api_key" }),
        workspaceId,
      ),
    ).toBe(false);
    expect(
      isScheduledTaskAccessRefreshHuman(
        authorization({}, { metadata: { delegated: true } }),
        workspaceId,
      ),
    ).toBe(false);
    expect(
      isScheduledTaskAccessRefreshHuman(
        authorization({ authenticatedSubjectId: "user:someone-else" }),
        workspaceId,
      ),
    ).toBe(false);
    expect(isScheduledTaskAccessRefreshHuman(authorization(), crypto.randomUUID())).toBe(false);
    expect(
      isScheduledTaskAccessRefreshHuman(
        authorization(
          { canonicalManagedHumanSession: false, canonicalLocalHumanSession: true },
          { subjectId: "dev" },
        ),
        workspaceId,
      ),
    ).toBe(true);
  });

  test("a person is told about their own schedules, never every service schedule", () => {
    expect(scheduledTaskAttentionScope(grant())).toEqual({
      ownerSubjectId: "user:owner",
      includeOwnerless: false,
    });
    expect(
      scheduledTaskAttentionScope(grant({ principalKind: "api_key", subjectId: "api-key:1" })),
    ).toEqual({ ownerSubjectId: "api-key:1", includeOwnerless: true });
    expect(
      scheduledTaskAttentionScope(
        grant({ principalKind: "api_key", permissions: ["scheduled_tasks:run"] }),
      ),
    ).toEqual({ ownerSubjectId: "user:owner", includeOwnerless: false });
    expect(scheduledTaskAttentionScope(grant({ principalKind: "agent_attempt" }))).toBeNull();
    expect(scheduledTaskAttentionScope(grant({ metadata: { delegated: true } }))).toBeNull();
  });

  test("schedules that cannot start come first, then the newest failed runs", () => {
    const item = (
      taskId: string,
      firedAt: string | null,
      unavailable: boolean,
    ): Parameters<typeof orderScheduledTaskAccessAttention>[0][number] => ({
      taskId,
      taskName: taskId,
      executionDigest: "a".repeat(64),
      runId: firedAt ? crypto.randomUUID() : null,
      firedAt,
      failures: [],
      unavailableAccounts: unavailable ? [{ id: "linear", name: "Linear" }] : [],
    });
    expect(
      orderScheduledTaskAccessAttention([
        item("old-failure", "2026-09-10T08:00:00.000Z", false),
        item("blocked-b", null, true),
        item("new-failure", "2026-09-17T08:00:00.000Z", false),
        item("blocked-a", "2026-09-01T08:00:00.000Z", true),
      ]).map((entry) => entry.taskId),
    ).toEqual(["blocked-a", "blocked-b", "new-failure", "old-failure"]);
  });

  test("an empty report is not drift", () => {
    expect(
      scheduledTaskPolicyDriftHasChanges({
        missingConnectors: [],
        unavailableConnectors: [],
        missingOpenGeniTools: [],
        unavailableAccounts: [],
      }),
    ).toBe(false);
  });
});
