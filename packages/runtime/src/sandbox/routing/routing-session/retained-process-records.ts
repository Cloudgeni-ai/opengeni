import { isExecSessionLostBanner } from "../../exec-banner";
import { parseExecBannerExitCode, parseExecBannerSessionId } from "../../exec-banner";
import type { ProviderCommandOutput } from "../../provider-command-session";
import type { SynchronousCommandPage } from "../../synchronous-command";
import type {
  ResolvedActiveBackend,
  RoutableBackendSession,
  RoutingRetainedProcess,
  RoutingRetainedProcessTerminalProof,
  RoutingSandboxSessionDeps,
} from "./types";

export type PendingParentPromotion = Parameters<
  NonNullable<RoutingSandboxSessionDeps["afterMutation"]>
>[0];

/** Why an internal retained process runs. `synchronous_filesystem`: an inline
 * filesystem subprocess its request waits for. `workspace_transfer`: a file
 * transfer job that outlives the request that started it. Neither is a
 * model-visible session background command. */
export type RetainedProcessPurpose = "synchronous_filesystem" | "workspace_transfer";

/** What an internal retained process is for, and what its settlement needs
 * to know about it (see `afterMutation`). */
export type RetainedProcessIntent = {
  purpose: RetainedProcessPurpose;
  transferPartialPath?: string;
};

/** The settlement fields of an internal retained process's intent. */
export function retainedProcessIntentFields(intent: RetainedProcessIntent | undefined): {
  retainedProcessPurpose?: RetainedProcessPurpose;
  transferPartialPath?: string;
} {
  if (!intent) return {};
  return {
    retainedProcessPurpose: intent.purpose,
    ...(intent.transferPartialPath ? { transferPartialPath: intent.transferPartialPath } : {}),
  };
}

export type PendingProcessMutationSettlement = Parameters<
  NonNullable<RoutingSandboxSessionDeps["afterProcessMutation"]>
>[0];

export type ProcessReadSnapshot = (
  result: string,
  page: ProviderCommandOutput | null,
  nativePage?: SynchronousCommandPage | null,
) => void;

export type SharedProcessRead = {
  result: Promise<string>;
  /** Copied before capture removes the provider's receipt. This grants output
   * to concurrent observers, not another ACK or provider invocation. */
  snapshot?: {
    result: string;
    page: ProviderCommandOutput | null;
    nativePage?: SynchronousCommandPage | null;
  };
};

export type RetainedProcessRecord = {
  process: RoutingRetainedProcess;
  backend: ResolvedActiveBackend;
  /** Ephemeral routing intent; never persisted as part of the process identity. */
  retainedProcessIntent?: RetainedProcessIntent;
  durable: boolean;
  pendingParentPromotion: PendingParentPromotion | null;
  pendingMutationSettlement: PendingProcessMutationSettlement | null;
  pendingTerminal: {
    proof: RoutingRetainedProcessTerminalProof;
    result: string;
    page: ProviderCommandOutput | null;
    nativePage: SynchronousCommandPage | null;
  } | null;
  settlement: Promise<void> | null;
  backgroundAdoption: Promise<void> | null;
  pendingProviderReceipt?: string;
  pendingOutput?: Array<{
    chunkId: string;
    chunk: string;
    stream: "stdout" | "stderr";
    streamFidelity: "separate" | "merged";
  }>;
};

export function workspaceRootForBackend(
  session: RoutableBackendSession | undefined,
): string | null {
  const state = session?.state as { manifest?: { root?: unknown } } | undefined;
  return typeof state?.manifest?.root === "string" ? state.manifest.root : null;
}

export function positiveProviderSessionId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function canonicalUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function providerSessionIdFromResult(result: unknown): number | null {
  if (typeof result === "string") {
    return positiveProviderSessionId(parseExecBannerSessionId(result));
  }
  if (!result || typeof result !== "object") return null;
  const record = result as { sessionId?: unknown; session_id?: unknown };
  return (
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id)
  );
}

export function providerSessionIdFromArgs(args: unknown): number | null {
  if (!args || typeof args !== "object") return null;
  const record = args as { sessionId?: unknown; session_id?: unknown };
  return (
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id)
  );
}

export function retainedProcessTerminalProof(
  result: string,
  providerSessionId: number,
  source?: object,
): RoutingRetainedProcessTerminalProof | null {
  const nativePage = (source as RoutableBackendSession | undefined)?.getSynchronousCommandOutput?.(
    result,
  );
  if (nativePage)
    // A trusted adapter can separately authenticate physical exit after losing
    // stream EOF. Settle physical custody after captured partial pages, while
    // the synchronous collector still rejects collectionUnavailable output.
    return nativePage.exitCode === null || nativePage.sessionId !== undefined
      ? null
      : { outcome: "exited", exitCode: nativePage.exitCode, reason: "provider_exit_banner" };
  if (isExecSessionLostBanner(result, providerSessionId, source)) {
    return {
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
    };
  }
  const exitCode = parseExecBannerExitCode(result);
  return exitCode === null ? null : { outcome: "exited", exitCode, reason: "provider_exit_banner" };
}

type DurableRetainedProcessTerminal = {
  state: "exited" | "lost";
  exitCode: number | null;
};

/** Recognize the structural DB fence without importing @opengeni/db into this
 * routing leaf. Property reads are guarded so a hostile thrown Proxy cannot
 * replace the original routing outcome. */
export function durableRetainedProcessTerminal(
  error: unknown,
): DurableRetainedProcessTerminal | null {
  try {
    if (!error || typeof error !== "object") return null;
    const terminal = error as {
      name?: unknown;
      code?: unknown;
      state?: unknown;
      exitCode?: unknown;
    };
    if (
      terminal.name !== "SandboxRetainedProcessTerminalError" ||
      terminal.code !== "process_fenced" ||
      (terminal.state !== "exited" && terminal.state !== "lost") ||
      (terminal.exitCode !== null &&
        (typeof terminal.exitCode !== "number" || !Number.isSafeInteger(terminal.exitCode)))
    ) {
      return null;
    }
    if (terminal.state === "lost" && terminal.exitCode !== null) return null;
    return { state: terminal.state, exitCode: terminal.exitCode };
  } catch {
    return null;
  }
}

export function terminalResult(
  terminal: DurableRetainedProcessTerminal,
  providerSessionId: number,
): string {
  return terminal.state === "exited" && terminal.exitCode !== null
    ? `Process exited with code ${terminal.exitCode}\n\nOutput:\n`
    : `write_stdin failed: session not found: ${providerSessionId}`;
}

export function terminalMatchesProof(
  terminal: DurableRetainedProcessTerminal,
  proof: RoutingRetainedProcessTerminalProof,
): boolean {
  return terminal.state === proof.outcome && terminal.exitCode === proof.exitCode;
}
