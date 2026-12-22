import { spawn } from "node:child_process";
import { chmod, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { detachedBrowserRecordPath } from "./detached-browsers";
import {
  BROWSER_LEASE_TTL_MS,
  type ProcessLeaseHold,
  browserLeasePath,
  holdProcessLease,
  startProcessGuard,
} from "./process-lease";
import {
  type LaunchingAgentBrowserDaemon,
  launchingAgentBrowserDaemon,
  stopLaunchingAgentBrowserDaemon,
  stopOrphanedAgentBrowserDaemons,
} from "./runner/agent-browser-daemons";
import {
  type LinuxBrowserScope,
  collectBrowserIntoScope,
  managedBrowserLaunch,
} from "./runner/browser-scope";
import { managedChromeArguments } from "./runner/chrome-arguments";
import {
  type ManagedBrowserDisplay,
  chromeSandboxUnavailable,
  defaultChromeExecutable,
  managedBrowserDisplay,
  readDevToolsEndpoint,
  sharedMemoryTooSmall,
  stopLaunchedBrowser,
  stopLaunchedProcessGroup,
  waitForFile,
  windowedBrowser,
} from "./runner/chrome-launch";
import { boundedDriverMessage, boundedTimeout, launchEnvironment } from "./runner/environment";
import {
  assertManagedBrowserIdentity,
  findLinuxManagedBrowserProcess,
  inspectOwnedManagedBrowserProcess,
  readManagedBrowserPid,
  readProfileBrowserPid,
  terminateManagedBrowser,
  terminateOwnedManagedBrowserProcess,
} from "./runner/managed-processes";
import {
  browserLineageUnavailable,
  processBirth,
  processExecutablePath,
  processRunning,
} from "./runner/process-commands";
import {
  type PrivateProxyAuthority,
  privateProxyAuthority,
  supportedTimezone,
} from "./runner/proxy-authority";
import {
  AgentBrowserCommandError,
  type AgentBrowserRunOptions,
  type BrowserExit,
  type LaunchedBrowser,
  type ManagedBrowserProxyCredentials,
  type ManagedBrowserRunnerOptions,
  type OwnedManagedBrowserProcess,
} from "./runner/types";
import type { ManagedBrowserLaunch } from "./runner/values";

export { reapOrphanedAgentBrowserDaemons } from "./runner/agent-browser-daemons";
export { browserScopeEntry, type LinuxUserScopeLauncher } from "./runner/browser-scope";
export * from "./runner/chrome-arguments";
export { type ManagedBrowserDisplay, managedBrowserDisplay } from "./runner/chrome-launch";
export { type MacosDisplayGeometry, parseMacosDisplayGeometry } from "./runner/display";
export {
  reapManagedBrowserProcesses,
  type LinuxProcessCommandLines,
  managedProfileUseInventory,
  inspectOwnedManagedBrowserProcess,
  validateOwnedCdpEndpoint,
  stopEndedManagedBrowserProcess,
  assertManagedBrowserProfileUnused,
} from "./runner/managed-processes";
export {
  AgentBrowserCommandError,
  type AgentBrowserRunOptions,
  type AgentBrowserJsonCommand,
  type ManagedBrowserRunnerOptions,
  type OwnedManagedBrowserProcess,
  type BrowserProfileCryptoPolicy,
  browserProfileCryptoPolicy,
  type ManagedBrowserProxyCredentials,
} from "./runner/types";

/** How often a launch checks for Chrome's DevToolsActivePort. */
const DEVTOOLS_PORT_POLL_MS = 20;

/** The Chrome stderr tail quoted when a launch fails. */
const LAUNCH_FAILURE_STDERR_BYTES = 2 * 1024;

/** How long a failed launch waits for the stderr drain to finish writing its
 * log. The drain writes only once Chrome's stderr closes, which a loaded
 * machine can schedule after this controller has already seen Chrome exit. */
const LAUNCH_FAILURE_STDERR_DRAIN_MS = 2_000;

/**
 * Launches and owns one managed Chrome. Chrome runs detached, so it outlives a
 * controller restart and the next controller can adopt it from its receipt.
 *
 * The controller is the browser's only CDP client. Pages can tell when any
 * client enables the Runtime domain on them (anti-bot scripts log a crafted
 * object and watch for the inspector reading it), so no launcher or helper may
 * keep sessions attached to its pages.
 */
export class ManagedBrowserRunner {
  /** Set when this managed browser shares the machine's network because
   * isolating it is unavailable here; shown once to the agent at launch. */
  readonly networkNotice: string | null;
  /** How a headed browser shows on the machine: in a native window, or
   * offscreen with none. Null for a headless browser. It follows the same
   * decision as the launch arguments, so it never claims a window Chrome was
   * not given. */
  readonly display: ManagedBrowserDisplay | null;
  readonly proxyCredentials: ManagedBrowserProxyCredentials | null;
  private readonly profileDirectory: string;
  private readonly workingDirectory: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly launchExecutable: string | null;
  private readonly launchArguments: readonly string[];
  private readonly browserPidFile: string;
  /** The macOS background launcher records Chrome's PID itself. */
  private readonly launcherRecordsBrowserPid: boolean;
  /** The browser binary the managed PID runs; refined to the exec'd binary
   * once a Linux launch through a wrapper script has started. */
  private managedBrowserExecutable: string | null;
  private readonly chromeStderrDrainPaths: readonly string[];
  private readonly chromeStderrLog: string | null;
  /** Created by the stderr drain once it has written chromeStderrLog. */
  private readonly chromeStderrDone: string | null;
  private readonly browserScope: LinuxBrowserScope | null;
  /** The launch wrapper starts the browser's lease guard itself. */
  private readonly wrapperGuardsBrowser: boolean;
  private readonly leasePath: string;
  private leaseHold: ProcessLeaseHold | null = null;
  private readonly recoveredProcess: OwnedManagedBrowserProcess | null;
  /** The launcher daemon of a browser an earlier release started, if it
   * still runs; it does not exit with its browser and is stopped with it. */
  private legacyLauncher: LaunchingAgentBrowserDaemon | null = null;
  private recoveredBrowserClosed = false;
  private launched: LaunchedBrowser | null = null;
  private launching: Promise<LaunchedBrowser> | null = null;

  private constructor(
    options: ManagedBrowserRunnerOptions,
    proxy: PrivateProxyAuthority | null,
    launch: {
      executable: string | null;
      browserLaunch: ManagedBrowserLaunch | undefined;
      sandboxUnavailable: boolean;
      smallSharedMemory: boolean;
    } | null,
  ) {
    this.profileDirectory = resolve(options.profileDirectory);
    this.workingDirectory = resolve(options.workingDirectory ?? process.cwd());
    this.browserPidFile = join(this.profileDirectory, "..", "browser.pid");
    this.leasePath = browserLeasePath(dirname(this.profileDirectory));
    // Only a live browser is reattached; an exited one is launched afresh.
    this.recoveredProcess = launch === null ? (options.recoverOwnedProcess ?? null) : null;
    this.proxyCredentials =
      proxy?.username != null && proxy.password != null
        ? { username: proxy.username, password: proxy.password }
        : null;
    const browserLaunch = launch?.browserLaunch;
    this.launchExecutable = launch?.executable ?? null;
    this.launcherRecordsBrowserPid = browserLaunch?.backgroundBrowserExecutable !== undefined;
    this.environment = launchEnvironment(options, browserLaunch, this.browserPidFile);
    this.launchArguments = managedChromeArguments({
      platform: process.platform,
      windowed: windowedBrowser(options),
      profileDirectory: this.profileDirectory,
      proxyServer: proxy?.server ?? null,
      additional: options.launchArguments ?? [],
      sandboxUnavailable: launch?.sandboxUnavailable ?? false,
      smallSharedMemory: launch?.smallSharedMemory ?? false,
    });
    this.managedBrowserExecutable =
      browserLaunch?.backgroundBrowserExecutable ??
      (browserLaunch && "actualExecutablePath" in browserLaunch
        ? (browserLaunch.actualExecutablePath ?? null)
        : (launch?.executable ?? options.browserExecutablePath ?? null));
    this.chromeStderrDrainPaths = browserLaunch?.cleanupPaths ?? [];
    this.chromeStderrLog = browserLaunch?.stderrLog ?? null;
    this.chromeStderrDone = browserLaunch?.stderrDone ?? null;
    this.browserScope = browserLaunch?.scope ?? null;
    this.wrapperGuardsBrowser = browserLaunch?.guarded === true;
    this.networkNotice = browserLaunch?.networkNotice ?? null;
    this.display = managedBrowserDisplay(options);
  }

  static async create(options: ManagedBrowserRunnerOptions): Promise<ManagedBrowserRunner> {
    const proxy = options.proxyUrl ? privateProxyAuthority(options.proxyUrl) : null;
    if (options.timezone) supportedTimezone(options.timezone);
    if (options.recoverOwnedProcess) {
      const state = await inspectOwnedManagedBrowserProcess(options.recoverOwnedProcess);
      if (state === "live") {
        const runner = new ManagedBrowserRunner(options, proxy, null);
        runner.legacyLauncher = await launchingAgentBrowserDaemon(options.recoverOwnedProcess.pid);
        // This controller now holds the browser: renew its lease.
        runner.leaseHold = await holdProcessLease(runner.leasePath, BROWSER_LEASE_TTL_MS);
        return runner;
      }
      // A positively exited process permits a new launch only in this exact
      // directory. No missing-memory/PID-file inference or pre-launch kill.
      if (state !== "exited" || options.allowOwnedProcessLaunch !== true)
        throw new AgentBrowserCommandError("process_failed", "owned browser outcome is unknown");
      // A browser an earlier release launched leaves its launcher daemon
      // running after the browser is gone; stop the one for this profile.
      await stopOrphanedAgentBrowserDaemons(options.profileDirectory);
    }
    await mkdir(options.profileDirectory, { recursive: true, mode: 0o700 });
    await chmod(options.profileDirectory, 0o700);
    const [browserLaunch, sandboxUnavailable, smallSharedMemory] = await Promise.all([
      managedBrowserLaunch(options),
      chromeSandboxUnavailable(),
      sharedMemoryTooSmall(),
    ]);
    const executable =
      browserLaunch?.executablePath ??
      (options.browserExecutablePath
        ? resolve(options.browserExecutablePath)
        : ((await defaultChromeExecutable()) ?? null));
    if (browserLaunch?.backgroundBrowserExecutable && !options.recoverOwnedProcess) {
      await terminateManagedBrowser({
        pidFile: join(resolve(options.profileDirectory), "..", "browser.pid"),
        profileDirectory: resolve(options.profileDirectory),
        executablePath: browserLaunch.backgroundBrowserExecutable,
      });
    }
    return new ManagedBrowserRunner(options, proxy, {
      executable,
      browserLaunch,
      sandboxUnavailable,
      smallSharedMemory,
    });
  }

  /** `get cdp-url` launches the browser when it is not running and returns its
   * private CDP endpoint; `close` waits for a browser asked to close over CDP
   * to exit. */
  async run<T = unknown>(
    args: readonly string[],
    options: AgentBrowserRunOptions = {},
  ): Promise<T> {
    if (args.length === 2 && args[0] === "get" && args[1] === "cdp-url") {
      if (this.recoveredProcess) {
        if ((await inspectOwnedManagedBrowserProcess(this.recoveredProcess)) !== "live") {
          throw new AgentBrowserCommandError("process_failed", "owned browser is unavailable");
        }
        return { cdpUrl: this.recoveredProcess.cdpEndpoint } as T;
      }
      return { cdpUrl: (await this.ensureLaunched(options)).cdpUrl } as T;
    }
    if (args.length === 1 && args[0] === "close") {
      if (!this.recoveredProcess) await this.awaitBrowserExit(options);
      return {} as T;
    }
    throw new AgentBrowserCommandError(
      "driver_rejected",
      "managed browser accepts only its CDP transport",
    );
  }

  async terminate(): Promise<void> {
    try {
      await this.stopBrowser();
    } finally {
      // Nothing holds the browser any more; a browser that is somehow still
      // running is stopped by its guard once the last renewal lapses.
      this.leaseHold?.release();
      this.leaseHold = null;
    }
  }

  private async stopBrowser(): Promise<void> {
    if (this.recoveredProcess) {
      if (!this.recoveredBrowserClosed) {
        await terminateOwnedManagedBrowserProcess(this.recoveredProcess);
        // Preserve a proved stop for the same cleanup retry; a missing macOS
        // PID still cannot authorize a fresh exact-directory launch.
        this.recoveredBrowserClosed = true;
      }
      await stopLaunchingAgentBrowserDaemon(this.legacyLauncher);
      await this.cleanupChromeStderrDrain();
      return;
    }
    if (this.launched && !this.launcherRecordsBrowserPid) {
      // The browser is this runner's own unreaped child, so its PID cannot
      // name another process; stop it directly rather than re-proving its
      // profile lock, which Chrome already removes while it exits.
      await stopLaunchedBrowser(this.launched);
      await rm(this.browserPidFile, { force: true });
    } else if (process.platform === "linux" || process.platform === "darwin") {
      await terminateManagedBrowser({
        pidFile: this.browserPidFile,
        profileDirectory: this.profileDirectory,
        executablePath: this.managedBrowserExecutable,
        discoverByProfile: this.chromeStderrDrainPaths.length > 0,
      });
    }
    await this.cleanupChromeStderrDrain();
  }

  async ownedProcessIdentity(
    cdpEndpoint: string,
    cdpBrowserPid?: number,
  ): Promise<OwnedManagedBrowserProcess | null> {
    if (this.recoveredProcess) {
      return (await inspectOwnedManagedBrowserProcess(this.recoveredProcess)) === "live"
        ? this.recoveredProcess
        : null;
    }
    if (process.platform !== "linux" && process.platform !== "darwin") return null;
    const recordedPid = await readManagedBrowserPid(this.browserPidFile);
    const discovered =
      recordedPid === null && process.platform === "linux"
        ? await findLinuxManagedBrowserProcess(this.profileDirectory, this.managedBrowserExecutable)
        : null;
    const pid = recordedPid ?? discovered?.pid;
    if (!pid || !(await processRunning(pid))) return null;
    if (cdpBrowserPid !== undefined && cdpBrowserPid !== pid) throw browserLineageUnavailable();
    // A browser this runner spawned is identified by its own PID; Chrome's
    // profile lock must name the same process.
    const launchedHere =
      this.launched !== null && this.launched.exited === null && this.launched.pid === pid;
    const executablePath =
      this.managedBrowserExecutable ??
      discovered?.executablePath ??
      (launchedHere ? await processExecutablePath(pid) : null);
    if (!executablePath) return null;
    await assertManagedBrowserIdentity(pid, this.profileDirectory, executablePath);
    const receipt = {
      pid,
      birth: await processBirth(pid),
      executablePath: await realpath(executablePath),
      profileDirectory: this.profileDirectory,
      cdpEndpoint,
    };
    if ((await inspectOwnedManagedBrowserProcess(receipt)) !== "live") return null;
    if (launchedHere && (await readProfileBrowserPid(this.profileDirectory)) !== pid)
      throw browserLineageUnavailable();
    if (this.browserScope) await collectBrowserIntoScope(this.browserScope, pid);
    return receipt;
  }

  get reattachedOwnedProcess(): OwnedManagedBrowserProcess | null {
    return this.recoveredProcess;
  }

  private async ensureLaunched(options: AgentBrowserRunOptions): Promise<LaunchedBrowser> {
    if (this.launched && this.launched.exited === null) return this.launched;
    this.launching ??= this.launch(options).finally(() => {
      this.launching = null;
    });
    return await this.launching;
  }

  private async launch(options: AgentBrowserRunOptions): Promise<LaunchedBrowser> {
    const timeoutMs = boundedTimeout(options.timeoutMs);
    if (options.signal?.aborted) {
      throw new AgentBrowserCommandError("aborted", "browser launch was aborted");
    }
    if (!this.launchExecutable) {
      throw new AgentBrowserCommandError(
        "driver_rejected",
        "no browser executable is installed",
        "Chrome not found. Install Google Chrome or Chromium on this machine.",
      );
    }
    const activePort = join(this.profileDirectory, "DevToolsActivePort");
    // A port file left by an earlier run names a browser that is gone.
    await rm(activePort, { force: true });
    // So is an earlier launch's finished stderr drain.
    if (this.chromeStderrDone) await rm(this.chromeStderrDone, { force: true });
    // Held from before the browser exists, so its guard never sees it unheld.
    this.leaseHold ??= await holdProcessLease(this.leasePath, BROWSER_LEASE_TTL_MS, {
      starting: true,
    });
    try {
      return await this.spawnBrowser(this.launchExecutable, options, activePort, timeoutMs);
    } catch (error) {
      this.leaseHold?.release();
      this.leaseHold = null;
      throw error;
    }
  }

  private async spawnBrowser(
    executable: string,
    options: AgentBrowserRunOptions,
    activePort: string,
    timeoutMs: number,
  ): Promise<LaunchedBrowser> {
    const child = spawn(executable, this.launchArguments, {
      cwd: this.workingDirectory,
      env: this.environment,
      // Chrome leads its own process group and session, so stopping this
      // controller's group leaves it running for the next controller.
      // Windows never hands a browser to another controller: there Chrome
      // stays in the job that ends every child when this controller exits.
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: true,
    });
    const exit = new Promise<BrowserExit>((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal, error: null }));
      child.once("error", (error) =>
        resolveExit({
          code: null,
          signal: null,
          error: (error as NodeJS.ErrnoException).code ?? "spawn_failed",
        }),
      );
    });
    child.unref();
    const launched: LaunchedBrowser = { pid: child.pid ?? 0, cdpUrl: "", exit, exited: null };
    void exit.then((value) => {
      launched.exited = value;
    });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (launched.exited) throw await this.launchFailure(launched.exited);
      const endpoint = await readDevToolsEndpoint(activePort);
      if (endpoint) {
        launched.cdpUrl = endpoint;
        break;
      }
      if (options.signal?.aborted || Date.now() >= deadline) {
        stopLaunchedProcessGroup(child.pid);
        throw options.signal?.aborted
          ? new AgentBrowserCommandError("aborted", "browser launch was aborted")
          : new AgentBrowserCommandError(
              "timeout",
              "browser launch timed out",
              "Chrome did not start its DevTools endpoint in time.",
            );
      }
      await Promise.race([new Promise((done) => setTimeout(done, DEVTOOLS_PORT_POLL_MS)), exit]);
    }
    if (!this.launcherRecordsBrowserPid && launched.pid > 0) {
      // A configured wrapper script (for example a distribution launcher)
      // execs the real browser in place; identify the PID by that binary.
      if (process.platform === "linux") {
        this.managedBrowserExecutable = await processExecutablePath(launched.pid);
      }
      await writeFile(this.browserPidFile, `${launched.pid}\n`, { mode: 0o600 });
    }
    if (!this.wrapperGuardsBrowser && launched.pid > 0) {
      // Launched without the wrapper (a windowed macOS browser): guard the
      // browser, and the background launcher that keeps it, from here.
      const browserPid = this.launcherRecordsBrowserPid
        ? await this.launcherRecordedBrowserPid()
        : null;
      await startProcessGuard({
        leasePath: this.leasePath,
        recordPath: detachedBrowserRecordPath(dirname(this.profileDirectory)),
        pids: browserPid === null ? [launched.pid] : [launched.pid, browserPid],
      });
    }
    this.launched = launched;
    return launched;
  }

  /** The background launcher records the browser's PID as soon as
   * LaunchServices reports it, normally before the DevTools endpoint exists.
   * Best effort: without it the guard still watches the launcher. */
  private async launcherRecordedBrowserPid(): Promise<number | null> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      // A file read while the launcher writes it may not be valid yet.
      const pid = await readManagedBrowserPid(this.browserPidFile).catch(() => null);
      if (pid !== null) return pid;
      if (Date.now() >= deadline) return null;
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  private async awaitBrowserExit(options: AgentBrowserRunOptions): Promise<void> {
    const launched = this.launched;
    if (!launched || launched.exited) return;
    const timeoutMs = boundedTimeout(options.timeoutMs);
    const exited = await Promise.race([
      launched.exit.then(() => true),
      new Promise<false>((done) => setTimeout(() => done(false), timeoutMs).unref?.()),
    ]);
    if (!exited) {
      throw new AgentBrowserCommandError("timeout", "managed browser did not close in time");
    }
  }

  private async launchFailure(exit: BrowserExit): Promise<AgentBrowserCommandError> {
    if (exit.error === "ENOENT") {
      return new AgentBrowserCommandError(
        "driver_rejected",
        "browser executable is missing",
        `Chrome not found at ${this.launchExecutable}.`,
      );
    }
    const status = exit.error ?? exit.signal ?? String(exit.code);
    if (this.chromeStderrDone)
      await waitForFile(this.chromeStderrDone, LAUNCH_FAILURE_STDERR_DRAIN_MS);
    const stderr = this.chromeStderrLog ? await fileTail(this.chromeStderrLog) : "";
    return new AgentBrowserCommandError(
      "driver_rejected",
      "browser exited during launch",
      boundedDriverMessage(
        `Chrome exited early (${status}) without writing DevToolsActivePort${stderr ? `. Chrome stderr: ${stderr}` : ""}`,
      ),
    );
  }

  private async cleanupChromeStderrDrain(): Promise<void> {
    await Promise.all(
      this.chromeStderrDrainPaths.map(
        async (path) => await rm(path, { force: true, recursive: true }),
      ),
    );
  }
}

async function fileTail(path: string): Promise<string> {
  let file;
  try {
    file = await open(path, "r");
  } catch {
    return "";
  }
  try {
    const { size } = await file.stat();
    const length = Math.min(size, LAUNCH_FAILURE_STDERR_BYTES);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    return buffer.toString("utf8").trim();
  } finally {
    await file.close();
  }
}
