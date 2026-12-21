-- deployment-mode: rolling
-- A file upload records how its object is uploaded: in one PUT, or in parts
-- (with the backend's part upload id, an S3 UploadId, where it has one), so
-- completing or discarding the upload makes only the calls its plan needs and
-- never lists a bucket's unfinished uploads. It also records when a verified
-- upload of that plan's bytes finished, so a request that arrives before the
-- upload is completed completes it instead of discarding finished parts.
-- A session background command records the purpose of an internal operation
-- the platform owns (a workspace file transfer job on a Connected Machine or
-- compute sandbox), which no model or person sees. A retained sandbox process
-- records the same purpose for such a job on a managed sandbox, so the
-- reconciler that settles it also sweeps what it leaves in the box and
-- records an import's result from its receipt. An internal command keeps the
-- end of its output on its own row (it has no visible output), so the
-- reconciler can read an import job's receipt on a Connected Machine too.
-- An import job's retained process also records the partial file it writes in
-- the workspace, so a job lost together with its private directory does not
-- leave that file behind.
-- Seven nullable columns without defaults (catalog-only changes). The
-- previous release neither reads nor writes them, plans only single PUTs and
-- starts no internal operations; null reads as a single PUT, as a visible
-- command and as an ordinary retained process. The checks are NOT VALID:
-- every existing row is null, which they allow.
SET LOCAL lock_timeout = '5s';

ALTER TABLE file_uploads
  ADD COLUMN IF NOT EXISTS object_upload_kind text;
COMMENT ON COLUMN file_uploads.object_upload_kind IS
  'How the object is uploaded: single (one signed PUT) or parts (signed part PUTs the API joins). Null for uploads planned before 2075, which were single PUTs.';

ALTER TABLE file_uploads
  ADD COLUMN IF NOT EXISTS object_part_upload_id text;
COMMENT ON COLUMN file_uploads.object_part_upload_id IS
  'The storage backend''s id of the part upload (an S3 UploadId) for object_upload_kind parts. Null for a single PUT and for backends without one (Azure blocks belong to the blob).';

ALTER TABLE file_uploads
  ADD COLUMN IF NOT EXISTS object_uploaded_at timestamptz;
COMMENT ON COLUMN file_uploads.object_uploaded_at IS
  'When a verified upload of the planned object''s bytes finished, so only completing it remains. Cleared when the upload is planned again.';

ALTER TABLE file_uploads
  ADD CONSTRAINT file_uploads_object_upload_kind_check CHECK (
    object_upload_kind IS NULL OR object_upload_kind IN ('single', 'parts')
  ) NOT VALID,
  ADD CONSTRAINT file_uploads_object_part_upload_id_check CHECK (
    object_part_upload_id IS NULL OR object_upload_kind = 'parts'
  ) NOT VALID;

ALTER TABLE session_background_commands
  ADD COLUMN IF NOT EXISTS purpose text;
COMMENT ON COLUMN session_background_commands.purpose IS
  'Why an internal operation the platform owns runs: workspace_transfer (a file transfer job). Null for every command a model or person started, which are the only visible ones.';

ALTER TABLE session_background_commands
  ADD COLUMN IF NOT EXISTS internal_output_tail text;
COMMENT ON COLUMN session_background_commands.internal_output_tail IS
  'The last 4096 characters of an internal operation''s output (a row with a purpose), where a workspace import job prints its receipt. Null for every visible command, whose output is stored as session events.';

ALTER TABLE session_background_commands
  ADD CONSTRAINT session_background_commands_purpose_check CHECK (
    purpose IS NULL OR (purpose = 'workspace_transfer' AND provider = 'connected_machine')
  ) NOT VALID,
  ADD CONSTRAINT session_background_commands_internal_output_tail_check CHECK (
    internal_output_tail IS NULL OR (purpose IS NOT NULL AND char_length(internal_output_tail) <= 4096)
  ) NOT VALID;

ALTER TABLE sandbox_retained_processes
  ADD COLUMN IF NOT EXISTS purpose text;
COMMENT ON COLUMN sandbox_retained_processes.purpose IS
  'Why an internal process the platform owns runs: workspace_transfer (a file transfer job, which the reconciler settles by sweeping the box). Null for every other retained process.';

ALTER TABLE sandbox_retained_processes
  ADD COLUMN IF NOT EXISTS transfer_partial_path text;
COMMENT ON COLUMN sandbox_retained_processes.transfer_partial_path IS
  'For a workspace import job (purpose workspace_transfer): its partial file in the workspace, an absolute path in the box, which the reconciler removes if the job is lost together with its private directory. Null for every other retained process.';

ALTER TABLE sandbox_retained_processes
  ADD CONSTRAINT sandbox_retained_processes_purpose_check CHECK (
    purpose IS NULL OR purpose = 'workspace_transfer'
  ) NOT VALID,
  ADD CONSTRAINT sandbox_retained_processes_transfer_partial_path_check CHECK (
    transfer_partial_path IS NULL OR (
      purpose = 'workspace_transfer' AND char_length(transfer_partial_path) <= 8192
    )
  ) NOT VALID;
