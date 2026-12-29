import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  BROWSER_SHARED_NETWORK_NOTICE,
  type BrowserNetworkIsolationTools,
  browserNetworkIsolationScript,
  freeLoopbackPort,
  hostNamespaceResolvConf,
  isolatedChromeLaunch,
  linuxBrowserNetworkIsolation,
} from "../browser-network-isolation";
import { detachedBrowserRecordPath } from "../detached-browsers";
import { browserLeasePath, processGuardCommand, processGuardTools } from "../process-lease";
import {
  MANAGED_CHROME_DISABLED_FEATURES_ARGUMENT,
  linuxHeadlessChromeArguments,
  macosOffscreenChromeArguments,
} from "./chrome-arguments";
import { windowedBrowser } from "./chrome-launch";
import {
  MACOS_BROWSER_EXECUTABLES,
  firstExecutable,
  firstExecutableInPath,
  isScriptExecutable,
  linuxChromeExecutable,
  runProcess,
  shellQuote,
} from "./executables";
import { processInScope, processSucceeds } from "./process-commands";
import type { ManagedBrowserRunnerOptions } from "./types";
import type { ManagedBrowserLaunch } from "./values";

const CHROME_STDERR_DIAGNOSTIC_BYTES = 64 * 1024;

/** One transient systemd user scope per managed Linux browser launch. All
 * scopes share one slice that sets no resource limits; it only keeps browsers
 * out of the agent service, so stopping or replacing the agent never takes
 * running browsers with it, and makes their usage visible per browser. */
export type LinuxBrowserScope = { unit: string; busctl: string };

const BROWSER_SCOPE_SLICE = "opengeni-browsers.slice";

const BROWSER_SCOPE_MARKER = "OPENGENI_BROWSER_SCOPE";

const SYSTEMD_PROBE_TIMEOUT_MS = 2_000;

const SCOPE_BUS_VARIABLES = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const;

/** Shell prologue that re-executes the wrapper inside the browser's transient
 * scope. `systemd-run` talks to the user manager over the probed bus; the
 * launch's own bus variables (a linked computer session's private desktop bus,
 * for example) are carried across the re-exec and restored for Chrome. */
export function browserScopeEntry(
  launcher: LinuxUserScopeLauncher,
  unit: string,
  wrapper: string,
): string {
  const saved = SCOPE_BUS_VARIABLES.map(
    (name) =>
      `${BROWSER_SCOPE_MARKER}_${name}="\${${name}-}" ${BROWSER_SCOPE_MARKER}_${name}_SET="\${${name}+1}"`,
  ).join(" ");
  const manager = SCOPE_BUS_VARIABLES.flatMap((name) => {
    const value = launcher.managerEnvironment[name];
    return value === undefined ? [] : [`${name}=${shellQuote(value)}`];
  }).join(" ");
  const restore = SCOPE_BUS_VARIABLES.map(
    (name) =>
      `if [ -n "\${${BROWSER_SCOPE_MARKER}_${name}_SET:-}" ]; then ${name}="\${${BROWSER_SCOPE_MARKER}_${name}}"; export ${name}; else unset ${name}; fi\nunset ${BROWSER_SCOPE_MARKER}_${name} ${BROWSER_SCOPE_MARKER}_${name}_SET\n`,
  ).join("");
  return `if [ "\${${BROWSER_SCOPE_MARKER}:-}" != ${shellQuote(unit)} ]; then\n  ${saved} ${BROWSER_SCOPE_MARKER}=${shellQuote(unit)} ${manager} exec ${shellQuote(launcher.systemdRun)} --user --scope --quiet --collect --property=Delegate=yes --slice=${BROWSER_SCOPE_SLICE} --unit=${shellQuote(unit)} -- ${shellQuote(wrapper)} "$@"\nfi\nunset ${BROWSER_SCOPE_MARKER}\n${restore}`;
}

