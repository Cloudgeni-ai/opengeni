import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExistingComputerEnvironmentAllocator,
  LinuxVirtualComputerEnvironmentAllocator,
  nativeComputerEnvironment,
} from "../src";
import { nativeLinuxDesktopSession } from "../src/linux-desktop-session";

test.skipIf(process.platform !== "linux")(
  "cleans started display processes when the window manager fails to start",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "og-missing-desktop-tool-"));
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    try {
      for (const [name, ready] of [
        ["Xvfb", "printf '123\\n' >&3"],
        ["dbus-daemon", "printf 'unix:path=/tmp/fixture-bus\\n'"],
      ]) {
        const path = join(root, name!);
        await writeFile(
          path,
          `#!/bin/sh\nprintf '%s' "$$" > ${quote(path + ".pid")}\n${ready}\nexec sleep 60\n`,
        );
        await chmod(path, 0o700);
      }
      // Installed, but never reached: the window manager exits first.
      for (const name of ["failing-window-manager", "xterm", "x11vnc"]) {
        await writeFile(join(root, name), "#!/bin/sh\nexit 1\n");
        await chmod(join(root, name), 0o700);
      }
      const allocator = new LinuxVirtualComputerEnvironmentAllocator({
        windowManagerBinary: join(root, "failing-window-manager"),
      });
      await expect(
        allocator.allocate({
          computerSessionId: crypto.randomUUID(),
          controllerGeneration: crypto.randomUUID(),
          sessionDirectory: root,
          baseEnvironment: { ...process.env, PATH: `${root}:${process.env.PATH}` },
        }),
      ).rejects.toThrow();
      for (const name of ["Xvfb", "dbus-daemon"]) {
        const pid = Number(await readFile(join(root, name + ".pid"), "utf8"));
        expect(() => process.kill(pid, 0)).toThrow();
      }
    } finally {
      for (const name of ["Xvfb", "dbus-daemon"]) {
        const pid = Number(await readFile(join(root, name + ".pid"), "utf8").catch(() => "0"));
        if (pid > 1) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "names the missing desktop programs and how to install them before starting anything",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "og-missing-desktop-programs-"));
    try {
      const xvfb = join(root, "Xvfb");
      await writeFile(xvfb, `#!/bin/sh\ntouch '${root}/started'\nexec sleep 60\n`);
      await chmod(xvfb, 0o700);
      for (const name of ["dbus-daemon", "xterm"]) {
        await writeFile(join(root, name), "#!/bin/sh\nexit 1\n");
        await chmod(join(root, name), 0o700);
      }
      const allocation = new LinuxVirtualComputerEnvironmentAllocator().allocate({
        computerSessionId: crypto.randomUUID(),
        controllerGeneration: crypto.randomUUID(),
        sessionDirectory: root,
        baseEnvironment: { ...process.env, PATH: root },
      });
      await expect(allocation).rejects.toMatchObject({
        code: "resource_unavailable",
        retryable: false,
        message:
          "this machine can't start a virtual desktop because xfwm4 and x11vnc aren't installed. On Debian or Ubuntu, install with: sudo apt install xfwm4 x11vnc",
      });
      expect(await readFile(join(root, "started"), "utf8").catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a seat whose controller stops renewing its lease is stopped by its guards",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "og-orphaned-seat-"));
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const names = ["Xvfb", "dbus-daemon", "window-manager", "xterm", "x11vnc"];
    const previousTiming = process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
    // A five-second lease (longer than setting up the seat) the controller
    // does not renew in time, as if it died.
    process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = "5000,600000,100,3";
    const pids = async () =>
      await Promise.all(
        names.map(async (name) => Number(await readFile(join(root, `${name}.pid`), "utf8"))),
      );
    try {
      for (const [name, ready] of [
        ["Xvfb", "printf '123\\n' >&3"],
        ["dbus-daemon", "printf 'unix:path=/tmp/fixture-bus\\n'"],
        ["window-manager", ""],
        ["xterm", ""],
      ]) {
        const path = join(root, name!);
        await writeFile(
          path,
          `#!/bin/sh\nprintf '%s' "$$" > ${quote(join(root, `${name}.pid`))}\n${ready}\nexec sleep 60\n`,
        );
        await chmod(path, 0o700);
      }
      await writeFile(
        join(root, "x11vnc"),
        `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "x11vnc.pid"))}, String(process.pid));\nconst port = Number(process.argv[process.argv.indexOf("-rfbport") + 1]);\nBun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });\nawait Bun.sleep(60_000);\n`,
      );
      await chmod(join(root, "x11vnc"), 0o700);
      const seat = await new LinuxVirtualComputerEnvironmentAllocator({
        windowManagerBinary: join(root, "window-manager"),
      }).allocate({
        computerSessionId: crypto.randomUUID(),
        controllerGeneration: crypto.randomUUID(),
        sessionDirectory: root,
        baseEnvironment: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      });
      const started = await pids();
      for (const pid of started) expect(() => process.kill(pid, 0)).not.toThrow();
      const deadline = Date.now() + 20_000;
      const alive = () =>
        started.filter((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        });
      while (alive().length > 0 && Date.now() < deadline) await Bun.sleep(100);
      expect(alive()).toEqual([]);
      await seat.close();
    } finally {
      if (previousTiming === undefined) delete process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
      else process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = previousTiming;
      for (const pid of await pids().catch(() => [])) {
        try {
          if (pid > 1) process.kill(-pid, "SIGKILL");
        } catch {}
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  40_000,
);

test("native Computer helpers receive GUI state without cloud credentials", () => {
  expect(
    nativeComputerEnvironment({
      PATH: "/usr/bin:/bin",
      HOME: "/workspace",
      DISPLAY: ":42",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      LC_MESSAGES: "en_US.UTF-8",
      OPENGENI_API_KEY: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      AZURE_CLIENT_SECRET: "secret",
      MALFORMED: "nul\0value",
    }),
  ).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/workspace",
    DISPLAY: ":42",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
    LC_MESSAGES: "en_US.UTF-8",
  });
});

const sessionContext = (baseEnvironment: NodeJS.ProcessEnv) => ({
  computerSessionId: "00000000-0000-4000-8000-000000000001",
  controllerGeneration: "g1",
  sessionDirectory: "/tmp/unused",
  baseEnvironment,
});

test.skipIf(process.platform !== "linux")(
  "a controller started before anyone signed in joins the desktop found when a session opens",
  async () => {
    let lookups = 0;
    const lookupEnvironments: NodeJS.ProcessEnv[] = [];
    const allocator = new ExistingComputerEnvironmentAllocator({
      findLinuxDesktop: async (environment) => {
        lookups += 1;
        lookupEnvironments.push(environment);
        return { display: ":0", xauthority: "/home/user/.Xauthority" };
      },
    });
    const lease = await allocator.allocate(
      sessionContext({ PATH: "/usr/bin", HOME: "/home/user" }),
    );
    expect(lease.seatId).toBe("host-seat::0");
    expect(lease.displayId).toBe(":0");
    expect(lease.environment.DISPLAY).toBe(":0");
    expect(lease.environment.XAUTHORITY).toBe("/home/user/.Xauthority");
    expect(lookups).toBe(1);

    // An inherited DISPLAY may be one an earlier login left behind: the
    // helper checks it (it tries it first) and its answer is used. The lookup
    // sees the session's own environment, not the controller's secrets.
    const inherited = await allocator.allocate(
      sessionContext({
        PATH: "/usr/bin",
        DISPLAY: ":1",
        XAUTHORITY: "/tmp/stale-auth",
        OPENGENI_API_KEY: "secret",
      }),
    );
    expect(inherited.displayId).toBe(":0");
    expect(inherited.environment.XAUTHORITY).toBe("/home/user/.Xauthority");
    expect(lookups).toBe(2);
    expect(lookupEnvironments[1]).toEqual({
      PATH: "/usr/bin",
      DISPLAY: ":1",
      XAUTHORITY: "/tmp/stale-auth",
    });

    // A Wayland session without Xwayland keeps its own path.
    const wayland = await allocator.allocate(
      sessionContext({ PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0" }),
    );
    expect(wayland.displayId).toBe("wayland-0");
    expect(lookups).toBe(2);
  },
);

test.skipIf(process.platform !== "linux")(
  "no desktop to join says why, and a failed lookup keeps the plain refusal",
  async () => {
    const reason =
      "No one is signed in to a desktop on this machine as the user the agent runs as. " +
      "It works once that user signs in to an X11 desktop session on the machine's screen.";
    const refused = new ExistingComputerEnvironmentAllocator({
      findLinuxDesktop: async () => ({ unavailable: reason }),
    });
    await expect(refused.allocate(sessionContext({ PATH: "/usr/bin" }))).rejects.toMatchObject({
      code: "resource_unavailable",
      message: reason,
    });
    const broken = new ExistingComputerEnvironmentAllocator({
      findLinuxDesktop: async () => {
        throw new Error("helper missing");
      },
    });
    const logged: unknown[][] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      await expect(broken.allocate(sessionContext({ PATH: "/usr/bin" }))).rejects.toMatchObject({
        code: "resource_unavailable",
        message: "connected Linux ComputerSession has no active graphical display",
      });
    } finally {
      console.error = consoleError;
    }
    // The failed lookup leaves a diagnostic rather than vanishing.
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toBe("computer desktop session lookup failed");
    expect(String(logged[0]?.[1])).toContain("helper missing");
  },
);

test.skipIf(process.platform === "win32")(
  "the native helper's desktop-session answer is read and checked",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "og-desktop-session-"));
    try {
      const helper = async (name: string, body: string) => {
        const path = join(root, name);
        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o700);
        return path;
      };
      const found = await helper(
        "found",
        `[ "$1" = desktop-session ] && printf '{"display":"%s","xauthority":null}\\n' "$DISPLAY"`,
      );
      // The helper runs with the environment it is given.
      expect(await nativeLinuxDesktopSession(found)({ DISPLAY: ":7" })).toEqual({
        display: ":7",
        xauthority: null,
      });
      const none = await helper("none", `printf '%s\\n' '{"unavailable":"Nobody is signed in."}'`);
      expect(await nativeLinuxDesktopSession(none)({})).toEqual({
        unavailable: "Nobody is signed in.",
      });
      const garbage = await helper("garbage", `printf '%s\\n' '{"display":""}'`);
      await expect(nativeLinuxDesktopSession(garbage)({})).rejects.toThrow();
      const hung = await helper("hung", "exec sleep 30");
      await expect(
        nativeLinuxDesktopSession(hung, 200)({ PATH: process.env.PATH }),
      ).rejects.toThrow("timed out");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
