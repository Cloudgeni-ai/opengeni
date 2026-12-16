import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  DEVELOPMENT_BOOTSTRAP_SCRIPTS,
  developmentBootstrapGraph,
} from "./check-development-bootstrap";

const repositoryRoot = resolve(import.meta.dir, "..");
const fixtures: string[] = [];

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "opengeni-bootstrap-fixture-"));
  fixtures.push(root);
  const scripts = Object.fromEntries(
    DEVELOPMENT_BOOTSTRAP_SCRIPTS.map((name) => [
      name,
      name === "dev:tools" ? "bun scripts/tools.ts" : "bun scripts/launcher.ts",
    ]),
  );
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ scripts }),
    "scripts/tools.ts": 'import { join } from "node:path";\nexport const tools = join("a");\n',
    "scripts/launcher.ts": 'import { spawn } from "node:child_process";\nexport { spawn };\n',
    "scripts/dev-stack.sh": "#!/usr/bin/env bash\nbun install --frozen-lockfile\n",
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("development bootstrap import graph", () => {
  test("the repository's fresh-clone launcher uses only built-ins and relative imports", () => {
    const graph = developmentBootstrapGraph(repositoryRoot);
    expect(graph.violations).toEqual([]);
    for (const module of [
      "scripts/run-development-stack.ts",
      "scripts/check-development-prerequisites.ts",
      "scripts/development-launch-environment.ts",
      "scripts/install-development-tools.ts",
    ])
      expect(graph.modules).toContain(module);
    expect(graph.shells).toContain("scripts/dev-stack.sh");
  });

  test("rejects a package import anywhere in the relative import chain", () => {
    const root = fixture({
      "scripts/launcher.ts": 'import { helper } from "./helper";\nexport { helper };\n',
      "scripts/helper.ts":
        'import { errorMessage } from "@opengeni/contracts/values";\nimport type { X } from "zod";\nexport const helper = (x: X) => errorMessage(x);\n',
    });
    expect(developmentBootstrapGraph(root).violations).toEqual([
      {
        file: "scripts/helper.ts",
        specifier: "@opengeni/contracts/values",
        reason: "package import needs installed node_modules",
      },
    ]);
  });

  test("checks dynamic imports, requires and unresolved relative imports", () => {
    const root = fixture({
      "scripts/tools.ts":
        'const a = await import("yaml");\nconst b = require("node:fs");\nimport "./missing";\nexport { a, b };\n',
    });
    expect(
      developmentBootstrapGraph(root).violations.map((violation) => violation.specifier),
    ).toEqual(["yaml", "./missing"]);
  });

  test("checks the launcher shell only before its dependency install, including sourced scripts", () => {
    const root = fixture({
      "scripts/dev-stack.sh": [
        "#!/usr/bin/env bash",
        ". ./scripts/helper.sh",
        `bun -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(4))'`,
        "bun scripts/early.ts resolve",
        "bun install --frozen-lockfile",
        `bun -e 'import { nkeys } from "@opengeni/events"'`,
        "bun scripts/late.ts",
      ].join("\n"),
      "scripts/helper.sh": `secret="$(bun -e 'import { x } from "nanoid"')"\n`,
      "scripts/early.ts": 'import pg from "pg";\nexport default pg;\n',
      "scripts/late.ts": 'import pg from "pg";\nexport default pg;\n',
    });
    const graph = developmentBootstrapGraph(root);
    expect(graph.modules).not.toContain("scripts/late.ts");
    expect(graph.violations.map(({ file, specifier }) => `${file} ${specifier}`).sort()).toEqual([
      "scripts/early.ts pg",
      "scripts/helper.sh nanoid",
    ]);
  });

  test("checks every import form in inline bun -e code", () => {
    const root = fixture({
      "scripts/dev-stack.sh": [
        "#!/usr/bin/env bash",
        `bun -e 'import "yaml"'`,
        `value="$(bun -e 'const x = 1; import "zod"; process.stdout.write(String(x))')"`,
        `bun --eval "import { a } from \\"semver\\"; console.log(a)"`,
        `bun -e '`,
        `  const { b } = require("picomatch");`,
        `  import { randomBytes } from "node:crypto";`,
        `  console.log(b, randomBytes(1));`,
        `'`,
        "bun install --frozen-lockfile",
      ].join("\n"),
    });
    expect(
      developmentBootstrapGraph(root)
        .violations.map(({ specifier }) => specifier)
        .sort(),
    ).toEqual(["picomatch", "semver", "yaml", "zod"]);
  });

  test("follows relative imports in inline bun -e code from the repository root", () => {
    const root = fixture({
      "scripts/dev-stack.sh": [
        "#!/usr/bin/env bash",
        `bun -e 'import "./scripts/inline-ok.ts"'`,
        `bun -e 'import { bad } from "./scripts/inline-bad"; console.log(bad)'`,
        "bun install --frozen-lockfile",
      ].join("\n"),
      "scripts/inline-ok.ts": 'import { join } from "node:path";\nexport const ok = join("a");\n',
      "scripts/inline-bad.ts": 'import YAML from "yaml";\nexport const bad = YAML;\n',
    });
    const graph = developmentBootstrapGraph(root);
    expect(graph.modules).toContain("scripts/inline-ok.ts");
    expect(graph.violations).toEqual([
      {
        file: "scripts/inline-bad.ts",
        specifier: "yaml",
        reason: "package import needs installed node_modules",
      },
    ]);
  });

  test("fails closed when the launcher no longer installs dependencies itself", () => {
    const root = fixture({ "scripts/dev-stack.sh": "#!/usr/bin/env bash\nbun install\n" });
    expect(developmentBootstrapGraph(root).violations).toEqual([
      {
        file: "scripts/dev-stack.sh",
        specifier: "",
        reason: "launcher no longer runs `bun install --frozen-lockfile` at line start",
      },
    ]);
  });
});
