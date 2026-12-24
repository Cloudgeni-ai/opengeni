import { EDITABLE_ARTIFACT_LIVE_WIRE_VERSION } from "@opengeni/contracts/editable-artifact-versions";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { validateScope } from "./actors";
import { corrupt, errorCode } from "./errors";
import {
  assertExactKeys,
  canonicalIsoString,
  iso,
  safeInteger,
  validateBoolean,
  validateHash,
  validateIdentity,
  validateInteger,
  validateReplicaId,
  validateStableId,
} from "./field-validation";
import type { LiveTicketRow } from "./rows";
import type {
  PersistedEditableArtifactLiveTicketActor,
  PersistedEditableArtifactLiveTicketRecord,
} from "./types";
import { isPlainRecord } from "@opengeni/contracts/values";

/**
 * Shared PostgreSQL implementation of the live ticket atomic-take port.
 * Direct table access is intentionally unnecessary: all three operations use
 * hardened owner-defined routines installed by migration 0185.
 */
export class PostgresEditableArtifactLiveTicketStore {
  constructor(private readonly db: Database) {}

  async put(recordInput: PersistedEditableArtifactLiveTicketRecord): Promise<void> {
    const record = validateLiveTicketRecord(recordInput);
    const actor = record.actor;
    try {
      await withRlsContext(this.db, record.scope, async (tx) => {
        await rawRows<{ stored: null }>(
          tx,
          sql`select opengeni_private.put_editable_artifact_live_ticket(
            ${record.tokenDigest}, ${record.scope.accountId}::uuid,
            ${record.scope.workspaceId}::uuid, ${record.artifactId}, ${record.modality},
            ${actor.kind}, ${actor.subjectId}, ${actor.replicaId},
            ${actor.kind === "agent" ? actor.sessionId : null},
            ${actor.kind === "agent" ? actor.turnId : null},
            ${actor.kind === "agent" ? actor.attemptId : null},
            ${actor.kind === "agent" ? actor.generation : null},
            ${actor.kind === "service" ? actor.service : null},
            ${record.allowEdit}, ${record.protocolVersion}, ${record.issuedAt}::timestamptz,
            ${record.expiresAt}::timestamptz, current_schema()
          ) as stored`,
        );
      });
    } catch (error) {
      if (errorCode(error) === "23505") {
        throw new Error("Live ticket digest collision", { cause: error });
      }
      throw error;
    }
  }

  async consume(
    tokenDigestInput: string,
  ): Promise<PersistedEditableArtifactLiveTicketRecord | null> {
    const tokenDigest = validateHash(tokenDigestInput, "live ticket digest");
    const rows = await rawRows<LiveTicketRow>(
      this.db,
      sql`select * from opengeni_private.consume_editable_artifact_live_ticket(
        ${tokenDigest}, current_schema()
      )`,
    );
    if (rows.length > 1) throw corrupt("Live ticket consume returned multiple records");
    return rows[0] ? liveTicketFromRow(rows[0]) : null;
  }

  async cleanupExpired(limitInput = 1_000): Promise<number> {
    const limit = validateInteger(limitInput, "live ticket cleanup limit", 1, 10_000);
    const rows = await rawRows<{ removed: number | string | bigint }>(
      this.db,
      sql`select opengeni_private.cleanup_expired_editable_artifact_live_tickets(
        ${limit}, current_schema()
      ) as removed`,
    );
    return safeInteger(rows[0]?.removed ?? null, "live ticket cleanup count", 0);
  }
}

function validateLiveTicketRecord(
  input: PersistedEditableArtifactLiveTicketRecord,
): PersistedEditableArtifactLiveTicketRecord {
  if (!isPlainRecord(input)) throw new TypeError("Live ticket record is invalid");
  assertExactKeys(
    input,
    [
      "actor",
      "allowEdit",
      "artifactId",
      "expiresAt",
      "issuedAt",
      "modality",
      "protocolVersion",
      "scope",
      "tokenDigest",
    ],
    "live ticket record",
  );
  const issuedAt = canonicalIsoString(input.issuedAt, "live ticket issuedAt");
  const expiresAt = canonicalIsoString(input.expiresAt, "live ticket expiresAt");
  const durationMs = Date.parse(expiresAt) - Date.parse(issuedAt);
  if (durationMs < 1_000 || durationMs > 60_000) {
    throw new TypeError("Live ticket lifetime must be 1-60 seconds");
  }
  const modality = validateLiveTicketModality(input.modality);
  const protocolVersion = validateInteger(input.protocolVersion, "live protocol version", 1);
  if (protocolVersion !== EDITABLE_ARTIFACT_LIVE_WIRE_VERSION) {
    throw new TypeError("Live ticket protocol version is unsupported");
  }
  return Object.freeze({
    tokenDigest: validateHash(input.tokenDigest, "live ticket digest"),
    scope: validateScope(input.scope),
    artifactId: validateStableId(input.artifactId, "artifact id"),
    modality,
    actor: validateLiveTicketActor(input.actor),
    allowEdit: validateBoolean(input.allowEdit, "live ticket allowEdit"),
    protocolVersion,
    issuedAt,
    expiresAt,
  });
}

