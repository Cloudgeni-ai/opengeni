// Provider-agnostic structured sandbox services, called API-direct.
//
// THE NON-PIXEL SURFACE: file tree + read/write (the Pierre tree), git
// status/diff hunks (the Pierre diff), and a terminal exec + interactive PTY.
// Served client -> API -> box IN-PROCESS: the API resumes the box by id, builds
// ONE service around the live `session` handle for the call's lifetime, runs the
// op, returns inline JSON, and drops the handle. There is NO ownership/singleton
// here — the live handle is whatever the caller resumed; it is non-owned and
// dropped when the call returns. The same module is importable by the worker's
// agent turn for the fs.changed side effect it produces in-process.
//
// Built on `session.exec(args): Promise<SandboxExecResult>`, which
// returns RAW {stdout,stderr,exitCode} on the agents-core local/docker sessions
// (and Modal/the extensions providers expose the equivalent). `execCommand`
// returns a BANNER-DECORATED string (formatExecResponse). Structured reads use
// it only with bounded, explicit framing and strip the banner before parsing;
// raw `exec` remains preferred. `readFile` returns string|Uint8Array
// (binary-safe). Writes go
// through `exec` (a base64 heredoc — raw + binary capable, unlike createEditor's
// apply-patch-only path which cannot do binary, C4), falling back to
// `createEditor` for text when `exec` is absent.
import type {
  PtyCloseRequest,
  PtyOpenRequest,
  PtyOpenResponse,
  PtyResizeRequest,
  PtyWriteRequest,
  SessionEventType,
  SessionStructuredCapabilities,
  TerminalExecRequest,
  TerminalExecResponse,
} from "@opengeni/contracts";
import { ChannelACodeSearch } from "./channel-a/code-search";
import { ChannelAConflictError, ChannelAUnsupportedError } from "./channel-a/errors";
import { stripExecBanner } from "./channel-a/framing";
import { ModalProcessObservationUnavailableError } from "./errors";
import { hasTypedExecHandleLoss, isExecSessionLostBanner } from "./exec-banner";
import { SelfhostedControlError } from "./selfhosted/control-rpc";
import {
  TurnSandboxCommandCancelledError,
  createTurnToolCancellationController,
} from "./turn-tool-cancellation";

