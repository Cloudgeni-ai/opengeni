import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Processes browserd starts that can outlive it carry a lease.
 *
 * A managed browser runs detached so that a controller restart keeps its page
 * state: at shutdown its controller hands it to the next controller on the
 * same root. Helpers (a virtual desktop's X server, a Lightpanda server) are
 * left behind when the controller dies without stopping them. Nothing else
 * stops these processes: if no controller ever starts again on that root, or
 * the one that does never learns of them, they run until the host reboots.
 *
 * The lease is a one-line file next to the process's state. The controller
 * holding the process renews it every minute; a controller that hands a
 * browser off writes the time its successor would stop it as idle. A guard
 * started with the process, in its own process group (and, on Linux, in the
 * browser's own systemd scope), checks the lease and stops the process once
 * the lease has stayed expired for a grace period of its own awake time, so a
 * machine waking from sleep gives its controller time to renew first. The
 * guard exits as soon as the processes it watches are gone, and it only ever
 * signals a process whose start time still matches the one it recorded.
 *
 * Lease line: `<expiresAtMs>` while a controller holds the process, or
 * `<expiresAtMs> handoff <idleMs> <waitHoldMaxMs>` for a browser handed off
 * with a detached-browser record. In handoff mode the record also extends the
 * lease (a successor's wait hold on a browser it has not adopted), and a
 * record that disappears means a controller that predates leases adopted the
 * browser without renewing: the guard then stands down until a lease is
 * written again. A lease file that disappears after the guard has read it
 * (its state was deleted) counts as expired; one the guard never saw (its
 * controller could not write it) leaves the process as it was before leases.
 */

export const BROWSER_LEASE_FILE = "browser-lease";
/** How long a browser stays adoptable after its controller last renewed its
 * lease: a controller that died without handing it off is treated like an
 * idle release, a successor that recovers the session sooner adopts it. */
export const BROWSER_LEASE_TTL_MS = 10 * 60_000;
/** Helpers that only serve the controller that started them. */
export const HELPER_LEASE_TTL_MS = 3 * 60_000;

type ProcessLeaseTiming = {
  /** Overrides every lease's lifetime (tests only). */
  ttlMs: number | null;
  renewMs: number;
  pollMs: number;
  gracePolls: number;
};

const DEFAULT_TIMING: ProcessLeaseTiming = {
  ttlMs: null,
  renewMs: 60_000,
  pollMs: 15_000,
  // Two minutes of the guard's awake time: longer than a renewal interval, so
  // a controller that was asleep with its machine renews before it counts.
  gracePolls: 8,
};

/** Tests shorten every interval with
 * `OPENGENI_BROWSERD_TEST_LEASE_TIMING=<ttlMs>,<renewMs>,<pollMs>,<gracePolls>`.
 * Read on each use, so a test sets it before the processes it starts. */
export function processLeaseTiming(): ProcessLeaseTiming {
  const value = process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
  if (!value) return DEFAULT_TIMING;
  const parts = value.split(",").map(Number);
  if (parts.length !== 4 || !parts.every((part) => Number.isInteger(part) && part > 0))
    return DEFAULT_TIMING;
  const [ttlMs, renewMs, pollMs, gracePolls] = parts as [number, number, number, number];
  return { ttlMs, renewMs, pollMs, gracePolls };
}

export function browserLeasePath(sessionDirectory: string): string {
  return join(sessionDirectory, BROWSER_LEASE_FILE);
}

export type ProcessLeaseHold = {
  /** With `remove`, the lease file goes too: a guard that has read it then
   * stops whatever it still watches after its grace period. */
  release(options?: { remove?: boolean }): void;
};

type Hold = { readonly ttlMs: number; released: boolean };

const holds = new Map<string, Set<Hold>>();
/** A held lease never expires before this (wall clock): its controller's
 * wait hold. Cleared when nothing holds the lease any more. */
const floors = new Map<string, number>();
const writes = new Map<string, Promise<void>>();
const failedPaths = new Set<string>();
let renewal: ReturnType<typeof setInterval> | null = null;
let renewalEveryMs = 0;

/** Hold the lease at `path` for as long as this process lives or until
 * released; written now and renewed every minute. Releasing stops renewing
 * and leaves the last expiry in place: a process still running then is
 * stopped by its guard once that passes.
 *
 * `starting` is for a process about to be started: an earlier process's lease
 * is removed first, so if this one cannot be written (a full or read-only
 * disk) the new guard finds none and leaves its process alone. A controller
 * adopting a running process keeps the lease its guard already follows. */
export async function holdProcessLease(
  path: string,
  ttlMs: number,
  options: { starting?: boolean } = {},
): Promise<ProcessLeaseHold> {
  if (options.starting) await rm(path, { force: true }).catch(() => undefined);
  const hold: Hold = { ttlMs, released: false };
  let held = holds.get(path);
  if (!held) holds.set(path, (held = new Set()));
  held.add(hold);
  ensureRenewal();
  await renewLease(path);
  return {
    release(releaseOptions = {}) {
      if (hold.released) return;
      hold.released = true;
      const current = holds.get(path);
      current?.delete(hold);
      if (current?.size === 0) {
        holds.delete(path);
        floors.delete(path);
      }
      if (holds.size === 0 && renewal) {
        clearInterval(renewal);
        renewal = null;
      }
      if (releaseOptions.remove) {
        // Queued after any write in flight, so none can recreate it.
        void enqueue(path, async () => {
          if (!holds.has(path)) await rm(path, { force: true });
        }).catch(() => undefined);
      }
    },
  };
}

/** The controller lets a browser go at shutdown: stop renewing its lease and
 * leave the time from which nobody may need it any more. With `handoff`, a
 * detached-browser record beside it says the same, and the guard also follows
 * that record (see the module comment). */
export async function handOffProcessLease(
  path: string,
  lease: { expiresAt: number; handoff: { idleMs: number; waitHoldMaxMs: number } | null },
): Promise<void> {
  for (const hold of holds.get(path) ?? []) hold.released = true;
  holds.delete(path);
  floors.delete(path);
  const expiresAt = Math.max(0, Math.ceil(lease.expiresAt));
  const line = lease.handoff
    ? `${expiresAt} handoff ${Math.max(0, Math.ceil(lease.handoff.idleMs))} ${Math.max(0, Math.ceil(lease.handoff.waitHoldMaxMs))}\n`
    : `${expiresAt}\n`;
  await enqueueWrite(path, () => line, true);
}

/** Keep the lease at `path` from expiring until `until` (wall clock), the end
 * of a wait, plus its lifetime after it, as after a last use. A lease this
 * controller holds is renewed that far from now on; otherwise the lease file
 * a killed controller left is extended once, so the browser it held outlives
 * its session's wait for that session to recover. Never shortens a lease,
 * never creates one, and leaves a handed-off browser's to its record. */
export async function extendProcessLease(
  path: string,
  until: number,
  ttlMs: number,
): Promise<void> {
  const expiresAt = Math.ceil(until + (processLeaseTiming().ttlMs ?? ttlMs));
  if (holds.has(path)) {
    floors.set(path, Math.max(floors.get(path) ?? 0, expiresAt));
    await renewLease(path);
    return;
  }
  await enqueue(path, async () => {
    let line: string;
    try {
      line = (await readFile(path, "utf8")).trim();
    } catch {
      return;
    }
    if (!/^[0-9]+$/u.test(line) || Number(line) >= expiresAt || holds.has(path)) return;
    await writeLeaseFile(path, `${expiresAt}\n`);
  }).catch((error: unknown) => {
    console.warn("browserd.process_lease_write_failed", {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function ensureRenewal(): void {
  const { renewMs } = processLeaseTiming();
  if (renewal && renewalEveryMs === renewMs) return;
  if (renewal) clearInterval(renewal);
  renewalEveryMs = renewMs;
  renewal = setInterval(() => {
    for (const path of holds.keys()) void renewLease(path);
  }, renewMs);
  renewal.unref?.();
}

async function renewLease(path: string): Promise<void> {
  await enqueueWrite(path, () => {
    let ttlMs = 0;
    for (const hold of holds.get(path) ?? [])
      if (!hold.released) ttlMs = Math.max(ttlMs, hold.ttlMs);
    if (ttlMs === 0) return null;
    const expiresAt = Date.now() + (processLeaseTiming().ttlMs ?? ttlMs);
    return `${Math.max(expiresAt, floors.get(path) ?? 0)}\n`;
  }).catch(() => undefined);
}

/** Writes to one lease are applied in order, each computing its line when
 * its turn comes, so a renewal queued before a handoff cannot land after it. */
function enqueueWrite(path: string, line: () => string | null, rethrow = false): Promise<void> {
  return enqueue(path, async () => {
    const text = line();
    if (text === null) return;
    try {
      await writeLeaseFile(path, text);
      failedPaths.delete(path);
    } catch (error) {
      if (!failedPaths.has(path)) {
        failedPaths.add(path);
        console.warn("browserd.process_lease_write_failed", {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (rethrow) throw error;
    }
  });
}

function enqueue(path: string, task: () => Promise<void>): Promise<void> {
  const next = (writes.get(path) ?? Promise.resolve()).then(task);
  const settled = next.catch(() => undefined);
  writes.set(path, settled);
  void settled.then(() => {
    if (writes.get(path) === settled) writes.delete(path);
  });
  return next;
}

async function writeLeaseFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    // The process's state directory is gone: nothing is left to hold.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/**
 * The guard, run as `sh -c GUARD opengeni-process-guard <date> <sleep> <ps>
 * <pollSeconds> <gracePolls> <lease> <record> <pid>...`. POSIX sh only. A
 * target is identified by its start time (procfs, or `ps -o lstart` on
 * macOS) and whether it led its own process group when the guard started.
 * A group a target leads is watched too, while it has members, even after
 * its leader exits (a group's ID cannot be reused while it has members).
 * Once only such groups are left, nothing can take them over: they are
 * stopped after the grace, whatever the lease says (a relaunched browser
 * renews the same lease).
 * Stopping sends SIGTERM to each target, so a browser shuts its own children
 * down in order, and to each such group whose leader is gone; waits up to ten
 * seconds; then sends SIGKILL to a target still running and to each group
 * that still has members. A guard started from a browser's launch wrapper is
 * itself in that group: it counts only the group's other members, never
 * sends it SIGTERM, and ends it, itself included, last. Its argv never names
 * a browser profile, so profile-use inventories never count it.
 */
export const PROCESS_GUARD_SCRIPT = `date=$1 sleep=$2 ps=$3 poll=$4 grace=$5 lease=$6 record=$7
shift 7
identify() {
  b= g= u=
  if [ -r "/proc/$1/stat" ]; then
    s=
    read -r s 2>/dev/null <"/proc/$1/stat"
    s=\${s##*) }
    set -f
    set -- $s
    set +f
    if [ "$#" -ge 20 ] && [ "$1" != Z ]; then b=\${20} g=$3; fi
  elif [ -n "$ps" ]; then
    b=$(TZ=UTC0 LC_ALL=C "$ps" -o lstart= -p "$1" 2>/dev/null)
    g=$("$ps" -o pgid= -p "$1" 2>/dev/null)
    g=\${g##* }
    # ps could not run (no fork): whether it is the same process is unknown.
    [ -n "$b" ] || ! kill -s 0 "$1" 2>/dev/null || u=1
  fi
}
alive() {
  live= unsure=
  for p in $targets; do
    identify "$p"
    eval "want=\\$born_$p"
    if [ -n "$u" ]; then
      live="$live $p" unsure="$unsure $p"
    elif [ -n "$b" ] && [ "$b" = "$want" ]; then
      live="$live $p"
    fi
  done
  targets=$live
}
number() {
  n=
  case $rec in *"\\"$1\\":"[0-9]*) n=\${rec#*\\"$1\\":}; n=\${n%%[!0-9]*} ;; esac
}
expired() {
  line=
  read -r line 2>/dev/null <"$lease"
  if [ -z "$line" ]; then
    [ -n "$seen" ]
    return
  fi
  set -f
  set -- $line
  set +f
  case $1 in '' | *[!0-9]*) return 0 ;; esac
  seen=1
  limit=$1
  if [ "$2" = handoff ]; then
    rec=
    read -r rec 2>/dev/null <"$record"
    [ -n "$rec" ] || return 1
    idle=$3 max=$4
    case "$idle$max" in '' | *[!0-9]*) idle=0 max=0 ;; esac
    number lastUsedAt
    if [ -n "$n" ]; then
      used=$n since=$n
      number waitHoldUntil
      if [ -n "$n" ]; then
        [ "$n" -gt "$((used + max))" ] && n=$((used + max))
        [ "$n" -gt "$since" ] && since=$n
      fi
      [ "$((since + idle))" -gt "$limit" ] && limit=$((since + idle))
    fi
  fi
  now=$("$date" +%s 2>/dev/null)
  case $now in '' | *[!0-9]*) return 1 ;; esac
  [ "$now" -ge "$((limit / 1000))" ]
}
populated() {
  if [ "$1" != "$own" ]; then
    kill -s 0 -- "-$1" 2>/dev/null
    return
  fi
  # The guard's own group: any member but the guard and what it runs.
  if [ -r "/proc/$$/stat" ]; then
    for f in /proc/[0-9]*/stat; do
      k=\${f#/proc/}
      k=\${k%/stat}
      [ "$k" != "$$" ] || continue
      s=
      read -r s 2>/dev/null <"$f" || continue
      s=\${s##*) }
      set -f
      set -- $s
      set +f
      [ "$#" -ge 3 ] && [ "$1" != Z ] && [ "$2" != "$$" ] && [ "$3" = "$own" ] && return 0
    done
    return 1
  fi
  m=$(exec "$ps" -A -o pid= -o ppid= -o pgid= 2>/dev/null) || return 0
  set -f
  set -- $m
  set +f
  while [ "$#" -ge 3 ]; do
    [ "$1" != "$$" ] && [ "$2" != "$$" ] && [ "$3" = "$own" ] && return 0
    shift 3
  done
  return 1
}
occupied() {
  live=
  for q in $groups; do
    case " $targets " in
      *" $q "*) live="$live $q" ;;
      *)
        # Its leader is gone (or a zombie): watch its members while any are
        # left. A live process with that PID is another process, so the group
        # with that ID may be another group: stop watching it.
        identify "$q"
        if [ -z "$b" ] && populated "$q"; then live="$live $q"; fi
        ;;
    esac
  done
  groups=$live
}
identify "$$"
own=$g
targets= groups= seen=
for p; do
  case $p in '' | *[!0-9]*) continue ;; esac
  identify "$p"
  [ -n "$b" ] || continue
  eval "born_$p=\\$b"
  targets="$targets $p"
  [ "$g" != "$p" ] || groups="$groups $p"
done
misses=0
while [ -n "$targets$groups" ]; do
  "$sleep" "$poll"
  alive
  occupied
  [ -n "$targets$groups" ] || exit 0
  # A process it cannot identify may be one it must keep: wait.
  [ -z "$unsure" ] || continue
  if [ -z "$targets" ] || expired; then misses=$((misses + 1)); else misses=0; fi
  [ "$misses" -ge "$grace" ] || continue
  all=$targets
  for p in $all; do kill -s TERM "$p" 2>/dev/null; done
  for q in $groups; do
    case " $all $own " in *" $q "*) ;; *) kill -s TERM -- "-$q" 2>/dev/null ;; esac
  done
  i=0
  while [ "$i" -lt 20 ] && [ -n "$targets" ]; do
    "$sleep" 0.5
    alive
    i=$((i + 1))
  done
  "$sleep" 1
  alive
  for p in $all; do
    case " $unsure " in *" $p "*) continue ;; esac
    case " $targets " in *" $p "*) kill -s KILL "$p" 2>/dev/null ;; esac
  done
  occupied
  last=
  for q in $groups; do
    case " $unsure " in *" $q "*) [ "$q" = "$own" ] || continue ;; esac
    if [ "$q" = "$own" ]; then last=$q; else kill -s KILL -- "-$q" 2>/dev/null; fi
  done
  [ -z "$last" ] || kill -s KILL -- "-$last" 2>/dev/null
  exit 0
done
`;

export type ProcessGuardTools = { shell: string; date: string; sleep: string; ps: string };

let guardTools: Promise<ProcessGuardTools | null> | null = null;

/** The guard runs where browserd keeps processes alive across controllers:
 * Linux and macOS. On Windows nothing browserd starts outlives it (see the
 * browser launch). */
export async function processGuardTools(): Promise<ProcessGuardTools | null> {
  if (process.platform !== "linux" && process.platform !== "darwin") return null;
  guardTools ??= (async () => {
    const [shell, date, sleep, ps] = await Promise.all([
      firstExecutable(["/bin/sh"]),
      firstExecutable(["/bin/date", "/usr/bin/date", ...inPath("date")]),
      firstExecutable(["/bin/sleep", "/usr/bin/sleep", ...inPath("sleep")]),
      firstExecutable(["/bin/ps", "/usr/bin/ps", ...inPath("ps")]),
    ]);
    if (!shell || !date || !sleep || (process.platform === "darwin" && !ps)) {
      console.warn("browserd.process_guard_unavailable", { shell, date, sleep, ps });
      return null;
    }
    return { shell, date, sleep, ps: ps ?? "" };
  })();
  return await guardTools;
}

/** The guard's argv for the given lease and target PIDs. */
export function processGuardCommand(
  tools: ProcessGuardTools,
  input: { leasePath: string; recordPath?: string; pids: readonly string[] },
): string[] {
  const { pollMs, gracePolls } = processLeaseTiming();
  return [
    tools.shell,
    "-c",
    PROCESS_GUARD_SCRIPT,
    "opengeni-process-guard",
    tools.date,
    tools.sleep,
    tools.ps,
    pollSeconds(pollMs),
    String(gracePolls),
    input.leasePath,
    input.recordPath ?? "",
    ...input.pids,
  ];
}

/** A guard for processes that are already running, started beside them in
 * its own process group. Best effort: a process without a guard behaves as
 * before. */
export async function startProcessGuard(input: {
  leasePath: string;
  recordPath?: string;
  pids: readonly number[];
}): Promise<void> {
  const pids = input.pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (pids.length === 0) return;
  const tools = await processGuardTools();
  if (!tools) return;
  const [command, ...args] = processGuardCommand(tools, {
    ...input,
    pids: pids.map(String),
  });
  try {
    // Every tool is an absolute path: the guard needs none of this
    // controller's environment.
    const child = spawn(command!, args, { detached: true, stdio: "ignore", cwd: "/", env: {} });
    child.once("error", (error) => {
      console.warn("browserd.process_guard_failed", { error: error.message });
    });
    child.unref();
  } catch (error) {
    console.warn("browserd.process_guard_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function pollSeconds(pollMs: number): string {
  const seconds = Math.max(1, Math.round(pollMs)) / 1000;
  return String(Number(seconds.toFixed(3)));
}

/** Where PATH would find `name` (distributions such as NixOS keep no tools
 * in /bin or /usr/bin). */
function inPath(name: string): string[] {
  return (process.env.PATH ?? "")
    .split(":")
    .filter((directory) => directory.startsWith("/"))
    .map((directory) => join(directory, name));
}

async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next location.
    }
  }
  return undefined;
}
