// What only the member could open in the organization's shared workspaces goes
// with them after the retention period: chats, recordings, editable artifacts
// and apps. What somebody else could be using stays, and the preview says why.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  endOrganizationRetentionSandboxes,
  failOrganizationRetentionDeletion,
  finalizeOrganizationRetentionDeletion,
  withRlsContext,
} from "../src";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  readAccountState,
  stateDifference,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";
import {
  chatOf,
  claim,
  deleteAll,
  documentedLeftovers,
  eraseObjects,
  exists,
  failure,
  finalize,
  hexId,
  insertEditableArtifact,
  insertFile,
  insertRow,
  insertSchedule,
  objectKey,
  offboard,
  preview,
  provision,
  seed,
  useRetentionDatabase,
  uuid,
  type Fixture,
  type Row,
  type Scope,
} from "./helpers/retention-deletion";
import { insertStoredObjects } from "./helpers/stored-objects";

let database: OwnerPostureDatabase;
beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("retention-own-content");
  useRetentionDatabase(database);
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

type Tx = postgres.TransactionSql;

/** A copy of a row, with some columns changed. */
async function copyRow(tx: Tx, table: string, id: string, changes: Record<string, unknown>) {
  await tx.unsafe(
    `insert into ${table} select (jsonb_populate_record(original, $2::jsonb)).*
     from ${table} original where id = $1::uuid`,
    [id, changes as never],
  );
}

/** A chat like another one: a sub-chat of it, a copy of it, or one beside it. */
async function chatLike(
  tx: Tx,
  chat: string,
  as: "sub-chat" | "copy" | "other",
  changes: Record<string, unknown> = {},
) {
  const id = uuid();
  const [from] = await tx`select account_id, visibility from sessions where id = ${chat}`;
  await copyRow(tx, "sessions", chat, {
    id,
    root_session_id: as === "sub-chat" ? chat : id,
    sandbox_group_id: uuid(),
    create_idempotency_key: null,
    ...(as === "sub-chat" ? { parent_session_id: chat, nested_agent_depth: 1 } : {}),
    ...(as === "copy"
      ? {
          forked_from_session_id: chat,
          forked_from_authority_epoch: 1,
          forked_from_visibility: from!.visibility,
          forked_at: new Date().toISOString(),
          forked_by_organization_membership_id: (
            await tx`select id from organization_memberships where account_id = ${from!.account_id} limit 1`
          )[0]!.id,
        }
      : {}),
    ...changes,
  });
  return id;
}

async function insertApp(
  tx: Tx,
  on: Fixture,
  input: { mine?: boolean; madeBy?: string; asset?: string } = {},
) {
  const [id, blob] = [uuid(), uuid()];
  const mine = input.mine ?? true;
  await tx`insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
      created_by_subject_id, visibility, owner_subject_id)
    values (${id}, ${on.account}, ${on.shared}, ${id}, 'App', ${on.member},
      ${mine ? "user_private" : "workspace_shared"}, ${mine ? on.member : null})`;
  const base = `workspaces/${on.shared}`;
  const page = `${base}/workspace-artifacts/blobs/${blob}.html`;
  await tx`insert into workspace_artifact_versions (account_id, workspace_id, artifact_id, revision,
      content_key, size_bytes, operation_key, created_by_subject_id, asset_manifest, server_manifest,
      source_session_id, source_turn_id, source_attempt_id, source_execution_generation)
    values (${on.account}, ${on.shared}, ${id}, 1, ${page}, 1, ${uuid()}, ${on.member},
      ${tx.json({ files: input.asset ? [{ path: "a.js", sha256: input.asset }] : [] })},
      ${tx.json({ files: [] })}, ${input.madeBy ?? null}, ${input.madeBy ? uuid() : null},
      ${input.madeBy ? uuid() : null}, ${input.madeBy ? 1 : null})`;
  // What the same upload also left in storage.
  const upload = `${base}/workspace-artifacts/uploads/${blob}`;
  return {
    id,
    page,
    rest: [
      `${base}/workspace-artifacts/sources/${blob}.json`,
      `${base}/workspace-artifacts/asset-manifests/${blob}.json`,
      `${base}/workspace-artifacts/app-server-manifests/${blob}.json`,
      ...["index.html", "source.json", "assets.json", "server.json"].map(
        (name) => `${upload}/${name}`,
      ),
    ],
    ...(input.asset ? { asset: `${base}/workspace-artifacts/assets/${input.asset}` } : {}),
  };
}

async function insertRecording(tx: Tx, on: Fixture, input: { mine?: boolean; chat?: string } = {}) {
  const id = uuid();
  await tx`insert into recordings (id, account_id, workspace_id, owner_subject_id, title, visibility,
      session_id)
    values (${id}, ${on.account}, ${on.shared}, ${on.member}, 'Meeting',
      ${(input.mine ?? true) ? "user_private" : "workspace_shared"}, ${input.chat ?? null})`;
  return id;
}

async function insertArtifact(tx: Tx, on: Fixture, input: { chat?: string } = {}) {
  const key = objectKey(on.shared, "editable");
  const id = await insertEditableArtifact(tx, on, on.shared, key);
  await tx`update editable_artifacts set visibility = 'user_private', owner_subject_id = ${on.member}
    where id = ${id}`;
  if (input.chat)
    await tx`insert into editable_artifact_session_links (account_id, workspace_id, session_id, artifact_id)
      values (${on.account}, ${on.shared}, ${input.chat}, ${id})`;
  return { id, key };
}

async function insertTurn(
  tx: Tx,
  on: Fixture,
  chat: string,
  changes: Record<string, unknown> = {},
) {
  const id = uuid();
  await tx`insert into session_turns (id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend, account_id, workspace_id)
    values (${id}, ${chat}, ${uuid()}, 'workflow', 'completed', 1, 'Hello', 'm', 'medium', 'none',
      ${on.account}, ${on.shared})`;
  if (Object.keys(changes).length > 0)
    await tx`update session_turns set ${tx(changes)} where id = ${id}`;
  return id;
}

/** What the agent of a chat did something with. */
async function insertAttempt(
  tx: Tx,
  on: Fixture,
  chat: string,
  state: "running" | "closed" = "closed",
) {
  const turn = await insertTurn(tx, on, chat);
  const id = uuid();
  await insertRow(tx, "session_turn_attempts", {
    id,
    account_id: on.account,
    workspace_id: on.shared,
    session_id: chat,
    turn_id: turn,
    state,
    ...(state === "closed" ? { outcome: "completed", closed_at: new Date() } : {}),
    authority_epoch: 1,
    authority_visibility: "user_private",
    authority_owner_organization_membership_id: on.membership,
  });
  return { id, turn };
}

