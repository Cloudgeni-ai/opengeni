import {
  OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD,
  omitInlineWorkspaceArchiveWhenObjectRefPresent,
  parseWorkspaceArchiveObjectRef,
} from "@opengeni/contracts";
import type { EstablishedSandboxSession } from "./established-session";
import {
  assertConsistentSandboxProviderIdentity,
  liveProviderInstanceIdFromState,
} from "./provider-identity";
import { sandboxBackendForSdkBackendId } from "./select";
import {
  providerStateWithoutDuplicateManifest,
  runStateExposedPortsRecord,
  serializeSdkManifestForEnvelope,
} from "./session-state-entry";

// A client that can SERIALIZE a live session state back to the persistable
// envelope form (the inverse of deserializeSessionState). Narrowed so the leaf
// stays agent-loop-free.
type SerializeCapableClient = {
  backendId: string;
  serializeSessionState?: (state: unknown, options?: unknown) => Promise<Record<string, unknown>>;
};

/**
 * Fold a freshly-established (or resumed) sandbox session into the persistable
 * `resume_state` envelope the lease stores — the SAME `{ backendId, sessionState }`
 * shape `establishSandboxSessionFromEnvelope` consumes to RESUME BY ID. The
 * API-direct control plane (viewer attach / Channel-A) MUST persist this onto the
 * lease at warm-commit time, or a later op (which reads the lease's resume_state)
 * has nothing to resume from and COLD-CREATES A RIVAL BOX — the box-churn the
 * prove-it surfaced (fs.write then fs.read 404'd on a different box; N Channel-A
 * ops leaked N boxes). Returns null when the client cannot serialize (the caller
 * stores null and the box rides the provider idle-timeout — no rival spawn, just
 * no warm-reattach).
 */
export async function serializeEstablishedSandboxEnvelope(
  established: EstablishedSandboxSession,
): Promise<Record<string, unknown> | null> {
  const client = established.client as SerializeCapableClient | undefined;
  if (!client || typeof client.serializeSessionState !== "function") {
    return null;
  }
  if (established.sessionState === undefined || established.sessionState === null) {
    return null;
  }
  try {
    // serializeSessionState returns the PERSISTABLE FLAT provider state — for
    // Modal `{ sandboxId, appName, imageTag, manifest(serialized),
    // configuredExposedPorts, ... }` (sandboxId preserved via `...state`).
    const serialized = await client.serializeSessionState(established.sessionState);

    // deserializeSandboxSessionStateEnvelope expects the lease-envelope shape
    // `{ providerState, manifest, snapshot?, exposedPorts?, workspaceReady }` and
    // rehydrates `{ ...providerState, manifest, snapshot?, exposedPorts?,
    // workspaceReady }`. So the FLAT serialized state must be nested under
    // `providerState` (and manifest/ports lifted), or sandboxId is dropped on the
    // round-trip and resume() throws "requires a persisted sandboxId". SDK-owned
    // envelope fields are removed from providerState after lifting; providers can
    // return live Manifest instances there, and deserialization overlays the
    // authoritative manifest anyway. configuredExposedPorts is provider
    // configuration/state, not the SDK's port-keyed endpoint record, so it must
    // never be lifted.
    const flat = serialized as Record<string, unknown>;
    const backend = sandboxBackendForSdkBackendId(established.backendId) ?? established.backendId;
    const serializedInstanceId = liveProviderInstanceIdFromState(backend, flat);
    if (!serializedInstanceId || serializedInstanceId !== established.instanceId) {
      return null;
    }
    const manifest = serializeSdkManifestForEnvelope(flat.manifest);
    const exposedPorts = runStateExposedPortsRecord(flat.exposedPorts);
    const sessionState: Record<string, unknown> = {
      providerState: providerStateWithoutDuplicateManifest(flat),
      ...(manifest !== undefined ? { manifest } : {}),
      ...(exposedPorts !== undefined ? { exposedPorts } : {}),
      workspaceReady: true,
    };
    return {
      backendId: established.backendId,
      [OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD]: established.instanceId,
      sessionState,
    };
  } catch {
    // A serialize failure must NOT fail the attach/op; we just lose warm-reattach
    // for this box (it stays resumable-by-instance only via the next cold path).
    return null;
  }
}

