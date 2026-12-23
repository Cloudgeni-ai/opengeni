/**
 * A file transfer between a sandbox and object storage runs in the sandbox as
 * a job that outlives the request that started it, so no request or tool call
 * has to stay open for as long as a large file takes. The job is keyed by its
 * operation: a second request for the same operation (on any API replica)
 * joins it instead of starting another, and reads how many bytes have moved.
 *
 * The command that starts the job becomes the job (`exec`), so the job is an
 * ordinary background process of the sandbox's command channel. Through a
 * routing session it is retained like any yielded command, under its own
 * process holder: it keeps the box in use while it runs, the reconciler
 * settles its exit or loss, and idle command containment bounds it once
 * nobody uses the session. It is never a model-visible background command.
 *
 * Everything lives in one private directory outside the workspace:
 *
 * - `config`: the signed curl configuration, and any `*.curl` file the
 *   transfer derives from it (removed when the transfer ends, also when the
 *   job is stopped)
 * - `run.sh`: the job
 * - `runner`: the job's shell (the retained process)
 * - `pid`: the transfer's own process group, which stopping the job ends
 * - `ident`: the identity (boot and start time) of the shell and of the
 *   transfer's group leader, so stopping a job never signals a process that
 *   merely reuses a recorded process id
 * - `started`, `heartbeat`: when it started, and a timestamp it renews every
 *   few seconds while its shell runs
 * - `out`, `status`: the transfer's marker output and exit code, written once
 *   it ends (`status` last)
 * - `receipt`: for a job whose result has to outlive it (an import, which puts
 *   its file in place itself), one short line of fixed size describing that
 *   result (the destination is named by its sha256). The job's shell also
 *   prints it on its own output as it ends, so whoever settles the retained
 *   process (the reconciler) learns the result even when no request reads
 *   it.
 *
 * The transfer's process group lives exactly as long as the job's shell: a
 * watchdog in the group ends it, after removing the signed configuration and
 * any partial file, as soon as the shell is gone without a result (killed by
 * containment that only reaches the shell's own group, or by a crash of
 * whatever ran it). A host that kills everything at once leaves those files;
 * the reconciler removes them when it settles the job
 * ({@link workspaceTransferSettleScript}).
 *
 * A launch claims the directory before anything slow (such as checking an
 * existing file), so the job is visible from its first moment; until then a
 * `<dir>.launching` file names the launch, and a poll reports the job as
 * starting. A job whose heartbeat stopped without a status was lost (its
 * sandbox restarted or its process was killed); a request that finds it
 * reports a definite failure and removes it, so trying again starts afresh.
 * A finished job stays as a record of its result until the caller has made
 * the result durable (see the callers); only then is its directory removed.
 * A finished job nobody reads is removed by the next launch's (or
 * settlement's) sweep once its result is a day old.
 *
 * A job is judged gone only from proof: its shell's process id no longer
 * exists (`kill -0`; a process another user owns still exists), or a process
 * whose command line or identity was read successfully is a different one.
 * A read that fails or comes back empty proves nothing, so the job counts as
 * still running; nothing is stopped or removed on it.
 */

import { createHash } from "node:crypto";

export const WORKSPACE_TRANSFER_ROOT = "/tmp/opengeni-private/workspace-transfers";
/** How often a running job renews its heartbeat. */
const HEARTBEAT_SECONDS = 5;
/** A heartbeat older than this, with no status, is a lost job. Checked twice,
 * a heartbeat apart, so a sandbox that was just resumed is not misjudged. */
const LOST_AFTER_SECONDS = 60;
/** A finished job's result that nobody read is removed after this long. A
 * result is read (and removed) by the request that follows the job, or by
 * the reconciler, within minutes; this only bounds results nobody will. */
const UNREAD_RESULT_KEPT_MINUTES = 24 * 60;

export type WorkspaceTransferKind = "import" | "export" | "digest";

export type WorkspaceTransferState =
  | { kind: "absent" }
  | { kind: "starting" }
  | { kind: "running"; transferredBytes: number }
  | { kind: "lost" }
  | { kind: "done"; exitCode: number; stdout: string };

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The job directory of one operation. `key` is a UUID (or other
 * `[0-9a-f-]` identifier) chosen by the caller. */
export function workspaceTransferDirectory(kind: WorkspaceTransferKind, key: string): string {
  const normalized = key.toLowerCase();
  if (!/^[0-9a-f][0-9a-f-]{7,79}$/u.test(normalized)) {
    throw new Error("workspace transfer key is invalid");
  }
  return `${WORKSPACE_TRANSFER_ROOT}/${kind}-${normalized}`;
}