export function validateLiveTicketActor(
  input: PersistedEditableArtifactLiveTicketActor,
): PersistedEditableArtifactLiveTicketActor {
  if (!isPlainRecord(input)) throw new TypeError("Live ticket actor is invalid");
  const common = {
    subjectId: validateIdentity(input.subjectId, "actor subject id"),
    replicaId: validateReplicaId(input.replicaId),
  };
  if (input.kind === "human") {
    assertExactKeys(input, ["kind", "replicaId", "subjectId"], "human live ticket actor");
    return Object.freeze({ kind: "human" as const, ...common });
  }
  if (input.kind === "agent") {
    assertExactKeys(
      input,
      ["attemptId", "generation", "kind", "replicaId", "sessionId", "subjectId", "turnId"],
      "agent live ticket actor",
    );
    return Object.freeze({
      kind: "agent" as const,
      ...common,
      sessionId: validateIdentity(input.sessionId, "agent session id"),
      turnId: validateIdentity(input.turnId, "agent turn id"),
      attemptId: validateIdentity(input.attemptId, "agent attempt id"),
      generation: validateInteger(input.generation, "agent generation", 0, 2_147_483_647),
    });
  }
  if (input.kind === "service") {
    assertExactKeys(
      input,
      ["kind", "replicaId", "service", "subjectId"],
      "service live ticket actor",
    );
    return Object.freeze({
      kind: "service" as const,
      ...common,
      service: validateIdentity(input.service, "service name"),
    });
  }
  throw new TypeError("Live ticket actor kind is invalid");
}

function validateLiveTicketModality(
  input: unknown,
): PersistedEditableArtifactLiveTicketRecord["modality"] {
  if (input !== "spreadsheet" && input !== "presentation" && input !== "document") {
    throw new TypeError("Live ticket modality is invalid");
  }
  return input;
}

function liveTicketFromRow(row: LiveTicketRow): PersistedEditableArtifactLiveTicketRecord {
  let actor: PersistedEditableArtifactLiveTicketActor;
  if (row.actor_kind === "human") {
    if (
      row.agent_session_id !== null ||
      row.agent_turn_id !== null ||
      row.agent_attempt_id !== null ||
      row.agent_generation !== null ||
      row.service_name !== null
    ) {
      throw corrupt("Human live ticket has non-human authority fields");
    }
    actor = { kind: "human", subjectId: row.actor_subject_id, replicaId: row.replica_id };
  } else if (row.actor_kind === "agent") {
    if (
      row.agent_session_id === null ||
      row.agent_turn_id === null ||
      row.agent_attempt_id === null ||
      row.agent_generation === null ||
      row.service_name !== null
    ) {
      throw corrupt("Agent live ticket authority fields are incomplete");
    }
    actor = {
      kind: "agent",
      subjectId: row.actor_subject_id,
      replicaId: row.replica_id,
      sessionId: row.agent_session_id,
      turnId: row.agent_turn_id,
      attemptId: row.agent_attempt_id,
      generation: row.agent_generation,
    };
  } else if (row.actor_kind === "service") {
    if (
      row.agent_session_id !== null ||
      row.agent_turn_id !== null ||
      row.agent_attempt_id !== null ||
      row.agent_generation !== null ||
      row.service_name === null
    ) {
      throw corrupt("Service live ticket authority fields are incomplete");
    }
    actor = {
      kind: "service",
      subjectId: row.actor_subject_id,
      replicaId: row.replica_id,
      service: row.service_name,
    };
  } else {
    throw corrupt("Live ticket actor kind is invalid");
  }
  try {
    return validateLiveTicketRecord({
      tokenDigest: row.token_digest,
      scope: { accountId: row.account_id, workspaceId: row.workspace_id },
      artifactId: row.artifact_id,
      modality: validateLiveTicketModality(row.modality),
      actor,
      allowEdit: row.allow_edit,
      protocolVersion: row.protocol_version,
      issuedAt: iso(row.issued_at, "live ticket issuedAt"),
      expiresAt: iso(row.expires_at, "live ticket expiresAt"),
    });
  } catch (error) {
    throw corrupt(
      `Live ticket record is corrupt: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}
