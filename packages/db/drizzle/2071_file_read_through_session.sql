-- deployment-mode: rolling
-- A file whose only read authority is a chat is never read by its id.
--
-- files.read_through_session_id (2057) marks such a file: a recording
-- excerpt, the audio or frames a chat's agent fetched from a call or
-- dictation. Only that chat's retained-artifact routes read it, after
-- checking that the caller may read the chat. The application applies the
-- rule on every read by file id (file-read-authority.ts); this migration
-- applies the same predicate, read_through_session_id IS NULL, to the SQL
-- routines that take a file id from their caller and would otherwise serve
-- one on workspace membership alone:
--
-- - knowledge_source_visible: a Knowledge source naming such a file is not
--   visible, so no entry, citation or original-file download reaches it.
-- - knowledge_entry_prepare_file: such a file cannot become a Knowledge
--   source.
-- - opengeni_private.record_sandbox_file_publication: such a file cannot be
--   published to the workspace's Artifacts.
--
-- Each body is its latest definition (the baseline) with that one condition
-- added. CREATE OR REPLACE keeps signatures, owners, grants and search paths.
-- Message attachments (accept_session_file_attachments) already require the
-- person's own completed upload, which an excerpt never has, so that routine
-- is unchanged.
--
-- The mark is set when the file is inserted and never changes: clearing it
-- would make an excerpt readable by id. knowledge_file_owner_immutable, the
-- files_personal_owner_immutable trigger, refuses any update that changes it
-- (55000), like the file's workspace and account. Its body is the baseline's
-- with that one check added; its search path is the one 1866 gave it.
--
-- Rolling: the previous release never writes the column (it is null on every
-- file it knows), and these routines answer exactly as before for every such
-- file. During a rollout, an API pod still on the previous release does not
-- know the predicate: for those few minutes it could list or serve an excerpt
-- the new release cut meanwhile to another member of that workspace who has
-- its id or lists files. This window is accepted; it closes when the
-- rollout finishes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $source_visible$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION knowledge_source_visible(p_account uuid, p_body jsonb) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
    AS $$
