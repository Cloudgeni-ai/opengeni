import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { Permission } from "./permissions";

export const ATTEMPT_TOOL_CATALOG_VERSION = 1 as const;
export const TOOL_GATEWAY_CATALOG_VERSION = 1 as const;
export const ATTEMPT_TOOL_CATALOG_MAX_ENTRIES = 4_096;
export const ATTEMPT_TOOL_CATALOG_MAX_BYTES = 16 * 1024 * 1024;
export const ATTEMPT_TOOL_CATALOG_MAX_PATH_SEGMENTS = 8;
export const ATTEMPT_TOOL_CATALOG_MAX_CONTENT_BLOCKS = 1_024;
export const CODEMODE_OPERATION_VERSION = 1 as const;
export const CODEMODE_ARGUMENTS_MAX_BYTES = 4 * 1024 * 1024;
export const CODEMODE_RESULT_MAX_BYTES = 16 * 1024 * 1024;
export const CODEMODE_DISPATCH_TIMEOUT_MS = 5_000;
export const CODEMODE_CLAIM_LEASE_MS = 30_000;
export const CODEMODE_CLAIM_HEARTBEAT_MS = 10_000;
export const CODEMODE_MAX_CONCURRENT_CALLS_PER_ATTEMPT = 16;

const sha256 = /* @__PURE__ */ defineSchema(() => primitives.string.regex(/^[0-9a-f]{64}$/u));
const serverIdentifier = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/u),
);
const toolIdentifier = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
);
const namespaceSegment = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/u)
    .refine((value) => !["__proto__", "prototype", "constructor"].includes(value), {
      message: "unsafe Codemode namespace segment",
    }),
);
const jsonObject = /* @__PURE__ */ defineSchema(() => z.record(z.string().max(512), z.json()));

/** Opaque authority identity. Display/wire names must never be parsed as authority. */
export const AttemptToolIdentity = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: serverIdentifier,
      toolName: toolIdentifier,
    })
    .strict(),
);
export type AttemptToolIdentity = z.infer<typeof AttemptToolIdentity>;

/** Protocol-neutral tool identity shared by MCP, HTTP/SDK, agents, and Codemode. */
export const ToolGatewayIdentity = AttemptToolIdentity;
export type ToolGatewayIdentity = AttemptToolIdentity;

export const AttemptToolCatalogIcon = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      src: z.string().min(1).max(8_192),
      mimeType: z.string().min(1).max(128).optional(),
      sizes: z.array(z.string().min(1).max(64)).max(16).optional(),
      theme: z.enum(["light", "dark"]).optional(),
    })
    .strict(),
);
export type AttemptToolCatalogIcon = z.infer<typeof AttemptToolCatalogIcon>;

/** MCP annotations retained without inventing stronger effect guarantees. */
export const AttemptToolAnnotations = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      title: z.string().max(512).optional(),
      readOnlyHint: primitives.optionalBoolean,
      destructiveHint: primitives.optionalBoolean,
      idempotentHint: primitives.optionalBoolean,
      openWorldHint: primitives.optionalBoolean,
    })
    .loose(),
);
export type AttemptToolAnnotations = z.infer<typeof AttemptToolAnnotations>;

/** JSON Schema is preserved as received. Runtime byte/node guards remain authoritative. */
export const AttemptToolJsonSchema = jsonObject;
export type AttemptToolJsonSchema = z.infer<typeof AttemptToolJsonSchema>;

/** Presentation only; never parsed as execution or account authority. */
export const ToolDisplayMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      toolName: toolIdentifier,
      title: z.string().min(1).max(512).optional(),
      /** Account to name beside the tool. Set only when the connector has more than one. */
      accountLabel: z.string().min(1).max(1024).optional(),
      /** The connector the tool belongs to, e.g. "Linear". */
      connector: z.string().min(1).max(512).optional(),
      /** The connector's provider, so a host can draw its logo. */
      providerDomain: z.string().min(1).max(253).optional(),
    })
    .strict(),
);
export type ToolDisplayMetadata = z.infer<typeof ToolDisplayMetadata>;

/**
 * How one connector account route is named. The model always gets the full
 * account in tool descriptions; people see the connector, and the account only
 * when there is more than one to tell apart.
 */
export type McpAccountRouteLabel = {
  /** Model-facing account description. */
  model: string;
  connector: string;
  providerDomain: string;
  /** Present only when the connector has several accounts in the turn. */
  account?: string | undefined;
  /**
   * The model label of the connector's default account, when the turn has
   * several accounts of the connector and exactly one is the person's own.
   * Set on every route of that connector, so a route that is not the default
   * still names the one that is. Absent when no account is a clear default
   * (several of the person's own, or only shared ones).
   */
  defaultAccount?: string | undefined;
  /**
   * The kind of need the connector serves, its catalog category
   * ("communication", "files"), when one is known. Never model-facing.
   */
  kind?: string | undefined;
};

