import { lstat, readFile, readdir, readlink, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type LinuxManagedBrowserIdentity,
  readLinuxManagedBrowserIdentity,
} from "../linux-process-identity";
import {
  launchingAgentBrowserDaemon,
  stopLaunchingAgentBrowserDaemon,
  stopOrphanedAgentBrowserDaemons,
} from "./agent-browser-daemons";
import {
  bornInEarlierBoot,
  boundedProcessOutput,
  browserLineageUnavailable,
  processBirth,
  processRunning,
  sameExecutable,
  signalProcess,
  stopIdentifiedProcess,
  waitForProcessStop,
} from "./process-commands";
import { AgentBrowserCommandError, type OwnedManagedBrowserProcess } from "./types";
import { DAEMON_STOP_TIMEOUT_MS, PROCESS_INVENTORY_LIMITS } from "./values";

/** Reap only browser processes bound to an exact private Opengeni profile.
 * A controller restart never adopts an unfenced native process; active durable
 * sessions are rebuilt on their next causal request. */
export async function reapManagedBrowserProcesses(
  rootDirectory: string,
  preserveSession?: (sessionDirectory: string) => Promise<boolean>,
  options: { readProcessCommandLines?: () => Promise<LinuxProcessCommandLines> } = {},
): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const sessionsDirectory = join(resolve(rootDirectory), "sessions");
  let entries;
  try {
    entries = await readdir(sessionsDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // One procfs inventory serves the whole pass. Scanning every process once
  // per stale session directory made startup cost sessions x processes.
  let inventory: Promise<LinuxProcessCommandLines> | undefined;
  const processCommandLines = () =>
    (inventory ??= (options.readProcessCommandLines ?? readLinuxProcessCommandLines)());
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/iu.test(entry.name)) continue;
    const sessionDirectory = join(sessionsDirectory, entry.name);
    if (await preserveSession?.(sessionDirectory)) continue;
    await terminateManagedBrowser({
      pidFile: join(sessionDirectory, "browser.pid"),
      profileDirectory: join(sessionDirectory, "profile"),
      executablePath: null,
      discoverByProfile: true,
      processCommandLines,
    });
    await cleanupStaleChromeLaunchers(join(sessionDirectory, "chrome-launch"));
  }
}

async function cleanupStaleChromeLaunchers(directory: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (/^[0-9a-f-]{36}\.(?:sh|stderr\.fifo|stderr\.done|d|resolv\.conf)$/iu.test(name)) {
      await rm(join(directory, name), { force: true, recursive: true });
    }
  }
}

export async function terminateManagedBrowser(input: {
  pidFile: string;
  profileDirectory: string;
  executablePath: string | null;
  discoverByProfile?: boolean;
  processCommandLines?: () => Promise<LinuxProcessCommandLines>;
}): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const recordedPid = await readManagedBrowserPid(input.pidFile);
  const discovered =
    recordedPid === null &&
    process.platform === "linux" &&
    (input.executablePath !== null || input.discoverByProfile === true)
      ? await findLinuxManagedBrowserProcess(
          input.profileDirectory,
          input.executablePath,
          false,
          await input.processCommandLines?.(),
        )
      : null;
  const pid = recordedPid ?? discovered?.pid ?? null;
  if (pid === null) return;
  if (!(await processRunning(pid))) {
    await rm(input.pidFile, { force: true });
    return;
  }
  const executablePath = input.executablePath ?? discovered?.executablePath ?? null;
  const startTime = await assertManagedBrowserIdentity(
    pid,
    input.profileDirectory,
    executablePath,
    discovered?.startTime,
  );
  const daemon = await launchingAgentBrowserDaemon(pid);
  signalProcess(pid, "SIGTERM");
  if (!(await waitForProcessStop(pid, DAEMON_STOP_TIMEOUT_MS))) {
    await assertManagedBrowserIdentity(pid, input.profileDirectory, executablePath, startTime);
    signalProcess(pid, "SIGKILL");
    if (!(await waitForProcessStop(pid, DAEMON_STOP_TIMEOUT_MS))) {
      throw new AgentBrowserCommandError("process_failed", "managed browser did not terminate");
    }
  }
  await stopLaunchingAgentBrowserDaemon(daemon);
  await rm(input.pidFile, { force: true });
}

