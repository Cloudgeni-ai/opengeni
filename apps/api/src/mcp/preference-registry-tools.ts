import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  getOrCreatePreferenceRegistrySnapshot,
  getPreferenceRegistryFullContent,
} from "@opengeni/db";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import type { JsonResult } from "./tool-support";

export function registerPreferenceRegistryTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved) throw new Error("Exact signed preference attempt authority is required.");
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };

  server.registerTool(
    "preference_registry_summary",
    {
      description:
        "List bounded deterministic Skill descriptors for organization, workspace, and the immutable initiating human, frozen to this exact attempt. Full Skill instructions are omitted; retrieve only a relevant returned handle.",
      inputSchema: {},
    },
    async () => json(await getOrCreatePreferenceRegistrySnapshot(deps.db, attemptClaims())),
  );

  server.registerTool(
    "preference_registry_get",
    {
      description:
        "Retrieve the full instructions for one Skill in this exact attempt snapshot. Handles from another account, workspace, human, or attempt are rejected.",
      inputSchema: { retrievalHandle: z4.string().min(1).max(512) },
    },
    async ({ retrievalHandle }) =>
      json(await getPreferenceRegistryFullContent(deps.db, attemptClaims(), retrievalHandle)),
  );
}