/** Marker frame for a job's output. It is derived from the operation, so any
 * request (on any API replica) that joins the job can read its result. */
export function workspaceTransferFrame(key: string): string {
  return key.toLowerCase().replaceAll("-", "");
}

/** `opengeni_job_stale`, with `$dir` set: the job has no result and its
 * heartbeat (or, before its first one, its start) is older than
 * LOST_AFTER_SECONDS. A timestamp that exists but cannot be read, or a clock
 * that cannot be read, is not stale. */
const STALE_FUNCTION = `opengeni_job_stale() { test -f "$dir/status" && return 1; beat=; read -r beat 2>/dev/null <"$dir/heartbeat"; test -n "$beat" || read -r beat 2>/dev/null <"$dir/started"; if test -z "$beat"; then { test -e "$dir/heartbeat" || test -e "$dir/started"; } && return 1; beat=0; fi; case "$beat" in *[!0-9]*) return 1 ;; esac; now=$(date +%s 2>/dev/null); case "$now" in ''|*[!0-9]*) return 1 ;; esac; test $((now - beat)) -gt ${LOST_AFTER_SECONDS}; }`;

/** Shell functions that identify a process:
 *
 * - `opengeni_alive PID`: whether the process exists and has not ended.
 *   Only `kill -0` (a builtin) failing proves it does not; a process another
 *   user owns exists (on Linux /proc says so, elsewhere the error does). On
 *   Linux a successful read of its state (a builtin `read` of
 *   /proc/PID/stat) showing a zombie also proves it ended: a box whose init
 *   does not reap orphans keeps a killed job's processes as zombies, which
 *   `kill -0` still finds, and would otherwise keep the job forever. A state
 *   read that fails proves nothing.
 * - `opengeni_proc_ident PID`: its boot and start time (Linux: boot id and
 *   the start time from /proc, read with builtins; elsewhere `ps`'s start
 *   time). It prints all of it or nothing, so a failed read is never a
 *   different identity.
 * - `opengeni_proc_cmd PID`: its command line, or nothing.
 */
export const PROCESS_IDENTITY_FUNCTIONS = [
  `opengeni_alive() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; if test -d /proc/self; then zs=; read -r zs 2>/dev/null <"/proc/$1/stat"; zs=\${zs##*) }; case "$zs" in Z*|X*) return 1 ;; esac; fi; kill -0 "$1" 2>/dev/null && return 0; if test -d /proc/self; then test -d "/proc/$1"; return; fi; case "$(kill -0 "$1" 2>&1)" in *ermi*) return 0 ;; esac; return 1; }`,
  `opengeni_proc_ident() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; if test -d /proc/self; then st=; read -r st 2>/dev/null <"/proc/$1/stat"; test -n "$st" || return 1; st=\${st##*) }; set -- $st; test $# -ge 20 || return 1; shift 19; b=; read -r b 2>/dev/null </proc/sys/kernel/random/boot_id; test -n "$b" && test -n "$1" || return 1; printf 'linux %s %s' "$b" "$1"; else s=$(ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //;s/ $//'); test -n "$s" || return 1; printf 'ps %s' "$s"; fi; }`,
  `opengeni_proc_cmd() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; if test -r "/proc/$1/cmdline"; then tr '\\000' ' ' <"/proc/$1/cmdline" 2>/dev/null; else ps -o command= -p "$1" 2>/dev/null; fi; }`,
].join("; ");

/** `opengeni_fingerprint FILE` prints a file's size, inode, modification and
 * change time (GNU, BusyBox or BSD `stat`), and `opengeni_size FILE` its size,
 * both without reading it. The change time moves on every write, so two equal
 * fingerprints mean the file's bytes did not change in between. */
export const FILE_FINGERPRINT_FUNCTION = [
  `opengeni_fingerprint() { if stat -c %s / >/dev/null 2>&1; then stat -L -c '%s %i %y %z' -- "$1"; elif stat -f %Fm / >/dev/null 2>&1; then stat -L -f '%z %i %Fm %Fc' -- "$1"; else stat -L -f '%z %i %m %c' -- "$1"; fi; }`,
  `opengeni_size() { f=$(opengeni_fingerprint "$1") || return 1; printf %s "\${f%% *}"; }`,
].join("; ");

