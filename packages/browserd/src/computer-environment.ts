import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { InteractionControllerError } from "@opengeni/interaction";
import { readWindowsSeat } from "./cua/windows-seat";
import { UnsettledCleanupError } from "./cleanup-error";
import type { LinuxDesktopSessionFinder } from "./linux-desktop-session";
import { HELPER_LEASE_TTL_MS, holdProcessLease, startProcessGuard } from "./process-lease";
import { waitForX11Compositor } from "./x11-compositor";

const START_TIMEOUT_MS = 10_000;
/** xfwm4 probes the (software) GL renderer before it claims compositing: a
 * few hundred ms on an idle host, several seconds on a busy small one. */
const COMPOSITOR_START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 3_000;
const MAX_START_LINE_BYTES = 4_096;
const processStartupErrors = new WeakMap<ChildProcess, Error>();

function trackProcess(processes: ChildProcess[], child: ChildProcess, leasePath: string): void {
  processes.push(child);
  // The seat serves only this controller: if it dies without closing the
  // seat, each process's guard stops it once the seat's lease lapses.
  if (child.pid) void startProcessGuard({ leasePath, pids: [child.pid] });
  // Node-compatible spawn reports a missing executable asynchronously. Keep it
  // inside allocation's cleanup path instead of crashing the controller and
  // orphaning the display processes already started for this seat.
  child.on("error", (error: Error) => processStartupErrors.set(child, error));
}

export type ComputerEnvironmentContext = {
  computerSessionId: string;
  controllerGeneration: string;
  sessionDirectory: string;
  baseEnvironment: NodeJS.ProcessEnv;
};

export type ComputerEnvironmentLease = {
  seatId: string;
  displayId: string;
  /** Placement-local RFB endpoint for the isolated Linux seat. Null on a
   * physical seat; browserd authenticates and proxies it to human viewers. */
  rfbPort: number | null;
  environment: NodeJS.ProcessEnv;
  close(): Promise<void>;
};

export interface ComputerEnvironmentAllocator {
  allocate(context: ComputerEnvironmentContext): Promise<ComputerEnvironmentLease>;
}

export type LinuxVirtualComputerEnvironmentOptions = {
  width?: number;
  height?: number;
  depth?: number;
  dpi?: number;
  windowManagerBinary?: string | null;
  compositing?: boolean;
};

/** One isolated X11, D-Bus and AT-SPI envelope per managed Linux ComputerSession. */
export class LinuxVirtualComputerEnvironmentAllocator implements ComputerEnvironmentAllocator {
  private readonly width: number;
  private readonly height: number;
  private readonly depth: number;
  private readonly dpi: number;
  private readonly windowManagerBinary: string | null;
  private readonly compositing: boolean;

  constructor(options: LinuxVirtualComputerEnvironmentOptions = {}) {
    this.width = boundedInteger(options.width ?? 1_440, 320, 8_192, "virtual display width");
    this.height = boundedInteger(options.height ?? 900, 240, 8_192, "virtual display height");
    this.depth = boundedInteger(options.depth ?? 24, 16, 32, "virtual display depth");
    this.dpi = boundedInteger(options.dpi ?? 96, 48, 384, "virtual display DPI");
    this.windowManagerBinary = options.windowManagerBinary ?? "xfwm4";
    this.compositing = options.compositing ?? false;
  }

