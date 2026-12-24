import type postgres from "postgres";

const uuid = () => crypto.randomUUID();

/**
 * Stored objects of the kinds a workspace can have, without triggers, and their
 * keys. Files and editable documents aside: those have rules of their own.
 */
export async function insertStoredObjects(
  tx: postgres.TransactionSql,
  on: { account: string; workspace: string; member: string; colleague: string },
  chat: string,
) {
  const { account, workspace } = on;
  const prefix = `workspaces/${workspace}`;
  const keys: string[] = [];
  const add = (name: string) => {
    const key = `workspaces/${workspace}/${name}/${uuid()}`;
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
  return keys;
}
