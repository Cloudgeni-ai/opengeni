/** B1 no-network/local-PostgreSQL mutation evidence. Mechanical mutations
 * restore exact source bytes in finally. Run only in an idle checkout:
 * OPENGENI_REQUIRE_REAL_DB=1 OPENGENI_TEST_PG_URL=<local cluster>
 * bun scripts/test-subscription-failover-mutations.ts <evidence-directory>
 * The full PostgreSQL file preserves its rolling-index fixture sequence.
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { mutationDrift } from "./source-mutation";
import { mutations, pg, unit } from "./subscription-failover-mutations";

const output = process.argv[2];
const url = new URL(process.env.OPENGENI_TEST_PG_URL ?? "postgres://invalid");
if (
  !output ||
  process.env.OPENGENI_REQUIRE_REAL_DB !== "1" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
)
  throw new Error("Specify an evidence directory and a real LOCAL PostgreSQL cluster");
const directory = resolve(output);
mkdirSync(directory, { recursive: true });
async function run(testFile: string) {
  const child = Bun.spawn(["bun", "test", `./${testFile}`], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, text: `${stdout}\n${stderr}` };
}
async function restore(file: ReturnType<typeof Bun.file>, original: string, mutated: string) {
  if ((await file.text()) !== mutated)
    throw new Error("Concurrent source edit: refusing restoration");
  await Bun.write(file, original);
}
// Before anything runs, so that no mutation is skipped or tests nothing.
for (const mutation of mutations) {
  const drift = await mutationDrift(mutation);
  if (drift) throw new Error(`${mutation.id}: ${drift}`);
}
for (const file of [unit, pg]) {
  const result = await run(file);
  await Bun.write(resolve(directory, `baseline-${file.split("/").at(-1)}.log`), result.text);
  if (result.exitCode !== 0) throw new Error(`Baseline failed: ${file}`);
}
const results: Array<{ id: string; testName: string; killed: boolean }> = [];
for (const mutation of mutations) {
  const file = Bun.file(mutation.file);
  const original = await file.text();
  const mutated = original.replace(mutation.before, mutation.after);
  try {
    await Bun.write(file, mutated);
    const result = await run(mutation.testFile);
    await Bun.write(resolve(directory, `${mutation.id}.log`), result.text);
    const killed =
      result.exitCode !== 0 &&
      result.text
        .split("\n")
        .some((line) => line.includes("(fail)") && line.includes(mutation.testName));
    results.push({ id: mutation.id, testName: mutation.testName, killed });
    console.log(`${killed ? "KILLED" : "SURVIVED"} ${mutation.id}: ${mutation.testName}`);
    if (!killed)
      throw new Error(`Mutation survived or failed outside intended case: ${mutation.id}`);
  } finally {
    await restore(file, original, mutated);
  }
}
await Bun.write(resolve(directory, "results.json"), JSON.stringify(results, null, 2));