/** A replacement provider may not be published warm without a resumable
 * identity. Archive-only state is retained only when the caller rolls back to
 * cold and needs the verified workspace bytes for the next attempt. */
export class SandboxReplacementProviderStateError extends Error {
  readonly code = "replacement_provider_state_unpersistable" as const;

  constructor(public readonly backend: string) {
    super(
      `sandbox backend "${backend}" replacement provider state could not be serialized; refusing to publish an attachable lease`,
    );
    this.name = "SandboxReplacementProviderStateError";
  }
}

export function requirePersistableReplacementSandboxEnvelope(
  envelope: Record<string, unknown> | null,
  backend: string,
): Record<string, unknown> {
  const providerInstanceId = assertConsistentSandboxProviderIdentity(backend, envelope);
  if (!envelope || !providerInstanceId) {
    throw new SandboxReplacementProviderStateError(backend);
  }
  return envelope;
}

const DURABLE_WORKSPACE_ARCHIVE_FIELDS = [
  "workspaceArchive",
  "workspaceArchiveMeta",
  "workspaceArchiveRef",
  "workspaceArchivePrev",
  "workspaceArchivePrevMeta",
  "workspaceArchivePrevRef",
  "workspaceArchiveAt",
] as const;

function durableWorkspaceArchiveFields(
  envelope: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const sessionState =
    envelope?.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState) return null;
  const archiveRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef);
  const previousRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchivePrevRef);
  const hasInline =
    typeof sessionState.workspaceArchive === "string" && sessionState.workspaceArchive.length > 0;
  const hasPreviousInline =
    typeof sessionState.workspaceArchivePrev === "string" &&
    sessionState.workspaceArchivePrev.length > 0;
  if (!hasInline && !archiveRef && !hasPreviousInline && !previousRef) {
    return null;
  }
  const fields: Record<string, unknown> = {};
  for (const key of DURABLE_WORKSPACE_ARCHIVE_FIELDS) {
    if (sessionState[key] !== undefined && sessionState[key] !== null) {
      fields[key] = sessionState[key];
    }
  }
  return omitInlineWorkspaceArchiveWhenObjectRefPresent(fields);
}

/**
 * Build the only resume envelope that may be published for a newly-created
 * replacement sandbox. Historical state contributes durable archive pointers
 * only; it can never substitute for serialization of the replacement's provider
 * identity. If replacement serialization is unavailable or fails, publication
 * keeps an archive-only envelope (when one exists) or null. The new instance id
 * remains separately fenced on the lease, while later attach/resume fails closed
 * rather than targeting the dead provider that initiated rematerialization.
 */
export async function serializeReplacementSandboxEnvelope(
  established: EstablishedSandboxSession,
  archiveSource: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  const serialized = await serializeEstablishedSandboxEnvelope(established);
  const archiveFields = durableWorkspaceArchiveFields(archiveSource);
  if (!serialized && !archiveFields) {
    return null;
  }
  const serializedSessionState =
    serialized?.sessionState && typeof serialized.sessionState === "object"
      ? (serialized.sessionState as Record<string, unknown>)
      : {};
  const sessionState: Record<string, unknown> = {
    ...serializedSessionState,
    ...(archiveFields ?? {}),
  };
  // Spread cannot delete keys. Restore inlines that leaked into serialized
  // replacement state must not survive a durable object-storage ref.
  if (parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef)) {
    delete sessionState.workspaceArchive;
  }
  if (parseWorkspaceArchiveObjectRef(sessionState.workspaceArchivePrevRef)) {
    delete sessionState.workspaceArchivePrev;
  }
  return {
    ...(serialized ?? {}),
    // Never inherit a historical backend marker when the replacement could not
    // serialize. The separately-persisted resume_backend_id and this envelope
    // must both describe the replacement.
    backendId: established.backendId,
    sessionState,
  };
}
