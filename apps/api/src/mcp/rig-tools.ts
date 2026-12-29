import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant, Permission } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  promoteVerifiedDefinitionEditChangeForApi,
  proposeRigChangeForApi,
  requireLiveAgentAttemptAuthorization,
  requireRigChangeForApi,
  requireRigForApi,
  rigChangeVerificationWorkflowId,
} from "@opengeni/core";
import {
  RigChangeTransitionError,
  beginRigChangeVerificationAttempt,
  listRigChangeMonitoringSummaries,
  listRigVersionMonitoringSummaries,
  listRigs,
} from "@opengeni/db";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { mcpMutationReceipt } from "./receipts";
import { boundRigDetailMcp } from "./session-view";
import { ToolRefusal } from "./tool-refusal";
import type { JsonResult } from "./tool-support";

async function beginMcpRigVerificationAttempt(
  deps: ApiRouteDeps,
  workspaceId: string,
  changeId: string,
) {
  try {
    return await beginRigChangeVerificationAttempt(deps.db, workspaceId, changeId, {
      startedAt: new Date().toISOString(),
      allowAlreadyVerifying: true,
    });
  } catch (error) {
    if (error instanceof RigChangeTransitionError) {
      throw new ToolRefusal(error.message, { cause: error });
    }
    throw error;
  }
}

function verificationAttempt(change: {
  verification?: Record<string, unknown> | null;
}): number | string {
  return typeof change.verification?.attempt === "number"
    ? change.verification.attempt
    : crypto.randomUUID();
}

const rigGetInput = {
  rigId: z4.string().uuid(),
  versionLimit: z4.number().int().positive().optional(),
  changeLimit: z4.number().int().positive().optional(),
};

const rigProposeChangeInput = {
  rigId: z4.string().uuid(),
  command: z4.string().min(1).max(8192),
  note: z4.string().max(2000).optional(),
};

const rigVerifyInput = {
  rigId: z4.string().uuid(),
  changeId: z4.string().uuid().optional(),
};

const rigPromoteInput = {
  rigId: z4.string().uuid(),
  changeId: z4.string().uuid(),
};

