// expnames.ts <entry file>: exported names (values and types), following relative `export *`
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
const { parseSync } = await import("oxc-parser");
const out = new Set<string>();
const seen = new Set<string>();
const resolve = (from: string, s: string) => {
  const b = join(dirname(from), s);
  for (const c of [b, `${b}.ts`, `${b}.tsx`, b.replace(/\.js$/, ".ts"), b.replace(/\.js$/, ".tsx"), join(b, "index.ts"), join(b, "index.tsx")])
    if (existsSync(c) && statSync(c).isFile()) return c;
  throw new Error(`unresolved ${s} from ${from}`);
};
const visit = (f: string) => {
  if (seen.has(f)) return;
  seen.add(f);
  if (!/\.tsx?$/.test(f)) return;
  const r = parseSync(f, readFileSync(f, "utf8"));
  if (r.errors.length) throw new Error(`${f}: ${r.errors[0].message}`);
  for (const s of r.module.staticExports)
    for (const e of s.entries) {
      if (e.exportName.kind === "Name") out.add(e.exportName.name);
      else if (e.exportName.kind === "Default") out.add("default");
      else if (e.moduleRequest.value.startsWith(".")) visit(resolve(f, e.moduleRequest.value));
      else out.add(`* from ${e.moduleRequest.value}`);
    }
};
visit(process.argv[2]!);
console.log([...out].sort().join("\n"));
