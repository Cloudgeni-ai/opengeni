const r=JSON.parse(await Bun.file(process.argv[2]!).text());
const k:any={};for(const m of r.moved)k[m.kind]=(k[m.kind]??0)+1;console.log(k);
const g=new Map<string,any>();
for(const m of r.moved){if(m.kind==="FunctionDeclaration"&&!/instanceof|Map\(|Set\(/.test(m.src))continue;const e=g.get(m.new)??{n:0,src:m.src,kind:m.kind,olds:[]};e.n++;e.olds.push(m.old);g.set(m.new,e)}
for(const [n,e] of g)console.log(`\n* ${n} ×${e.n} ${e.kind}\n   from ${e.olds.slice(0,6).join(", ")}\n   ${e.src.slice(0,330).replace(/\n/g,"\n   ")}`);
console.log("GONE", r.gone.length,"EXPORTSGONE",r.exportsGone.length);
console.log(r.exportsGone.join("\n"));
