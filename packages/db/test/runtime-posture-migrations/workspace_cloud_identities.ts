import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Workspace cloud identities (Azure, GCP) for run credentials and cloud vaults: full DML, FORCE RLS. */
export default {
  migration: "1881_workspace_cloud_identities",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;
