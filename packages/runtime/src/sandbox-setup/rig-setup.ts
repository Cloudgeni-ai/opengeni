import type { SandboxSessionLike } from "@openai/agents/sandbox";
import { errorMessage } from "@opengeni/contracts/values";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, posix as posixPath } from "node:path";
import { gzipSync } from "node:zlib";
import {
  sandboxCommandExitCode,
  sandboxCommandOutput,
  sandboxCommandStillRunning,
} from "../sandbox/command-result";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";
import { shellQuote } from "./shell-quote";

// Bounds the setup output tail carried on a rig.setup failure event/error so a
// runaway script can't bloat the session's event stream or the turn error.
const RIG_SETUP_OUTPUT_TAIL_LIMIT = 4_000;

// A distinctive sentinel the guard prints when the idempotence marker already
// exists, so the runtime can tell a SKIP from an actual run without a second
// exec round-trip.
const RIG_SETUP_SKIPPED_SENTINEL = "__OPENGENI_RIG_SETUP_SKIPPED__";

const RIG_SETUP_RUNTIME_MARKER_ROOT = "/tmp/opengeni/rig-setup";

const RIG_SETUP_PROVIDER_IMAGE_MARKER_ROOT = "/var/opengeni";

// Modal's command transport caps aggregate argv at 64 KiB. Cancellation and
// run-as wrappers duplicate/expand this command, so stage moderate scripts too.
export const RIG_SETUP_INLINE_COMMAND_MAX_BYTES = 4 * 1024;

// Base64 command payloads (staged chunks and the single-command repository
// setup programs). Cancellation carries a command once (about 5.5 KiB of fixed
// shell around it) and the SDK run-as wrapper repeats the result three times,
// so 12 KiB leaves about 10 KiB under Modal's 64-KiB argv ceiling. Each staged
// chunk costs one sandbox round trip, so chunks are as large as is safe.
const RIG_SETUP_PAYLOAD_CHUNK_CHARS = 12 * 1024;

// A whole single-command setup program may take 13 KiB: (13 + 5.5) x 3 is
// 55.5 KiB, still about 8.5 KiB under the ceiling. The usual one-repository
// program with per-chat Git credentials compresses to about 12.1 KiB.
export const REPOSITORY_SETUP_SELF_INSTALL_MAX_BYTES = 13 * 1024;

export const REPOSITORY_SETUP_ONE_SHOT_PAYLOAD_ROOT = "/tmp/opengeni/repository-setup-payloads";

const RIG_SETUP_PAYLOAD_ROOT = "/tmp/opengeni/rig-setup-payloads";

const RIG_SETUP_GZIP_SENTINEL = "__OPENGENI_SETUP_GZIP__";

// Content-addressed repository setup programs live in the persisted workspace
// state directory (excluded from workspace capture), one directory per run-as
// identity so a program staged by one user is never executed by another.
const REPOSITORY_SETUP_PROGRAM_ROOT = "/workspace/.opengeni/setup-programs";

const REPOSITORY_SETUP_PROGRAM_MISSING_SENTINEL = "__OPENGENI_SETUP_PROGRAM_MISSING__";

const REPOSITORY_SETUP_PROGRAM_MISSING_EXIT_CODE = 86;

