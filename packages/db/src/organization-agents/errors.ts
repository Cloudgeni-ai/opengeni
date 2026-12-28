import type { OrgAgentErrorCode } from "@opengeni/contracts";

// ---------------------------------------------------------------------------
// Errors, actors, scope

export type OrgAgentErrorStatus = 403 | 404 | 409 | 422 | 429 | 503;

/** A refusal the API renders with `details.code` = {@link code}. */
export class OrgAgentError extends Error {
  readonly name = "OrgAgentError";
  constructor(
    readonly status: OrgAgentErrorStatus,
    readonly code: OrgAgentErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** A secret must be stored but no encryption key is configured. */
export class OrgAgentEncryptionUnavailableError extends Error {
  readonly name = "OrgAgentEncryptionUnavailableError";
  constructor() {
    super("Storing tool logins needs OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY on this server.");
  }
}

/** Who made a change, for the Console audit log (`api_key:<id>` for keys). */
export type OrgAgentActor = { subjectId: string; label: string | null };

export function notFound(): OrgAgentError {
  return new OrgAgentError(404, "agent_not_found", "Agent not found.");
}

export function versionConflict(currentVersion: number): OrgAgentError {
  return new OrgAgentError(
    409,
    "agent_version_conflict",
    "The agent changed since you loaded it. Reload and try again.",
    { currentVersion },
  );
}