/** Shell functions about a job's processes, with `$dir` set (they need
 * {@link PROCESS_IDENTITY_FUNCTIONS} and {@link STALE_FUNCTION}):
 *
 * - `opengeni_job_owner PID ROLE` returns 0 when PID is provably this job's
 *   process in ROLE (`runner` or `job`): it exists, runs this job's script
 *   and, when the job recorded its identity, has exactly that identity. It
 *   returns 1 when PID provably is not (it does not exist, or a successful
 *   read shows another command or identity), and 2 when that cannot be told
 *   now (no process id recorded, or a read failed).
 * - `opengeni_job_gone`: the job will never finish. It has no result, and
 *   its shell is provably not running (1 above) or, if it never recorded one,
 *   it is stale. Anything that cannot be told counts as running.
 * - `opengeni_stop_job`: stop the job's shell (which then exits without a
 *   result) and the transfer's process group, each only when it is provably
 *   this job's; fails when one of them could not be told.
 */
const JOB_FUNCTIONS = [
  `opengeni_job_owner() { case "$1" in ''|*[!0-9]*) return 2 ;; esac; opengeni_alive "$1" || return 1; c=$(opengeni_proc_cmd "$1"); case "$c" in '') return 2 ;; *"$dir/run.sh"*) ;; *) return 1 ;; esac; want=; while read -r r v; do test "$r" = "$2" && want=$v; done 2>/dev/null <"$dir/ident"; test -n "$want" || return 0; i=$(opengeni_proc_ident "$1"); test -n "$i" || return 2; test "$i" = "$want" || return 1; return 0; }`,
  `opengeni_job_gone() { test -f "$dir/status" && return 1; r=; read -r r 2>/dev/null <"$dir/runner"; if test -n "$r"; then opengeni_job_owner "$r" runner; test $? = 1; return; fi; opengeni_job_stale; }`,
  `opengeni_stop_job() { unknown=0; r=; read -r r 2>/dev/null <"$dir/runner"; opengeni_job_owner "$r" runner; case $? in 0) kill -TERM "$r" 2>/dev/null ;; 2) test -z "$r" || unknown=1 ;; esac; p=; read -r p 2>/dev/null <"$dir/pid"; opengeni_job_owner "$p" job; case $? in 0) kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null ;; 2) test -z "$p" || unknown=1 ;; esac; test "$unknown" = 0; }`,
].join("; ");

/** `opengeni_launching`, with `$dir` set: whether the launch named in
 * `$dir.launching` may still be running (it has not claimed `$dir` yet):
 * its process exists, and no successful read shows a different identity. */
const LAUNCHING_FUNCTION = `opengeni_launching() { l=; read -r l 2>/dev/null <"$dir.launching"; test -n "$l" || return 1; p=\${l%% *}; opengeni_alive "$p" || return 1; w=\${l#* }; i=$(opengeni_proc_ident "$p"); test -z "$w" || test -z "$i" || test "$i" = "$w"; }`;

/**
 * Shell steps that claim `$dir` and start the job, or join the job already
 * there. Before them, the script sets `$dir` and `$staged` (the freshly staged
 * signed configuration, removed when joining). A job left behind by a lost
 * run (no status, and a heartbeat that stays stale across one more heartbeat)
 * is stopped and replaced, after `lostJobCleanup`. The directory is claimed
 * first, so anything slow the job does (hashing an existing file, for
 * example) happens inside the job, where it is followed and joined like the
 * transfer; until it is claimed, `$dir.launching` names this launch.
 * `claimFiles` writes extra files into a newly claimed directory. Prints
 * `<launched>\tstarted` and becomes the job, or prints `<launched>\tjoined`
 * and exits.
 */