/** The short account line for approvals: "Linear", or "Linear · alice@example.com". */
export function mcpAccountRouteReviewLabel(label: McpAccountRouteLabel): string {
  return label.account ? `${label.connector} · ${label.account}` : label.connector;
}

export const AttemptToolCatalogEntry = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: AttemptToolIdentity,
      /** Exact model-wire projection for this generation, e.g. `slack__search`. */
      modelName: toolIdentifier,
      /** Safe generated Codemode namespace; convenience only, never authority. */
      codemodePath: z.array(namespaceSegment).min(2).max(ATTEMPT_TOOL_CATALOG_MAX_PATH_SEGMENTS),
      title: z.string().min(1).max(512).optional(),
      description: z.string().max(32_768).optional(),
      inputSchema: AttemptToolJsonSchema,
      outputSchema: AttemptToolJsonSchema.optional(),
      annotations: AttemptToolAnnotations.optional(),
      icons: z.array(AttemptToolCatalogIcon).max(16).optional(),
      source: z.enum(["opengeni", "files", "docs", "mcp", "codex_apps", "interaction"]),
      approval: z.enum(["none", "human", "policy"]),
      /**
       * The effective tool permission from the person's and workspace's tool
       * settings, for a connection-backed tool (`approval: "policy"` or a
       * setting that asks). `fromSetting` is false when no setting names the
       * tool and the provider's recommendation applies. Absent elsewhere.
       */
      permission: z
        .object({
          decision: z.enum(["allow", "ask", "block"]),
          fromSetting: z.boolean(),
        })
        .strict()
        .optional(),
    })
    .strict(),
);
export type AttemptToolCatalogEntry = z.infer<typeof AttemptToolCatalogEntry>;

/** One canonical gateway entry. Adapter-specific names are projections, never authority. */
export const ToolGatewayCatalogEntry = AttemptToolCatalogEntry;
export type ToolGatewayCatalogEntry = AttemptToolCatalogEntry;

/** Every tool of a catalog has one identity, one model name and one path. */
function refuseRepeatedTools(repeatedPath: string) {
  return (
    catalog: { entries: readonly AttemptToolCatalogEntry[] },
    context: z.RefinementCtx,
  ): void => {
    const identities = new Set<string>();
    const modelNames = new Set<string>();
    const toolPaths = new Set<string>();
    for (const [index, entry] of catalog.entries.entries()) {
      const identity = `${entry.identity.serverId}\u0000${entry.identity.toolName}`;
      const toolPath = entry.codemodePath.join(".");
      if (identities.has(identity)) {
        context.addIssue({
          code: "custom",
          path: ["entries", index, "identity"],
          message: "duplicate tool identity",
        });
      }
      if (modelNames.has(entry.modelName)) {
        context.addIssue({
          code: "custom",
          path: ["entries", index, "modelName"],
          message: "duplicate model tool name",
        });
      }
      if (toolPaths.has(toolPath)) {
        context.addIssue({
          code: "custom",
          path: ["entries", index, "codemodePath"],
          message: repeatedPath,
        });
      }
      identities.add(identity);
      modelNames.add(entry.modelName);
      toolPaths.add(toolPath);
    }
  };
}

const toolGatewayCatalogOf = (entry: z.ZodType<ToolGatewayCatalogEntry>) =>
  z
    .object({
      version: z.literal(TOOL_GATEWAY_CATALOG_VERSION),
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      generation: primitives.positiveInteger,
      digest: sha256,
      createdAt: primitives.string.datetime({ offset: true }),
      entries: z.array(entry).max(ATTEMPT_TOOL_CATALOG_MAX_ENTRIES),
      /**
       * An opaque value per server for the account its tools use, sent only
       * with `?accounts=1`. Not part of `digest`.
       */
      accounts: z.record(z.string(), sha256).optional(),
    })
    .strict()
    .superRefine(refuseRepeatedTools("duplicate tool path"));

export const ToolGatewayCatalog = /* @__PURE__ */ defineSchema(() =>
  toolGatewayCatalogOf(ToolGatewayCatalogEntry),
);
export type ToolGatewayCatalog = z.infer<typeof ToolGatewayCatalog>;

/**
 * The same contract for a catalog whose entries the caller already validated
 * one by one. `isValidated` must be true only for entries that went through
 * `ToolGatewayCatalogEntry` and can't have changed since.
 */
export const toolGatewayCatalogOfValidated = (isValidated: (entry: unknown) => boolean) =>
  toolGatewayCatalogOf(z.custom<ToolGatewayCatalogEntry>(isValidated));

export const ToolGatewayCaller = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["model", "codemode", "http", "mcp", "browser"]),
      subjectId: z.string().min(1).max(1_024),
    })
    .strict(),
);
export type ToolGatewayCaller = z.infer<typeof ToolGatewayCaller>;

