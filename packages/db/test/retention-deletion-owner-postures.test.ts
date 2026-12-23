// Deletion after the retention period can't be undone, and it can't be asked
// what it forgot. These tests seed one member with something of every kind, and
// things others own beside it, and compare what is left with what should be,
// under an owner that bypasses row security and one that does not.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  changePreferenceRegistryScope,
  claimOrganizationRetentionDeletion,
  completeOrganizationRetentionDeletion,
  createSession,
  failOrganizationRetentionDeletion,
  finalizeOrganizationRetentionDeletion,
  listOrganizationRetentionDeletionObjects,
  previewOrganizationRetentionDeletions,
  recordOrganizationRetentionObjectDeleted,
  supersedePreferenceRegistry,
  withRlsContext,
  type DbClient,
} from "../src";
import { provisionMemberOrganization, memberTeardowns } from "./helpers/member-organization";
import {
  acquireOwnerPostureDatabase,
  documentedCheck,
  ownerPostures,
  readAccountState,
  stateDifference,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;
beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("retention-owner-postures");
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

const uuid = () => crypto.randomUUID();
const hexId = () => uuid().replaceAll("-", "");
const bucket = "retention-bucket";

type Fixture = Awaited<ReturnType<typeof provision>>;
type Row = readonly [table: string, id: string];
type StoredFile = Awaited<ReturnType<typeof insertFile>>;

async function provision(client: DbClient) {
  const org = await provisionMemberOrganization(client, database.admin);
  const [membership] = await database.admin<{ personal: string }[]>`
    select personal_workspace_id as personal from organization_memberships where id = ${org.member.id}`;
  return {
    client,
    org,
    account: org.organizationId,
    shared: org.workspaceId,
    personal: membership!.personal,
    membership: org.member.id,
    member: org.targetSubject,
    colleague: org.ownerSubject,
  };
}

/** Seed as the superuser without triggers: only the rows matter here. */
const seed = async (body: (tx: postgres.TransactionSql) => Promise<void>) =>
  await database.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await body(tx);
  });

const exists = async ([table, id]: Row) =>
  (await database.admin.unsafe(`select 1 from ${table} where id = $1::uuid`, [id])).length === 1;

const objectKey = (workspace: string, name: string) => `workspaces/${workspace}/${name}/${uuid()}`;

async function insertAuthority(
  tx: postgres.TransactionSql,
  on: Fixture,
  kind: string,
  resource: string,
) {
  const id = uuid();
  await tx`insert into organization_user_resource_authorities (id, account_id,
      organization_membership_id, resource_kind, resource_id, origin_workspace_id, status)
    values (${id}, ${on.account}, ${on.membership}, ${kind}, ${resource}, ${on.shared}, 'active')`;
  return id;
}

async function insertFile(
  tx: postgres.TransactionSql,
  on: Fixture,
  workspace: string,
  input: { owner?: string; private?: boolean; throughChat?: string } = {},
) {
  const id = uuid();
  const key = objectKey(workspace, "files");
  await tx`insert into files (id, account_id, workspace_id, filename,
      safe_filename, content_type, size_bytes, bucket, object_key, owner_subject_id,
      private_owner_subject_ids, read_through_session_id, status)
    values (${id}, ${on.account}, ${workspace}, 'a', 'a',
      'text/plain', 1, ${bucket}, ${key}, ${input.owner ?? null},
      ${input.private ? [input.owner!] : null}, ${input.throughChat ?? null}, 'ready')`;
  return { id, key };
}

async function insertDocument(
  tx: postgres.TransactionSql,
  on: Fixture,
  workspace: string,
  file: string,
  owner: "member" | "legacy member" | "workspace" | "organization" | "colleague",
) {
  const id = uuid();
  const base = uuid();
  await tx`insert into document_bases (id, name, account_id, workspace_id)
    values (${base}, 'Documents', ${on.account}, ${workspace})`;
  const authority = owner === "member" ? await insertAuthority(tx, on, "document", id) : null;
  const subject = owner === "colleague" ? on.colleague : on.member;
  const kind = owner === "workspace" || owner === "organization" ? owner : "personal";
  await tx`insert into documents (id, base_id, file_id, title, account_id, workspace_id,
      origin_workspace_id, authority_kind, authority_workspace_id, authority_subject_id, created_by,
      authority_id, owner_organization_membership_id, visibility)
    values (${id}, ${base}, ${file}, 'Notes', ${on.account}, ${workspace}, ${workspace}, ${kind},
      ${owner === "organization" || owner === "member" ? null : workspace},
      ${kind === "personal" ? subject : null}, ${subject}, ${authority},
      ${authority ? on.membership : null}, ${kind === "personal" ? "private" : "workspace"})`;
  return id;
}

async function insertConnection(
  tx: postgres.TransactionSql,
  on: Fixture,
  owner: "member" | "legacy member" | "workspace",
) {
  const id = uuid();
  const authority = owner === "member" ? await insertAuthority(tx, on, "connection", id) : null;
  await tx`insert into connections (id, account_id, workspace_id, provider_domain, kind,
      credential_encrypted, subject_id, authority_scope, authority_id,
      owner_organization_membership_id, origin_workspace_id)
    values (${id}, ${on.account}, ${on.shared}, 'tools.example', 'oauth2', 'secret',
      ${owner === "workspace" ? null : on.member},
      ${owner === "member" ? "user" : owner === "workspace" ? "workspace" : "legacy_user"},
      ${authority}, ${authority ? on.membership : null}, ${on.shared})`;
  return { id, authority };
}

async function insertVault(
  tx: postgres.TransactionSql,
  on: Fixture,
  input: { mine: boolean; connection?: string },
) {
  const id = uuid();
  const authority = input.mine ? await insertAuthority(tx, on, "vault", id) : null;
  await tx`insert into vaults (id, account_id, workspace_id, owner_kind, name, authority_id,
      owner_organization_membership_id, provider_connection_id, source, provider_vault_ref, mode)
    values (${id}, ${on.account}, ${on.shared}, ${input.mine ? "user" : "workspace"}, ${id},
      ${authority}, ${input.mine ? on.membership : null}, ${input.connection ?? null},
      ${input.connection ? "onepassword" : "opengeni"}, ${input.connection ? "vault" : null},
      ${input.connection ? "read_only" : "read_write"})`;
  return id;
}

async function insertRig(tx: postgres.TransactionSql, on: Fixture, mine: boolean) {
  const id = uuid();
  const authority = mine ? await insertAuthority(tx, on, "rig", id) : null;
  await tx`insert into rigs (id, account_id, workspace_id, name, authority_scope, authority_id,
      owner_organization_membership_id)
    values (${id}, ${on.account}, ${on.shared}, ${id}, ${mine ? "user" : "workspace"}, ${authority},
      ${mine ? on.membership : null})`;
  return id;
}

async function insertEditableArtifact(
  tx: postgres.TransactionSql,
  on: Fixture,
  workspace: string,
  key: string,
) {
  const id = hexId();
  await tx`insert into editable_artifacts (account_id, workspace_id, id, modality, title,
      authorization_revision, state_hash, created_by_subject_id)
    values (${on.account}, ${workspace}, ${id}, 'document', 'Draft', 1, ${`sha256:${"a".repeat(64)}`},
      ${on.member})`;
  await tx`insert into editable_artifact_blob_refs (account_id, workspace_id, artifact_id, id,
      kind, object_reference, byte_size, content_hash, mime_type)
    values (${on.account}, ${workspace}, ${id}, ${hexId()}, 'snapshot', ${key}, 1,
      ${`sha256:${"b".repeat(64)}`}, 'application/json')`;
}