export function workspaceTransferLaunchSteps(input: {
  launchedMarker: string;
  unavailableMarker: string;
  jobScript: string;
  lostJobCleanup?: string;
  claimFiles?: readonly string[];
  /** Whether a signed configuration was staged in `$staged` (default). */
  withConfig?: boolean;
}): string[] {
  const fail = (cleanup: string) =>
    `{ ${cleanup} rm -f "$dir.launching"; printf %s ${shellQuote(input.unavailableMarker)}; exit 70; }`;
  const joined = `rm -f "$dir.launching"; printf '%s\\t%s' ${shellQuote(input.launchedMarker)} joined`;
  return [
    `mkdir -p ${shellQuote(WORKSPACE_TRANSFER_ROOT)} || { rm -f "$staged"; printf %s ${shellQuote(input.unavailableMarker)}; exit 70; }`,
    PROCESS_IDENTITY_FUNCTIONS,
    // A poll that finds no directory yet sees this launch as starting. A
    // launch that is stopped removes its claim on the way out; one that is
    // killed outright leaves a claim no process owns, which counts as no
    // claim and the next sweep removes.
    `printf '%s %s' "$$" "$(opengeni_proc_ident "$$")" >"$dir.launching" 2>/dev/null`,
    `trap 'rm -f "$dir.launching"; exit 143' TERM INT HUP`,
    STALE_FUNCTION,
    JOB_FUNCTIONS,
    LAUNCHING_FUNCTION,
    SWEEP_LOST_JOBS,
    `if test -d "$dir" && opengeni_job_gone; then sleep ${HEARTBEAT_SECONDS + 1}; if opengeni_job_gone && opengeni_stop_job; then ${input.lostJobCleanup ?? ":"}; rm -rf -- "$dir"; fi; fi`,
    `if ! mkdir "$dir" 2>/dev/null; then rm -f "$staged"; ${joined}; exit 0; fi`,
    `date +%s >"$dir/started" || ${fail('rm -rf -- "$dir"; rm -f "$staged";')}`,
    ...(input.withConfig === false
      ? []
      : [`mv -f "$staged" "$dir/config" || ${fail('rm -rf -- "$dir"; rm -f "$staged";')}`]),
    ...(input.claimFiles ?? []),
    `printf %s ${shellQuote(input.jobScript)} >"$dir/run.sh" || ${fail('rm -rf -- "$dir";')}`,
    'rm -f "$dir.launching"',
    // This command becomes the job: its process is the retained background
    // process that runs the transfer to its end. Its own output carries
    // only the job's receipt (see workspaceTransferJobScript).
    `printf '%s\\t%s\\n' ${shellQuote(input.launchedMarker)} started`,
    "trap - TERM INT HUP",
    `exec bash "$dir/run.sh" </dev/null 2>/dev/null`,
  ];
}

/** Shell steps that remove a finished job's directory once its result is
 * older than UNREAD_RESULT_KEPT_MINUTES (nobody read it: an export or digest
 * whose request went away, or an import the reconciler had no way to settle
 * in the box). The job itself already removed its signed configuration and
 * any partial file. A directory equal to `$dir` (the caller's own) stays. */
const SWEEP_UNREAD_RESULTS = `find ${shellQuote(WORKSPACE_TRANSFER_ROOT)} -mindepth 2 -maxdepth 2 -name status -type f -mmin +${UNREAD_RESULT_KEPT_MINUTES} 2>/dev/null | while IFS= read -r s; do d=\${s%/status}; test "$d" = "$dir" || rm -rf -- "$d"; done`;

/**
 * Shell steps, with `$dir` set to the launch's own job, that remove every
 * other job a lost run left behind: no result, no live launch, and a shell
 * that is provably no longer the job's (or none, and a stale heartbeat).
 * Each one's processes are stopped only if provably its own, its partial file
 * (named in its `temp`) is removed, and so is its directory. Signed
 * configurations staged for a launch that never ran are removed after an
 * hour; they expire on their own as well. Finished jobs stay until their
 * result is a day old: they are results a request has not read yet.
 */
const SWEEP_LOST_JOBS = [
  `for d in ${shellQuote(WORKSPACE_TRANSFER_ROOT)}/*; do test -d "$d" && test "$d" != "$dir" && test -f "$d/started" && ! test -f "$d/status" || continue; ( dir="$d"; opengeni_launching && exit 0; opengeni_job_gone || exit 0; opengeni_stop_job || exit 0; t=; read -r t 2>/dev/null <"$dir/temp"; test -n "$t" && rm -f -- "$t"; rm -rf -- "$dir" ); done`,
  SWEEP_UNREAD_RESULTS,
  `find ${shellQuote(WORKSPACE_TRANSFER_ROOT)} -maxdepth 1 -name 'staged-*' -type f -mmin +60 -exec rm -f {} + 2>/dev/null`,
  // A launch's claim whose process is gone (it was killed before it could
  // remove the claim) names nothing.
  `for l in ${shellQuote(WORKSPACE_TRANSFER_ROOT)}/*.launching; do test -f "$l" || continue; ( dir="\${l%.launching}"; opengeni_launching || rm -f -- "$l" ); done`,
].join("; ");

/** The marker before a job's receipt on its shell's output. */
export const WORKSPACE_TRANSFER_RECEIPT_MARKER = "__OPENGENI_WORKSPACE_TRANSFER_RECEIPT__";

/** How often the watchdog checks that the job's shell still runs. */
const WATCHDOG_SECONDS = 2;

/** Shell step, with `$dir` set, that removes the job's signed configuration
 * and every `*.curl` file the transfer derived from it (an export's current
 * part, for one). */
const DROP_SIGNED_FILES = 'rm -f "$dir/config" "$dir"/*.curl';

/** The most a receipt line can be (it has a fixed shape; see
 * {@link workspaceImportReceiptLine}). */
const RECEIPT_MAX_BYTES = 512;