/**
 * MCP request `_meta` key naming the attempt surface that issued a call to the
 * first-party server: `model` for a direct model tool call, `codemode` for a
 * Codemode script. Only the worker's own tool gateway sets it, and only for the
 * first-party server. A read reached the model's context only when it says
 * `model`; a Codemode script may keep the output to itself.
 */
export const FIRST_PARTY_MCP_CALLER_META_KEY = "opengeniCaller";

/**
 * MCP request `_meta` key carrying the model's own id for a direct model tool
 * call to the first-party server: the `callId` of the function call and of the
 * result item that conversation history stores for it. Like
 * `FIRST_PARTY_MCP_CALLER_META_KEY`, only the worker's tool gateway sets it, and
 * only for a `model` call to the first-party server.
 */
export const FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY = "opengeniModelCallId";

/**
 * MCP request `_meta` key the worker's tool discovery sets (to `true`) when a
 * search that clearly names one integration the person can connect shows its
 * Connect card through `capability_authorization_request`. Such a call reuses
 * the same kind of card (a first connection, or a reconnect of the same
 * connection) already shown since the person's latest message instead of
 * posting another. It only narrows what the call does.
 */
export const TOOL_DISCOVERY_CARD_META_KEY = "opengeni/toolDiscoveryCard";

/**
 * Result `_meta` key a tool sets on an error result when it refused the call
 * as designed and did nothing: the caller's arguments were invalid (a schema
 * mismatch, a bad combination of fields, an unknown ID), or the current state
 * does not allow the call (the session already has an active goal, the
 * recipient turned notices off, the caller's turn was replaced). The tool
 * worked, so the call is recorded as `rejected` rather than as a tool failure.
 * The worker removes it from first-party results; the model never sees
 * `_meta`. The key keeps its original name so every worker version reads it.
 */
export const FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY = "opengeni/argumentRejected";

/**
 * Result `_meta` key a first-party tool server sets when a call carried
 * arguments the tool does not have: `{ names, more }`, never a value. The tool
 * ran without them. The model reads them as one more text block at the end of
 * the result (`ignoredToolArgumentsNote`); a Codemode client prints the same
 * sentence as a warning and gets the result as if nothing were marked.
 */
export const FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY = "opengeni/ignoredArguments";

/**
 * Response header that carries `ignoredToolArgumentsNote` to a Codemode client,
 * as one ASCII JSON string, so the operation it reads stays unchanged.
 */
export const CODEMODE_IGNORED_ARGUMENTS_HEADER = "x-opengeni-ignored-arguments";

export type IgnoredToolArguments = { names: string[]; more: number };

const IGNORED_ARGUMENT_NAMES_MAX = 5;
const IGNORED_ARGUMENT_NAME_MAX_CHARACTERS = 40;
const IGNORED_ARGUMENTS_NOTE_PREFIX = "Ignored, not arguments of this tool: ";

/** The first few names, each shortened, on one line, without control characters. */
export function boundedIgnoredToolArguments(names: readonly string[]): IgnoredToolArguments {
  return {
    names: names.slice(0, IGNORED_ARGUMENT_NAMES_MAX).map((name) => {
      const characters = [...name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")];
      return characters.length > IGNORED_ARGUMENT_NAME_MAX_CHARACTERS
        ? `${characters.slice(0, IGNORED_ARGUMENT_NAME_MAX_CHARACTERS).join("")}…`
        : characters.join("") || "(unnamed)";
    }),
    more: Math.max(0, names.length - IGNORED_ARGUMENT_NAMES_MAX),
  };
}

/** The sentence for a result's `_meta`, or null when no argument was ignored. */
export function ignoredToolArgumentsNote(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): string | null {
  const mark = meta?.[FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY] as
    | Partial<IgnoredToolArguments>
    | null
    | undefined;
  if (!Array.isArray(mark?.names) || !mark.names.every((name) => typeof name === "string"))
    return null;
  const { names } = boundedIgnoredToolArguments(mark.names);
  if (names.length === 0) return null;
  const more = Number.isSafeInteger(mark.more) && mark.more! > 0 ? ` and ${mark.more} more` : "";
  return `${IGNORED_ARGUMENTS_NOTE_PREFIX}${names.join(", ")}${more}.`;
}

/** Whether a result's text block is that sentence and not part of the tool's answer. */
export function isIgnoredToolArgumentsNote(text: unknown): boolean {
  return typeof text === "string" && text.startsWith(IGNORED_ARGUMENTS_NOTE_PREFIX);
}

const attemptToolCatalogOf = (entry: z.ZodType<AttemptToolCatalogEntry>) =>
  z
    .object({
      version: z.literal(ATTEMPT_TOOL_CATALOG_VERSION),
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.uuid,
      turnId: primitives.uuid,
      attemptId: primitives.uuid,
      executionGeneration: primitives.positiveInteger,
      generation: primitives.positiveInteger,
      digest: sha256,
      createdAt: primitives.string.datetime({ offset: true }),
      /** Native permission ceiling frozen by the worker with this catalog.
       * Absence is legacy/unknown, not permission to derive a larger live set. */
      firstPartyMcpPermissions: z.array(Permission).max(128).optional(),
      entries: z.array(entry).max(ATTEMPT_TOOL_CATALOG_MAX_ENTRIES),
    })
    .strict()
    .superRefine(refuseRepeatedTools("duplicate Codemode tool path"));

export const AttemptToolCatalog = /* @__PURE__ */ defineSchema(() =>
  attemptToolCatalogOf(AttemptToolCatalogEntry),
);
export type AttemptToolCatalog = z.infer<typeof AttemptToolCatalog>;

/** See `toolGatewayCatalogOfValidated`. */
export const attemptToolCatalogOfValidated = (isValidated: (entry: unknown) => boolean) =>
  attemptToolCatalogOf(z.custom<AttemptToolCatalogEntry>(isValidated));

export const AttemptToolCaller = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["model", "codemode"]),
      subjectId: z.string().min(1).max(1_024),
    })
    .strict(),
);
export type AttemptToolCaller = z.infer<typeof AttemptToolCaller>;

