import { sorted } from "../inspection";
import {
  SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS,
  retiredSubscriptionObjectViolation,
} from "../subscription-objects";
import type { ContractBasis, ContractContext } from "./context";

/** Objects an earlier retirement or cutover leaves behind, and who is connected. */
export function checkPrerequisites({
  posture,
  identity,
  violations,
  retiringSubscriptionPresent,
  retiringVariableSetsPresent,
}: ContractBasis): void {
  // Exact posture of the M4 retirement: this release names none of the
  // retired subscription objects, and the drained retirement migration
  // (SUBSCRIPTION_RETIREMENT_MIGRATION) drops them.
  for (const object of posture.retiredSubscriptionObjects) {
    violations.push(retiredSubscriptionObjectViolation(object));
  }

  if (retiringSubscriptionPresent && !posture.subscriptionCodexCutoverActivationPresent)
    violations.push(
      "database is missing the 0689 Codex subscription-core cutover receipt; run the drained migration first",
    );
  for (const [provider, migration] of Object.entries(SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS)) {
    if (
      retiringSubscriptionPresent &&
      !posture.subscriptionProviderCutoverReceipts.includes(provider)
    ) {
      violations.push(
        `database is missing the ${provider} subscription-core cutover receipt (${migration}); apply the pending migrations first`,
      );
    }
  }

  if (retiringVariableSetsPresent && !posture.sessionVariableSetAttachmentsCutoverPresent) {
    violations.push("database is missing the 0352 session Variable Set attachment runtime receipt");
  }

  if (!identity.currentUser || !identity.sessionUser) {
    violations.push("database identity is empty");
  }
  if (identity.currentUser !== identity.sessionUser) {
    violations.push(
      `current_user ${identity.currentUser} does not match session_user ${identity.sessionUser}`,
    );
  }
  if (!identity.canConnectDatabase) {
    violations.push("runtime role lacks CONNECT on the current database");
  }
}

/** The runtime role holds no privilege beyond connecting and using its schemas. */
export function checkRuntimeIdentity({
  posture,
  violations,
  identity,
  expectedRole,
  targetSchema,
}: ContractContext): void {
  if (identity.currentUser !== expectedRole || identity.sessionUser !== expectedRole) {
    violations.push(
      `runtime identity must be ${expectedRole} (current_user=${identity.currentUser}, session_user=${identity.sessionUser})`,
    );
  }
  if (!identity.canLogin) violations.push("runtime role is not LOGIN");
  if (identity.superuser) violations.push("runtime role is SUPERUSER");
  if (identity.bypassRls) violations.push("runtime role has BYPASSRLS");
  if (identity.createRole) violations.push("runtime role has CREATEROLE");
  if (identity.createDatabase) violations.push("runtime role has CREATEDB");
  if (identity.replication) violations.push("runtime role has REPLICATION");
  if (identity.inherit) violations.push("runtime role must be NOINHERIT");
  if (identity.databaseOwner === expectedRole) violations.push("runtime role owns the database");
  if (identity.canCreateInDatabase) {
    violations.push("runtime role has CREATE on the current database");
  }
  if (identity.rowSecurity.toLowerCase() !== "on") {
    violations.push(`row_security is ${identity.rowSecurity}, expected on`);
  }
  if (posture.memberships.length > 0) {
    violations.push(`runtime role has memberships: ${sorted(posture.memberships).join(", ")}`);
  }
  if (posture.ownedSchemas.length > 0) {
    violations.push(`runtime role owns schemas: ${sorted(posture.ownedSchemas).join(", ")}`);
  }
  if (posture.ownedRelations.length > 0) {
    violations.push(`runtime role owns relations: ${sorted(posture.ownedRelations).join(", ")}`);
  }

  for (const schemaName of new Set([targetSchema, "opengeni_private"])) {
    const schema = posture.schemas.find((candidate) => candidate.name === schemaName);
    if (!schema) {
      violations.push(`required schema ${schemaName} is missing`);
      continue;
    }
    if (schema.owner === expectedRole) {
      violations.push(`runtime role owns schema ${schemaName}`);
    }
    if (!schema.usage) violations.push(`runtime role lacks USAGE on schema ${schemaName}`);
    if (schema.create) violations.push(`runtime role has CREATE on schema ${schemaName}`);
  }
}