const wentAndStayed = async (rows: Record<string, Row>) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(rows).map(async ([label, row]) => [
        label,
        (await exists(row)) ? "stays" : "gone",
      ]),
    ),
  );

const interruptionOf = async (operation: string) =>
  (
    await database.admin`select id from session_attempt_interruptions where operation_id = ${operation}`
  )[0]?.id as string | undefined;

/** One step of the deletion, for a caller that does not know about steps. */
const finalizeByEarlierRelease = async (on: Fixture, scope: Scope) =>
  await withRlsContext(on.client.db, { accountId: on.account, workspaceId: null }, async (db) => {
    const [row] = await db.execute<{ result: { outcome: string } }>(
      sql`select finalize_organization_retention_deletion(${on.account}::uuid,
        ${on.membership}::uuid, ${scope.operationId}::uuid, ${scope.objectBucket}) as result`,
    );
    return row!.result;
  });

// A key that does not go along when a chat, an app or a recording goes stops the
// whole deletion at the commit, every time. So each one needs an answer here.
test("every key that could stop the deletion has an answer", async () => {
  const keys = await database.admin<{ key: string }[]>`
    with recursive going(relation) as (
      select unnest(array['sessions', 'workspace_artifacts', 'recordings']::regclass[])::oid
      union
      select reference.conrelid from pg_constraint reference
      join going on reference.confrelid = going.relation
      where reference.contype = 'f' and reference.confdeltype = 'c'
        and reference.conrelid::regclass::text not like 'editable%'
    )
    select reference.conrelid::regclass::text || '.' || (
        select string_agg(attname, ',' order by place)
        from unnest(reference.conkey) with ordinality part(number, place)
        join pg_attribute on attrelid = reference.conrelid and attnum = part.number
        where attname not in ('account_id', 'workspace_id')) as key
    from pg_constraint reference
    where reference.contype = 'f' and reference.confdeltype in ('a', 'r')
      and reference.confrelid in (select relation from going)
    order by 1`;
  const answers = {
    "deleted with the chat": [
      "company_brain_preference_proposal_receipts.attempt_id",
      "company_brain_preference_proposal_receipts.session_id",
      "company_brain_preference_proposal_receipts.turn_id",
      "organization_user_resource_grants.session_id",
      "sandbox_retained_processes.session_id",
      "sandbox_workspace_mutation_admissions.attempt_id",
      "sandbox_workspace_mutation_admissions.session_id",
      "sandbox_workspace_mutation_admissions.turn_id",
      "scheduled_task_reusable_connection_materializations.session_id",
    ],
    "the link is emptied, by another key or by the deletion": [
      "scheduled_task_runs.session_id",
      "session_command_receipts.actor_attempt_id",
    ],
    "the chat or the original stays, or goes after it": [
      "external_link_turn_authorities.source_turn_id",
      "governed_learning_activation_receipts.decision_receipt_id",
      "session_goal_revisions.actor_attempt_id",
      "session_goal_revisions.actor_turn_id",
      "session_work_claim_revisions.actor_attempt_id",
      "session_work_claim_revisions.actor_session_id",
      "session_work_claim_revisions.actor_turn_id",
      "sessions.forked_from_session_id",
      "workspace_artifact_events.source_attempt_id",
      "workspace_artifact_events.source_session_id",
      "workspace_artifact_events.source_turn_id",
      "workspace_artifact_versions.source_attempt_id",
      "workspace_artifact_versions.source_session_id",
      "workspace_artifact_versions.source_turn_id",
    ],
    "only within the same chat and its sub-chats, or the same app": [
      "company_profile_agent_automatic_activation_receipts.proposal_receipt_id",
      "company_profile_agent_confirmation_receipts.proposal_receipt_id",
      "composer_drafts.source_turn_id",
      "session_attempt_codemode_calls.approval_request_id",
      "session_attempt_interruptions.attempt_id",
      "session_attempt_interruptions.operation_id",
      "session_command_receipts.target_turn_id",
      "session_events.duplicate_of_event_id",
      "session_events.turn_attempt_id",
      "session_goal_revisions.proposal_id",
      "session_goal_revisions.rollback_of_revision_id",
      "session_pending_tool_calls.attempt_id",
      "session_realtime_modes.context_projection_id",
      "session_system_updates.delivered_history_item_id",
      "session_turn_attempts.turn_id",
      "session_turns.active_attempt_id",
      "session_turns.execution_context_turn_id",
      "sessions.nested_agent_depth_policy_session_id",
      "sessions.root_session_id",
      "task_note_events.actor_attempt_id",
      "task_note_events.actor_session_id",
      "task_note_events.actor_turn_id",
      "task_note_replacement_receipts.actor_attempt_id",
      "task_note_replacement_receipts.actor_session_id",
      "task_note_replacement_receipts.actor_turn_id",
      "task_notes.created_by_attempt_id",
      "task_notes.created_by_turn_id",
      "workspace_artifacts.current_version_id",
    ],
    // Retired memories. Nothing in the product wrote these for a chat.
    "never written for a chat": [
      "knowledge_memory_lifecycle_events.actor_attempt_id",
      "knowledge_memory_lifecycle_events.actor_session_id",
      "knowledge_memory_lifecycle_events.actor_turn_id",
      "knowledge_memory_lifecycle_events.related_memory_id",
      "knowledge_memory_lifecycle_events.target_memory_id",
      "knowledge_memory_relationships.source_memory_id",
      "knowledge_memory_relationships.target_memory_id",
    ],
  };
  expect(keys.map((row) => row.key)).toEqual(Object.values(answers).flat().sort());
}, 60_000);

