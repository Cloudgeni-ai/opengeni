import {existsSync,readFileSync,readdirSync,statSync} from "fs"; import {dirname,join,relative,resolve} from "path"; import {execFileSync} from "child_process";
const M = resolve("node_modules/.bun"); const { parse } = require(`${M}/@babel+parser@7.29.8/node_modules/@babel/parser`);
export function graph(root0:string){const root=resolve(root0);
  const files=execFileSync("git",["ls-files","-co","--exclude-standard","*.ts","*.tsx","*.mts"],{cwd:root,encoding:"utf8",maxBuffer:1e8}).trim().split("\n").filter(f=>existsSync(join(root,f)));
  const set=new Set(files);const pk=new Map<string,any>();
  for(const base of ["packages","apps"])for(const d of readdirSync(join(root,base))){const f=join(root,base,d,"package.json");if(existsSync(f)){const p=JSON.parse(readFileSync(f,"utf8"));pk.set(p.name,{dir:join(base,d),p});}}
  const pick=(e:any):string|null=>typeof e==="string"?e:e?pick(e.default??e.import??e.bun??Object.values(e)[0]):null;
  const res=(from:string,s:string):string|null=>{let b:string;if(s.startsWith("."))b=join(dirname(from),s);else if(s.startsWith("@/")&&from.startsWith("apps/web"))b=join("apps/web/src",s.slice(2));else{const m=/^(@opengeni\/[^/]+|opengeni)(\/.*)?$/.exec(s);if(!m||!pk.has(m[1]!))return "ext:"+s;const {dir,p}=pk.get(m[1]!);const sub="."+(m[2]??"");let t=pick(p.exports?.[sub]);if(!t)for(const k in p.exports??{})if(k.includes("*")){const a=k.split("*")[0]!;if(sub.startsWith(a))t=pick(p.exports[k])!.replace("*",sub.slice(a.length));}if(!t)return "unres:"+s;b=join(dir,t);}
    for(const c of [b,b.replace(/\.js$/,".ts"),b.replace(/\.js$/,".tsx"),b+".ts",b+".tsx",b+"/index.ts",b+"/index.tsx"])if(set.has(c))return c;return "unres:"+s;};
  const g=new Map<string,Set<string>>();
  for(const f of files){const o=new Set<string>();g.set(f,o);const a=parse(readFileSync(join(root,f),"utf8"),{sourceType:"module",plugins:["typescript","jsx","decorators"],errorRecovery:true});
    for(const n of a.program.body as any[]){if(!n.source||n.importKind==="type"||n.exportKind==="type")continue;if(n.specifiers?.length&&n.specifiers.every((s:any)=>s.importKind==="type"||s.exportKind==="type"))continue;o.add(res(f,n.source.value)!);}}
  return {g,pk};}
export function scc(g:Map<string,Set<string>>){let i=0;const idx=new Map<string,number>(),low=new Map<string,number>(),st:string[]=[],on=new Set<string>(),out:string[][]=[];
  for(const r of g.keys()){if(idx.has(r))continue;const work:[string,Iterator<string>][]=[];const push=(v:string)=>{idx.set(v,i);low.set(v,i++);st.push(v);on.add(v);work.push([v,g.get(v)![Symbol.iterator]()])};push(r);
    while(work.length){const [v,it]=work.at(-1)!;const n=it.next();if(!n.done){const w=n.value;if(!g.has(w))continue;if(!idx.has(w))push(w);else if(on.has(w))low.set(v,Math.min(low.get(v)!,idx.get(w)!));}
      else{work.pop();if(work.length)low.set(work.at(-1)![0],Math.min(low.get(work.at(-1)![0])!,low.get(v)!));if(low.get(v)===idx.get(v)){const c:string[]=[];let w;do{w=st.pop()!;on.delete(w);c.push(w)}while(w!==v);if(c.length>1)out.push(c.sort())}}}}
  return out;}
export const reach=(g:Map<string,Set<string>>,s:string)=>{const seen=new Set([s]);const q=[s];while(q.length)for(const w of g.get(q.pop()!)??[])if(!seen.has(w)){seen.add(w);q.push(w)}return seen;};
if(import.meta.main){const A=graph(process.argv[2]!),B=graph(process.argv[3]!);
  const ca=scc(A.g),cb=scc(B.g);console.log("cycles",ca.length,cb.length,"files in cycles",ca.flat().length,cb.flat().length);
  const ka=new Set(ca.map(c=>c.join()));const inA=new Set(ca.flat()),inB=new Set(cb.flat());for(const c of cb)if(!ka.has(c.join()))console.log("NEW/CHANGED CYCLE",c.length,"new members",c.filter(f=>!inA.has(f)).slice(0,20).join(" "));
  console.log("left cycles",[...inA].filter(f=>!inB.has(f)).join(" "));
  const size=(root:string,s:Set<string>)=>[...s].filter(f=>!f.includes(":")).reduce((t,f)=>t+statSync(join(root,f)).size,0);
  const un=[...B.g.values()].flatMap(s=>[...s]).filter(x=>x.startsWith("unres:"));const uo=new Set([...A.g.values()].flatMap(s=>[...s]).filter(x=>x.startsWith("unres:")));console.log("unresolved new",un.filter(x=>!uo.has(x)));
  const pick=(e:any):string|null=>typeof e==="string"?e:e?pick(e.default??e.import??e.bun??Object.values(e)[0]):null;
  const eps=new Map<string,string>();for(const [n,{dir,p}] of B.pk){for(const k in p.exports??{}){const t=pick(p.exports[k]);if(t&&!t.includes("*"))eps.set(n+k.slice(1),join(dir,t))}}
  for(const f of ["apps/web/src/main.tsx","apps/api/src/index.ts","apps/api/src/server.ts","apps/api/src/main.ts","apps/worker/src/index.ts","apps/worker/src/worker.ts","apps/worker/src/workflows.ts","apps/worker/src/workflows/index.ts","apps/site-gateway/src/index.ts"])if(B.g.has(f))eps.set(f,f);
  for(const f of B.g.keys())if(/^packages\/react\/src\/(app|ui)\/.*\.tsx$/.test(f)&&A.g.has(f)&&!f.includes(".test."))eps.set("@opengeni/react:"+f,f);
  for(const [n,f] of eps){if(!A.g.has(f)||!B.g.has(f))continue;const a=reach(A.g,f),b=reach(B.g,f);const ext=[...b].filter(x=>x.startsWith("ext:")&&!a.has(x));const d=[...b].filter(x=>!x.includes(":")&&!a.has(x));const sa=size(process.argv[2]!,a),sb=size(process.argv[3]!,b);
    if(ext.length||sb-sa>18000)console.log(n,"files",a.size,"→",b.size,"KB",(sa/1024)|0,"→",(sb/1024)|0,"NEW EXT",ext.join(",")," + ",d.slice(0,8).join(" "));}
}
