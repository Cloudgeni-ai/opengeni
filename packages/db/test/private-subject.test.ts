import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertSkillReadAttempt,
  hasWorkspaceManagedSkill,
  listSkillDescriptors,
  listSkillRecords,
  readPersonalInstructionsForPrompt,
  savePersonalInstructions,
  type Database,
} from "../src";

/** What a turn carries: the id of the person it works for, who may have left. */
type Turn = { accountId: string; workspaceId: string; initiatingHumanSubjectId: string };

/** Never runs: `bun run typecheck` fails when one of these starts to compile. */
export async function readersRefuseTheRawPersonId(db: Database, turn: Turn, revisionId: string) {
  const { accountId, workspaceId, initiatingHumanSubjectId: subjectId } = turn;
  // @ts-expect-error A Skill reader takes a resolved PrivateSubjectId.
  await listSkillRecords(db, { accountId, workspaceId, subjectId });
  // @ts-expect-error
  await listSkillDescriptors(db, { accountId, workspaceId, subjectId });
  // @ts-expect-error
  await hasWorkspaceManagedSkill(db, { accountId, workspaceId, subjectId });
  // @ts-expect-error So do personal instructions.
  await readPersonalInstructionsForPrompt(db, { workspaceId, subjectId });
  // @ts-expect-error
  const save: Parameters<typeof savePersonalInstructions>[1]["subjectId"] = subjectId;
  // @ts-expect-error And the resolver is the attempt check, not the caller.
  const resolved: Awaited<ReturnType<typeof assertSkillReadAttempt>> = subjectId;
  return [save, resolved, revisionId];
}

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sources = [...new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}").scanSync(root)]
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => !path.includes("/node_modules/") && !path.includes("/dist/"))
  .map((path) => ({ path, text: readFileSync(`${root}${path}`, "utf8") }));
const using = (pattern: RegExp) =>
  sources
    .filter(({ path, text }) => path !== "packages/db/src/private-subject.ts" && pattern.test(text))
    .map(({ path }) => path)
    .sort();

/**
 * A `PrivateSubjectId` is only worth something while nobody makes one from the
 * person an agent turn works for. A new reader gets it from the attempt it
 * already proves (`LiveAgentAttempt.privateSubject`, `assertSkillReadAttempt`,
 * `getTurnAuthorityProjection`), or from `readPrivateSubject`.
 */
test("nothing casts a raw id to a PrivateSubjectId", () => {
  expect(using(/\bas\s+(?:unknown\s+as\s+)?PrivateSubjectId\b/)).toEqual([]);
  expect(using(/<PrivateSubjectId>\s*[\w(]/)).toEqual([]);
});

test("only the routes of a signed-in person claim their own private things", () => {
  // These act on the subject of the request's own credential. An agent's is
  // never a person, so the same routes show an agent no private things.
  expect(using(/\bownPrivateSubject\(/)).toEqual([
    "apps/api/src/agent-delegation.ts",
    "apps/api/src/routes/personal-instructions.ts",
    "apps/api/src/routes/skill-content.ts",
    "packages/core/src/domain/scheduled-task-audience.ts",
    "packages/core/src/domain/session-tool-policy.ts",
    "packages/db/src/scheduled-tasks/authority.ts",
  ]);
  for (const { path, text } of sources) {
    const claimed = [...text.matchAll(/\bownPrivateSubject\(([^)]*)\)/g)].map(([, id]) => id);
    if (path === "packages/db/src/private-subject.ts") continue;
    expect([path, claimed.filter((id) => /human|initiat|owner/i.test(id!))]).toEqual([path, []]);
  }
});

test("only a statement that resolved the person types its column", () => {
  const typed = using(/\bprivateSubjectFromRow\(/);
  expect(typed).toEqual(using(/\bprivateSubjectSql\(/));
  expect(typed.every((path) => path.startsWith("packages/db/src/"))).toBe(true);
});

test("no reader takes a viewer that carries only the raw id", () => {
  // `SiteViewer` fits such a parameter, so the type check would not object.
  const raw = /\bviewer\??: \{ subjectId: string \| null \}/;
  expect(using(raw).filter((path) => path.startsWith("packages/db/src/"))).toEqual([]);
});