  async allocate(context: ComputerEnvironmentContext): Promise<ComputerEnvironmentLease> {
    if (process.platform !== "linux") {
      throw new InteractionControllerError(
        "unsupported",
        "isolated virtual ComputerSessions require Linux",
      );
    }
    await assertDesktopProgramsInstalled(
      ["Xvfb", "dbus-daemon", this.windowManagerBinary, "xterm", "x11vnc"],
      context.baseEnvironment.PATH,
    );
    const environmentDigest = createHash("sha256")
      .update(`${context.computerSessionId}\0${context.controllerGeneration}`)
      .digest("hex")
      .slice(0, 32);
    const runtimeDirectory = join("/tmp", `opengeni-cs-${environmentDigest}`);
    const homeDirectory = join(context.sessionDirectory, "gui-home");
    const cacheDirectory = join(context.sessionDirectory, "gui-cache");
    const configDirectory = join(context.sessionDirectory, "gui-config");
    const dataDirectory = join(context.sessionDirectory, "gui-data");
    // Chromium places its singleton socket below TMPDIR. Keep this root short
    // enough for Linux's bounded Unix-domain socket paths regardless of the
    // controller's durable state-directory depth.
    const temporaryDirectory = join("/tmp", `ogct-${environmentDigest}`);
    const directories = [
      runtimeDirectory,
      homeDirectory,
      cacheDirectory,
      configDirectory,
      dataDirectory,
      temporaryDirectory,
    ];
    await Promise.all(
      directories.map(async (directory) => {
        await rm(directory, { recursive: true, force: true });
        await mkdir(directory, {
          recursive: directory !== runtimeDirectory,
          mode: 0o700,
        });
        await chmod(directory, 0o700);
      }),
    );

    const processes: ChildProcess[] = [];
    // Held from before the first process starts, so no guard sees it unheld.
    // Each seat has its own lease, so a later seat in the same session
    // directory never renews the one an earlier, orphaned seat follows.
    const leasePath = join(context.sessionDirectory, `computer-environment-lease-${randomUUID()}`);
    const leaseHold = await holdProcessLease(leasePath, HELPER_LEASE_TTL_MS);
    try {
      const baseEnvironment = nativeComputerEnvironment(context.baseEnvironment);
      const xvfb = spawn(
        "Xvfb",
        [
          "-displayfd",
          "3",
          "-screen",
          "0",
          `${this.width}x${this.height}x${this.depth}`,
          "-dpi",
          String(this.dpi),
          "-nolisten",
          "tcp",
          "-ac",
        ],
        {
          detached: true,
          env: baseEnvironment,
          stdio: ["ignore", "ignore", "pipe", "pipe"],
        },
      );
      trackProcess(processes, xvfb, leasePath);
      drain(xvfb.stderr);
      const displayPipe = xvfb.stdio[3];
      if (!displayPipe || !("readable" in displayPipe)) {
        throw new Error("Xvfb display pipe is unavailable");
      }
      const displayNumber = await readStartupLine(displayPipe, xvfb, "Xvfb display");
      if (!/^(0|[1-9][0-9]{0,4})$/u.test(displayNumber)) {
        throw new Error("Xvfb returned an invalid display number");
      }
      const displayId = `:${displayNumber}`;
      const sessionEnvironment: NodeJS.ProcessEnv = {
        ...baseEnvironment,
        HOME: homeDirectory,
        DISPLAY: displayId,
        WAYLAND_DISPLAY: undefined,
        XAUTHORITY: undefined,
        AT_SPI_BUS_ADDRESS: undefined,
        XDG_RUNTIME_DIR: runtimeDirectory,
        XDG_CACHE_HOME: cacheDirectory,
        XDG_CONFIG_HOME: configDirectory,
        XDG_DATA_HOME: dataDirectory,
        TMPDIR: temporaryDirectory,
        NO_AT_BRIDGE: "0",
        GTK_A11Y: "atspi",
        GTK_MODULES: "gail:atk-bridge",
        QT_ACCESSIBILITY: "1",
        GDK_BACKEND: "x11",
        QT_QPA_PLATFORM: "xcb",
        XDG_SESSION_TYPE: "x11",
        XDG_SESSION_CLASS: "user",
        XDG_CURRENT_DESKTOP: "XFCE",
        XDG_DATA_DIRS: baseEnvironment.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share",
      };

      const dbus = spawn(
        "dbus-daemon",
        [
          "--session",
          "--nofork",
          "--nopidfile",
          `--address=unix:path=${join(runtimeDirectory, "bus")}`,
          "--print-address=1",
        ],
        {
          detached: true,
          env: sessionEnvironment,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      trackProcess(processes, dbus, leasePath);
      drain(dbus.stderr);
      const busAddress = await readStartupLine(dbus.stdout, dbus, "D-Bus address");
      if (
        busAddress.length > 2_048 ||
        !/^(unix|tcp):/u.test(busAddress) ||
        /[\u0000-\u001f\u007f]/u.test(busAddress)
      ) {
        throw new Error("session D-Bus returned an invalid address");
      }
      sessionEnvironment.DBUS_SESSION_BUS_ADDRESS = busAddress;

      if (this.windowManagerBinary) {
        // CUA window captures need backing buffers so its overlay cannot
        // obscure the application's pixels in an otherwise bare X11 seat.
        const windowManager = spawn(
          this.windowManagerBinary,
          ["--replace", `--compositor=${this.compositing ? "on" : "off"}`],
          {
            detached: true,
            env: sessionEnvironment,
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        trackProcess(processes, windowManager, leasePath);
        drain(windowManager.stderr);
        // XFWM must be ready before the first client maps. Otherwise a late
        // manager/client race can steal focus after the linked browser opens,
        // making an acknowledged native keyboard action hit the wrong window.
        await assertStillRunning(windowManager, "virtual window manager");
        if (this.compositing) {
          // Its compositor comes up later than the manager itself. A seat
          // handed out before then maps its windows and starts CUA's overlay
          // uncomposited, so wait until the compositor owns the display.
          const compositor = await waitForX11Compositor(
            displayNumber,
            COMPOSITOR_START_TIMEOUT_MS,
            () => {
              const startupError = processStartupErrors.get(windowManager);
              if (startupError) throw startupError;
              if (windowManager.exitCode !== null || windowManager.signalCode !== null) {
                throw new Error("virtual window manager exited during startup");
              }
            },
          );
          if (compositor !== "composited") {
            console.error(
              compositor === "unsupported"
                ? `virtual display ${displayId} cannot composite (its X server lacks Composite, DAMAGE, XFIXES or RENDER); its windows are captured uncomposited`
                : `virtual display ${displayId}'s compositor did not start within ${COMPOSITOR_START_TIMEOUT_MS / 1_000} s; its windows are captured uncomposited`,
            );
          }
        }
      }

      // A freshly-created isolated seat must be visibly and immediately useful.
      // XFWM alone paints a valid but featureless black root window, which is
      // indistinguishable from a broken framebuffer to both humans and agents.
      // Keep the managed image lean while giving every ComputerSession one
      // real, focused, AT-SPI-visible application and an ordinary shell.
      const terminal = spawn(
        "xterm",
        [
          "-geometry",
          "112x34+28+28",
          "-title",
          "Opengeni Sandbox",
          "-bg",
          "#101318",
          "-fg",
          "#e7eaf0",
          "-bd",
          "#2d3440",
        ],
        {
          detached: true,
          env: sessionEnvironment,
          cwd: context.baseEnvironment.HOME ?? "/workspace",
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      trackProcess(processes, terminal, leasePath);
      drain(terminal.stderr);
      await assertStillRunning(terminal, "virtual desktop terminal");

      // Human screen control must not poll full PNG screenshots. Give every
      // isolated Linux seat its own loopback-only RFB server; browserd exposes
      // it through the same short-lived authenticated WebSocket boundary as the
      // semantic ComputerSession. The raw port never leaves the placement.
      const rfbPort = await reserveLoopbackPort();
      const rfb = spawn(
        "x11vnc",
        [
          "-display",
          displayId,
          "-rfbport",
          String(rfbPort),
          "-localhost",
          "-forever",
          "-shared",
          "-nopw",
          // Match the long-proven sandbox display stack. XDamage/XFixes are
          // unreliable against Xvfb and produced partially repainted white
          // blocks in isolated ComputerSessions. Polling at a bounded LAN-tuned
          // cadence is both visually correct and materially less reconnect-prone.
          "-wait",
          "50",
          // ComputerSession changes can originate through semantic/native
          // control rather than the RFB client. Disable x11vnc's deep-idle
          // screen-blank throttle (two ~1.5 s sleeps) so the first externally
          // driven change after an idle viewer is streamed immediately. Normal
          // nap behavior and the bounded 50 ms polling cadence remain enabled.
          "-sb",
          "0",
          "-xkb",
          "-noxdamage",
          "-noxfixes",
          "-repeat",
          "-ping",
          "1",
          "-speeds",
          "lan",
          "-quiet",
        ],
        {
          detached: true,
          env: sessionEnvironment,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      trackProcess(processes, rfb, leasePath);
      drain(rfb.stderr);
      await waitForLoopbackPort(rfbPort, rfb, "virtual RFB server");

      let closePromise: Promise<void> | null = null;
      return {
        seatId: `linux-virtual:${context.computerSessionId}`,
        displayId,
        rfbPort,
        environment: sessionEnvironment,
        async close() {
          closePromise ??= (async () => {
            const failures = await stopProcessGroups([...processes].reverse());
            leaseHold.release({ remove: true });
            if (failures.length === 0) failures.push(...(await removeDirectories(directories)));
            if (failures.length > 0)
              throw new UnsettledCleanupError(failures, "virtual ComputerSession cleanup failed");
          })();
          await closePromise;
        },
      };
    } catch (error) {
      const cleanup = await stopProcessGroups([...processes].reverse());
      leaseHold.release({ remove: true });
      if (cleanup.length === 0) cleanup.push(...(await removeDirectories(directories)));
      if (cleanup.length > 0) {
        throw new UnsettledCleanupError(
          [error, ...cleanup],
          "virtual ComputerSession allocation and cleanup failed",
        );
      }
      throw error;
    }
  }
}

async function removeDirectories(directories: readonly string[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const directory of [...directories].reverse()) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/** The Debian and Ubuntu package that provides each program the virtual desktop runs. */
const DESKTOP_PROGRAM_PACKAGES: Readonly<Record<string, string>> = {
  Xvfb: "xvfb",
  "dbus-daemon": "dbus",
  xfwm4: "xfwm4",
  xterm: "xterm",
  x11vnc: "x11vnc",
};

/**
 * Starting a program that isn't installed only fails once the seat is half
 * built, as an opaque startup error. Check every program first, so the person
 * and the agent learn exactly what to install.
 */
async function assertDesktopProgramsInstalled(
  programs: readonly (string | null)[],
  searchPath: string | undefined,
): Promise<void> {
  const missing: string[] = [];
  for (const program of programs) {
    if (program && !(await findExecutable(program, searchPath))) missing.push(program);
  }
  if (missing.length === 0) return;
  const names = missing.map((program) => program.split("/").pop() ?? program);
  const packages = [...new Set(names.map((name) => DESKTOP_PROGRAM_PACKAGES[name] ?? name))];
  const listed =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  throw new InteractionControllerError(
    "resource_unavailable",
    `this machine can't start a virtual desktop because ${listed} ${
      names.length === 1 ? "isn't" : "aren't"
    } installed. On Debian or Ubuntu, install with: sudo apt install ${packages.join(" ")}`,
  );
}

async function findExecutable(program: string, searchPath: string | undefined): Promise<boolean> {
  const candidates = program.includes("/")
    ? [program]
    : (searchPath ?? "")
        .split(delimiter)
        .filter((directory) => directory.length > 0)
        .map((directory) => join(directory, program));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return true;
    } catch {
      // Not here; keep looking.
    }
  }
  return false;
}

/** Existing physical/login seat used by connected machines and macOS. */
export class ExistingComputerEnvironmentAllocator implements ComputerEnvironmentAllocator {
  constructor(
    private readonly options: {
      allowWindows?: boolean;
      /** Finds the person's Linux desktop when this controller inherited none. */
      findLinuxDesktop?: LinuxDesktopSessionFinder;
    } = {},
  ) {}

  async allocate(context: ComputerEnvironmentContext): Promise<ComputerEnvironmentLease> {
    let environment = nativeComputerEnvironment(context.baseEnvironment);
    const platform = process.platform;
    if (platform === "win32" && this.options.allowWindows) {
      const seat = await readWindowsSeat();
      return { ...seat, rfbPort: null, environment, async close() {} };
    }
    if (platform !== "darwin" && platform !== "linux") {
      throw new InteractionControllerError(
        "unsupported",
        "the native ComputerSession adapter supports macOS and Linux",
      );
    }
    // A Wayland session without Xwayland still has a seat: the native adapter
    // drives GNOME through Mutter and explains other compositors itself.
    let displayId =
      platform === "darwin" ? "aqua" : environment.DISPLAY || environment.WAYLAND_DISPLAY;
    const waylandOnly = Boolean(environment.WAYLAND_DISPLAY) && !environment.DISPLAY;
    if (platform === "linux" && !waylandOnly && this.options.findLinuxDesktop) {
      // This controller may have started before anyone signed in, or inherited
      // a DISPLAY an earlier login left behind: join the desktop there now. The
      // lookup runs with the session's own environment, the one the native
      // adapter gets. When the lookup itself fails, the adapter still applies
      // the same session rules to the inherited display when it opens.
      const session = await this.options.findLinuxDesktop(environment).catch((error: unknown) => {
        console.error("computer desktop session lookup failed", error);
        return null;
      });
      if (session && "unavailable" in session) {
        throw new InteractionControllerError("resource_unavailable", session.unavailable, true);
      }
      if (session) {
        environment = {
          ...environment,
          DISPLAY: session.display,
          ...(session.xauthority ? { XAUTHORITY: session.xauthority } : {}),
        };
        displayId = session.display;
      }
    }
    if (!displayId) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "connected Linux ComputerSession has no active graphical display",
        true,
      );
    }
    return {
      seatId: platform === "darwin" ? "macos-login-seat" : `host-seat:${displayId}`,
      displayId,
      rfbPort: null,
      environment,
      async close() {},
    };
  }
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  return await new Promise<number>((resolve, reject) => {
    const finish = (error: Error | null, port?: number) => {
      server.removeAllListeners();
      if (error) reject(error);
      else resolve(port!);
    };
    server.once("error", (error) => finish(error));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => finish(new Error("could not allocate an RFB port")));
        return;
      }
      const port = address.port;
      server.close((error) => finish(error ?? null, port));
    });
  });
}

async function waitForLoopbackPort(
  port: number,
  child: ChildProcess,
  label: string,
): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const startupError = processStartupErrors.get(child);
    if (startupError) throw startupError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited before becoming ready`);
    }
    const ready = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 100);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label} did not become ready`);
}