export function repositorySetupProgramPath(program: string, runAs: string | undefined): string {
  const digest = createHash("sha256").update(program, "utf8").digest("hex");
  const owner = createHash("sha256")
    .update(runAs ?? "", "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${REPOSITORY_SETUP_PROGRAM_ROOT}-${owner}/${digest}.sh`;
}

/** One command: export this turn's seeds, then run the staged program only if
 * it is present and (where sha256sum exists) matches its content hash. A
 * missing or mismatched program reports the sentinel instead of running.
 *
 * With `embedded`, the launcher also carries the gzip-compressed program and
 * installs it in the same command when the box lacks a verified copy, so a
 * fresh box clones in one round trip instead of probing, staging chunks,
 * decoding and launching again. Boxes without base64 or gzip still report the
 * sentinel and take the staged fallback. */
export function repositorySetupProgramLauncher(
  program: string,
  programPath: string,
  seedPrefix: string,
  embedded?: { gzipBase64: string },
): string {
  const digest = createHash("sha256").update(program, "utf8").digest("hex");
  const verified =
    '[ -f "$opengeni_setup_program" ] && { ! command -v sha256sum >/dev/null 2>&1 || ' +
    `printf '%s  %s\\n' ${shellQuote(digest)} "$opengeni_setup_program" | sha256sum -c >/dev/null 2>&1; }`;
  return [
    "set +x",
    ...(seedPrefix ? [seedPrefix] : []),
    `opengeni_setup_program=${shellQuote(programPath)}`,
    // Programs for older repository sets or runtime versions, and transfers a
    // crashed turn abandoned, are pruned in-box once they are a day old.
    `find ${shellQuote(posixPath.dirname(programPath))} -maxdepth 1 -type f \\( -name '*.sh' ! -name ${shellQuote(`${digest}.sh`)} -o -name '*.b64' -o -name '*.tmp' \\) -mtime +0 -exec rm -f {} + 2>/dev/null || true`,
    ...(embedded
      ? [
          // Concurrent holders decode privately, then rename atomically.
          `if ! { ${verified}; } && command -v base64 >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1; then`,
          '  opengeni_setup_transfer="$opengeni_setup_program.$$.tmp"',
          `  if ! ( umask 077 && mkdir -p ${shellQuote(posixPath.dirname(programPath))} && printf '%s' ${shellQuote(embedded.gzipBase64)} | base64 -d | gzip -dc > "$opengeni_setup_transfer" && chmod 0700 "$opengeni_setup_transfer" && mv -f "$opengeni_setup_transfer" "$opengeni_setup_program" ); then`,
          '    rm -f "$opengeni_setup_transfer"',
          "  fi",
          "fi",
        ]
      : []),
    `if ${verified}; then`,
    '  exec /bin/sh "$opengeni_setup_program"',
    "fi",
    `echo ${shellQuote(REPOSITORY_SETUP_PROGRAM_MISSING_SENTINEL)}`,
    `exit ${REPOSITORY_SETUP_PROGRAM_MISSING_EXIT_CODE}`,
  ].join("\n");
}

export function repositorySetupProgramMissing(result: unknown): boolean {
  return (
    sandboxCommandExitCode(result) === REPOSITORY_SETUP_PROGRAM_MISSING_EXIT_CODE &&
    sandboxCommandOutput(result).includes(REPOSITORY_SETUP_PROGRAM_MISSING_SENTINEL)
  );
}

/** One command for a program unique to this turn (it carries this turn's seeds
 * or broker routes): decode the compressed program into a private temporary
 * file, run it, and remove it. Null when it does not fit inline. Boxes without
 * base64 or gzip report the missing-program sentinel and stage instead. */
export function repositorySetupOneShotCommand(program: string, payloadPath: string): string | null {
  const encoded = gzipSync(Buffer.from(program, "utf8")).toString("base64");
  const command = [
    "set +x",
    `opengeni_setup_payload=${shellQuote(payloadPath)}`,
    "if command -v base64 >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 && " +
      `( umask 077 && mkdir -p ${shellQuote(posixPath.dirname(payloadPath))} && printf '%s' ${shellQuote(encoded)} | base64 -d | gzip -dc > "$opengeni_setup_payload" ); then`,
    '  /bin/sh "$opengeni_setup_payload"',
    "  opengeni_setup_status=$?",
    '  rm -f "$opengeni_setup_payload"',
    '  exit "$opengeni_setup_status"',
    "fi",
    'rm -f "$opengeni_setup_payload"',
    `echo ${shellQuote(REPOSITORY_SETUP_PROGRAM_MISSING_SENTINEL)}`,
    `exit ${REPOSITORY_SETUP_PROGRAM_MISSING_EXIT_CODE}`,
  ].join("\n");
  return Buffer.byteLength(command, "utf8") <= REPOSITORY_SETUP_SELF_INSTALL_MAX_BYTES
    ? command
    : null;
}

export type RigSetupScriptCommandOptions = {
  timeoutMs?: number;
  /** Box-local writable state. Never place this under /workspace: workspace
   * archives can outlive the machine packages that the marker attests to. */
  markerRoot?: string;
  contentHash?: string;
  /** Optional immutable-image proof. Runtime reads it without writing into the
   * provider image's root-owned marker directory. */
  trustedContentMarkerRoot?: string;
};

function rigSetupHeredocDelimiter(script: string): string {
  const occupied = new Set(script.split(/\r?\n/u));
  const digest = createHash("sha256").update(script, "utf8").digest("hex").slice(0, 16);
  let delimiter = `__OPENGENI_RIG_SETUP_${digest}__`;
  while (occupied.has(delimiter)) delimiter += "_";
  return delimiter;
}

function rigSetupExistingMarkerProbe(versionId: string, contentHash?: string): string {
  if (contentHash !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(contentHash)) {
    throw new Error("Sandbox Environment setup content hash must be a canonical SHA-256 value");
  }
  const markers = [`${RIG_SETUP_RUNTIME_MARKER_ROOT}/rig-setup-${versionId}.done`];
  if (contentHash) {
    const suffix = `rig-setup-content-${contentHash.slice("sha256:".length)}.done`;
    markers.push(
      `${RIG_SETUP_RUNTIME_MARKER_ROOT}/${suffix}`,
      `${RIG_SETUP_PROVIDER_IMAGE_MARKER_ROOT}/${suffix}`,
    );
  }
  const ready = markers.map((marker) => `[ -f ${shellQuote(marker)} ]`).join(" || ");
  return `if ${ready}; then printf '%s\\n' ${shellQuote(RIG_SETUP_SKIPPED_SENTINEL)}; exit 0; fi\nexit 42`;
}

/**
 * The rig-setup command (M3). One idempotent bash program:
 *   1. Create the writable box-local marker root and, if its per-version/exact
 *      content marker or a trusted provider-image content marker already exists,
 *      print the SKIP sentinel and exit 0.
 *   2. otherwise atomically claim the exact marker lock directory. A loser waits
 *      for the winner's marker, then skips; if the winner fails and releases the
 *      lock, the loser retries the claim.
 *   3. the winner writes the rig's setup script to a temp file and runs it under
 *      coreutils `timeout` (NOT `bash -e` — the script opts into `set -e`
 *      itself if it wants), then captures the exit code and `touch`es the marker
 *      ONLY on success (exit 0) so a failed/timed-out setup re-runs next turn.
 * The heredoc delimiter is quoted, so the script content is executed verbatim
 * with no host-side expansion.
 */
export function rigSetupScriptCommand(
  script: string,
  versionId: string,
  options: RigSetupScriptCommandOptions = {},
): string {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const markerRoot = options.markerRoot ?? RIG_SETUP_PROVIDER_IMAGE_MARKER_ROOT;
  const contentHash = options.contentHash;
  const trustedContentMarkerRoot = options.trustedContentMarkerRoot ?? markerRoot;
  for (const [label, root] of [
    ["marker", markerRoot],
    ["trusted content marker", trustedContentMarkerRoot],
  ] as const) {
    if (!isAbsolute(root) || root === "/") {
      throw new Error(`Sandbox Environment setup ${label} root must be a non-root absolute path`);
    }
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Sandbox Environment setup timeout must be a positive finite duration");
  }
  if (contentHash !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(contentHash)) {
    throw new Error("Sandbox Environment setup content hash must be a canonical SHA-256 value");
  }
  const timeoutSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const lockWaitSecs = timeoutSecs + 6;
  const normalizedMarkerRoot = markerRoot.replace(/\/+$/, "");
  const versionMarker = `${normalizedMarkerRoot}/rig-setup-${versionId}.done`;
  const contentMarker = contentHash
    ? `${normalizedMarkerRoot}/rig-setup-content-${contentHash.slice("sha256:".length)}.done`
    : null;
  const normalizedTrustedContentMarkerRoot = trustedContentMarkerRoot.replace(/\/+$/, "");
  const trustedContentMarker = contentHash
    ? `${normalizedTrustedContentMarkerRoot}/rig-setup-content-${contentHash.slice("sha256:".length)}.done`
    : null;
  const markerReady = contentMarker
    ? '[ -f "$__OG_RIG_VERSION_MARKER" ] || [ -f "$__OG_RIG_CONTENT_MARKER" ] || [ -f "$__OG_RIG_TRUSTED_CONTENT_MARKER" ]'
    : '[ -f "$__OG_RIG_VERSION_MARKER" ]';
  const heredocDelimiter = rigSetupHeredocDelimiter(script);
  return [
    "set -u",
    `if ! mkdir -p ${shellQuote(markerRoot)}; then printf '%s\\n' 'unable to create sandbox environment setup marker root' >&2; exit 73; fi`,
    `__OG_RIG_VERSION_MARKER=${shellQuote(versionMarker)}`,
    `__OG_RIG_CONTENT_MARKER=${shellQuote(contentMarker ?? "")}`,
    `__OG_RIG_TRUSTED_CONTENT_MARKER=${shellQuote(trustedContentMarker ?? "")}`,
    `__OG_RIG_MARKER=${shellQuote(contentMarker ?? versionMarker)}`,
    '__OG_RIG_LOCK="$__OG_RIG_MARKER.lock"',
    `__OG_RIG_TIMEOUT_SECS=${timeoutSecs}`,
    `__OG_RIG_LOCK_WAIT_SECS=${lockWaitSecs}`,
    `if ${markerReady}; then printf '%s\\n' ${shellQuote(RIG_SETUP_SKIPPED_SENTINEL)}; exit 0; fi`,
    "while :; do",
    '  if mkdir "$__OG_RIG_LOCK" 2>/dev/null; then',
    "    trap 'rm -rf \"$__OG_RIG_LOCK\"' EXIT",
    `    if ${markerReady}; then printf '%s\\n' ${shellQuote(RIG_SETUP_SKIPPED_SENTINEL)}; exit 0; fi`,
    "    if ! __OG_RIG_SCRIPT=\"$(mktemp)\"; then printf '%s\\n' 'unable to create sandbox environment setup script file' >&2; exit 73; fi",
    `cat > "$__OG_RIG_SCRIPT" <<'${heredocDelimiter}'`,
    script,
    heredocDelimiter,
    '    timeout -k 5s "${__OG_RIG_TIMEOUT_SECS}s" bash "$__OG_RIG_SCRIPT"',
    "__OG_RIG_RC=$?",
    '    rm -f "$__OG_RIG_SCRIPT"',
    '    if [ "$__OG_RIG_RC" -eq 0 ]; then',
    "      if ! touch \"$__OG_RIG_VERSION_MARKER\"; then printf '%s\\n' 'unable to write sandbox environment setup version marker' >&2; exit 73; fi",
    "      if [ -n \"$__OG_RIG_CONTENT_MARKER\" ] && ! touch \"$__OG_RIG_CONTENT_MARKER\"; then printf '%s\\n' 'unable to write sandbox environment setup content marker' >&2; exit 73; fi",
    "    fi",
    '    exit "$__OG_RIG_RC"',
    "  fi",
    "  if [ ! -d \"$__OG_RIG_LOCK\" ]; then printf '%s\\n' 'unable to create sandbox environment setup lock' >&2; exit 73; fi",
    "  __OG_RIG_WAITED=0",
    '  while [ "$__OG_RIG_WAITED" -lt "$__OG_RIG_LOCK_WAIT_SECS" ]; do',
    `    if ${markerReady}; then printf '%s\\n' ${shellQuote(RIG_SETUP_SKIPPED_SENTINEL)}; exit 0; fi`,
    '    if [ ! -d "$__OG_RIG_LOCK" ]; then break; fi',
    "    sleep 1",
    "    __OG_RIG_WAITED=$((__OG_RIG_WAITED + 1))",
    "  done",
    `  if ${markerReady}; then printf '%s\\n' ${shellQuote(RIG_SETUP_SKIPPED_SENTINEL)}; exit 0; fi`,
    '  if [ ! -d "$__OG_RIG_LOCK" ]; then continue; fi',
    "  if ! rmdir \"$__OG_RIG_LOCK\" 2>/dev/null && [ -d \"$__OG_RIG_LOCK\" ]; then printf '%s\\n' 'unable to reclaim stale sandbox environment setup lock' >&2; exit 73; fi",
    "done",
  ].join("\n");
}

export async function stageRigSetupScript(
  session: SandboxSessionLike,
  script: string,
  context: SandboxLifecycleHookContext,
  options: {
    payloadRoot?: string;
    label?: string;
    /** Install at this exact path (atomic rename) instead of a random name.
     * Used for content-addressed programs that are reused across turns. */
    payloadPath?: string;
  } = {},
): Promise<string> {
  const payloadPath =
    options.payloadPath ?? `${options.payloadRoot ?? RIG_SETUP_PAYLOAD_ROOT}/${randomUUID()}.sh`;
  const payloadRoot = posixPath.dirname(payloadPath);
  // Unique transfer names: concurrent holders may stage the same
  // content-addressed program; each decodes privately, then renames atomically.
  const transferId = randomUUID();
  const encodedPath = `${payloadPath}.${transferId}.b64`;
  const decodedPath = `${payloadPath}.${transferId}.tmp`;
  const bytes = Buffer.from(script, "utf8");
  const compressed = gzipSync(bytes);
  const compressionUseful = compressed.length < bytes.length;
  try {
    // Repeated shell programs compress well. Probe in the existing bootstrap
    // call, retaining the same bounded transfer on machines without gzip.
    const bootstrap = await runSandboxLifecycleCommand(
      session,
      {
        cmd: [
          "set -eu",
          "umask 077",
          `mkdir -p ${shellQuote(payloadRoot)}`,
          `: > ${shellQuote(encodedPath)}`,
          ...(compressionUseful
            ? [
                `if command -v gzip >/dev/null 2>&1; then printf '%s\\n' ${shellQuote(RIG_SETUP_GZIP_SENTINEL)}; fi`,
              ]
            : []),
        ].join("\n"),
        workdir: "/workspace",
        ...(context.runAs ? { runAs: context.runAs } : {}),
        yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
        maxOutputTokens: 4_000,
      },
      context.commandRunner,
    );
    assertSandboxCommandSucceeded(
      bootstrap,
      options.label ?? "Sandbox Environment setup payload staging",
    );
    const useCompression =
      compressionUseful &&
      sandboxCommandOutput(bootstrap).split(/\r?\n/u).includes(RIG_SETUP_GZIP_SENTINEL);
    const encoded = (useCompression ? compressed : bytes).toString("base64");
    const commands: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += RIG_SETUP_PAYLOAD_CHUNK_CHARS) {
      commands.push(
        `printf '%s' ${shellQuote(encoded.slice(offset, offset + RIG_SETUP_PAYLOAD_CHUNK_CHARS))} >> ${shellQuote(encodedPath)}`,
      );
    }
    commands.push(
      `set -eu\nbase64 -d < ${shellQuote(encodedPath)}${useCompression ? " | gzip -dc" : ""} > ${shellQuote(decodedPath)}\nchmod 0700 ${shellQuote(decodedPath)}\nmv -f ${shellQuote(decodedPath)} ${shellQuote(payloadPath)}\nrm -f ${shellQuote(encodedPath)}`,
    );
    for (const command of commands) {
      const result = await runSandboxLifecycleCommand(
        session,
        {
          cmd: command,
          workdir: "/workspace",
          ...(context.runAs ? { runAs: context.runAs } : {}),
          yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
          maxOutputTokens: 4_000,
        },
        context.commandRunner,
      );
      assertSandboxCommandSucceeded(
        result,
        options.label ?? "Sandbox Environment setup payload staging",
      );
    }
    return payloadPath;
  } catch (error) {
    await runSandboxLifecycleCommand(
      session,
      {
        cmd: `rm -f ${shellQuote(decodedPath)} ${shellQuote(encodedPath)}${options.payloadPath ? "" : ` ${shellQuote(payloadPath)}`}`,
        workdir: "/workspace",
        ...(context.runAs ? { runAs: context.runAs } : {}),
        yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
        maxOutputTokens: 1_000,
      },
      context.commandRunner,
    ).catch(() => undefined);
    throw error;
  }
}

