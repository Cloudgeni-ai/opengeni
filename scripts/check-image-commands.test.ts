import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkImageCommands, COMMAND_ENTRIES_MANIFEST } from "./check-image-commands";

const fixtures: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function runtime(modules: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opengeni-image-commands-"));
  fixtures.push(dir);
  for (const [name, source] of Object.entries(modules)) {
    await writeFile(join(dir, `${name}.ts`), source);
  }
  await writeFile(
    join(dir, COMMAND_ENTRIES_MANIFEST),
    JSON.stringify(Object.keys(modules).map((name) => ({ command: name, path: `${name}.ts` }))),
  );
  return dir;
}

const guarded = "if (import.meta.main) throw new Error('ran on import');\n";

test("passes when every command loads", async () => {
  expect(checkImageCommands(await runtime({ a: guarded, b: guarded }))).toBeNull();
});

test("fails when a command can't load", async () => {
  const dir = await runtime({ a: guarded, b: "import 'missing-native-package';\n" });
  expect(checkImageCommands(dir)).toContain("failed to load");
});

test("fails when a command exits on import before the rest are checked", async () => {
  const dir = await runtime({
    a: `process.exit(0);\n${guarded}`,
    b: "import 'missing-native-package';\n",
  });
  expect(checkImageCommands(dir)).toContain("ended before loading all 2 commands");
});

test("fails when no commands are listed", async () => {
  expect(checkImageCommands(await runtime({}))).toContain("lists no commands");
});

test("fails instead of hanging when a command's import never finishes", async () => {
  const dir = await runtime({ a: `await new Promise(() => setInterval(() => {}, 1000));\n` });
  expect(checkImageCommands(dir, 1_000)).toContain("did not finish loading");
});
