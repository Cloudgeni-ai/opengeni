import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";
import { isNewer, publishedManifest, rewriteContractSpecifiers } from "./publish-cli-only";

const root = join(import.meta.dir, "..");
const cli = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8"));
const contracts = JSON.parse(readFileSync(join(root, "packages/contracts/package.json"), "utf8"));

describe("CLI-only publication", () => {
  test("publishes the command and the library entry without any @opengeni package", () => {
    const manifest = publishedManifest(cli, contracts);
    expect(manifest.name).toBe("opengeni");
    expect(manifest.bin).toEqual({ opengeni: "./dist/bin/opengeni.cjs" });
    expect(manifest.type).toBe("module");
    expect(manifest.main).toBe("./dist/index.js");
    expect(manifest.types).toBe("./dist/index.d.ts");
    expect(manifest.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    });
    expect(manifest.files).toEqual(["dist", "schemas"]);
    expect(manifest.dependencies).toEqual({
      yaml: cli.dependencies.yaml,
      zod: contracts.dependencies.zod,
    });
    for (const field of ["devDependencies", "peerDependencies", "optionalDependencies", "scripts"])
      expect(manifest[field]).toBeUndefined();
  });

  test("refuses a manifest whose library it would not ship whole", () => {
    const exports = { ...cli.exports, "./connect": "./src/connect.ts" };
    expect(() => publishedManifest({ ...cli, exports }, contracts)).toThrow("library entries");
    const dependencies = { ...cli.dependencies, "@opengeni/sdk": "workspace:*" };
    expect(() => publishedManifest({ ...cli, dependencies }, contracts)).toThrow("@opengeni/sdk");
  });

  test("points contract types at the copies shipped in the package", () => {
    expect(
      rewriteContractSpecifiers(
        'import { type A } from "@opengeni/contracts/organization-agents";\nimport { z } from "zod";',
        "./contracts",
      ),
    ).toBe(
      'import { type A } from "./contracts/organization-agents.js";\nimport { z } from "zod";',
    );
  });

  test("refuses any other package", () => {
    expect(() => publishedManifest({ ...cli, name: "@opengeni/sdk" }, contracts)).toThrow();
    expect(() => publishedManifest({ ...cli, version: "6.35.1-canary.1" }, contracts)).toThrow();
  });

  test("never moves latest backwards", () => {
    expect(isNewer("6.35.0", null)).toBe(true);
    expect(isNewer("6.35.0", "6.8.0")).toBe(true);
    expect(isNewer("6.35.0", "6.35.0")).toBe(false);
    expect(isNewer("6.9.0", "6.35.0")).toBe(false);
    expect(isNewer("7.0.0", "6.35.1")).toBe(true);
  });

  test("the workflow publishes only through this script, from main, behind package-release", () => {
    const workflow = YAML.parse(
      readFileSync(join(root, ".github/workflows/publish-cli.yml"), "utf8"),
    );
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    const job = workflow.jobs.publish;
    expect(job.environment).toBe("package-release");
    const text = JSON.stringify(job.steps);
    expect(text).not.toContain("changeset");
    expect(text).not.toContain("release:publish");
    expect(text).not.toContain("publish-stable");
    expect(text).toContain("bun scripts/publish-cli-only.ts publish");
    const admission = job.steps.find((step: any) => step.name === "Verify exact main source");
    expect(admission.run).toContain('test "$GITHUB_REF" = "refs/heads/main"');
    expect(admission.run).toContain('git merge-base --is-ancestor "$SOURCE_SHA" origin/main');
  });

  test("the workflow refuses a source whose publisher ships only the command", () => {
    const workflow = YAML.parse(
      readFileSync(join(root, ".github/workflows/publish-cli.yml"), "utf8"),
    );
    const steps: { name?: string; run?: string }[] = workflow.jobs.publish.steps;
    const guard = steps.findIndex((step) => step.name === "Require the library entry");
    expect(guard).toBeGreaterThan(steps.findIndex((step) => step.run?.includes(" stage ")));
    expect(guard).toBeLessThan(steps.findIndex((step) => step.run?.includes(" publish ")));
    const temp = mkdtempSync(join(tmpdir(), "publish-cli-guard-"));
    try {
      const packageDir = join(temp, "opengeni-cli/package");
      mkdirSync(packageDir, { recursive: true });
      const accepts = (manifest: object) => {
        writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest));
        const env = { ...process.env, RUNNER_TEMP: temp };
        return spawnSync("bash", ["-e", "-c", steps[guard]!.run!], { env }).status === 0;
      };
      const manifest = publishedManifest(cli, contracts);
      expect(accepts(manifest)).toBe(true);
      expect(accepts({ ...manifest, exports: undefined })).toBe(false);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
