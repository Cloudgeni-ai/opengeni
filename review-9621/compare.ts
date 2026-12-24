/**
 * Compares every top-level declaration and statement of two checkouts after types, comments and local
 * names are left out, and follows each name to its definition. Prints each pair of definitions whose own
 * code differs ("leaf"), and what else changed. Run in the new checkout: bun compare.ts <old> <new> <out.json> [files...]
 */
import { readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
const M = resolve("node_modules/.bun");
const { parse } = require(`${M}/@babel+parser@7.29.8/node_modules/@babel/parser`);
const traverse = require(`${M}/@babel+traverse@7.29.8/node_modules/@babel/traverse`).default;
type N = any; type Tok = string | { ref: [string, string] };
type Decl = { name: string; key: string; refs: string[]; src: string; kind: string; };
let parsed = 0;
type File = { decls: Map<string, () => Decl>; stmts: (() => Decl)[]; exports: Map<string, { local?: string; from?: string; name?: string }>; stars: string[]; imports: Map<string, { spec: string; name: string }>; sideImports: string[] };
const IGNORE = new Set(["type", "loc", "start", "end", "extra", "range", "leadingComments", "trailingComments", "innerComments", "comments", "typeAnnotation", "returnType", "typeParameters", "typeArguments", "superTypeParameters", "superTypeArguments", "implements", "accessibility", "readonly", "declare", "override", "definite", "importKind", "exportKind", "abstract", "errors", "tokens", "expression", "predicate"]);
class Tree {
  files = new Map<string, File>(); pkgs = new Map<string, { dir: string; exports: any }>();
  constructor(public root: string) {
    for (const g of ["packages", "apps", "examples"]) { if (!existsSync(join(root, g))) continue; for (const d of require("node:fs").readdirSync(join(root, g))) { const p = join(root, g, d, "package.json"); if (!existsSync(p)) continue; const j = JSON.parse(readFileSync(p, "utf8")); this.pkgs.set(j.name, { dir: join(g, d), exports: j.exports }); } }
  }
  asFile(p: string): string | null {
    const abs = join(this.root, p);
    const c = [p, p + ".ts", p + ".tsx", join(p, "index.ts"), join(p, "index.tsx"), p.replace(/\.js$/, ".ts"), p.replace(/\.js$/, ".tsx"), p.replace(/\.jsx$/, ".tsx"), p.replace(/\.mjs$/, ".mts")];
    void abs; for (const x of c) if (/\.(ts|tsx|mts)$/.test(x) && existsSync(join(this.root, x)) && statSync(join(this.root, x)).isFile()) return x; return null;
  }
  spec(spec: string, from: string): string | null {
    if (spec.startsWith(".")) return this.asFile(join(dirname(from), spec));
    if (spec.startsWith("@/")) { const m = from.match(/^(apps|packages|examples)\/[^/]+/); return m ? this.asFile(join(m[0], "src", spec.slice(2))) : null; }
    const parts = spec.split("/"), name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!, pkg = this.pkgs.get(name); if (!pkg) return null;
    const sub = "." + spec.slice(name.length); const pick = (v: any): string | null => typeof v === "string" ? v : v ? pick(v.bun) ?? pick(v.default) ?? pick(v.import) ?? pick(v.types) : null;
    const e = typeof pkg.exports === "string" && sub === "." ? pkg.exports : pick(pkg.exports?.[sub]); return e ? this.asFile(join(pkg.dir, e)) : null;
  }
  file(path: string): File {
    const have = this.files.get(path); if (have) return have;
    const code = readFileSync(join(this.root, path), "utf8");
    const ast = parse(code, { sourceType: "module", errorRecovery: true, plugins: ["typescript", "explicitResourceManagement", ...(path.endsWith(".tsx") ? ["jsx"] : [])] });
    const f: File = { decls: new Map(), stmts: [], exports: new Map(), stars: [], imports: new Map(), sideImports: [] }; this.files.set(path, f);
    const bind = new Map<N, any>(); let program: any;
    const see = (p: any) => { const b = p.scope.getBinding(p.node.name); if (b) bind.set(p.node, b); };
    traverse(ast, { Program(p: any) { program = p.scope; }, Identifier: see, JSXIdentifier: see });
    const ser = (top: N, self: string | null): Tok[] => {
      const out: Tok[] = []; const locals = new Map<any, number>();
      const id = (n: N) => {
        const b = bind.get(n); if (!b) { out.push(`G:${n.name}`); return; }
        if (b.scope === program) { if (n.name === self) out.push("SELF"); else out.push({ ref: [path, n.name] }); return; }
        if (!locals.has(b)) locals.set(b, locals.size); out.push(`L${locals.get(b)}`);
      };
      const key = (k: N, computed: boolean) => { if (computed) { out.push("["); v(k); } else if (k.type === "Identifier") out.push(`K:${k.name}`); else if (k.type === "StringLiteral") out.push(`K:${k.value}`); else v(k); };
      const fn = (n: N) => { out.push(`fn${n.async ? " async" : ""}${n.generator ? " gen" : ""}(`); for (const p of n.params) { if (p.type === "Identifier" && p.name === "this") continue; v(p); } out.push(")"); if (n.body.type === "BlockStatement") v(n.body); else { out.push("BlockStatement{", "ReturnStatement{"); v(n.body); out.push("}", "}"); } };
      const v = (n: N): void => {
        if (n === null || n === undefined) { out.push("~"); return; }
        if (Array.isArray(n)) { out.push("("); n.forEach(v); out.push(")"); return; }
        if (typeof n !== "object") { out.push(`#${typeof n}:${String(n)}`); return; }
        const t = n.type as string;
        switch (t) {
          case "TSAsExpression": case "TSSatisfiesExpression": case "TSNonNullExpression": case "TSTypeAssertion": case "ParenthesizedExpression": case "TSInstantiationExpression": return v(n.expression);
          case "TSTypeAliasDeclaration": case "TSInterfaceDeclaration": case "TSDeclareFunction": case "TSDeclareMethod": case "EmptyStatement": case "TSIndexSignature": return;
          case "Identifier": case "JSXIdentifier": return id(n);
          case "RegExpLiteral": out.push(`RE:${n.pattern}/${n.flags}`); return;
          case "StringLiteral": case "DirectiveLiteral": out.push(`S:${n.value}`); return;
          case "NumericLiteral": out.push(`N:${n.value}`); return;
          case "BigIntLiteral": out.push(`B:${n.value}`); return;
          case "TemplateElement": out.push(`T:${n.value.cooked ?? n.value.raw}`); return;
          case "JSXText": out.push(`J:${n.value.replace(/\s*\n\s*/g, "\n")}`); return;
          case "MemberExpression": case "OptionalMemberExpression": case "JSXMemberExpression": out.push(t.startsWith("Opt") ? `mem?${n.optional}` : "mem"); v(n.object); if (n.computed) { out.push("["); v(n.property); } else out.push(`K:${n.property.name ?? "#" + n.property.id?.name}`); return;
          case "JSXAttribute": out.push(`attr:${n.name.name?.name ?? n.name.name}`); v(n.value); return;
          case "ObjectProperty": out.push("prop"); key(n.key, n.computed); v(n.value); return;
          case "ObjectMethod": case "ClassMethod": case "ClassPrivateMethod": out.push(`method ${n.kind} ${n.static ?? false}`); if (n.key.type === "PrivateName") out.push(`#${n.key.id.name}`); else key(n.key, n.computed); fn(n); return;
          case "ClassProperty": case "ClassPrivateProperty": case "ClassAccessorProperty": if (n.declare) return; out.push(`field ${n.static ?? false}`); if (n.key.type === "PrivateName") out.push(`#${n.key.id.name}`); else key(n.key, n.computed); v(n.value); return;
          case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression": if (n.type === "FunctionDeclaration" && n !== top) { out.push("inner"); v(n.id); } fn(n); return;
          case "LabeledStatement": out.push(`label ${n.label.name}`); v(n.body); return;
          case "BreakStatement": case "ContinueStatement": out.push(`${t} ${n.label?.name ?? ""}`); return;
          case "MetaProperty": out.push(`${n.meta.name}.${n.property.name}`); return;
          case "TSEnumMember": out.push("enum"); key(n.id, false); v(n.initializer); return;
          case "TSParameterProperty": out.push("param-prop"); return v(n.parameter);
          case "PrivateName": out.push(`#${n.id.name}`); return;
        }
        out.push(`${t}{`);
        for (const k of Object.keys(n).sort()) { if (IGNORE.has(k) || (k === "optional" && !/Call/.test(t)) || (k === "body" && t === "File")) { if (!(k === "expression" && t !== "ArrowFunctionExpression")) continue; }
          const x = n[k]; if (x === null || x === undefined || (Array.isArray(x) && !x.length)) continue; if (k === "kind" || k === "operator" || typeof x !== "object") { out.push(`${k}=${String(x)}`); continue; } out.push(k); v(x); }
        out.push("}");
      };
      v(top); return out;
    };
    const root = this.root; const cut = (n: N) => [n.start, n.end] as any;
    const lazy = (make: () => { name: string; kind: string; toks: Tok[]; src: string }) => { const m = make(); const refs: string[] = []; const key = m.toks.map((t) => { if (typeof t === "string") return t; refs.push(t.ref[1]); return "@"; }).join("\u0001"); const [st, en] = m.src as unknown as [number, number]; const d = { name: m.name, kind: m.kind, key: new Bun.CryptoHasher("sha1").update(key).digest("base64"), refs, get src() { return readFileSync(join(root, path), "utf8").slice(st, en); } }; return () => d; };
    const declare = (d: N): string[] => {
      if (!d) return [];
      if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration" || d.type === "TSEnumDeclaration") { const name = d.id.name; f.decls.set(name, lazy(() => ({ name, kind: d.type, toks: d.type === "ClassDeclaration" ? ser({ ...d, id: null }, name) : ser(d, name), src: cut(d) }))); return [name]; }
      if (d.type === "VariableDeclaration" && !d.declare) { const all: string[] = []; for (const x of d.declarations) { const names: string[] = []; const w = (p: N) => { if (!p) return; if (p.type === "Identifier") names.push(p.name); else if (p.type === "ObjectPattern") p.properties.forEach((q: N) => w(q.type === "RestElement" ? q.argument : q.value)); else if (p.type === "ArrayPattern") p.elements.forEach(w); else if (p.type === "AssignmentPattern") w(p.left); else if (p.type === "RestElement") w(p.argument); }; w(x.id);
        for (const name of names) f.decls.set(name, lazy(() => ({ name, kind: /Function/.test(x.init?.type ?? "") ? "FunctionDeclaration" : `const ${x.init?.type}`, toks: [...(d.kind === "let" ? ["let"] : []), ...(x.id.type === "Identifier" ? [] : ser(x.id, null)), ...ser(x.init, name)], src: cut(x) }))); all.push(...names); } return all; }
      return [];
    };
    for (const s of ast.program.body) {
      if (s.type === "ImportDeclaration") { if (!s.specifiers.length) f.sideImports.push(s.source.value); if (s.importKind === "type") continue; for (const x of s.specifiers) if (x.importKind !== "type") f.imports.set(x.local.name, { spec: s.source.value, name: x.type === "ImportDefaultSpecifier" ? "default" : x.type === "ImportNamespaceSpecifier" ? "*" : x.imported.name ?? x.imported.value }); }
      else if (s.type === "ExportAllDeclaration") { if (s.exportKind !== "type") f.stars.push(s.source.value); }
      else if (s.type === "ExportNamedDeclaration") { if (s.declaration) { for (const n of declare(s.declaration)) f.exports.set(n, { local: n }); } else if (s.exportKind !== "type") for (const x of s.specifiers) if (x.exportKind !== "type") f.exports.set(x.exported.name ?? x.exported.value, s.source ? { from: s.source.value, name: x.type === "ExportNamespaceSpecifier" ? "*" : x.local.name } : { local: x.local.name }); }
      else if (s.type === "ExportDefaultDeclaration") { const d = s.declaration; if (d.type === "Identifier") f.exports.set("default", { local: d.name }); else { f.exports.set("default", { local: "default" }); f.decls.set("default", lazy(() => ({ name: "default", kind: d.type, toks: ser(d.type === "FunctionDeclaration" ? d : d, d.id?.name ?? null), src: cut(d) }))); if (d.id) f.exports.set("default", { local: "default" }); } }
      else if (/^(FunctionDeclaration|ClassDeclaration|TSEnumDeclaration|VariableDeclaration)$/.test(s.type)) declare(s);
      else if (!/^(TS|EmptyStatement)/.test(s.type)) f.stmts.push(lazy(() => ({ name: `line ${s.loc.start.line}`, kind: "stmt", toks: ser(s, null), src: cut(s) })));
    }
    traverse.cache.clear(); if (++parsed % 60 === 0) Bun.gc(true); if (parsed % 1000 === 0) console.error(parsed, (process.memoryUsage().rss / 1e9).toFixed(1)); return f;
  }
  /** The definition a top-level name of a file stands for. */
  def(path: string, name: string): [string, string] {
    const f = this.file(path); if (f.decls.has(name)) return [path, name];
    const i = f.imports.get(name); if (!i) return ["ext", `global:${name}`]; return this.exported(i.spec, path, i.name);
  }
  exported(spec: string, from: string, name: string): [string, string] {
    const target = this.spec(spec, from); if (!target) return ["ext", `${spec.startsWith(".") ? relative(".", join(dirname(from), spec)) : spec}#${name}`]; if (name === "*") return ["ns", target];
    return this.exportOf(target, name) ?? ["ext", `MISSING ${target}#${name}`];
  }
  exportOf(path: string, name: string, seen = new Set<string>()): [string, string] | null {
    if (seen.has(path)) return null; seen.add(path); const f = this.file(path), e = f.exports.get(name);
    if (e) return e.from ? this.exported(e.from, path, e.name!) : this.def(path, e.local!);
    for (const s of f.stars) { const t = this.spec(s, path); if (!t) continue; const r = this.exportOf(t, name, seen); if (r) return r; } return null;
  }
}
const [oldRoot, newRoot, outFile, ...only] = process.argv.slice(2);
const A = new Tree(resolve(oldRoot!)), B = new Tree(resolve(newRoot!));
const leaves = new Map<string, any>(); const memo = new Set<string>(); const moved = new Map<string, any>(); let decls = 0, work: [[string, string], [string, string], string][] = [];
const leaf = (k: string, o: any) => { const h = leaves.get(k); if (h) { h.users.push(o.user); return; } leaves.set(k, { ...o, users: [o.user] }); };
function pair(a: [string, string], b: [string, string], user: string) { work.push([a, b, user]); }
function cmpDecl(x: Decl, y: Decl, aw: string, bw: string, fa: string, fb: string, user: string) {
  decls++; const same = x.key === y.key;
  if (!same) { leaf(`${aw} -> ${bw}`, { old: aw, new: bw, oldSrc: x.src, newSrc: y.src, kind: x.kind, user, oldKey: x.key + "|" + x.refs, newKey: y.key + "|" + y.refs }); return; }
  x.refs.forEach((t, i) => pair(A.def(fa, t), B.def(fb, y.refs[i]!), `${fa}#${x.name}`));
}
function run() { while (work.length) { const [a, b, user] = work.pop()!; const k = `${a.join("#")} -> ${b.join("#")}`; if (memo.has(k)) continue; memo.add(k);
  if (a[0] === "ext" || b[0] === "ext" || a[0] === "ns" || b[0] === "ns") { if (k.split(" -> ")[0] !== k.split(" -> ")[1]) leaf(k, { old: a.join("#"), new: b.join("#"), kind: "ref", user }); continue; }
  const x = A.file(a[0]).decls.get(a[1])!(), y = B.file(b[0]).decls.get(b[1])!();
  if (a[0] !== b[0] || a[1] !== b[1]) moved.set(k, { old: a.join("#"), new: b.join("#"), kind: x.kind, user, src: /^const (?!Arrow|Function)/.test(x.kind) || x.kind === "ClassDeclaration" ? x.src.slice(0, 300) : "" });
  cmpDecl(x, y, a.join("#"), b.join("#"), a[0], b[0], user); } }
const gone: string[] = [], added: string[] = [], exportsGone: string[] = [], imports: string[] = [];
for (const path of only) {
  const o = existsSync(join(A.root, path)), n = existsSync(join(B.root, path)); if (!o || !n) { added.push(`${o ? "deleted" : "new"} file ${path}`); continue; }
  const f = A.file(path), g = B.file(path);
  for (const name of f.decls.keys()) if (g.decls.has(name)) pair([path, name], [path, name], path); else gone.push(`${path}#${name}`);
  for (const name of g.decls.keys()) if (!f.decls.has(name)) added.push(`${path}#${name}`);
  for (const name of f.exports.keys()) if (!B.exportOf(path, name)) exportsGone.push(`${path}#${name}`); else pair(A.exportOf(path, name)!, B.exportOf(path, name)!, `export ${path}#${name}`);
  if (f.stmts.length !== g.stmts.length) leaf(`${path} statements`, { old: String(f.stmts.length), new: String(g.stmts.length), kind: "count", user: path }); else f.stmts.forEach((s, i) => { run(); cmpDecl(s(), g.stmts[i]!(), `${path}@${s().name}`, `${path}@${g.stmts[i]!().name}`, path, path, path); });
  const im = (x: File) => [...x.sideImports, ...x.stars].join(); if (im(f) !== im(g)) imports.push(`${path}: ${im(f)} => ${im(g)}`);
  run();
}
writeFileSync(outFile!, JSON.stringify({ leaves: [...leaves.values()], moved: [...moved.values()], gone, added, exportsGone, imports }, null, 1));
console.log({ files: only.length, parsedOld: A.files.size, parsedNew: B.files.size, decls, pairs: memo.size, leaves: leaves.size, moved: moved.size, gone: gone.length, added: added.length, exportsGone: exportsGone.length, imports: imports.length });
