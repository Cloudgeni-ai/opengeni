// bun mutin.ts <file> <exact> <replacement> <test files…>: applies one mistake, runs the tests, restores the file.
const [file, a, b, ...tests] = process.argv.slice(2);
const old = await Bun.file(file!).text();
if (old.split(a!).length !== 2) throw new Error("must occur once: " + a);
try {
  await Bun.write(file!, old.replace(a!, () => b!));
  const r = Bun.spawnSync(["bun", "test", ...tests], { stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  console.log(r.exitCode === 0 ? "MISSED" : "caught", "|", a!.slice(0, 60), "=>", b!.slice(0, 40), "|", [...new Set(out.match(/^\(fail\).*$/gm) ?? [])].map((l) => l.slice(7, 90)).join("; "));
} finally { await Bun.write(file!, old); }
