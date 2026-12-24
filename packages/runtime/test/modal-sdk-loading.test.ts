import { describe, expect, test } from "bun:test";
import { join } from "node:path";

describe("Modal SDK startup boundary", () => {
  for (const backend of ["docker", "compute", "modal"]) {
    test(`loads the SDK at boot only where it is configured (${backend})`, async () => {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "modal-sdk-loading.fixture.ts"), backend],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual({
        imported: false,
        unrelated: false,
        afterUnrelated: false,
        prepared: backend === "modal",
        oneCopy: true,
        missing: true,
        wrongClass: false,
        lookalike: false,
      });
    }, 60_000);
  }
});
