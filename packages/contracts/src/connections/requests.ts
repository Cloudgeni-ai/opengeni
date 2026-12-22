import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { secretValue } from "../secret-value";
import { ConnectionOwnership } from "../social/social";
import {
  ConnectionKind,
  ConnectionLabelInput,
  ConnectionMetadata,
  ConnectionStatus,
  OpenGeniSlackBotDisplayName,
} from "./connections";

export const ConnectionCredentialBundle = /* @__PURE__ */ defineSchema(() =>
  secretValue(z.record(primitives.string, z.unknown())),
);

export type ConnectionCredentialBundle = z.infer<typeof ConnectionCredentialBundle>;

export const VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY =
  "vercelAiGatewayCredentialOperationId" as const;

export const VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY =
  "vercelAiGatewayCredentialOperationDigest" as const;

export const OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY =
  "openRouterCredentialOperationId" as const;

export const OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY =
  "openRouterCredentialOperationDigest" as const;

export const OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY = "opperCredentialOperationId" as const;

export const OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY =
  "opperCredentialOperationDigest" as const;

export const CreateConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerDomain: primitives.nonEmptyString,
    kind: ConnectionKind,
    ownership: ConnectionOwnership.optional(),
    /** @deprecated use ownership */
    subjectId: z.string().min(1).nullable().optional(),
    credential: ConnectionCredentialBundle,
    grantedScopes: z.array(primitives.nonEmptyString).default([]),
    expiresAt: primitives.string.datetime({ offset: true }).nullable().optional(),
    metadata: z.record(primitives.string, z.unknown()).default({}),
    /** A name for this connection, shown when the provider gives no account identity. */
    label: ConnectionLabelInput.nullable().optional(),
    operationId: primitives.optionalUuid,
    /** For direct OpenAI/Azure keys: run a short provider check before saving. */
    verifyModelAccess: primitives.optionalBoolean,
    /** Retired: connection execution is authorized by the initiating user. */
    initialUseContexts: z.never().optional(),
  }),
);

export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequest>;

export const OpenGeniSlackBotInstallRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.optionalUuid,
  }),
);

export type OpenGeniSlackBotInstallRequest = z.infer<typeof OpenGeniSlackBotInstallRequest>;

export const OpenGeniSlackBotInstallStart = /* @__PURE__ */ defineSchema(() =>
  z.object({
    authorizationUrl: z.string().url(),
    expiresAt: primitives.string.datetime({ offset: true }),
  }),
);

export type OpenGeniSlackBotInstallStart = z.infer<typeof OpenGeniSlackBotInstallStart>;

export const SlackInstallationBindingState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "quarantined"]),
);

export type SlackInstallationBindingState = z.infer<typeof SlackInstallationBindingState>;

export const SlackInstallationBinding = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    accountName: primitives.nonEmptyString,
    workspaceId: primitives.uuid,
    workspaceName: primitives.nonEmptyString,
    connectionId: primitives.uuid,
    connectionStatus: ConnectionStatus,
    connectionVersion: primitives.positiveInteger,
    slackTeamId: z.string().min(1).max(64),
    slackTeamName: z.string().min(1).max(256),
    botId: z.string().min(1).max(64),
    botUserId: z.string().min(1).max(64),
    botDisplayName: OpenGeniSlackBotDisplayName,
    state: SlackInstallationBindingState,
    quarantineReason: z.string().min(1).nullable(),
    version: primitives.positiveInteger,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type SlackInstallationBinding = z.infer<typeof SlackInstallationBinding>;

export const ListSlackInstallationBindingsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    bindings: z.array(SlackInstallationBinding),
  }),
);

export type ListSlackInstallationBindingsResponse = z.infer<
  typeof ListSlackInstallationBindingsResponse
>;

export const UpdateConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerDomain: z.string().min(1).optional(),
    subjectId: z.string().min(1).nullable().optional(),
    kind: ConnectionKind.optional(),
    status: ConnectionStatus.optional(),
    credential: ConnectionCredentialBundle.optional(),
    grantedScopes: z.array(primitives.nonEmptyString).optional(),
    expiresAt: primitives.string.datetime({ offset: true }).nullable().optional(),
    metadata: z.record(primitives.string, z.unknown()).optional(),
    /**
     * Rename the connection: the name shown when the provider gives no account
     * identity. Null or blank removes it. Send it on its own; a rename never
     * changes the credential, its version or what already-accepted work uses.
     */
    label: ConnectionLabelInput.nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
    operationId: primitives.optionalUuid,
  }),
);

export type UpdateConnectionRequest = z.infer<typeof UpdateConnectionRequest>;

export const ConnectionResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connection: ConnectionMetadata,
  }),
);

export type ConnectionResponse = z.infer<typeof ConnectionResponse>;

export const ListConnectionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connections: z.array(ConnectionMetadata),
  }),
);

export type ListConnectionsResponse = z.infer<typeof ListConnectionsResponse>;

/**
 * How many things in a workspace need the reading person, for counts beside
 * settings and management pages. Each count covers only what that person can
 * see and fix:
 * - `connections`: connections whose sign-in stopped working (they need
 *   signing in again): the person's own, plus shared ones when they may
 *   manage connections.
 *   This is the same list as the in-app "needs reconnecting" notice.
 * - `automations`: automations they own (or, for managers, ones without an
 *   owner) that paused themselves, were flagged because their runs keep
 *   failing, or whose newest finished run failed. Automations only waiting
 *   on a person, or with an unusable pinned account, are not counted here;
 *   `listScheduledTaskAccessAttention` lists those.
 * Readers must tolerate new keys.
 */
export const WorkspaceAttentionCounts = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connections: primitives.nonnegativeInteger,
    automations: primitives.nonnegativeInteger,
  }),
);

export type WorkspaceAttentionCounts = z.infer<typeof WorkspaceAttentionCounts>;

export const OAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerDomain: z.string().min(1).optional(),
      mcpUrl: z.string().url().optional(),
      resource: z.string().url().optional(),
      requestedScopes: z.array(primitives.nonEmptyString).default([]),
      returnPath: z.string().min(1).optional(),
      returnUrl: z.string().min(1).max(4096).optional(),
      connectionId: primitives.optionalUuid,
      /** Sign in a further account instead of refreshing the caller's existing
       * active account for this provider. Never combined with connectionId. */
      newAccount: z.literal(true).optional(),
      ownership: ConnectionOwnership.optional(),
      /** The catalog capability this sign-in is for. When it finishes, the
       * callback turns the capability on with the new account (as the person
       * who started it, with the same checks as enabling it), so setup is done
       * even if no page loads afterwards. */
      capabilityId: z.string().min(1).max(512).optional(),
      oauthClient: z
        .object({
          clientId: primitives.nonEmptyString,
          clientSecret: z.string().min(1).optional(),
          tokenEndpointAuthMethod: z
            .enum(["none", "client_secret_post", "client_secret_basic"])
            .optional(),
        })
        .optional(),
    })
    .refine((value) => Boolean(value.mcpUrl ?? value.resource), {
      message: "mcpUrl is required",
      path: ["mcpUrl"],
    })
    .refine((value) => !(value.newAccount && value.connectionId), {
      message: "newAccount cannot target an existing connection",
      path: ["newAccount"],
    }),
);

export type OAuthStartRequest = z.infer<typeof OAuthStartRequest>;

export const OAuthStartResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: primitives.nonEmptyString,
    authorizationUrl: z.string().url().nullable(),
    expiresAt: primitives.string,
  }),
);

export type OAuthStartResponse = z.infer<typeof OAuthStartResponse>;
