import { defineConfig } from "tsup";

// @opengeni/db ships ESM + .d.ts with explicit entry points mirroring the committed
// src subpaths the workspace already uses:
//   .                 -> src/index.ts          (the full db surface; re-exports migrate + provisionRoles)
//   ./schema          -> src/schema.ts         (drizzle table defs; @opengeni/documents imports this)
//   ./migrate         -> src/migrate.ts        (the SQL migration runner; tests + db:migrate use it)
//   ./provision-roles -> src/provision-roles.ts (the role/grant provisioner SDK entry + CLI)
//   ./editable-artifacts -> src/editable-artifacts.ts (artifact persistence adapter)
//   ./editable-artifact-durable-export -> src/editable-artifact-durable-export.ts
//      (durable artifact export persistence adapter)
//
// Every subpath in package.json `exports` must have a matching entry here:
// rewrite-entry-points.ts swaps every committed `./src/<name>.ts` export target
// to `./dist/<name>.js` at publish time, so a missing entry would publish a
// dangling export.
//
// migrate.ts resolves the SQL files via `new URL("../drizzle", import.meta.url)`.
// That relative path (`../drizzle`) is identical from src/ and dist/, so the
// bundled dist/migrate.js finds packages/db/drizzle as long as the published
// tarball ships the drizzle/ dir (see `files` in package.json). tsup preserves
// import.meta.url for the ESM target, so the lookup keeps working.
//
// Every @opengeni/* specifier is externalized so the published siblings
// (@opengeni/contracts, @opengeni/config) are resolved by the consumer rather
// than inlined. drizzle-orm and postgres stay normal runtime deps, externalized.
export default defineConfig({
  entry: {
    "connect-attempts": "src/connect-attempts.ts",
    "capability-reconciliation": "src/capability-reconciliation.ts",
    "organization-integration-policy": "src/organization-integration-policy.ts",
    "workspace-tool-defaults": "src/workspace-tool-defaults.ts",
    index: "src/index.ts",
    "managed-auth-session-sets": "src/managed-auth-session-sets.ts",
    schema: "src/schema.ts",
    migrate: "src/migrate.ts",
    "provision-roles": "src/provision-roles.ts",
    "canonical-human-identities": "src/canonical-human-identities.ts",
    "editable-artifacts": "src/editable-artifacts.ts",
    "account-denial": "src/account-denial.ts",
    "editable-artifact-durable-export": "src/editable-artifact-durable-export.ts",
    "video-generation": "src/video-generation.ts",
    "session-tenancy": "src/session-tenancy.ts",
    "session-background-commands": "src/session-background-commands.ts",
    "session-command-output": "src/session-command-output.ts",
    "session-mcp-credential-rotation": "src/session-mcp-credential-rotation.ts",
    "retained-provider-commands": "src/retained-provider-commands.ts",
    "session-event-slices": "src/session-event-slices.ts",
    "mcp-operations": "src/mcp-operations.ts",
    "provider-recovery-clock": "src/provider-recovery-clock.ts",
    "app-action-targets": "src/app-action-targets.ts",
    "orchestrator-jobs": "src/orchestrator-jobs.ts",
    "orchestrator-schedules": "src/orchestrator-schedules.ts",
  },
  format: ["esm"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  external: [/^@opengeni\//],
});