/**
 * The rig-setup beforeAgentStart hook (M3). Runs the frozen rig version's setup
 * script exactly once per box (marker-guarded), under the RIG's own timeout
 * (context.rigSetup.timeoutMs, NOT the 120s lifecycle default). Emits
 * rig.setup.started, then one terminal event:
 *   - rig.setup.skipped   — marker already present,
 *   - rig.setup.completed — script ran and exited 0,
 *   - rig.setup.failed    — nonzero exit / timeout,
 * and on failure THROWS (fail the turn closed) with a message naming the
 * rig/version and a bounded tail of the setup output.
 */
export async function runRigSetupHook(
  session: SandboxSessionLike,
  context: SandboxLifecycleHookContext = { environment: {} },
): Promise<void> {
  const rigSetup = context.rigSetup;
  if (!rigSetup) {
    return;
  }
  const payload = {
    rigId: rigSetup.rigId,
    versionId: rigSetup.versionId,
    rigName: rigSetup.rigName,
  };
  await context.onRuntimeEvent?.({ type: "rig.setup.started", payload });
  const sessionImageId =
    session.state &&
    typeof session.state === "object" &&
    "imageId" in session.state &&
    typeof session.state.imageId === "string"
      ? session.state.imageId
      : null;
  if (
    rigSetup.contentHash &&
    rigSetup.verifiedProviderImageId &&
    sessionImageId === rigSetup.verifiedProviderImageId
  ) {
    await context.onRuntimeEvent?.({ type: "rig.setup.skipped", payload });
    return;
  }
  const commandOptions = {
    timeoutMs: rigSetup.timeoutMs,
    markerRoot: RIG_SETUP_RUNTIME_MARKER_ROOT,
    ...(rigSetup.contentHash !== undefined ? { contentHash: rigSetup.contentHash } : {}),
    trustedContentMarkerRoot: RIG_SETUP_PROVIDER_IMAGE_MARKER_ROOT,
  };
  const inlineCommand = rigSetupScriptCommand(rigSetup.script, rigSetup.versionId, commandOptions);
  let stagedScriptPath: string | null = null;
  let executableCommand =
    Buffer.byteLength(inlineCommand, "utf8") <= RIG_SETUP_INLINE_COMMAND_MAX_BYTES
      ? inlineCommand
      : "";
  const execArgs = {
    cmd: executableCommand,
    workdir: "/workspace",
    ...(context.runAs ? { runAs: context.runAs } : {}),
    // The in-box coreutils timeout is the hard deadline; the SDK yield waits a
    // little longer so it observes timeout's non-zero exit instead of a live
    // still-running process.
    yieldTimeMs: rigSetup.timeoutMs + 7_000,
    maxOutputTokens: 20_000,
  };
  let result: unknown;
  try {
    if (!executableCommand) {
      const markerProbe = await runSandboxLifecycleCommand(
        session,
        {
          cmd: rigSetupExistingMarkerProbe(rigSetup.versionId, rigSetup.contentHash),
          workdir: "/workspace",
          ...(context.runAs ? { runAs: context.runAs } : {}),
          yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
          maxOutputTokens: 1_000,
        },
        context.commandRunner,
      );
      const markerProbeExitCode = sandboxCommandExitCode(markerProbe);
      if (
        markerProbeExitCode === 0 &&
        sandboxCommandOutput(markerProbe).includes(RIG_SETUP_SKIPPED_SENTINEL)
      ) {
        result = markerProbe;
      } else if (markerProbeExitCode !== 42) {
        assertSandboxCommandSucceeded(markerProbe, "Sandbox Environment setup marker probe");
        throw new Error(
          "Sandbox Environment setup marker probe returned success without its sentinel",
        );
      }
      if (result === undefined) {
        stagedScriptPath = await stageRigSetupScript(session, rigSetup.script, context);
        executableCommand = rigSetupScriptCommand(
          `exec bash ${shellQuote(stagedScriptPath)}`,
          rigSetup.versionId,
          commandOptions,
        );
        execArgs.cmd = executableCommand;
      }
    }
    if (result === undefined) {
      const runScript = async () =>
        await runSandboxLifecycleCommand(session, execArgs, context.commandRunner);
      result = context.runRigSetupScript
        ? await context.runRigSetupScript(runScript)
        : await runScript();
    }
  } catch (error) {
    const message = errorMessage(error);
    await context.onRuntimeEvent?.({
      type: "rig.setup.failed",
      payload: {
        ...payload,
        error: message.slice(-RIG_SETUP_OUTPUT_TAIL_LIMIT),
      },
    });
    throw new Error(
      `Sandbox Environment setup failed for sandbox environment "${rigSetup.rigName}" (version ${rigSetup.versionId}): ${message}`,
      { cause: error },
    );
  } finally {
    if (stagedScriptPath) {
      await runSandboxLifecycleCommand(
        session,
        {
          cmd: `rm -f ${shellQuote(stagedScriptPath)} ${shellQuote(`${stagedScriptPath}.b64`)}`,
          workdir: "/workspace",
          ...(context.runAs ? { runAs: context.runAs } : {}),
          yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
          maxOutputTokens: 1_000,
        },
        context.commandRunner,
      ).catch(() => undefined);
    }
  }
  const output = sandboxCommandOutput(result);
  // Marker present → the guard skipped the script. Distinct terminal signal.
  if (output.includes(RIG_SETUP_SKIPPED_SENTINEL)) {
    await context.onRuntimeEvent?.({ type: "rig.setup.skipped", payload });
    return;
  }
  // Ran → classify. A "still running" result means the script outlived the rig
  // timeout; any nonzero/absent exit code is a setup failure. Both fail closed.
  const stillRunning = sandboxCommandStillRunning(result);
  const exitCode = sandboxCommandExitCode(result);
  if (stillRunning || exitCode === null || exitCode !== 0) {
    const tail =
      output.length > RIG_SETUP_OUTPUT_TAIL_LIMIT
        ? output.slice(-RIG_SETUP_OUTPUT_TAIL_LIMIT)
        : output;
    const timedOut = stillRunning || exitCode === 124 || exitCode === 137;
    const reason = timedOut
      ? `did not finish within the sandbox environment setup timeout (${rigSetup.timeoutMs}ms)`
      : exitCode === null
        ? "did not report an exit code"
        : `exited with code ${exitCode}`;
    const failure = new Error(
      `Sandbox Environment setup failed for sandbox environment "${rigSetup.rigName}" (version ${rigSetup.versionId}): the setup script ${reason}${tail ? `:\n${tail}` : ""}`,
    );
    await context.onRuntimeEvent?.({
      type: "rig.setup.failed",
      payload: {
        ...payload,
        error: failure.message.slice(-RIG_SETUP_OUTPUT_TAIL_LIMIT),
      },
    });
    throw failure;
  }
  await context.onRuntimeEvent?.({
    type: "rig.setup.completed",
    payload: { ...payload, skipped: false },
  });
}
