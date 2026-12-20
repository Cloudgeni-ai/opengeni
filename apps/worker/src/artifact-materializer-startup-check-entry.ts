import {
  checkEditableArtifactMaterializerStartup,
  type EditableArtifactStartupCheckIsolation,
} from "./editable-artifact-materializer-startup-check";

/**
 * Starts the codec child many times under the production limits, for the
 * configured memory budget and the smallest allowed one, and exits non-zero
 * if any start failed. The image build runs it with `--isolation=limits-only`
 * and CI runs it in the built image with `--isolation=sandbox`.
 *
 *   bun artifact-materializer-startup-check-entry.js --isolation=sandbox --runs=200
 */
export async function runArtifactMaterializerStartupCheck(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const flags = new Map<string, string>();
  for (const argument of argv) {
    const match = /^--([a-z-]+)=(.+)$/u.exec(argument);
    if (!match) throw new Error(`Unknown start-up check argument: ${argument}`);
    flags.set(match[1]!, match[2]!);
  }
  const isolation = flags.get("isolation") ?? "sandbox";
  if (isolation !== "sandbox" && isolation !== "limits-only") {
    throw new Error("--isolation must be sandbox or limits-only");
  }
  const results = await checkEditableArtifactMaterializerStartup({
    environment,
    isolation: isolation as EditableArtifactStartupCheckIsolation,
    runs: Number(flags.get("runs") ?? "200"),
    parallelism: Number(flags.get("parallelism") ?? "2"),
    log: (line) => console.log(line),
  });
  let failed = false;
  for (const result of results) {
    if (result.failures === 0) continue;
    failed = true;
    console.error(
      `${result.failures}/${result.runs} starts failed with memory budget ${result.memoryLimitBytes} under ${result.limits}:`,
    );
    for (const message of result.failureMessages) console.error(`  ${message}`);
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await runArtifactMaterializerStartupCheck(process.argv.slice(2));
}
