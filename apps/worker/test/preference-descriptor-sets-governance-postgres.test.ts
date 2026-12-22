import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  getOrCreateWorkspaceInstructionPolicySnapshot,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { renderWorkspaceGovernanceContext } from "@opengeni/runtime";
import {
  preferenceDescriptorSetFixture,
  type PreferenceAttempt,
} from "../../../packages/db/test/helpers/preference-descriptor-sets-fixture";

// Model-facing guard for preference descriptor sets: the workspace governance
// item a turn sends is rendered from the attempt's preference snapshot. A
// snapshot row without its own descriptor copy (hydrated from the shared set)
// must render byte-identical text, on reuse and on recovery, under the
// production role posture.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let helpers: ReturnType<typeof preferenceDescriptorSetFixture> | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("preference-descriptor-governance");
  if (!shared && requireRealDatabase) {
    throw new Error("[preference-descriptor-governance] real PostgreSQL is required");
  }
  if (shared) {
    client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
    helpers = preferenceDescriptorSetFixture(shared, client);
  }
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

/** Both render modes the worker uses: descriptors listed, and the shared Skill reader. */
async function renderedGovernance(attempt: PreferenceAttempt) {
  const { snapshot, claims } = helpers!;
  const preferences = await snapshot(attempt);
  const instructionPolicy = await withSessionRlsActorContext(
    { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: attempt.ownerSubjectId },
    async () => getOrCreateWorkspaceInstructionPolicySnapshot(client!.db, claims(attempt)),
  );
  // A learning agent's item, so the shared-reader render is not empty.
  const learningPolicy = {
    defaultScope: "personal" as const,
    effective: {
      knowledge: "automatic" as const,
      instructions: "review_first" as const,
      skills: "automatic" as const,
    },
  };
  return {
    listed: renderWorkspaceGovernanceContext({ instructionPolicy, preferences }),
    sharedReader: renderWorkspaceGovernanceContext(
      { learningPolicy, instructionPolicy, preferences },
      { sharedSkillReader: true },
    ),
  };
}

describe("preference descriptor sets reach the model unchanged", () => {
  test("governance text is byte-identical with and without the snapshot row's copy", async () => {
    if (!shared || !client || !helpers) return;
    const { fixture, savePersonalSkill, seedAttempt, snapshot, clearRowDescriptors } = helpers;
    const f = await fixture();
    const saved = await savePersonalSkill(f, "Governance guard body ø 🧪.");
    const attempt = await seedAttempt({ ...f, sessionId: f.session.id });
    const before = await renderedGovernance(attempt);
    expect(before.listed).toContain(saved.stableKey);
    expect(before.listed).toContain("Skill snapshot evidence");
    expect(before.sharedReader).toContain("shared Skill index");

    const frozen = await snapshot(attempt);
    await clearRowDescriptors(frozen.id);
    expect(await renderedGovernance(attempt)).toEqual(before);

    // Recovery of the same turn renders the frozen descriptors, even after a
    // later Skill save.
    await savePersonalSkill(f, "Saved after acceptance.");
    const recovered = await seedAttempt({
      ...f,
      sessionId: f.session.id,
      turnId: attempt.turnId,
      generation: 2,
    });
    expect(await renderedGovernance(recovered)).toEqual(before);
  });
});
