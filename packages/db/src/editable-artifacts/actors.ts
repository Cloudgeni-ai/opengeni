import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { corrupt } from "./errors";
import {
  assertExactKeys,
  safeInteger,
  validateBoundedText,
  validateIdentity,
  validateInteger,
  validateReplicaId,
  validateStableId,
} from "./field-validation";
import type {
  PersistedEditableArtifactActor,
  PersistedEditableArtifactCausalFrontier,
  PersistedEditableArtifactScope,
} from "./types";
import { isPlainRecord } from "@opengeni/contracts/values";

type ParsedActor =
  | { kind: "human"; subjectId: string; key: string }
  | {
      kind: "agent";
      subjectId: string;
      sessionId: string;
      turnId: string;
      attemptId: string;
      generation: number;
      key: string;
    }
  | { kind: "service"; subjectId: string; service: string; key: string };

export function validateActorKey(input: string): ParsedActor {
  validateBoundedText(input, "actor key", 8192);
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new TypeError("Actor key must be canonical JSON");
  }
  if (!Array.isArray(value)) throw new TypeError("Actor key must be a JSON tuple");
  let actor: ParsedActor;
  if (value[0] === "human" && value.length === 2) {
    actor = {
      kind: "human",
      subjectId: validateIdentity(value[1], "actor subject id"),
      key: input,
    };
  } else if (value[0] === "agent" && value.length === 6) {
    actor = {
      kind: "agent",
      subjectId: validateIdentity(value[1], "actor subject id"),
      sessionId: validateIdentity(value[2], "agent session id"),
      turnId: validateIdentity(value[3], "agent turn id"),
      attemptId: validateIdentity(value[4], "agent attempt id"),
      generation: validateInteger(value[5], "agent generation", 0),
      key: input,
    };
  } else if (value[0] === "service" && value.length === 3) {
    actor = {
      kind: "service",
      subjectId: validateIdentity(value[1], "actor subject id"),
      service: validateIdentity(value[2], "service name"),
      key: input,
    };
  } else {
    throw new TypeError("Actor key tuple has an unsupported authority shape");
  }
  if (JSON.stringify(value) !== input)
    throw new TypeError("Actor key must use canonical JSON encoding");
  return actor;
}

export function parseFrontier(input: unknown): PersistedEditableArtifactCausalFrontier {
  if (!Array.isArray(input) || input.length > 65_536)
    throw corrupt("Causal frontier is invalid or oversized");
  const seen = new Set<string>();
  const output = input.map((raw) => {
    if (!isPlainRecord(raw)) throw corrupt("Causal frontier entry is invalid");
    const keys = Object.keys(raw).sort();
    if (keys.length !== 2 || keys[0] !== "counter" || keys[1] !== "replicaId") {
      throw corrupt("Causal frontier entry contains unknown fields");
    }
    const replicaId = validateReplicaId(raw.replicaId);
    if (seen.has(replicaId)) throw corrupt("Causal frontier contains duplicate replicas");
    seen.add(replicaId);
    return Object.freeze({ replicaId, counter: validateInteger(raw.counter, "causal counter", 1) });
  });
  output.sort((left, right) =>
    left.replicaId < right.replicaId ? -1 : left.replicaId > right.replicaId ? 1 : 0,
  );
  for (let index = 0; index < output.length; index += 1) {
    const raw = input[index] as Record<string, unknown>;
    if (raw.replicaId !== output[index]!.replicaId)
      throw corrupt("Causal frontier is not canonically sorted");
  }
  if (new TextEncoder().encode(JSON.stringify(output)).byteLength > 1024 * 1024) {
    throw corrupt("Causal frontier exceeds 1 MiB");
  }
  return Object.freeze(output);
}

export function parseStableIdArray(input: unknown, label: string, max: number): readonly string[] {
  if (!Array.isArray(input) || input.length > max)
    throw corrupt(`${label} is invalid or oversized`);
  const values = input.map((value) => validateStableId(value, label));
  if (new Set(values).size !== values.length) throw corrupt(`${label} contains duplicates`);
  return Object.freeze(values);
}

export function validateScope(
  scope: PersistedEditableArtifactScope,
): PersistedEditableArtifactScope {
  if (!isPlainRecord(scope)) throw new TypeError("Editable artifact scope is invalid");
  assertExactKeys(scope, ["accountId", "workspaceId"], "editable artifact scope");
  return Object.freeze({
    accountId: validateIdentity(scope.accountId, "account id"),
    workspaceId: validateIdentity(scope.workspaceId, "workspace id"),
  });
}

export function persistedEditableArtifactActorKey(actor: PersistedEditableArtifactActor): string {
  switch (actor.kind) {
    case "human":
      return JSON.stringify([actor.kind, actor.subjectId]);
    case "agent":
      return JSON.stringify([
        actor.kind,
        actor.subjectId,
        actor.sessionId,
        actor.turnId,
        actor.attemptId,
        actor.generation,
      ]);
    case "service":
      return JSON.stringify([actor.kind, actor.subjectId, actor.service]);
  }
}

export async function transactionallyAuthorizeEditableArtifactActor(
  tx: Database,
  input: Readonly<{
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    actor: PersistedEditableArtifactActor;
    permission: "create" | "import" | "read" | "edit" | "manage";
  }>,
): Promise<Readonly<{ allowed: boolean; revision: number }>> {
  const actor = input.actor;
  const rows = await rawRows<{
    allowed: boolean;
    authorization_revision: string | number | bigint;
  }>(
    tx,
    sql`select * from opengeni_private.authorize_editable_artifact_actor(
      ${input.scope.accountId}::uuid,
      ${input.scope.workspaceId}::uuid,
      ${input.artifactId},
      ${actor.kind},
      ${actor.subjectId},
      ${actor.kind === "agent" ? actor.sessionId : null},
      ${actor.kind === "agent" ? actor.turnId : null},
      ${actor.kind === "agent" ? actor.attemptId : null},
      ${actor.kind === "agent" ? actor.generation : null},
      ${actor.kind === "service" ? actor.service : null},
      ${input.permission},
      current_schema()
    )`,
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) {
    throw corrupt("Editable artifact authorization returned no exact decision");
  }
  return Object.freeze({
    allowed: row.allowed === true,
    revision: safeInteger(row.authorization_revision, "authorization revision", 1),
  });
}