/** One stored object of every kind a workspace can have, and the keys. */
async function insertStoredObjects(tx: postgres.TransactionSql, on: Fixture, chat: string) {
  const { account, personal: workspace } = on;
  const prefix = `workspaces/${workspace}`;
  const keys: string[] = [];
  const add = (name: string) => {
    const key = objectKey(workspace, name);
    keys.push(key);
    return key;
  };
  for (const revision of [1]) {
    await tx`insert into workspace_captures (account_id, workspace_id, session_id, revision,
        lease_epoch, manifest_key, tree_index_key, blob_keys)
      values (${account}, ${workspace}, ${chat}, ${revision}, 1, ${add("manifest")}, ${add("tree")},
        ${tx.json([add("blob"), add("blob")])})`;
  }
  // An app version with its source and the files it was built from, twice the
  // same asset, and an upload that was never published.
  const [asset, server] = ["c".repeat(64), "d".repeat(64)];
  const app = uuid();
  await tx`insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
      created_by_subject_id) values (${app}, ${account}, ${workspace}, 'app', 'App', ${on.member})`;
  for (const revision of [1, 2])
    await tx`insert into workspace_artifact_versions (account_id, workspace_id, artifact_id,
        revision, content_key, size_bytes, source_key, source_size_bytes, operation_key,
        created_by_subject_id, asset_manifest, server_manifest)
      values (${account}, ${workspace}, ${app}, ${revision}, ${add("page")}, 1, ${add("source")}, 1,
        ${uuid()}, ${on.member}, ${tx.json({ files: [{ path: "a.js", sha256: asset }] })},
        ${tx.json({ files: [{ path: "s.js", sha256: server }] })})`;
  keys.push(
    `${prefix}/workspace-artifacts/assets/${asset}`,
    `${prefix}/app-server-files/${server}`,
  );
  const upload = uuid();
  await tx`insert into workspace_artifact_uploads (id, account_id, workspace_id, owner_id, expires_at)
    values (${upload}, ${account}, ${workspace}, ${on.member}, now())`;
  keys.push(
    ...["index.html", "source.json", "assets.json", "server.json"].map(
      (name) => `${prefix}/workspace-artifacts/uploads/${upload}/${name}`,
    ),
    `${prefix}/workspace-artifacts/blobs/${upload}.html`,
    `${prefix}/workspace-artifacts/sources/${upload}.json`,
    `${prefix}/workspace-artifacts/asset-manifests/${upload}.json`,
    `${prefix}/workspace-artifacts/app-server-manifests/${upload}.json`,
  );
  await tx`insert into app_package_exports (account_id, workspace_id, object_key, expires_at,
      next_attempt_at) values (${account}, ${workspace}, ${add("export")}, now(), now())`;
  // A meeting and a recorded browser session.
  for (const kind of ["audio", "video"]) {
    const recording = uuid();
    await tx`insert into recordings (id, account_id, workspace_id, owner_subject_id, title)
      values (${recording}, ${account}, ${workspace}, ${on.member}, 'Recording')`;
    await tx`insert into recording_tracks (account_id, workspace_id, recording_id, track_number,
        kind, source, mime_type, prepared_bytes, prepared_object_key)
      values (${account}, ${workspace}, ${recording}, 0, ${kind}, 'microphone', 'audio/mp4', 1,
        ${add("prepared")})`;
    await tx`insert into recording_chunks (account_id, workspace_id, recording_id, track_number,
        chunk_number, byte_length, sha256, start_milliseconds, duration_milliseconds, object_key)
      values (${account}, ${workspace}, ${recording}, 0, 0, 1, ${"e".repeat(64)}, 0, 1,
        ${add("chunk")})`;
    keys.push(
      ...(kind === "audio" ? ["speakers"] : ["mp4", "actions.json"]).map(
        (name) => `${prefix}/recordings/${recording}/prepared/track-0.${name}`,
      ),
    );
  }
  for (const author of [on.member, on.colleague]) {
    const key = `feedback/${account}/${workspace}/${uuid()}`;
    keys.push(key);
    await tx`insert into feedback_submissions (account_id, workspace_id, subject_id,
        idempotency_key, session_id, sentiment, screenshots)
      values (${account}, ${workspace}, ${author}, ${uuid()}, ${chat}, 'negative',
        ${tx.json([{ objectKey: key }])})`;
  }
  const editable = add("editable");
  for (let copy = 0; copy < 2; copy++) await insertEditableArtifact(tx, on, workspace, editable);
  return keys;
}

/** Rows other than documents that keep a shared workspace's file, by what they are. */
const fileUses: Record<
  string,
  (tx: postgres.TransactionSql, on: Fixture, chat: string, file: string) => Promise<unknown>
> = {
  "attached to a chat": (tx, on, chat, file) =>
    tx`insert into opengeni_private.session_file_attachments (account_id, workspace_id, session_id,
        accepted_by, accepted_event_id, file_id)
      values (${on.account}, ${on.shared}, ${chat}, ${on.member}, ${uuid()}, ${file})`,
  "published from a sandbox": (tx, on, _chat, file) =>
    tx`insert into opengeni_private.sandbox_file_publications (account_id, workspace_id, file_id)
      values (${on.account}, ${on.shared}, ${file})`,
  "sent to a colleague's private Slack thread": async (tx, on, chat, file) => {
    const [interaction, connection] = [uuid(), uuid()];
    await tx`insert into slack_interactions (id, account_id, workspace_id, connection_id,
        slack_team_id, slack_channel_id, slack_thread_ts, route_key, triggering_provider_event_id,
        owning_subject_id, visibility, session_id, session_reservation_id)
      values (${interaction}, ${on.account}, ${on.shared}, ${connection}, 'T1', 'D1', '1',
        ${uuid()}, ${uuid()}, ${on.colleague}, 'private', ${chat}, ${chat})`;
    await tx`insert into opengeni_private.slack_file_upload_operations (account_id, workspace_id,
        session_id, interaction_id, connection_id, file_id, subject_id, operation_id, request_digest)
      values (${on.account}, ${on.shared}, ${chat}, ${interaction}, ${connection}, ${file},
        ${on.colleague}, ${uuid()}, ${"a".repeat(64)})`;
  },
  "downloaded in a browser": (tx, on, _chat, file) =>
    tx`insert into browser_session_retained_downloads (account_id, workspace_id, browser_session_id,
        download_id, download, file_id, upload_id)
      values (${on.account}, ${on.shared}, ${uuid()}, ${uuid()}, '{}', ${file}, ${uuid()})`,
  "imported into an editable document": (tx, on, _chat, file) =>
    tx`insert into editable_artifact_blob_refs (account_id, workspace_id, artifact_id, id, kind,
        object_reference, byte_size, content_hash, mime_type, source_file_id)
      values (${on.account}, ${on.shared}, ${hexId()}, ${hexId()}, 'original_import',
        ${`editable/${uuid()}`}, 1, ${`sha256:${"b".repeat(64)}`}, 'text/plain', ${file})`,
  "generated image": (tx, on, _chat, file) =>
    tx`insert into generated_image_artifacts (artifact_id, account_id, workspace_id, settlement_key,
        tool_call_id, source_strategy, provider_id, provider_binding_hash, media_type, size_bytes,
        sha256, width, height, sandbox_path)
      values (${file}, ${on.account}, ${on.shared}, ${hexId() + hexId()}, 'call', 'provider_adapter',
        'images', ${"2".repeat(64)}, 'image/png', 1, ${"3".repeat(64)}, 1, 1,
        ${`/workspace/generated-images/generated-image-${uuid()}.png`})`,
  "generated video": (tx, on, _chat, file) => {
    const id = uuid();
    return tx`insert into generated_video_artifacts (id, account_id, workspace_id, primary_file_id,
        operation_id, model_id, source_mode, prompt_digest, content_type, size_bytes, sha256,
        duration_millis, width, height, fps_milli, video_codec, has_audio, sandbox_filename)
      values (${id}, ${on.account}, ${on.shared}, ${file}, ${uuid()}, 'video', 'text',
        ${"4".repeat(64)}, 'video/mp4', 1, ${"5".repeat(64)}, 1, 1, 1, 1, 'h264', false,
        ${`generated-video-${id}.mp4`})`;
  },
  "retained screenshot": (tx, on, _chat, file) =>
    tx`insert into retained_screenshot_artifacts (artifact_id, account_id, workspace_id,
        settlement_key, tool_call_id, tool_output_id, media_type, size_bytes, sha256, width, height)
      values (${file}, ${on.account}, ${on.shared}, ${hexId() + hexId()}, 'call', 'output',
        'image/png', 1, ${"6".repeat(64)}, 1, 1)`,
  "a colleague's own Knowledge source": (tx, on, _chat, file) =>
    tx`insert into knowledge_document_versions (account_id, scope_kind, scope_subject_id, scope_key,
        source_id, object_id, version_generation, external_version_id, content_sha256, ingestion_key,
        acl_version_id, acl_generation, operation_id, input_hash, actor_kind, actor_subject_id,
        initiating_human_subject_id, file_id)
      values (${on.account}, 'personal', ${on.colleague},
        opengeni_private.scoped_knowledge_scope_key('personal', null, ${on.colleague}), ${uuid()},
        ${uuid()}, 1, '1', ${"7".repeat(64)}, ${uuid()}, ${uuid()}, 1, ${uuid()}, ${"8".repeat(64)},
        'human', ${on.colleague}, ${on.colleague}, ${file})`,
  "a workspace Knowledge entry": (tx, on, _chat, file) =>
    tx`insert into knowledge_entries (account_id, origin_workspace_id, scope, scope_workspace_id,
        prepared_file_id)
      values (${on.account}, ${on.shared}, 'workspace', ${on.shared}, ${file})`,
};

async function insertSchedule(tx: postgres.TransactionSql, on: Fixture, config: object) {
  const id = uuid();
  await tx`insert into scheduled_tasks (id, name, schedule, temporal_schedule_id, agent_config,
      account_id, workspace_id, execution_digest)
    values (${id}, 'Report', '{}', ${id}, ${tx.json(config as never)}, ${on.account}, ${on.shared},
      ${"9".repeat(64)})`;
  return id;
}

async function insertKnowledge(
  tx: postgres.TransactionSql,
  on: Fixture,
  subject: string | null,
  file: string,
) {
  const entry = uuid();
  await tx`insert into knowledge_entries (id, account_id, origin_workspace_id, scope,
      scope_workspace_id, scope_subject_id)
    values (${entry}, ${on.account}, ${on.shared}, ${subject ? "personal" : "workspace"},
      ${subject ? null : on.shared}, ${subject})`;
  // With a document the entry has no column that names the file.
  await tx`insert into knowledge_entry_revisions (account_id, entry_id, number, body, actor)
    values (${on.account}, ${entry}, 1, ${tx.json({
      kind: "source",
      source: { documentId: uuid(), fileId: file },
    })}, '{}')`;
}

