#!/usr/bin/env bun
/**
 * Opengeni evals: run a suite's cases against one or more arms, grade every
 * trial, and compare the arms.
 *
 *   bun run eval suites
 *   bun run eval <suite> list [--cases SPEC]
 *   bun run eval <suite> run --out DIR [--arms SPEC] [--trials 3] [--cases all]
 *   bun run eval <suite> report --out DIR
 *   bun run eval <suite> regrade --out DIR
 *
 * Run options: --model, --effort, --max-usd (per trial), --budget-usd (whole
 * run), --concurrency (default 2), --workspace, --cases-dir, --dry-run.
 *
 * See scripts/evals/README.md and docs/evals.md.
 */
import { join } from "node:path";
import { parseArms } from "./core/arms";
import {
  connectFromEnv,
  countFlag,
  regradeSuite,
  runSuite,
  selectCases,
  usdMicros,
  reportSuite,
} from "./core/runner";
import { SUITES } from "./suites";

/** Options that take a value. */
const VALUE_OPTIONS = new Set([
  "arms",
  "cases",
  "cases-dir",
  "concurrency",
  "effort",
  "max-usd",
  "budget-usd",
  "model",
  "out",
  "trials",
  "workspace",
]);
/** Options that are on or off. */
const SWITCHES = new Set(["dry-run"]);

/**
 * `--name value` or `--name=value`. An unknown option, a repeated one, a
 * missing value or a stray argument is refused, so a misspelled usage limit
 * or budget never silently runs without it.
 */
export function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (flags.has(name)) throw new Error(`--${name} is given twice`);
    if (SWITCHES.has(name)) {
      if (value !== undefined && value !== "true" && value !== "false") {
        throw new Error(`--${name} takes no value (or =true, =false)`);
      }
      flags.set(name, value ?? "true");
      continue;
    }
    if (!VALUE_OPTIONS.has(name)) throw new Error(`unknown option --${name}`);
    if (value === undefined) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
    flags.set(name, value);
  }
  if (positional.length > 2) throw new Error(`unexpected argument "${positional[2]}"`);
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [suiteId, command = "list"] = positional;
  if (!suiteId || suiteId === "help" || suiteId === "suites") {
    if (suiteId !== "suites") {
      const source = await Bun.file(new URL(import.meta.url)).text();
      console.log(source.split("*/")[0]);
    }
    for (const suite of Object.values(SUITES)) console.log(`${suite.id}\t${suite.title}`);
    return;
  }
  const suite = SUITES[suiteId];
  if (!suite) throw new Error(`no suite "${suiteId}"; known: ${Object.keys(SUITES).join(", ")}`);
  const casesDir = flags.get("cases-dir") ?? suite.casesDir;
  const outFlag = () => {
    const out = flags.get("out") ?? process.env.OPENGENI_EVAL_OUT;
    if (!out) throw new Error("set --out");
    return out;
  };

  if (command === "list") {
    for (const testCase of selectCases(suite.loadCases(casesDir), flags.get("cases"))) {
      console.log(`${testCase.id}\t${suite.describeCase(testCase)}`);
    }
    return;
  }
  if (command === "report") return reportSuite(suite, outFlag(), casesDir);
  if (command === "regrade") return regradeSuite(suite, outFlag(), casesDir);
  if (command !== "run") throw new Error(`unknown command "${command}"`);

  await runSuite({
    suite,
    cases: selectCases(suite.loadCases(casesDir), flags.get("cases")),
    arms: parseArms(flags.get("arms") ?? suite.defaultArms),
    trials: countFlag(flags.get("trials"), 3),
    casesDir,
    outDir:
      flags.get("out") ??
      join("eval-results", suite.id, new Date().toISOString().replace(/[:.]/g, "-")),
    options: {
      model: flags.get("model") ?? null,
      effort: flags.get("effort") ?? null,
      usageLimitMicros: usdMicros(flags.get("max-usd"), "max-usd"),
      timeoutMs: countFlag(process.env.OPENGENI_EVAL_TRIAL_TIMEOUT_MS, 45 * 60_000),
    },
    concurrency: countFlag(flags.get("concurrency"), 2),
    budgetMicros: usdMicros(flags.get("budget-usd"), "budget-usd"),
    dryRun: flags.get("dry-run") === "true",
    connect: () => connectFromEnv(flags.get("workspace")),
  });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