/** The job: renew the heartbeat while `body` (shell steps that print the
 * transfer's markers and exit with its code) runs in its own process group,
 * then record its output and exit code, drop the signed configuration, and
 * print the job's `receipt` (if the body wrote one) on the shell's output.
 * A job that is told to stop ends the transfer and exits without a result.
 * A watchdog in the transfer's group ends the group, after the same cleanup,
 * when the shell is provably gone without a result. The shell exits 0 once
 * it has recorded a result of an ordinary end; a transfer killed by a signal
 * (or a result it could not record) makes it exit non-zero. */
export function workspaceTransferJobScript(
  dir: string,
  body: string,
  options: {
    /** Shell steps (run with `$dir` set) that remove what a stopped job
     * leaves behind, such as an import's partial file. */
    onStop?: string;
  } = {},
): string {
  const onStop = options.onStop ?? ":";
  // Every few seconds: is the shell still this job's? Its identity is
  // checked every fifteenth round (cheaper than each round, and enough to
  // never wait on a process that only reuses the shell's id for long). Only
  // proof ends the wait: the process id is gone, or a successful read shows
  // a different identity. A read that fails proves nothing.
  const watchdog = [
    "n=0",
    `while opengeni_alive "$runner" && { test $((n += 1)) -lt 15 || { n=0; i=$(opengeni_proc_ident "$runner"); test -z "$i" || test -z "$runner_ident" || test "$i" = "$runner_ident"; }; }; do sleep ${WATCHDOG_SECONDS}; done`,
    // A shell that recorded a result ended normally (and ends this group
    // itself); only one gone without a result leaves anything to remove.
    `if ! test -f "$dir/status"; then ${DROP_SIGNED_FILES}; ${onStop}; rm -rf -- "$dir"; fi`,
    "kill -KILL 0",
  ].join("; ");
  return [
    "set +e",
    "umask 077",
    `dir=${shellQuote(dir)}`,
    'config="$dir/config"',
    'printf %s "$$" >"$dir/runner"',
    PROCESS_IDENTITY_FUNCTIONS,
    'runner=$$; runner_ident=$(opengeni_proc_ident "$$")',
    // The heartbeat stops with this shell, so a job whose shell was killed
    // is found lost rather than running forever. A renewal that fails (a
    // full disk, say) is tried again next round; it never ends the heartbeat.
    `( while opengeni_alive "$runner"; do date +%s >"$dir/heartbeat.next" 2>/dev/null && mv -f "$dir/heartbeat.next" "$dir/heartbeat" 2>/dev/null; sleep ${HEARTBEAT_SECONDS}; done ) </dev/null >/dev/null 2>&1 &`,
    "beat=$!",
    // Job control gives the transfer (and every process it starts) its own
    // process group, which stopping the job ends as a whole. Inside it, job
    // control is off again, so the watchdog and everything the transfer
    // starts stay in that group.
    "set -m",
    `( set +m; ( ${watchdog} ) </dev/null >/dev/null 2>&1 & ${body} ) >"$dir/out.next" 2>/dev/null </dev/null &`,
    "job=$!",
    "set +m",
    'printf %s "$job" >"$dir/pid"',
    `printf 'runner %s\\njob %s\\n' "$runner_ident" "$(opengeni_proc_ident "$job")" >"$dir/ident"`,
    // A stopped job drops its signed configuration, and whatever it would
    // leave behind, before it exits.
    `trap ${shellQuote(`kill -TERM -- "-$job" 2>/dev/null; kill "$beat" 2>/dev/null; ${DROP_SIGNED_FILES}; ${onStop}; exit 143`)} TERM INT HUP`,
    'wait "$job"',
    "code=$?",
    // The transfer has ended: end its group (the watchdog, and anything it
    // left running) before recording the result.
    'kill -KILL -- "-$job" 2>/dev/null',
    'kill "$beat" 2>/dev/null',
    DROP_SIGNED_FILES,
    'rm -f "$dir/heartbeat.next"',
    'mv -f "$dir/out.next" "$dir/out"',
    'recorded=0; printf %s "$code" >"$dir/status.next" && mv -f "$dir/status.next" "$dir/status" && recorded=1',
    `if test "$code" = 0 && test -f "$dir/receipt"; then printf '%s\\t%s\\n' ${shellQuote(WORKSPACE_TRANSFER_RECEIPT_MARKER)} "$(head -c ${RECEIPT_MAX_BYTES} "$dir/receipt" | tr -d '\\n')"; fi`,
    // Killed by a signal (the watchdog, say), or no result recorded: the
    // shell's own exit says so.
    'if test "$code" -ge 128; then exit "$code"; fi',
    'test "$recorded" = 1 || exit 70',
    "exit 0",
  ].join("\n");
}

