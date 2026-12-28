import type {
  FileSystemRouteIdentity,
  FsChangedPayload,
  SessionEventType,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import type { SandboxChannelAService } from "../channel-a";
import { parseExecBannerExitCode, parseExecBannerSessionId } from "../exec-banner";
import {
  GIT_CAPTURE_STOPPED,
  gitCaptureCancellation,
  gitCommandCapture,
} from "../git-command-capture";
import {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "../routing/routing-session/errors";
import {
  connectedMachineWorkspaceRootsEqual,
  isConnectedMachineAbsolutePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import { type SynchronousCommandResult, executeSynchronousCommand } from "../synchronous-command";
import { SynchronousCommandOutcomeUnknownError } from "../errors";
import { TurnSandboxCommandCancelledError } from "../turn-tool-cancellation/types";
import {
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelASymlinkPathError,
  ChannelAUnavailableError,
  ChannelAUnsupportedError,
  ChannelAValidationError,
} from "./errors";
import { GIT_COMMAND_CHUNK_BYTES, GIT_MEASURE_FRAME, stripExecBanner } from "./framing";
import { parseConfinedCommandStdout, parseGitChunkCapture } from "./git-captures";
import { type GitReadLimits, remainingSeconds } from "./git-limits";
import type { PrivateGitIndex } from "./git-types";
import {
  PORTABLE_REALPATH_EXISTING_FUNCTION,
  PORTABLE_SHA256_FILE_FUNCTION,
  shellQuote,
} from "./shell-functions";
import {
  WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
  WORKSPACE_TRANSFER_LAUNCH_YIELD_MS,
  type WorkspaceTransferTiming,
} from "./transfer-messages";
import { WORKSPACE_TRANSFER_STALL_SECONDS } from "./transfer-scripts";
import type {
  ChannelAEmitter,
  ChannelAExecArgs,
  ChannelASession,
  SandboxChannelAServiceOptions,
  SynchronousCommandRunner,
} from "./types";
import { assertSafeRelPathOrRoot } from "./workspace-paths";

/**
 * Preserve Promise.all's ordered values and failure propagation without
 * allowing one rejected provider read to return while already-started siblings
 * are still running. A caller may release sandbox ownership as soon as its
 * method settles, so every concurrent read layer must join all of its children.
 */
export async function settleConcurrentReads<const T extends readonly unknown[]>(reads: {
  readonly [K in keyof T]: Promise<T[K]>;
}): Promise<T> {
  const settled = await Promise.allSettled(reads);
  const rejected = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected) throw rejected.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

export function isNonReplayableCommandFault(error: unknown): boolean {
  return (
    error instanceof SynchronousCommandOutcomeUnknownError ||
    isRoutingMutationOutcomeUnknownError(error) ||
    isRoutingMutationOutputRejectedError(error) ||
    error instanceof TurnSandboxCommandCancelledError
  );
}

/** Runs commands for one workspace and keeps every path inside it. @internal */
export class ChannelACommands {
  protected readonly session: ChannelASession;
  protected readonly commandRunner: SynchronousCommandRunner | undefined;
  protected readonly signal: AbortSignal | undefined;
  protected readonly abandonSignal: AbortSignal | undefined;
  protected readonly extendDeadline: ((minimumRemainingMs: number) => void) | undefined;
  protected readonly transferStallSeconds: number;
  protected readonly transferConnectSeconds: number;
  protected get transferTiming(): WorkspaceTransferTiming {
    return { stallSeconds: this.transferStallSeconds, connectSeconds: this.transferConnectSeconds };
  }
  protected readonly transferLaunchYieldMs: number;
  protected readonly workspaceRoot: string;
  private readonly providerPathMode: "canonical" | "workspace-relative";
  protected readonly fileReadScope: "workspace" | "machine";
  protected readonly leaseEpoch: number;
  protected revision: number;
  private readonly emit?: ChannelAEmitter | undefined;
  protected readonly runAs?: string | undefined;
  protected readonly untrackedSnapshotReader: "auto" | "shell";
  // Only indexes this service opened may steer its Git commands or be removed.
  /** Issued private indexes and the repository each was opened in, where its
   * close runs too (the temporary directory may be relative). */
  protected readonly privateIndexes = new WeakMap<PrivateGitIndex, string>();

  constructor(opts: SandboxChannelAServiceOptions) {
    this.session = opts.session;
    this.commandRunner = opts.commandRunner;
    this.signal = opts.signal;
    this.abandonSignal = opts.abandonSignal;
    this.extendDeadline = opts.extendDeadline;
    this.transferStallSeconds =
      opts.transferStallSeconds !== undefined &&
      Number.isSafeInteger(opts.transferStallSeconds) &&
      opts.transferStallSeconds > 0
        ? opts.transferStallSeconds
        : WORKSPACE_TRANSFER_STALL_SECONDS;
    this.transferConnectSeconds =
      opts.transferConnectSeconds !== undefined &&
      Number.isSafeInteger(opts.transferConnectSeconds) &&
      opts.transferConnectSeconds > 0
        ? opts.transferConnectSeconds
        : WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS;
    this.transferLaunchYieldMs =
      opts.transferLaunchYieldMs !== undefined &&
      Number.isSafeInteger(opts.transferLaunchYieldMs) &&
      opts.transferLaunchYieldMs > 0
        ? opts.transferLaunchYieldMs
        : WORKSPACE_TRANSFER_LAUNCH_YIELD_MS;
    const workspaceRoot = opts.workspaceRoot ?? "";
    this.workspaceRoot = isConnectedMachineAbsolutePath(workspaceRoot)
      ? resolveConnectedMachinePath(workspaceRoot, undefined)
      : workspaceRoot === "."
        ? ""
        : workspaceRoot.replace(/\/+$/, "");
    this.providerPathMode = opts.providerPathMode ?? "canonical";
    this.fileReadScope = opts.fileReadScope ?? "workspace";
    this.leaseEpoch = opts.leaseEpoch ?? 0;
    this.revision = opts.revision ?? 0;
    this.emit = opts.emit;
    this.runAs = opts.runAs;
    this.untrackedSnapshotReader = opts.untrackedSnapshotReader ?? "auto";
  }

  protected assertFileSystemRoute(route: FileSystemRouteIdentity | undefined): void {
    if (!route) return;
    const actual = { epoch: this.leaseEpoch, root: this.workspaceRoot };
    if (
      route.epoch !== actual.epoch ||
      !connectedMachineWorkspaceRootsEqual(route.root, actual.root)
    ) {
      throw new ChannelAFileSystemRouteChangedError(route, actual);
    }
  }

  // ════════════════════════════ exec primitive ══════════════════════════════
  // RAW exec — returns {stdout, stderr, exitCode}. Uses session.exec when present
  // (the local/docker sessions return raw output); falls back to execCommand +
  // a banner strip. Callers that parse output must independently bound/frame it
  // because provider retained-output truncation drops command prefixes. Throws
  // ChannelAUnsupportedError when neither exists.
  protected async run(args: ChannelAExecArgs): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    sessionId?: number;
    wallTimeSeconds: number;
  }> {
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    if (this.session.exec) {
      const r = await this.session.exec(withRunAs);
      return {
        stdout: r.stdout ?? r.output ?? "",
        stderr: r.stderr ?? "",
        exitCode: r.exitCode ?? null,
        ...(typeof r.sessionId === "number" ? { sessionId: r.sessionId } : {}),
        wallTimeSeconds: r.wallTimeSeconds ?? 0,
      };
    }
    if (this.session.execCommand) {
      const raw = await this.session.execCommand(withRunAs);
      // The SDK's execCommand returns the formatExecResponse BANNER string. When a
      // command stays running (an interactive `bash` opened with tty:true), the
      // banner carries a `Process running with session ID <N>` line — the numeric
      // exec-session id writeStdin() needs to drive that PTY. The exec() fast-path
      // above surfaces sessionId structurally; this fallback must recover it from
      // the banner or the PTY appears non-interactive (execSessionId=null ->
      // pty/write 409) even on backends (Modal) whose only exec surface is
      // execCommand. We DON'T close over the banner for stdout (that is stripped).
      const sessionId = parseExecBannerSessionId(raw);
      return {
        stdout: stripExecBanner(raw),
        stderr: "",
        exitCode: parseExecBannerExitCode(raw),
        ...(sessionId !== null ? { sessionId } : {}),
        wallTimeSeconds: 0,
      };
    }
    throw new ChannelAUnsupportedError("the box does not support command execution");
  }

  /** Run a command that is proven read-only. Routing sessions expose an
   * explicit internal path that skips durable mutation admission; direct
   * provider sessions safely use the ordinary exec path. */
  protected async runReadOnly(args: ChannelAExecArgs): ReturnType<SandboxChannelAService["run"]> {
    if (!this.session.execReadOnly) {
      return await this.runSynchronous(args);
    }
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    const result = await this.session.execReadOnly(withRunAs, this.commandRunner);
    if (result.sessionId !== undefined || result.exitCode == null)
      throw new SynchronousCommandOutcomeUnknownError(result.sessionId ?? null, {
        stdout: result.stdout ?? result.output ?? "",
        stderr: result.stderr ?? "",
      });
    return {
      stdout: result.stdout ?? result.output ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode ?? null,
      ...(typeof result.sessionId === "number" ? { sessionId: result.sessionId } : {}),
      wallTimeSeconds: result.wallTimeSeconds ?? 0,
    };
  }

  protected async runSynchronous(args: ChannelAExecArgs): Promise<SynchronousCommandResult> {
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    if (!this.session.exec && !this.session.execCommand && !this.session.execSynchronous)
      throw new ChannelAUnsupportedError("the box does not support command execution");
    if (this.session.execSynchronous)
      return await this.session.execSynchronous(withRunAs, this.commandRunner);
    return await (this.commandRunner ?? executeSynchronousCommand)(this.session, withRunAs);
  }

  /** The path the session's shell would open for `value`: absolute as given,
   * relative from the workspace root (the shell's working directory). */
  protected shellFilePath(value: string): string {
    try {
      if (!isConnectedMachineAbsolutePath(this.workspaceRoot)) throw new Error("no root");
      return resolveConnectedMachinePath(this.workspaceRoot, value.trim());
    } catch {
      throw new ChannelAValidationError(`file path is invalid: ${value}`);
    }
  }

  protected async assertConfinedExistingDirectory(path: string): Promise<void> {
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(path);
    const rejectLink = path
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      rejectLink,
      `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
      `test -d "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `printf '__OPENGENI_FS_CONFINED_OK__'`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    this.assertConfinementResult(result, path || ".", "directory");
  }

  protected async assertConfinedMutationParent(
    path: string,
    options: { allowMissingParents: boolean; rejectFinalSymlink: boolean },
  ): Promise<void> {
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(path);
    const rejectLink = options.rejectFinalSymlink
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    const locateParent = options.allowMissingParents
      ? 'probe="$parent"; while [ ! -e "$probe" ] && [ ! -L "$probe" ]; do next=$(dirname -- "$probe"); [ "$next" != "$probe" ] || break; probe="$next"; done'
      : 'probe="$parent"';
    const requireParent = options.allowMissingParents
      ? ":"
      : 'test -d "$parent" || { printf "__OPENGENI_FS_NOT_FOUND__"; exit 66; }';
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      rejectLink,
      `parent=$(dirname -- ${shellQuote(abs)})`,
      locateParent,
      `target=$(opengeni_realpath_existing "$probe") || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
      requireParent,
      `printf '__OPENGENI_FS_CONFINED_OK__'`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    this.assertConfinementResult(result, path, "mutation");
  }

  private assertConfinementResult(
    result: { stdout: string; exitCode: number | null; sessionId?: number },
    path: string,
    kind: "directory" | "mutation",
  ): void {
    if (result.sessionId !== undefined) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the operation.",
      );
    }
    if (result.exitCode === 0 && result.stdout.includes("__OPENGENI_FS_CONFINED_OK__")) return;
    if (result.stdout.includes("__OPENGENI_FS_ESCAPE__") || result.exitCode === 67) {
      throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
    }
    if (result.stdout.includes("__OPENGENI_FS_SYMLINK__") || result.exitCode === 68) {
      throw new ChannelASymlinkPathError(`${kind} path must not be a symbolic link: ${path}`);
    }
    if (result.stdout.includes("__OPENGENI_FS_NOT_FOUND__") || result.exitCode === 66) {
      throw new ChannelANotFoundError(`${kind} path not found: ${path}`);
    }
    throw new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  // ════════════════════════════ Git (A2, read-only) ═════════════════════════

  /** Measure one Git command without returning its potentially large or
   * NUL-bearing output through the provider's text transport. */
  private async measureConfinedCommandBytes(
    repo: string,
    command: string,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const measured = await this.runInConfinedDirectory(repo, {
      cmd: [
        PORTABLE_SHA256_FILE_FUNCTION,
        "tmp=$(mktemp) || exit 70",
        "trap 'rm -f \"$tmp\"' EXIT",
        `/bin/bash --noprofile --norc -c ${shellQuote(command)} >"$tmp" 2>/dev/null`,
        "producer_status=$?",
        `bytes=$(wc -c <"$tmp" | tr -d ' \\n')`,
        `sha256=$(opengeni_sha256_file "$tmp") || exit 71`,
        `printf '${GIT_MEASURE_FRAME}\\t%s\\t%s\\t%s' "$producer_status" "$bytes" "$sha256"`,
      ].join("; "),
      maxOutputTokens: 1_024,
    });
    const match = measured.stdout.match(
      new RegExp(`^${GIT_MEASURE_FRAME}\\t(\\d+)\\t(\\d+)\\t([0-9a-f]{64})$`),
    );
    if (!match || measured.exitCode !== 0 || Number(match[1]) !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    return { sizeBytes: size, sha256: match[3]! };
  }

  /** Read the sealed producer output in bounded transport chunks. Replaying
   * Git for each chunk makes a large branch diff quadratic in output size. */
  private async readConfinedCommandPrefix(
    repo: string,
    spool: { name: string; identity: string },
    measurement: { sizeBytes: number; sha256: string },
    prefixByteLength = measurement.sizeBytes,
    initialBytes: Buffer = Buffer.alloc(0),
    limits?: GitReadLimits,
    step: "transfer" | "status" = "transfer",
  ): Promise<{ bytes: Buffer; complete: boolean }> {
    if (
      !Number.isSafeInteger(prefixByteLength) ||
      prefixByteLength < 0 ||
      prefixByteLength > measurement.sizeBytes
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    if (
      initialBytes.byteLength > prefixByteLength ||
      (initialBytes.byteLength > 0 &&
        initialBytes.byteLength !== Math.min(GIT_COMMAND_CHUNK_BYTES, prefixByteLength))
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }

    const chunks: Buffer[] = initialBytes.byteLength > 0 ? [initialBytes] : [];
    for (
      let offset = initialBytes.byteLength;
      offset < prefixByteLength;
      offset += GIT_COMMAND_CHUNK_BYTES
    ) {
      if (limits) {
        if (this.signal?.aborted) throw new TurnSandboxCommandCancelledError(this.signal.reason);
        if (remainingSeconds(limits, step) <= 0)
          return { bytes: Buffer.concat(chunks), complete: false };
      }
      const expected = Math.min(GIT_COMMAND_CHUNK_BYTES, prefixByteLength - offset);
      const chunk = await this.runInConfinedDirectory(repo, {
        cmd: gitCommandCapture({
          ...spool,
          action: "read",
          chunkBytes: GIT_COMMAND_CHUNK_BYTES,
          sizeBytes: measurement.sizeBytes,
          sha256: measurement.sha256,
          offset,
          expected,
        }),
        maxOutputTokens: Math.ceil((GIT_COMMAND_CHUNK_BYTES * 4) / 3) + 1_024,
      });
      if (chunk.exitCode !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const parsed = parseGitChunkCapture(chunk.stdout);
      if (
        !parsed ||
        parsed.producerStatus !== "0" ||
        parsed.sizeBytes !== String(measurement.sizeBytes) ||
        parsed.sha256 !== measurement.sha256 ||
        parsed.offset !== String(offset) ||
        parsed.capturedBytes !== String(expected)
      ) {
        throw new ChannelAUnavailableError(
          parsed
            ? "Workspace Git data changed during capture. Retry the operation."
            : "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const encoded = parsed.encoded;
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.byteLength !== expected || bytes.toString("base64") !== encoded) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      chunks.push(bytes);
    }
    const bytes = Buffer.concat(chunks, prefixByteLength);
    if (createHash("sha256").update(bytes).digest("hex") !== measurement.sha256) {
      throw new ChannelAUnavailableError(
        "Workspace Git data changed during capture. Retry the operation.",
      );
    }
    return { bytes, complete: true };
  }

  /** Runs a bounded capture and, if the caller goes away meanwhile, stops it in
   * the sandbox. The capture is always joined, so it is gone when this returns. */
  private async runCancellableCapture(
    repo: string,
    name: string,
    args: ChannelAExecArgs,
  ): ReturnType<SandboxChannelAService["run"]> {
    const request = async (action: "cancel" | "release") => {
      // Best effort: without a reachable sandbox, the capture's own time limit
      // still stops it there.
      await this.runInConfinedDirectory(repo, {
        cmd: gitCaptureCancellation(name, action),
        maxOutputTokens: 1_024,
      }).catch(() => undefined);
    };
    let cancelling: Promise<void> | undefined;
    const cancel = () => {
      cancelling = request("cancel");
    };
    this.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.runInConfinedDirectory(repo, args);
    } finally {
      this.signal?.removeEventListener("abort", cancel);
      if (cancelling) {
        await cancelling;
        await request("release");
      }
    }
  }

  /** With `bounded`, output past a limit is not an error: the read returns what
   * it has as `truncated`, and `partialEnd` says the last record may be cut. */
  protected async readConfinedCommandBytes(
    repo: string,
    command: string,
    maxBytes: number,
    bounded?: { limits: GitReadLimits; sectionBytes?: number; step?: "capture" | "status" },
  ): Promise<{ bytes: Buffer; sizeBytes: number; truncated: boolean; partialEnd?: boolean }> {
    // A cancelled review must not start the next queued file. Finish collection
    // and exact spool cleanup for reads already dispatched; cancellation alone
    // is neither provider exit proof nor permission to abandon their output.
    if (this.signal?.aborted) throw new TurnSandboxCommandCancelledError(this.signal.reason);
    const seconds = bounded ? remainingSeconds(bounded.limits, bounded.step ?? "capture") : 0;
    if (bounded && seconds <= 0) return { bytes: Buffer.alloc(0), sizeBytes: 0, truncated: true };
    // A private, unpredictable spool belongs to this read only. Small results
    // are removed by the producer; multi-chunk results live until the finally.
    const name = `opengeni-git-capture-${crypto.randomUUID()}`;
    let identity: string | undefined;
    let needsCleanup = false;
    try {
      // Measure and return the first safe chunk in one provider operation. The
      // previous measure-then-read protocol reran every Git command even when its
      // complete output fit in one chunk, doubling latency on remote sandboxes.
      const capture = {
        cmd: gitCommandCapture({
          name,
          action: "capture",
          command,
          maxBytes,
          chunkBytes: GIT_COMMAND_CHUNK_BYTES,
          ...(bounded
            ? {
                bounded: {
                  seconds,
                  ...(bounded.sectionBytes === undefined
                    ? {}
                    : { sectionBytes: bounded.sectionBytes }),
                },
              }
            : {}),
        }),
        maxOutputTokens: Math.ceil((GIT_COMMAND_CHUNK_BYTES * 4) / 3) + 1_024,
      };
      const captured = bounded
        ? await this.runCancellableCapture(repo, name, capture)
        : await this.runInConfinedDirectory(repo, capture);
      identity = /__OPENGENI_GIT_SPOOL__(\d+:\d+)/.exec(captured.stdout)?.[1];
      needsCleanup = identity !== undefined;
      if (bounded && this.signal?.aborted)
        throw new TurnSandboxCommandCancelledError(this.signal.reason);
      if (captured.exitCode !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const parsed = parseGitChunkCapture(captured.stdout);
      const sizeBytes = parsed ? Number(parsed.sizeBytes) : Number.NaN;
      const capturedBytes = parsed ? Number(parsed.capturedBytes) : Number.NaN;
      if (
        !parsed ||
        parsed.producerStatus !== "0" ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 0 ||
        parsed.offset !== "0" ||
        !Number.isSafeInteger(capturedBytes) ||
        capturedBytes < 0 ||
        capturedBytes !== (sizeBytes > maxBytes ? 0 : Math.min(sizeBytes, GIT_COMMAND_CHUNK_BYTES))
      ) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      needsCleanup = sizeBytes > GIT_COMMAND_CHUNK_BYTES && sizeBytes <= maxBytes;
      const encoded = parsed.encoded;
      const initialBytes = Buffer.from(encoded, "base64");
      if (
        initialBytes.byteLength !== capturedBytes ||
        initialBytes.toString("base64") !== encoded
      ) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      if (sizeBytes > maxBytes) {
        return { bytes: Buffer.alloc(0), sizeBytes, truncated: true };
      }
      if (needsCleanup && !identity)
        throw new ChannelAUnavailableError("Workspace Git capture identity is unavailable.");
      const measurement = { sizeBytes, sha256: parsed.sha256 };
      const { bytes, complete } = await this.readConfinedCommandPrefix(
        repo,
        { name, identity: identity ?? "" },
        measurement,
        sizeBytes,
        initialBytes,
        bounded?.limits,
        bounded?.step === "status" ? "status" : "transfer",
      );
      const stopped = bounded !== undefined && captured.stdout.includes(GIT_CAPTURE_STOPPED);
      return { bytes, sizeBytes, truncated: stopped || !complete, partialEnd: !complete };
    } finally {
      // Only these two exact owned entries are removable, never a recursive
      // directory or an arbitrary provider-returned path. The helper bounds
      // cleanup in-process. A lost initial receipt or killed worker can leave
      // a private temporary spool; never guess its identity or delete broadly.
      if (needsCleanup && identity)
        await this.runInConfinedDirectory(repo, {
          cmd: gitCommandCapture({
            name,
            identity: identity!,
            action: "cleanup",
            chunkBytes: GIT_COMMAND_CHUNK_BYTES,
          }),
          maxOutputTokens: 1_024,
        }).catch(() => undefined);
    }
  }

  // ──────────────────────────── helpers ──────────────────────────────────────

  /** The current FS revision (for the caller to persist/seed). */
  currentRevision(): number {
    return this.revision;
  }

  protected fileReadPath(path: string): string {
    if (this.fileReadScope === "machine" && isConnectedMachineAbsolutePath(path)) return path;
    return this.joinRoot(path);
  }

  protected joinRoot(rel: string): string {
    if (this.providerPathMode === "workspace-relative") {
      if (isConnectedMachineAbsolutePath(rel)) {
        const relative = relativeConnectedMachinePath(this.workspaceRoot, rel);
        if (relative === null) {
          throw new ChannelAValidationError(`absolute path is outside the workspace root: ${rel}`);
        }
        return relative || ".";
      }
      return rel === "" ? "." : rel;
    }
    if (isConnectedMachineAbsolutePath(rel)) return rel;
    if (!this.workspaceRoot) return rel === "" ? "." : rel;
    if (rel === "") return this.workspaceRoot;
    return this.workspaceRoot === "/" ? `/${rel}` : `${this.workspaceRoot}/${rel}`;
  }

  protected providerWorkspaceRoot(): string {
    return this.providerPathMode === "workspace-relative" ? "." : this.workspaceRoot || ".";
  }

  /** Validate and enter an FS/Git directory in the same remote command that
   * performs the operation. This preserves confinement without adding a full
   * provider round-trip to every tree expansion or Git query. */
  protected async runInConfinedDirectory(
    rel: string,
    args: ChannelAExecArgs,
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    sessionId?: number;
    wallTimeSeconds: number;
  }> {
    const safe = assertSafeRelPathOrRoot(rel, this.workspaceRoot);
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(safe);
    const rejectLink = safe
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A fresh nonce on each transport attempt prevents a delayed/replayed
      // response from an earlier attempt from satisfying this attempt's frame.
      const frameId = crypto.randomUUID().replaceAll("-", "");
      const successPrefix = `__OPENGENI_FS_CONFINED_${frameId}_OK__\n`;
      const successSuffixPrefix = `__OPENGENI_FS_CONFINED_${frameId}_END__:`;
      const successSuffixTerminator = "__";
      const script = [
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        rejectLink,
        `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
        `test -d "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        `cd -P -- "$target"`,
        `printf ${shellQuote(successPrefix)}`,
        // Keep an operation-level `exit` inside the subshell so the trusted end
        // frame is emitted for every completed command.
        `( ${args.cmd} )`,
        `operation_status=$?`,
        `printf ${shellQuote(`${successSuffixPrefix}%s${successSuffixTerminator}`)} "$operation_status"`,
        `exit "$operation_status"`,
      ].join("; ");
      let result: Awaited<ReturnType<SandboxChannelAService["run"]>>;
      try {
        result = await this.runReadOnly({
          ...args,
          cmd: internalBashCommand(script),
          workdir: undefined,
        });
      } catch (error) {
        if (error instanceof ChannelAUnsupportedError || isNonReplayableCommandFault(error))
          throw error;
        if (attempt === 0) continue;
        throw new ChannelAUnavailableError(
          "Workspace files are temporarily unavailable. Retry the operation.",
        );
      }
      if (result.sessionId !== undefined) {
        throw new ChannelAUnavailableError(
          "Workspace files are temporarily unavailable. Retry after the current file operation finishes.",
        );
      }
      const framed = parseConfinedCommandStdout(result.stdout, frameId);
      if (framed) {
        if (framed.exitCode > 255) continue;
        if (result.exitCode !== framed.exitCode)
          throw new ChannelAUnavailableError(
            "Confined command status disagrees with its provider terminal receipt.",
          );
        return {
          ...result,
          stdout: framed.payload,
          exitCode: framed.exitCode,
        };
      }
      if (result.stdout.includes("__OPENGENI_FS_ESCAPE__") || result.exitCode === 67) {
        throw new ChannelAValidationError(`path resolves outside workspace: ${safe || "."}`);
      }
      if (result.stdout.includes("__OPENGENI_FS_SYMLINK__") || result.exitCode === 68) {
        throw new ChannelASymlinkPathError(`directory path must not be a symbolic link: ${safe}`);
      }
      if (result.stdout.includes("__OPENGENI_FS_NOT_FOUND__") || result.exitCode === 66) {
        throw new ChannelANotFoundError(`directory path not found: ${safe || "."}`);
      }
      // Every operation using this helper is read-only. A completed result with
      // no trusted marker can be retried once, but is never downgraded into a
      // user-input error.
      if (attempt === 0) continue;
    }
    throw new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  protected async emitEvents(
    events: { type: SessionEventType; payload: unknown }[],
  ): Promise<void> {
    if (!this.emit || events.length === 0) return;
    try {
      await this.emit(events);
    } catch {
      /* durable spine retries; not fatal */
    }
  }

  protected async emitFsChanged(
    changes: FsChangedPayload["changes"],
    source: FsChangedPayload["source"],
  ): Promise<void> {
    const payload: FsChangedPayload = {
      changes,
      source,
      revision: this.revision,
      leaseEpoch: this.leaseEpoch,
    };
    await this.emitEvents([{ type: "fs.changed", payload }]);
  }
}

/** Run control-plane-generated Bash without user/provider startup files. The
 * marker protocol is private control data; profile output must not corrupt it. */
export function internalBashCommand(script: string): string {
  return `env -u BASH_ENV bash --noprofile --norc -c ${shellQuote(script)}`;
}
