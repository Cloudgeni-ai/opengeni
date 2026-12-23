import { type ModelArgumentAdmittingServer, admitsModelArguments } from "../mcp/argument-admission";
import {
  type ApprovalCapableAgent,
  opengeniApprovalHook,
  opengeniApprovalHooks,
} from "./approval-hooks";
import { isRecord } from "@opengeni/contracts/values";

/**
 * Check a call's arguments against the tool's input schema before any
 * Opengeni approval hook asks a person about it. Without this, approval
 * preflight (connector policy, review previews, Ask cards) ran first and the
 * schema check only when the approved call executed, so a person could be
 * asked to approve a call that can never run. The check is the attempt
 * gateway's own (`admitModelArguments`), so it accepts and rejects exactly
 * what execution would. A rejection is thrown and preflight containment
 * returns it to the model as the usual invalid-arguments tool error; no card
 * is created.
 *
 * When the gateway repairs string-encoded values, the inner hooks receive the
 * repaired arguments, so the reviewed and fingerprinted call is the one the
 * gateway executes (execution repeats the same deterministic repair).
 *
 * The owning server is found when a call is checked, from what each server
 * already listed, so listing tools never reads any server's tool list again.
 *
 * Installed after every approval wrapper and before unattended refusal and
 * preflight containment, and reinstalled on each clone like them.
 */
export function installModelArgumentAdmission(agent: ApprovalCapableAgent): void {
  const listMcpTools = agent.getMcpTools.bind(agent);
  const ownerOf = (toolName: string) =>
    (agent.mcpServers ?? []).find(
      (server): server is ModelArgumentAdmittingServer =>
        admitsModelArguments(server) && server.ownsModelTool(toolName),
    );
  agent.getMcpTools = async (resolutionContext: unknown) =>
    (await listMcpTools(resolutionContext)).map((tool) => {
      if (tool.type !== "function" || !opengeniApprovalHooks.has(tool.needsApproval)) return tool;
      const needsApproval = tool.needsApproval.bind(tool);
      return {
        ...tool,
        needsApproval: opengeniApprovalHook(
          async (
            runContext: Parameters<typeof needsApproval>[0],
            parsedInput: Parameters<typeof needsApproval>[1],
            callId: Parameters<typeof needsApproval>[2],
          ) => {
            const admitted = isRecord(parsedInput)
              ? await ownerOf(tool.name)?.admitModelArguments(tool.name, parsedInput)
              : undefined;
            return await needsApproval(
              runContext,
              (admitted ?? parsedInput) as typeof parsedInput,
              callId,
            );
          },
        ),
      };
    });
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installModelArgumentAdmission(cloned);
      return cloned;
    };
  }
}