/** What a finished job's receipt says: an import put its file in place
 * (`created` or `replaced`), or found it there already (`replayed`). The
 * destination is named by {@link workspaceDestinationPathSha256}, so the
 * receipt has a fixed size however long the path is. */
export type WorkspaceTransferReceipt = {
  kind: "import";
  operationId: string;
  outcome: "created" | "replaced" | "replayed";
  destinationPathSha256: string;
  sizeBytes: number;
  sha256: string;
};

/** The sha256 (hex) of a workspace destination path's UTF-8 bytes, which a
 * receipt names the destination by. */
export function workspaceDestinationPathSha256(destinationPath: string): string {
  return createHash("sha256").update(destinationPath, "utf8").digest("hex");
}

/** The receipt line an import job writes (`receipt`), tab-separated and of
 * fixed shape: kind, operation, outcome, size, file sha256, destination
 * path sha256. */
export function workspaceImportReceiptLine(input: {
  operationId: string;
  destinationPath: string;
  sizeBytes: number;
  sha256: string;
}): (outcome: string) => string {
  const destination = workspaceDestinationPathSha256(input.destinationPath);
  return (outcome) =>
    `printf 'import\\t%s\\t%s\\t%s\\t%s\\t%s' ${shellQuote(input.operationId)} ${outcome} ${shellQuote(String(input.sizeBytes))} ${shellQuote(input.sha256)} ${destination} >"$dir/receipt"`;
}

/** Read a job's receipt from any output that carries it (the job's own
 * output), or null. The last one wins. */
export function parseWorkspaceTransferReceipt(output: string): WorkspaceTransferReceipt | null {
  return parseWorkspaceTransferReceipts(output).at(-1) ?? null;
}

/** Every well-formed receipt in an output that carries several (such as
 * {@link workspaceTransferSettleScript}'s, one per finished job), in order. */
export function parseWorkspaceTransferReceipts(output: string): WorkspaceTransferReceipt[] {
  const head = `${WORKSPACE_TRANSFER_RECEIPT_MARKER}\t`;
  const receipts: WorkspaceTransferReceipt[] = [];
  for (let at = output.indexOf(head); at >= 0; at = output.indexOf(head, at + head.length)) {
    const receipt = parseReceiptLine(output.slice(at + head.length).split("\n")[0] ?? "");
    if (receipt) receipts.push(receipt);
  }
  return receipts;
}

function parseReceiptLine(line: string): WorkspaceTransferReceipt | null {
  const fields = line.split("\t");
  if (fields.length !== 6) return null;
  const [kind, operationId, outcome, size, sha256, destinationPathSha256] = fields;
  const sizeBytes = Number(size);
  if (
    kind !== "import" ||
    !operationId ||
    !/^[0-9a-f][0-9a-f-]{7,79}$/u.test(operationId) ||
    (outcome !== "created" && outcome !== "replaced" && outcome !== "replayed") ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !sha256 ||
    !/^[0-9a-f]{64}$/u.test(sha256) ||
    !destinationPathSha256 ||
    !/^[0-9a-f]{64}$/u.test(destinationPathSha256)
  )
    return null;
  return { kind, operationId, outcome, destinationPathSha256, sizeBytes, sha256 };
}

/** An import's partial file: `.opengeni-download-<operation>.tmp`. */
const PARTIAL_FILE_NAME = /^\.opengeni-download-([0-9a-f][0-9a-f-]{7,79})\.tmp$/u;

/**
 * The script whoever settles a transfer job's retained process runs in its
 * box once that process is proved gone (it exited, was killed, or its
 * sandbox lost it). It looks at every job in the box, so it needs no record
 * of which directory the process ran, and it also settles jobs whose own
 * custody was lost:
 *
 * - a job that recorded a result is left as it is (a request may still read
 *   it), and its receipt, if any, is printed; one whose result is a day old
 *   is removed (nobody will read it);
 * - a job that will never finish (`test -f status ||`: no result, and its
 *   shell provably no longer its own, or no shell long after it was claimed):
 *   whatever still runs for it is stopped (only processes provably its own),
 *   and its signed configuration, partial file (named in its `temp`) and
 *   directory are removed;
 * - a job still running, a launch still claiming one, or a job whose
 *   processes cannot be told right now, is left alone.
 *
 * `partialPath` is the partial file the settled process's own import wrote
 * (recorded with its custody, see `transferPartialPath`). If its job's
 * directory is gone (lost with the box's private directory) and no launch
 * claims it, the file is removed: nothing will finish it.
 */