export async function managedBrowserLaunch(
  options: ManagedBrowserRunnerOptions,
): Promise<ManagedBrowserLaunch | undefined> {
  const configured = options.browserExecutablePath
    ? resolve(options.browserExecutablePath)
    : undefined;
  if (process.platform === "linux") {
    const executable = configured ?? (await linuxChromeExecutable());
    if (executable) {
      const [scopeLauncher, isolation, fixedArguments] = await Promise.all([
        options.systemdScope === false ? null : linuxUserScopeLauncher(),
        options.networkIsolation === false ? null : linuxBrowserNetworkIsolation(),
        windowedBrowser(options) ? [] : linuxHeadlessChromeArguments(executable),
      ]);
      const launch = await chromeStderrDrainWrapper(
        options.profileDirectory,
        executable,
        scopeLauncher,
        fixedArguments,
        isolation?.kind === "isolated" ? isolation.tools : null,
      );
      return isolation?.kind === "unavailable"
        ? { ...launch, networkNotice: BROWSER_SHARED_NETWORK_NOTICE }
        : launch;
    }
  }
  // Offscreen and headless are the same new-headless Chrome on macOS; both
  // present the host display and an ordinary User-Agent.
  if (process.platform === "darwin" && !windowedBrowser(options)) {
    const executable = configured ?? (await firstExecutable(MACOS_BROWSER_EXECUTABLES));
    if (!executable) return undefined;
    return await chromeStderrDrainWrapper(
      options.profileDirectory,
      executable,
      null,
      await macosOffscreenChromeArguments(executable),
    );
  }
  if (process.platform !== "darwin" || !options.headed) {
    return configured ? { executablePath: configured } : undefined;
  }

  const executable = configured ?? (await firstExecutable(MACOS_BROWSER_EXECUTABLES));
  if (!executable) return undefined;
  const helper = options.browserLaunchHelperPath
    ? resolve(options.browserLaunchHelperPath)
    : process.env.OPENGENI_BROWSERD_COMPUTER_NATIVE_BINARY
      ? resolve(process.env.OPENGENI_BROWSERD_COMPUTER_NATIVE_BINARY)
      : undefined;
  if (!helper) return { executablePath: executable };
  await access(helper, constants.X_OK);
  // The packaged helper stays alive for Chrome's full lifetime while using a
  // non-activating LaunchServices launch, records Chrome's PID, and keeps the
  // window capturable. Chrome still writes DevToolsActivePort to its profile.
  return {
    executablePath: helper,
    backgroundBrowserExecutable: executable,
  };
}

/** A launch wrapper that keeps Chrome's PID/process group unchanged with shell
 * exec, while a private reader consumes Chrome's stderr and retains only the
 * last bounded diagnostic bytes (quoted when a launch fails).
 *
 * Fixed Chrome arguments are added here too, and so is the managed browser's
 * complete disabled-feature list, last.
 *
 * With a reachable systemd user manager the wrapper first re-executes itself
 * through `systemd-run --scope`, which execs in place: the PID the controller
 * spawned stays Chrome's PID, and the stderr reader plus every Chrome child
 * start inside the browser's own scope.
 *
 * Where the machine supports it, the wrapper then moves Chrome into its own
 * network namespace (see browser-network-isolation.ts), again in place. */
async function chromeStderrDrainWrapper(
  profileDirectory: string,
  executable: string,
  scopeLauncher: LinuxUserScopeLauncher | null,
  fixedArguments: readonly string[] = [],
  isolation: BrowserNetworkIsolationTools | null = null,
): Promise<ManagedBrowserLaunch> {
  await access(executable, constants.X_OK);
  const actualExecutablePath = (await isScriptExecutable(executable)) ? null : executable;
  const mkfifo =
    (await firstExecutableInPath(["mkfifo"])) ??
    (await firstExecutable(["/usr/bin/mkfifo", "/bin/mkfifo"]));
  // Some distributions provide GNU tail separately from a generic implementation
  // whose byte cap is incorrect for pipes/FIFOs (for example uutils 0.8.0).
  const tail =
    (await firstExecutableInPath(["gnutail", "tail"])) ??
    (await firstExecutable(["/usr/bin/tail", "/bin/tail"]));
  if (!mkfifo || !tail) throw new Error("managed Chrome requires mkfifo and tail");
  const directory = join(dirname(resolve(profileDirectory)), "chrome-launch");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const id = randomUUID();
  const fifo = join(directory, `${id}.stderr.fifo`);
  const log = join(directory, "chrome-stderr.log");
  const done = join(directory, `${id}.stderr.done`);
  const wrapper = join(directory, `${id}.sh`);
  const scope = scopeLauncher
    ? { unit: `opengeni-browser-${id}.scope`, busctl: scopeLauncher.busctl }
    : null;
  const scopeEntry =
    scope && scopeLauncher ? browserScopeEntry(scopeLauncher, scope.unit, wrapper) : "";
  const fixed = fixedArguments.map((argument) => ` ${shellQuote(argument)}`).join("");
  const trailing = ` ${shellQuote(MANAGED_CHROME_DISABLED_FEATURES_ARGUMENT)}`;
  const state = join(directory, `${id}.d`);
  const resolvOverride = join(directory, `${id}.resolv.conf`);
  const cleanupPaths = isolation
    ? [wrapper, fifo, done, state, resolvOverride]
    : [wrapper, fifo, done];
  // Started once the wrapper runs in the browser's scope, before it execs
  // Chrome in place, so the guard watches Chrome's PID ($$). The subshell
  // leaves it outside Chrome's process tree but in its group and scope.
  const guardTools = await processGuardTools();
  const guard = guardTools
    ? `( ${processGuardCommand(guardTools, {
        leasePath: browserLeasePath(dirname(resolve(profileDirectory))),
        recordPath: detachedBrowserRecordPath(dirname(resolve(profileDirectory))),
        pids: [],
      })
        .map(shellQuote)
        .join(" ")} "$$" </dev/null >/dev/null 2>&1 & )\n`
    : "";
  const prologue = `${scopeEntry}${guard}`;
  try {
    await runProcess(mkfifo, ["-m", "600", fifo]);
    // tail writes the log only once Chrome's stderr closes; the done marker
    // tells a failed launch when the log is complete.
    let script = `#!/bin/sh\numask 077\n${prologue}{ ${shellQuote(tail)} -c ${CHROME_STDERR_DIAGNOSTIC_BYTES} ${shellQuote(fifo)} > ${shellQuote(log)} 2>/dev/null; : > ${shellQuote(done)}; } &\nexec ${shellQuote(executable)}${fixed} "$@"${trailing} 2>${shellQuote(fifo)}\n`;
    if (isolation) {
      await mkdir(state, { mode: 0o700 });
      const resolv = await hostNamespaceResolvConf();
      if (resolv !== null) await writeFile(resolvOverride, resolv, { mode: 0o600, flag: "wx" });
      const cdpPort = await freeLoopbackPort();
      script = browserNetworkIsolationScript({
        tools: isolation,
        wrapper,
        stateDirectory: state,
        cdpPort,
        resolvOverride: resolv === null ? null : resolvOverride,
        prologue,
        launch: isolatedChromeLaunch({
          tools: isolation,
          cdpPort,
          executable,
          fixedArguments,
          trailingArguments: [MANAGED_CHROME_DISABLED_FEATURES_ARGUMENT],
          stderrFifo: fifo,
          stderrLog: log,
          stderrDone: done,
          tail,
          stderrBytes: CHROME_STDERR_DIAGNOSTIC_BYTES,
        }),
      });
    }
    await writeFile(wrapper, script, { mode: 0o700, flag: "wx" });
    await chmod(wrapper, 0o700);
    return {
      executablePath: wrapper,
      actualExecutablePath,
      cleanupPaths,
      stderrLog: log,
      stderrDone: done,
      scope,
      guarded: guard !== "",
    };
  } catch (error) {
    await Promise.allSettled(
      cleanupPaths.map(async (path) => await rm(path, { force: true, recursive: true })),
    );
    throw error;
  }
}

