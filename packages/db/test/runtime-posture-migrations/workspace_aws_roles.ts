import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Workspace AWS IAM roles for run credentials: full DML, FORCE RLS. */
export default {
  migration: "1874_workspace_aws_roles",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;