/** Two entries that point at each other, so neither can go first. */
async function insertLinkedKnowledge(
  tx: postgres.TransactionSql,
  on: Fixture,
  owner: { workspace: string } | { subject: string },
): Promise<Record<string, Row>> {
  const [entry, linked, revision, back, batch] = [uuid(), uuid(), uuid(), uuid(), uuid()];
  const subject = "subject" in owner ? owner.subject : null;
  const workspace = "workspace" in owner ? owner.workspace : null;
  await tx`insert into knowledge_review_batches (id, account_id, origin_workspace_id, owner_key)
    values (${batch}, ${on.account}, ${on.shared},
      ${subject ? `personal:${subject}` : `workspace:${workspace}`})`;
  for (const id of [entry, linked])
    await tx`insert into knowledge_entries (id, account_id, origin_workspace_id, scope,
        scope_workspace_id, scope_subject_id)
      values (${id}, ${on.account}, ${on.shared}, ${subject ? "personal" : "workspace"},
        ${workspace}, ${subject})`;
  await tx`insert into knowledge_entry_revisions (id, account_id, entry_id, number, body, actor,
      review_batch_id)
    values (${revision}, ${on.account}, ${entry}, 1, '{"kind":"note"}', '{}', ${batch}),
      (${back}, ${on.account}, ${linked}, 1, '{"kind":"group"}', '{}', null)`;
  await tx`insert into knowledge_entry_revisions (account_id, entry_id, number, body, actor,
      previous_revision_id)
    values (${on.account}, ${linked}, 2, '{"kind":"group"}', '{}', ${back})`;
  await tx`update knowledge_entries set version = 1, published_revision_id = ${revision},
      latest_revision_id = ${revision} where id = ${entry}`;
  await tx`insert into knowledge_entry_links (account_id, entry_id, revision_id, ordinal,
      target_entry_id, target_revision_id, relation)
    values (${on.account}, ${entry}, ${revision}, 0, ${linked}, ${back}, 'evidence'),
      (${on.account}, ${linked}, ${back}, 0, ${entry}, null, 'related_to')`;
  await tx`insert into knowledge_entry_operations (account_id, origin_workspace_id, operation_id,
      entry_id, actor, request_hash, receipt)
    values (${on.account}, ${on.shared}, ${uuid()}, ${entry}, '{}', 'hash', '{}')`;
  return {
    "Knowledge entry": ["knowledge_entries", entry],
    "Knowledge entry another one links to": ["knowledge_entries", linked],
    "Knowledge revision": ["knowledge_entry_revisions", revision],
    ...(subject ? { "Knowledge review batch": ["knowledge_review_batches", batch] } : {}),
  };
}

/** What only this person can read, with the instructions they have in each workspace. */
async function insertOwn(
  tx: postgres.TransactionSql,
  on: Fixture,
  subject: string,
  workspaces: string[] = [on.shared],
): Promise<Record<string, Row>> {
  const knowledge = await insertLinkedKnowledge(tx, on, { subject });
  const [skill, text, facet, installation] = [uuid(), uuid(), uuid(), uuid()];
  await tx`insert into preference_registry_preferences (id, account_id, stable_key, scope,
      scope_subject_id, status, activation_version, active_revision_id, active_revision,
      active_content_hash, created_by_subject_id)
    values (${skill}, ${on.account}, ${`skill-${skill}`}, 'user', ${subject}, 'active', 1, ${text},
      1, encode(sha256('Mine'), 'hex'), ${subject})`;
  await tx`insert into preference_registry_revisions (id, account_id, preference_id, revision, title,
      description, content, content_hash, conflict_strategy, provenance_source, trust,
      created_by_subject_id)
    values (${text}, ${on.account}, ${skill}, 1, 'Mine', 'Mine', 'Mine',
      encode(sha256('Mine'), 'hex'), 'override', 'human', 'personal', ${subject})`;
  await tx`insert into preference_registry_events (account_id, preference_id, type, version,
      new_revision_id, actor_subject_id, reason)
    values (${on.account}, ${skill}, 'activated', 1, ${text}, ${subject}, 'Saved')`;
  await tx`insert into skill_source_bindings (account_id, workspace_id, plugin_id, facet_key,
      preference_id, skill_facet_id)
    values (${on.account}, ${on.shared}, ${uuid()}, 'skill', ${skill}, ${facet})`;
  await tx`insert into capability_facet_installations (id, account_id, workspace_id,
      plugin_installation_id, facet_id)
    values (${installation}, ${on.account}, ${on.shared}, ${uuid()}, ${facet})`;
  await tx`insert into capability_component_owners (account_id, workspace_id,
      facet_installation_id, owner_kind, owner_id)
    values (${on.account}, ${on.shared}, ${installation}, 'direct', 'person')`;

  const settings = uuid();
  await tx`insert into agent_learning_revisions (id, account_id, origin_workspace_id, owner_key,
      subject_id, context_key, version, settings, operation_id, request_hash, actor_subject_id)
    values (${settings}, ${on.account}, ${on.shared}, ${`personal:${subject}`}, ${subject},
      'chat', ${workspaces.length + 1}, '{}',
      ${uuid()}, 'hash', ${subject})`;
  const rows: Record<string, Row> = {
    ...knowledge,
    Skill: ["preference_registry_preferences", skill],
    "Skill text": ["preference_registry_revisions", text],
    "Skill installation": ["capability_facet_installations", installation],
    "learning settings": ["agent_learning_revisions", settings],
  };
  for (const [index, workspace] of workspaces.entries()) {
    const id = uuid();
    await tx`insert into personal_instruction_revisions (id, account_id, workspace_id, subject_id,
        content, source, status)
      values (${id}, ${on.account}, ${workspace}, ${subject}, 'Be brief', 'human', 'applied')`;
    await tx`insert into personal_instruction_heads (account_id, workspace_id, subject_id,
        revision_id, version)
      values (${on.account}, ${workspace}, ${subject}, ${id}, 1)`;
    rows[`instructions ${index}`] = ["personal_instruction_revisions", id];
  }
  return rows;
}

const attachment = (file: string) => [{ kind: "file", fileId: file }];
const avatar = (file: string) => ({ kind: "image", artifactId: file });

/** An agent of the shared workspace, or of the whole organization. */
const insertAgent = (
  tx: postgres.TransactionSql,
  on: Fixture,
  scope: "workspace" | "organization",
  file: string,
) =>
  tx`insert into agents (account_id, workspace_id, scope, agent_key, visibility, name, name_key,
      origin, avatar)
    values (${on.account}, ${scope === "workspace" ? on.shared : null}, ${scope},
      ${scope === "workspace" ? null : "reporter"}, 'workspace', 'Reporter', 'reporter', 'app',
      ${tx.json(avatar(file))})`;

const insertNewChatDraft = (
  tx: postgres.TransactionSql,
  on: Fixture,
  author: string,
  file: string,
) =>
  tx`insert into new_session_drafts (account_id, workspace_id, subject_id, model,
      reasoning_effort, resources)
    values (${on.account}, ${on.shared}, ${author}, 'm', 'medium', ${tx.json(attachment(file))})`;

/**
 * What names a shared workspace's file in JSON alone, by what it is. `chat` is
 * a colleague's private chat.
 */
const fileNames: Record<
  string,
  (tx: postgres.TransactionSql, on: Fixture, chat: string, file: string) => Promise<unknown>
