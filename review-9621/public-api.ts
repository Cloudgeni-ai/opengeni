import {existsSync,readFileSync,readdirSync,statSync} from "fs"; import {dirname,join,relative,resolve} from "path"; const M = resolve("node_modules/.bun"); const { parse } = require(`${M}/@babel+parser@7.29.8/node_modules/@babel/parser`);
function surface(root:string){
  const cache=new Map<string,Set<string>>();const pk=new Map<string,any>();
  for(const base of ["packages","apps"])for(const d of readdirSync(join(root,base))){const f=join(root,base,d,"package.json");if(existsSync(f)){const p=JSON.parse(readFileSync(f,"utf8"));pk.set(p.name,{dir:join(root,base,d),p});}}
  const pick=(e:any):string|null=>typeof e==="string"?e:e?pick(e.types??e.bun??e.import??e.default??Object.values(e)[0]):null;
  const res=(from:string,s:string):string|null=>{
    let b:string; if(s.startsWith("."))b=join(dirname(from),s); else{const m=/^(@opengeni\/[^/]+|opengeni)(\/.*)?$/.exec(s);if(!m||!pk.has(m[1]!))return null;const {dir,p}=pk.get(m[1]!);const sub="."+(m[2]??"");let t=pick(p.exports?.[sub]);if(!t)for(const k in p.exports??{})if(k.includes("*")){const [a,z]=k.split("*");if(sub.startsWith(a!)&&sub.endsWith(z!))t=pick(p.exports[k])!.replace("*",sub.slice(a!.length,z?-z.length:undefined));}if(!t)return null;b=join(dir,t);}
    for(const c of [b,b.replace(/\.js$/,".ts"),b.replace(/\.js$/,".tsx"),b+".ts",b+".tsx",b+"/index.ts",b+"/index.tsx"])if(existsSync(c)&&statSync(c).isFile())return c;return null;};
  const names=(f:string):Set<string>=>{const h=cache.get(f);if(h)return h;const o=new Set<string>();cache.set(f,o);
    if(!/\.[mc]?tsx?$/.test(f))return o;
    const a=parse(readFileSync(f,"utf8"),{sourceType:"module",plugins:["typescript","jsx","decorators"] as any,errorRecovery:true});
    for(const n of a.program.body as any[]){
      if(n.type==="ExportAllDeclaration"){const t=res(f,n.source.value);if(t)for(const x of names(t)){if(x!=="default")o.add(x)}else o.add("*"+n.source.value);}
      else if(n.type==="ExportDefaultDeclaration")o.add("default");
      else if(n.type==="ExportNamedDeclaration"){for(const s of n.specifiers)o.add(s.exported.name??s.exported.value);const d=n.declaration;if(d){if(d.id)o.add(d.id.name);for(const v of d.declarations??[]){if(v.id.name)o.add(v.id.name);for(const p of v.id.properties??[])o.add(p.value?.name)}}}}
    return o;};
  const out=new Map<string,Set<string>>();
  for(const [n,{dir,p}] of pk){if(p.private)continue;const ex=p.exports??{".":p.main??p.types};for(const k in ex){const t=pick(ex[k]);if(!t)continue;
    if(k.includes("*")){const [a,z]=t.split("*");const d=join(dir,dirname(a+"x"));const walk=(q:string)=>{for(const e of readdirSync(q,{withFileTypes:true})){const g=join(q,e.name);if(e.isDirectory())walk(g);else{const r="./"+relative(dir,g);if(r.startsWith(a!)&&r.endsWith(z!)&&!r.includes(".test."))out.set(n+k.slice(1).replace("*",r.slice(a!.length,-z!.length)),names(g))}}};if(existsSync(d))walk(d);}
    else{const g=join(dir,t);if(existsSync(g))out.set(n+k.slice(1),names(g));else out.set(n+k.slice(1)+" (missing "+t+")",new Set())}}}
  return out;}
const A=surface(process.argv[2]!),B=surface(process.argv[3]!);
console.log("entry points",A.size,B.size,"names",[...A.values()].reduce((s,x)=>s+x.size,0),"missing",[...A.keys()].filter(k=>k.includes("missing")).length);
for(const [k,v] of A){const w=B.get(k);if(!w){console.log("ENTRY GONE",k);continue}const g=[...v].filter(x=>!w.has(x)),p=[...w].filter(x=>!v.has(x));if(g.length)console.log("gone",k,g.join(" "));if(p.length)console.log("  added",k,p.join(" ").slice(0,300));}
for(const k of B.keys())if(!A.has(k))console.log("ENTRY NEW",k);