export const AttemptToolCall = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      catalogDigest: sha256,
      identity: AttemptToolIdentity,
      arguments: jsonObject,
      caller: AttemptToolCaller,
    })
    .strict(),
);
export type AttemptToolCall = z.infer<typeof AttemptToolCall>;

const McpAnnotations = /* @__PURE__ */ defineSchema(() =>
  z.record(z.string().max(256), z.json()).optional(),
);
const McpMeta = /* @__PURE__ */ defineSchema(() =>
  z.record(z.string().max(512), z.json()).optional(),
);

export const AttemptToolTextContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("text"),
      text: primitives.string,
      annotations: McpAnnotations,
      _meta: McpMeta,
    })
    .loose(),
);

export const AttemptToolImageContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("image"),
      data: primitives.string,
      mimeType: z.string().min(1).max(128),
      annotations: McpAnnotations,
      _meta: McpMeta,
    })
    .loose(),
);

export const AttemptToolAudioContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("audio"),
      data: primitives.string,
      mimeType: z.string().min(1).max(128),
      annotations: McpAnnotations,
      _meta: McpMeta,
    })
    .loose(),
);

export const AttemptToolResourceLinkContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("resource_link"),
      name: z.string().min(1).max(1_024),
      title: z.string().max(1_024).optional(),
      uri: z.string().min(1).max(16_384),
      description: z.string().max(32_768).optional(),
      mimeType: z.string().max(128).optional(),
      size: z.number().int().nonnegative().optional(),
      icons: z.array(AttemptToolCatalogIcon).max(16).optional(),
      annotations: McpAnnotations,
      _meta: McpMeta,
    })
    .loose(),
);

const AttemptToolTextResource = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      uri: z.string().min(1).max(16_384),
      mimeType: z.string().max(128).optional(),
      text: primitives.string,
      _meta: McpMeta,
    })
    .loose(),
);

const AttemptToolBlobResource = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      uri: z.string().min(1).max(16_384),
      mimeType: z.string().max(128).optional(),
      blob: primitives.string,
      _meta: McpMeta,
    })
    .loose(),
);

export const AttemptToolEmbeddedResourceContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("resource"),
      resource: z.union([AttemptToolTextResource, AttemptToolBlobResource]),
      annotations: McpAnnotations,
      _meta: McpMeta,
    })
    .loose(),
);

export const AttemptToolContent = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    AttemptToolTextContent,
    AttemptToolImageContent,
    AttemptToolAudioContent,
    AttemptToolResourceLinkContent,
    AttemptToolEmbeddedResourceContent,
  ]),
);
export type AttemptToolContent = z.infer<typeof AttemptToolContent>;

/** Exact MCP-shaped result. No output type is fabricated when `outputSchema` is absent. */
export const AttemptToolResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      content: z.array(AttemptToolContent).max(ATTEMPT_TOOL_CATALOG_MAX_CONTENT_BLOCKS),
      structuredContent: jsonObject.optional(),
      isError: primitives.optionalBoolean,
      _meta: McpMeta,
    })
    .loose(),
);
export type AttemptToolResult = z.infer<typeof AttemptToolResult>;

export const ToolGatewayResult = AttemptToolResult;
export type ToolGatewayResult = AttemptToolResult;

export const ToolGatewayCallRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.optionalUuid,
      catalogDigest: sha256,
      identity: ToolGatewayIdentity,
      arguments: jsonObject,
      /** Host-owned Site context. Publisher-controlled iframe code cannot set it. */
      siteArtifactId: primitives.optionalUuid,
      siteVersionId: primitives.optionalUuid,
      /** Opaque, server-issued, single-use capability for an approval-required call. */
      approvalToken: primitives.string.regex(/^ogta_[A-Za-z0-9_-]{43}$/u).optional(),
    })
    .strict()
    .superRefine(requireCompleteSiteToolContext),
);
export type ToolGatewayCallRequest = z.infer<typeof ToolGatewayCallRequest>;

