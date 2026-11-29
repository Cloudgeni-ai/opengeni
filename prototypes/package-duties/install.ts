// Prototype installer: what "Add package" would do once packages declare `duties`.
// 1. Install Work summary and Bulletin board (both labelled "(prototype)") with their duties.
// 2. Add an intake webhook for local agents on the board.
// 3. Create ONE recorder automation for the workspace, composed from every installed duty.
// Run: bun run install.ts   (inside an Opengeni sandbox; uses the Codemode client)
import { readFileSync, writeFileSync } from "node:fs";
const { tools } = await import(process.env.OPENGENI_CODEMODE_CLIENT_MODULE!);
const here = new URL(".", import.meta.url).pathname;
const repo = process.env.OPENGENI_REPO ?? "/workspace/repos/github.com/Cloudgeni-ai/opengeni";
const THIS_WORKSPACE = "089c4245-f6f4-4df0-bc0f-b1a8ad206440"; // "This workspace" event source
const GITHUB = "26662cf1-a745-4f0e-9bb1-16df2a451fa1"; // GitHub event source
const RECORDER_MODEL = "organization-claude-subscription/claude-haiku-5-5"; // subscription, no metered spend

async function call(name: string, args: unknown): Promise<any> {
  const r = await (tools.opengeni as any)[name](args);
  const t = r?.content?.[0]?.text;
  if (r?.isError) throw new Error(`${name}: ${t}`);
  try { return JSON.parse(t); } catch { return t ?? r; }
}

const duties = JSON.parse(readFileSync(`${here}duties.json`, "utf8"));
const template = JSON.parse(readFileSync(`${repo}/packages/core/src/app-templates/work-summary.app.json`, "utf8"));

// Work summary: the ready-made package, plus duties. Its Skill and daily automation are dropped:
// the duty replaces both (no prompt text for working agents, no schedule).
const workSummary = structuredClone(template.package);
workSummary.packageVersion = "1.1.0";
workSummary.skills = [];
workSummary.automations = [];
workSummary.duties = duties["work-summary"];

const board = {
  format: "opengeni.app-package", version: 1,
  packageId: "0b7c1e52-4d3a-4f6e-9a21-5c8d7e3f2b14", packageVersion: process.env.BOARD_VERSION ?? "0.1.0",
  exportedAt: new Date().toISOString(),
  app: { title: "Bulletin board", description: "What everyone's agents are doing and have done.", html: readFileSync(`${here}bulletin-board.html`, "utf8") },
  tools: [], data: { collections: [{ name: "posts", accessMode: "shared" }] },
  sql: { migrations: [], queries: [] }, syncs: [], sidebar: [{ label: "Bulletin board" }],
  skills: [], automations: [], duties: duties["bulletin-board"],
};
writeFileSync(`${here}work-summary.package.json`, JSON.stringify(workSummary, null, 2));
writeFileSync(`${here}bulletin-board.package.json`, JSON.stringify(board, null, 2));

const ws = await call("app_install", { package: workSummary, title: "Work summary (prototype)", demoData: false, visibility: "workspace", idempotencyKey: "package-duties-proto-ws-1" });
const bb = await call("app_install", { package: board, title: "Bulletin board (prototype)", demoData: false, visibility: "workspace", idempotencyKey: "package-duties-proto-bb-1" });
const wsId = ws.app?.id ?? ws.app?.siteId ?? ws.siteId ?? ws.id;
const bbId = bb.app?.id ?? bb.app?.siteId ?? bb.siteId ?? bb.id;
console.log(JSON.stringify({ ws, bb }, null, 1).slice(0, 2000));

// Local agents post through an app webhook (deterministic upsert by key, no model involved).
const hook = await call("app_webhook_save", { siteId: bbId, name: "Local agents (prototype)", collection: "posts", key: "key" });

// Compose the recorder from installed duties: one read of each event serves every app.
const apps = [
  { name: "Work summary (prototype)", id: wsId, duties: workSummary.duties },
  { name: "Bulletin board (prototype)", id: bbId, duties: board.duties },
];
const prompt = [
  "You keep this workspace's apps current after agent work. Each run brings events; handle each one with the duties below, then stop. Write only what a duty says, and only with app_data_write put by the duty's key, so a repeat run updates instead of duplicating.",
  "Events: turn.completed is a chat turn (data.sessionId, data.chatTitle, data.answerExcerpt, url is the chat link); read the chat's latest results with session_events (view results) only when the excerpt isn't enough. Decide whether it finished real work (work.finished), is part-way through real work (work.progressed), or is neither (a question, an explanation, status only), and skip the last. pull_request events are pr.opened, or pr.merged when data.pull_request.merged is true; before putting a pr key, query the collection for a record that already links the PR and update that one instead. app.record.added/changed on the board are new messages or local agent posts.",
  ...apps.map((a) => `App "${a.name}" (siteId ${a.id}):\n` + a.duties.map((d: any) => `- Duty ${d.id} on ${d.on.join(", ")}, collection ${d.collection}, key ${d.key}. ${d.instructions}`).join("\n")),
].join("\n\n");
writeFileSync(`${here}recorder-prompt.txt`, prompt);
const task = await call("scheduled_tasks_create", {
  name: "Keep apps current after agent work (prototype)",
  runMode: "new_session_per_run",
  visibility: "workspace",
  prompt,
  agentConfig: { prompt, model: RECORDER_MODEL, reasoningEffort: "low", unattended: true, sandboxBackend: "none" },
  events: {
    maxRunsPerHour: 12,
    triggers: [
      { sourceId: THIS_WORKSPACE, eventTypes: ["turn.completed"], conditions: [{ field: "data.visibility", op: "equals", value: "workspace" }] },
      { sourceId: GITHUB, eventTypes: ["pull_request.opened", "pull_request.closed"], conditions: [{ field: "data.repository.full_name", op: "equals", value: "Cloudgeni-ai/opengeni" }] },
      { sourceId: THIS_WORKSPACE, eventTypes: ["app.record.added", "app.record.changed"], conditions: [{ field: "data.appId", op: "equals", value: bbId }, { field: "data.collection", op: "equals", value: "posts" }] },
    ],
  },
});
const out = { workSummaryId: wsId, boardId: bbId, webhook: hook, taskId: task.id ?? task.task?.id, task };
writeFileSync("/tmp/pd/install-result.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify({ wsId, bbId, webhookUrl: hook.url ?? hook.webhook?.url, task: task.id ?? task.task?.id ?? task }, null, 1).slice(0, 1500));
