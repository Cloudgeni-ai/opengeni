// bun tools/ttrows.ts <side.json> <text>: stored history and the last request's items of the matching chats, one line each
const all = JSON.parse(await Bun.file(process.argv[2]!).text());
const flat = (i: any): string => {
  const c = i.content ?? i.output ?? i.rawContent ?? i.summary;
  const text = typeof c === "string" ? c : JSON.stringify(c ?? "");
  return `${i.type ?? "-"}/${i.role ?? ""} ${i.callId ?? i.call_id ?? i.tool_call_id ?? ""} ${i.name ?? ""} ${i.tool_calls ? "calls " + i.tool_calls.map((x: any) => x.id).join(",") : ""} ${text.slice(0, 260)}`;
};
for (const t of all.filter((x: any) => x.chat.includes(process.argv[3]!))) {
  console.log("\n##", t.chat, t.requests.length, "requests");
  for (const h of t.rows.history) console.log("  H", h.position ?? "", flat(h.item ?? h.item_ordered ?? h));
  const last = t.requests.at(-1); const body = last?.body ? (typeof last.body === "string" ? JSON.parse(last.body) : last.body) : last;
  for (const i of body?.input ?? body?.messages ?? []) if (!["developer", "system"].includes(i.role)) console.log("  R", flat(i));
}
