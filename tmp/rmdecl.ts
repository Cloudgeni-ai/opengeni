// rmdecl.ts <file> <name...>: delete top-level declarations with their doc comment
import { readFileSync, writeFileSync } from "fs";
const { parseSync } = await import("/work/oq/t/node_modules/oxc-parser/src-js/index.js");
const [file, ...names] = process.argv.slice(2) as string[];
let s = readFileSync(file!, "utf8");
for (const name of names) {
  const { program, comments } = parseSync(file!, s) as any;
  const n = program.body.find((x: any) => { const d = x.declaration ?? x; return d.id?.name === name || d.declarations?.some((y: any) => y.id.name === name); });
  if (!n) { console.log("missing", name); process.exitCode = 1; continue; }
  let start = n.start; const all = comments.filter((c: any) => c.end <= n.start).reverse();
  for (const c of all) { if (/^\s*$/.test(s.slice(c.end, start)) && !/\n\s*\n/.test(s.slice(c.end, start))) start = c.start; else break; }
  let end = n.end; while (s[end] === "\n") end++;
  s = s.slice(0, start) + s.slice(end);
}
writeFileSync(file!, s.replace(/\n+$/, "\n"));
