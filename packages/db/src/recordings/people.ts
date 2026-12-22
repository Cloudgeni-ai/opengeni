import type { RecordingPerson } from "@opengeni/contracts";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { forgetPersonVoice, learnConfirmedVoices } from "../recording-voices";
import { RecordingConflictError, RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import type { RecordingActor } from "./rows";

type PersonRow = typeof schema.recordingPeople.$inferSelect;

function personView(row: PersonRow, learned?: { updatedAt: Date } | null): RecordingPerson {
  return {
    id: row.id,
    displayName: row.displayName,
    memberSubjectId: row.memberSubjectId,
    email: row.email,
    externalRef: row.externalRef,
    createdAt: row.createdAt.toISOString(),
    voice:
      row.voiceConsent && row.voiceConsentedAt
        ? {
            consent: row.voiceConsent,
            consentedAt: row.voiceConsentedAt.toISOString(),
            learned: Boolean(learned),
            updatedAt: learned ? learned.updatedAt.toISOString() : null,
          }
        : null,
  };
}

/** When each person's voiceprint last changed, for people who have one. */
async function voiceprintUpdates(
  tx: Database,
  workspaceId: string,
  personIds: readonly string[],
): Promise<Map<string, { updatedAt: Date }>> {
  if (personIds.length === 0) return new Map();
  const rows = await tx
    .select({
      personId: schema.recordingVoiceprints.personId,
      updatedAt: sql<Date>`max(${schema.recordingVoiceprints.updatedAt})`.mapWith(
        (value: string | Date) => new Date(value),
      ),
    })
    .from(schema.recordingVoiceprints)
    .where(
      and(
        eq(schema.recordingVoiceprints.workspaceId, workspaceId),
        inArray(schema.recordingVoiceprints.personId, [...personIds]),
      ),
    )
    .groupBy(schema.recordingVoiceprints.personId);
  return new Map(rows.map((row) => [row.personId, { updatedAt: row.updatedAt }]));
}

export async function listRecordingPeople(
  db: Database,
  input: RecordingActor & { query?: string | undefined; limit?: number | undefined },
): Promise<RecordingPerson[]> {
  const limit = Math.min(Math.max(input.limit ?? 200, 1), 500);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [eq(schema.recordingPeople.workspaceId, input.workspaceId)];
    const query = input.query?.trim();
    if (query) {
      const pattern = `%${query.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`;
      conditions.push(sql`${schema.recordingPeople.displayName} ILIKE ${pattern}`);
    }
    const rows = await tx
      .select()
      .from(schema.recordingPeople)
      .where(and(...conditions))
      .orderBy(asc(schema.recordingPeople.displayName), asc(schema.recordingPeople.id))
      .limit(limit);
    const learned = await voiceprintUpdates(
      tx,
      input.workspaceId,
      rows.filter((row) => row.voiceConsent).map((row) => row.id),
    );
    return rows.map((row) => personView(row, learned.get(row.id)));
  });
}

/**
 * The people in the workspace's speaker directory whose name is exactly
 * `name`, ignoring case, surrounding spaces and runs of spaces. At most two
 * ids come back: enough to tell one person from namesakes.
 */
export async function recordingPeopleNamed(
  db: Database,
  input: RecordingActor & { name: string },
): Promise<string[]> {
  const name = input.name.replace(/\s+/gu, " ").trim();
  if (!name) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await tx
      .select({ id: schema.recordingPeople.id })
      .from(schema.recordingPeople)
      .where(
        and(
          eq(schema.recordingPeople.workspaceId, input.workspaceId),
          sql`lower(btrim(regexp_replace(${schema.recordingPeople.displayName}, '\\s+', ' ', 'g'))) = lower(${name})`,
        ),
      )
      .orderBy(asc(schema.recordingPeople.id))
      .limit(2);
    return rows.map((row) => row.id);
  });
}

/**
 * Add a person to the workspace's speaker directory. A member or an
 * external reference that already has a person returns that person.
 */