export {
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "./exec-banner";
export type { PrivateGitIndexReport, PrivateGitIndexSkipReason } from "./git-capture-reads";
export {
  CODE_SEARCH_RG_MAX_BYTES,
  type CodeSearchRipgrepOutcome,
  validateCodeSearchRipgrepArgs,
} from "./channel-a/code-search";
export * from "./channel-a/errors";
export { stripExecBanner } from "./channel-a/framing";
export { untrackedSnapshotCommand, parseHostPressure } from "./channel-a/git-captures";
export {
  parsePorcelainV2,
  type NumstatEntry,
  parseNumstatZ,
  parseUnifiedPatch,
} from "./channel-a/git-parsing";
export {
  REPOSITORY_DISCOVERY_LIMIT,
  type RepositoryDiscoveryDegradedReason,
  type RepositoryDiscoveryResult,
  type HostPressure,
  type PrivateGitIndex,
  type GitCaptureStatusResult,
  type GitCaptureReadOptions,
} from "./channel-a/git-types";
export { MAC_HOME_PRIVACY_GUARDED_DIRS, MAC_HOME_FILES_DIRS } from "./channel-a/mac-home";
export {
  workspaceTransferStalledMessage,
  WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
  workspaceTransferUnreachableMessage,
  WORKSPACE_TRANSFER_LOST_MESSAGE,
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
} from "./channel-a/transfer-messages";
export {
  workspaceFileChangedMessage,
  WORKSPACE_TRANSFER_STALL_SECONDS,
} from "./channel-a/transfer-scripts";
export * from "./channel-a/types";
export { isDefinitePathNotFoundError, assertSafeRelPath } from "./channel-a/workspace-paths";

export class SandboxChannelAService extends ChannelACodeSearch {
  /** Capability probe — the compact Channel-A projection. */
  capabilities(repos: string[] = []): SessionStructuredCapabilities {
    const s = this.session;
    const hasExec = Boolean(s.exec || s.execCommand);
    const hasFs = Boolean(s.readFile && (s.exec || s.execCommand || s.createEditor));
    return {
      FileSystem: {
        available: hasFs,
        readOnly: !(s.exec || s.createEditor),
        root: this.workspaceRoot,
      },
      Terminal: {
        events: hasExec,
        exec: hasExec,
        pty: { available: Boolean(s.supportsPty?.() && s.writeStdin) },
      },
      Git: { available: hasExec, repos },
    };
  }

  // ════════════════════════ Terminal exec + PTY (A2) ════════════════════════

  /** Run a bounded command to physical completion and return buffered output.
   *  A deadline cancels the exact provider operation, proves its process group
   *  absent, and settles any retained-process admission before returning 124.
   *  124 says the deadline ended the command, so it is returned only with that
   *  proof. A machine agent's failure past the deadline means the command's end
   *  was not proven (its agent was replaced or stopped answering and the
   *  command was handed to the session's ledger, or it never reached an agent):
   *  that failure is thrown as it is, since its message says what is known. */
  async terminalExec(req: TerminalExecRequest): Promise<TerminalExecResponse> {
    const abort = new AbortController();
    const abandonSignal = this.abandonSignal;
    const controller = createTurnToolCancellationController(
      abort.signal,
      abandonSignal ? { abandonSignal } : {},
    );
    const timeoutReason = new Error(`Terminal command exceeded ${req.timeoutMs}ms`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort(timeoutReason);
    }, req.timeoutMs);
    // An abandoned request cancels its command at once (a Connected Machine
    // command gets its OpCancel), instead of waiting for the command's own
    // timeout.
    const onAbandon = (): void => abort.abort(abandonSignal!.reason);
    abandonSignal?.addEventListener("abort", onAbandon, { once: true });
    if (abandonSignal?.aborted) onAbandon();
    const terminalWorkdir = this.terminalWorkdir(req.cwd);
    let r: Awaited<ReturnType<typeof controller.runSandboxCommandStructured>>;
    try {
      r = await controller.runSandboxCommandStructured(this.session, {
        cmd: req.command,
        ...(terminalWorkdir ? { workdir: terminalWorkdir } : {}),
        ...(this.runAs ? { runAs: this.runAs } : {}),
        yieldTimeMs: req.timeoutMs,
      });
      if (timedOut) {
        await controller.waitForQuiescence();
        r = {
          stdout: "",
          stderr: timeoutReason.message,
          exitCode: 124,
          wallTimeSeconds: req.timeoutMs / 1_000,
        };
      }
    } catch (error) {
      controller.cancel(error);
      await controller.waitForQuiescence();
      abandonSignal?.throwIfAborted();
      if (timedOut && error instanceof SelfhostedControlError) throw error;
      if (!timedOut && !(error instanceof TurnSandboxCommandCancelledError)) throw error;
      r = {
        stdout: "",
        stderr: timeoutReason.message,
        exitCode: 124,
        wallTimeSeconds: req.timeoutMs / 1_000,
      };
    } finally {
      clearTimeout(timer);
      abandonSignal?.removeEventListener("abort", onAbandon);
    }
    if (req.emitStream && (r.stdout || r.stderr)) {
      const events: { type: SessionEventType; payload: unknown }[] = [];
      const commandId = crypto.randomUUID();
      if (r.stdout)
        events.push({
          type: "sandbox.command.output.delta",
          payload: { stream: "stdout", chunk: r.stdout, commandId, seq: 0 },
        });
      if (r.stderr)
        events.push({
          type: "sandbox.command.output.delta",
          payload: { stream: "stderr", chunk: r.stderr, commandId, seq: 1 },
        });
      await this.emitEvents(events);
    }
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
      running: false,
      wallTimeSeconds: r.wallTimeSeconds,
    };
  }

  /** Open an interactive PTY: exec the shell with tty:true, yielding the numeric
   *  exec-session id the caller persists (ptyId<->execSessionId) so subsequent
   *  writeStdin can drive it. Returns the supportsInput gate (false when the
   *  backend has no writeStdin). The caller emits terminal.pty.started after it
   *  persists the row. */
  async ptyOpen(
    req: PtyOpenRequest,
    ptyId: string,
  ): Promise<{
    response: PtyOpenResponse;
    execSessionId: number | null;
    shell: string;
    initialOutput: string;
  }> {
    const supportsInput = Boolean(this.session.supportsPty?.() && this.session.writeStdin);
    const shell = req.shell ?? "/bin/bash";
    const r = await this.run({
      cmd: shell,
      workdir: this.terminalWorkdir(req.cwd),
      tty: true,
      login: true,
      yieldTimeMs: 250,
    });
    return {
      response: { ptyId, streamVia: "sse-events", supportsInput },
      execSessionId: typeof r.sessionId === "number" ? r.sessionId : null,
      shell,
      initialOutput: r.stdout,
    };
  }

  /** Drive an open PTY's stdin. Returns the drained output (the caller publishes
   *  it as terminal.pty.output.delta). Throws ChannelAUnsupportedError when the
   *  backend has no writeStdin. */
  async ptyWrite(_req: PtyWriteRequest, execSessionId: number, data: string): Promise<string> {
    const write =
      this.session.writeStdinForProcessMutation?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (!write) {
      throw new ChannelAUnsupportedError("interactive terminal unsupported on this backend");
    }
    // Capture the pinned source contract before the write settles and removes
    // its retained route. Guarded adapters throw on handle loss; their returned
    // output may legitimately contain the same text as a legacy loss banner.
    const typedHandleLoss = hasTypedExecHandleLoss(this.session, execSessionId);
    const out = await this.withPtyHandleConflict("write", () =>
      write({ sessionId: execSessionId, chars: data, yieldTimeMs: 250 }),
    );
    // The Modal exec surface reports a vanished exec-session as a NON-throwing
    // string ("write_stdin failed: session not found: N") that we used to stream
    // verbatim into the terminal. That happens when the persisted exec-session no
    // longer exists on the live box — historically the box-mismatch (resume_state
    // pointing at a rival box; fixed at the lease layer), or a genuine box
    // rollover after the PTY opened. Surface it as a typed CONFLICT so the route
    // returns 409 and the client cleanly RE-OPENS the PTY against the live box,
    // instead of writing a raw "session not found: 1" into the user's xterm.
    if (!typedHandleLoss && isExecSessionLostBanner(out, execSessionId)) {
      throw new ChannelAConflictError("pty session lost on the live box; reopen the terminal");
    }
    return stripExecBanner(out);
  }

  /** Resize an open PTY (SIGWINCH via stty against the exec-session). The SDK has
   *  no resize method; stty in the same tty session updates the geometry. */
  async ptyResize(req: PtyResizeRequest, execSessionId: number): Promise<void> {
    const write =
      this.session.writeStdinForProcessControl?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (!write) return;
    // Send a stty in-band on the same pty session.
    await this.withPtyHandleConflict("resize", () =>
      write({
        sessionId: execSessionId,
        chars: `stty cols ${req.cols} rows ${req.rows}\n`,
        yieldTimeMs: 50,
      }),
    );
  }

  /** Ask an open PTY to exit and return the exact provider banner. The routing
   * session settles durable process authority only when that banner proves this
   * locator exited or was lost; callers must keep metadata open otherwise. */
  async ptyClose(_req: PtyCloseRequest, execSessionId: number | null): Promise<string> {
    const write =
      this.session.writeStdinForProcessControl?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (execSessionId === null || !write) return "";
    return await this.withPtyHandleConflict(
      "close",
      () => write({ sessionId: execSessionId, chars: "\u0004", yieldTimeMs: 250 }), // EOF
    );
  }

  private async withPtyHandleConflict<T>(
    operation: "write" | "resize" | "close",
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      // A terminal handle conflict is not retained-command loss or exit proof.
      // In particular, failed close must not mark metadata closed or reopen it.
      if (
        error instanceof ModalProcessObservationUnavailableError &&
        error.reason === "missing_handle"
      ) {
        throw new ChannelAConflictError(
          operation === "close"
            ? "pty handle unavailable; close cannot be confirmed without provider exit proof"
            : "pty handle unavailable; reopen the terminal without replaying input",
        );
      }
      throw error;
    }
  }

  private terminalWorkdir(cwd: string): string | undefined {
    return this.repoWorkdir(cwd);
  }
}
