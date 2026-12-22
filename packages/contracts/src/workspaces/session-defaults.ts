import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ReasoningEffort } from "../reasoning-effort";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";

/** Model policy inherited by newly created chats and scheduled tasks. */
export const WorkspaceSessionDefaults = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      model: primitives.string.trim().min(1).max(256),
      reasoningEffort: ReasoningEffort,
    })
    .strict(),
);

export type WorkspaceSessionDefaults = z.infer<typeof WorkspaceSessionDefaults>;

/**
 * Exact capability selection inherited by new top-level sessions.
 *
 * The product UI presents understandable capability groups, but persistence
 * stays source-of-truth exact: MCP server ids and first-party tool names. This
 * keeps the runtime independent from presentation labels and lets a session
 * narrow the resulting policy without changing the workspace default.
 */
export const WorkspaceSessionToolDefaults = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      inheritConnectedMcpServers: primitives.optionalBoolean,
      mcpServerIds: z
        .array(primitives.string.trim().min(1).max(128))
        .max(128)
        .transform((ids) => [...new Set(ids)])
        .optional(),
      firstPartyMcpTools: z
        .array(FirstPartyMcpToolName)
        .max(512)
        .transform((tools) => [...new Set(tools)])
        .optional(),
    })
    .strict(),
);

export type WorkspaceSessionToolDefaults = z.infer<typeof WorkspaceSessionToolDefaults>;

// Omitted keys preserve the stored selection; null removes only that override.
export const WorkspaceSessionToolDefaultsPatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      inheritConnectedMcpServers:
        WorkspaceSessionToolDefaults.shape.inheritConnectedMcpServers.nullable(),
      mcpServerIds: WorkspaceSessionToolDefaults.shape.mcpServerIds.nullable(),
      firstPartyMcpTools: WorkspaceSessionToolDefaults.shape.firstPartyMcpTools.nullable(),
    })
    .strict(),
);
