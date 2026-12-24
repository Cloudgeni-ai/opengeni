#!/usr/bin/env bun
/**
 * Plays the same scripted chats through two source trees and compares every
 * request body, turn outcome, event and stored row. Use it for a change to the
 * agent loop that must not change behaviour.
 *
 *   bun scripts/verify-turn-transcripts.ts <baseline checkout> [output folder] [--only <text>]
 *
 * Both trees run the real worker activity on their own clone of one seeded
 * database (scripts/turn-transcripts/). Ids made while a chat runs, times and
 * durations differ between any two runs, so they are replaced by placeholders;
 * a request that needed that is reported apart from one that is equal byte for
 * byte. Point it at the current checkout itself to see that nothing else varies.
 */
import { openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, quoteIdent } from "@opengeni/testing/shared-pg";
import { chatSettings, modelFor, type SeededChat, type Transcript } from "./turn-transcripts/play";
import { SCENARIOS } from "./turn-transcripts/scenarios";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const TIME =
  /(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day )?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?| UTC)?/gu;
const DURATION_KEY = /(?:Ms|_ms|Seconds)$/u;

/** Replaces what two runs of one tree never share: new ids, times, durations. */
export function comparable(transcript: Transcript): Transcript {
  const ids = new Map<string, string>();
  const text = (value: string) =>
    value
      .replace(UUID, (id) => {
        const known = ids.get(id) ?? `<id ${ids.size + 1}>`;
        ids.set(id, known);
        return known;
      })
      .replace(TIME, "<time>");
  const visit = (value: unknown, key = ""): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number") return DURATION_KEY.test(key) ? "<duration>" : value;
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [text(name), visit(field, name)]),
    );
  };
  return visit({
    ...transcript,
    rows: { ...transcript.rows, ...eventLanes(transcript.rows.events ?? []) },
  }) as Transcript;
}

/**
 * Reports about model requests are stored beside the chat's own events, so their
 * place among those differs between runs: each kind is compared in its own order.
 * When a turn is about to be tried again, such a report may come before or after
 * the attempt is closed, and a late one is stored inside a refusal.
 * Start-up phases are timing only, and a phase that was quick has no event.
 */
function eventLanes(events: readonly unknown[]): Record<"events" | "modelEvents", unknown[]> {
  const typed = (events as readonly StoredEvent[]).map(modelReportAsSent);
  const ofModel = ({ type }: { type: string }) => type.startsWith("agent.model.");
  return {
    events: joinedDeltas(
      typed.filter((event) => !ofModel(event) && !event.type.startsWith("turn.startup.phase.")),
    ),
    modelEvents: typed.filter(ofModel),
  };
}

type StoredEvent = {
  type: string;
  payload: { rejectedType?: string; rejectedPayload?: unknown };
  turn_association?: string | null;
};

function modelReportAsSent(event: StoredEvent): StoredEvent {
  const { rejectedType, rejectedPayload } = event.payload;
  return event.type === "turn.event.rejected_late" && rejectedType?.startsWith("agent.model.")
    ? {
        ...event,
        type: rejectedType,
        payload: rejectedPayload as StoredEvent["payload"],
        turn_association: "current",
      }
    : event;
}

/** Streamed text is stored in batches cut by time, so neighbouring pieces are joined. */
function joinedDeltas(events: readonly unknown[]): unknown[] {
  const joined: { type: string; payload: { text?: string } }[] = [];
  for (const event of events as typeof joined) {
    const last = joined.at(-1);
    if (event.type.endsWith(".delta") && last?.type === event.type)
      last.payload = {
        ...last.payload,
        text: (last.payload.text ?? "") + (event.payload.text ?? ""),
      };
    else joined.push({ ...event });
  }
  return joined;
}

/** The first place where two values differ, with both sides. */
function firstDifference(before: unknown, after: unknown, path = ""): string | null {
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  if (before && after && typeof before === "object" && typeof after === "object") {
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const name of names) {
      const found = firstDifference(
        (before as Record<string, unknown>)[name],
        (after as Record<string, unknown>)[name],
        `${path}/${name}`,
      );
      if (found) return found;
    }
    return `${path}: the same fields in another order`;
  }
  const show = (value: unknown) => {
    const text = JSON.stringify(value) ?? "nothing";
    let start = 0;
    const other = JSON.stringify(value === before ? after : before) ?? "";
    while (start < text.length && text[start] === other[start]) start += 1;
    return text.slice(Math.max(0, start - 60), start + 200);
  };
  return `${path}\n    before: …${show(before)}\n    after:  …${show(after)}`;
}