/** Deliberately excludes cloud/API credentials from the native helper process. */
export function nativeComputerEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const exact = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "TZ",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    // The agent's own virtual desktop, which the helper must not fall back from.
    "OPENGENI_VIRTUAL_DISPLAY",
    "XDG_RUNTIME_DIR",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_SESSION_TYPE",
    "XDG_SESSION_CLASS",
    "XDG_CURRENT_DESKTOP",
    "DBUS_SESSION_BUS_ADDRESS",
    "AT_SPI_BUS_ADDRESS",
    "NO_AT_BRIDGE",
    "GTK_A11Y",
    "GTK_MODULES",
    "QT_ACCESSIBILITY",
    "GDK_BACKEND",
    "QT_QPA_PLATFORM",
    "__CF_USER_TEXT_ENCODING",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "windir",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "ComSpec",
    "COMSPEC",
  ]);
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || (!exact.has(name) && !name.startsWith("LC_"))) continue;
    if (Buffer.byteLength(value) > 16 * 1024 || value.includes("\0")) continue;
    environment[name] = value;
  }
  environment.PATH ??= "/usr/local/bin:/usr/bin:/bin";
  return environment;
}

async function readStartupLine(
  stream: Readable | null,
  child: ChildProcess,
  label: string,
): Promise<string> {
  if (!stream) throw new Error(`${label} pipe is unavailable`);
  return await new Promise<string>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | null, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.byteLength > MAX_START_LINE_BYTES) {
        finish(new Error(`${label} exceeds its startup envelope`));
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline >= 0) finish(null, buffer.subarray(0, newline).toString("utf8").trim());
    };
    const onError = (error: Error): void => finish(error);
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(new Error(`${label} process exited (${signal ?? String(code ?? "unknown")})`));
    const timer = setTimeout(
      () => finish(new Error(`${label} did not become ready`)),
      START_TIMEOUT_MS,
    );
    stream.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function assertStillRunning(child: ChildProcess, label: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const startupError = processStartupErrors.get(child);
  if (startupError) throw startupError;
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`${label} exited during startup`);
  }
}

function drain(stream: Readable | null): void {
  stream?.on("data", () => undefined);
}

async function stopProcessGroups(processes: readonly ChildProcess[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const child of processes) {
    try {
      await stopProcessGroup(child);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

async function stopProcessGroup(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid && processStartupErrors.has(child)) return;
  if (!pid || !Number.isSafeInteger(pid) || pid < 2) {
    throw new Error("computer environment process has no safe PID");
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  if (await waitForExit(child, STOP_TIMEOUT_MS)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (!(await waitForExit(child, STOP_TIMEOUT_MS))) {
    throw new Error("computer environment process group did not terminate");
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

function boundedInteger(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${label} is outside its supported range`);
  }
  return value;
}
