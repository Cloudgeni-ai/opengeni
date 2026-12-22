import {
  ProviderCommandInputOutcomeUnknownError,
  isProviderCommandObservationUnavailableError,
} from "../provider-command-session";
import { ActiveBackendUnresolvableError } from "../routing/backend-resolver";
import { type RoutedCallScope, runRoutedToolCall } from "../routing/routed-call-scope";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingWorkspaceRootChangedError,
  isRoutingMutationOutputRejectedError,
  renderRoutingMutationOutcomeUnknownToolResult,
} from "../routing/routing-session/errors";
import { runToolCallWithSandboxTiming } from "../routing/tool-call-sandbox-timing";
import { SynchronousCommandOutcomeUnknownError } from "../synchronous-command";
import type { FunctionTool, ToolCallDetails } from "./types";

/**
 * The model-facing rendering for a fault raised on a direct (non-SDK-tool)
 * retained-process path. A durable terminal-process fence is not a retryable
 * tool failure: replay its already-known exit/loss result without another
 * provider call. Every other fault mirrors the Agents SDK's default tool
 * `errorFunction` byte-for-byte so `write_stdin` to a retained PTY reports a
 * fenced/failed admission exactly like `exec_command` on the same lease: as the
 * tool's string result, keeping the run alive instead of failing the turn.
 */
export function renderDirectToolFault(error: unknown, retainedProcessSessionId?: number): string {
  if (isRoutingMutationOutputRejectedError(error)) throw error;
  if (error instanceof SynchronousCommandOutcomeUnknownError) return error.message;
  if (error instanceof ProviderCommandInputOutcomeUnknownError) {
    return `Command input acknowledgement unavailable${retainedProcessSessionId === undefined ? "" : ` for session ID ${retainedProcessSessionId}`}. The input may have been accepted; its outcome is unknown and it was not resent. Do not resend stdin. Inspect the existing command with write_stdin using empty chars.`;
  }
  if (isProviderCommandObservationUnavailableError(error)) {
    return `Command observation unavailable${retainedProcessSessionId === undefined ? "" : ` for session ID ${retainedProcessSessionId}`}. Outcome unknown; the original invocation remains retained. Do not replay the command or resend stdin; observe the existing command.`;
  }
  try {
    const terminal = error as {
      name?: unknown;
      code?: unknown;
      state?: unknown;
      exitCode?: unknown;
    };
    if (
      retainedProcessSessionId !== undefined &&
      Number.isSafeInteger(retainedProcessSessionId) &&
      terminal.name === "SandboxRetainedProcessTerminalError" &&
      terminal.code === "process_fenced"
    ) {
      if (
        terminal.state === "exited" &&
        typeof terminal.exitCode === "number" &&
        Number.isSafeInteger(terminal.exitCode)
      ) {
        return `Process exited with code ${terminal.exitCode}\n\nOutput:\n`;
      }
      if (terminal.state === "lost" || terminal.state === "exited") {
        return `write_stdin failed: session not found: ${retainedProcessSessionId}`;
      }
    }
  } catch {
    // A hostile error Proxy must not replace the original safe fault renderer.
  }
  if (error instanceof RoutingMutationOutcomeUnknownError)
    return renderRoutingMutationOutcomeUnknownToolResult(error);
  const details = error instanceof Error ? error.toString() : String(error);
  return `An error occurred while running the tool. Please try again. Error: ${details}`;
}

/**
 * The result of a call that the routed sandbox refused before anything
 * started, because the session moved to a route this attempt cannot serve
 * while the call's step was running. The next step runs on the new route.
 */
export const ROUTE_MOVED_CALL_NOT_STARTED =
  "Not run: this chat moved to another machine during this step, so this call did not start. The next step runs on that machine; call it again there if it is still needed.";

/** A route move this attempt cannot serve, refused before dispatch. Walks only
 * structural `cause` and AggregateError links, never message text. */
export function isRouteMoveRefusal(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let inspected = 0; pending.length > 0 && inspected < 16; inspected += 1) {
    const current = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof RoutingWorkspaceRootChangedError) return true;
    if (
      current instanceof ActiveBackendUnresolvableError &&
      current.code === "home_unavailable_this_turn"
    )
      return true;
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return false;
}

/** A call refused by a route move before any of its operations resolved a
 * route started nothing: return that as its result, so the step settles with
 * a certain outcome for every call and the attempt ends at the next model
 * request. A refusal after the call already reached a route still fails.
 * `scopeFor` gives each call's routed-call scope, so an attempt that ends can
 * read and settle it. */
export function withRouteMoveContainment(
  tool: FunctionTool,
  scopeFor: (details: ToolCallDetails | undefined) => RoutedCallScope,
): FunctionTool {
  return {
    ...tool,
    invoke: (runContext, input, details) =>
      runToolCallWithSandboxTiming(runContext, details?.toolCall?.callId, () =>
        runRoutedToolCall(
          () => tool.invoke(runContext, input, details),
          isRouteMoveRefusal,
          () => ROUTE_MOVED_CALL_NOT_STARTED,
          scopeFor(details),
        ),
      ),
  };
}
