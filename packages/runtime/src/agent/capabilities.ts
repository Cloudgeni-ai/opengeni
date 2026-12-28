import { type Tool, applyDiff } from "@openai/agents";
import {
  type Capabilities,
  type SandboxSessionLike,
  filesystem,
  shell,
} from "@openai/agents/sandbox";
import {
  type Settings,
  collectSandboxEnvironment,
  resolveFirstPartyDelegationVerificationSecrets,
} from "@opengeni/config";
import { type SecretResolver, isSecretReferenceError } from "@opengeni/contracts";
import { linkApplyPatchRobust } from "../apply-patch-robust";
import { linkApplyPatchThen } from "../apply-patch-then";
import {
  type RetainableSessionImageOutputHook,
  withRetainableSessionImageOutputHook,
} from "../retained-session-image";
import { ensureReadableStreamFrom } from "../runs/readable-stream";
import {
  type RuntimeSkillActivation,
  type RuntimeSkillComposition,
  composeRuntimeSkills,
} from "../runtime-skills";
import {
  isModalCommandStartOutcomeUnknownError,
  isModalTaskExecStartPreDispatchUnavailableError,
  isProviderCommandObservationUnavailableError,
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  renderRoutingMutationOutcomeUnknownToolResult,
  secretLedgerKeyFor,
  setSelfhostedApplyDiff,
  withCommandNotStartedCallProof,
  withRoutingMutationOutputRejectionFence,
} from "../sandbox";
import type { CredentialEnvironment } from "../sandbox/credential-profile-delivery";
import { withLeanExecCommandArguments } from "../sandbox/lean-exec-arguments";
import { type TurnToolCancellationFence } from "../sandbox/turn-tool-cancellation/types";
import {
  createTurnToolCancellationController,
  wrapCapabilityToolsForTurnCancellation,
} from "../sandbox/turn-tool-cancellation";
import { isRouteMoveRefusal } from "../sandbox/turn-tool-cancellation/tool-faults";
import {
  withCodexAddFileApplyPatch,
  withModelFacingApplyPatchFunction,
} from "../tools/apply-patch-tool";
import {
  neutralizeStructuredToolTransport,
  showHeifImagesAsJpeg,
  withExecOpCorrelation,
  withStructuredViewImageFunctionResults,
  withoutImageInputTools,
} from "../tools/tool-results";
import {
  type RepositorySkillReaderMode,
  type RepositorySkillsIndex,
  type WorkspaceSkillSearchPath,
  workspaceSkills,
} from "../workspace-skills";
import type { ComputerToolMode } from "./build-options";

// Inject the SDK's V4A `applyDiff` into the selfhosted session's apply_patch editor
// at module load. The leaf can't import `applyDiff` (agent-loop root), so this
// module — which already imports `@openai/agents` — wires it once. A selfhosted
// active backend can now apply file edits over its NATS fs ops with the SDK's exact
// diff semantics; without this, `createEditor()` throws a clear "not injected" error
// rather than mis-editing. Runs at import time, before any turn binds a capability.
setSelfhostedApplyDiff(
  applyDiff as unknown as (input: string, diff: string, mode?: "default" | "create") => string,
);

ensureReadableStreamFrom();

export function buildAgentCapabilities(
  settings: Settings,
  skillActivations: readonly RuntimeSkillActivation[] = [],
  options: {
    sandboxEnvironment?: Record<string, string>;
    authorizeAttemptExecution?: () => Promise<void> | void;
    editableArtifactToolsAvailable?: boolean;
    videoGenerationAvailable?: boolean;
    workspaceSkillPaths?: readonly WorkspaceSkillSearchPath[];
    structuredToolTransport?: boolean;
    supportsImageInput?: boolean;
    /** @deprecated Managed ComputerSession tools replace model-bound desktop capability tools. */
    computerToolMode?: ComputerToolMode;
    /** @deprecated Managed ComputerSession tools replace model-bound desktop readiness hooks. */
    onComputerUseReady?: (session: SandboxSessionLike) => Promise<void>;
    onRetainableSessionImageOutput?: RetainableSessionImageOutputHook;
    turnCancellationSignal?: AbortSignal;
    onToolCancellationFence?: (fence: TurnToolCancellationFence) => void;
    secretResolver?: SecretResolver | null;
    credentials?: CredentialEnvironment | null;
  } = {},
): ReturnType<typeof Capabilities.default> {
  return buildAgentCapabilitiesFromComposition(
    settings,
    composeRuntimeSkills(skillActivations, {
      editableArtifacts: options.editableArtifactToolsAvailable === true,
      sites: true,
      videoGeneration: options.videoGenerationAvailable === true,
    }),
    options,
  );
}

