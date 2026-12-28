import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { ActiveShellSession, PendingShellStart } from "./types";

/**
 * The shell a wrapper re-executes for a new session. The Opengeni agent sets
 * `OPENGENI_SYSTEM_SHELL` to the dash or bash it falls back to while the
 * machine's `/bin/sh` cannot be started, so the command still runs there.
 */
const SYSTEM_SHELL_EXPANSION = '"${OPENGENI_SYSTEM_SHELL:-/bin/sh}"';

/** The macOS fallback for a missing setsid executable, with the same shell. */
const PYTHON_SESSION_EXEC =
  'import os,sys; os.setsid(); s=os.environ.get("OPENGENI_SYSTEM_SHELL") or "/bin/sh"; os.execv(s, [s, "-c", sys.argv[1]])';

/**
 * A Steer returns a foreground wait at once when the process keeps running as
 * a session background command. A turn-scoped process (a handle held in one
 * worker's memory) stops at the Steer's handover, as at any turn end, so its
 * wait gets this much longer to see a short command finish and keep its
 * result; after that the Steer is read and the process stops at the handover.
 */
export const TURN_SCOPED_STEER_GRACE_MS = 5_000;

export const SHELL_HELPER_YIELD_MS = 1_000;

export const SHELL_GRACEFUL_POLLS = 2;

export const SHELL_POLL_MS = 100;

const SHELL_MARKER_DIR = "/tmp/opengeni-turn-shell";

export const RETAINED_SHELL_MARKER_PENDING_EXIT_CODE = 74;

const RETAINED_SHELL_GROUP_LIVE_EXIT_CODE = 75;

const RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE = 76;

export function singleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function shellMarkerPath(token: string, directory = SHELL_MARKER_DIR): string {
  if (!posix.isAbsolute(directory) || directory.includes("\0")) {
    throw new Error("Sandbox temporary directory must be absolute");
  }
  return `${directory}/${token}`;
}

export function shellCancellationPath(markerPath: string): string {
  return `${markerPath}.cancelled`;
}

/** The marker an adopted command keeps for a later process-group stop. A
 * wrapper marker that fails validation is dropped (the command can then only
 * be observed, not signalled, once adopted), and the drop is logged. */
export function adoptableProcessGroupMarker(
  markerPath: string | null | undefined,
): string | undefined {
  if (!markerPath) return undefined;
  const valid = isTurnShellMarkerPath(markerPath);
  if (valid) return markerPath;
  console.warn("turn shell process-group marker dropped at background adoption", {
    reason: "unrecognized_marker_path",
    length: String(markerPath).length,
  });
  return undefined;
}

const TURN_SHELL_MARKER_PATH =
  /^\/[A-Za-z0-9._/-]{0,512}\/opengeni-turn-shell\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Whether `value` is the process-group marker path a turn shell wrapper
 * writes: an absolute `<tmp>/opengeni-turn-shell/<uuid>` path, never a
 * relative, traversing or otherwise unexpected one. */
export function isTurnShellMarkerPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TURN_SHELL_MARKER_PATH.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

export function processInspectionCommandLines(): string[] {
  return [
    "__opengeni_process_group_id() {",
    '  __opengeni_lookup_pid="$1"',
    '  __opengeni_lookup_pgid=""',
    "  if command -v ps >/dev/null 2>&1; then",
    '    __opengeni_lookup_pgid="$(command ps -o pgid= -p "$__opengeni_lookup_pid" 2>/dev/null | command tr -d \'[:space:]\')"',
    "  fi",
    '  case "$__opengeni_lookup_pgid" in',
    '    ""|*[!0-9]*) ;;',
    "    *) command printf '%s\\n' \"$__opengeni_lookup_pgid\"; return 0 ;;",
    "  esac",
    '  [ -r "/proc/$__opengeni_lookup_pid/stat" ] || return 1',
    '  IFS= read -r __opengeni_lookup_stat < "/proc/$__opengeni_lookup_pid/stat" || return 1',
    '  __opengeni_lookup_tail="${__opengeni_lookup_stat##*) }"',
    '  [ "$__opengeni_lookup_tail" != "$__opengeni_lookup_stat" ] || return 1',
    "  set -- $__opengeni_lookup_tail",
    '  [ "$#" -ge 3 ] || return 1',
    '  case "$3" in ""|*[!0-9]*) return 1 ;; esac',
    "  command printf '%s\\n' \"$3\"",
    "}",
    "__opengeni_process_args() {",
    '  __opengeni_lookup_pid="$1"',
    '  __opengeni_lookup_args=""',
    "  if command -v ps >/dev/null 2>&1; then",
    '    __opengeni_lookup_args="$(command ps -ww -o args= -p "$__opengeni_lookup_pid" 2>/dev/null)"',
    "  fi",
    '  if [ -n "$__opengeni_lookup_args" ]; then',
    "    command printf '%s\\n' \"$__opengeni_lookup_args\"",
    "    return 0",
    "  fi",
    '  [ -r "/proc/$__opengeni_lookup_pid/cmdline" ] || return 1',
    "  command tr '\\000' ' ' < \"/proc/$__opengeni_lookup_pid/cmdline\"",
    "}",
  ];
}