export async function assertManagedBrowserIdentity(
  pid: number,
  profileDirectory: string,
  executablePath: string | null,
  expectedStartTime?: string,
): Promise<string | undefined> {
  if (process.platform === "linux") {
    const identity =
      executablePath === null
        ? null
        : await readLinuxManagedBrowserIdentity({
            pid,
            profileDirectory,
            executablePath,
            ...(expectedStartTime !== undefined ? { expectedStartTime } : {}),
          });
    if (!identity) {
      throw new AgentBrowserCommandError(
        "process_failed",
        "managed browser PID does not identify the exact live private profile and executable",
      );
    }
    return identity.startTime;
  }
  const profileArgument = `--user-data-dir=${resolve(profileDirectory)}`;
  const command = await boundedProcessOutput("/bin/ps", [
    "-ww",
    "-p",
    String(pid),
    "-o",
    "command=",
  ]);
  if (!command.includes(profileArgument)) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "managed browser PID does not identify the exact private profile",
    );
  }
  if (executablePath && !(await sameExecutable(pid, executablePath))) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "managed browser PID does not identify the configured executable",
    );
  }
  if (!executablePath && !isRecognizedMacBrowserCommand(command)) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "managed browser PID does not identify a recognized macOS browser",
    );
  }
}

export type LinuxProcessCommandLines = ReadonlyArray<{ pid: number; commandLine: Uint8Array }>;

/** A point-in-time procfs command-line inventory used only to preselect
 * candidates; every candidate is still fully identity-checked. */
async function readLinuxProcessCommandLines(): Promise<LinuxProcessCommandLines> {
  const inventory: { pid: number; commandLine: Uint8Array }[] = [];
  for (const entry of await readdir("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[1-9][0-9]*$/u.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      inventory.push({ pid, commandLine: await readFile(`/proc/${pid}/cmdline`) });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (["EACCES", "EINVAL", "ENOENT", "EPERM", "ESRCH"].includes(code)) continue;
      throw error;
    }
  }
  return inventory;
}

/** One process inventory for a sweep over many profiles: whether any process
 * names an exact private profile, by the same command-line evidence as
 * assertManagedBrowserProfileUnused. Null where no inventory is available. */
export async function managedProfileUseInventory(): Promise<
  ((profileDirectory: string) => boolean) | null
> {
  let commandLines: Buffer[];
  if (process.platform === "linux") {
    commandLines = (await readLinuxProcessCommandLines()).map((entry) =>
      Buffer.from(entry.commandLine),
    );
  } else if (process.platform === "darwin") {
    const listing = await boundedProcessOutput(
      "/bin/ps",
      ["-axww", "-o", "command="],
      PROCESS_INVENTORY_LIMITS,
    );
    if (!listing.trim()) return null;
    commandLines = listing.split("\n").map((line) => Buffer.from(line));
  } else {
    return null;
  }
  return (profileDirectory) => {
    const profileArgument = Buffer.from(`--user-data-dir=${resolve(profileDirectory)}`);
    return commandLines.some((commandLine) => commandLine.includes(profileArgument));
  };
}

export async function findLinuxManagedBrowserProcess(
  profileDirectory: string,
  executablePath: string | null,
  requireCompleteInventory = false,
  inventory?: LinuxProcessCommandLines,
): Promise<LinuxManagedBrowserIdentity | null> {
  const matches: LinuxManagedBrowserIdentity[] = [];
  const profileArgument = Buffer.from(`--user-data-dir=${resolve(profileDirectory)}`);
  // Both the argv and the rewritten-title representations contain the exact
  // profile switch bytes, so the inventory can only exclude non-matches.
  const pids =
    inventory !== undefined && !requireCompleteInventory
      ? inventory
          .filter((entry) => Buffer.from(entry.commandLine).includes(profileArgument))
          .map((entry) => entry.pid)
      : (await readdir("/proc", { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && /^[1-9][0-9]*$/u.test(entry.name))
          .map((entry) => Number(entry.name));
  for (const pid of pids) {
    if (requireCompleteInventory) {
      try {
        // Only the command line is evidence here. The executable link of
        // another user's (or root's) process is unreadable to an unprivileged
        // agent, and it says nothing about which profile the process uses, so
        // requiring it made absence unprovable on any real Linux host.
        const commandLine = await readFile(`/proc/${pid}/cmdline`);
        // This is refusal evidence only. Even an unverified or rewritten
        // profile mention prevents a new exact-directory launch.
        if (commandLine.includes(profileArgument)) {
          throw new AgentBrowserCommandError(
            "process_failed",
            "exact directory launch absence is unproven",
          );
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (["EACCES", "EPERM"].includes(code)) {
          throw new AgentBrowserCommandError(
            "process_failed",
            "exact profile process inventory is incomplete",
          );
        }
        if (["ENOENT", "ESRCH"].includes(code)) continue;
        throw error;
      }
      continue;
    }
    const identity = await readLinuxManagedBrowserIdentity({
      pid,
      profileDirectory,
      executablePath,
    });
    if (identity) matches.push(identity);
  }
  if (matches.length > 1) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "multiple managed browsers identify the exact private profile",
    );
  }
  return matches[0] ?? null;
}

export async function readManagedBrowserPid(path: string): Promise<number | null> {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 2 || metadata.size > 16) {
    throw new AgentBrowserCommandError("process_failed", "managed browser PID file is invalid");
  }
  const raw = (await readFile(path, "utf8")).trim();
  if (!/^[1-9][0-9]{0,9}$/u.test(raw)) {
    throw new AgentBrowserCommandError("process_failed", "managed browser PID is invalid");
  }
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 2_147_483_647) {
    throw new AgentBrowserCommandError("process_failed", "managed browser PID is invalid");
  }
  return pid;
}