<<knowledge_source_visible>>
DECLARE document_id uuid:=(p_body#>>'{source,documentId}')::uuid;
  file_id uuid:=(p_body#>>'{source,fileId}')::uuid;
BEGIN
  IF document_id IS NOT NULL THEN
    RETURN knowledge_document_visible(document_id) AND (file_id IS NULL OR EXISTS(
      SELECT 1 FROM documents d WHERE d.account_id=p_account AND d.id=document_id AND d.file_id=knowledge_source_visible.file_id));
  END IF;
  IF file_id IS NOT NULL THEN
    RETURN EXISTS(SELECT 1 FROM files f WHERE f.account_id=p_account AND f.id=knowledge_source_visible.file_id
      AND f.status='ready' AND f.read_through_session_id IS NULL) AND google_drive_file_authorized(p_account,nullif(current_setting('opengeni.workspace_id',true),'')::uuid,
      nullif(current_setting('opengeni.subject_id',true),''),file_id);
  END IF;
  RETURN true;
END $$;
$definition$, '{{schema}}', data_schema);
END $source_visible$;

DO $prepare_file$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION knowledge_entry_prepare_file(p_account uuid, p_workspace uuid, p_actor jsonb, p_request jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE actor jsonb; f files%ROWTYPE; e knowledge_entries%ROWTYPE;
  entry_id uuid; identity_hash text; receipt jsonb; operation text:=p_request->>'operation';
  file_id uuid:=(p_request->>'fileId')::uuid; body jsonb;
BEGIN
  actor:=knowledge_resolve_actor(p_account,p_workspace,p_actor);
  IF actor->>'kind' IS DISTINCT FROM 'agent' OR file_id IS NULL OR operation IS NULL
    OR operation NOT IN ('inspect','complete') THEN
    RAISE EXCEPTION 'Source preparation requires an exact agent attempt' USING ERRCODE='42501'; END IF;
  IF actor#>>'{policy,effective,knowledge}'='off' THEN RETURN jsonb_build_object('status','disabled','fileId',file_id); END IF;
  SELECT * INTO f FROM files WHERE account_id=p_account AND id=file_id AND status='ready' AND read_through_session_id IS NULL
    AND (workspace_id=p_workspace OR (actor->>'defaultScope'='personal' AND actor->>'subjectId'=ANY(private_owner_subject_ids)));
  IF NOT FOUND OR NOT knowledge_source_visible(p_account,jsonb_build_object('source',jsonb_build_object('fileId',file_id))) THEN
    RAISE EXCEPTION 'Source file unavailable' USING ERRCODE='42501'; END IF;
  identity_hash:=md5('prepared-knowledge-file:'||p_account||':'||file_id||':'||
    CASE WHEN actor->>'defaultScope'='personal' THEN 'personal:'||(actor->>'subjectId') ELSE 'workspace:'||p_workspace END||
    CASE WHEN actor->>'retentionScope'='session' THEN ':session:'||(actor->>'sessionId') ELSE '' END);
  entry_id:=(substring(identity_hash,1,8)||'-'||substring(identity_hash,9,4)||'-5'||substring(identity_hash,14,3)||'-a'||substring(identity_hash,18,3)||'-'||substring(identity_hash,21,12))::uuid;
  -- Do not keep a transaction open while a parser or object store is running.
  -- Complete rechecks both authority and identity under the publication lock.
  IF operation='complete' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('knowledge-publication:'||p_account,0));
  END IF;
  SELECT * INTO e FROM knowledge_entries WHERE account_id=p_account AND id=entry_id;
  IF FOUND THEN
    IF e.prepared_file_id IS DISTINCT FROM file_id OR NOT knowledge_scope_visible(e) THEN
      RAISE EXCEPTION 'Prepared source identity is unavailable' USING ERRCODE='42501'; END IF;
    SELECT jsonb_build_object('operationId',o.operation_id,'entryId',e.id,'revisionId',e.latest_revision_id,
      'version',e.version,'outcome',CASE WHEN e.archived THEN 'archived' ELSE d.outcome END,
      'reviewBatchId',r.review_batch_id,'replayed',true) INTO receipt
      FROM knowledge_entry_decisions d JOIN knowledge_entry_revisions r ON r.account_id=d.account_id AND r.id=d.revision_id
      JOIN knowledge_entry_operations o ON o.account_id=d.account_id AND o.entry_id=d.entry_id AND o.receipt->>'revisionId'=d.revision_id::text
      WHERE d.account_id=p_account AND d.entry_id=e.id AND d.version=e.version ORDER BY o.created_at DESC LIMIT 1;
    IF receipt IS NULL THEN RAISE EXCEPTION 'Prepared source receipt unavailable' USING ERRCODE='55000'; END IF;
    RETURN jsonb_build_object('status','retained','fileId',file_id,'filename',f.filename,'receipt',receipt);
  END IF;
  IF operation='inspect' THEN
    RETURN jsonb_build_object('status','prepare','fileId',file_id,'file',to_jsonb(f));
  END IF;
  IF jsonb_typeof(p_request->'content') IS DISTINCT FROM 'string' OR p_request->>'codecVersion' IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Invalid prepared source content' USING ERRCODE='22023'; END IF;
  IF p_request ? 'purpose' AND (
    jsonb_typeof(p_request->'purpose') IS DISTINCT FROM 'string'
    OR p_request->>'purpose' NOT IN ('evidence','reference')) THEN
    RAISE EXCEPTION 'Invalid source purpose' USING ERRCODE='22023'; END IF;
  body:=jsonb_build_object('title',p_request->'title','kind','source','content',p_request->'content',
    'source',jsonb_build_object('kind','file','fileId',f.id,'version',coalesce(p_request->>'sourceVersion',f.sha256,f.id::text),
      'retention',CASE WHEN p_request->>'content'='' THEN 'reference' ELSE 'full_text' END,
      'purpose',coalesce(p_request->>'purpose','evidence'),'capturedAt',clock_timestamp()),'evidence','[]'::jsonb,'groupIds','[]'::jsonb,'relationships','[]'::jsonb);
  receipt:=knowledge_entry_apply(p_account,p_workspace,p_actor,jsonb_build_object('operation','save','operationId',gen_random_uuid(),
    'entryId',entry_id,'expectedVersion',0,'entry',body,'codecVersion',1,'preview',p_request->'preview','searchText',p_request->'searchText'));
  UPDATE knowledge_entries SET prepared_file_id=file_id WHERE account_id=p_account AND id=entry_id;
  RETURN jsonb_build_object('status','retained','fileId',file_id,'filename',f.filename,'receipt',receipt);
END $$;
$definition$, '{{schema}}', data_schema);
END $prepare_file$;