async function main() {
  const args = process.argv.slice(2);
  const onlyAt = args.indexOf("--only");
  const only = onlyAt >= 0 ? args.splice(onlyAt, 2)[1]! : "";
  if (!args[0]) throw new Error("Give the checkout to compare with");
  const roots = [resolve(args[0]), resolve(import.meta.dir, "..")];
  const output = resolve(args[1] ?? ".startup/turn-transcripts");
  await mkdir(output, { recursive: true });
  const shared = await acquireSharedTestDatabase("turn-transcripts");
  if (!shared) throw new Error("Real PostgreSQL required");
  const client = createDb(shared.appUrl);
  const maintenanceUrl = new URL(shared.adminUrl);
  const source = decodeURIComponent(maintenanceUrl.pathname.slice(1));
  if (!source.startsWith("og_")) throw new Error("Only an owned fixture may be cloned");
  maintenanceUrl.pathname = "/postgres";
  const admin = postgres(maintenanceUrl.toString(), { max: 1 });
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const clones: string[] = [];
  try {
    const chats: SeededChat[] = [];
    for (const scenario of SCENARIOS.filter(({ name }) => name.includes(only)))
      for (const api of scenario.apis) {
        const subjectId = `user:${crypto.randomUUID()}`;
        const access = await bootstrapWorkspace(client.db, {
          accountExternalSource: "transcripts",
          accountExternalId: crypto.randomUUID(),
          accountName: "Turn transcripts",
          workspaceExternalSource: "transcripts",
          workspaceExternalId: crypto.randomUUID(),
          workspaceName: "Turn transcripts",
          subjectId,
        });
        const { accountId, workspaceId } = access.workspaceGrants[0]!;
        const session = await createSession(client.db, {
          accountId,
          workspaceId: workspaceId!,
          createdBy: { kind: "subject", subjectId },
          initialMessage: "Work through the steps.",
          resources: [],
          tools: [{ kind: "mcp", id: "opengeni" }],
          metadata: {},
          model: modelFor(api),
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        });
        await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId!, subjectId, (tx) =>
          submitHumanPromptInTransaction(tx, {
            accountId,
            workspaceId: workspaceId!,
            sessionId: session.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Work through the steps.",
            resources: [],
            reasoningEffortFallback: "medium",
            turnExecutionPolicy: resolveTurnExecutionPolicyV1(
              testSettings(chatSettings(api, scenario)),
              {
                modelId: modelFor(api),
                requestedModelId: modelFor(api),
                modelSource: "explicit",
                reasoningEffort: "medium",
                reasoningSource: "explicit",
                latencyMode: "standard",
              },
            ),
            source: "user",
          }),
        );
        chats.push({
          scenario: scenario.name,
          api,
          accountId,
          workspaceId: workspaceId!,
          subjectId,
          sessionId: session.id,
        });
      }
    if (chats.length === 0) throw new Error(`No scenario's name contains "${only}"`);
    const fixture = join(output, "fixture.json");
    await writeFile(fixture, JSON.stringify(chats));
    await client.close();
    await shared.admin.end();
    const recorded: Transcript[][] = [];
    for (const [index, root] of roots.entries()) {
      const side = index === 0 ? "before" : "after";
      const clone = `og_transcripts_${side}_${suffix}`;
      await admin.unsafe(`create database ${quoteIdent(clone)} template ${quoteIdent(source)}`);
      clones.push(clone);
      const at = (url: string) => Object.assign(new URL(url), { pathname: `/${clone}` }).toString();
      const file = join(output, `${side}.json`);
      const log = join(output, `${side}.log`);
      const logFile = openSync(log, "w");
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          join(import.meta.dir, "test/frozen-history.ts"),
          join(import.meta.dir, "turn-transcripts/play.ts"),
          root,
          fixture,
          file,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            OPENGENI_REPLAY_DATABASE_URL: at(shared.appUrl),
            OPENGENI_REPLAY_ADMIN_URL: at(shared.adminUrl),
          },
          stdout: logFile,
          stderr: logFile,
        },
      );
      if ((await child.exited) !== 0) throw new Error(`The ${side} run failed, see ${log}`);
      recorded.push(JSON.parse(await readFile(file, "utf8")) as Transcript[]);
    }
    let exact = 0;
    let total = 0;
    let different = 0;
    for (const [index, before] of recorded[0]!.entries()) {
      const after = recorded[1]![index]!;
      total += before.requests.length;
      exact += before.requests.filter(
        (request, at) => request.body === after.requests[at]?.body,
      ).length;
      const difference = firstDifference(comparable(before), comparable(after));
      if (!difference) continue;
      different += 1;
      console.log(`DIFFERENT ${before.chat}\n  ${difference}`);
    }
    console.log(
      `${recorded[0]!.length} chats, ${different} different; ${total} requests, ${exact} equal byte for byte, the others compared without new ids and times`,
    );
    if (different > 0) process.exitCode = 1;
  } finally {
    await client.close();
    for (const clone of clones) await admin.unsafe(`drop database ${quoteIdent(clone)}`);
    await admin.end();
    await shared.release();
  }
}

if (import.meta.main) await main();