export const ToolGatewayApprovalRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      catalogDigest: sha256,
      identity: ToolGatewayIdentity,
      arguments: jsonObject,
    })
    .strict(),
);
export type ToolGatewayApprovalRequest = z.infer<typeof ToolGatewayApprovalRequest>;

export const ToolGatewayApprovalResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      catalogDigest: sha256,
      identity: ToolGatewayIdentity,
      approvalToken: primitives.string.regex(/^ogta_[A-Za-z0-9_-]{43}$/u),
      expiresAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);
export type ToolGatewayApprovalResponse = z.infer<typeof ToolGatewayApprovalResponse>;

export const ToolGatewayCallResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      catalogDigest: sha256,
      result: ToolGatewayResult,
    })
    .strict(),
);
export type ToolGatewayCallResponse = z.infer<typeof ToolGatewayCallResponse>;

/** A selector, never an authority claim. Symbolic paths use the canonical projection. */
export const ToolGatewayTarget = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ identity: ToolGatewayIdentity }).strict(),
    z.object({ path: z.array(namespaceSegment).min(2).max(8) }).strict(),
  ]),
);
export type ToolGatewayTarget = z.infer<typeof ToolGatewayTarget>;

const targetContext = {
  siteArtifactId: primitives.optionalUuid,
  siteVersionId: primitives.optionalUuid,
};
export const ToolGatewayResolveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      target: ToolGatewayTarget,
      ...targetContext,
    })
    .strict()
    .superRefine(requireCompleteSiteToolContext),
);
export type ToolGatewayResolveRequest = z.infer<typeof ToolGatewayResolveRequest>;

export const ToolGatewayResolvedTool = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      definitionDigest: sha256,
      entry: ToolGatewayCatalogEntry,
    })
    .strict(),
);
export type ToolGatewayResolvedTool = z.infer<typeof ToolGatewayResolvedTool>;

export const ToolGatewayInvokeRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      target: ToolGatewayTarget,
      operationId: primitives.uuid,
      arguments: jsonObject,
      /** Omission explicitly selects the current authorized definition. */
      expectedDefinitionDigest: sha256.optional(),
      approvalToken: primitives.string.regex(/^ogta_[A-Za-z0-9_-]{43}$/u).optional(),
      ...targetContext,
    })
    .strict()
    .superRefine(requireCompleteSiteToolContext),
);
export type ToolGatewayInvokeRequest = z.infer<typeof ToolGatewayInvokeRequest>;

export const ToolGatewayInvokeResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      tool: ToolGatewayResolvedTool,
      result: ToolGatewayResult,
    })
    .strict(),
);
export type ToolGatewayInvokeResponse = z.infer<typeof ToolGatewayInvokeResponse>;

export const ToolGatewayTargetApprovalRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: ToolGatewayIdentity,
      operationId: primitives.uuid,
      arguments: jsonObject,
      expectedDefinitionDigest: sha256,
      /**
       * "Always allow for this Site": this person's standing consent for this
       * Site to run this tool on this connection. Site context only; it never
       * changes the connection-wide permission.
       */
      rememberForSite: z.boolean().optional(),
      ...targetContext,
    })
    .strict()
    .superRefine(requireCompleteSiteToolContext)
    .superRefine((value, ctx) => {
      if (value.rememberForSite && !value.siteArtifactId)
        ctx.addIssue({
          code: "custom",
          path: ["rememberForSite"],
          message: "rememberForSite requires an app context",
        });
    }),
);
export type ToolGatewayTargetApprovalRequest = z.infer<typeof ToolGatewayTargetApprovalRequest>;
export const ToolGatewayTargetApprovalResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      bindingVersion: z.literal(2),
      operationId: primitives.uuid,
      tool: ToolGatewayResolvedTool,
      approvalToken: primitives.string.regex(/^ogta_[A-Za-z0-9_-]{43}$/u),
      expiresAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);
export type ToolGatewayTargetApprovalResponse = z.infer<typeof ToolGatewayTargetApprovalResponse>;

/** The approval screen asks what one tool is and whose account it would use. */
export const ToolGatewayApprovalReviewRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ identity: ToolGatewayIdentity }).strict(),
);
export type ToolGatewayApprovalReviewRequest = z.infer<typeof ToolGatewayApprovalReviewRequest>;
export const ToolGatewayApprovalReviewResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      tool: ToolGatewayResolvedTool,
      /** The connected account's name; null when the tool has none. */
      account: primitives.string.max(1024).nullable(),
    })
    .strict(),
);
export type ToolGatewayApprovalReviewResponse = z.infer<typeof ToolGatewayApprovalReviewResponse>;

/**
 * What the Opengeni frame needs to ask a Site's viewer before a call: the
 * viewer's own accounts that may run the declared tool, or how to connect one.
 * Host code only; Site code never reaches this operation.
 */
export const ToolGatewaySiteConsentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: ToolGatewayIdentity,
      siteArtifactId: primitives.uuid,
      siteVersionId: primitives.uuid,
      /**
       * The call's exact arguments. With them, the response reviews what the
       * call would do on the selected account, as the provider reads it.
       */
      arguments: jsonObject.optional(),
    })
    .strict(),
);
export type ToolGatewaySiteConsentRequest = z.infer<typeof ToolGatewaySiteConsentRequest>;
export const ToolGatewaySiteConsentAccount = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The viewer's own account route for the tool. */
      identity: ToolGatewayIdentity,
      connector: primitives.string.max(200),
      account: primitives.string.max(320),
      /** The viewer's own connection behind the route, for reconnecting it. */
      connectionId: primitives.uuid.optional(),
      /** Changes when a different account is connected to the same connection. */
      connectionGeneration: primitives.nonnegativeInteger.optional(),
      /** The catalog capability that reconnects it, when there is one. */
      capabilityId: primitives.string.max(200).nullable().optional(),
      /** The connection is shared with the workspace rather than the viewer's own. */
      shared: z.boolean().optional(),
    })
    .strict(),
);
export type ToolGatewaySiteConsentAccount = z.infer<typeof ToolGatewaySiteConsentAccount>;
/**
 * The provider's own reading of the exact arguments (for Gmail, the message
 * as it would be sent: a raw message, a draft or a reply), never the Site's
 * description of them.
 */
export const ToolGatewaySiteConsentReview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["generic", "gmail"]),
      email: z
        .object({
          from: z.string().max(4096),
          to: z.string().max(32768),
          cc: z.string().max(32768),
          bcc: z.string().max(32768),
          /** Where replies go instead of `from`, when the message says so. */
          replyTo: z.string().max(32768).optional(),
          subject: z.string().max(32768),
          attachments: primitives.nonnegativeInteger,
        })
        .strict()
        .optional(),
    })
    .strict(),
);
export type ToolGatewaySiteConsentReview = z.infer<typeof ToolGatewaySiteConsentReview>;
export const ToolGatewaySiteConsentResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      /** Empty when the tool runs without an account, or when none is connected. */
      accounts: z.array(ToolGatewaySiteConsentAccount).max(64),
      /** The account route the Site asked for, when it is one of `accounts`. */
      selected: ToolGatewayIdentity.nullable(),
      /**
       * With `arguments`: the review on `selected` (else the first account, or
       * the tool itself when it needs no account). Null when the provider has
       * no review of its own for this tool.
       */
      review: ToolGatewaySiteConsentReview.nullable(),
      /** Set when the viewer must connect an account first. */
      connect: z
        .object({
          capabilityId: primitives.string.max(200).nullable(),
          name: primitives.string.max(200),
          providerDomain: primitives.string.max(200),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);
export type ToolGatewaySiteConsentResponse = z.infer<typeof ToolGatewaySiteConsentResponse>;

/** As many targets as a Site version may declare (`WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX`). */
const SITE_READINESS_TARGETS_MAX = 128;
/**
 * What the viewer of a pinned Site can do with its declared tools, asked
 * before anything runs, so a Site can show "Connect Gmail" or a disabled
 * button instead of failing on click. Advisory only: it never prepares a
 * call or contacts a provider, and every call is still checked in full.
 */
export const ToolGatewaySiteReadinessRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      targets: z.array(ToolGatewayTarget).min(1).max(SITE_READINESS_TARGETS_MAX),
      siteArtifactId: primitives.uuid,
      siteVersionId: primitives.uuid,
    })
    .strict(),
);
/** What a published page sends; its host supplies the Site and version. */
export const ToolGatewaySiteReadinessTargets = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      targets: z.array(ToolGatewayTarget).min(1).max(SITE_READINESS_TARGETS_MAX),
    })
    .strict(),
);
export type ToolGatewaySiteReadinessTargets = z.infer<typeof ToolGatewaySiteReadinessTargets>;
export type ToolGatewaySiteReadinessRequest = z.infer<typeof ToolGatewaySiteReadinessRequest>;
export const ToolGatewaySiteReadinessState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    // It runs when called (it may still ask, see `confirm`).
    "ready",
    // It runs after the viewer confirms in the Opengeni frame.
    "confirm",
    // The viewer has several accounts for it and picks one in the frame.
    "choose_account",
    // The viewer has no account for it yet; the frame offers Connect.
    "connect",
    // The viewer's account for it must sign in again.
    "reconnect",
    // The viewer's account must allow more access first (see `scopes`).
    "grant",
    // Its tool permissions block it on this account.
    "blocked",
    // It needs the viewer in Opengeni (a published address has no frame).
    "open_in_opengeni",
    // It can't run for this viewer on this Site.
    "unavailable",
  ]),
);
export type ToolGatewaySiteReadinessState = z.infer<typeof ToolGatewaySiteReadinessState>;
export const ToolGatewaySiteReadinessTool = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The target as it was asked for. */
      target: ToolGatewayTarget,
      state: ToolGatewaySiteReadinessState,
      /**
       * Whether a call asks first: `never`, `always`, `remembered` (the viewer
       * chose "Always allow" for it on this Site) or `maybe` (it depends on
       * the call or on the provider).
       */
      confirm: z.enum(["never", "always", "remembered", "maybe"]),
      /** The account it runs as, when one is known. */
      runsAs: z
        .object({
          connector: primitives.string.max(200),
          account: primitives.string.max(320),
          /** Shared with the workspace rather than the viewer's own. */
          shared: z.boolean(),
        })
        .strict()
        .nullable(),
      /** The connector it uses ("Gmail"), when it uses one. */
      connector: primitives.string.max(200).nullable(),
      /** The access a `grant` asks the account for. */
      scopes: z.array(primitives.string.max(512)).max(32).optional(),
      /**
       * Why it is `unavailable` when that is the account: `account` means the
       * connected account can't run it (its access is fixed), so no sign-in
       * changes that.
       */
      unavailableReason: z.enum(["account"]).optional(),
    })
    .strict(),
);
export type ToolGatewaySiteReadinessTool = z.infer<typeof ToolGatewaySiteReadinessTool>;
export const ToolGatewaySiteReadinessResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      /** One entry per requested target, in order. */
      tools: z.array(ToolGatewaySiteReadinessTool).max(SITE_READINESS_TARGETS_MAX),
    })
    .strict(),
);
export type ToolGatewaySiteReadinessResponse = z.infer<typeof ToolGatewaySiteReadinessResponse>;

