#!/usr/bin/env bun
// Installs the pinned test tools a CI job's tests need before they run, and
// exports the variables that name them (OPENGENI_PROMTOOL_3_5_0 and so on).
// testTool() refuses to download on a CI runner, so a test never depends on
// a release host answering while it runs. The tools come from the Actions
// cache (.github/actions/test-tools); only a cache miss reaches the release
// host, here, once, checked against the sha256 pinned in test-tools.json.
import { appendFileSync } from "node:fs";
import {
  installTestTool,
  PINNED_TEST_TOOLS,
  testToolVariables,
  type TestToolId,
} from "../../deploy/helm/opengeni/test/queue-demand-tooling";

export function isTestToolId(id: string): id is TestToolId {
  return Object.hasOwn(PINNED_TEST_TOOLS, id);
}

/** Installs each tool under `root`; returns the `NAME=path` lines to export. */
export async function prepareTestTools(
  ids: readonly string[],
  root: string,
  install: (id: TestToolId, root: string) => Promise<string> = installTestTool,
): Promise<string[]> {
  if (ids.length === 0) throw new Error("name at least one test tool");
  const unknown = ids.filter((id) => !isTestToolId(id));
  if (unknown.length > 0)
    throw new Error(
      `unknown test tool ${unknown.join(", ")}; test-tools.json pins ${Object.keys(PINNED_TEST_TOOLS).join(", ")}`,
    );
  const lines: string[] = [];
  for (const id of ids as TestToolId[]) {
    const binary = await install(id, root);
    for (const name of testToolVariables(id)) lines.push(`${name}=${binary}`);
  }
  return lines;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] !== "--root" || !args[1])
    throw new Error("usage: prepare-test-tools.ts --root <directory> <tool id>...");
  const lines = await prepareTestTools(args.slice(2), args[1]);
  for (const line of lines) console.log(`[prepare-test-tools] ${line}`);
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${lines.join("\n")}\n`);
}
