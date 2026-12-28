import {
  ATTEMPT_TOOL_CATALOG_VERSION,
  AttemptToolCall,
  type AttemptToolCall as AttemptToolCallValue,
  AttemptToolCaller,
  type AttemptToolCatalog as AttemptToolCatalogValue,
  type AttemptToolCatalogEntry as AttemptToolCatalogEntryValue,
  type AttemptToolIdentity,
  type AttemptToolResult as AttemptToolResultValue,
} from "@opengeni/contracts";
import {
  type PreparedToolGatewayCall,
  type ToolGateway,
  type ToolGatewayArgumentResolver,
  type ToolGatewayCallLifecycle,
  type ToolGatewayCatalogWarning,
  type ToolGatewayDefinition,
  prepareToolGatewayDefinitions,
} from "@opengeni/tool-gateway";
import { immutableVerifiedCatalog } from "./attempt-tool-catalog";

export type AttemptToolScope = Pick<
  AttemptToolCatalogValue,
  "accountId" | "workspaceId" | "sessionId" | "turnId" | "attemptId" | "executionGeneration"
>;

export type AttemptToolExecutionContext = {
  operationId: string;
  caller: AttemptToolCaller;
  /** Trusted in-process SDK correlation; not operation identity or approval authority. */
  sourceCallId?: string;
  /** In-process transport metadata; never part of catalog identity or digest. */
  transportMeta?: Record<string, unknown> | null;
  signal?: AbortSignal;
};

export type AttemptToolDefinition = Omit<AttemptToolCatalogEntryValue, "codemodePath"> & {
  /** Optional human-readable path. Unsafe/colliding segments are normalized. */
  codemodePath?: readonly string[];
  /** In-process execution lifecycle shared by model MCP and Codemode. */
  lifecycle?: ToolGatewayCallLifecycle;
  /**
   * Reference names of tools a model call with these arguments makes
   * available, such as the tools a Skill declares. The runtime loads them
   * after the call's result, like a tool_search load. In-process only.
   */
  discloses?: (args: Record<string, unknown>) => Promise<readonly string[]>;
  execute: (
    args: Record<string, unknown>,
    context: AttemptToolExecutionContext,
  ) => Promise<AttemptToolResultValue> | AttemptToolResultValue;
};

export type AttemptToolAuthorization = (input: {
  call: AttemptToolCallValue;
  entry: AttemptToolCatalogEntryValue;
}) => Promise<void> | void;

export type CreateAttemptToolEnvironmentInput = {
  scope: AttemptToolScope;
  generation: number;
  /** Trusted host's accepted native permission set, never caller input. */
  firstPartyMcpPermissions?: AttemptToolCatalogValue["firstPartyMcpPermissions"];
  definitions: readonly AttemptToolDefinition[];
  createdAt?: Date;
  authorize?: AttemptToolAuthorization;
  /** Host-only approval projection for one exact model invocation. */
  confirmModelApproval?: (input: { modelName: string; subjectId: string }) => boolean;
  /** Trusted secret-reference resolution; runs after approval, before execution. */
  resolveArguments?: ToolGatewayArgumentResolver;
  /** Also receives the builder's warnings after they are logged, e.g. to tell the model. */
  onWarnings?: (warnings: readonly ToolGatewayCatalogWarning[]) => void;
};

export type ModelAttemptToolCall = {
  operationId?: string;
  /** Exact SDK call id supplied by the host, never inferred from arguments or metadata. */
  sourceCallId?: string;
  modelName: string;
  arguments: Record<string, unknown>;
  subjectId: string;
  transportMeta?: Record<string, unknown> | null;
  signal?: AbortSignal;
  /** The identity advertised under `modelName`; a call bound to another tool is not found. */
  expectedIdentity?: AttemptToolIdentity;
};

export class AttemptToolEnvironment {
  constructor(
    readonly catalog: AttemptToolCatalogValue,
    private readonly gateway: ToolGateway,
  ) {}

  async call(
    input: AttemptToolCallValue,
    context: {
      transportMeta?: Record<string, unknown> | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<AttemptToolResultValue> {
    return await (await this.prepareCall(input, context)).execute();
  }

  async prepareCall(
    input: AttemptToolCallValue,
    context: {
      transportMeta?: Record<string, unknown> | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<PreparedToolGatewayCall> {
    const call = AttemptToolCall.parse(input);
    return await this.gateway.prepareCall(call, context);
  }

  effectDigest(identity: AttemptToolIdentity): string {
    return this.gateway.effectDigest(identity);
  }

  async callModel(input: ModelAttemptToolCall): Promise<AttemptToolResultValue> {
    return await this.gateway.callModel(input);
  }

  /** The checked, possibly repaired arguments `callModel` would run with; throws its rejection. */
  admitModelArguments(
    input: Pick<ModelAttemptToolCall, "modelName" | "arguments" | "expectedIdentity">,
  ): Record<string, unknown> {
    return this.gateway.admitModelArguments(input);
  }
}

export function createAttemptToolEnvironment(
  input: CreateAttemptToolEnvironmentInput,
): AttemptToolEnvironment {
  // The environment's closures outlive this function by a whole turn. They use
  // these, never `input`, which would keep every definition alive with them.
  const { scope, onWarnings, confirmModelApproval, authorize } = input;
  const createdAt = (input.createdAt ?? new Date()).toISOString();
  const prepared = prepareToolGatewayDefinitions(
    input.definitions.map((definition): ToolGatewayDefinition => {
      // The closure holds the executor alone, not a second copy of the definition.
      const { execute } = definition;
      return {
        ...definition,
        execute: async (argumentsValue, context) =>
          await execute(argumentsValue, {
            ...context,
            caller: AttemptToolCaller.parse(context.caller),
          }),
      };
    }),
    {
      onWarnings: (warnings) => {
        console.warn("[codemode] attempt tool catalog built without some tools as listed", {
          event: "tool_catalog_degraded",
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          turnId: scope.turnId,
          attemptId: scope.attemptId,
          count: warnings.length,
          warnings: warnings.slice(0, 32),
        });
        try {
          onWarnings?.(warnings);
        } catch {
          // Reporting must never fail the catalog build.
        }
      },
    },
  );
  const unsigned = {
    version: ATTEMPT_TOOL_CATALOG_VERSION,
    ...scope,
    generation: input.generation,
    createdAt,
    ...(input.firstPartyMcpPermissions !== undefined
      ? { firstPartyMcpPermissions: [...input.firstPartyMcpPermissions] }
      : {}),
    entries: [...prepared.entries],
  };
  const catalog = immutableVerifiedCatalog(unsigned);
  return new AttemptToolEnvironment(
    catalog,
    prepared.create({
      catalogDigest: catalog.digest,
      requireApproval: (entry, caller) => caller.kind === "codemode" && entry.approval === "human",
      ...(confirmModelApproval
        ? {
            confirmModelApproval: ({ entry, subjectId }) =>
              confirmModelApproval({
                modelName: entry.modelName,
                subjectId,
              }),
          }
        : {}),
      ...(authorize
        ? {
            authorize: async ({ call, entry }) =>
              await authorize({
                call: AttemptToolCall.parse(call),
                entry,
              }),
          }
        : {}),
      ...(input.resolveArguments ? { resolveArguments: input.resolveArguments } : {}),
    }),
  );
}
