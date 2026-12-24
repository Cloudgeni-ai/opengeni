// prune-lint.ts <root>: removes the top-level names lint reports as never used, until lint reports none
import { readFileSync as r, writeFileSync as w, unlinkSync } from "fs"; import { spawnSync } from "child_process"; const { parseSync } = await import("oxc-parser"); const root = process.argv[2]!;
for (let round = 0; round < 6; round++) { const out = spawnSync("bun", ["lint", "--no-script", "--max-warnings=0", "."], { cwd: root, encoding: "utf8", maxBuffer: 1e8 }); const text = out.stdout + out.stderr; const by = new Map<string, Set<string>>();
  for (const m of text.matchAll(/error: \w+ '([\w$]+)' is (?:imported|declared) but never used[^\n]*\n\s+at ([^:\n]+):/g)) (by.get(m[2]!) ?? by.set(m[2]!, new Set()).get(m[2]!)!).add(m[1]!);
  if (!by.size) { console.log("clean after", round); break; }
  for (const [f, names] of by) { const p = `${root}/${f}`; let s = r(p, "utf8"); const res = parseSync(p, s); const body = res.program.body as any[]; const cut: [number, number][] = [];
    for (const st of body) { if (st.type === "ImportDeclaration") { const dead = st.specifiers.filter((x: any) => names.has(x.local.name)); if (!dead.length) continue; if (dead.length === st.specifiers.length) cut.push([st.start, st.end + 1]); else for (const x of dead) { const m = /^\s*,\s*/.exec(s.slice(x.end)); cut.push([x.start, x.end + (m?.[0].length ?? 0)]); } }
      else if ((st.type === "VariableDeclaration" && st.declarations.every((d: any) => names.has(d.id.name))) || (st.type === "FunctionDeclaration" && names.has(st.id.name))) { const c = (res.comments as any[]).filter((c) => c.end <= st.start && s.slice(c.end, st.start).trim() === "" && !/\n\s*\n/.test(s.slice(c.end, st.start))).at(-1); let a = c && c.value.startsWith("*") ? c.start : st.start; cut.push([a, st.end + 1]); } }
    if (!cut.length) { console.log("LEFT", f, [...names].join()); continue; }
    for (const [a, b] of cut.sort((x, y) => y[0] - x[0])) s = s.slice(0, a) + s.slice(b); console.log(f, [...names].join());
    if (!parseSync(p, s).program.body.length) { unlinkSync(p); console.log("emptied", f); } else w(p, s); spawnSync("bun", ["fmt", "--no-script", f], { cwd: root }); } }