> = {
  "in a colleague's chat": (tx, _on, chat, file) =>
    tx`update sessions set resources = resources || ${tx.json(attachment(file))} where id = ${chat}`,
  "in a colleague's message": (tx, on, chat, file) =>
    tx`insert into session_turns (session_id, trigger_event_id, temporal_workflow_id, status,
        position, prompt, model, reasoning_effort, sandbox_backend, account_id, workspace_id,
        resources)
      values (${chat}, ${uuid()}, 'workflow', 'completed', 1, 'Hello', 'm', 'medium', 'none',
        ${on.account}, ${on.shared}, ${tx.json(attachment(file))})`,
  "in a chat a colleague imported": async (tx, on, chat, file) => {
    const imported = await tx<{ id: string }[]>`insert into sessions
      select (jsonb_populate_record(original, jsonb_build_object('id', gen_random_uuid(),
        'imported_archive_import_id', 'import', 'imported_archive_imported_at', now(),
        'imported_archive_request_hash', ${"1".repeat(64)}::text,
        'imported_archive_subject_id', ${on.colleague}::text, 'imported_archive_next_offset', 0,
        'resources', '[]'::jsonb))).*
      from sessions original where id = ${chat} returning id`;
    await tx`insert into session_events (session_id, sequence, type, account_id, workspace_id, payload)
      values (${imported[0]!.id}, 1, 'user.message', ${on.account}, ${on.shared},
        ${tx.json({ attachments: { fileIds: [file] } })})`;
  },
  "in a colleague's schedule": (tx, on, _chat, file) =>
    insertSchedule(tx, on, { prompt: "Summarize", resources: attachment(file.toUpperCase()) }),
  "required by a colleague's schedule": (tx, on, _chat, file) =>
    insertSchedule(tx, on, { incidentPolicy: { requiredResources: attachment(file) } }),
  "in a scheduled run that waits": async (tx, on, _chat, file) => {
    const task = await insertSchedule(tx, on, {});
    await tx`insert into scheduled_task_runs (task_id, trigger_type, account_id, workspace_id,
        accepted_execution_snapshot, accepted_execution_digest)
      select ${task}, 'manual', ${on.account}, ${on.shared}, snapshot,
        encode(sha256(convert_to(snapshot::text, 'UTF8')), 'hex')
      from (select ${tx.json({ agentConfig: { resources: attachment(file) } })}::jsonb as snapshot) run`;
  },
  "in a scheduled message that waits": (tx, on, chat, file) =>
    tx`insert into session_system_updates (account_id, workspace_id, session_id, kind, source_id,
        dedupe_key, summary, payload)
      values (${on.account}, ${on.shared}, ${chat}, 'scheduled_occurrence', ${uuid()}, ${uuid()},
        'Report', ${tx.json({ type: "scheduled_occurrence", resources: attachment(file) })})`,
  "in a colleague's unsent message": (tx, on, chat, file) =>
    tx`insert into composer_drafts (account_id, workspace_id, session_id, subject_id, model,
        reasoning_effort, resources)
      values (${on.account}, ${on.shared}, ${chat}, ${on.colleague}, 'm', 'medium',
        ${tx.json(attachment(file))})`,
  "in a colleague's unsent new chat": (tx, on, _chat, file) =>
    insertNewChatDraft(tx, on, on.colleague, file),
  "in a draft of somebody only in the organization": async (tx, on, _chat, file) => {
    const author = `user:${uuid()}`;
    await tx`insert into organization_memberships
      select (jsonb_populate_record(original, jsonb_build_object('id', gen_random_uuid(),
        'subject_id', ${author}::text, 'status', 'suspended', 'personal_workspace_id', null))).*
      from organization_memberships original
      where account_id = ${on.account} and subject_id = ${on.colleague}`;
    await insertNewChatDraft(tx, on, author, file);
  },
  "in a draft of somebody only in the workspace": async (tx, on, _chat, file) => {
    const author = `user:${uuid()}`;
    await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role,
        permissions)
      values (${on.account}, ${on.shared}, ${author}, 'member', '[]')`;
    await insertNewChatDraft(tx, on, author, file);
  },
  "in a draft of somebody who only has a chat here": async (tx, on, chat, file) => {
    const author = `host:${uuid()}`;
    await tx`insert into sessions
      select (jsonb_populate_record(original, jsonb_build_object('id', gen_random_uuid(),
        'created_by_subject_id', ${author}::text))).*
      from sessions original where id = ${chat}`;
    await insertNewChatDraft(tx, on, author, file);
  },
  "in a draft of somebody who only has a file here": async (tx, on, _chat, file) => {
    const author = `host:${uuid()}`;
    await insertFile(tx, on, on.shared, { owner: author });
    await insertNewChatDraft(tx, on, author, file);
  },
  "as a colleague's chat avatar": (tx, _on, chat, file) =>
    tx`update sessions set avatar = ${tx.json(avatar(file))} where id = ${chat}`,
  "as a project avatar": (tx, on, _chat, file) =>
    tx`insert into channels (account_id, workspace_id, name, visibility, owner_subject_id, avatar)
      values (${on.account}, ${on.shared}, 'Project', 'user_private', ${on.colleague},
        ${tx.json(avatar(file))})`,
  "as an agent avatar": (tx, on, _chat, file) => insertAgent(tx, on, "workspace", file),
  "as an organization agent's avatar": (tx, on, _chat, file) =>
    insertAgent(tx, on, "organization", file),
  "as the avatar of an agent proposed in Slack": (tx, on, chat, file) =>
    tx`insert into slack_agent_proposals (account_id, workspace_id, connection_id, slack_team_id,
        target_account_id, target_workspace_id, proposed_by_session_id, slack_channel_id,
        slack_thread_ts, message_operation_id, name, name_key, description, avatar)
      values (${on.account}, ${on.shared}, ${uuid()}, 'T1', ${on.account}, ${on.shared}, ${chat},
        'C1', '1', ${uuid()}, 'Reporter', 'reporter', 'Reports', ${tx.json(avatar(file))})`,
  "in the workspace's Knowledge": (tx, on, _chat, file) => insertKnowledge(tx, on, null, file),
  "in a colleague's own Knowledge": (tx, on, _chat, file) =>
    insertKnowledge(tx, on, on.colleague, file),
};

async function insertSubscription(
  tx: postgres.TransactionSql,
  on: Fixture,
  provider: "codex" | "claude" = "codex",
) {
  const id = uuid();
  const authority = await insertAuthority(tx, on, "subscription_connection", id);
  await tx`insert into subscription_connections (id, account_id, provider, credential_encrypted,
      ownership, scope_kind, owner_subject_id, authority_id, owner_organization_membership_id,
      authority_resource_kind, authority_generation, account_email, label, provider_account_id,
      provider_state)
    values (${id}, ${on.account}, ${provider}, 'secret', 'personal', 'people', ${on.member},
      ${authority}, ${on.membership}, 'subscription_connection', 1, 'member@example.test',
      'Mine', ${uuid()}, '{"plan":"x"}'::jsonb)`;
  if (provider === "codex")
    await tx`insert into subscription_operation_leases (account_id, workspace_id, operation_id,
      attempt_id, operation_kind, provider, connection_id, holder_id, generation, leased_until)
    values (${on.account}, ${on.shared}, ${uuid()}, ${uuid()}, 'completion', ${provider}, ${id},
      'worker', 1, now() - interval '40 days')`;
  return id;
}

async function insertMachine(tx: postgres.TransactionSql, on: Fixture, membership: string) {
  const id = uuid();
  const mine = membership === on.membership;
  const authority = mine ? await insertAuthority(tx, on, "connected_machine", id) : uuid();
  await tx`insert into enrollments (id, account_id, workspace_id, pubkey, authority_scope,
      authority_id, owner_organization_membership_id)
    values (${id}, ${on.account}, ${on.shared}, ${uuid()}, 'user', ${authority}, ${membership})`;
  return id;
}

/** A turn in a colleague's shared chat that used this connection. */
async function insertTurnWithConnection(
  tx: postgres.TransactionSql,
  on: Fixture,
  chat: string,
  connection: { id: string; authority: string | null },
) {
  const turn = uuid();
  await tx`insert into session_turns (id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend, account_id, workspace_id)
    values (${turn}, ${chat}, ${uuid()}, 'workflow', 'completed', 1, 'Hello', 'm', 'medium', 'none',
      ${on.account}, ${on.shared})`;
  await tx`insert into usage_events (account_id, workspace_id, subject_id, event_type, quantity,
      unit, idempotency_key, occurred_at, source_resource_type, source_resource_id)
    values (${on.account}, ${on.shared}, ${on.member}, 'model.tokens', 1000, 'token', ${uuid()},
      now(), 'connection', ${connection.id})`;
  await tx`insert into turn_connection_authority_snapshots (account_id, workspace_id, session_id,
      turn_id, server_id, connection_id, connection_generation, origin_workspace_id,
      provider_domain, connection_kind, authority_scope, authority_source, session_visibility,
      session_authority_epoch, canonical_snapshot, snapshot_digest, authority_id,
      owner_organization_membership_id, owner_subject_id, membership_authorization_revision,
      authority_generation)
    values (${on.account}, ${on.shared}, ${chat}, ${turn}, 'tools', ${connection.id}, 1,
      ${on.shared}, 'tools.example', 'oauth2', 'user', 'sender', 'workspace_shared', 1,
      '{}'::jsonb, ${Buffer.alloc(32)}, ${connection.authority}, ${on.membership}, ${on.member}, 1,
      1)`;
}

const chatOf = async (
  on: Fixture,
  subject: string,
  workspaceId: string,
  visibility: "user_private" | "workspace_shared",
) =>
  (
    await createSession(on.client.db, {
      accountId: on.account,
      workspaceId,
      initialMessage: "Hello",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: subject },
      subjectId: subject,
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility,
    } as Parameters<typeof createSession>[1])
  ).id;

/** Offboard the member and let the retention period pass. */
async function offboard(on: Fixture) {
  await memberTeardowns.offboarding(on.client, on.org);
  await database.admin`update organization_memberships
    set personal_retention_until = now() - interval '1 day' where id = ${on.membership}`;
}

const preview = async (on: Fixture) =>
  (
    await previewOrganizationRetentionDeletions(on.client.db, {
      organizationId: on.account,
      limit: 10,
    })
  )[0];

// What an earlier release that runs beside this one does: it has no idea that
// some files are readable only through a chat, so its transactions don't see them.
const previewByEarlierRelease = async (on: Fixture) =>
  await withRlsContext(
    on.client.db,
    { accountId: on.account, workspaceId: null },
    async (scopedDb) => {
      await scopedDb.execute(
        sql`select set_config('opengeni.file_read_through_session_v1', '', true)`,
      );
      const [row] = await scopedDb.execute<{ result: unknown[] }>(
        sql`select preview_organization_retention_deletions(${on.account}::uuid, 10) as result`,
      );
      return row!.result[0];
    },
  );

async function claim(on: Fixture) {
  const operationId = uuid();
  const claimed = await claimOrganizationRetentionDeletion(on.client.db, {
    organizationId: on.account,
    operationId,
  });
  return {
    claimed: claimed!,
    scope: {
      organizationId: on.account,
      membershipId: on.membership,
      operationId,
      objectBucket: bucket,
    },
  };
}
type Scope = Awaited<ReturnType<typeof claim>>["scope"];

async function eraseObjects(on: Fixture, scope: Scope) {
  const erased: string[] = [];
  for (;;) {
    const objects = await listOrganizationRetentionDeletionObjects(on.client.db, scope);
    if (objects.length === 0) return erased;
    for (const object of objects) {
      erased.push(object.objectKey);
      await recordOrganizationRetentionObjectDeleted(on.client.db, { ...scope, ...object });
    }
  }
}

async function deleteAll(on: Fixture) {
  const { claimed, scope } = await claim(on);
  const finalized = await finalizeOrganizationRetentionDeletion(on.client.db, scope);
  // Asked again, for example after a lost answer, it says the same.
  expect(await finalizeOrganizationRetentionDeletion(on.client.db, scope)).toEqual(finalized);
  const erased = await eraseObjects(on, scope);
  const completed = await completeOrganizationRetentionDeletion(on.client.db, scope);
  return { claimed, finalized, erased, completed, scope };
}

/** The check in docs/deployment.md, as an operator would run it. */
async function documentedLeftovers(on: Fixture) {
  const rows = await documentedCheck(database.admin, "Deletion after the retention period");
  return rows.filter((row) => row.membership_id === on.membership);
}

const rootCause = (error: unknown): Error & { constraint_name?: string } => {
  let current = error as Error;
  while (current.cause instanceof Error) current = current.cause;
  return current;
};
type SkillPlace = { workspace: string } | { person: string } | "organization";

/** An active Skill in one place, with a file, as the commands require. */
async function insertSkill(tx: postgres.TransactionSql, on: Fixture, place: SkillPlace) {
  const [skill, text] = [uuid(), uuid()];
  const workspace = typeof place === "object" && "workspace" in place ? place.workspace : null;
  const person = typeof place === "object" && "person" in place ? place.person : null;
  await tx`insert into preference_registry_preferences (id, account_id, stable_key, scope,
      scope_workspace_id, scope_subject_id, status, activation_version, active_revision_id,
      active_revision, active_content_hash, created_by_subject_id)
    values (${skill}, ${on.account}, ${`skill-${skill}`},
      ${workspace ? "workspace" : person ? "user" : "organization"}, ${workspace}, ${person},
      'active', 1, ${text}, 1, encode(sha256('How'), 'hex'), ${on.colleague})`;
  await tx`insert into preference_registry_revisions (id, account_id, preference_id, revision, title,
      description, content, content_hash, conflict_strategy, provenance_source, trust,
      created_by_subject_id, skill_files)
    values (${text}, ${on.account}, ${skill}, 1, 'How', 'How', 'How', encode(sha256('How'), 'hex'),
      'override', 'human', 'personal', ${on.colleague},
      ${tx.json([{ path: "SKILL.md", content: "How" }])})`;
  await tx`insert into preference_registry_events (account_id, preference_id, type, version,
      new_revision_id, actor_subject_id, reason)
    values (${on.account}, ${skill}, 'activated', 1, ${text}, ${on.colleague}, 'Saved')`;
  return { skill, text };
}

const failure = async (run: Promise<unknown>) =>
  await run.then(
    () => undefined,
    (error) => rootCause(error),
  );

for (const posture of ownerPostures)
  describe(`owner with ${posture}`, () => {
    test("takes everything the member owned and nothing anyone else does", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const privateChat = await chatOf(on, on.member, on.personal, "user_private");
        const sharedChat = await chatOf(on, on.colleague, on.shared, "workspace_shared");
        const colleagueChat = await chatOf(on, on.colleague, on.shared, "user_private");
        const gone: Record<string, Row> = {};
        const kept: Record<string, Row> = {};
        const objects: string[] = [];
        const archived = [
          `session-archives/${on.personal}/bundle`,
          `session-archives/${on.personal}/text`,
        ];
        const keptObjects: string[] = [];
        let subscriptions: string[] = [];
        let machine = "";
        let colleagueMachine = "";
        let connection = { id: "", authority: null as string | null };
        // A second shared workspace, which is looked at after the first.
        const second: Fixture = {
          ...on,
          shared: uuid().replace(/^.{8}/, "ffffffff") as Fixture["shared"],
          colleague: `user:${uuid()}`,
        };
        await database.admin`insert into workspaces
          select (jsonb_populate_record(original, jsonb_build_object('id', ${second.shared}::text,
            'external_source', null, 'external_id', null))).*
          from workspaces original where id = ${on.shared}`;
        await seed(async (tx) => {
          objects.push(...(await insertStoredObjects(tx, on, privateChat)));
          await tx`update sessions set content_archive_state = 'archived',
              content_archive_started_at = now(), content_archived_at = now(),
              content_archive = ${tx.json({ sha256: "f".repeat(64), objectKeys: archived })}
            where id = ${privateChat}`;
          const file = async (label: string, row: { id: string; key: string }, goes: boolean) => {
            (goes ? gone : kept)[label] = ["files", row.id];
            (goes ? objects : keptObjects).push(row.key);
            return row.id;
          };
          // The Personal workspace.
          await file("personal file", await insertFile(tx, on, on.personal), true);
          await file(
            "personal private file",
            await insertFile(tx, on, on.personal, { owner: on.member, private: true }),
            true,
          );
          await file(
            "file only its chat's readers see",
            await insertFile(tx, on, on.personal, { throughChat: privateChat }),
            true,
          );
          for (const owner of ["member", "legacy member", "workspace"] as const)
            gone[`personal workspace document of ${owner}`] = [
              "documents",
              await insertDocument(
                tx,
                on,
                on.personal,
                await file(`its file, ${owner}`, await insertFile(tx, on, on.personal), true),
                owner,
              ),
            ];
          await file(
            "a colleague's private file",
            await insertFile(tx, on, on.personal, { owner: on.colleague, private: true }),
            false,
          );

          // The shared workspace: the member's documents, with files that
          // only they use and files something else uses.
          const documentOn = async (
            label: string,
            fileId: string,
            owner: "member" | "legacy member",
          ) =>
            (gone[label] = ["documents", await insertDocument(tx, on, on.shared, fileId, owner)]);
          for (const owner of ["member", "legacy member"] as const)
            await documentOn(
              `shared workspace document of ${owner}`,
              await file(
                `file of ${owner}`,
                await insertFile(tx, on, on.shared, { owner: on.member }),
                true,
              ),
              owner,
            );
          await documentOn(
            "document on a colleague's file",
            await file(
              "a colleague's file",
              await insertFile(tx, on, on.shared, { owner: on.colleague }),
              false,
            ),
            "member",
          );
          const used = async (label: string, owner: string | undefined = on.member) => {
            const id = await file(label, await insertFile(tx, on, on.shared, { owner }), false);
            await documentOn(`document on ${label}`, id, "member");
            return id;
          };
          kept["a colleague's document"] = [
            "documents",
            await insertDocument(
              tx,
              on,
              on.shared,
              await used("file in two documents"),
              "colleague",
            ),
          ];
          for (const [label, use] of Object.entries(fileUses))
            await use(tx, on, sharedChat, await used(label));
          for (const [label, name] of Object.entries(fileNames))
            await name(tx, on, colleagueChat, await used(label));
          await documentOn(
            "document on a file without a recorded uploader",
            await file(
              "file without a recorded uploader",
              await insertFile(tx, on, on.shared),
              false,
            ),
            "member",
          );
          const elsewhere = await insertFile(tx, on, second.shared, { owner: on.member });
          gone["document in a second workspace"] = [
            "documents",
            await insertDocument(
              tx,
              on,
              second.shared,
              await file("file in use in a second workspace", elsewhere, false),
              "member",
            ),
          ];
          const secondChat = uuid();
          await tx`insert into sessions
            select (jsonb_populate_record(original, jsonb_build_object('id', ${secondChat}::text,
              'workspace_id', ${second.shared}::text))).*
            from sessions original where id = ${sharedChat}`;
          await fileUses["sent to a colleague's private Slack thread"]!(
            tx,
            second,
            secondChat,
            elsewhere.id,
          );
          // What only the member wrote does not keep a file.
          const own = await insertFile(tx, on, on.shared, { owner: on.member });
          await documentOn(
            "document only the member names",
            await file("its file", own, true),
            "member",
          );
          await tx`insert into composer_drafts (account_id, workspace_id, session_id, subject_id,
              model, reasoning_effort, resources)
            values (${on.account}, ${on.shared}, ${sharedChat}, ${on.member}, 'm', 'medium',
              ${tx.json(attachment(own.id))})`;
          await tx`insert into new_session_drafts (account_id, workspace_id, subject_id, model,
              reasoning_effort, resources)
            values (${on.account}, ${on.shared}, ${on.member}, 'm', 'medium',
              ${tx.json(attachment(own.id))})`;
          await insertKnowledge(tx, on, on.member, own.id);

          // Only me files, without a document. They go unless others use them.
          const onlyMine = { owner: on.member, private: true };
          await file("Only me file", await insertFile(tx, on, on.shared, onlyMine), true);
          const source = await insertFile(tx, on, second.shared, onlyMine);
          await file("Only me file a Personal entry came from", source, true);
          const prepared = async (fileId: string, subject: string | null, column: string) =>
            await tx.unsafe(
              `insert into knowledge_entries (id, account_id, origin_workspace_id, scope,
                scope_workspace_id, scope_subject_id, ${column})
              values ($1, $2, $3, $4, $5, $6, $7)`,
              [
                uuid(),
                on.account,
                on.shared,
                subject ? "personal" : "workspace",
                subject ? null : on.shared,
                subject,
                fileId,
              ],
            );
          await prepared(source.id, on.member, "prepared_file_id");
          await prepared(source.id, on.member, "access_file_id");
          const unrecorded = await insertFile(tx, on, on.shared, onlyMine);
          await tx`update files set owner_subject_id = null where id = ${unrecorded.id}`;
          await file("Only me file without a recorded uploader", unrecorded, true);
          await file(
            "Only me file whose workspace is gone",
            await insertFile(tx, on, uuid(), onlyMine),
            true,
          );
          await file(
            "a colleague's Only me file",
            await insertFile(tx, on, on.shared, { owner: on.colleague, private: true }),
            false,
          );
          await file(
            "the member's Only me file in another organization",
            await insertFile(tx, { ...on, account: uuid() }, on.shared, onlyMine),
            false,
          );
          await file(
            "shared file the member uploaded",
            await insertFile(tx, on, on.shared, { owner: on.member }),
            false,
          );
          await file(
            "Only me file its chat's readers see",
            await insertFile(tx, on, on.shared, { ...onlyMine, throughChat: sharedChat }),
            false,
          );
          for (const column of ["prepared_file_id", "access_file_id"])
            await prepared(
              await file(
                `Only me file workspace Knowledge has as ${column}`,
                await insertFile(tx, on, on.shared, onlyMine),
                false,
              ),
              null,
              column,
            );
          await fileUses["attached to a chat"]!(
            tx,
            on,
            sharedChat,
            await file(
              "Only me file attached to a chat",
              await insertFile(tx, on, on.shared, onlyMine),
              false,
            ),
          );

          // What only one person can read, and the same of others.
          Object.assign(gone, await insertLinkedKnowledge(tx, on, { workspace: on.personal }));
          const label = (whose: string, rows: Record<string, Row>) =>
            Object.fromEntries(
              Object.entries(rows).map(([name, row]) => [`${whose} ${name}`, row]),
            );
          const mine = await insertOwn(tx, on, on.member, [on.personal, on.shared, second.shared]);
          Object.assign(gone, label("the member's", mine));
          Object.assign(
            kept,
            label("a colleague's", await insertOwn(tx, on, on.colleague, [on.shared])),
            label(
              "the member's, in another organization,",
              await insertOwn(tx, { ...on, account: uuid(), shared: uuid() }, on.member),
            ),
          );
          // A Skill of the member's own whose source the workspace has as part of a plugin.
          const plugin = await insertOwn(tx, on, on.member, []);
          const { "Skill installation": shared, ...rest } = plugin;
          Object.assign(gone, label("the member's second", rest));
          kept["installation a plugin has too"] = shared!;
          await tx`insert into capability_component_owners (account_id, workspace_id,
              facet_installation_id, owner_kind, owner_id)
            values (${on.account}, ${on.shared}, ${shared![1]}, 'plugin', 'plugin')`;

          // What the member connected or set up.
          connection = await insertConnection(tx, on, "member");
          await insertTurnWithConnection(tx, on, sharedChat, connection);
          gone.connection = ["connections", connection.id];
          gone["legacy connection"] = [
            "connections",
            (await insertConnection(tx, on, "legacy member")).id,
          ];
          const others = await insertConnection(tx, on, "workspace");
          await insertTurnWithConnection(tx, on, sharedChat, { id: others.id, authority: uuid() });
          kept["workspace connection"] = ["connections", others.id];
          gone.vault = ["vaults", await insertVault(tx, on, { mine: true })];
          gone["shared vault synced through the member's connection"] = [
            "vaults",
            await insertVault(tx, on, { mine: false, connection: connection.id }),
          ];
          kept["shared vault"] = ["vaults", await insertVault(tx, on, { mine: false })];
          gone["sandbox environment"] = ["rigs", await insertRig(tx, on, true)];
          kept["shared sandbox environment"] = ["rigs", await insertRig(tx, on, false)];
          machine = await insertMachine(tx, on, on.membership);
          colleagueMachine = await insertMachine(tx, on, uuid());
          subscriptions = [
            await insertSubscription(tx, on, "codex"),
            await insertSubscription(tx, on, "claude"),
          ];
        });
        await offboard(on);

        const names = { [on.personal]: "<personal>" };
        const before = await readAccountState(database.admin, on.account, names);
        const shown = await preview(on);
        expect(await previewByEarlierRelease(on)).toEqual(shown);
        const result = await deleteAll(on);

        expect(result.finalized.deletedResources).toMatchObject({
          documents: 39,
          connections: 2,
          vaults: 2,
          rigs: 1,
          connectedMachinesTombstoned: 1,
          subscriptionConnections: 2,
          knowledge: 7,
          skills: 2,
          instructions: 3,
          learningSettings: 2,
          files: 13,
          personalWorkspaces: 1,
        });
        expect(shown!.resourceCount).toBe(39 + 2 + 2 + 1 + 1 + 2 + 14);
        expect([
          shown!.objectCount,
          result.claimed.objectCount,
          result.finalized.objectCount,
        ]).toEqual(Array(3).fill(objects.length));
        expect([...result.erased].sort()).toEqual([...objects].sort());
        expect(result.erased.filter((key) => keptObjects.includes(key))).toEqual([]);
        // An archived chat's objects have a queue of their own.
        const queued = await database.admin<{ object_key: string }[]>`
          select object_key from opengeni_private.session_archive_object_deletions
          where workspace_id = ${on.personal} and delete_after <= now()`;
        expect(queued.map((row) => row.object_key).sort()).toEqual(archived);
        const state: Record<string, boolean> = {};
        for (const [label, row] of Object.entries({ ...gone, ...kept }))
          state[label] = await exists(row);
        expect(state).toEqual(
          Object.fromEntries([
            ...Object.keys(gone).map((label) => [label, false]),
            ...Object.keys(kept).map((label) => [label, true]),
          ]),
        );
        expect(
          await database.admin`select status, connection_instance_id from enrollments where id = ${machine}`,
        ).toEqual([{ status: "revoked", connection_instance_id: null }] as never);
        expect(
          await database.admin`select status from enrollments where id = ${colleagueMachine}`,
        ).toEqual([{ status: "active" }] as never);
        expect(
          await database.admin`select distinct status, credential_encrypted as credential,
              account_email as email, label, provider_account_id as account, provider_state::text as state,
              disconnected_at is not null as disconnected
            from subscription_connections where id = any(${subscriptions})`,
        ).toEqual([
          {
            status: "disabled",
            credential: "",
            email: null,
            label: null,
            account: null,
            state: "{}",
            disconnected: true,
          },
        ] as never);

        // Everything else the organization has reads as before. Turns and usage
        // aren't among the changes, though one turn used the connection.
        const after = await readAccountState(database.admin, on.account, names);
        const outside = Object.entries(stateDifference(before, after))
          .map(([table, { left }]) => [
            table,
            left.filter((row) => !row.includes("<personal>")).length,
          ])
          .filter(([, rows]) => rows !== 0);
        expect(Object.fromEntries(outside)).toEqual({
          agent_learning_revisions: 2,
          capability_component_owners: 1,
          capability_facet_installations: 1,
          connections: 2,
          documents: 37,
          enrollments: 1,
          files: 7,
          knowledge_entries: 7,
          knowledge_entry_links: 6,
          knowledge_entry_operations: 3,
          knowledge_entry_revisions: 10,
          knowledge_review_batches: 2,
          "opengeni_private.usage_allowance_membership_changes": 1,
          organization_user_resource_authorities: 43,
          personal_instruction_heads: 2,
          personal_instruction_revisions: 2,
          preference_registry_events: 2,
          preference_registry_preferences: 2,
          preference_registry_revisions: 2,
          rigs: 1,
          skill_source_bindings: 2,
          subscription_connections: 2,
          turn_connection_authority_snapshots: 1,
          vaults: 2,
        });
        // What still names the Personal workspace: records of what happened.
        const naming = Object.entries(after)
          .filter(([, rows]) => rows.some((row) => row.includes("<personal>")))
          .map(([table]) => table);
        expect(naming.sort()).toEqual([
          // The colleague's private file, seeded above.
          "files",
          // Which changes were proposed together: ids only.
          "knowledge_review_batches",
          "opengeni_private.insights_usage_attr_changes",
          "opengeni_private.session_archive_object_deletions",
          "organization_membership_operation_receipts",
          "organization_user_retention_deletion_events",
          "organization_user_retention_object_deletion_receipts",
          "organization_user_retention_object_obligations",
        ]);
        // The documented check of an earlier deletion says the same.
        const documented = { account_id: on.account, membership_id: on.membership };
        expect(await documentedLeftovers(on)).toEqual([
          // The four Only me files that others use.
          {
            ...documented,
            personal_workspace_id: on.personal,
            left_behind: { onlyMeFilesElsewhere: 4 },
          },
        ] as never);
        await seed(async (tx) => {
          await insertRig(tx, on, true);
          await insertFile(tx, on, on.personal);
          await insertOwn(tx, on, on.member);
        });
        expect(await documentedLeftovers(on)).toEqual([
          {
            ...documented,
            personal_workspace_id: on.personal,
            left_behind: {
              files: 1,
              rigs: 1,
              knowledge: 2,
              skills: 1,
              instructions: 1,
              learningSettings: 1,
              onlyMeFilesElsewhere: 4,
            },
          },
        ] as never);
        // The access the routines opened is closed again.
        for (const table of [
          "organization_tenancy_inventory_capabilities",
          "google_drive_object_acl_runtime_capabilities",
          "vault_authority_capabilities",
          "maintenance_claim_capabilities",
          "subscription_runtime_capabilities",
        ])
          expect([
            table,
            (await database.admin.unsafe(`select 1 from opengeni_private.${table}`)).length,
          ]).toEqual([table, 0]);
      });
    }, 180_000);

    test("keeps a file somebody starts to use while it waits for it", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.colleague, on.shared, "workspace_shared");
        const files: StoredFile[] = [];
        await seed(async (tx) => {
          for (let index = 0; index < 4; index++) {
            const file = await insertFile(tx, on, on.shared, { owner: on.member });
            await insertDocument(tx, on, on.shared, file.id, "member");
            files.push(file);
          }
        });
        const [sent, known, dropped, unused] = files as [
          StoredFile,
          StoredFile,
          StoredFile,
          StoredFile,
        ];
        await seed(async (tx) => {
          await fileNames["as a colleague's chat avatar"]!(tx, on, chat, dropped.id);
        });
        await offboard(on);
        const { scope } = await claim(on);
        let finalizing!: ReturnType<typeof finalizeOrganizationRetentionDeletion>;
        await seed(async (tx) => {
          // The lock a foreign key takes; no triggers run here.
          await tx`select 1 from files where id in (${sent.id}, ${dropped.id}) for key share`;
          await fileUses["sent to a colleague's private Slack thread"]!(tx, on, chat, sent.id);
          await fileUses["a workspace Knowledge entry"]!(tx, on, chat, known.id);
          // Its last use ends meanwhile. It was not on the list, so it stays.
          await tx`update sessions set avatar = null where id = ${chat}`;
          finalizing = finalizeOrganizationRetentionDeletion(client.db, scope);
          for (let waiting = 0; waiting === 0;) {
            const blocked = await tx`select 1 from pg_locks waiting
              where not granted and pg_backend_pid() = any(pg_blocking_pids(waiting.pid))`;
            waiting = blocked.length;
          }
        });
        expect((await finalizing).deletedResources).toMatchObject({ documents: 4, files: 1 });
        expect(await eraseObjects(on, scope)).toEqual([unused.key]);
        expect((await completeOrganizationRetentionDeletion(client.db, scope)).outcome).toBe(
          "completed",
        );
        for (const [file, there] of [
          [sent, true],
          [known, true],
          [dropped, true],
          [unused, false],
        ] as const)
          expect(await exists(["files", file.id])).toBe(there);
        const uses = await database.admin`
          select file_id from opengeni_private.slack_file_upload_operations where file_id = ${sent.id}
          union all select prepared_file_id from knowledge_entries where prepared_file_id = ${known.id}`;
        expect(uses.map((row) => row.file_id)).toEqual([sent.id, known.id]);
      });
    }, 180_000);

    test("stops at a file in another bucket, and a new run finishes it", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const files: StoredFile[] = [];
        await seed(async (tx) => {
          for (let index = 0; index < 2; index++)
            files.push(await insertFile(tx, on, on.personal, { owner: on.member }));
        });
        const [here, elsewhere] = files as [StoredFile, StoredFile];
        const inBucket = async (name: string) =>
          await database.admin`update files set bucket = ${name} where id = ${elsewhere.id}`;
        await inBucket("another-bucket");
        await offboard(on);
        const { scope } = await claim(on);
        const error = await failure(finalizeOrganizationRetentionDeletion(client.db, scope));
        expect(error?.message).toBe("retention file bucket differs from configured object storage");
        for (const file of files) expect(await exists(["files", file.id])).toBe(true);
        await failOrganizationRetentionDeletion(client.db, {
          ...scope,
          reasonCode: "retention_deletion_incomplete",
        });
        await inBucket(bucket);
        expect((await deleteAll(on)).erased.sort()).toEqual([here.key, elsewhere.key].sort());
      });
    }, 180_000);

    test("stops while anything is left, and a new run finishes it", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        let rig = "";
        let file = { id: "", key: "" };
        await seed(async (tx) => {
          rig = await insertRig(tx, on, true);
          file = await insertFile(tx, on, on.personal);
        });
        await offboard(on);
        // Something the deletion can't take, whatever the reason.
        await database.admin.unsafe(`
          create function keep_rig() returns trigger language plpgsql as 'begin return null; end';
          create trigger keep_rig before delete on rigs for each row
            when (old.id = '${rig}') execute function keep_rig()`);
        const first = await claim(on);
        const error = await failure(finalizeOrganizationRetentionDeletion(client.db, first.scope));
        await database.admin.unsafe(`drop trigger keep_rig on rigs; drop function keep_rig()`);
        expect(error?.message).toBe('retention deletion left: {"rigs": 1}');
        expect(error?.constraint_name).toBe("retention_deletion_incomplete");
        // Undone as a whole, and no object may be erased.
        expect(await exists(["files", file.id])).toBe(true);
        expect(
          (await failure(listOrganizationRetentionDeletionObjects(client.db, first.scope)))
            ?.message,
        ).toBe("retention deletion claim is stale");
        await failOrganizationRetentionDeletion(client.db, {
          ...first.scope,
          reasonCode: "retention_deletion_incomplete",
        });
        const result = await deleteAll(on);
        expect(result.erased).toEqual([file.key]);
        expect(await exists(["rigs", rig])).toBe(false);
      });
    }, 180_000);

    test("does not complete, and does continue, a deletion an earlier release finalized", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        let file = { id: "", key: "" };
        await seed(async (tx) => void (file = await insertFile(tx, on, on.personal)));
        await offboard(on);
        const first = await claim(on);
        await finalizeOrganizationRetentionDeletion(client.db, first.scope);
        expect(await eraseObjects(on, first.scope)).toEqual([file.key]);
        // What such a release left behind: a private file whose workspace is
        // gone, a document with its file, and a connection.
        let left = { id: "", key: "" };
        let shared = { id: "", key: "" };
        const rows: Row[] = [];
        await seed(async (tx) => {
          left = await insertFile(tx, on, on.personal, { owner: on.member, private: true });
          shared = await insertFile(tx, on, on.shared, { owner: on.member });
          rows.push(
            ["files", left.id],
            ["files", shared.id],
            ["documents", await insertDocument(tx, on, on.shared, shared.id, "member")],
            ["connections", (await insertConnection(tx, on, "member")).id],
            ...Object.values(await insertOwn(tx, on, on.member)),
          );
        });
        const error = await failure(completeOrganizationRetentionDeletion(client.db, first.scope));
        expect(error?.message).toBe(
          'retention deletion left: {"files": 2, "skills": 1, "documents": 1, "knowledge": 2, "connections": 1, "instructions": 1, "learningSettings": 1}',
        );
        expect(error?.constraint_name).toBe("retention_deletion_incomplete");
        await failOrganizationRetentionDeletion(client.db, {
          ...first.scope,
          reasonCode: "retention_deletion_incomplete",
        });
        expect(await preview(on)).toMatchObject({ resourceCount: 7, objectCount: 2 });
        const { claimed, finalized, erased, completed } = await deleteAll(on);
        expect(claimed).toMatchObject({ objectCount: 3, deletedObjectCount: 1 });
        expect(erased.sort()).toEqual([left.key, shared.key].sort());
        // Both runs together.
        expect(finalized).toMatchObject({
          objectCount: 3,
          deletedResources: {
            files: 3,
            documents: 1,
            connections: 1,
            personalWorkspaces: 1,
            knowledge: 2,
            skills: 1,
            instructions: 1,
            learningSettings: 1,
          },
        });
        expect(completed.outcome).toBe("completed");
        for (const row of rows) expect([row, await exists(row)]).toEqual([row, false]);
      });
    }, 180_000);

    test("keeps a Skill that one of the member's replaced, without the link", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const second = uuid();
        await database.admin`insert into workspaces
          select (jsonb_populate_record(original, jsonb_build_object('id', ${second}::text,
            'external_source', null, 'external_id', null))).*
          from workspaces original where id = ${on.shared}`;
        // Where the pair starts, who replaces one with the other, and who then
        // moves the replacement where. The last move is the member's.
        type Move = [actor: string, scope: "user" | "workspace" | "organization", from: string];
        const pairs: Record<string, [place: SkillPlace, workspace: string, moves: Move[]]> = {
          "a workspace's": [{ workspace: on.shared }, on.shared, [[on.member, "user", on.shared]]],
          "the organization's": ["organization", on.shared, [[on.member, "user", on.shared]]],
          "a colleague's own": [
            { person: on.colleague },
            on.shared,
            [
              [on.colleague, "workspace", on.shared],
              [on.member, "user", on.shared],
            ],
          ],
          "another workspace's, moved twice": [
            { workspace: second },
            second,
            [
              [on.colleague, "organization", second],
              [on.member, "user", on.shared],
            ],
          ],
          "the organization's, moved to the Personal workspace": [
            "organization",
            on.shared,
            [[on.member, "workspace", on.personal]],
          ],
          "the member's own": [{ person: on.member }, on.shared, []],
          "a workspace's, both still there": [{ workspace: on.shared }, on.shared, []],
        };
        const seeded: Record<string, { old: string; oldText: string; next: string }> = {};
        await seed(async (tx) => {
          for (const [label, [place]] of Object.entries(pairs)) {
            const [old, next] = [
              await insertSkill(tx, on, place),
              await insertSkill(tx, on, place),
            ];
            seeded[label] = { old: old.skill, oldText: old.text, next: next.skill };
          }
        });
        for (const [label, [place, workspace, moves]] of Object.entries(pairs)) {
          const { old, oldText, next } = seeded[label]!;
          const as = (actor: string, workspaceId: string) => ({
            accountId: on.account,
            workspaceId,
            actorSubjectId: actor,
            principalKind: "human_session",
            authorizeScope: () => undefined,
            reason: "A better one",
          });
          await supersedePreferenceRegistry(client.db, {
            ...as(
              typeof place === "object" && "person" in place ? place.person : on.colleague,
              workspace,
            ),
            preferenceId: old,
            replacementPreferenceId: next,
            expectedCurrentRevisionId: oldText,
            expectedScopeVersion: 1,
          });
          for (const [index, [actor, scope, from]] of moves.entries())
            await changePreferenceRegistryScope(client.db, {
              ...as(actor, from),
              preferenceId: next,
              scope,
              expectedScopeVersion: index + 1,
            });
        }
        const moved = seeded["the organization's, moved to the Personal workspace"]!.next;
        await seed(async (tx) => {
          // One from before Skills had files, and a proposal in another
          // workspace that made the Skill now in the Personal workspace.
          await tx`update preference_registry_revisions set skill_files = null
            where preference_id = ${seeded["a workspace's"]!.old}`;
          await tx`insert into company_brain_preference_proposal_receipts (account_id, workspace_id,
              operation_id, input_hash, knowledge_proposal_id, preference_id, revision_id,
              creation_event_id, session_id, turn_id, attempt_id, execution_generation,
              actor_subject_id, initiating_human_subject_id)
            values (${on.account}, ${on.shared}, ${uuid()}, ${"a".repeat(64)}, ${uuid()}, ${moved},
              ${uuid()}, ${uuid()}, ${await chatOf(on, on.colleague, on.shared, "workspace_shared")},
              ${uuid()}, ${uuid()}, 1, ${on.member}, ${on.member})`;
        });
        await offboard(on);

        type Json = Record<string, unknown>;
        const read = async () => {
          const rows: Record<string, { head?: Json; replacement?: Json; events: number }> = {};
          for (const [label, { old }] of Object.entries(seeded)) {
            const [head] = await database.admin<{ row: Json }[]>`select to_jsonb(head) as row
              from preference_registry_preferences head where id = ${old}`;
            const events = await database.admin<{ row: Json }[]>`select to_jsonb(event) as row
              from preference_registry_events event where preference_id = ${old} order by version`;
            rows[label] = {
              ...(head ? { head: head.row } : {}),
              ...(events[1] ? { replacement: events[1].row } : {}),
              events: events.length,
            };
          }
          return rows;
        };
        const before = await read();
        const result = await deleteAll(on);
        // The Skill in the Personal workspace goes with it and isn't counted.
        expect(result.finalized.deletedResources).toMatchObject({ skills: 6 });

        const linked = "a workspace's, both still there";
        expect(await read()).toEqual(
          Object.fromEntries(
            Object.entries(before).map(([label, row]) => [
              label,
              label === "the member's own"
                ? { events: 0 }
                : label === linked
                  ? row
                  : {
                      head: { ...row.head, superseded_by_preference_id: null },
                      replacement: { ...row.replacement, related_preference_id: null },
                      events: 2,
                    },
            ]),
          ),
        );
        for (const [label, { next }] of Object.entries(seeded)) {
          expect(before[label]!.head).toMatchObject({
            status: "superseded",
            superseded_by_preference_id: next,
          });
          expect(before[label]!.replacement).toMatchObject({
            type: "superseded",
            reason: "A better one",
            related_preference_id: next,
          });
          expect([label, await exists(["preference_registry_preferences", next])]).toEqual([
            label,
            label === linked,
          ]);
        }
      });
    }, 180_000);

    test("empties a replacement link for nobody else", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        let [old, next, other] = [uuid(), uuid(), uuid()];
        await seed(async (tx) => {
          const place = { workspace: on.shared };
          old = (await insertSkill(tx, on, place)).skill;
          next = (await insertSkill(tx, on, place)).skill;
          other = (await insertSkill(tx, on, place)).skill;
          await tx`update preference_registry_preferences
            set status = 'superseded', superseded_by_preference_id = ${next} where id = ${old}`;
          await tx`insert into preference_registry_events (account_id, preference_id, type, version,
              old_revision_id, related_preference_id, actor_subject_id, reason)
            select account_id, id, 'superseded', 2, active_revision_id, ${next}, 'user:x', 'Better'
            from preference_registry_preferences where id = ${old}`;
        });
        const head = `update preference_registry_preferences set superseded_by_preference_id = null`;
        const event = `update preference_registry_events set related_preference_id = null`;
        const attempt = async (
          statement: string,
          input: { role?: string; skill?: string; account?: string } = {},
        ) =>
          (
            await failure(
              database.admin.begin(async (tx) => {
                await tx.unsafe(`set local role "${input.role ?? database.ownerRole}"`);
                await tx`select set_config('opengeni.account_id', ${input.account ?? on.account}, true),
                  set_config('opengeni.workspace_id', ${on.shared}, true),
                  set_config('opengeni.skill_remove_head', ${input.skill ?? next}, true)`;
                const rows = await tx.unsafe(`${statement} returning id`);
                throw new Error(`changed ${rows.length}`);
              }),
            )
          )?.message;
        const [session] = await database.admin<{ name: string }[]>`select session_user as name`;
        const app = new URL(database.appUrl).username;
        for (const [statement, more, refused] of [
          [
            `${head} where`,
            `${head}, updated_at = now() + interval '1 day' where`,
            "preference registry heads change only through the lifecycle function",
          ],
          [
            `${event} where`,
            `${event}, reason = 'x' where`,
            "preference registry history is immutable",
          ],
        ] as const) {
          const column = statement.startsWith(head)
            ? "id"
            : "type = 'superseded' and preference_id";
          const row = `${column} = '${old}'`;
          expect(await attempt(`${statement} ${row}`)).toBe("changed 1");
          expect(await attempt(`${more} ${row}`)).toBe(refused);
          expect(await attempt(`${statement} ${row}`, { skill: "" })).toBe(refused);
          expect(await attempt(`${statement} ${row}`, { skill: other })).toBe(refused);
          expect(await attempt(`${statement} ${row}`, { account: uuid() })).toBe(
            posture === "bypassrls" ? refused : "changed 0",
          );
          expect(await attempt(`${statement} ${row}`, { role: session!.name })).toBe(refused);
          expect(await attempt(`${statement} ${row}`, { role: app })).toStartWith(
            "permission denied",
          );
          // Not to another Skill either.
          expect(await attempt(`${statement} ${row}`.replace("= null", `= '${other}'`))).toBe(
            refused,
          );
        }
      });
    }, 180_000);

    test("keeps every other history of learning settings closed", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        let mine: Row = ["agent_learning_revisions", ""];
        await seed(async (tx) => {
          mine = (await insertOwn(tx, on, on.member))["learning settings"]!;
        });
        // As whom, for which person and in which organization.
        const refusal = async (role: string, subject: string, account = on.account) =>
          (
            await failure(
              database.admin.begin(async (tx) => {
                await tx.unsafe(`set local role "${role}"`);
                await tx`select set_config('opengeni.account_id', ${account}, true),
                  set_config('opengeni.retention_delete_subject', ${subject}, true)`;
                const gone = await tx`delete from agent_learning_revisions
                  where id = ${mine[1]} returning id`;
                throw new Error(`deleted ${gone.length}`);
              }),
            )
          )?.message;
        const closed = "Knowledge history is immutable";
        expect(await refusal(database.ownerRole, on.member)).toBe("deleted 1");
        expect(await refusal(database.ownerRole, "")).toBe(closed);
        expect(await refusal(database.ownerRole, on.colleague)).toBe(closed);
        expect(await refusal(database.ownerRole, on.member, uuid())).toBe(
          posture === "bypassrls" ? closed : "deleted 0",
        );
        // Another role that may delete the row is not the table's owner.
        const [other] = await database.admin<{ name: string }[]>`select session_user as name`;
        expect(await refusal(other!.name, on.member)).toBe(closed);
        expect(await refusal(new URL(database.appUrl).username, on.member)).not.toStartWith(
          "deleted 1",
        );
        expect(await exists(mine)).toBe(true);

        // The deletion opens both, and closes them before it returns.
        await offboard(on);
        const { scope } = await claim(on);
        const open = await client.db.transaction(async (tx) => {
          await finalizeOrganizationRetentionDeletion(tx as unknown as typeof client.db, scope);
          return await tx.execute(sql`select
            coalesce(current_setting('opengeni.retention_delete_subject', true), '') as subject,
            coalesce(current_setting('opengeni.skill_remove_head', true), '') as skill`);
        });
        expect([...open]).toEqual([{ subject: "", skill: "" }]);
        expect(await exists(mine)).toBe(false);
      });
    }, 180_000);

    for (const place of ["the same organization", "another organization"] as const)
      test(`leaves an object that a workspace in ${place} has under the same key`, async () => {
        await underOwnerPosture(database, posture, async (client) => {
          const on = await provision(client);
          const other = place === "the same organization" ? on : await provision(client);
          const [both, mine, later] = [0, 0, 0].map(() => `editable-artifacts/content/${uuid()}`);
          await seed(async (tx) => {
            for (const key of [both!, mine!, later!])
              await insertEditableArtifact(tx, on, on.personal, key);
            await insertEditableArtifact(tx, other, other.shared, both!);
          });
          await offboard(on);
          expect(await preview(on)).toMatchObject({ objectCount: 2 });
          const { scope } = await claim(on);
          await finalizeOrganizationRetentionDeletion(client.db, scope);
          // Stored again by the other workspace before the object was erased.
          await seed(async (tx) => await insertEditableArtifact(tx, other, other.shared, later!));
          expect(await eraseObjects(on, scope)).toEqual([mine!]);
          expect((await completeOrganizationRetentionDeletion(client.db, scope)).outcome).toBe(
            "completed",
          );
        });
      }, 180_000);

    test("waits for a document in the Personal workspace that is not the member's", async () => {
      for (const owner of ["organization", "colleague"] as const)
        await underOwnerPosture(database, posture, async (client) => {
          const on = await provision(client);
          let document = "";
          await seed(async (tx) => {
            const file = await insertFile(tx, on, on.personal);
            document = await insertDocument(tx, on, on.personal, file.id, owner);
          });
          await offboard(on);
          const { scope } = await claim(on);
          expect(
            (await failure(finalizeOrganizationRetentionDeletion(client.db, scope)))?.message,
          ).toBe("personal workspace contains retained external document authority");
          expect(await exists(["documents", document])).toBe(true);
        });
    }, 180_000);
  });

test("every foreign key to a stored file was considered", async () => {
  // A file in a shared workspace goes only when none of these point at it
  // (organization_retention_file_candidates). A new one belongs there too.
  const keys = await database.admin<{ relation: string }[]>`
    select distinct conrelid::regclass::text as relation from pg_constraint
    where contype = 'f' and confrelid = 'files'::regclass order by 1`;
  expect(keys.map(({ relation }) => relation)).toEqual([
    "browser_session_retained_downloads",
    // Its chunks and uploads are part of a document and of the file itself.
    "document_chunks",
    "documents",
    "editable_artifact_blob_refs",
    "file_uploads",
    "generated_image_artifacts",
    "generated_video_artifacts",
    "opengeni_private.sandbox_file_publications",
    "opengeni_private.session_file_attachments",
    "opengeni_private.slack_file_upload_operations",
    "retained_screenshot_artifacts",
  ]);
});

test("every place that keeps attachments as JSON was considered", async () => {
  // Those are not foreign keys, so retention_files_named_v1 reads them by name.
  const columns = await database.admin<{ name: string }[]>`
    select attribute.attrelid::regclass::text || '.' || attribute.attname as name
    from pg_attribute attribute join pg_class relation on relation.oid = attribute.attrelid
    where relation.relkind in ('r', 'p') and not attribute.attisdropped
      and attribute.atttypid = 'jsonb'::regtype
      and attribute.attname in ('resources', 'agent_config', 'accepted_execution_snapshot', 'avatar')
    order by 1`;
  expect(columns.map(({ name }) => name)).toEqual([
    "agents.avatar",
    "channels.avatar",
    "composer_drafts.resources",
    "new_session_drafts.resources",
    "scheduled_task_runs.accepted_execution_snapshot",
    "scheduled_tasks.agent_config",
    "session_turns.resources",
    // Which agent a chat runs as; it has no attachments.
    "sessions.agent_config",
    "sessions.avatar",
    "sessions.resources",
    "slack_agent_proposals.avatar",
  ]);
});