for (const posture of ownerPostures)
  describe(`owner with ${posture}`, () => {
    test("takes the member's own chats, recordings, documents and apps, and nothing of anyone else", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.member, on.shared, "user_private");
        const other = await provision(client);
        const colleagueChat = await chatOf(on, on.colleague, on.shared, "user_private");
        const sharedChat = await chatOf(on, on.colleague, on.shared, "workspace_shared");
        const going: Record<string, Row> = {};
        const staying: Record<string, Row> = {};
        const erases: string[] = [];
        const keeps: string[] = [];
        const archived = [`session-archives/${on.shared}/bundle`];
        const [picture, ownPicture] = ["1".repeat(64), "2".repeat(64)];
        await seed(async (tx) => {
          going["chat"] = ["sessions", chat];
          staying["a colleague's Only me chat"] = ["sessions", colleagueChat];
          staying["a shared chat"] = ["sessions", sharedChat];
          const subChat = await chatLike(tx, chat, "sub-chat");
          going["sub-chat"] = ["sessions", subChat];
          going["copy of the chat"] = ["sessions", await chatLike(tx, chat, "copy")];
          // An archived chat keeps its content in storage.
          const oldChat = await chatLike(tx, chat, "other", {
            content_archive_state: "archived",
            content_archive_started_at: new Date().toISOString(),
            content_archived_at: new Date().toISOString(),
            content_archive: { sha256: "f".repeat(64), objectKeys: archived },
          });
          going["archived chat"] = ["sessions", oldChat];

          // What a chat can have under it that has no key that goes with it, or
          // that a guard protects.
          const schedule = await insertSchedule(tx, on, {});
          await tx`update scheduled_tasks set visibility = 'user_private',
              owner_subject_id = ${on.member}, reusable_session_id = ${chat} where id = ${schedule}`;
          staying["the member's schedule"] = ["scheduled_tasks", schedule];
          const run = uuid();
          await tx`insert into scheduled_task_runs (id, task_id, status, trigger_type, session_id,
              account_id, workspace_id, completed_at)
            values (${run}, ${schedule}, 'succeeded', 'manual', ${chat}, ${on.account}, ${on.shared},
              now())`;
          staying["the schedule's run"] = ["scheduled_task_runs", run];
          going["a scheduled turn"] = [
            "session_turns",
            await insertTurn(tx, on, chat, { scheduled_task_run_id: run }),
          ];
          const notice = uuid();
          await tx`insert into session_system_updates (id, account_id, workspace_id, session_id, kind,
              classification, source_id, dedupe_key, summary, payload, scheduled_task_run_id)
            values (${notice}, ${on.account}, ${on.shared}, ${chat}, 'scheduled_occurrence', 'info',
              ${run}, ${uuid()}, 'Due', '{"type":"scheduled_occurrence"}', ${run})`;
          going["a scheduled notice"] = ["session_system_updates", notice];
          await tx`insert into scheduled_task_reusable_connection_materializations (task_id, run_id,
              account_id, workspace_id, session_id, source_task_authority_revision,
              target_task_authority_revision, source_execution_digest, target_execution_digest)
            values (${schedule}, ${run}, ${on.account}, ${on.shared}, ${chat}, 1, 2,
              ${"a".repeat(64)}, ${"b".repeat(64)})`;
          const [memory, chatMemory, grant, proposal] = [uuid(), uuid(), uuid(), uuid()];
          await tx`insert into knowledge_memories (id, account_id, workspace_id, text,
              created_by_session_id) values (${memory}, ${on.account}, ${on.shared}, 'A', ${chat})`;
          await tx`insert into knowledge_memories (id, account_id, workspace_id, text, scope_type,
              scope_session_id) values (${chatMemory}, ${on.account}, ${on.shared}, 'B', 'session', ${chat})`;
          staying["a memory the chat saved"] = ["knowledge_memories", memory];
          going["the chat's own memory"] = ["knowledge_memories", chatMemory];
          await tx`insert into organization_user_resource_grants (id, account_id, authority_id,
              owner_organization_membership_id, workspace_id, session_id, authority_epoch, action,
              mode, context)
            values (${grant}, ${on.account}, ${uuid()}, ${on.membership}, ${on.shared}, ${chat}, 1,
              'use', 'session', 'user_private')`;
          going["what the chat was allowed to use"] = ["organization_user_resource_grants", grant];
          await tx`insert into company_brain_preference_proposal_receipts (id, account_id,
              workspace_id, operation_id, input_hash, knowledge_proposal_id, preference_id,
              revision_id, creation_event_id, session_id, turn_id, attempt_id, execution_generation,
              actor_subject_id, initiating_human_subject_id)
            values (${proposal}, ${on.account}, ${on.shared}, ${uuid()}, ${"c".repeat(64)}, ${uuid()},
              ${uuid()}, ${uuid()}, ${uuid()}, ${chat}, ${uuid()}, ${uuid()}, 1, ${on.member},
              ${on.member})`;
          going["a Skill proposal's receipt"] = [
            "company_brain_preference_proposal_receipts",
            proposal,
          ];
          await tx`insert into usage_events (account_id, workspace_id, subject_id, event_type,
              quantity, unit, idempotency_key, occurred_at, source_resource_type, source_resource_id)
            values (${on.account}, ${on.shared}, ${on.member}, 'model.tokens', 1000, 'token',
              ${uuid()}, now(), 'session', ${chat})`;

          // One Skill set that only the chat has, and one a colleague's has too.
          for (const [name, chats] of [
            ["own", [chat]],
            ["both", [subChat, colleagueChat]],
          ] as const)
            await tx`with stored as (
                insert into session_skill_sets (account_id, workspace_id, skills, digest)
                select ${on.account}, ${on.shared}, skills, encode(sha256(convert_to(skills::text, 'UTF8')), 'hex')
                from (select ${tx.json([{ name }])}::jsonb as skills) given returning digest)
              update sessions set skill_set_digest = stored.digest from stored
              where sessions.id = any(${[...chats]}::uuid[])`;

          // Every kind of stored object. An upload that was never published and
          // an export are not anyone's: those expire.
          const stored = await insertStoredObjects(tx, { ...on, workspace: on.shared }, subChat);
          for (const table of ["workspace_artifacts", "recordings"])
            await tx`update ${tx(table)} set visibility = 'user_private',
              owner_subject_id = ${on.member} where workspace_id = ${on.shared}`;
          const upload = stored.find((key) => key.includes("/uploads/"))!.split("/")[4]!;
          const expiring = (key: string) => key.includes("/export/") || key.includes(upload);
          erases.push(...stored.filter((key) => !expiring(key)));
          keeps.push(...stored.filter(expiring));
          const [recordingChunk] =
            await tx`select id from recordings where workspace_id = ${on.shared} limit 1`;
          going["recording"] = ["recordings", recordingChunk!.id];
          const madeInChat = await insertApp(tx, on, { madeBy: chat, asset: ownPicture });
          const samePicture = await insertApp(tx, on, { asset: picture });
          const sharedApp = await insertApp(tx, on, { mine: false, asset: picture });
          going["app the chat made"] = ["workspace_artifacts", madeInChat.id];
          going["app with a picture another app has"] = ["workspace_artifacts", samePicture.id];
          staying["a shared app"] = ["workspace_artifacts", sharedApp.id];
          erases.push(madeInChat.page, ...madeInChat.rest, madeInChat.asset!);
          erases.push(samePicture.page, ...samePicture.rest);
          keeps.push(sharedApp.page, ...sharedApp.rest, sharedApp.asset!);
          const document = await insertArtifact(tx, on, { chat });
          erases.push(document.key);
          const colleagueArtifact = await insertArtifact(tx, on);
          await tx`update editable_artifacts set owner_subject_id = ${on.colleague}
            where id = ${colleagueArtifact.id}`;
          keeps.push(colleagueArtifact.key);
          // Another organization stored the same content.
          const everywhere = await insertArtifact(tx, on);
          await insertEditableArtifact(tx, other, other.shared, everywhere.key);
          keeps.push(everywhere.key);

          // Files: one that only a chat that goes uses, by every way a chat can.
          const own = { owner: on.member, private: true };
          const attached = await insertFile(tx, on, on.shared, own);
          await tx`insert into opengeni_private.session_file_attachments (account_id, workspace_id,
              session_id, accepted_by, accepted_event_id, file_id)
            values (${on.account}, ${on.shared}, ${chat}, ${on.member}, ${uuid()}, ${attached.id})`;
          await tx`update session_turns set resources = ${tx.json([{ kind: "file", fileId: attached.id }])}
            where session_id = ${chat}`;
          const published = await insertFile(tx, on, on.shared, own);
          await tx`insert into opengeni_private.sandbox_file_publications (account_id, workspace_id,
              file_id, source_session_id) values (${on.account}, ${on.shared}, ${published.id}, ${chat})`;
          const throughChat = await insertFile(tx, on, on.shared, { ...own, throughChat: chat });
          const imported = await insertFile(tx, on, on.shared, own);
          await tx`update editable_artifact_blob_refs set kind = 'original_import', source_file_id = ${imported.id}
            where artifact_id = ${document.id}`;
          const shot = await insertFile(tx, on, on.shared, own);
          await tx`insert into retained_screenshot_artifacts (artifact_id, account_id, workspace_id,
              session_id, settlement_key, tool_call_id, tool_output_id, media_type, size_bytes,
              sha256, width, height, status, quota_state, ready_at)
            values (${shot.id}, ${on.account}, ${on.shared}, ${chat}, ${hexId() + hexId()}, 'call',
              'output', 'image/png', 30, ${"6".repeat(64)}, 1, 1, 'ready', 'ready', now())`;
          await tx`insert into workspace_screenshot_quotas (workspace_id, account_id, ready_bytes)
            values (${on.shared}, ${on.account}, 100)`;
          const video = await insertFile(tx, on, on.shared, own);
          const videoId = uuid();
          await tx`insert into generated_video_artifacts (id, account_id, workspace_id,
              primary_file_id, operation_id, session_id, model_id, source_mode, prompt_digest,
              content_type, size_bytes, sha256, duration_millis, width, height, fps_milli,
              video_codec, has_audio, sandbox_filename)
            values (${videoId}, ${on.account}, ${on.shared}, ${video.id}, ${uuid()}, ${chat},
              'video', 'text', ${"4".repeat(64)}, 'video/mp4', 40, ${"5".repeat(64)}, 1, 1, 1, 1,
              'h264', false, ${`generated-video-${videoId}.mp4`})`;
          await tx`insert into workspace_video_generation_quotas (workspace_id, account_id, ready_bytes)
            values (${on.shared}, ${on.account}, 100)`;
          for (const [label, file] of Object.entries({
            attached,
            published,
            throughChat,
            imported,
            shot,
            video,
          })) {
            going[`file: ${label}`] = ["files", file.id];
            erases.push(file.key);
          }
          // The same private file in a chat others can open stays readable there.
          const shownToOthers = await insertFile(tx, on, on.shared, own);
          for (const reader of [chat, sharedChat])
            await tx`insert into opengeni_private.session_file_attachments (account_id, workspace_id,
                session_id, accepted_by, accepted_event_id, file_id)
              values (${on.account}, ${on.shared}, ${reader}, ${on.member}, ${uuid()},
                ${shownToOthers.id})`;
          staying["file: also in a shared chat"] = ["files", shownToOthers.id];
          keeps.push(shownToOthers.key);
          const colleagueFile = await insertFile(tx, on, on.shared, {
            owner: on.colleague,
            private: true,
            throughChat: colleagueChat,
          });
          staying["file: read through a colleague's chat"] = ["files", colleagueFile.id];
          keeps.push(colleagueFile.key);
          // Taught by the member's own meeting and by a colleague's.
          const person = uuid();
          const taught = await insertRecording(tx, on);
          going["recording that taught a voice"] = ["recordings", taught];
          going["what was told about a recording"] = [
            "recording_events",
            await insertRow(tx, "recording_events", {
              account_id: on.account,
              workspace_id: on.shared,
              recording_id: taught,
              owner_subject_id: on.member,
              visibility: "user_private",
              type: "recording.started",
            }),
          ];
          await tx`insert into recording_speaker_voices (account_id, workspace_id, recording_id,
              version_id, speaker_label, channel, model, embedding, speech_milliseconds,
              learned_person_id)
            values (${on.account}, ${on.shared}, ${taught}, ${uuid()}, 'A', 'microphone', 'voice',
              '{0,1}', 10000, ${person})`;
          await tx`insert into recording_voiceprints (account_id, workspace_id, person_id, channel,
              model, embedding, speech_milliseconds, sample_count)
            values (${on.account}, ${on.shared}, ${person}, 'microphone', 'voice', '{0.5,0.5}', 20000, 2)`;
        });
        await offboard(on);

        const before = await readAccountState(database.admin, on.account, {});
        const turns = await database.admin`select id as turn_id from session_turns
          where session_id = ${chat} order by id`;
        expect(turns.length).toBeGreaterThan(0);
        const shown = await preview(on);
        expect(shown!.resources).toMatchObject({
          chats: 3,
          recordings: 3,
          editableArtifacts: 2,
          apps: 3,
        });
        expect(shown!.kept).toEqual([]);
        const result = await deleteAll(on);
        expect(result.finalized.deletedResources).toMatchObject({
          chats: 3,
          recordings: 3,
          editableArtifacts: 2,
          apps: 3,
          files: 6,
        });
        expect([...result.erased].sort()).toEqual([...erases].sort());
        expect(shown!.objectCount).toBe(erases.length);
        expect(result.erased.filter((key) => keeps.includes(key))).toEqual([]);
        expect(await wentAndStayed(going)).toEqual(
          Object.fromEntries(Object.keys(going).map((label) => [label, "gone"])),
        );
        expect(await wentAndStayed(staying)).toEqual(
          Object.fromEntries(Object.keys(staying).map((label) => [label, "stays"])),
        );
        const [print] = await database.admin`select embedding, speech_milliseconds, sample_count
          from recording_voiceprints where account_id = ${on.account}`;
        expect(print).toMatchObject({
          embedding: [1, 0],
          speech_milliseconds: "10000",
          sample_count: 1,
        });
        const [room] =
          await database.admin`select s.ready_bytes as pictures, v.ready_bytes as videos
          from workspace_screenshot_quotas s join workspace_video_generation_quotas v using (workspace_id)
          where workspace_id = ${on.shared}`;
        expect(room).toEqual({ pictures: "70", videos: "60" });
        expect([
          ...(await database.admin`select skills from session_skill_sets where workspace_id = ${on.shared}`),
        ]).toEqual([{ skills: [{ name: "both" }] }]);
        // Usage of the chat's turns can still be read.
        expect([
          ...(await database.admin`select turn_id from deleted_session_turns where session_id = ${chat} order by turn_id`),
        ]).toEqual([...turns]);
        // The archive queue has the archived chat's own objects.
        const queued =
          await database.admin`select * from opengeni_private.session_archive_object_deletions`.then(
            (rows) => JSON.stringify(rows),
          );
        for (const key of archived) expect(queued).toContain(key);
        const after = await readAccountState(database.admin, on.account, {});
        expect(Object.keys(stateDifference(before, after))).not.toContain("usage_events");
        // Nothing is left but the file that a chat of the others still shows.
        expect((await documentedLeftovers(on)).map((row) => row.left_behind)).toEqual([
          { onlyMeFilesElsewhere: 1 },
        ]);
      });
    }, 120_000);

    test("a chat goes also when it told other chats something or shares its sandbox with one that goes", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.member, on.shared, "user_private");
        const sharedChat = await chatOf(on, on.colleague, on.shared, "workspace_shared");
        const base = { account_id: on.account, workspace_id: on.shared };
        const told: string[] = [];
        let [other, sandbox] = ["", ""];
        await seed(async (tx) => {
          sandbox = uuid();
          await tx`update sessions set sandbox_group_id = ${sandbox} where id = ${chat}`;
          other = await chatLike(tx, chat, "other", { sandbox_group_id: sandbox });
          const [mine, theirs] = [
            await insertAttempt(tx, on, chat),
            await insertAttempt(tx, on, sharedChat),
          ];
          const back = await insertAttempt(tx, on, other);
          for (const [actor, target] of [
            [mine, sharedChat],
            [mine, other],
            [back, chat],
          ] as const)
            told.push(
              await insertRow(tx, "session_command_receipts", {
                ...base,
                actor_type: "agent_attempt",
                actor_attempt_id: actor.id,
                action: "agent.steer",
                target_session_id: target,
                operation_key: "same key",
              }),
            );
          await insertRow(tx, "session_attempt_interruptions", {
            ...base,
            operation_id: told[0],
            attempt_id: theirs.id,
            session_id: sharedChat,
            kind: "steer",
            state: "settled",
          });
          // One sandbox that is off, where both chats ran something.
          const lease = await insertRow(tx, "sandbox_leases", {
            ...base,
            sandbox_group_id: sandbox,
            liveness: "cold",
          });
          for (const [place, session] of [chat, other].entries()) {
            const direct = {
              ...base,
              session_id: session,
              lease_id: lease,
              sandbox_group_id: sandbox,
              route_kind: "home",
            };
            const admission = await insertRow(tx, "sandbox_workspace_mutation_admissions", {
              ...direct,
              workspace_generation: place + 1,
              actor_kind: "direct",
              holder_kind: "direct",
              provider_outcome: "resolved",
              settled_at: new Date(),
            });
            const process = await insertRow(tx, "sandbox_retained_processes", {
              ...direct,
              parent_admission_id: admission,
              owner_actor_kind: "direct",
              state: "exited",
              settled_at: new Date(),
            });
            await insertRow(tx, "session_background_commands", {
              ...base,
              session_id: session,
              provider: "managed",
              retained_process_id: process,
              state: "exited",
              settled_at: new Date(),
            });
          }
        });
        await offboard(on);
        expect((await preview(on))!.kept).toEqual([]);
        const { scope } = await claim(on);
        const first = await finalizeOrganizationRetentionDeletion(on.client.db, {
          ...scope,
          stepLimit: 1,
        });
        expect(first).toMatchObject({ outcome: "in_progress", taken: { chats: 1 }, left: 1 });
        const rows = async () =>
          await database.admin`select
            (select count(*)::int from sandbox_leases where sandbox_group_id = ${sandbox}) as leases,
            (select count(*)::int from sandbox_retained_processes where sandbox_group_id = ${sandbox}) as processes,
            (select count(*)::int from session_background_commands where workspace_id = ${on.shared}) as commands,
            (select count(*)::int from sandbox_workspace_mutation_admissions where sandbox_group_id = ${sandbox}) as admissions,
            (select count(*)::int from retired_session_sandbox_groups where sandbox_group_id = ${sandbox}) as retired`;
        expect(await rows()).toMatchObject([
          { leases: 1, processes: 1, commands: 1, admissions: 1, retired: 0 },
        ]);
        await finalize(on, scope);
        expect(await rows()).toMatchObject([
          { leases: 0, processes: 0, commands: 0, admissions: 0, retired: 1 },
        ]);
        expect(
          await wentAndStayed({ chat: ["sessions", chat], other: ["sessions", other] }),
        ).toEqual({ chat: "gone", other: "gone" });
        // The shared chat keeps what it was told, without a link to who told it.
        expect(
          await database.admin`select id, actor_type, actor_attempt_id from session_command_receipts
            where id = any(${told})`,
        ).toMatchObject([{ id: told[0], actor_type: "service", actor_attempt_id: null }]);
        expect(
          await exists(["session_attempt_interruptions", (await interruptionOf(told[0]!))!]),
        ).toBe(true);
      });
    }, 120_000);

    test("keeps what somebody else could be using, and the preview says why", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const first = await chatOf(on, on.member, on.shared, "user_private");
        const base = { account_id: on.account, workspace_id: on.shared };
        const kept: Record<string, { row: Row; kind: string; reason: string }> = {};
        const going: Record<string, Row> = { "the member's plain chat": ["sessions", first] };
        await seed(async (tx) => {
          const chat = async (changes: Record<string, unknown> = {}) =>
            await chatLike(tx, first, "other", changes);
          const othersChat = async (changes: Record<string, unknown> = {}) =>
            await chat({
              visibility: "workspace_shared",
              owner_organization_membership_id: null,
              owner_subject_id: null,
              ...changes,
            });
          const stays = (label: string, kind: string, reason: string, id: string) => {
            const table = {
              chats: "sessions",
              apps: "workspace_artifacts",
              recordings: "recordings",
            }[kind];
            kept[label] = { row: [table ?? "editable_artifacts", id], kind, reason };
          };
          const chatStays = async (
            label: string,
            reason: string,
            body: (id: string) => Promise<unknown>,
          ) => {
            const id = await chat();
            await body(id);
            stays(label, "chats", reason, id);
          };
          const link = async (id: string, revoked: boolean) =>
            await insertRow(tx, "session_share_links", {
              ...base,
              share_id: hexId(),
              session_id: id,
              revoked_at: revoked ? new Date() : null,
            });
          const thread = async (id: string, input: object) =>
            await insertRow(tx, "slack_interactions", {
              ...base,
              session_id: id,
              session_reservation_id: id,
              route_key: uuid(),
              slack_thread_ts: uuid(),
              triggering_provider_event_id: uuid(),
              ...input,
            });

          await chatStays("a sub-chat is shared", "shared", async (id) => {
            await chatLike(tx, id, "sub-chat", {
              visibility: "workspace_shared",
              owner_organization_membership_id: null,
              owner_subject_id: null,
            });
          });
          await chatStays("a link to it works", "share_link", async (id) => await link(id, false));
          going["the link to it was withdrawn"] = ["sessions", await chat()];
          await link(going["the link to it was withdrawn"]![1], true);
          await chatStays("in a Slack thread others see", "slack", async (id) => {
            await thread(id, { visibility: "workspace", owning_subject_id: on.member });
          });
          await chatStays("in a colleague's Slack thread", "slack", async (id) => {
            await thread(id, { visibility: "private", owning_subject_id: on.colleague });
          });
          await chatStays("shared from Slack", "slack", async (id) => {
            await insertRow(tx, "slack_shared_task_origins", { ...base, session_id: id });
          });
          going["in the member's own Slack thread"] = ["sessions", await chat()];
          await thread(going["in the member's own Slack thread"]![1], {
            visibility: "private",
            owning_subject_id: on.member,
          });

          // Schedules, agents and links of others, and the member's own.
          await chatStays("a shared schedule goes on in it", "shared_use", async (id) => {
            const task = await insertSchedule(tx, on, {});
            await tx`update scheduled_tasks set reusable_session_id = ${id} where id = ${task}`;
          });
          await chatStays("a shared schedule names it", "shared_use", async (id) => {
            await insertSchedule(tx, on, { note: `continue ${id}` });
          });
          await chatStays("a trigger of a shared schedule names it", "shared_use", async (id) => {
            await insertRow(tx, "event_triggers", {
              ...base,
              task_id: await insertSchedule(tx, on, {}),
              arguments: { chat: id },
            });
          });
          const agent = async (id: string, input: object) => {
            const agentId = await insertRow(tx, "agents", {
              ...base,
              name: id,
              name_key: id,
              origin: "human",
              ...input,
            });
            await insertRow(tx, "agent_revisions", {
              account_id: on.account,
              agent_id: agentId,
              revision: 1,
              instructions: `see ${id.toUpperCase()}`,
            });
          };
          await chatStays("a shared agent names it", "shared_use", async (id) => {
            await agent(id, { visibility: "shared", current_revision: 1 });
          });
          going["the member's own agent and schedule name it"] = ["sessions", await chat()];
          const ownId = going["the member's own agent and schedule name it"]![1];
          await agent(ownId, {
            visibility: "private",
            owner_subject_id: on.member,
            current_revision: 1,
          });
          const ownTask = await insertSchedule(tx, on, { note: ownId });
          await tx`update scheduled_tasks set visibility = 'user_private',
            owner_subject_id = ${on.member} where id = ${ownTask}`;
          await chatStays("a shared chat links to it", "shared_use", async (id) => {
            await othersChat({ links: [{ kind: "session", id }] });
          });

          // What its agent did is on the record of another chat.
          const others = await othersChat();
          for (const [table, columns] of Object.entries({
            session_work_claim_revisions: {
              session_id: others,
              root_session_id: others,
              mutation_kind: "claim",
              actor_kind: "agent",
            },
            session_goal_revisions: {
              session_id: others,
              disposition: "applied",
              change_kind: "refinement",
              actor: "agent",
            },
            external_link_turn_authorities: {
              session_id: others,
              source_kind: "agent",
              turn_id: uuid(),
            },
          }))
            await chatStays(`on the record: ${table}`, "shared_use", async (id) => {
              const { id: attempt, turn } = await insertAttempt(tx, on, id);
              const by = {
                actor_session_id: id,
                actor_turn_id: turn,
                actor_attempt_id: attempt,
                actor_execution_generation: 1,
                source_turn_id: turn,
              };
              const [names] = await tx`select array_agg(attname::text) as names from pg_attribute
                where attrelid = ${table}::regclass and attnum > 0`;
              const known = Object.entries(by).filter(([name]) => names!.names.includes(name));
              await insertRow(tx, table, { ...base, ...Object.fromEntries(known), ...columns });
            });
          await chatStays("on the record of what was learned", "shared_use", async (id) => {
            const { id: attempt, turn } = await insertAttempt(tx, on, id);
            await insertRow(tx, "governed_learning_decision_receipts", {
              ...base,
              session_id: id,
              turn_id: turn,
              attempt_id: attempt,
            });
          });

          // Apps, and the chats in them and behind them.
          const app = async (
            label: string,
            reason: string | null,
            input: Parameters<typeof insertApp>[2],
            body: (id: string) => Promise<unknown>,
          ) => {
            const { id } = await insertApp(tx, on, input);
            await body(id);
            if (reason) stays(label, "apps", reason, id);
            else going[label] = ["workspace_artifacts", id];
            return id;
          };
          const publish = (status: string) => async (id: string) =>
            await insertRow(tx, "site_publications", {
              ...base,
              site_id: id,
              label: hexId(),
              status,
            });
          const behind = await chat();
          stays("made an app that stays", "chats", "app", behind);
          const published = await app(
            "a published app",
            "published",
            { madeBy: behind },
            publish("active"),
          );
          await app("an app no longer published", null, {}, publish("unpublished"));
          await app("an installed app", "installed", {}, async (id) => {
            await insertRow(tx, "app_package_installs", { ...base, artifact_id: id });
          });
          await app("an app a shared schedule names", "shared_use", {}, async (id) => {
            await insertSchedule(tx, on, { site: id });
          });
          await app("an app a shared chat made", "shared_use", { madeBy: others }, async () => {});
          await app("an app with a colleague's chat", "shared_use", {}, async (id) => {
            await othersChat({ site_id: id, site_viewer_principal: "*" });
          });
          const inApp = { site_viewer_principal: `user:${on.member}` };
          stays(
            "in an app that stays",
            "chats",
            "app",
            await chat({ ...inApp, site_id: published }),
          );
          const ownApp = await app("the member's own app", null, {}, async () => {});
          going["in an app that goes"] = ["sessions", await chat({ ...inApp, site_id: ownApp })];
          stays(
            "somebody else's chat in the member's app",
            "chats",
            "app",
            await chat({ site_id: ownApp, site_viewer_principal: "user:somebody" }),
          );
          await chatStays("changed a shared app", "app", async (id) => {
            const { id: artifact } = await insertApp(tx, on, { mine: false });
            await insertRow(tx, "workspace_artifact_events", {
              ...base,
              artifact_id: artifact,
              type: "rolled_back",
              source_session_id: id,
              source_turn_id: uuid(),
              source_attempt_id: uuid(),
              source_execution_generation: 1,
            });
          });

          // Recordings.
          const share = async (recording: string, workspace: string) =>
            await insertRow(tx, "recording_shares", {
              account_id: on.account,
              recording_workspace_id: on.shared,
              recording_id: recording,
              workspace_id: workspace,
              shared_by_subject_id: on.member,
            });
          const sharedOut = await insertRecording(tx, on);
          await share(sharedOut, uuid());
          const toSelf = await insertRecording(tx, on);
          await share(toSelf, on.personal);
          going["a recording shared with the Personal workspace"] = ["recordings", toSelf];
          stays("a recording a team has", "recordings", "shared", sharedOut);
          stays(
            "a recording of a shared chat",
            "recordings",
            "shared_use",
            await insertRecording(tx, on, { chat: others }),
          );
          const named = await insertRecording(tx, on);
          await insertSchedule(tx, on, { recording: named });
          stays("a recording a shared schedule names", "recordings", "shared_use", named);
          await chatStays("a shared recording is of it", "recording", async (id) => {
            await insertRecording(tx, on, { mine: false, chat: id });
          });
          going["a recording of a chat that goes"] = [
            "recordings",
            await insertRecording(tx, on, { chat: first }),
          ];

          stays(
            "a document a shared chat works on",
            "editableArtifacts",
            "shared_use",
            (await insertArtifact(tx, on, { chat: others })).id,
          );

          // Copies and sandboxes, also through a chat that stays only for that.
          const origin = await chat();
          const middle = await chatLike(tx, origin, "copy");
          await chatLike(tx, middle, "copy", {
            visibility: "workspace_shared",
            owner_organization_membership_id: null,
            owner_subject_id: null,
          });
          stays("copied to a shared chat", "chats", "copied", middle);
          stays("copied to that one", "chats", "copied", origin);
          await chatStays("in the sandbox of a shared chat", "shared_sandbox", async (id) => {
            const [row] = await tx`select sandbox_group_id from sessions where id = ${id}`;
            await othersChat({ sandbox_group_id: row!.sandbox_group_id });
          });
        });
        await offboard(on);

        const expected: Record<string, number> = {};
        for (const { kind, reason } of Object.values(kept))
          expected[`${kind}: ${reason}`] = (expected[`${kind}: ${reason}`] ?? 0) + 1;
        const shown = await preview(on);
        expect(
          Object.fromEntries(shown!.kept!.map((row) => [`${row.kind}: ${row.reason}`, row.count])),
        ).toEqual(expected);
        const result = await deleteAll(on);
        expect(result.finalized.deletedResources).toMatchObject(shown!.resources!);
        expect(
          await wentAndStayed(
            Object.fromEntries(Object.entries(kept).map(([label, { row }]) => [label, row])),
          ),
        ).toEqual(Object.fromEntries(Object.keys(kept).map((label) => [label, "stays"])));
        expect(await wentAndStayed(going)).toEqual(
          Object.fromEntries(Object.keys(going).map((label) => [label, "gone"])),
        );
        // What stayed is not left behind: it is not the deletion's to take.
        expect((await documentedLeftovers(on)).map((row) => row.left_behind)).toEqual([null]);
      });
    }, 180_000);

    test("goes in steps, waits for what still runs, and a later run goes on where one stopped", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const busy = await chatOf(on, on.member, on.shared, "user_private");
        const idle: string[] = [];
        let attempt = "";
        const files: string[] = [];
        await seed(async (tx) => {
          for (let made = 0; made < 5; made += 1) idle.push(await chatLike(tx, busy, "other"));
          attempt = (await insertAttempt(tx, on, busy, "running")).id;
          for (let made = 0; made < 3; made += 1)
            files.push(
              (
                await insertFile(tx, on, on.shared, {
                  owner: on.member,
                  private: true,
                  throughChat: idle[made]!,
                })
              ).id,
            );
        });
        await offboard(on);
        const { scope } = await claim(on);
        const step = async (input = scope) =>
          await finalizeOrganizationRetentionDeletion(on.client.db, { ...input, stepLimit: 2 });
        expect(await step()).toMatchObject({ outcome: "in_progress", taken: { chats: 2 } });
        expect(
          (await Promise.all(idle.map((id) => exists(["sessions", id])))).filter(Boolean),
        ).toHaveLength(3);
        // An administrator still sees what is left, and only that.
        expect(await failure(preview(on))).toBeUndefined();
        expect(await step()).toMatchObject({ taken: { chats: 2 } });
        const last = await step();
        expect(last).toMatchObject({ taken: { chats: 1 }, left: 0, busy: { chats: 1 } });
        expect(await step()).toMatchObject({ taken: {}, left: 0, busy: { chats: 1 } });
        expect(await exists(["sessions", busy])).toBe(true);
        await failOrganizationRetentionDeletion(on.client.db, {
          ...scope,
          reasonCode: "retention_content_in_use",
        });
        // The previous release asks for everything at once: nothing goes then.
        const second = await claim(on);
        expect(await failure(finalizeByEarlierRelease(on, second.scope))).toMatchObject({
          constraint_name: "retention_deletion_incomplete",
          message: 'retention deletion left: {"chats": 1}',
        });
        await database.admin`update session_turn_attempts
          set state = 'closed', outcome = 'completed', closed_at = now() where id = ${attempt}`;
        const finalized = await finalize(on, second.scope, 2);
        // What the first run took is counted too.
        expect(finalized).toMatchObject({ deletedResources: { chats: 6, files: 3 } });
        expect(await eraseObjects(on, second.scope)).toHaveLength(3);
        expect(await exists(["sessions", busy])).toBe(false);
        expect((await Promise.all(files.map((id) => exists(["files", id])))).some(Boolean)).toBe(
          false,
        );
      });
    }, 120_000);

    test("keeps what is shared while a step runs", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.member, on.shared, "user_private");
        let [slow, app, recording, artifact] = ["", "", "", ""];
        await seed(async (tx) => {
          // Apps go first, by id.
          [slow, app] = [(await insertApp(tx, on)).id, (await insertApp(tx, on)).id].sort() as [
            string,
            string,
          ];
          recording = await insertRecording(tx, on);
          artifact = (await insertArtifact(tx, on)).id;
        });
        const shared: Row[] = [
          ["workspace_artifacts", app],
          ["recordings", recording],
          ["editable_artifacts", artifact],
          ["sessions", chat],
        ];
        await offboard(on);
        const { scope } = await claim(on);
        let step!: ReturnType<typeof finalizeOrganizationRetentionDeletion>;
        await seed(async (tx) => {
          for (const [table, id] of shared)
            await tx`update ${tx(table)} set visibility = 'workspace_shared' where id = ${id}`;
          // The step has its list, and waits here before it comes to the others.
          await tx`select 1 from workspace_artifact_versions where artifact_id = ${slow} for update`;
          step = finalizeOrganizationRetentionDeletion(on.client.db, scope);
          for (let waiting = 0; waiting === 0;)
            waiting = (
              await tx`select 1 from pg_locks waiting
                where not granted and pg_backend_pid() = any(pg_blocking_pids(waiting.pid))`
            ).length;
        });
        expect(await step).toMatchObject({ outcome: "in_progress", taken: { apps: 1 }, left: 4 });
        expect(await finalize(on, scope)).toMatchObject({
          deletedResources: { apps: 1, recordings: 0, editableArtifacts: 0, chats: 0 },
        });
        for (const row of shared) expect([row, await exists(row)]).toEqual([row, true]);
      });
    }, 120_000);

    test("the previous release's sweep takes everything in one call", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.member, on.shared, "user_private");
        // Copied to the member's Personal workspace, which goes at the end.
        const copied = await chatOf(on, on.member, on.shared, "user_private");
        await seed(async (tx) => {
          await chatLike(tx, chat, "other");
          await chatLike(tx, copied, "copy", { workspace_id: on.personal });
        });
        await offboard(on);
        const { scope } = await claim(on);
        expect(await finalizeByEarlierRelease(on, scope)).toMatchObject({
          outcome: "cleanup_pending",
          deletedResources: { chats: 3, personalWorkspaces: 1 },
        });
        expect(
          await wentAndStayed({ chat: ["sessions", chat], copied: ["sessions", copied] }),
        ).toEqual({ chat: "gone", copied: "gone" });
      });
    }, 120_000);

    test("a chat copied to the Personal workspace goes in the last step", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const copied = await chatOf(on, on.member, on.shared, "user_private");
        const other = await chatOf(on, on.member, on.shared, "user_private");
        await seed(async (tx) => {
          await chatLike(tx, copied, "copy", { workspace_id: on.personal });
        });
        await offboard(on);
        const { scope } = await claim(on);
        const first = await finalizeOrganizationRetentionDeletion(on.client.db, {
          ...scope,
          stepLimit: 5,
        });
        expect(first).toMatchObject({ outcome: "cleanup_pending", deletedResources: { chats: 2 } });
        expect(
          await wentAndStayed({ copied: ["sessions", copied], other: ["sessions", other] }),
        ).toEqual({ copied: "gone", other: "gone" });
      });
    }, 120_000);

    test("a sandbox that is on is asked to stop, and its chat goes after that", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.member, on.shared, "user_private");
        let lease = "";
        const [row] =
          await database.admin`select sandbox_group_id from sessions where id = ${chat}`;
        await seed(async (tx) => {
          lease = await insertRow(tx, "sandbox_leases", {
            account_id: on.account,
            workspace_id: on.shared,
            sandbox_group_id: row!.sandbox_group_id,
            liveness: "warm",
            backend: "kubernetes",
            instance_id: "one",
          });
        });
        await offboard(on);
        const { scope } = await claim(on);
        const step = async () =>
          await finalizeOrganizationRetentionDeletion(on.client.db, { ...scope, stepLimit: 5 });
        const held = await step();
        expect(held).toMatchObject({
          outcome: "in_progress",
          taken: {},
          busy: { chats: 1 },
          busyGroups: [{ workspaceId: on.shared, sandboxGroupId: row!.sandbox_group_id }],
        });
        if (held.outcome !== "in_progress") throw new Error("unexpected");
        await endOrganizationRetentionSandboxes(on.client.db, {
          organizationId: on.account,
          groups: held.busyGroups,
        });
        await database.admin`update sandbox_leases set liveness = 'cold', instance_id = null
          where id = ${lease}`;
        expect(await step()).toMatchObject({ deletedResources: { chats: 1 } });
        expect(await exists(["sandbox_leases", lease])).toBe(false);
      });
    }, 120_000);

    test("a picture that another app got meanwhile is not erased", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const picture = "7".repeat(64);
        let [page, asset] = ["", ""];
        await seed(async (tx) => {
          const app = await insertApp(tx, on, { asset: picture });
          [page, asset] = [app.page, app.asset!];
        });
        await offboard(on);
        const { scope } = await claim(on);
        await finalize(on, scope);
        await seed(async (tx) => void (await insertApp(tx, on, { mine: false, asset: picture })));
        const erased = await eraseObjects(on, scope);
        expect(erased).toContain(page);
        expect(erased).not.toContain(asset);
      });
    }, 120_000);
  });
