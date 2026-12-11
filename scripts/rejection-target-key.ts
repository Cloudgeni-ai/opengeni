#!/usr/bin/env bun
/**
 * Print the log keys a refused API request carries for a target, so a known
 * request path or workspace id can be matched against `rejectionTargetKey`
 * and `rejectionWorkspaceKey` in the API logs. Logs carry only these one-way
 * hashes (apps/api/src/http/rejection-telemetry.ts), never the path or id.
 *
 *   bun run scripts/rejection-target-key.ts /v1/workspaces/<id>/sessions/<id>/archive
 *   bun run scripts/rejection-target-key.ts <workspace id> [...]
 */
import {
  rejectedTargetLogAttributes,
  rejectedWorkspaceTelemetryKey,
} from "../apps/api/src/http/rejection-telemetry";

const values = process.argv.slice(2);
if (values.length === 0) {
  console.error(
    "usage: bun run scripts/rejection-target-key.ts <request path | workspace id> [...]",
  );
  process.exit(2);
}
for (const value of values) {
  const keys = value.startsWith("/")
    ? rejectedTargetLogAttributes(value)
    : { rejectionWorkspaceKey: rejectedWorkspaceTelemetryKey(value) };
  console.log(`${value}  ${JSON.stringify(keys)}`);
}
