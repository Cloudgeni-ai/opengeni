// Everything in a workspace that can refer to a stored file, by row or by name
// in JSON. Retention deletion and a person's own deletion of a file are both
// tested against this list, so a new kind of reference is added here once.
import type postgres from "postgres";

/** The organization, its shared workspace, and the two people in it. */
export type FileScope = { account: string; shared: string; member: string; colleague: string };

export const uuid = () => crypto.randomUUID();
export const hexId = () => uuid().replaceAll("-", "");
export const bucket = "retention-bucket";

export const objectKey = (workspace: string, name: string) =>
  `workspaces/${workspace}/${name}/${uuid()}`;

export async function insertFile(
  tx: postgres.TransactionSql,
  on: FileScope,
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

/** Rows other than documents that keep a shared workspace's file, by what they are. */
export const fileUses: Record<
  string,
  (tx: postgres.TransactionSql, on: FileScope, chat: string, file: string) => Promise<unknown>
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
  "a workspace Knowledge entry": (tx, on, _chat, file) =>
    tx`insert into knowledge_entries (account_id, origin_workspace_id, scope, scope_workspace_id,
        prepared_file_id)
      values (${on.account}, ${on.shared}, 'workspace', ${on.shared}, ${file})`,
};

async function insertSchedule(tx: postgres.TransactionSql, on: FileScope, config: object) {
  const id = uuid();
  await tx`insert into scheduled_tasks (id, name, schedule, temporal_schedule_id, agent_config,
      account_id, workspace_id, execution_digest)
    values (${id}, 'Report', '{}', ${id}, ${tx.json(config as never)}, ${on.account}, ${on.shared},
      ${"9".repeat(64)})`;
  return id;
}

export async function insertKnowledge(
  tx: postgres.TransactionSql,
  on: FileScope,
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

export const attachment = (file: string) => [{ kind: "file", fileId: file }];
const avatar = (file: string) => ({ kind: "image", artifactId: file });

/** An agent of the shared workspace, or of the whole organization. */
const insertAgent = (
  tx: postgres.TransactionSql,
  on: FileScope,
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
  on: FileScope,
  author: string,
  file: string,
) =>
  tx`insert into new_session_drafts (account_id, workspace_id, subject_id, model,
      reasoning_effort, resources)
    values (${on.account}, ${on.shared}, ${author}, 'm', 'medium', ${tx.json(attachment(file))})`;

/** An id is accepted in any case, and kept as it was written in JSON. */
const mixedCase = (file: string) =>
  file.replace(/[a-f]/g, (letter, index: number) => (index % 2 ? letter : letter.toUpperCase()));

/**
 * What names a shared workspace's file in JSON alone, by what it is. `chat` is
 * a colleague's private chat.
 */
export const fileNames: Record<
  string,
  (tx: postgres.TransactionSql, on: FileScope, chat: string, file: string) => Promise<unknown>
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
    insertSchedule(tx, on, { prompt: "Summarize", resources: attachment(mixedCase(file)) }),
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
