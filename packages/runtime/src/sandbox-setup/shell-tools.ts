import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import { withSandboxOperationPurpose } from "../sandbox/operation-purpose";
import {
  type ManagedShellTools,
  installManagedShellTools,
  loadManagedShellTools,
} from "../sandbox/shell-tools";
import { TurnSandboxCommandCancelledError } from "../sandbox/turn-tool-cancellation/types";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHookContext,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";

/**
 * Managed sandboxes whose commands the worker runs itself. Compute sandboxes,
 * Connected Machines and run_on targets run commands through the machine
 * agent, which carries its own rg and jq; `local` is the operator's own host.
 */
export function managedShellToolsBackend(backend: Settings["sandboxBackend"] | undefined): boolean {
  return backend !== undefined && MANAGED_SHELL_TOOLS_BACKENDS.has(backend);
}

/** Listed explicitly, so a new backend receives nothing until it is added here. */
const MANAGED_SHELL_TOOLS_BACKENDS: ReadonlySet<Settings["sandboxBackend"]> = new Set([
  "docker",
  "modal",
  "daytona",
  "runloop",
  "e2b",
  "blaxel",
  "cloudflare",
  "vercel",
]);

/**
 * Delivers the release's rg and jq beside the managed Codemode client. Best
 * effort: a box that cannot receive them keeps its own tools, so only a turn
 * cancellation stops setup here.
 */
export async function runManagedShellToolsHook(
  session: SandboxSessionLike,
  context: SandboxLifecycleHookContext,
  load: () => Promise<ManagedShellTools | null> = loadManagedShellTools,
): Promise<void> {
  try {
    const tools = await load();
    if (!tools) return;
    const result = await withSandboxOperationPurpose("hook.shell-tools", () =>
      installManagedShellTools(
        session,
        tools,
        async (cmd) =>
          await runSandboxLifecycleCommand(
            session,
            {
              cmd,
              workdir: "/workspace",
              ...(context.runAs ? { runAs: context.runAs } : {}),
              yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
              maxOutputTokens: 1_000,
            },
            context.commandRunner,
          ),
        context.runAs,
        context.codemodeClientDownload?.shellTools,
      ),
    );
    if (result === "failed") {
      console.warn("Managed shell tools were not delivered; the box keeps its own tools");
    }
  } catch (error) {
    if (error instanceof TurnSandboxCommandCancelledError) throw error;
    console.warn("Managed shell tools were not delivered; the box keeps its own tools", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
