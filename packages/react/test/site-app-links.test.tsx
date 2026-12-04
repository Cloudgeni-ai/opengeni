import { expect, test } from "bun:test";

// The DOM test runs in its own process, so its page-level app-link setting stays there.
test("an app's chat links open in place in the Opengeni app", async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, "test", "./site-app-links.dom-fixture.tsx"],
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
}, 30_000);