export function registerRigTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  sessionId: string | null,
  json: JsonResult,
): void {
  const resourceGrant = async (): Promise<AccessGrant> => {
    if (!sessionId || exactAgentAttemptClaims(grant) === null) return grant;
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
    return actor.initiatingHumanSubjectId
      ? { ...grant, subjectId: actor.initiatingHumanSubjectId }
      : grant;
  };
  const requireMutableRig = async (rigId: string) => {
    const rig = await requireRigForApi(deps.db, await resourceGrant(), rigId);
    if (rig.scope === "organization") {
      throw new Error(
        "Organization sandbox environment mutation requires account-admin authority through the authenticated REST surface.",
      );
    }
    return rig;
  };
  if (can("rigs:use")) {
    server.registerTool(
      "rig_list",
      {
        description: "List workspace sandbox environments and their active versions.",
        inputSchema: {},
      },
      async () => json({ rigs: await listRigs(deps.db, await resourceGrant()) }),
    );

    server.registerTool(
      "rig_get",
      {
        description:
          "Get one sandbox environment's bounded active definition plus compact historical version/change summaries. Historical setup scripts, checks, payloads, and verification logs are represented by counts/byte facts rather than copied into model context; use the access-controlled REST detail endpoints for exact retained definitions.",
        inputSchema: rigGetInput,
      },
      async ({ rigId, versionLimit, changeLimit }) => {
        const rig = await requireRigForApi(deps.db, await resourceGrant(), rigId);
        const [versions, changes] = await Promise.all([
          listRigVersionMonitoringSummaries(
            deps.db,
            rig.workspaceId,
            rig.id,
            boundedRigHistoryLimit(versionLimit),
          ),
          listRigChangeMonitoringSummaries(
            deps.db,
            rig.workspaceId,
            rig.id,
            boundedRigHistoryLimit(changeLimit),
          ),
        ]);
        return json(boundRigDetailMcp(rig, versions, changes));
      },
    );

    server.registerTool(
      "rig_propose_change",
      {
        description:
          "Propose an additive sandbox environment setup command for clean verification. Use the exact command that already worked in this sandbox.",
        inputSchema: rigProposeChangeInput,
      },
      async ({ rigId, command, note }) => {
        const rig = await requireMutableRig(rigId);
        const originGrant = { ...(await resourceGrant()), workspaceId: rig.workspaceId };
        const change = await proposeRigChangeForApi(
          { db: deps.db },
          originGrant,
          rig,
          {
            kind: "setup_append",
            payload: { command, ...(note ? { note } : {}) },
          },
          sessionId ? { proposedBy: `session:${sessionId}` } : {},
        );
        const verifying = await beginMcpRigVerificationAttempt(deps, rig.workspaceId, change.id);
        const attempt = verificationAttempt(verifying);
        try {
          await deps.workflowClient.startRigVerification({
            workspaceId: rig.workspaceId,
            changeId: change.id,
            workflowId: rigChangeVerificationWorkflowId(change.id, attempt),
          });
        } catch {
          return json(
            mcpMutationReceipt({
              operation: "rig_propose_change",
              committed: true,
              outcome: "partial_failure",
              changed: true,
              resource: {
                type: "rig_change",
                id: verifying.id,
                version: verifying.updatedAt,
                state: verifying.status,
              },
              relatedResources: [{ type: "rig", id: rig.id }],
              timestamp: verifying.updatedAt,
              idempotency: { status: "not_supported" },
              partialFailure: {
                stage: "verification_workflow_start",
                retryable: true,
              },
              warnings: [
                "The sandbox environment change and verifying transition committed, but verification workflow start failed.",
              ],
              facts: { verificationAttempt: attempt },
              nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
            }),
          );
        }
        return json(
          mcpMutationReceipt({
            operation: "rig_propose_change",
            committed: true,
            outcome: "created",
            changed: true,
            resource: {
              type: "rig_change",
              id: verifying.id,
              version: verifying.updatedAt,
              state: verifying.status,
            },
            relatedResources: [{ type: "rig", id: rig.id }],
            timestamp: verifying.updatedAt,
            idempotency: { status: "not_supported" },
            facts: { verificationStarted: true, verificationAttempt: attempt },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );

    server.registerTool(
      "rig_verify",
      {
        description:
          "Trigger sandbox environment verification. Pass changeId for a proposed change, or omit it to re-verify the active version's checks.",
        inputSchema: rigVerifyInput,
      },
      async ({ rigId, changeId }) => {
        const rig = await requireMutableRig(rigId);
        if (changeId) {
          const change = await requireRigChangeForApi(deps.db, rig.workspaceId, rig.id, changeId);
          const verifying = await beginMcpRigVerificationAttempt(deps, rig.workspaceId, change.id);
          const attempt = verificationAttempt(verifying);
          try {
            await deps.workflowClient.startRigVerification({
              workspaceId: rig.workspaceId,
              changeId: change.id,
              workflowId: rigChangeVerificationWorkflowId(change.id, attempt),
            });
          } catch {
            return json(
              mcpMutationReceipt({
                operation: "rig_verify",
                committed: true,
                outcome: "partial_failure",
                changed: true,
                resource: {
                  type: "rig_change",
                  id: verifying.id,
                  version: verifying.updatedAt,
                  state: verifying.status,
                },
                relatedResources: [{ type: "rig", id: rig.id }],
                timestamp: verifying.updatedAt,
                idempotency: { status: "not_supported" },
                partialFailure: {
                  stage: "verification_workflow_start",
                  retryable: true,
                },
                warnings: [
                  "The verifying transition committed, but verification workflow start failed.",
                ],
                facts: { verificationAttempt: attempt },
                nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
              }),
            );
          }
          return json(
            mcpMutationReceipt({
              operation: "rig_verify",
              committed: true,
              outcome: "accepted",
              changed: true,
              resource: {
                type: "rig_change",
                id: verifying.id,
                version: verifying.updatedAt,
                state: verifying.status,
              },
              relatedResources: [{ type: "rig", id: rig.id }],
              timestamp: verifying.updatedAt,
              idempotency: { status: "not_supported" },
              facts: {
                verificationStarted: true,
                verificationAttempt: attempt,
              },
              nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
            }),
          );
        }
        if (!rig.activeVersion) {
          throw new ToolRefusal("sandbox environment has no active version");
        }
        await deps.workflowClient.startRigVerification({
          workspaceId: rig.workspaceId,
          versionId: rig.activeVersion.id,
          workflowId: `rig-verification-version-${rig.activeVersion.id}-${crypto.randomUUID()}`,
        });
        return json(
          mcpMutationReceipt({
            operation: "rig_verify",
            committed: true,
            outcome: "accepted",
            changed: true,
            resource: {
              type: "rig_version",
              id: rig.activeVersion.id,
              version: rig.activeVersion.version,
              state: "verification_started",
            },
            relatedResources: [{ type: "rig", id: rig.id }],
            idempotency: { status: "not_supported" },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );
  }

  if (can("rigs:manage")) {
    server.registerTool(
      "rig_promote",
      {
        description:
          "Promote a verified definition_edit sandbox environment change to a new active immutable version. Requires rigs:manage.",
        inputSchema: rigPromoteInput,
      },
      async ({ rigId, changeId }) => {
        const rig = await requireMutableRig(rigId);
        const change = await requireRigChangeForApi(deps.db, rig.workspaceId, rig.id, changeId);
        const originGrant = { ...(await resourceGrant()), workspaceId: rig.workspaceId };
        const promoted = await promoteVerifiedDefinitionEditChangeForApi(
          { db: deps.db },
          originGrant,
          rig,
          change,
        );
        return json(
          mcpMutationReceipt({
            operation: "rig_promote",
            committed: true,
            outcome: "updated",
            changed: true,
            resource: {
              type: "rig_version",
              id: promoted.version.id,
              version: promoted.version.version,
              state: "active",
            },
            relatedResources: [
              {
                type: "rig_change",
                id: promoted.change.id,
                state: promoted.change.status,
              },
              { type: "rig", id: rig.id },
            ],
            timestamp: promoted.version.createdAt,
            idempotency: { status: "not_supported" },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );
  }
}

function boundedRigHistoryLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 20;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}
