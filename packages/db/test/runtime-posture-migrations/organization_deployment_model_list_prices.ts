import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** An organization's list prices for deployment-configured models: one full-DML FORCE-RLS table. */
export default {
  migration: "2075_organization_deployment_model_list_prices",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;
