import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { typecheckProject } from "./typecheck-project";

// A type a declaration can't express: exported, inferred and with a private member.
const UNDECLARABLE = `export const value = new (class { private hidden = 1; })();\n`;

describe("typecheckProject", () => {
  let root: string;
  const project = (name: string, files: Record<string, string>): string => {
    const directory = join(root, name);
    const config = {
      compilerOptions: { noEmit: true, strict: true, module: "ESNext", types: [] },
      include: ["src/**/*.ts", "test/**/*.ts"],
    };
    for (const [path, content] of Object.entries({
      "tsconfig.json": JSON.stringify(config),
      "src/index.ts": "export const fine = 1;\n",
      ...files,
    })) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
    return directory;
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "typecheck-project-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("a published package fails on source whose declarations can't be written", async () => {
    const directory = project("source", { "src/value.ts": UNDECLARABLE });
    const result = await typecheckProject(directory, true);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("src/value.ts(1,14): error TS4094");
    // Nobody builds declarations of a private package.
    expect((await typecheckProject(directory, false)).status).toBe(0);
  }, 60_000);

  test("tests publish no declarations, so only their type errors count", async () => {
    const helper = project("helper", {
      "test/helper.ts": UNDECLARABLE,
      "src/value.test.ts": UNDECLARABLE,
    });
    expect(await typecheckProject(helper, true)).toMatchObject({ status: 0 });

    const wrong = project("wrong", {
      "test/helper.ts": `${UNDECLARABLE}export const wrong: string = 1;\n`,
    });
    const result = await typecheckProject(wrong, true);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("TS2322");
    expect(result.output).not.toContain("TS4094");
  }, 60_000);
});
