import { z } from "zod";
import * as primitives from "../primitives";
import { McpServerConnectionRef } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { secretValue } from "../secret-value";
import { McpEagerToolNames, SessionMcpServerId } from "../tools/tool-refs";

const httpsUrl = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .url()
    .refine(
      (value) => {
        try {
          return new URL(value).protocol === "https:";
        } catch {
          return false;
        }
      },
      { message: "URL must use https" },
    ),
);

/**
 * Human-approval policy for one MCP server. `true` gates every tool, `false`
 * gates none, and a list gates only those unprefixed names.
 */
export const SESSION_MCP_APPROVAL_POLICY_MAX_TOOL_NAMES = 2_048;

export const SESSION_MCP_APPROVAL_POLICY_MAX_BYTES = 256 * 1024;

export const SESSION_MCP_APPROVAL_TOOL_NAME_MAX_BYTES = 1_024;

export const SESSION_MCP_SERVERS_MAX = 64;

const sessionMcpApprovalToolName = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.superRefine((name, ctx) => {
    if (new TextEncoder().encode(name).byteLength > SESSION_MCP_APPROVAL_TOOL_NAME_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `MCP approval tool names must be at most ${SESSION_MCP_APPROVAL_TOOL_NAME_MAX_BYTES} UTF-8 bytes`,
      });
    }
  }),
);

const selectiveSessionMcpApprovalPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .array(sessionMcpApprovalToolName)
    .max(SESSION_MCP_APPROVAL_POLICY_MAX_TOOL_NAMES)
    .superRefine((names, ctx) => {
      const bytes = names.reduce(
        (total, name) => total + new TextEncoder().encode(name).byteLength,
        0,
      );
      if (bytes > SESSION_MCP_APPROVAL_POLICY_MAX_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `MCP approval policies must be at most ${SESSION_MCP_APPROVAL_POLICY_MAX_BYTES} UTF-8 bytes`,
        });
      }
    })
    .transform((names) => [...new Set(names)].sort()),
);

export const SessionMcpApprovalPolicy = /* @__PURE__ */ defineSchema(() =>
  z.union([primitives.boolean, selectiveSessionMcpApprovalPolicy]),
);

export type SessionMcpApprovalPolicy = z.infer<typeof SessionMcpApprovalPolicy>;

export const SessionMcpServerInput = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: SessionMcpServerId,
    name: z.string().min(1).optional(),
    url: httpsUrl,
    allowedTools: z.array(primitives.nonEmptyString).optional(),
    // Seeds this server's selection `eager` marker (see ToolRef.eager) without
    // turning an omitted `tools` list into an explicit allow-list: `true` or the
    // exact unprefixed tool names the agent has from the first model request.
    eager: z.union([primitives.boolean, McpEagerToolNames]).optional(),
    timeoutMs: z.number().int().positive().optional(),
    cacheToolsList: primitives.optionalBoolean,
    // The caller resolves an approval pause with `user.approvalDecision`.
    requireApproval: SessionMcpApprovalPolicy.optional(),
    // Write-only credential headers. Values are encrypted at rest and never
    // returned in session responses or events; response metadata exposes names.
    headers: secretValue(z.record(primitives.string, primitives.string)).optional(),
    // Non-secret pointer resolved by the native connection credential engine.
    connectionRef: McpServerConnectionRef.optional(),
  }),
);

export type SessionMcpServerInput = z.infer<typeof SessionMcpServerInput>;

export const SessionMcpCredentialUpdateInput = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: SessionMcpServerId,
    headers: secretValue(z.record(primitives.string, primitives.string)),
  }),
);

export type SessionMcpCredentialUpdateInput = z.infer<typeof SessionMcpCredentialUpdateInput>;

/** Standalone credential maintenance; never admits or retries model work. */
export const RotateSessionMcpCredentialsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationKey: primitives.uuid,
      updates: z
        .array(
          z
            .object({
              id: SessionMcpServerId,
              expectedCredentialVersion: z.number().int().min(1).max(2_147_483_646),
              expectedServerUrl: httpsUrl,
              headers: secretValue(z.record(primitives.string, primitives.string)),
            })
            .strict()
            .or(
              z
                .object({
                  id: SessionMcpServerId,
                  expectedCredentialVersion: z.number().int().min(1).max(2_147_483_646),
                  expectedServerUrl: httpsUrl,
                  /** Resolve from the authenticated caller's native account inventory. */
                  nativeConnectionId: primitives.uuid,
                  /** Explicit opt-in; must match the selected account's bound MCP URL. */
                  replacementServerUrl: httpsUrl.optional(),
                })
                .strict(),
            ),
        )
        .min(1)
        .max(64),
    })
    .strict(),
);

export type RotateSessionMcpCredentialsRequest = z.infer<typeof RotateSessionMcpCredentialsRequest>;

export const RotateSessionMcpCredentialsReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationKey: primitives.uuid,
      sessionId: primitives.uuid,
      servers: z
        .array(
          z
            .object({
              id: SessionMcpServerId,
              credentialVersion: primitives.positiveInteger,
            })
            .strict(),
        )
        .min(1)
        .max(64),
      appliedAt: primitives.dateTime,
    })
    .strict(),
);

export type RotateSessionMcpCredentialsReceipt = z.infer<typeof RotateSessionMcpCredentialsReceipt>;

export const SessionMcpServerMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: SessionMcpServerId,
      name: z.string().min(1).nullable(),
      url: httpsUrl,
      headerNames: z.array(primitives.string).default([]),
      credentialVersion: primitives.positiveInteger,
      requireApproval: SessionMcpApprovalPolicy.default(false),
      connectionRef: McpServerConnectionRef.nullable().default(null),
    })
    .strict(),
);

export type SessionMcpServerMetadata = z.infer<typeof SessionMcpServerMetadata>;

/** Session-local policies for inherited MCP capabilities, not server attachments. */
export const SessionMcpApprovalPolicies = /* @__PURE__ */ defineSchema(() =>
  z
    .record(SessionMcpServerId, SessionMcpApprovalPolicy)
    .refine(
      (policies) => Object.keys(policies).length <= 64,
      "At most 64 MCP approval policies are allowed",
    ),
);

export const SessionMcpApprovalPolicyTarget = /* @__PURE__ */ defineSchema(() =>
  z.union([
    SessionMcpServerMetadata,
    z
      .object({
        id: SessionMcpServerId,
        requireApproval: SessionMcpApprovalPolicy,
        source: z.literal("workspace"),
      })
      .strict(),
  ]),
);

export type SessionMcpApprovalPolicyTarget = z.infer<typeof SessionMcpApprovalPolicyTarget>;

export const UpdateSessionMcpApprovalPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      requireApproval: SessionMcpApprovalPolicy,
    })
    .strict(),
);

export type UpdateSessionMcpApprovalPolicyRequest = z.infer<
  typeof UpdateSessionMcpApprovalPolicyRequest
>;

export const UpdateSessionMcpApprovalPolicyResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      server: SessionMcpApprovalPolicyTarget,
      effectiveFrom: z.literal("next_attempt"),
    })
    .strict(),
);

export type UpdateSessionMcpApprovalPolicyResponse = z.infer<
  typeof UpdateSessionMcpApprovalPolicyResponse
>;