export function workspaceTransferSettleScript(
  input: { partialPath?: string | null | undefined } = {},
): string {
  return [
    "set +e",
    PROCESS_IDENTITY_FUNCTIONS,
    STALE_FUNCTION,
    JOB_FUNCTIONS,
    LAUNCHING_FUNCTION,
    `for d in ${shellQuote(WORKSPACE_TRANSFER_ROOT)}/*; do test -d "$d" || continue; ( dir="$d"; ${[
      `if test -f "$dir/status"; then st=; read -r st 2>/dev/null <"$dir/status"; test "$st" = 0 && test -f "$dir/receipt" && printf '%s\\t%s\\n' ${shellQuote(WORKSPACE_TRANSFER_RECEIPT_MARKER)} "$(head -c ${RECEIPT_MAX_BYTES} "$dir/receipt" | tr -d '\\n')"; exit 0; fi`,
      "opengeni_launching && exit 0",
      "opengeni_job_gone || exit 0",
      "opengeni_stop_job || exit 0",
      'test -f "$dir/status" && exit 0',
      DROP_SIGNED_FILES,
      't=; read -r t 2>/dev/null <"$dir/temp"; test -n "$t" && rm -f -- "$t"',
      'rm -rf -- "$dir"',
    ].join("; ")} ); done`,
    `dir=; ${SWEEP_UNREAD_RESULTS}`,
    `for l in ${shellQuote(WORKSPACE_TRANSFER_ROOT)}/*.launching; do test -f "$l" || continue; ( dir="\${l%.launching}"; opengeni_launching || rm -f -- "$l" ); done`,
    ...partialFileCleanup(input.partialPath),
  ].join("; ");
}

/** Shell steps removing an import's recorded partial file when its job is
 * gone with its directory: only a regular file of exactly an import's
 * partial-file name, and only while no job directory or launch for its
 * operation exists. Nothing for a path that is not one. */
function partialFileCleanup(path: string | null | undefined): string[] {
  if (!path || !path.startsWith("/") || /[\u0000-\u001f]/u.test(path)) return [];
  const name = path.slice(path.lastIndexOf("/") + 1);
  const operation = PARTIAL_FILE_NAME.exec(name)?.[1];
  if (!operation) return [];
  let jobDir: string;
  try {
    jobDir = workspaceTransferDirectory("import", operation);
  } catch {
    return [];
  }
  return [
    `dir=${shellQuote(jobDir)}; t=${shellQuote(path)}`,
    'if ! test -e "$dir" && ! opengeni_launching && test -f "$t" && ! test -L "$t"; then rm -f -- "$t"; fi',
  ];
}

/**
 * A read-only check of the job in `dir`, waiting in the sandbox up to
 * `waitSeconds` for it to end. `progress` is a shell expression that prints
 * the bytes moved so far (run with `$dir` set). The job's one-line `meta`
 * file, if any, is printed first (see {@link parseWorkspaceTransferMeta}).
 */
export function workspaceTransferPollScript(input: {
  dir: string;
  frame: string;
  waitSeconds: number;
  progress: string;
}): string {
  const head = shellQuote(`__OPENGENI_TRANSFER_${input.frame}_STATE__`);
  const wait = Math.max(0, Math.min(60, Math.floor(input.waitSeconds)));
  return [
    "set +e",
    `dir=${shellQuote(input.dir)}`,
    PROCESS_IDENTITY_FUNCTIONS,
    LAUNCHING_FUNCTION,
    // No directory: a launch that has not claimed it yet is starting.
    `opengeni_absent() { if opengeni_launching; then printf '%s\\tstarting\\n' ${head}; else printf '%s\\tabsent\\n' ${head}; fi; }`,
    // A finished job's output is in place before its status. Another request
    // that read the result may be removing both: what is gone by the time it is
    // read here is a result somebody has taken, not one without output. A file
    // that is there but cannot be read right now ends the check unanswered.
    `opengeni_done() { st=; read -r st 2>/dev/null <"$dir/status"; if test -n "$st" && out=$(cat "$dir/out" 2>/dev/null); then printf '%s\\tdone\\t%s\\n%s\\n' ${head} "$st" "$out"; exit 0; fi; test -f "$dir/out" && test -f "$dir/status" && exit 1; sleep 1; if test -f "$dir/status"; then printf '%s\\tdone\\t%s\\n' ${head} "$st"; else opengeni_absent; fi; exit 0; }`,
    `test -d "$dir" || { opengeni_absent; exit 0; }`,
    `if test -f "$dir/meta"; then printf '%s\\t%s\\n' ${shellQuote(`__OPENGENI_TRANSFER_${input.frame}_META__`)} "$(head -c 512 "$dir/meta" | tr -d '\\n')"; fi`,
    // A job whose directory disappears (its sandbox restarted) is reported
    // at once, not after the wait.
    `waited=0; while test -d "$dir" && ! test -f "$dir/status" && test "$waited" -lt ${wait}; do sleep 1; waited=$((waited + 1)); done`,
    `test -d "$dir" || { opengeni_absent; exit 0; }`,
    `test -f "$dir/status" && opengeni_done`,
    STALE_FUNCTION,
    JOB_FUNCTIONS,
    // A lost job that a live launch is replacing is starting, not lost. A job
    // is lost only when it is provably gone (see opengeni_job_gone).
    `opengeni_replacing() { opengeni_launching && { printf '%s\\tstarting\\n' ${head}; exit 0; }; }`,
    `if opengeni_job_gone; then opengeni_replacing; sleep ${HEARTBEAT_SECONDS + 1}; if opengeni_job_gone; then opengeni_replacing; printf '%s\\tlost\\n' ${head}; exit 0; fi; fi`,
    `test -f "$dir/status" && opengeni_done`,
    `bytes=$( ${input.progress} ) 2>/dev/null; case "$bytes" in ''|*[!0-9]*) bytes=0 ;; esac`,
    `printf '%s\\trunning\\t%s\\n' ${head} "$bytes"`,
  ].join("; ");
}

