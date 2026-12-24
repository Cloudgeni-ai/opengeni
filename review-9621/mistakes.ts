import {readFileSync as r,writeFileSync as w} from "fs";import {spawnSync} from "child_process";
const V="packages/contracts/src/values.ts";const dirs=process.argv.slice(2);
const M:[string,string,string,string][]=[
["stableJson code-unit order",V,`.sort(([a], [b]) => a.localeCompare(b))`,`.sort(([a], [b]) => (a < b ? -1 : 1))`],
["canonicalJsonValue keeps undefined",V,`.filter(([, entry]) => entry !== undefined)`,``],
["isUuid any version",V,`[1-8][0-9a-f]{3}-[89ab]`,`[0-9a-f][0-9a-f]{3}-[89ab]`],
["isStorableText allows lone low",V,`    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;`,`    } else if (codeUnit > 0xffff) {
      return false;`],
["isStorableText allows NUL",V,`if (value.includes("\\0")) return false;`,``],
["equalBytes skips last",V,`index < left.byteLength; index += 1) {
    if (left[index]`,`index < left.byteLength - 1; index += 1) {
    if (left[index]`],
["escapeXmlText no >",V,`.replaceAll(">", "&gt;")`,``],
["uniqueStrings no trim",V,`values.map((value) => value.trim())`,`values`],
["nonBlankString accepts blanks",V,`typeof value === "string" && value.trim() ? value : undefined`,`typeof value === "string" && value ? value : undefined`],
["trimmedStringOrNull not trimmed",V,`? value.trim() : null`,`? value : null`],
["startOfUtcMonth local",V,`now.getUTCMonth(), 1`,`now.getUTCMonth(), 2`],
["isAbortError any name",V,`error instanceof Error && error.name === "AbortError"`,`error instanceof Error`],
["escapeRegExp misses |",V,`{}()|[`,`{}()[`],
["isPrefixedDigest unanchored",V,`{64}$/u.test`,`{64}/u.test`],
["mediaTypeEssence case",V,`.trim().toLowerCase();
}

/** Whether`,`.trim();
}

/** Whether`],
["isPlainRecord accepts classes",V,`return prototype === Object.prototype || prototype === null;`,`return true;`],
["isNonNegativeInteger allows -",V,`Number.isSafeInteger(value) && value >= 0`,`Number.isSafeInteger(value)`],
["isOutcomeUnknownError truthy",V,`.outcomeUnknown === true`,`.outcomeUnknown !== undefined`],
["utf8ByteLength is length",V,`new TextEncoder().encode(value).byteLength`,`value.length`],
["recordOrEmpty accepts arrays",V,`return isRecord(value) ? value : {};`,`return typeof value === "object" && value ? (value as any) : {};`]];
const fl=(o:string)=>[...new Set([...o.matchAll(/^\(fail\) (.*?)(?: \[.*)?$/gm)].map(m=>m[1]))];const b0=spawnSync("bun",["test",...dirs],{encoding:"utf8",maxBuffer:1e9,timeout:600000});const base=new Set(fl(b0.stdout+b0.stderr));console.log("BASE",base.size,(b0.stdout+b0.stderr).trim().split("\n").slice(-5).join(" | "),[...base].slice(0,8));
const only=process.env.ONLY?.split("|");
for(const [n,f,a,b] of M){if(only&&!only.includes(n))continue;const s=r(f,"utf8");if(s.split(a).length!==2){console.log("NOAPPLY",n,s.split(a).length-1);continue}w(f,s.replace(a,()=>b));const p=spawnSync("bun",["test",...dirs],{encoding:"utf8",maxBuffer:1e9,timeout:420000});w(f,s);const out=p.stdout+p.stderr;const fails=fl(out).filter(x=>!base.has(x));const done=/Ran \d+ tests/.test(out);console.log((done&&!fails.length?"MISSED ":"caught ")+n,done&&!fails.length?"":`${fails.length}: ${fails[0]??out.slice(-200)}`);}