function cancellableGroupLeaderCommand(command: string, markerPath: string): string {
  const marker = singleQuote(markerPath);
  const markerDir = singleQuote(posix.dirname(markerPath));
  return [
    ...processInspectionCommandLines(),
    `__opengeni_marker=${marker}`,
    "umask 077",
    `command mkdir -p ${markerDir} || exit 125`,
    '__opengeni_pid="$$"',
    '__opengeni_pgid="$(__opengeni_process_group_id "$__opengeni_pid")"',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 125',
    // Never signal a provider/container-wide process group. A cancellable PTY
    // command must be its group's leader; fail the command closed otherwise.
    '[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit 125',
    'command printf \'%s %s\\n\' "$__opengeni_pid" "$__opengeni_pgid" > "$__opengeni_marker" || exit 125',
    "trap 'command rm -f \"$__opengeni_marker\"' EXIT",
    "(",
    command,
    ")",
    "__opengeni_status=$?",
    'exit "$__opengeni_status"',
  ].join("\n");
}

export function cancellableShellCommand(command: string, markerPath: string): string {
  const cancellationPath = shellCancellationPath(markerPath);
  const groupLeaderCommand = cancellableGroupLeaderCommand(
    [
      // Publish identity before checking the exact per-invocation tombstone.
      // Cancellation before provider yield therefore either blocks user code
      // here or observes this marker and terminates this same process group.
      `[ ! -e ${singleQuote(cancellationPath)} ] || exit 130`,
      command,
    ].join("\n"),
    markerPath,
  );
  // Carry the group-leader program once, verbatim. The setsid, python and
  // in-place branches all run this same text, so embedding it per branch
  // tripled every command's provider argv and forced callers to split payloads
  // into more sandbox round trips. A quoted heredoc keeps the exact command
  // bytes visible (secret delivery matches its command by that text); the
  // in-place branch evaluates the identical text in the current shell.
  const capture = heredocSourceCapture(groupLeaderCommand, markerPath);
  return [
    ...processInspectionCommandLines(),
    ...capture.lines,
    '__opengeni_outer_pid="$$"',
    '__opengeni_outer_pgid="$(__opengeni_process_group_id "$__opengeni_outer_pid")"',
    'case "$__opengeni_outer_pid:$__opengeni_outer_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    'if [ "$__opengeni_outer_pid" != "$__opengeni_outer_pgid" ]; then',
    '  __opengeni_setsid="$(command -v setsid 2>/dev/null)"',
    '  if [ -n "$__opengeni_setsid" ]; then',
    `    exec "$__opengeni_setsid" ${SYSTEM_SHELL_EXPANSION} -c "$${capture.variable}"`,
    "  fi",
    // macOS has setsid(2), but no setsid executable. The parent is proven
    // not to be a group leader, so the same process can safely start a session.
    '  __opengeni_python="$(command -v python3 2>/dev/null)"',
    '  [ -n "$__opengeni_python" ] || exit 125',
    `  exec "$__opengeni_python" -c ${singleQuote(PYTHON_SESSION_EXEC)} "$${capture.variable}"`,
    "fi",
    `eval "$${capture.variable}"`,
  ].join("\n");
}

/** Read `source` byte-for-byte from a quoted heredoc into a shell variable,
 * without external tools. The program starts by unsetting that variable, so
 * code evaluated in the current shell never observes it. The delimiter is
 * derived from the per-invocation marker, keeping the wrapper a pure function
 * of its inputs, and is re-derived until it cannot collide with the source. */