DO $sandbox_publication$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.record_sandbox_file_publication(p_account uuid, p_workspace uuid, p_file uuid, p_session uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
BEGIN
  IF p_account IS NULL OR p_workspace IS NULL OR p_file IS NULL OR p_session IS NULL
    OR p_account IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace IS DISTINCT FROM opengeni_private.current_workspace_id()
  THEN RAISE EXCEPTION 'publication scope mismatch' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM files f WHERE f.account_id=p_account AND f.workspace_id=p_workspace AND f.id=p_file AND f.status='ready' AND f.read_through_session_id IS NULL
    AND (f.private_owner_subject_ids IS NULL OR nullif(current_setting('opengeni.private_file_owner',true),'')=ANY(f.private_owner_subject_ids));
  IF NOT FOUND THEN RAISE EXCEPTION 'publication file unavailable' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM sessions s WHERE s.account_id=p_account AND s.workspace_id=p_workspace AND s.id=p_session;
  IF NOT FOUND THEN RAISE EXCEPTION 'publication session unavailable' USING ERRCODE = '42501'; END IF;
  INSERT INTO opengeni_private.sandbox_file_publications(account_id,workspace_id,file_id,source_session_id)
    VALUES(p_account,p_workspace,p_file,p_session) ON CONFLICT DO NOTHING;
  IF EXISTS(SELECT 1 FROM opengeni_private.sandbox_file_publications p
    WHERE p.account_id=p_account AND p.workspace_id=p_workspace AND p.file_id=p_file
      AND p.source_session_id IS DISTINCT FROM p_session)
  THEN RAISE EXCEPTION 'publication identity conflict' USING ERRCODE = '23505'; END IF;
END $$;
$definition$, '{{schema}}', data_schema);
END $sandbox_publication$;

CREATE OR REPLACE FUNCTION knowledge_file_owner_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE actor text := nullif(current_setting('opengeni.private_file_owner',true),'');
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'File ownership is immutable; share an explicitly authorized copy' USING ERRCODE='55000';
  END IF;
  IF NEW.read_through_session_id IS DISTINCT FROM OLD.read_through_session_id THEN
    RAISE EXCEPTION 'A file read only through its chat stays so' USING ERRCODE='55000';
  END IF;
  IF NEW.private_owner_subject_ids IS NOT DISTINCT FROM OLD.private_owner_subject_ids THEN
    IF NEW.owner_subject_id IS DISTINCT FROM OLD.owner_subject_id THEN
      RAISE EXCEPTION 'File ownership is immutable; share an explicitly authorized copy' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  IF actor IS NOT NULL AND OLD.status = 'ready' AND NEW.status = 'ready'
    AND OLD.object_key !~ '^workspaces/[^/]+/files/[^/]+/(retained|tool-results)/' THEN
    IF OLD.private_owner_subject_ids IS NOT NULL AND NEW.private_owner_subject_ids IS NULL
      AND actor = ANY(OLD.private_owner_subject_ids)
      AND NEW.owner_subject_id IS NOT DISTINCT FROM coalesce(OLD.owner_subject_id, actor) THEN
      RETURN NEW;
    END IF;
    IF OLD.private_owner_subject_ids IS NULL AND NEW.private_owner_subject_ids = ARRAY[actor]
      AND OLD.owner_subject_id = actor AND NEW.owner_subject_id = actor THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Only a file''s owner can change who can open it' USING ERRCODE='55000';
END $$;
