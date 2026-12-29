/** Everything the artifact worker roles may execute, in `opengeni_private`. */
export const ARTIFACT_CAPABILITY_ROUTINES = {
  outbox: [
    "claim_editable_artifact_live_outbox(text,integer,integer,name)",
    "mark_editable_artifact_live_outbox_published(text,text,integer,name)",
    "renew_editable_artifact_live_outbox(text,text,integer,integer,name)",
    "retry_editable_artifact_live_outbox(text,text,integer,integer,text,name)",
    "dead_letter_editable_artifact_live_outbox(text,text,integer,text,name)",
    "release_editable_artifact_live_outbox(text,text,integer,name)",
  ],
  materializer: [
    "claim_editable_artifact_materializations(text,integer,integer,name)",
    "claim_editable_artifact_conversions(text,integer,integer,name)",
    "renew_editable_artifact_materialization(uuid,uuid,text,text,text,integer,integer,name)",
    "succeed_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,text,text,bigint,text,text,timestamp with time zone,name)",
    "fail_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,name)",
  ],
} as const;

/** What the host export pump calls, in `opengeni_host_export`. */
export const HOST_EXPORT_ROUTINES = [
  "register_host_export_consumer",
  "disable_host_export_consumer",
  "retire_host_export_consumer",
  "resume_host_export_consumer",
  "rewind_host_export_consumer",
  "claim_host_export_batch",
  "host_export_claim_sidecars",
  "host_export_claim_analytics_sidecars",
  "ack_host_export_batch",
  "fail_host_export_batch",
  "dead_letter_host_export_head",
  "prune_host_export_outbox",
  "host_export_consumer_status",
  "host_export_consumer_status_sidecar",
] as const;

/** The job queue objects the Postgres engine uses; `required` ones must exist. */
export const JOB_QUEUE_OBJECTS = {
  tables: {
    required: ["version", "queue", "job", "job_common", "schedule"],
    optional: ["subscription", "bam", "warning", "queue_stats", "job_dependency", "instance"],
  },
  routines: {
    required: ["job_now"],
    optional: [
      "job_table_format",
      "job_table_run",
      "job_table_run_async",
      "create_queue",
      "delete_queue",
    ],
  },
} as const;
