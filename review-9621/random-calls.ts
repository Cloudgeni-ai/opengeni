import {tmpdir} from "os";import {join} from "path";const tmp=join(tmpdir(),`review-9621-${process.pid}.env`);import {createHash} from "crypto";import {existsSync,readFileSync,writeFileSync} from "fs";import vm from "vm";
const r=JSON.parse(readFileSync(process.argv[2]!,"utf8"));const t=new Bun.Transpiler({loader:"ts"});
const isRecord=(v:any)=>typeof v==="object"&&v!==null&&!Array.isArray(v);
const cache=new Map<string,any>();const imp=async(id:string)=>{const [f,n]=id.split("#");let m=cache.get(f!);if(!m){m=await import(process.cwd()+"/"+f);cache.set(f!,m)}return m[n!]};
const mk=(src:string)=>{const name=/function\s+(\w+)/.exec(src)![1];return new Function("createHash","existsSync","readFileSync","isRecord","hexDigest","normalizeError","crypto",t.transformSync(src.replace(/^export /,""))+`;return ${name};`)(createHash,existsSync,readFileSync,isRecord,(d:any)=>createHash("sha256").update(d).digest("hex"),(globalThis as any).__ne,crypto)};
(globalThis as any).__ne=await imp("packages/react/src/lib/error-message.ts#normalizeError");
const R=Math.random,pickv=(a:any[])=>a[(R()*a.length)|0];
const chars=["a","A","é","İ","ß","ŉ","ﬁ","😀","\ud800","\udc00","'","\"","\\","\n","\r","\u2028","\0"," ","\u00a0","$","&","<","-","=","0","f","F","K","ſ","ı","{","(","."];
const str=()=>Array.from({length:(R()*12)|0},()=>pickv(chars)).join("");
const hex=(n:number)=>Array.from({length:n},()=>pickv([..."0123456789abcdefABCDEF"])).join("");
const uuid=()=>`${hex(8)}-${hex(4)}-${pickv([..."012345678"])}${hex(3)}-${pickv([..."89abABc"])}${hex(3)}-${hex(12)}${pickv(["","","\n","x"])}`;
class C{x=1}; const other=vm.runInNewContext("({o:{a:1},a:[1],d:new Date(5),e:new Error('x')})");
const val=(d=0):any=>pickv([()=>null,()=>undefined,()=>0,()=>-0,()=>NaN,()=>R()*1e6,()=>1n,()=>true,()=>false,()=>str(),()=>"",()=>uuid(),()=>Symbol.for("q"),()=>()=>1,()=>Object.assign(()=>1,{status:5}),()=>new Date(R()*1e13),()=>new Date(NaN),()=>new Date(8.64e15),()=>new C,()=>Object.create(null),()=>Object.create({a:1}),()=>new Map([[1,2]]),()=>new Uint8Array([1,2]),()=>new String("x"),()=>new Error(str()),()=>Object.assign(new Error("m"),{status:pickv([4,"4",null])}),()=>({status:pickv([200,"200",null,NaN])}),()=>other.o,()=>other.a,()=>other.e,()=>other.d,()=>new Proxy({a:1},{}),()=>new Proxy([1],{}),()=>JSON.parse('{"__proto__":{"x":1},"b":2,"a":1}'),()=>({toJSON(){return 5}}),()=>d<3?Array.from({length:(R()*4)|0},()=>val(d+1)):[],()=>{const o:any={};if(d<3)for(let i=(R()*6)|0;i--;)o[pickv(["b","a","10","9","é","E","e","Å","z",str()])]=val(d+1);return o}])();
const bytes=()=>{const b=new Uint8Array((R()*5)|0);for(let i=0;i<b.length;i++)b[i]=pickv([0,1,255]);const w=new Uint8Array(b.length+3);w.set(b,2);return pickv([b,Buffer.from(b),w.subarray(2,2+b.length)])};
const show=(x:any):any=>typeof x==="object"&&x!==null?(x instanceof Error?["err",x.name,x.message]:x instanceof Date?["d",+x]:x):x;
const eq=(a:any,b:any):boolean=>Object.is(a,b)||(a instanceof Error&&b instanceof Error&&a.message===b.message&&a.constructor===b.constructor)||(isRecord(a)&&isRecord(b)&&Bun.deepEquals(a,b,true)&&Object.keys(a).join("\0")===Object.keys(b).join("\0")&&Object.getPrototypeOf(a)===Object.getPrototypeOf(b))||(Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((x,i)=>eq(x,b[i])));
const run=async(f:any,a:any[])=>{try{return ["ok",await f(...a)]}catch(e:any){return ["throw",e?.constructor?.name,e?.message]}};
const N=+(process.env.N??4000);const seen=new Set<string>();let nf=0,runs=0;const bad=new Map<string,any>();
const strOnly=new Set(["shellQuote","capitalized","clip","escapeRegExp","isUuid","deterministicUuid","hexDigest","sha256Hex","prefixedDigest"]);
for(const l of r.leaves){if(!l.oldSrc||!l.oldSrc.includes("function ")||l.kind!=="FunctionDeclaration"&&!/^(async )?function/.test(l.oldSrc))continue;const nn=l.new.split("#")[1];if(/Page$/.test(nn)||nn==="browserSessionStorage"||nn==="delay")continue;
  const key=l.oldSrc.replace(/function \w+/,"")+nn;if(seen.has(key))continue;seen.add(key);let fo,fn;try{fo=mk(l.oldSrc);fn=await imp(l.new);if(!fn)fn=mk(l.newSrc)}catch(e:any){console.log("SKIP",l.old,l.new,String(e.message).slice(0,100));continue}
  nf++;
  for(let i=0;i<N;i++){let a:any[];const strict=strOnly.has(nn);
    if(nn==="equalBytes"){const x=bytes();a=[x,R()<.4?new Uint8Array(x):bytes()]}
    else if(nn==="clip")a=[str(),(R()*8)|0];
    else if(nn==="readEnvFile"){const p=tmp;writeFileSync(p,Array.from({length:5},()=>pickv(["A_1","b","","X"])+"="+pickv(["'","\"",""])+str()+pickv(["'","\"",""])).join(pickv(["\n","\r\n"])));a=[p]}
    else if(/sha256Hex|prefixedDigest/.test(nn)&&/bytes|Uint8Array/.test(l.oldSrc))a=[bytes()];
    else if(nn==="isoTimestamp")a=[pickv([new Date(R()*4e12),new Date(R()*4e12).toISOString(),str(),"2026-12-24 07:00:00+00","2026-12-24 07:00:00.123456+00","infinity",new Date(NaN),null,undefined])];
    else if(strict)a=[R()<.3?uuid():str()]; else a=[val()];
    const x=await run(fo,a),y=await run(fn,a);runs++;if(!(x[0]===y[0]&&(x[0]==="ok"?eq(x[1],y[1]):x[1]===y[1]&&x[2]===y[2]))){const k=l.old+" vs "+nn;if(!bad.has(k))bad.set(k,{n:0,a:a.map(show),x,y});bad.get(k).n++}}}
console.log({functions:nf,runs});for(const [k,v] of bad)console.log("DIFF",k,v.n,Bun.inspect({a:v.a,x:v.x,y:v.y}).slice(0,400));
