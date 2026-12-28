/** C1 targeted mutation evidence. Run in an otherwise idle checkout:
 * OPENGENI_REQUIRE_REAL_DB=1 OPENGENI_TEST_PG_URL=<local test cluster>
 * bun scripts/test-subscription-serving-policy-mutations.ts <evidence-directory>
 *
 * Mechanical, exact-anchor mutations only; each source is restored in finally.
 * The RLS mutation changes only the disposable test database's schema, through
 * fixture setup, never a migration or an assertion. No external model calls.
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { mutationDrift } from "./source-mutation";
import {
  configTests,
  contractTests,
  dbTests,
  projectionTests,
  servingPolicyMutations as mutations,
} from "./subscription-serving-policy-mutations";

const output = process.argv[2];
const url = new URL(process.env.OPENGENI_TEST_PG_URL ?? "postgres://invalid");
if (
  !output ||
  process.env.OPENGENI_REQUIRE_REAL_DB !== "1" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
) {
  throw new Error("Specify an evidence directory and a real LOCAL PostgreSQL test cluster");
}
const outputDirectory = resolve(output);
mkdirSync(outputDirectory, { recursive: true });

async function runTest(testFile: string, testName?: string) {
  const process = Bun.spawn(
    ["bun", "test", `./${testFile}`, ...(testName ? ["--test-name-pattern", testName] : [])],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, text: `${stdout}\n${stderr}` };
}

async function restoreMutation(
  file: ReturnType<typeof Bun.file>,
  original: string,
  mutated: string,
) {
  if ((await file.text()) !== mutated)
    throw new Error("Concurrent edit detected: refusing to overwrite mutation source");
  await Bun.write(file, original);
}

// Before anything runs, so that no mutation is skipped or tests nothing.
for (const mutation of mutations) {
  const drift = await mutationDrift(mutation);
  if (drift) throw new Error(`${mutation.id}: ${drift}`);
}
// A passing baseline prevents unavailable fixtures/import errors counting as kills.
for (const testFile of [contractTests, configTests, projectionTests, dbTests]) {
  const result = await runTest(testFile);
  await Bun.write(
    resolve(outputDirectory, `baseline-${testFile.replaceAll("/", "-")}.log`),
    result.text,
  );
  if (result.exitCode !== 0) throw new Error(`Baseline failed: ${testFile}`);
}
const results: Array<{ id: string; testName: string; killed: boolean }> = [];
for (const mutation of mutations) {
  const file = Bun.file(mutation.file);
  const original = await file.text();
  const mutated = original.replace(mutation.before, mutation.after);
  try {
    await Bun.write(file, mutated);
    const result = await runTest(mutation.testFile, mutation.testName);
    await Bun.write(resolve(outputDirectory, `${mutation.id}.log`), result.text);
    const killed =
      result.exitCode !== 0 &&
      result.text
        .split("\n")
        .some((line) => line.includes("(fail)") && line.includes(mutation.testName));
    results.push({ id: mutation.id, testName: mutation.testName, killed });
    console.log(`${killed ? "KILLED" : "SURVIVED"} ${mutation.id}: ${mutation.testName}`);
    if (!killed)
      throw new Error(`Targeted mutation survived (or unrelated failure): ${mutation.id}`);
  } finally {
    await restoreMutation(file, original, mutated);
  }
}
await Bun.write(resolve(outputDirectory, "results.json"), JSON.stringify(results, null, 2));
console.log(
  `${results.length}/${mutations.length} targeted mutations killed; source bytes restored.`,
);
