import type { OperationResourcePolicy } from "@opengeni/agent-proto";
import type { SelfhostedOperationResourcePolicy } from "./types";

export const decoder = new TextDecoder();

export const encoder = new TextEncoder();

// Keep one RPC reply comfortably below the agent's negotiated 1 MiB payload
// ceiling. `fsRead` is ranged, so larger logical reads are assembled here.
export const SELFHOSTED_FS_READ_CHUNK_BYTES = 512 * 1024;

export const SELFHOSTED_PLACEMENT_PRIVATE_PREFIX = "/tmp/opengeni-private/";

export const SELFHOSTED_PLACEMENT_PRIVATE_MAX_BYTES = 128 * 1024;

// Private files (secretfile values up to the vault's 256 KiB file limit) stay
// well below the 1 MiB RPC payload ceiling.
export const SELFHOSTED_PLACEMENT_PRIVATE_FILE_MAX_BYTES = 512 * 1024;

/** Windows PowerShell ships with every supported Windows release; `pwsh` may not. */
export const WINDOWS_EXEC_COMMAND_SHELL = "powershell.exe";

/** The image tool-output shape the SDK's view_image tool expects (mirror of
 *  `ToolOutputImage` — not re-exported by `@openai/agents/sandbox`, so structural). */
export interface SelfhostedImageOutput {
  type: "image";
  image: { data: Uint8Array; mediaType: string };
}

/** Default control-op timeout. A transient miss surfaces as `agent_reconnecting`
 *  (the turn pauses + retries); it is NOT a hard failure. */
export const SELFHOSTED_DEFAULT_TIMEOUT_MS = 30_000;

/** Reply grace after an agent-side exec deadline. The child is terminated at
 *  `ExecRequest.timeoutMs`; this outer window lets the typed `timedOut` response
 *  cross NATS before request/reply gives up. */
export const SELFHOSTED_EXEC_REPLY_GRACE_MS = 5_000;

/** nats.js ultimately schedules a JS timer; stay inside the signed 32-bit timer
 *  range while also fitting the reply grace. */
export const SELFHOSTED_MAX_EXEC_TIMEOUT_MS = 2_147_483_647 - SELFHOSTED_EXEC_REPLY_GRACE_MS;

export const SELFHOSTED_BACKGROUND_DEFAULT_YIELD_MS = 10_000;

/**
 * The longest foreground wait before a command continues in the background:
 * the command finish floor (COMMAND_FINISH_FLOOR_MS), so a command that ends
 * within a minute returns its result in the same call, as on a managed
 * sandbox. A Steer still takes effect at once: the turn ends the wait early
 * through `yieldExecCommand`.
 */
export const SELFHOSTED_BACKGROUND_MAX_YIELD_MS = 60_000;

export function normalizeOperationResourcePolicy(
  policy: SelfhostedOperationResourcePolicy | undefined,
): OperationResourcePolicy | undefined {
  const memoryMaxBytes = policy?.memoryMaxBytes ?? null;
  const memoryHighBytes = policy?.memoryHighBytes ?? null;
  const cpuMaxMillicores = policy?.cpuMaxMillicores ?? null;
  for (const [name, value] of [
    ["memoryMaxBytes", memoryMaxBytes],
    ["memoryHighBytes", memoryHighBytes],
  ] as const) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new Error(`${name} must be a positive safe-integer byte count or null`);
    }
  }
  if (memoryMaxBytes !== null && memoryHighBytes !== null && memoryHighBytes > memoryMaxBytes) {
    throw new Error("memoryHighBytes cannot exceed memoryMaxBytes");
  }
  if (
    cpuMaxMillicores !== null &&
    (!Number.isInteger(cpuMaxMillicores) || cpuMaxMillicores <= 0 || cpuMaxMillicores > 0xffff_ffff)
  ) {
    throw new Error("cpuMaxMillicores must be a positive uint32 value or null");
  }
  if (memoryMaxBytes === null && memoryHighBytes === null && cpuMaxMillicores === null) {
    return undefined;
  }
  return {
    ...(memoryMaxBytes !== null ? { memoryMaxBytes: String(memoryMaxBytes) } : {}),
    ...(memoryHighBytes !== null ? { memoryHighBytes: String(memoryHighBytes) } : {}),
    ...(cpuMaxMillicores !== null ? { cpuMaxMillicores } : {}),
  };
}
