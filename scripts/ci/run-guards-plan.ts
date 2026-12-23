#!/usr/bin/env bun
import { lstatSync, readFileSync } from "node:fs";

import type { ImpactPlan } from "./impact";

const COMMANDS: Readonly<Record<string, readonly string[]>> = {
  lint: ["bun", "run", "lint"],
  format: ["bun", "run", "format:check"],
  "workspace-billing": ["bun", "scripts/check-workspace-billing-static.ts"],
  "path-rules": ["bun", "scripts/check-path-rules.ts"],
  "docs-refs": ["bun", "scripts/check-docs-refs.ts"],
  "doc-snippets": ["bun", "scripts/check-doc-snippets.ts"],
  "generated-fonts": ["bun", "run", "check:generated-fonts"],
  "public-hygiene": ["bun", "run", "check:public-hygiene"],
  "migration-ordinals": ["bun", "scripts/check-migration-ordinals.ts"],
  "migration-rls-backfills": ["bun", "scripts/check-migration-rls-backfills.ts"],
  "migration-lock-order": ["bun", "scripts/check-migration-lock-order.ts"],
  "migration-deployment-mode": ["bun", "scripts/check-migration-deployment-mode.ts"],
  "migration-online-safety": ["bun", "scripts/check-migration-online-safety.ts"],
  "migration-immutability": ["bun", "scripts/check-migration-immutability.ts"],
  "migration-previous-release": ["bun", "scripts/check-migration-previous-release.ts"],
  "migration-test-budgets": ["bun", "scripts/check-migration-test-budgets.ts"],
  "subscription-contract": ["bun", "run", "check:subscription-contract"],
  "publish-closure": ["bun", "scripts/publish-closure-guard.ts"],
  "public-api": ["bun", "scripts/public-api/check.ts"],
  "development-bootstrap": ["bun", "scripts/check-development-bootstrap.ts"],
};

function exampleBuildCommands(projects: readonly string[]): string[][] {
  return projects.map((project) => {
    if (!/^examples\/[^/]+$/.test(project)) {
      throw new Error(`invalid example build project: ${project}`);
    }
    if (!lstatSync(project).isDirectory()) {
      throw new Error(`example build project is not a directory: ${project}`);
    }
    return ["bun", "run", "--cwd", project, "build"];
  });
}

async function runCommand(
  command: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const child = Bun.spawn([...command], {
    cwd: process.cwd(),
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const status = await child.exited;
  if (status !== 0) process.exit(status);
}

async function main(): Promise<void> {
  const planIndex = process.argv.indexOf("--plan");
  const planPath = planIndex >= 0 ? process.argv[planIndex + 1] : undefined;
  const excluded = new Set<string>();
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === "--exclude" && process.argv[index + 1]) {
      excluded.add(process.argv[++index] as string);
    }
  }
  if (!planPath) {
    throw new Error(
      "usage: run-guards-plan.ts --plan <json> [--exclude <guard>]... [--scope-scans-to-changes]",
    );
  }
  // PR fast checks: whole-tree scans whose findings are per file (today the
  // legacy subscription runtime scan) read only the plan's changed files.
  const env = process.argv.includes("--scope-scans-to-changes")
    ? { ...process.env, OPENGENI_GUARD_SCOPE_PLAN: planPath }
    : process.env;
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as ImpactPlan;
  if (
    plan.schemaVersion !== 1 ||
    !Array.isArray(plan.guards) ||
    !Array.isArray(plan.exampleBuildProjects)
  ) {
    throw new Error("unsupported or malformed impact plan");
  }
  for (const guard of plan.guards) {
    if (excluded.has(guard)) {
      process.stdout.write(`[guard] ${guard} deferred to its output-producing job\n`);
      continue;
    }
    if (guard === "example-builds") {
      for (const command of exampleBuildCommands(plan.exampleBuildProjects)) {
        process.stdout.write(`[guard] example build: ${command[3]}\n`);
        await runCommand(command);
      }
      continue;
    }
    let command = COMMANDS[guard];
    if (!command) throw new Error(`unknown impact-plan guard: ${guard}`);
    if (
      guard === "publish-closure" &&
      plan.buildPackages.some((name) => name === "@opengeni/sdk" || name === "@opengeni/react")
    ) {
      command = [...command, "--require-client-dist"];
    }
    process.stdout.write(`[guard] ${guard}\n`);
    await runCommand(command, env);
  }
  process.stdout.write(`[guard] passed: ${plan.guards.join(", ") || "none"}\n`);
}

await main();
