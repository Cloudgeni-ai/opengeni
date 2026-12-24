// run-tests.ts <root> <list-file> <concurrency> <out.json>: one bun process per test file, hermetic env like the unit shard
import { sanitizedTestEnvironment } from "/work/oq/base/scripts/ci/run-unit-shard";
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from "fs";
const [root, list, conc, out] = process.argv.slice(2) as [string, string, string, string];
// RESUME=1: skip files that already passed on this exact tree, kept in <out>.<tree>.done
const tree = Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"], { cwd: root }).stdout.toString().trim(); const doneFile = `${out}.${tree}.done`;
const passed = new Set(process.env.RESUME && existsSync(doneFile) ? readFileSync(doneFile, "utf8").trim().split("\n") : []);
const files = readFileSync(list, "utf8").trim().split("\n").filter((f) => !passed.has(f)); if (passed.size) console.log("already passed", passed.size); const env = { ...sanitizedTestEnvironment({ ...process.env, OPENGENI_REQUIRE_REAL_DB: "1" }), ...JSON.parse(process.env.EXTRA_ENV ?? "{}") };
const res: Record<string, any> = {}; let i = 0; const t0 = Date.now(); mkdirSync(out + ".logs", { recursive: true });
await Promise.all(Array.from({ length: +conc }, async () => { while (i < files.length) { const f = files[i++]!; const s = Date.now();
  const p = Bun.spawn(["bun", "test", "--no-orphans", "--max-concurrency=1", "--timeout=60000", "./" + f], { cwd: root, env, stdout: "pipe", stderr: "pipe" }); const k = setTimeout(() => p.kill(9), 2_400_000);
  const [a, b] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); const code = await p.exited; clearTimeout(k); const txt = b + a;
  const n = (w: string) => +(txt.match(new RegExp(`^ (\\d+) ${w}$`, "m"))?.[1] ?? 0);
  res[f] = { code, pass: n("pass"), fail: n("fail"), skip: n("skip"), s: Math.round((Date.now() - s) / 1000) };
  if (!code) appendFileSync(doneFile, f + "\n");
  if (code) { writeFileSync(`${out}.logs/${f.replaceAll("/", "__")}.log`, txt); console.log("FAIL", f, code, res[f].pass, res[f].fail); }
  if (Object.keys(res).length % 100 === 0) { console.log(Object.keys(res).length, "/", files.length, Math.round((Date.now() - t0) / 1000) + "s"); writeFileSync(out, JSON.stringify(res)); } } }));
writeFileSync(out, JSON.stringify(res)); console.log("done", files.length, "failed", Object.values(res).filter((r) => r.code).length, Math.round((Date.now() - t0) / 1000) + "s");