export function buildAgentCapabilitiesFromComposition(
  settings: Settings,
  skillComposition: RuntimeSkillComposition,
  options: {
    sandboxEnvironment?: Record<string, string>;
    authorizeAttemptExecution?: () => Promise<void> | void;
    editableArtifactToolsAvailable?: boolean;
    videoGenerationAvailable?: boolean;
    workspaceSkillPaths?: readonly WorkspaceSkillSearchPath[];
    deferRepositorySkillIndex?: boolean;
    /** How `repository_skill_read` is offered (BuildAgentOptions.repositorySkillReader). */
    repositorySkillReader?: RepositorySkillReaderMode;
    /** Loaded tools are called through tool_invoke (generic routes). */
    genericToolDispatch?: boolean;
    publishRepositorySkills?: (index: RepositorySkillsIndex | null) => Promise<void>;
    structuredToolTransport?: boolean;
    supportsImageInput?: boolean;
    computerToolMode?: ComputerToolMode;
    onComputerUseReady?: (session: SandboxSessionLike) => Promise<void>;
    onRetainableSessionImageOutput?: RetainableSessionImageOutputHook;
    turnCancellationSignal?: AbortSignal;
    onToolCancellationFence?: (fence: TurnToolCancellationFence) => void;
    secretResolver?: SecretResolver | null;
    credentials?: CredentialEnvironment | null;
  },
): ReturnType<typeof Capabilities.default> {
  // A secret resolver needs the controller's wrappers even without a turn
  // signal: they are where references are resolved below every recorder.
  const toolCancellation =
    options.turnCancellationSignal ||
    options.onToolCancellationFence ||
    options.secretResolver ||
    options.credentials
      ? createTurnToolCancellationController(options.turnCancellationSignal, {
          sandboxTemporaryDirectory:
            (options.sandboxEnvironment ?? collectSandboxEnvironment(settings)).TMPDIR || "/tmp",
          ...(options.secretResolver ? { secretResolver: options.secretResolver } : {}),
          // Every worker derives the same key, so a later turn reads the
          // sandbox ledger an earlier one wrote.
          ...(options.secretResolver
            ? {
                secretLedgerKey: secretLedgerKeyFor(
                  resolveFirstPartyDelegationVerificationSecrets(settings),
                ),
              }
            : {}),
          ...(options.credentials ? { credentials: options.credentials } : {}),
        })
      : null;
  if (toolCancellation) options.onToolCancellationFence?.(toolCancellation);
  // The `filesystem()` capability picks hosted-vs-function tool variants from the
  // bound model instance (supportsApplyPatchTransport / structured tool output).
  // When the caller declares the backend does NOT support hosted sandbox tools,
  // neutralize this capability's model binding so tools() falls to the function
  // variants. Successful view_image data URLs are restored to typed image
  // results below; text-only/unproven wires remove the image tool entirely.
  // Scoped to filesystem: shell() is always a function-tool transport.
  const configureFilesystemTools = (tools: Tool<unknown>[]): Tool<unknown>[] => {
    const typedTools = withModelFacingApplyPatchFunction(withCodexAddFileApplyPatch(tools), {
      then: settings.experimentApplyPatchThen,
    });
    const transportTools =
      options.structuredToolTransport === false
        ? withStructuredViewImageFunctionResults(typedTools)
        : typedTools;
    const imageCapableTools =
      options.supportsImageInput === false
        ? withoutImageInputTools(transportTools)
        : transportTools;
    return withRetainableSessionImageOutputHook(
      imageCapableTools,
      options.onRetainableSessionImageOutput,
    );
  };
  const filesystemCapability = filesystem({
    configureTools: configureFilesystemTools,
  });
  showHeifImagesAsJpeg(filesystemCapability);
  if (options.structuredToolTransport === false || options.authorizeAttemptExecution) {
    neutralizeStructuredToolTransport(filesystemCapability);
  }
  // Per-section apply_patch is the innermost call-level wrapper: turn
  // cancellation (secret references and `secretfile` in content lines), attempt
  // authorization and the routing fences below see the whole patch once,
  // before any section is applied.
  if (settings.experimentApplyPatchThen) {
    linkApplyPatchRobust(
      filesystemCapability as unknown as Parameters<typeof linkApplyPatchRobust>[0],
    );
  }
  const caps: ReturnType<typeof Capabilities.default> = [
    filesystemCapability,
    shell({
      // The SDK normally renders every shell error into model-facing text.
      // Preserve that behavior except for client-side, pre-dispatch Modal
      // readiness proof, which reaches bounded same-turn recovery.
      execCommandErrorFunction: (_context, error) => {
        // A delivery-time refusal (unsupported shell, binary value) happened
        // before dispatch: give the model the structured, value-free error.
        if (isSecretReferenceError(error)) return error.toModelOutput();
        if (isProviderCommandObservationUnavailableError(error)) {
          return "Managed sandbox command observation unavailable. Outcome unknown. Do not replay the command or resend stdin; observe the existing invocation.";
        }
        if (isModalTaskExecStartPreDispatchUnavailableError(error)) throw error;
        if (isRoutingMutationOutputRejectedError(error)) throw error;
        // The turn's call-level wrapper knows whether this call reached a
        // route; it reports a refused move as not started (or fails closed).
        if (toolCancellation && isRouteMoveRefusal(error)) throw error;
        if (isRoutingMutationOutcomeUnknownError(error)) {
          // The outer physical fence must retain the exact process before
          // rendering uncertainty. Platform/setup calls still throw normally.
          if (toolCancellation) throw error;
          return renderRoutingMutationOutcomeUnknownToolResult(error);
        }
        if (isModalCommandStartOutcomeUnknownError(error)) {
          return "Managed sandbox command start outcome unknown. The command may have executed. Do not blindly retry it; inspect the existing sandbox state before taking further action.";
        }
        const details = error instanceof Error ? error.toString() : String(error);
        return `An error occurred while running the tool. Please try again. Error: ${details}`;
      },
      ...(toolCancellation ? {} : { configureTools: withExecOpCorrelation }),
    }),
  ];
  if (options.workspaceSkillPaths?.length) {
    caps.push(
      workspaceSkills(
        options.workspaceSkillPaths,
        skillComposition.configuredNames,
        skillComposition.nativeToolNames,
        {
          ...(options.deferRepositorySkillIndex ? { deferred: true } : {}),
          ...(options.repositorySkillReader !== undefined &&
          options.repositorySkillReader !== "listed"
            ? { reader: options.repositorySkillReader }
            : {}),
          ...(options.genericToolDispatch ? { genericToolDispatch: true } : {}),
          ...(options.publishRepositorySkills ? { publish: options.publishRepositorySkills } : {}),
        },
      ),
    );
  }
  if (toolCancellation) {
    for (const capability of caps) {
      wrapCapabilityToolsForTurnCancellation(
        capability as unknown as { tools(): Tool<unknown>[] },
        toolCancellation,
      );
    }
  }
  if (options.authorizeAttemptExecution) {
    for (const capability of caps) {
      const target = capability as unknown as { tools(): Tool<unknown>[] };
      const original = target.tools;
      target.tools = function () {
        return original.call(this).map((tool) => {
          if (tool.type !== "function") return tool;
          const invoke = tool.invoke;
          return {
            ...tool,
            invoke: async (context, input, details) => {
              await options.authorizeAttemptExecution!();
              return invoke(context, input, details);
            },
          };
        });
      };
    }
  }
  // The SDK write_stdin and apply_patch fallbacks catch provider errors
  // internally. Preserve exact typed settlement rejection outside that catch,
  // with an invocation-local routing fence against later batch dispatch.
  for (const capability of caps) {
    const target = capability as unknown as { tools(): Tool<unknown>[] };
    const original = target.tools;
    target.tools = function () {
      return original.call(this).map((tool) => {
        if (tool.type !== "function") return tool;
        const invoke = tool.invoke;
        return {
          ...tool,
          invoke: (context, input, details) =>
            withRoutingMutationOutputRejectionFence(() => invoke(context, input, details)),
        };
      });
    };
  }
  // A proven pre-dispatch start failure is rethrown above for same-turn
  // recovery. Bind that proof to its exact call so settlement can record the
  // call as not started (replay safe) instead of outcome unknown.
  for (const capability of caps) {
    const target = capability as unknown as { tools(): Tool<unknown>[] };
    const original = target.tools;
    target.tools = function () {
      return original.call(this).map((tool) => withCommandNotStartedCallProof(tool as never));
    };
  }
  // Lean non-strict `exec_command` schema. Outermost, so every inner layer
  // (SDK parser, turn cancellation, routing fence) sees canonical arguments.
  // Its wait text and `background` flag describe the finish floor, which the
  // turn-cancellation controller applies whenever it is installed.
  const finishFloor = toolCancellation !== null;
  for (const capability of caps) {
    const target = capability as unknown as { tools(): Tool<unknown>[] };
    const original = target.tools;
    target.tools = function () {
      return withLeanExecCommandArguments(original.call(this), { finishFloor });
    };
  }
  // `then` on the function apply_patch runs through the final exec_command
  // above, so this link is installed after every other tool wrapper.
  const shellCapability = caps.find((capability) => capability.type === "shell");
  if (settings.experimentApplyPatchThen && shellCapability) {
    linkApplyPatchThen(
      filesystemCapability as unknown as Parameters<typeof linkApplyPatchThen>[0],
      shellCapability as unknown as Parameters<typeof linkApplyPatchThen>[1],
    );
  }
  return caps;
}
