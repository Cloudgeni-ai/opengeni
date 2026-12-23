-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS editable_artifact_blob_refs_object_reference_idx
ON editable_artifact_blob_refs (object_reference);