function isRecognizedMacBrowserCommand(command: string): boolean {
  return ["Google Chrome.app", "Google Chrome Canary.app", "Chromium.app"].some((bundle) =>
    command.includes(`/${bundle}/Contents/MacOS/`),
  );
}

/** Read-only proof shared by initial attestation, recovery and bounded cleanup.
 * Any inaccessible/ambiguous/PID-reused outcome rejects; only positive exit
 * permits a new exact-directory launch. */
export async function inspectOwnedManagedBrowserProcess(
  receipt: OwnedManagedBrowserProcess,
): Promise<"live" | "exited"> {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new AgentBrowserCommandError("process_failed", "owned browser identity is unsupported");
  }
  const profile = await lstat(receipt.profileDirectory);
  if (!profile.isDirectory() || profile.isSymbolicLink()) {
    throw new AgentBrowserCommandError("process_failed", "owned browser profile is invalid");
  }
  validateOwnedCdpEndpoint(receipt.cdpEndpoint);
  // A process recorded in an earlier boot cannot still run: after a restart its
  // PID number may belong to an unrelated process, which proves nothing about
  // the profile either way.
  if (!(await processRunning(receipt.pid)) || (await bornInEarlierBoot(receipt.birth))) {
    // Never infer absence of a successor from a missing pid alone: a complete
    // process inventory must show that nothing else runs the exact profile.
    await assertManagedBrowserProfileUnused(receipt.profileDirectory);
    return "exited";
  }
  if ((await processBirth(receipt.pid)) !== receipt.birth) {
    throw new AgentBrowserCommandError("process_failed", "owned browser PID birth changed");
  }
  await assertManagedBrowserIdentity(receipt.pid, receipt.profileDirectory, receipt.executablePath);
  const activePort = join(receipt.profileDirectory, "DevToolsActivePort");
  const metadata = await lstat(activePort);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size < 3 ||
    metadata.size > 1024
  ) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "owned browser CDP identity is unavailable",
    );
  }
  const [port, browserPath] = (await readFile(activePort, "utf8")).trim().split("\n");
  const endpoint = new URL(receipt.cdpEndpoint);
  if (port !== endpoint.port || browserPath !== endpoint.pathname) {
    throw new AgentBrowserCommandError("process_failed", "owned browser CDP identity changed");
  }
  if ((await processBirth(receipt.pid)) !== receipt.birth) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "owned browser identity changed during proof",
    );
  }
  return "live";
}

export function validateOwnedCdpEndpoint(value: string): void {
  const endpoint = new URL(value);
  if (
    endpoint.protocol !== "ws:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !/^\/devtools\/browser\/[A-Za-z0-9-]{16,128}$/u.test(endpoint.pathname)
  ) {
    throw new AgentBrowserCommandError("process_failed", "owned browser CDP endpoint is invalid");
  }
}

export async function readProfileBrowserPid(profileDirectory: string): Promise<number> {
  const path = join(profileDirectory, "SingletonLock");
  const before = await lstat(path);
  if (!before.isSymbolicLink()) throw browserLineageUnavailable();
  const value = await readlink(path);
  const match = /^[^/\u0000]{1,200}-([1-9][0-9]{0,9})$/u.exec(value);
  const pid = Number(match?.[1]);
  const after = await lstat(path);
  if (
    !Number.isSafeInteger(pid) ||
    pid < 2 ||
    pid > 2_147_483_647 ||
    before.dev !== after.dev ||
    before.ino !== after.ino
  )
    throw browserLineageUnavailable();
  return pid;
}