/** Read a poll's output. Returns null when it carries no state line. */
export function parseWorkspaceTransferPoll(
  stdout: string,
  frame: string,
): WorkspaceTransferState | null {
  const head = `__OPENGENI_TRANSFER_${frame}_STATE__\t`;
  const at = stdout.indexOf(head);
  if (at < 0) return null;
  const rest = stdout.slice(at + head.length);
  const newline = rest.indexOf("\n");
  const line = newline < 0 ? rest : rest.slice(0, newline);
  const after = newline < 0 ? "" : rest.slice(newline + 1);
  const [state, value] = line.trim().split("\t");
  if (state === "absent") return { kind: "absent" };
  if (state === "starting") return { kind: "starting" };
  if (state === "lost") return { kind: "lost" };
  if (state === "running") {
    const bytes = Number(value);
    return {
      kind: "running",
      transferredBytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0,
    };
  }
  if (state === "done") {
    const exitCode = Number(value);
    if (!Number.isInteger(exitCode)) return null;
    return { kind: "done", exitCode, stdout: after };
  }
  return null;
}

/** The `meta` line a poll printed for its job, or null. */
export function parseWorkspaceTransferMeta(stdout: string, frame: string): string | null {
  const head = `__OPENGENI_TRANSFER_${frame}_META__\t`;
  const at = stdout.indexOf(head);
  if (at < 0) return null;
  const rest = stdout.slice(at + head.length);
  const newline = rest.indexOf("\n");
  return (newline < 0 ? rest : rest.slice(0, newline)).trim();
}

/** A script that stops a job (its whole process group) if it is still
 * running and removes its directory, after `cleanup` (shell steps run with
 * `$dir` set). A running job whose processes cannot be told right now (a
 * read failed) is left as it is, to be removed later: removing its directory
 * under it could leave a transfer running unseen. */
export function workspaceTransferRemoveScript(
  dir: string | readonly string[],
  cleanup?: string,
): string {
  const dirs = typeof dir === "string" ? [dir] : dir;
  return [
    "set +e",
    PROCESS_IDENTITY_FUNCTIONS,
    STALE_FUNCTION,
    JOB_FUNCTIONS,
    ...dirs.map((one) =>
      [
        `dir=${shellQuote(one)}`,
        `if test -d "$dir" && ! test -f "$dir/status" && ! opengeni_stop_job; then sleep 1; opengeni_stop_job; else :; fi`,
        `if test "$?" = 0; then ${cleanup ?? ":"}; rm -rf -- "$dir"; rm -f "$dir.launching"; fi`,
      ].join("; "),
    ),
  ].join("; ");
}

/** A shell pipeline stage that copies stdin to stdout and records how many
 * bytes have passed in `file`, where the system's `dd` can report progress;
 * otherwise plain `cat`. Short reads are written as read, so the bytes are
 * passed through exactly. */
export function meteredCopyStage(file: string): string {
  return `{ if dd status=progress if=/dev/null of=/dev/null 2>/dev/null; then dd bs=1048576 status=progress 2>${file}; else cat; fi; }`;
}

/** Shell expression printing the bytes a {@link meteredCopyStage} recorded. */
export function meteredBytesExpression(file: string): string {
  return `{ tr '\\r' '\\n' <${file} 2>/dev/null | sed -n 's/^\\([0-9][0-9]*\\) bytes.*/\\1/p' | tail -n 1; }`;
}