/** `managerEnvironment` is the bus environment the probe reached the user
 * manager with. A browser linked to a computer session launches with that
 * desktop's private D-Bus and runtime directory, where no systemd manager
 * answers, so the scope request always uses the probed manager instead. */
export type LinuxUserScopeLauncher = {
  systemdRun: string;
  busctl: string;
  managerEnvironment: { DBUS_SESSION_BUS_ADDRESS: string; XDG_RUNTIME_DIR?: string };
};

/** A transient scope is used only when this process can create one. The probe
 * performs exactly the launch's own operation (a throwaway `systemd-run
 * --scope`), because a reachable manager is not enough: from another PID
 * namespace, a container for example, the manager answers bus calls but
 * cannot place the caller's PID. Otherwise the browser launches as before. */
async function linuxUserScopeLauncher(): Promise<LinuxUserScopeLauncher | null> {
  if (!process.env.XDG_RUNTIME_DIR && !process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const systemdRun = await firstExecutableInPath(["systemd-run"]);
  const busctl = await firstExecutableInPath(["busctl"]);
  const shell = await firstExecutable(["/bin/sh"]);
  if (!systemdRun || !busctl || !shell) return null;
  const scopeCreated = await processSucceeds(
    systemdRun,
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--property=Delegate=yes",
      `--slice=${BROWSER_SCOPE_SLICE}`,
      `--unit=opengeni-browser-probe-${randomUUID()}.scope`,
      "--",
      shell,
      "-c",
      "exit 0",
    ],
    SYSTEMD_PROBE_TIMEOUT_MS,
  );
  if (!scopeCreated) return null;
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR;
  return {
    systemdRun,
    busctl,
    managerEnvironment: {
      DBUS_SESSION_BUS_ADDRESS:
        process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${runtimeDirectory}/bus`,
      ...(runtimeDirectory ? { XDG_RUNTIME_DIR: runtimeDirectory } : {}),
    },
  };
}

/** Chromium moves its own browser process into an `app-<id>-<pid>.scope` at
 * startup for desktop-portal identification, leaving only its children in the
 * launch scope. Once the launch is proven, bring the browser process back so
 * the browser's whole process tree is one unit. Best effort: the browser is
 * already outside the agent service either way. */
export async function collectBrowserIntoScope(
  scope: LinuxBrowserScope,
  pid: number,
): Promise<void> {
  if (await processInScope(pid, scope.unit)) return;
  await processSucceeds(
    scope.busctl,
    [
      "--user",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "AttachProcessesToUnit",
      "ssau",
      scope.unit,
      "/",
      "1",
      String(pid),
    ],
    SYSTEMD_PROBE_TIMEOUT_MS,
  );
}
