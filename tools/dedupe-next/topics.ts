// topics.ts <root>: cut packages/contracts/src/values.ts into one small file per topic behind the same entry
import { mkdirSync, readFileSync as r, writeFileSync as w } from "fs"; const { parseSync } = await import("/work/oq/t/node_modules/oxc-parser/src-js/index.js");
const root = process.argv[2]!; const dir = `${root}/packages/contracts/src`; const file = `${dir}/values.ts`; const s = r(file, "utf8");
const topics: Record<string, [string, string]> = {
  records: ["Plain objects of unknown shape.", "isRecord recordOrNull recordOrEmpty recordOrUndefined recordList isObject isPlainRecord"],
  json: ["JSON with a stable key order, and comparing by it.", "stableJson sortJson canonicalJsonValue sameJson"],
  errors: ["What a caught value says.", "errorMessage asError errorStatus isAbortError isOutcomeUnknownError"],
  digests: ["Digests and the bytes behind them.", "sha256Hex bytesToHexText isPrefixedDigest shortTextHash"],
  bytes: ["Bytes and UTF-8 sizes.", "equalBytes isUtf8ContinuationByte utf8ByteLength"],
  text: ["Text limits and the characters PostgreSQL and UTF-16 care about.", "clip isStorableText isHighSurrogate isLowSurrogate"],
  wording: ["Small pieces of English sentences.", "lowerFirst capitalized counted joinNames asSentence"],
  escaping: ["Quoting text for another syntax.", "shellQuote escapeXmlText escapeRegExp"],
  "loose-input": ["Reading a string, number or list out of loose input.", "stringOrEmpty nonEmptyText nonEmptyTextOrNull nonBlankString nonBlankStringOrNull trimmedStringOrNull stringList uniqueStringList uniqueStrings sameStringList finiteNumberOrNull isNonNegativeInteger compareCodeUnits"],
  identifiers: ["Ids and the keys names are compared by.", "isUuid isUuidString nameKey normalizeStableKey"],
  urls: ["URLs, hosts and media types.", "urlHostOrText urlHostLabel canonicalResourceUrl decodedUriComponent mediaTypeEssence"],
  time: ["Waiting and calendar edges.", "delay withReadinessTimeout startOfUtcMonth SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS"],
};
const ast = parseSync(file, s); const body = ast.program.body as any[]; const names = new Map<string, string>(); const at = new Map<string, number>(); let prev = 0; const parts: { name: string; text: string }[] = [];
const head = /^\/\*\*[\s\S]*?\*\/\n\n/.exec(s)?.[0] ?? ""; prev = head.length;
for (const st of body) { const d = st.declaration ?? st; const name = d.id?.name ?? d.declarations?.[0]?.id?.name; if (!name || st.type !== "ExportNamedDeclaration") throw new Error("not an exported declaration: " + s.slice(st.start, st.start + 80)); parts.push({ name, text: s.slice(prev, st.end).trim() }); prev = st.end; }
for (const [t, [, l]] of Object.entries(topics)) for (const n of l.split(" ")) names.set(n, t);
const missing = parts.filter((p) => !names.has(p.name)).map((p) => p.name); if (missing.length) throw new Error("no topic: " + missing); const gone = [...names.keys()].filter((n) => !parts.some((p) => p.name === n)); if (gone.length) throw new Error("not in values.ts: " + gone);
mkdirSync(`${dir}/values`, { recursive: true }); const entry: string[] = [];
for (const [t, [doc, l]] of Object.entries(topics)) { const mine = parts.filter((p) => names.get(p.name) === t); const text = mine.map((p) => p.text).join("\n\n"); const need = new Map<string, string[]>(); for (const p of parts) { const h = names.get(p.name)!; if (h !== t && new RegExp(`\\b${p.name}\\b`).test(text.replace(/\/\*\*[\s\S]*?\*\//g, ""))) need.set(h, [...(need.get(h) ?? []), p.name]); }
  w(`${dir}/values/${t}.ts`, `/** ${doc} */\n\n` + [...need].map(([h, n]) => `import { ${n.join(", ")} } from "./${h}";\n`).join("") + (need.size ? "\n" : "") + text + "\n"); entry.push(`export { ${mine.map((p) => p.name).join(", ")} } from "./values/${t}";`); }
w(file, head.trimEnd() + "\n\n" + entry.join("\n") + "\n"); console.log("topics", parts.length, "names in", entry.length, "files");
