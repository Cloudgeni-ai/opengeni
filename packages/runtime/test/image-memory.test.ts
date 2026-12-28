import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { createImageMemoryReleaser } from "../src/image-memory";

const DELAY_MS = 20;

function releaser(loadRelease?: () => Promise<(() => void) | null>) {
  let releases = 0;
  const memory = createImageMemoryReleaser({
    delayMs: DELAY_MS,
    loadRelease: loadRelease ?? (async () => () => void (releases += 1)),
  });
  return { memory, releases: () => releases };
}

describe("image memory", () => {
  test("one release covers a burst of images", async () => {
    const { memory, releases } = releaser();
    const results = await Promise.all([1, 2, 3].map((value) => memory.run(async () => value)));
    expect(results).toEqual([1, 2, 3]);
    expect(releases()).toBe(0);
    await Bun.sleep(DELAY_MS * 3);
    expect(releases()).toBe(1);
    await Bun.sleep(DELAY_MS * 3);
    expect(releases()).toBe(1);
  });

  test("an image that outlives a release gets its own afterwards", async () => {
    const { memory, releases } = releaser();
    await memory.run(async () => undefined);
    let finish!: () => void;
    const slow = memory.run(() => new Promise<void>((resolve) => (finish = resolve)));
    await Bun.sleep(DELAY_MS * 3);
    expect(releases()).toBe(1);
    finish();
    await slow;
    await Bun.sleep(DELAY_MS * 3);
    expect(releases()).toBe(2);
  });

  test("a failed image reaches its caller and its memory is released", async () => {
    const { memory, releases } = releaser();
    await expect(
      memory.run(async () => {
        throw new Error("not an image");
      }),
    ).rejects.toThrow("not an image");
    await Bun.sleep(DELAY_MS * 3);
    expect(releases()).toBe(1);
  });

  test("images work where memory cannot be released", async () => {
    const unsupported = releaser(async () => null).memory;
    expect(await unsupported.run(async () => "image")).toBe("image");
    const broken = releaser(async () => {
      throw new Error("no such library");
    }).memory;
    expect(await broken.run(async () => "image")).toBe("image");
  });

  const glibc = process.platform === "linux" && !existsSync("/etc/alpine-release");
  test.skipIf(!glibc)(
    "a process that handled screenshots gives their memory back",
    async () => {
      const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures/image-memory-process.ts")], {
        stdout: "pipe",
        stderr: "inherit",
      });
      const report = JSON.parse(await new Response(child.stdout).text()) as {
        peakMb: number;
        heldMb: number;
      };
      expect(await child.exited).toBe(0);
      // The decoded screenshots take hundreds of megabytes while they are
      // handled. Without a release nearly all of it stays with the process.
      expect(report.peakMb).toBeGreaterThan(150);
      expect(report.heldMb).toBeLessThan(report.peakMb / 3);
    },
    60_000,
  );
});
