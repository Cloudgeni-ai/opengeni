import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const testDirectory = import.meta.dir;
const packagePath = join(testDirectory, "..", "package.json");
const workflowPath = join(testDirectory, "../../../.github/workflows/ci.yml");

/**
 * Browser tests skip themselves unless OPENGENI_BROWSERD_E2E is set, and unit
 * shards never set it. A file missing from the CI scripts therefore looks as if
 * it ran. Files that CI can't run belong here, with the reason.
 */
const notInCi: Record<string, string> = {
  "lightpanda-fill.e2e.test.ts": "needs a Lightpanda binary, which CI doesn't install",
  "lightpanda.e2e.test.ts": "needs a Lightpanda binary, which CI doesn't install",
};

/** Single cases of listed files that stay manual, with the reason. */
const manualCases: Record<string, string> = {
  "attached-extension-upload.e2e.test.ts: OPENGENI_BROWSERD_UPLOAD_E2E_OVER_LIMIT":
    "sends 2.5 GB through Chrome and needs a small root-made mount",
};

test("every browser test that skips itself is run by a CI script or excluded with a reason", async () => {
  const { scripts } = JSON.parse(await readFile(packagePath, "utf8")) as {
    scripts: Record<string, string>;
  };
  const listed = new Set(
    Object.entries(scripts)
      .filter(([name]) => name.startsWith("test:e2e"))
      .flatMap(([, command]) => [...command.matchAll(/\btest\/([\w.-]+\.test\.ts)\b/g)])
      .map((match) => match[1]!),
  );
  const gated: string[] = [];
  for (const file of (await readdir(testDirectory)).sort()) {
    if (!file.endsWith(".test.ts") || file === "e2e-suite-coverage.test.ts") continue;
    const source = await readFile(join(testDirectory, file), "utf8");
    if (/process\.env\.OPENGENI_BROWSERD_(?:HEADED_)?E2E\b/.test(source)) gated.push(file);
  }

  expect(gated.length).toBeGreaterThan(0);
  expect(gated.filter((file) => !listed.has(file) && !(file in notInCi))).toEqual([]);
  // An exclusion that no longer applies hides the next gap.
  expect(Object.keys(notInCi).filter((file) => !gated.includes(file) || listed.has(file))).toEqual(
    [],
  );
});

test("CI provides every setting a listed browser test skips itself without", async () => {
  const setup = `${await readFile(packagePath, "utf8")}\n${await readFile(workflowPath, "utf8")}`;
  const missing: string[] = [];
  let gates = 0;
  for (const file of (await readdir(testDirectory)).sort()) {
    if (!file.endsWith(".test.ts") || file in notInCi) continue;
    if (!setup.includes(`test/${file}`)) continue;
    const source = await readFile(join(testDirectory, file), "utf8");
    for (const [, gate] of source.matchAll(
      /=\s([^;]*?)\?\s*(?:test|describe)\s*:\s*(?:test|describe)\.skip\b/g,
    )) {
      gates += 1;
      for (const [, name] of gate!.matchAll(/\bprocess\.env\.(OPENGENI_\w+)/g))
        if (!setup.includes(`${name}=`)) missing.push(`${file}: ${name}`);
    }
  }

  expect(gates).toBeGreaterThan(0);
  expect(missing.sort()).toEqual(Object.keys(manualCases).sort());
});
