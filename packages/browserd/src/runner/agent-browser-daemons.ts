import { readFile, readdir, readlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  boundedProcessOutput,
  processBirth,
  processExecutableName,
  processParentPid,
  processRunning,
  stopIdentifiedProcess,
} from "./process-commands";
import { AgentBrowserCommandError } from "./types";
import { PROCESS_INVENTORY_LIMITS } from "./values";

/** One process's command line plus its environment. */
const PROCESS_ENVIRONMENT_LIMITS = { maxBytes: 1024 * 1024, timeoutMs: 2_000 } as const;

/** A launcher daemon from an earlier release without a browser child that is
 * younger than this may still be starting its browser, so startup
 * reconciliation leaves it. */
const ORPHANED_DAEMON_MIN_AGE_MS = 120_000;

/* Releases before the controller launched Chrome itself started every managed
 * browser through an agent-browser daemon. Such a browser can still be running
 * (a connected machine keeps its browsers across an agent update), and its
 * daemon does not exit with it. The helpers below find and stop those legacy
 * daemons; nothing launches one any more.
 *
 * The agent-browser executable as installed (agent-browser) or as shipped per
 * platform (agent-browser-darwin-arm64 and so on). */
const AGENT_BROWSER_EXECUTABLE_NAME = /^agent-browser(?:-[a-z0-9-]+)?(?:\.exe)?$/u;

export type LaunchingAgentBrowserDaemon = { pid: number; birth: string };

/** The agent-browser daemon that launched an identified managed browser: the
 * browser's parent, while that parent runs an agent-browser executable. A
 * daemon has no idle timeout and does not exit when its browser does, so a
 * controller that lost track of a session (for example after an agent update
 * replaced the runtime) must stop it with the browser, or it runs forever. */
export async function launchingAgentBrowserDaemon(
  browserPid: number,
): Promise<LaunchingAgentBrowserDaemon | null> {
  try {
    const pid = await processParentPid(browserPid);
    if (pid === process.pid) return null;
    const birth = await processBirth(pid);
    if (!AGENT_BROWSER_EXECUTABLE_NAME.test(await processExecutableName(pid))) return null;
    if ((await processParentPid(browserPid)) !== pid) return null;
    return { pid, birth };
  } catch {
    return null;
  }
}

/** Stop a launching daemon found before its browser was stopped, only while
 * its PID birth still identifies it, so a reused PID is never signalled. */
export async function stopLaunchingAgentBrowserDaemon(
  daemon: LaunchingAgentBrowserDaemon | null,
): Promise<void> {
  if (!daemon || !(await processRunning(daemon.pid))) return;
  try {
    if ((await processBirth(daemon.pid)) !== daemon.birth) return;
  } catch {
    return;
  }
  await stopIdentifiedProcess(daemon.pid);
}

type AgentBrowserDaemonProcess = {
  pid: number;
  birth: string;
  profileDirectory: string | null;
  socketDirectory: string | null;
  ageMs: number | null;
  hasLiveChildren: boolean;
};

/** Every agent-browser daemon this user runs, identified from the live
 * process itself: an agent-browser executable started with the daemon
 * environment agent-browser gives it, including the exact profile and socket
 * directory it serves. A PID record can outlive its daemon or name a reused
 * PID; a process's own environment cannot. */
async function agentBrowserDaemonProcesses(): Promise<AgentBrowserDaemonProcess[]> {
  if (process.platform === "linux") return await linuxAgentBrowserDaemonProcesses();
  if (process.platform === "darwin") return await darwinAgentBrowserDaemonProcesses();
  return [];
}

async function linuxAgentBrowserDaemonProcesses(): Promise<AgentBrowserDaemonProcess[]> {
  const liveChildren = new Set<number>();
  const candidates: { pid: number; startTicks: number }[] = [];
  for (const entry of await readdir("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[1-9][0-9]*$/u.test(entry.name)) continue;
    const pid = Number(entry.name);
    let fields: string[];
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/u);
    } catch {
      continue;
    }
    if (fields[0] !== "Z") liveChildren.add(Number(fields[1]));
    let executable: string;
    try {
      // Another user's executable link is unreadable; such a process is
      // never one of this user's daemons.
      executable = await readlink(`/proc/${pid}/exe`);
    } catch {
      continue;
    }
    if (!AGENT_BROWSER_EXECUTABLE_NAME.test(basename(executable.replace(/ \(deleted\)$/u, ""))))
      continue;
    candidates.push({ pid, startTicks: Number(fields[19]) });
  }
  if (candidates.length === 0) return [];
  const uptimeSeconds = Number((await readFile("/proc/uptime", "utf8")).split(/\s+/u)[0]);
  const daemons: AgentBrowserDaemonProcess[] = [];
  for (const candidate of candidates) {
    let environment: Map<string, string>;
    let birth: string;
    try {
      environment = new Map(
        (await readFile(`/proc/${candidate.pid}/environ`, "utf8")).split("\0").map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)] as [string, string];
        }),
      );
      birth = await processBirth(candidate.pid);
    } catch {
      continue;
    }
    if (environment.get("AGENT_BROWSER_DAEMON") !== "1") continue;
    // Linux reports process start in clock ticks of USER_HZ, which is 100 on
    // every supported architecture.
    const ageMs =
      Number.isFinite(uptimeSeconds) && Number.isFinite(candidate.startTicks)
        ? Math.round((uptimeSeconds - candidate.startTicks / 100) * 1000)
        : null;
    daemons.push({
      pid: candidate.pid,
      birth,
      profileDirectory: environment.get("AGENT_BROWSER_PROFILE") ?? null,
      socketDirectory: environment.get("AGENT_BROWSER_SOCKET_DIR") ?? null,
      ageMs,
      hasLiveChildren: liveChildren.has(candidate.pid),
    });
  }
  return daemons;
}