/**
 * The connect card for a pinned App (Site) version: the connected tools its
 * declared tools use that this viewer still has to connect or reconnect,
 * one item per connector or account. Built by the platform from the
 * version's own declarations and the same readiness checks a call uses.
 * Advisory only: it never prepares a call or contacts a provider.
 */
export const ToolGatewaySiteSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      siteArtifactId: primitives.uuid,
      siteVersionId: primitives.uuid,
    })
    .strict(),
);
export type ToolGatewaySiteSetupRequest = z.infer<typeof ToolGatewaySiteSetupRequest>;
export const ToolGatewaySiteSetupAction = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    // The viewer has no account for the connector yet.
    "connect",
    // The viewer's account must sign in again, or allow more access.
    "reconnect",
  ]),
);
export type ToolGatewaySiteSetupAction = z.infer<typeof ToolGatewaySiteSetupAction>;
export const ToolGatewaySiteSetupSharedKey = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    // The viewer is a workspace admin: they add one shared key from a vault.
    "add",
    // Someone else: a workspace admin has to add the key.
    "ask_admin",
  ]),
);
export type ToolGatewaySiteSetupSharedKey = z.infer<typeof ToolGatewaySiteSetupSharedKey>;
export const ToolGatewaySiteSetupItem = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Stable for this viewer, connector and account: the card's dismissal key. */
      key: primitives.string.max(512),
      action: ToolGatewaySiteSetupAction,
      /** The connector ("Gmail"). */
      connector: primitives.string.max(200),
      /** The catalog capability that connects it, when the catalog has one. */
      capabilityId: primitives.string.max(512).nullable(),
      /** The account to sign in again, for `reconnect`. */
      connectionId: primitives.string.max(512).nullable(),
      /** The account's name, for `reconnect`. */
      account: primitives.string.max(320).nullable(),
      /** The account is shared with the workspace rather than the viewer's own. */
      shared: z.boolean(),
      /**
       * Set on the extra `connect` item for a connector that takes an API key
       * when the app's shared syncs wait on it: the workspace connects it
       * once, with a shared key from a vault (a shared service connection).
       * Each person's own use keeps its ordinary `connect` item.
       */
      sharedKey: ToolGatewaySiteSetupSharedKey.optional(),
      /** The declared tools that wait on it. */
      tools: z.array(ToolGatewayIdentity).max(SITE_READINESS_TARGETS_MAX),
      /**
       * Where a published App sends the viewer to finish this in Opengeni (the
       * App in the console, its connect dialog open); null in the console.
       */
      openUrl: primitives.string.max(4096).nullable(),
    })
    .strict(),
);
export type ToolGatewaySiteSetupItem = z.infer<typeof ToolGatewaySiteSetupItem>;
export const ToolGatewaySiteSetupResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      /** Empty when everything the App uses is ready (or nothing can be connected here). */
      items: z.array(ToolGatewaySiteSetupItem).max(SITE_READINESS_TARGETS_MAX),
    })
    .strict(),
);
export type ToolGatewaySiteSetupResponse = z.infer<typeof ToolGatewaySiteSetupResponse>;

/** Remove every "Always allow for this Site" choice the caller made on one Site. */
export const ToolGatewaySiteAllowancesResetRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      siteArtifactId: primitives.uuid,
      siteVersionId: primitives.uuid,
    })
    .strict(),
);
export type ToolGatewaySiteAllowancesResetRequest = z.infer<
  typeof ToolGatewaySiteAllowancesResetRequest