function heredocSourceCapture(source: string, seed: string): { lines: string[]; variable: string } {
  const derive = (attempt: number) =>
    createHash("sha256").update(`${seed}\0${attempt}`, "utf8").digest("hex").slice(0, 32);
  let attempt = 0;
  let token = derive(attempt);
  let delimiter = `__OPENGENI_HEREDOC_${token}__`;
  let sentinel = `__OPENGENI_END_${token}__`;
  while (source.split("\n").includes(delimiter) || source.includes(sentinel)) {
    attempt += 1;
    token = derive(attempt);
    delimiter = `__OPENGENI_HEREDOC_${token}__`;
    sentinel = `__OPENGENI_END_${token}__`;
  }
  const variable = `__opengeni_program_${token}`;
  const line = `${variable}_line`;
  const found = `${variable}_found`;
  return {
    variable,
    lines: [
      `${variable}=""`,
      `${line}=""`,
      `${found}=0`,
      `while IFS= read -r ${line}; do`,
      `  case "$${line}" in`,
      `    *${sentinel})`,
      `      ${line}="\${${line}%${sentinel}}"`,
      `      ${variable}="$${variable}$${line}"`,
      `      ${found}=1`,
      "      break ;;",
      "    *)",
      `      ${variable}="$${variable}$${line}
"`,
      "      ;;",
      "  esac",
      `done <<'${delimiter}'`,
      `unset ${variable}\n${source}${sentinel}`,
      delimiter,
      `[ "$${found}" = 1 ] || exit 125`,
      `unset ${line} ${found}`,
    ],
  };
}

/** Keep large internal synchronous commands out of the repeated process-group
 * launch branches. A quoted heredoc transports the source once, then the
 * source is passed in the environment and removed before user code runs; the
 * retained provider process still owns the same marker, process group, and
 * terminal exit status as the ordinary shell wrapper. */
export function cancellableSynchronousShellCommand(command: string, markerPath: string): string {
  const cancellationPath = shellCancellationPath(markerPath);
  const source = [`[ ! -e ${singleQuote(cancellationPath)} ] || exit 130`, command].join("\n");
  let token = crypto.randomUUID().replaceAll("-", "_");
  let delimiter = `__OPENGENI_SYNC_HEREDOC_${token}__`;
  let sentinel = `__OPENGENI_SYNC_END_${token}__`;
  while (source.split("\n").includes(delimiter) || source.includes(sentinel)) {
    token = crypto.randomUUID().replaceAll("-", "_");
    delimiter = `__OPENGENI_SYNC_HEREDOC_${token}__`;
    sentinel = `__OPENGENI_SYNC_END_${token}__`;
  }
  const sourceVariable = `__opengeni_sync_source_${token}`;
  const bodyVariable = `__opengeni_sync_body_${token}`;
  const marker = singleQuote(markerPath);
  const markerDir = singleQuote(posix.dirname(markerPath));
  const groupLeaderCommand = [
    ...processInspectionCommandLines(),
    `[ "\${${sourceVariable}+x}" = x ] || exit 125`,
    `${bodyVariable}="$${sourceVariable}"`,
    `unset ${sourceVariable}`,
    `__opengeni_marker=${marker}`,
    "umask 077",
    `command mkdir -p ${markerDir} || exit 125`,
    '__opengeni_pid="$$"',
    '__opengeni_pgid="$(__opengeni_process_group_id "$__opengeni_pid")"',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 125',
    '[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit 125',
    'command printf \'%s %s\\n\' "$__opengeni_pid" "$__opengeni_pgid" > "$__opengeni_marker" || exit 125',
    "trap 'command rm -f \"$__opengeni_marker\"' EXIT",
    "(",
    `eval "$${bodyVariable}"`,
    ")",
    "__opengeni_status=$?",
    `unset ${bodyVariable}`,
    'exit "$__opengeni_status"',
  ].join("\n");

  return [
    ...processInspectionCommandLines(),
    '__opengeni_outer_pid="$$"',
    '__opengeni_outer_pgid="$(__opengeni_process_group_id "$__opengeni_outer_pid")"',
    'case "$__opengeni_outer_pid:$__opengeni_outer_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    `${sourceVariable}=""`,
    `${bodyVariable}_line=""`,
    `${bodyVariable}_found=0`,
    `while IFS= read -r ${bodyVariable}_line; do`,
    `  case "$${bodyVariable}_line" in`,
    `    *${sentinel})`,
    `      ${bodyVariable}_line="\${${bodyVariable}_line%${sentinel}}"`,
    `      ${sourceVariable}="$${sourceVariable}$${bodyVariable}_line"`,
    `      ${bodyVariable}_found=1`,
    "      break ;;",
    "    *)",
    `      ${sourceVariable}="$${sourceVariable}$${bodyVariable}_line
"`,
    "      ;;",
    "  esac",
    `done <<'${delimiter}'`,
    `${source}${sentinel}`,
    delimiter,
    ` [ "$${bodyVariable}_found" = 1 ] || exit 125`,
    `export ${sourceVariable}`,
    'if [ "$__opengeni_outer_pid" != "$__opengeni_outer_pgid" ]; then',
    '  __opengeni_setsid="$(command -v setsid 2>/dev/null)"',
    '  if [ -n "$__opengeni_setsid" ]; then',
    `    exec "$__opengeni_setsid" ${SYSTEM_SHELL_EXPANSION} -c ${singleQuote(groupLeaderCommand)}`,
    "  fi",
    '  __opengeni_python="$(command -v python3 2>/dev/null)"',
    '  [ -n "$__opengeni_python" ] || exit 125',
    `  exec "$__opengeni_python" -c ${singleQuote(PYTHON_SESSION_EXEC)} ${singleQuote(groupLeaderCommand)}`,
    "fi",
    groupLeaderCommand,
  ].join("\n");
}

