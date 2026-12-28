import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { FirstPartyMcpToolName } from "./first-party-tools";

/** Exact unprefixed MCP tool names that stay on the first model request. */
export const McpEagerToolNames = /* @__PURE__ */ defineSchema(() =>
  z.array(z.string().min(1).max(200)).max(2000),
);

export type McpEagerToolNames = z.infer<typeof McpEagerToolNames>;

export const ToolRef = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.literal("mcp"),
    id: primitives.nonEmptyString,
    // Session-scoped startup choice. `true` prepares this server's authorized
    // schemas before the first model request; absent/false keeps it behind
    // progressive discovery. A list of exact unprefixed tool names prepares the
    // server before the first request too, but puts only those tools on it; the
    // server's other tools stay searchable. This never grants a server or tool
    // permission: a listed name the server does not authorize is ignored.
    eager: z.union([primitives.boolean, McpEagerToolNames]).optional(),
    // Non-fatal-on-connect marker for MCP server refs that can degrade
    // gracefully. On new input, absent/false is STRICT: the id must be configured
    // and an unavailable registered server fails closed when its preparation is
    // demanded. Only the independent eager marker makes that a startup failure.
    // Persisted refs are
    // intersected with the current registry at each turn boundary, so a server
    // disconnected after admission is retained in policy/audit truth but skipped
    // until it is registered again. `optional:true` additionally makes runtime
    // connect/list failures skip a known server; if the deployment does not
    // configure the id, validation drops the ref. Auto-attached workspace-default
    // capability MCPs also use this marker.
    optional: primitives.optionalBoolean,
    // Optional narrowing of this connection's tools. Empty means no tools;
    // omission preserves the connection's authorized catalog.
    allowedTools: z.array(z.string().min(1).max(200)).max(2000).optional(),
  }),
);

export type ToolRef = z.infer<typeof ToolRef>;

const registryId = /^[A-Za-z0-9_-]+$/;

export const SessionMcpServerId = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.regex(registryId),
);

export type SessionMcpServerId = z.infer<typeof SessionMcpServerId>;

/** Session exclusions narrow live defaults without freezing future connections. */
export const SessionExcludedMcpServerIds = /* @__PURE__ */ defineSchema(() =>
  z.array(SessionMcpServerId.max(200)).max(64),
);

// How a session's persisted tool selection was chosen.
export const SessionToolPolicy = /* @__PURE__ */ defineSchema(() =>
  z.object({
    mode: z.enum(["workspace_default", "explicit", "inherited"]),
    inheritedFromSessionId: primitives.nullableUuid,
    excludedMcpServerIds: SessionExcludedMcpServerIds.optional(),
    // Independent of connector selection. Absence preserves an ambiguous legacy
    // snapshot; only an explicit default intent follows future built-in tools.
    firstPartyMode: z.enum(["workspace_default", "explicit"]).optional(),
    // Built-in tools the session's creator guarantees on top of the defaults it
    // follows (for example a chat surface's own read tools). Applied only while
    // firstPartyMode is workspace_default; kept across explicit edits so a later
    // reset to defaults restores them. Deployment policy and the agent
    // configuration still bound them.
    firstPartyAdditions: z.array(FirstPartyMcpToolName).max(64).optional(),
  }),
);

export type SessionToolPolicy = z.infer<typeof SessionToolPolicy>;

export const SESSION_EFFECTIVE_TOOL_POLICY_ID_LIMIT = 64;

export const SESSION_EFFECTIVE_TOOL_POLICY_ID_MAX_LENGTH = 200;

const SessionEffectiveToolPolicyId = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.max(SESSION_EFFECTIVE_TOOL_POLICY_ID_MAX_LENGTH).regex(registryId),
);

const SessionEffectiveToolPolicyIds = /* @__PURE__ */ defineSchema(() =>
  z.array(SessionEffectiveToolPolicyId).max(SESSION_EFFECTIVE_TOOL_POLICY_ID_LIMIT),
);

// Secret-safe, read-time policy truth. This projection contains only bounded
// MCP registry ids and exact counts: never URLs, names, headers, credentials,
// connector configuration, or tool schemas. IDs are samples when capped;
// counts remain exact and idsTruncated makes that explicit to clients.
export const SessionEffectiveToolPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: z.enum(["workspace_default", "explicit", "inherited"]),
      inheritedFromSessionId: primitives.nullableUuid,
      selectedIds: SessionEffectiveToolPolicyIds,
      effectiveIds: SessionEffectiveToolPolicyIds,
      mandatoryIds: SessionEffectiveToolPolicyIds,
      lazyRouter: z
        .object({
          state: z.enum(["required", "disabled"]),
          deferredIds: SessionEffectiveToolPolicyIds,
        })
        .strict(),
      configuredIds: SessionEffectiveToolPolicyIds,
      droppedIds: SessionEffectiveToolPolicyIds,
      counts: z
        .object({
          selected: primitives.nonnegativeInteger,
          effective: primitives.nonnegativeInteger,
          mandatory: primitives.nonnegativeInteger,
          deferred: primitives.nonnegativeInteger,
          configured: primitives.nonnegativeInteger,
          dropped: primitives.nonnegativeInteger,
        })
        .strict(),
      idsTruncated: primitives.boolean,
    })
    .strict(),
);

export type SessionEffectiveToolPolicy = z.infer<typeof SessionEffectiveToolPolicy>;