>;
export const ToolGatewaySiteAllowancesResetResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      removed: primitives.nonnegativeInteger,
    })
    .strict(),
);
export type ToolGatewaySiteAllowancesResetResponse = z.infer<
  typeof ToolGatewaySiteAllowancesResetResponse
>;

/** Bounded compatibility manifest, not workspace discovery. */
export const ToolGatewayManifestRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identities: z.array(ToolGatewayIdentity).max(256),
      ...targetContext,
    })
    .strict()
    .superRefine(requireCompleteSiteToolContext),
);
export type ToolGatewayManifestRequest = z.infer<typeof ToolGatewayManifestRequest>;
export const ToolGatewayManifestResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      digest: sha256,
      tools: z.array(ToolGatewayResolvedTool).max(256),
    })
    .strict(),
);
export type ToolGatewayManifestResponse = z.infer<typeof ToolGatewayManifestResponse>;

export const ToolGatewayDeclarationsResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      catalogDigest: sha256,
      moduleSpecifier: z.string().min(1).max(512),
      source: primitives.string.max(16 * 1024 * 1024),
    })
    .strict(),
);
export type ToolGatewayDeclarationsResponse = z.infer<typeof ToolGatewayDeclarationsResponse>;

function requireCompleteSiteToolContext(
  value: { siteArtifactId?: string | undefined; siteVersionId?: string | undefined },
  context: z.RefinementCtx,
): void {
  if ((value.siteArtifactId === undefined) === (value.siteVersionId === undefined)) return;
  context.addIssue({
    code: "custom",
    message: "siteArtifactId and siteVersionId must be provided together",
    path: [value.siteArtifactId === undefined ? "siteArtifactId" : "siteVersionId"],
  });
}

export const CodemodeOperationState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "queued",
    "waiting_for_approval",
    "running",
    "completed",
    "failed",
    "outcome_unknown",
    "cancelled",
  ]),
);
export type CodemodeOperationState = z.infer<typeof CodemodeOperationState>;

/**
 * Durable, attempt-fenced Codemode operation. `requestDigest` binds an
 * idempotency key to one exact call; callers may safely poll/retry the same
 * operation id but may never repurpose it.
 */
export const CodemodeOperation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(CODEMODE_OPERATION_VERSION),
      operationId: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.uuid,
      turnId: primitives.uuid,
      attemptId: primitives.uuid,
      executionGeneration: primitives.positiveInteger,
      catalogDigest: sha256,
      requestDigest: sha256,
      identity: AttemptToolIdentity,
      arguments: jsonObject,
      caller: AttemptToolCaller.refine((caller) => caller.kind === "codemode", {
        message: "Codemode operation caller must be codemode",
      }),
      state: CodemodeOperationState,
      /** Present only for clients that acknowledged durable approval continuation. */
      durableApproval: z.literal(true).optional(),
      approvalRequestId: primitives.optionalUuid,
      result: AttemptToolResult.nullable(),
      errorCode: z.string().min(1).max(128).nullable(),
      errorMessage: z.string().min(1).max(4_096).nullable(),
      createdAt: primitives.string.datetime({ offset: true }),
      claimedAt: primitives.string.datetime({ offset: true }).nullable(),
      executionStartedAt: primitives.string.datetime({ offset: true }).nullable(),
      completedAt: primitives.string.datetime({ offset: true }).nullable(),
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);
export type CodemodeOperation = z.infer<typeof CodemodeOperation>;

export const CodemodeCallRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Opt-in transport capability, never permission to execute. */
      durableApproval: z.literal(true).optional(),
      operationId: primitives.uuid,
      catalogDigest: sha256,
      identity: AttemptToolIdentity,
      arguments: jsonObject,
    })
    .strict(),
);
export type CodemodeCallRequest = z.infer<typeof CodemodeCallRequest>;

export const CodemodeCallSubmission = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operation: CodemodeOperation,
      dispatch: z.enum(["accepted", "already_running", "terminal", "unavailable", "rejected"]),
    })
    .strict(),
);
export type CodemodeCallSubmission = z.infer<typeof CodemodeCallSubmission>;

/** Tiny NATS wake-up. Postgres, never the broker payload, is durable truth. */
export const CodemodeDispatchRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(CODEMODE_OPERATION_VERSION),
      operationId: primitives.uuid,
      catalogDigest: sha256,
    })
    .strict(),
);
export type CodemodeDispatchRequest = z.infer<typeof CodemodeDispatchRequest>;

export const CodemodeDispatchAck = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(CODEMODE_OPERATION_VERSION),
      operationId: primitives.uuid,
      status: z.enum(["accepted", "already_running", "terminal", "unavailable", "rejected"]),
    })
    .strict(),
);
export type CodemodeDispatchAck = z.infer<typeof CodemodeDispatchAck>;
