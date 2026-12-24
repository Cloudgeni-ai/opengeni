// bun tools/ttshow.ts <side.json> <text>: turns, events and pending calls of the matching chats
const all = JSON.parse(await Bun.file(process.argv[2]!).text());
for (const t of all.filter((x: any) => x.chat.includes(process.argv[3]!))) {
  console.log("##", t.chat, t.requests.length, "requests");
  for (const x of t.turns) console.log("  turn", JSON.stringify(x).slice(0, 300));
  for (const e of t.rows.events) if (!e.type.startsWith("turn.startup") && !e.type.startsWith("agent.model.")) console.log("   ", e.type, JSON.stringify(e.payload).slice(0, 230));
  console.log("   turns", t.rows.turns.map((r: any) => `${r.status}/${r.cancel_reason}`).join(" "), "attempts", t.rows.attempts.map((r: any) => `${r.state}/${r.outcome}`).join(" "));
}