export async function terminateOwnedManagedBrowserProcess(
  receipt: OwnedManagedBrowserProcess,
): Promise<void> {
  if ((await inspectOwnedManagedBrowserProcess(receipt)) === "exited") return;
  signalProcess(receipt.pid, "SIGTERM");
  if (!(await waitForProcessStop(receipt.pid, DAEMON_STOP_TIMEOUT_MS))) {
    if ((await inspectOwnedManagedBrowserProcess(receipt)) !== "live") return;
    signalProcess(receipt.pid, "SIGKILL");
    if (!(await waitForProcessStop(receipt.pid, DAEMON_STOP_TIMEOUT_MS))) {
      throw new AgentBrowserCommandError("process_failed", "owned browser did not terminate");
    }
  }
}

/** Stop whatever browser an explicitly ended session left running after its
 * controller lost track of it, so the session's private profile can be
 * removed. The recorded process is signalled only while its PID birth and
 * exact profile still identify it, so a reused PID is never touched. On Linux
 * any other browser still running that exact private profile is found the
 * same way and stopped too. */
export async function stopEndedManagedBrowserProcess(
  profileDirectory: string,
  recorded: OwnedManagedBrowserProcess | null,
): Promise<void> {
  if (recorded && (await processRunning(recorded.pid))) {
    let birth: string | null = null;
    try {
      birth = await processBirth(recorded.pid);
    } catch {
      birth = null;
    }
    if (birth === recorded.birth) {
      await assertManagedBrowserIdentity(
        recorded.pid,
        recorded.profileDirectory,
        recorded.executablePath,
      );
      const daemon = await launchingAgentBrowserDaemon(recorded.pid);
      await stopIdentifiedProcess(recorded.pid);
      await stopLaunchingAgentBrowserDaemon(daemon);
    }
  }
  if (process.platform === "linux") {
    let stopped = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const survivor = await findLinuxManagedBrowserProcess(profileDirectory, null);
      if (!survivor) {
        stopped = true;
        break;
      }
      const daemon = await launchingAgentBrowserDaemon(survivor.pid);
      await stopIdentifiedProcess(survivor.pid);
      await stopLaunchingAgentBrowserDaemon(daemon);
    }
    if (!stopped)
      throw new AgentBrowserCommandError(
        "process_failed",
        "a browser kept running the ended session's private profile",
      );
  }
  // A browser that had already exited leaves its launching daemon behind
  // with no parent to find it through; find it by the profile it serves.
  // The end itself never depends on this: the browser is already stopped.
  await stopOrphanedAgentBrowserDaemons(profileDirectory).catch(() => undefined);
}

/** Read-only proof that no process is running a browser on this exact private
 * profile, with the same standard as an exact-directory relaunch: a complete
 * process inventory on Linux and macOS; elsewhere absence is unproven and
 * refused. */
export async function assertManagedBrowserProfileUnused(profileDirectory: string): Promise<void> {
  if (process.platform === "linux") {
    if (await findLinuxManagedBrowserProcess(profileDirectory, null, true)) {
      throw new AgentBrowserCommandError(
        "process_failed",
        "another process owns the exact profile",
      );
    }
    return;
  }
  if (process.platform === "darwin") {
    await assertNoDarwinProcessNamesProfile(profileDirectory);
    return;
  }
  throw new AgentBrowserCommandError("process_failed", "exact profile absence is unproven");
}

/** The macOS counterpart of the Linux procfs inventory: one listing of every
 * process with its full command line. Any mention of the exact profile switch
 * refuses, as on Linux. A process whose arguments the system withholds is
 * shown as "(name)"; that happens only for another user's process, which
 * cannot open a profile that is private to this user, so it is accepted only
 * while the profile is owned by this user and closed to everyone else. */
async function assertNoDarwinProcessNamesProfile(profileDirectory: string): Promise<void> {
  const profile = resolve(profileDirectory);
  const listing = await boundedProcessOutput(
    "/bin/ps",
    ["-axww", "-o", "pid=,uid=,command="],
    PROCESS_INVENTORY_LIMITS,
  );
  if (!listing.trim()) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "exact profile process inventory is incomplete",
    );
  }
  const profileArgument = `--user-data-dir=${profile}`;
  const uid = process.getuid?.();
  let withheld = false;
  for (const line of listing.split("\n")) {
    const match = /^\s*([0-9]+)\s+([0-9]+)\s(.*)$/u.exec(line);
    if (!match) continue;
    const command = match[3]!.trim();
    if (command.includes(profileArgument)) {
      throw new AgentBrowserCommandError(
        "process_failed",
        "exact directory launch absence is unproven",
      );
    }
    if (/^\(.*\)$/u.test(command) && Number(match[2]) !== uid) withheld = true;
  }
  if (!withheld) return;
  const metadata = await lstat(profile);
  if (metadata.uid !== uid || (metadata.mode & 0o077) !== 0) {
    throw new AgentBrowserCommandError(
      "process_failed",
      "exact profile process inventory is incomplete",
    );
  }
}