export function pendingShellCancellationCommand(state: PendingShellStart): string {
  const marker = singleQuote(state.markerPath);
  const cancellation = singleQuote(state.cancellationPath);
  const markerDir = singleQuote(posix.dirname(state.markerPath));
  const token = singleQuote(state.token);
  return [
    ...processInspectionCommandLines(),
    "umask 077",
    `command mkdir -p ${markerDir} || exit 76`,
    // `:` is a shell special builtin, not an external command. `command :`
    // happens to work in bash but fails in zsh (the ordinary macOS Local
    // provider default) after the redirection has already created the file.
    // That left the user command fenced while the cancellation proof retried
    // exit 76 forever. Invoke the portable special builtin directly.
    `: > ${cancellation} || exit 76`,
    `__opengeni_marker=${marker}`,
    `__opengeni_token=${token}`,
    '[ -r "$__opengeni_marker" ] || exit 0',
    'IFS=" " read -r __opengeni_pid __opengeni_pgid < "$__opengeni_marker" || exit 76',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 76 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 76',
    '__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || { command rm -f "$__opengeni_marker"; exit 0; }',
    'case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) command rm -f "$__opengeni_marker"; exit 0 ;; esac',
    '__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || { command rm -f "$__opengeni_marker"; exit 0; }',
    '[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || { command rm -f "$__opengeni_marker"; exit 0; }',
    'command kill -TERM "-$__opengeni_pgid" 2>/dev/null || true',
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    'command kill -KILL "-$__opengeni_pgid" 2>/dev/null || true',
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 76',
    'command rm -f "$__opengeni_marker"',
    "exit 0",
  ].join("\n");
}

/**
 * Cancel a yielded, durably retained POSIX command in one provider control
 * operation. The older path performed a separate provider round trip for the
 * marker read, identity check, TERM, each grace poll, KILL, and each absence
 * poll. Modal commonly spends close to a second on each control operation, so
 * that correct-but-chatty sequence could miss the workflow's physical-
 * cancellation budget even though the in-box work itself takes milliseconds.
 *
 * This helper keeps the same authority boundary inside the sandbox: publish the
 * invocation tombstone, read the exact randomized marker, validate PID = PGID,
 * require the token in that PID's command line, re-read the live PGID, then
 * signal only that isolated group. It gives TERM a short in-box grace period,
 * escalates to KILL, and returns success only after group absence. If the group
 * remains live, the entire token/identity guard is re-run before retrying;
 * malformed, mismatched, or unavailable identity never opens the fence.
 */
export function retainedShellCancellationCommand(state: ActiveShellSession): string {
  return processGroupStopScript(state.markerPath!, state.token!, {
    termPolls: 4,
    pollSeconds: "0.025",
    tombstone: true,
  });
}

