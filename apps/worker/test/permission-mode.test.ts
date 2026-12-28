import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TURN_OPERATIONAL_NOTICE_PREFIX } from "@opengeni/runtime";
import {
  APPROVALS_ON_LINE,
  FULL_ACCESS_OFF_LINE,
  FULL_ACCESS_ON_LINE,
  permissionModeLine,
  WORKSPACE_ACCESS_ON_LINE,
  type PermissionMode,
} from "../src/activities/agent-turn/permission-mode";

type Rows = Parameters<typeof permissionModeLine>[0]["rows"];

const notice = (line: string, turnId = "earlier") => ({
  turnId,
  item: {
    type: "message",
    role: "system",
    content: `${TURN_OPERATIONAL_NOTICE_PREFIX}Use the latest status.\n\n${line}`,
  },
});

async function lineFor(
  mode: PermissionMode | undefined,
  rows: Rows = [],
  options: { offersAppActions?: boolean; besideOtherNotes?: boolean } = {},
) {
  return await permissionModeLine({
    rows,
    turnId: "now",
    offersAppActions: options.offersAppActions ?? true,
    besideOtherNotes: options.besideOtherNotes ?? false,
    mode: async () => mode,
  });
}

test("a chat without a line, new or just compacted, is told its mode", async () => {
  expect(await lineFor("approvals")).toBe(APPROVALS_ON_LINE);
  expect(await lineFor("full_access")).toBe(FULL_ACCESS_ON_LINE);
  expect(await lineFor("nobody_confirms")).toBeUndefined();
});

test("an unchanged mode says nothing more", async () => {
  expect(await lineFor("approvals", [notice(APPROVALS_ON_LINE)])).toBeUndefined();
  expect(await lineFor("full_access", [notice(FULL_ACCESS_ON_LINE)])).toBeUndefined();
  expect(await lineFor("nobody_confirms", [notice(FULL_ACCESS_OFF_LINE)])).toBeUndefined();
  // A turn nobody answers doesn't end the chat's approvals.
  expect(await lineFor("nobody_confirms", [notice(APPROVALS_ON_LINE)])).toBeUndefined();
});

test("the newest line decides, and a change always follows it", async () => {
  const on = [notice(APPROVALS_ON_LINE), notice(FULL_ACCESS_ON_LINE)];
  expect(await lineFor("approvals", on)).toBe(APPROVALS_ON_LINE);
  expect(await lineFor("nobody_confirms", on)).toBe(FULL_ACCESS_OFF_LINE);
  expect(await lineFor("full_access", [...on, notice(FULL_ACCESS_OFF_LINE)])).toBe(
    FULL_ACCESS_ON_LINE,
  );
  expect(await lineFor("approvals", [...on, notice(FULL_ACCESS_OFF_LINE)])).toBe(APPROVALS_ON_LINE);
});

test("full access in the workspace has its own line, said when it starts, changes and ends", async () => {
  expect(await lineFor("workspace_access")).toBe(WORKSPACE_ACCESS_ON_LINE);
  // It lists the tools in any chat it is given to, as full access does.
  expect(await lineFor("workspace_access", [], { offersAppActions: false })).toBe(
    WORKSPACE_ACCESS_ON_LINE,
  );
  const here = [notice(WORKSPACE_ACCESS_ON_LINE)];
  expect(await lineFor("workspace_access", here)).toBeUndefined();
  expect(await lineFor("full_access", here)).toBe(FULL_ACCESS_ON_LINE);
  expect(await lineFor("approvals", here)).toBe(APPROVALS_ON_LINE);
  expect(await lineFor("nobody_confirms", here)).toBe(FULL_ACCESS_OFF_LINE);
  expect(await lineFor("workspace_access", [notice(FULL_ACCESS_ON_LINE)])).toBe(
    WORKSPACE_ACCESS_ON_LINE,
  );
});

test("a chat without the app action tools hears of full access only", async () => {
  const without = { offersAppActions: false };
  expect(await lineFor("approvals", [], without)).toBeUndefined();
  // Full access lists the tools in any chat it is given to.
  expect(await lineFor("full_access", [], without)).toBe(FULL_ACCESS_ON_LINE);
  expect(await lineFor("approvals", [notice(FULL_ACCESS_ON_LINE)], without)).toBe(
    FULL_ACCESS_OFF_LINE,
  );
});

test("a retry repeats its own line only beside its other notes, and a change between attempts is said", async () => {
  const own = [notice(APPROVALS_ON_LINE, "now")];
  expect(await lineFor("approvals", own, { besideOtherNotes: true })).toBe(APPROVALS_ON_LINE);
  expect(await lineFor("approvals", own)).toBeUndefined();
  expect(await lineFor("full_access", own)).toBe(FULL_ACCESS_ON_LINE);
});

test("an unreadable mode, and the line quoted by a person, change nothing", async () => {
  expect(await lineFor(undefined, [notice(FULL_ACCESS_ON_LINE)])).toBeUndefined();
  const quoted = {
    turnId: "earlier",
    item: { type: "message", role: "user", content: FULL_ACCESS_ON_LINE },
  };
  expect(await lineFor("full_access", [quoted])).toBe(FULL_ACCESS_ON_LINE);
});

test("an unattended turn is not told that approvals are on", async () => {
  // The production option object, run with its reads replaced.
  const source = readFileSync(
    new URL("../src/activities/agent-turn/stream-attempt/model-input.ts", import.meta.url),
    "utf8",
  );
  const option = /permissionMode: (\{[\s\S]*?\n {12}\}),/u.exec(source)?.[1];
  if (!option) throw new Error("Missing permissionMode option");
  const turnLine = async (stored: PermissionMode, unattended: boolean, rows: Rows = []) => {
    const permissionMode = new Function(
      "resolveSessionPermissionMode",
      "unattended",
      `const db = {}, input = {}, run = {}, offersAppActions = true;
      ${new Bun.Transpiler({ loader: "ts" }).transformSync(`const option = ${option};`)}
      return option;`,
    )(async () => stored, unattended) as { mode: () => Promise<PermissionMode | undefined> };
    return await lineFor(await permissionMode.mode(), rows);
  };
  expect(await turnLine("approvals", false)).toBe(APPROVALS_ON_LINE);
  expect(await turnLine("approvals", true)).toBeUndefined();
  expect(await turnLine("approvals", true, [notice(FULL_ACCESS_ON_LINE)])).toBe(
    FULL_ACCESS_OFF_LINE,
  );
  expect(await turnLine("full_access", true)).toBe(FULL_ACCESS_ON_LINE);
  expect(await turnLine("workspace_access", true)).toBe(WORKSPACE_ACCESS_ON_LINE);
});
