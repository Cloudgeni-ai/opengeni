import { SessionMcpApprovalPolicy } from "@opengeni/contracts";
import { z } from "zod";
import { McpOperationRecoverySchema, McpServerConnectionRefSchema } from "../mcp/server-schemas";
import { accessAndLimitsFields } from "./access-fields";
import { agentRunFields } from "./agent-run-fields";
import { apiFields } from "./api-fields";
import { billingFields, emailFields } from "./email-and-billing-fields";
import { registryId } from "./env-values";
import { gitHubFields } from "./github-fields";
import { integrationFields } from "./integration-fields";
import { mediaFields } from "./media-fields";
import { modelCatalogFields } from "./model-catalog-fields";
import { modelServingFields } from "./model-serving-fields";
import { platformServiceFields } from "./platform-fields";
import { publicPresenceFields } from "./public-presence-fields";
import { sandboxProviderFields } from "./sandbox-provider-fields";
import { sandboxRuntimeFields } from "./sandbox-runtime-fields";
import { signInFields } from "./sign-in-fields";
import { siteFields } from "./site-fields";
import {
  documentCurationFields,
  documentFields,
  objectStorageFields,
} from "./storage-and-document-fields";
import { voiceFields } from "./voice-fields";
import { workerAndObservabilityFields } from "./worker-fields";

export const SettingsSchema = z.object({
  ...platformServiceFields,
  ...workerAndObservabilityFields,
  ...publicPresenceFields,
  ...accessAndLimitsFields,
  ...integrationFields,
  ...agentRunFields,
  ...apiFields,
  ...mediaFields,
  ...voiceFields,
  ...modelCatalogFields,
  ...modelServingFields,
  ...sandboxProviderFields,
  ...sandboxRuntimeFields,
  ...objectStorageFields,
  ...documentFields,
  ...siteFields,
  ...documentCurationFields,
  ...gitHubFields,
  ...signInFields,
  ...emailFields,
  ...billingFields,
  mcpServers: z
    .array(
      z.object({
        id: z.string().min(1).regex(registryId),
        name: z.string().min(1).optional(),
        url: z.string().url(),
        /**
         * The address a workspace connector was added with, once an admin has
         * changed it. Tool choices of a server without a connection stay keyed
         * by it; nothing is ever sent there.
         */
        approvalIdentityUrl: z.string().url().optional(),
        allowedTools: z.array(z.string().min(1)).optional(),
        timeoutMs: z.number().int().positive().optional(),
        /**
         * Bound for session setup requests only (initialize and tools/list),
         * when it should be longer than the client's default. Tool calls keep
         * `timeoutMs` (or the client default) unchanged.
         */
        setupTimeoutMs: z.number().int().positive().optional(),
        cacheToolsList: z.boolean().default(false),
        /** Runtime approval policy, overlaid from an attempt-frozen session snapshot. */
        requireApproval: SessionMcpApprovalPolicy.optional(),
        /**
         * Extra request headers sent to this MCP server (credential injection
         * for workspace-enabled capability MCPs). Populated at runtime from
         * encrypted capability-installation credentials; do not put secrets in
         * OPENGENI_MCP_SERVERS.
         */
        headers: z.record(z.string(), z.string()).optional(),
        connectionRef: McpServerConnectionRefSchema.optional(),
        operationRecovery: McpOperationRecoverySchema.optional(),
        /**
         * Set where a server the customer attached (a session's API
         * `mcpServers`, a workspace, organization or plugin connector) enters
         * the run's settings. Attribution only: its metrics and failed turns
         * count as the customer's, not Opengeni's, unless it is reached
         * through our connection broker (`connectionRef`), which stays ours.
         * Never an access decision; absent means a server Opengeni runs.
         */
        origin: z.literal("customer").optional(),
      }),
    )
    .default([]),
});

export type Settings = z.infer<typeof SettingsSchema>;
