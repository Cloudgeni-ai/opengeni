import { describe, expect, test } from "bun:test";
import {
  buildMissingSecretAskCard,
  FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY,
  SECRET_REFERENCE_FAILURE_CODES,
  SecretReferenceError,
  secretUseApprovalHumanInput,
  type AccessGrant,
  type SecretReferenceFailure,
  type SecretResolver,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { mcpToolErrorOutput } from "@opengeni/runtime";
import { createSecretArgumentResolver } from "@opengeni/runtime/workspace-tool-gateway";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createWorkspaceToolGateway } from "@opengeni/tool-gateway";
import { createStaticSecretResolver } from "@opengeni/vaults/testing";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { isSecretReferenceRefusal } from "../src/mcp/tool-refusal";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const REFERENCE = "{{secret:Canary/password}}";

function approvalCard(surface: "mcp" | "run_on" | "file_write") {
  return secretUseApprovalHumanInput({
    id: "33333333-3333-4333-8333-333333333333",
    targets: [
      {
        vaultId: WORKSPACE,
        itemId: ACCOUNT,
        fieldKey: "password",
        fieldName: "password",
        vaultName: "Private",
        itemName: "Canary",
      },
    ],
    surface,
    toolName: surface === "mcp" ? "opengeni__run_on" : "run_on",
    destination: surface === "mcp" ? "opengeni" : "test-machine",
  });
}

function failure(code: "not_found" | "approval_required") {
  const failures: SecretReferenceFailure[] = [
    {
      raw: REFERENCE,
      code,
      message: code === "not_found" ? "Secret not found" : "This use needs approval",
    },
  ];
  return new SecretReferenceError(
    failures,
    code === "not_found" ? buildMissingSecretAskCard(failures, { hasActingHuman: true }) : null,
    code === "approval_required"
      ? { approvalId: "33333333-3333-4333-8333-333333333333", asked: true }
      : null,
  );
}

/** Render a failure through the real gateway's former literal-resolution path. */
async function literalGatewayFailure(error: SecretReferenceError, args: Record<string, unknown>) {
  const resolver: SecretResolver = {
    ...createStaticSecretResolver({}),
    resolve: async () => {
      throw error;
    },
  };
  let dispatched = false;
  const { catalog, gateway } = createWorkspaceToolGateway({
    accountId: ACCOUNT,
    workspaceId: WORKSPACE,
    generation: 1,
    resolveArguments: createSecretArgumentResolver({ resolver, modeFor: () => "literal" })!,
    definitions: [
      {
        identity: { serverId: "opengeni", toolName: "run_on" },
        source: "opengeni",
        modelName: "opengeni__run_on",
        description: "Run a one-off machine operation",
        approval: "none",
        inputSchema: {
          type: "object",
          properties: { target: { type: "string" }, op: { type: "object" } },
          required: ["target", "op"],
        },
        execute: () => {
          dispatched = true;
          throw new Error("Secret resolution must refuse before dispatch");
        },
      },
    ],
  });
  const prepared = await gateway.prepareCall({
    operationId: crypto.randomUUID(),
    catalogDigest: catalog.digest,
    identity: catalog.entries[0]!.identity,
    arguments: args,
    caller: { kind: "model", subjectId: "subject" },
  });
  const caught = await prepared.execute().catch((value) => value);
  expect(caught).toBe(error);
  expect(dispatched).toBe(false);
  return mcpToolErrorOutput(caught);
}

describe("run_on MCP secret failure envelope", () => {
  for (const kind of ["exec", "write"] as const) {
    for (const code of ["not_found", "approval_required"] as const) {
      test(`${kind} ${code}: byte-identical to the gateway envelope for the same error`, async () => {
        const error = failure(code);
        const grant: AccessGrant = {
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          subjectId: "worker:fixture",
          principalKind: "agent_attempt",
          permissions: ["sessions:control"],
          metadata: {
            sessionId: crypto.randomUUID(),
            turnId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            firstPartyMcpTools: ["run_on"],
            executionGeneration: 1,
          },
        };
        let touches = 0;
        const deps = {
          settings: testSettings({ sandboxBackend: "none", sandboxSelfhostedEnabled: true }),
          bus: new MemoryEventBus(),
          // Inject at the first handler dependency. The core run-on tests prove
          // that target-side resolution propagates this exact typed error with
          // no exec or file write; here we exercise the registered MCP adapter.
          db: new Proxy(
            {},
            {
              get() {
                touches += 1;
                throw error;
              },
            },
          ),
          workflowClient: {},
        } as unknown as ApiRouteDeps;
        const server = buildOpenGeniMcpServer(deps, grant);
        const handler = (
          server as unknown as {
            _registeredTools: Record<
              string,
              {
                handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
              }
            >;
          }
        )._registeredTools.run_on!.handler;
        const args = {
          target: "test-machine",
          op:
            kind === "exec"
              ? { kind, cmd: `use ${REFERENCE}` }
              : { kind, path: "out.txt", content: REFERENCE },
        };
        const { _meta, ...result } = (await handler(args, {})) as Record<string, unknown>;
        // Counted as a refused call; the mark never reaches the model.
        expect(_meta).toEqual({ [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: true });
        const expected = await literalGatewayFailure(error, args);
        expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
        expect(result).toEqual({
          isError: true,
          content: [{ type: "text", text: error.toModelOutput() }],
        });
        expect(touches).toBeGreaterThan(0);
      });
    }
  }

  test("a vault that isn't serving is a failure; every other reason is a refusal", () => {
    const counted = (failures: Partial<SecretReferenceFailure>[]) =>
      isSecretReferenceRefusal(
        new SecretReferenceError(
          failures.map((each) => ({ raw: REFERENCE, code: "not_found", message: "x", ...each })),
        ),
      );
    expect(SECRET_REFERENCE_FAILURE_CODES.filter((code) => !counted([{ code }]))).toEqual([
      "provider_unavailable",
      "provider_rate_limited",
      "provider_auth_expired",
    ]);
    // The turn's own allowance of vault requests, used up by a loop.
    expect(counted([{ code: "provider_rate_limited", attemptLimit: 50 }])).toBe(true);
    // One reference the vault couldn't answer makes the call a failure.
    expect(counted([{ code: "not_found" }, { code: "provider_unavailable" }])).toBe(false);
    expect(counted([])).toBe(false);
  });

  test("approval wording describes the target command or file write, not the generic connector", () => {
    expect(approvalCard("mcp").questions[0]!.prompt).toBe(
      "Allow the agent to use Canary › password in a call to opengeni?",
    );
    expect(approvalCard("run_on").questions[0]!.prompt).toBe(
      "Allow the agent to use Canary › password in a command on test-machine?",
    );
    expect(approvalCard("file_write").questions[0]!.prompt).toBe(
      "Allow the agent to use Canary › password in a file it writes?",
    );
    expect(approvalCard("run_on").questions[0]!.helpText).toContain("for run_on.");
    expect(approvalCard("mcp").questions[0]!.helpText).toContain("for opengeni__run_on.");
  });
});