/** Exit codes of {@link processGroupStopCommand}. */
export const PROCESS_GROUP_STOP_EXIT = {
  /** The group is absent (stopped now or already gone). */
  stopped: 0,
  /** No marker: the wrapper never started user code or already exited. */
  markerAbsent: RETAINED_SHELL_MARKER_PENDING_EXIT_CODE,
  /** The group survived TERM and KILL. */
  groupLive: RETAINED_SHELL_GROUP_LIVE_EXIT_CODE,
  /** Identity could not be read or validated. */
  inconclusive: RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE,
} as const;

/**
 * The in-box helper that stops the process group of a command started through
 * {@link cancellableShellCommand}, given only its marker path. A session
 * background command outlives the turn that wrapped it, so whoever stops it
 * later (Pause, terminal Cancel or an explicit stop, through the
 * retained-process reconciler) knows the persisted marker path but not the
 * turn's in-memory state. The token is the marker's file name, exactly as the
 * wrapper derived it. The same token/PGID identity guard as the in-turn
 * cancellation runs before any signal, TERM escalates to KILL after
 * `termGraceMs` (the reconciler runs outside the in-turn control budget, so it
 * can afford the same grace as a supervised stop), and success means the
 * group is absent. No start tombstone is written: an adopted command's user
 * code is already running, so repeated sweeps leave nothing behind. The result
 * is a best-effort stop only: exit/loss proof still comes from the provider.
 */
export function processGroupStopCommand(
  markerPath: string,
  options: { termGraceMs: number },
): string {
  if (!isTurnShellMarkerPath(markerPath)) {
    throw new Error("Process-group stop requires a turn shell marker path");
  }
  const termPolls = Math.max(1, Math.min(600, Math.ceil(options.termGraceMs / 100)));
  return processGroupStopScript(markerPath, posix.basename(markerPath), {
    termPolls,
    pollSeconds: "0.1",
    tombstone: false,
  });
}

function processGroupStopScript(
  markerPath: string,
  rawToken: string,
  grace: { termPolls: number; pollSeconds: "0.025" | "0.1"; tombstone: boolean },
): string {
  const marker = singleQuote(markerPath);
  const cancellation = singleQuote(shellCancellationPath(markerPath));
  const markerDir = singleQuote(posix.dirname(markerPath));
  const token = singleQuote(rawToken);
  const termPolls = Math.trunc(grace.termPolls);
  return [
    ...processInspectionCommandLines(),
    "umask 077",
    // The tombstone blocks user code that has not started yet; only the
    // in-turn cancellation can race a start.
    ...(grace.tombstone
      ? [
          `command mkdir -p ${markerDir} || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
          `: > ${cancellation} || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
        ]
      : []),
    `__opengeni_marker=${marker}`,
    `__opengeni_token=${token}`,
    `[ -r "$__opengeni_marker" ] || exit ${RETAINED_SHELL_MARKER_PENDING_EXIT_CODE}`,
    `IFS=" " read -r __opengeni_pid __opengeni_pgid < "$__opengeni_marker" || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    `case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE} ;; esac`,
    `[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    // The wrapper admits user code only after proving it is the isolated group
    // leader. Requiring the same fact here prevents a corrupt marker from ever
    // naming a container/provider-wide process group.
    `[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    `__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    `case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0 ;; esac`,
    `__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    `[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    'command kill -TERM "-$__opengeni_pgid" 2>/dev/null || true',
    "__opengeni_poll=0",
    `while command kill -0 "-$__opengeni_pgid" 2>/dev/null && [ "$__opengeni_poll" -lt ${termPolls} ]; do`,
    `  command sleep ${grace.pollSeconds} 2>/dev/null || true`,
    "  __opengeni_poll=$((__opengeni_poll + 1))",
    "done",
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    "__opengeni_poll=0",
    'while command kill -0 "-$__opengeni_pgid" 2>/dev/null && [ "$__opengeni_poll" -lt 12 ]; do',
    '  command kill -KILL "-$__opengeni_pgid" 2>/dev/null || true',
    "  command sleep 0.025 2>/dev/null || true",
    "  __opengeni_poll=$((__opengeni_poll + 1))",
    "done",
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    `exit ${RETAINED_SHELL_GROUP_LIVE_EXIT_CODE}`,
  ].join("\n");
}
