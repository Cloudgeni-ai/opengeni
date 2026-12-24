for (const d of process.argv.slice(2)) for (const s of ["before","after"]) { const j: any = await Bun.file(`${d}/${s}.json`).json().catch(()=>null); if(!j) continue;
 const list: any[] = Array.isArray(j) ? j : Object.entries(j).map(([name, v]: any) => ({ name, ...v }));
 for (const c of list) { const n = c.name ?? c.chat ?? c.key; if (!String(n).includes("while the answer")||!String(n).includes("stopped")) continue; const u=c.rows?.usage; console.log(d.split("/").pop(), s, n, JSON.stringify((u??[]).map((r:any)=>[r.output_tokens,r.response_status,r.usage_estimated])), c.requests?.length); } }
