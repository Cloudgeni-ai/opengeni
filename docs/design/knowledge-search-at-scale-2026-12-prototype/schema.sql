CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE entries(account_id uuid, id uuid, published_revision_id uuid, scope text, scope_workspace_id uuid, scope_subject_id text, title text,
  PRIMARY KEY(account_id,id));
CREATE TABLE vectors(account_id uuid, entry_id uuid, revision_id uuid, chunk_index int, field text, start_offset int, end_offset int, text text,
  embedding vector, ann halfvec(1024), PRIMARY KEY(account_id,entry_id,revision_id,chunk_index));
CREATE TABLE search(account_id uuid, entry_id uuid, revision_id uuid, chunk_index int, search_vector tsvector, PRIMARY KEY(account_id,entry_id,revision_id,chunk_index));