async function darwinAgentBrowserDaemonProcesses(): Promise<AgentBrowserDaemonProcess[]> {
  const listing = await boundedProcessOutput(
    "/bin/ps",
    ["-axww", "-o", "pid=,ppid=,uid=,stat=,etime=,comm="],
    PROCESS_INVENTORY_LIMITS,
  );
  if (!listing.trim()) {
    throw new AgentBrowserCommandError("process_failed", "process inventory is unavailable");
  }
  const uid = process.getuid?.();
  const liveChildren = new Set<number>();
  const candidates: { pid: number; ageMs: number | null }[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+(\S+)\s+(\S+)\s(.*)$/u.exec(line);
    if (!match) continue;
    if (!match[4]!.startsWith("Z")) liveChildren.add(Number(match[2]));
    if (Number(match[3]) !== uid) continue;
    if (!AGENT_BROWSER_EXECUTABLE_NAME.test(basename(match[6]!.trim()))) continue;
    candidates.push({ pid: Number(match[1]), ageMs: darwinElapsedMs(match[5]!) });
  }
  const daemons: AgentBrowserDaemonProcess[] = [];
  for (const candidate of candidates) {
    // `ps -E` appends the process environment to its command line. A daemon
    // is started without arguments, so every later word is NAME=value.
    const described = (
      await boundedProcessOutput(
        "/bin/ps",
        ["-E", "-ww", "-o", "command=", "-p", String(candidate.pid)],
        PROCESS_ENVIRONMENT_LIMITS,
      )
    ).trim();
    if (!/(?:^| )AGENT_BROWSER_DAEMON=1(?: |$)/u.test(described)) continue;
    let birth: string;
    try {
      birth = await processBirth(candidate.pid);
    } catch {
      continue;
    }
    daemons.push({
      pid: candidate.pid,
      birth,
      profileDirectory: darwinEnvironmentValue(described, "AGENT_BROWSER_PROFILE"),
      socketDirectory: darwinEnvironmentValue(described, "AGENT_BROWSER_SOCKET_DIR"),
      ageMs: candidate.ageMs,
      hasLiveChildren: liveChildren.has(candidate.pid),
    });
  }
  return daemons;
}

function darwinEnvironmentValue(described: string, name: string): string | null {
  const match = new RegExp(`(?:^| )${name}=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)`, "u").exec(
    described,
  );
  return match?.[1] || null;
}

/** `ps` elapsed time, formatted [[dd-]hh:]mm:ss. */
function darwinElapsedMs(value: string): number | null {
  const match = /^(?:(?:([0-9]+)-)?([0-9]+):)?([0-9]+):([0-9]+)$/u.exec(value);
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000;
}

/** Stop an identified daemon only while its PID birth still identifies it, so
 * a reused PID is never signalled. */
async function stopAgentBrowserDaemon(daemon: AgentBrowserDaemonProcess): Promise<void> {
  if (!(await processRunning(daemon.pid))) return;
  try {
    if ((await processBirth(daemon.pid)) !== daemon.birth) return;
  } catch {
    return;
  }
  await stopIdentifiedProcess(daemon.pid);
}

/** Stop every agent-browser daemon started for this exact private profile (or
 * socket directory). Called only once no process runs the profile, so each
 * one's browser is gone and it has nothing left to serve. A daemon that still
 * has a running child is refused rather than stopped. */
export async function stopOrphanedAgentBrowserDaemons(
  profileDirectory: string,
  socketDirectory?: string,
): Promise<void> {
  const profile = resolve(profileDirectory);
  const socket = socketDirectory === undefined ? null : resolve(socketDirectory);
  for (const daemon of await agentBrowserDaemonProcesses()) {
    if (
      daemon.profileDirectory !== profile &&
      (socket === null || daemon.socketDirectory !== socket)
    )
      continue;
    if (daemon.hasLiveChildren)
      throw new AgentBrowserCommandError(
        "process_failed",
        "an agent-browser daemon for this profile still runs a child process",
      );
    await stopAgentBrowserDaemon(daemon);
  }
}

/** Startup reconciliation for agent-browser daemons whose browser is gone.
 * A daemon does not exit with its browser, so one whose controller died or
 * lost track of it (a crash, or an agent update that replaced the runtime)
 * would otherwise run forever. Only daemons started for a profile under this
 * controller's own sessions directory, with no child process and old enough
 * to have finished starting a browser, are stopped. A daemon whose browser
 * still runs is left for recovery or an explicit end. Returns how many were
 * stopped. */
export async function reapOrphanedAgentBrowserDaemons(
  rootDirectory: string,
  options: { minAgeMs?: number } = {},
): Promise<number> {
  const minAgeMs = options.minAgeMs ?? ORPHANED_DAEMON_MIN_AGE_MS;
  const sessions = `${join(resolve(rootDirectory), "sessions")}/`;
  let stopped = 0;
  for (const daemon of await agentBrowserDaemonProcesses()) {
    if (
      !daemon.profileDirectory?.startsWith(sessions) ||
      daemon.hasLiveChildren ||
      daemon.ageMs === null ||
      daemon.ageMs < minAgeMs
    )
      continue;
    try {
      await stopAgentBrowserDaemon(daemon);
      stopped += 1;
    } catch {
      // One daemon that cannot be stopped must not keep the others running.
    }
  }
  return stopped;
}
