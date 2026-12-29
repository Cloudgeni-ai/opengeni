import { expect, test } from "bun:test";
import { join } from "node:path";

// These SDKs cost every idle process memory, so only an install that uses one
// may load it. A static value import anywhere in the graph fails here.
const ON_DEMAND = ["modal"];

test("the workers load no Modal SDK at startup", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `for (const entry of JSON.parse(process.argv[1])) await import(entry);
       console.log(JSON.stringify(Object.keys(require.cache)));
       process.exit(0);`,
      JSON.stringify(
        ["activities-control.ts", "activities-turn.ts"].map((path) =>
          join(import.meta.dir, "../src", path),
        ),
      ),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const modules = JSON.parse(stdout) as string[];
  expect(modules.length).toBeGreaterThan(100);
  expect(
    ON_DEMAND.filter((name) => modules.some((path) => path.includes(`/node_modules/${name}/`))),
  ).toEqual([]);
}, 60_000);
