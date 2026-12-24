import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import * as db from "@opengeni/db";
import type { OpenSuffixPendingToolCall } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { buildTurnAgent, type BuildTurnAgentDeps } from "../src/activities/agent-turn/agent-build";
import { plainAgentBuildReads } from "./fixtures/early-answers";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import { resultItemForOpenSuffixMember } from "../src/activities/open-suffix-resume";
import {
  buildOpenGeniAgent,
  type ConnectorActionPolicyHooks,
  extractOpenSuffixFromRunState,
  prepareAgentTools,
  runAgentStream,
} from "@opengeni/runtime";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";

// Execute the production builder. Only unrelated persistence is stubbed; MCP
// preparation, agent construction, approval interruption and replay remain real.
async function buildWorkerAgent(
  modelRunSettings: Settings,
  mcpServers: Settings["mcpServers"],
  prepared: Awaited<ReturnType<typeof prepareAgentTools>>,
  hooks: ConnectorActionPolicyHooks,
  model: ScriptedModel,
  approvedCall?: OpenSuffixPendingToolCall,
) {
  const context = createTurnContext({ settings: modelRunSettings, cancellationRequestedAt: null });
  context.eventing.preparedTools = prepared;
  const persistence = [
    spyOn(db, "getSandboxRecoveryDiscontinuity").mockResolvedValue(null),
    spyOn(db, "getWorkspaceVideoGenerationPolicy").mockResolvedValue({
      schemaVersion: 1,
      revision: 0,
      fundingSource: "workspace_gateway",
      enabledModelIds: [],
      defaultModelId: null,
    }),
    spyOn(db, "ensureSessionTurnContextSnapshots").mockImplementation(async (_db, input) => ({
      skillCatalog: input.catalog,
      governance: input.governance,
      layout: input.layout,
    })),
    spyOn(db, "listTurnOpenSuffixToolCalls").mockResolvedValue(approvedCall ? [approvedCall] : []),
  ];
  const builtSettings: Settings[] = [];
  try {
    // No sandbox, media, rig or database behavior is exercised by this fixture.
    const deps: Partial<BuildTurnAgentDeps> = {
      ...context,
      input: {
        accountId: "account",
        workspaceId: "workspace",
        sessionId: "session",
        attemptId: "attempt",
        workflowId: "workflow",
        workflowRunId: "workflow-run",
        trigger: { kind: "next" },
      },
      db: {} as BuildTurnAgentDeps["db"],
      turnStartReads: plainAgentBuildReads(),
      runtime: {
        buildAgent: (settings: Settings, resources, options) => {
          builtSettings.push(settings);
          return buildOpenGeniAgent(settings, resources, { ...options, model });
        },
      } as BuildTurnAgentDeps["runtime"],
      observability: createObservability(modelRunSettings, { component: "worker" }),
      objectStorage: null,
      media: {} as BuildTurnAgentDeps["media"],
      turn: {
        id: "turn",
        executionGeneration: 1,
        reasoningEffort: "low",
      } as BuildTurnAgentDeps["turn"],
      session: { id: "session" } as BuildTurnAgentDeps["session"],
      runSettings: modelRunSettings,
      mcpServers,
      skillCatalog: [],
      turnExecutionPolicy: {
        providerId: "openai",
        latencyMode: "standard",
      } as BuildTurnAgentDeps["turnExecutionPolicy"],
      runtimeResources: [],
      sandboxEnvironment: {},
      sandboxArtifactRuntime: { available: false, environment: {} },
      fileResourceDownloads: [],
      attemptConnectorActionBindings: [],
      connectorActionPolicy: hooks,
      modelInputPolicy: { inputFileMediaTypes: [], supportsImageInput: true },
      preparationIndependentToolNames: [],
      groupBoxBackend: "none",
      postToolPreparationStartedAt: performance.now(),
      trigger: (approvedCall
        ? {
            type: "user.approvalDecision",
            payload: { decision: "approve", approvalId: approvedCall.callId },
          }
        : { type: "user.message", payload: {} }) as BuildTurnAgentDeps["trigger"],
    };
    const result = await buildTurnAgent(deps as BuildTurnAgentDeps);
    expect(builtSettings).toHaveLength(1);
    expect(builtSettings[0]!.mcpServers).toEqual(mcpServers);
    expect({ ...builtSettings[0], mcpServers: modelRunSettings.mcpServers }).toEqual(
      modelRunSettings,
    );
    return result.agent;
  } finally {
    for (const spy of persistence) spy.mockRestore();
  }
}

