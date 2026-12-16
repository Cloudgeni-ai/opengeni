import { expect, test } from "bun:test";
import {
  verifyEnrollToken,
  type AccessGrant,
  type FirstPartyMcpToolName,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE,
  connectedMachineCommandBaseUrl,
  provisionSandbox,
  type ApiRouteDeps,
} from "@opengeni/core";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

const name = "connected_machine_enroll_token";
const secret = "synthetic-enrollment-signing-secret";
const grant: AccessGrant = {
  accountId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  subjectId: "user:test",
  principalKind: "human_session",
  permissions: ["enrollments:manage"],
};
function setup(
  overrides: Record<string, unknown> = {},
  authority = grant,
  toolName: string = name,
) {
  const deps = {
    settings: testSettings({
      sandboxSelfhostedEnabled: true,
      publicBaseUrl: "https://control.example.test/",
      enrollmentSigningSecret: secret,
      ...overrides,
    }),
    db: {},
    bus: new MemoryEventBus(),
    workflowClient: {},
    objectStorage: null,
  } as unknown as ApiRouteDeps;
  const server = buildOpenGeniMcpServer(deps, authority);
  return (
    server as unknown as {
      _registeredTools: Record<
        string,
        {
          handler: (
            args: Record<string, unknown>,
            extra: unknown,
          ) => Promise<{ content: { text: string }[] }>;
        }
      >;
    }
  )._registeredTools[toolName];
}

test("enrollment tool uses existing permission and feature gates", () => {
  expect(setup()).toBeDefined();
  expect(setup({}, { ...grant, permissions: ["sessions:control"] })).toBeUndefined();
  expect(setup({ sandboxSelfhostedEnabled: false })).toBeUndefined();
});

test("agent enrollment tool respects exact signed selection without widening permissions", () => {
  const agent: AccessGrant = {
    ...grant,
    principalKind: "agent_attempt",
    metadata: {
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      firstPartyMcpTools: [name as FirstPartyMcpToolName],
    },
  };
  expect(setup({}, agent)).toBeDefined();
  expect(setup({}, { ...agent, permissions: ["sessions:control"] })).toBeUndefined();
  expect(
    setup({}, { ...agent, metadata: { ...agent.metadata, firstPartyMcpTools: [] } }),
  ).toBeUndefined();
});

test("enrollment tool returns bound expiring token and exact deployment commands", async () => {
  for (const allowScreenControl of [false, true]) {
    const result = await setup()!.handler(
      { allowScreenControl, workspaceId: crypto.randomUUID() },
      {},
    );
    const output = JSON.parse(result.content[0]!.text);
    const claims = await verifyEnrollToken(secret, output.token);
    expect(claims).toMatchObject({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      allowScreenControl,
    });
    expect(output.expiresInSeconds).toBe(3600);
    expect(Date.parse(output.expiresAt)).toBe(claims!.exp * 1000);
    expect(await verifyEnrollToken(secret, output.token, claims!.exp + 1)).toBeNull();
    expect(output.installCommandUnix).toContain("https://control.example.test/install.sh");
    expect(output.installCommandUnix).toContain(output.token);
    expect(output.installCommandWindows).toContain("https://control.example.test/install.ps1");
    expect(output.installCommandWindows).toContain(output.token);
  }
});

test("screen control defaults off and tokens cannot be verified with another secret", async () => {
  const result = await setup()!.handler({}, {});
  const output = JSON.parse(result.content[0]!.text);
  expect(await verifyEnrollToken(secret, output.token)).toMatchObject({
    allowScreenControl: false,
  });
  expect(await verifyEnrollToken("other-deployment-secret", output.token)).toBeNull();
});

test("enrollment tool fails without signing configuration", async () => {
  await expect(
    setup({ enrollmentSigningSecret: undefined, delegationSecret: undefined })!.handler({}, {}),
  ).rejects.toThrow("enrollment credential plane is not configured");
});

// A self-hosted deployment must never hand out a command that installs from, or
// enrolls against, the hosted service.
test("without a public base URL the tools refuse instead of naming the hosted service", async () => {
  // Refused before a token is minted: the missing signing secret is never reached.
  const refusal = setup({
    publicBaseUrl: undefined,
    enrollmentSigningSecret: undefined,
    delegationSecret: undefined,
  })!.handler({}, {});
  await expect(refusal).rejects.toThrow(CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE);
  await expect(setup({ publicBaseUrl: undefined })!.handler({}, {})).rejects.toThrow(
    "OPENGENI_PUBLIC_BASE_URL",
  );
  expect(CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE).not.toContain("app.opengeni.ai");

  // sandbox_provision's own command, with nothing read from the database first.
  await expect(
    provisionSandbox(
      { db: {} as never, settings: testSettings({ publicBaseUrl: undefined }) },
      { accountId: grant.accountId, workspaceId: grant.workspaceId } as never,
      { kind: "selfhosted" },
    ),
  ).rejects.toThrow(CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE);

  expect(() => connectedMachineCommandBaseUrl({ publicBaseUrl: undefined })).toThrow();
  expect(connectedMachineCommandBaseUrl({ publicBaseUrl: "https://control.example.test//" })).toBe(
    "https://control.example.test",
  );
});

test("screen-control tool is open to agents with the same machine permission", () => {
  const tool = "connected_machine_enable_screen_control";
  expect(setup({}, grant, tool)).toBeDefined();
  expect(setup({}, { ...grant, permissions: ["sessions:control"] }, tool)).toBeUndefined();
  expect(setup({ sandboxSelfhostedEnabled: false }, grant, tool)).toBeUndefined();
  const agent: AccessGrant = {
    ...grant,
    principalKind: "agent_attempt",
    metadata: {
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      firstPartyMcpTools: [tool as FirstPartyMcpToolName],
    },
  };
  expect(setup({}, agent, tool)).toBeDefined();
});