export async function createRecordingPerson(
  db: Database,
  input: RecordingActor & {
    accountId: string;
    personId: string;
    displayName: string;
    email?: string | undefined;
    memberSubjectId?: string | undefined;
    externalRef?: string | undefined;
  },
): Promise<{ person: RecordingPerson; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const inserted = await tx
      .insert(schema.recordingPeople)
      .values({
        id: input.personId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        displayName: input.displayName,
        email: input.email ?? null,
        memberSubjectId: input.memberSubjectId ?? null,
        externalRef: input.externalRef ?? null,
        createdBySubjectId: input.subjectId,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) return { person: personView(inserted[0]), created: true };
    const matches = [eq(schema.recordingPeople.id, input.personId)];
    if (input.memberSubjectId)
      matches.push(eq(schema.recordingPeople.memberSubjectId, input.memberSubjectId));
    if (input.externalRef) matches.push(eq(schema.recordingPeople.externalRef, input.externalRef));
    const [existing] = await tx
      .select()
      .from(schema.recordingPeople)
      .where(and(eq(schema.recordingPeople.workspaceId, input.workspaceId), or(...matches)))
      .limit(1);
    if (!existing) {
      throw new RecordingConflictError("This person id is already used", "person_id_taken");
    }
    return { person: personView(existing), created: false };
  });
}

async function lockPerson(tx: Database, workspaceId: string, personId: string): Promise<PersonRow> {
  const [person] = await tx
    .select()
    .from(schema.recordingPeople)
    .where(
      and(
        eq(schema.recordingPeople.workspaceId, workspaceId),
        eq(schema.recordingPeople.id, personId),
      ),
    )
    .for("update");
  if (!person) throw new RecordingNotFoundError("Person not found");
  return person;
}

/**
 * Agree to have a person's voice remembered, then learn it from every
 * speaker already confirmed as them. A member agrees only for themselves
 * (`self`); for someone outside the workspace, the caller attests that they
 * agreed (`attested`). The caller checks the workspace recognizes voices.
 */
export async function rememberRecordingPersonVoice(
  db: Database,
  input: RecordingActor & { personId: string; consent: "self" | "attested" },
): Promise<RecordingPerson> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const person = await lockPerson(tx, input.workspaceId, input.personId);
    if (person.memberSubjectId) {
      if (input.consent !== "self" || person.memberSubjectId !== input.subjectId) {
        throw new RecordingForbiddenError(
          `Only ${person.displayName} can agree to have their voice remembered`,
        );
      }
    } else if (input.consent !== "attested") {
      throw new RecordingForbiddenError(
        "Confirm that this person agreed to have their voice remembered",
      );
    }
    const [updated] = await tx
      .update(schema.recordingPeople)
      .set({
        voiceConsent: input.consent,
        voiceConsentBySubjectId: input.subjectId,
        voiceConsentedAt: person.voiceConsentedAt ?? sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(schema.recordingPeople.id, person.id))
      .returning();
    await learnConfirmedVoices(tx, { workspaceId: input.workspaceId, personId: person.id });
    const learned = await voiceprintUpdates(tx, input.workspaceId, [person.id]);
    return personView(updated!, learned.get(person.id));
  });
}

/**
 * Forget a person's voice and withdraw their agreement. Members decide for
 * themselves; anyone in the workspace may forget someone from outside it.
 */
export async function forgetRecordingPersonVoice(
  db: Database,
  input: RecordingActor & { personId: string },
): Promise<RecordingPerson> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const person = await lockPerson(tx, input.workspaceId, input.personId);
    if (person.memberSubjectId && person.memberSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError(`Only ${person.displayName} can forget their own voice`);
    }
    await forgetPersonVoice(tx, { workspaceId: input.workspaceId, personId: person.id });
    const [updated] = await tx
      .select()
      .from(schema.recordingPeople)
      .where(eq(schema.recordingPeople.id, person.id));
    return personView(updated!);
  });
}

/**
 * Forget every voice in the workspace, for when it stops recognizing
 * voices: voiceprints, stored speaker voices, turned-down suggestions and
 * every agreement.
 */
export async function forgetWorkspaceRecordingVoices(
  db: Database,
  input: RecordingActor,
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    await tx
      .delete(schema.recordingVoiceprints)
      .where(eq(schema.recordingVoiceprints.workspaceId, input.workspaceId));
    await tx
      .delete(schema.recordingSpeakerVoices)
      .where(eq(schema.recordingSpeakerVoices.workspaceId, input.workspaceId));
    await tx
      .delete(schema.recordingVoiceRejections)
      .where(eq(schema.recordingVoiceRejections.workspaceId, input.workspaceId));
    await tx
      .update(schema.recordingPeople)
      .set({
        voiceConsent: null,
        voiceConsentBySubjectId: null,
        voiceConsentedAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingPeople.workspaceId, input.workspaceId),
          isNotNull(schema.recordingPeople.voiceConsent),
        ),
      );
  });
}