test.each(["approve", "reject", "legacy approve", "legacy reject"] as const)(
  "account-qualified worker calls interrupt and %s after reconstruction",
  async (decision) => {
    const approve = decision.endsWith("approve");
    const mcp = startTestMcpServer();
    const otherMcp = startTestMcpServer();
    const serverId = `account-${"a".repeat(64)}`;
    const otherServerId = `account-${"b".repeat(64)}`;
    const canonical = testSettings({
      sandboxBackend: "none",
      webSearchEnabled: false,
      mcpServers: [
        {
          id: "documents",
          url: mcp.url,
          cacheToolsList: false,
          requireApproval: true,
          connectionRef: { connectionId: "connection-1", providerDomain: "example.test" },
        },
      ],
    });
    const routed = {
      ...canonical,
      mcpServers: [
        { ...canonical.mcpServers[0]!, id: serverId },
        {
          ...canonical.mcpServers[0]!,
          id: otherServerId,
          url: otherMcp.url,
          connectionRef: { connectionId: "connection-2", providerDomain: "example.test" },
        },
      ],
    };
    const acceptedCalls: string[] = [];
    const hooks: ConnectorActionPolicyHooks = {
      prepare: async () => ({ managed: true as const, decision: "ask" as const }),
      begin: async (call) => {
        acceptedCalls.push(`${call.serverId}:${call.connectionId}:${call.approvalId}`);
        return {
          allowed: true as const,
          managed: true as const,
          requestId: "request-1",
        };
      },
      complete: async () => {},
    };
    const prepare = () =>
      prepareAgentTools(
        routed,
        [serverId, otherServerId].map((id) => ({ kind: "mcp", id })),
        {
          accountId: "11111111-1111-4111-8111-111111111111",
          workspaceId: "22222222-2222-4222-8222-222222222222",
          sessionId: "33333333-3333-4333-8333-333333333333",
          turnId: "44444444-4444-4444-8444-444444444444",
          attemptId: "55555555-5555-4555-8555-555555555555",
          executionGeneration: 1,
          credentialSubjectId: "subject-a",
          resolveCredential: async (request) => ({
            status: "ok" as const,
            connectionId: request.serverId === serverId ? "connection-1" : "connection-2",
            headers: { authorization: "Bearer synthetic-token" },
          }),
          connectorActionPolicy: hooks,
        },
      );
    let prepared = await prepare();
    // A connected account's tool carries its connector and an account tag (no
    // connector label here, so `account`): `<namespace>__search_documents`.
    const currentName = () =>
      prepared.attemptToolCatalog!.entries.find(
        (entry) =>
          entry.identity.serverId === serverId && entry.identity.toolName === "search_documents",
      )!.modelName;
    try {
      expect(currentName()).toBe("account_aaaaaa__search_documents");
      const settings = canonical;
      const callId = "account-call";
      const agent = await buildWorkerAgent(
        settings,
        routed.mcpServers,
        prepared,
        hooks,
        new ScriptedModel([
          {
            output: [functionCall(currentName(), { query: "example" }, callId)],
          },
          { outputText: "done" },
        ]),
      );
      const result = await runAgentStream(agent, "Search documents", settings);
      for await (const _event of result.toStream()) {
        /* consume through interruption */
      }
      await result.completed;
      expect(mcp.calls).toHaveLength(0);
      expect(result.interruptions).toHaveLength(1);
      expect(otherMcp.calls).toHaveLength(0);
      // The pause stores the open call. A call stored before readable names
      // carries the tool's former digest name: it still runs the same
      // account's tool.
      const [member] = extractOpenSuffixFromRunState(result.state);
      if (!member) throw new Error("missing open call");
      const callItem = decision.startsWith("legacy")
        ? {
            ...member.callItem,
            name: createHash("sha256")
              .update(JSON.stringify([serverId, "search_documents"]))
              .digest("hex"),
          }
        : member.callItem;
      // Rebuild both the gateway and agent: no in-memory approval Set survives.
      await prepared.close();
      prepared = await prepare();
      await expect(
        prepared.attemptToolEnvironment!.callModel({
          modelName: currentName(),
          arguments: { query: "example" },
          subjectId: "worker:mcp-model",
        }),
      ).rejects.toMatchObject({ code: "approval_required" });
      const row: OpenSuffixPendingToolCall = {
        callId,
        callType: member.callType,
        callItem,
        interruptionKind: "approval",
        tiedReasoningItems: member.reasoningItems,
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      };
      const resumedAgent = await buildWorkerAgent(
        settings,
        routed.mcpServers,
        prepared,
        hooks,
        new ScriptedModel("done"),
        approve ? row : undefined,
      );
      const outcome = await resultItemForOpenSuffixMember({
        agent: resumedAgent,
        row,
        trigger: {
          type: "user.approvalDecision",
          payload: { approvalId: callId, decision: approve ? "approve" : "reject" },
        },
        humanInputResume: null,
        recordStart: async () => ({ accepted: true, started: true }),
      });
      if (!("resultItem" in outcome)) throw new Error("expected a finished call");
      expect(JSON.stringify(outcome.resultItem)).toContain(
        approve ? "example" : "This proposed tool call was not executed.",
      );
      expect(mcp.calls).toEqual(
        approve ? [{ tool: "search_documents", args: { query: "example" } }] : [],
      );
      expect(otherMcp.calls).toHaveLength(0);
      expect(acceptedCalls).toEqual(approve ? [`${serverId}:connection-1:${callId}`] : []);
    } finally {
      await prepared.close();
      mcp.close();
      otherMcp.close();
    }
  },
);
