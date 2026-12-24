const r=JSON.parse(await Bun.file(process.argv[2]!).text());
const g=new Map<string,any[]>();
for(const l of r.leaves){const k=l.oldKey?l.oldKey.split("|")[0]+"=>"+l.newKey.split("|")[0]:"NOKEY"+l.old+l.new; (g.get(k)??g.set(k,[]).get(k)!).push(l)}
let i=0;
for(const ls of [...g.values()].sort((a,b)=>b.length-a.length)){const l=ls[0];console.log(`\n### ${++i} ×${ls.length} NEW ${l.new}\n  OLD: ${ls.map((x:any)=>x.old).join(", ")}\n--- old\n${l.oldSrc}\n--- new\n${l.newSrc}`)}
