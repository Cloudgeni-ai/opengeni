import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  desktopInputLease,
  posixDesktopInputLock,
  type DesktopInputLock,
} from "../src/cua/desktop-input-lease";

describe("desktop input lease", () => {
  test("holders in one process take the desktop in the order they asked, one at a time", async () => {
    const lease = desktopInputLease(null);
    const order: string[] = [];
    let holding = 0;
    let most = 0;
    await Promise.all(
      ["a", "b", "c"].map(async (name) => {
        const release = await lease.acquire();
        holding += 1;
        most = Math.max(most, holding);
        order.push(name);
        await Bun.sleep(5);
        holding -= 1;
        release();
        release();
      }),
    );
    expect(order).toEqual(["a", "b", "c"]);
    expect(most).toBe(1);
  });

  test("the machine-wide lock is waited for, held until release, and a failed lock frees the turn", async () => {
    let busy = 2;
    const events: string[] = [];
    const lock: DesktopInputLock = {
      tryAcquire: () => {
        if (busy > 0) {
          busy -= 1;
          return false;
        }
        events.push("locked");
        return true;
      },
      release: () => events.push("unlocked"),
    };
    const lease = desktopInputLease(lock);
    const release = await lease.acquire();
    expect(events).toEqual(["locked"]);
    release();
    expect(events).toEqual(["locked", "unlocked"]);

    const failing = desktopInputLease(
      Promise.resolve({
        tryAcquire: () => {
          throw new Error("lock failed");
        },
        release: () => {},
      }),
    );
    await expect(failing.acquire()).rejects.toThrow("lock failed");
    await expect(failing.acquire()).rejects.toThrow("lock failed");
  });

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "another process's hold excludes this one until it releases or exits",
    async () => {
      const directory = await mkdtemp("/tmp/og-desktop-input-");
      const path = join(directory, "desktop.lock");
      const holderScript = join(directory, "holder.ts");
      await writeFile(
        holderScript,
        `import { posixDesktopInputLock } from ${JSON.stringify(new URL("../src/cua/desktop-input-lease.ts", import.meta.url).href)};
        const lock = await posixDesktopInputLock(${JSON.stringify(path)});
        if (!lock.tryAcquire()) process.exit(3);
        console.log("held");
        // A pending promise alone does not keep a process running.
        setInterval(() => {}, 60_000);`,
      );
      const own = await posixDesktopInputLock(path);
      const holder = Bun.spawn([process.execPath, "--no-env-file", holderScript], {
        stdout: "pipe",
        stderr: "inherit",
      });
      try {
        const reader = holder.stdout.getReader();
        const { value } = await reader.read();
        expect(new TextDecoder().decode(value)).toContain("held");
        expect(own.tryAcquire()).toBe(false);
        // The operating system frees the lock of a holder that exited.
        holder.kill("SIGKILL");
        await holder.exited;
        expect(own.tryAcquire()).toBe(true);
        own.release();
      } finally {
        if (holder.exitCode === null) holder.kill("SIGKILL");
        await holder.exited;
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
