import { serializeManifestRecord } from "@openai/agents-core/sandbox/internal";
import type { Manifest, SandboxClient, SandboxSessionState } from "@openai/agents/sandbox";
import type { SandboxBackend } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { normalizeProtocolJsonValue } from "../protocol-json";
import { SandboxResumeIdentityMismatchError } from "./errors";
import { liveProviderInstanceIdFromState } from "./provider-identity";
import { PROVIDER_REGISTRY } from "./providers";
import { sandboxBackendForSdkBackendId } from "./select";
import { decodeNativeSnapshotRef } from "./workspace-archive";

/**
 * Extract the sandbox recovery entry from a run state as a plain JSON record,
 * for storage decoupled from the RunState blob (issue #35). Encapsulates the
 * underscore-internal `_sandbox` read in exactly one place.
 */
export function sandboxStateEntryFromRunState(
  state: unknown,
  options: {
    /** W1 defensive strip: when set, persisted manifest/state env keeps only
     *  names this predicate accepts (deployment constants), so a legacy box
     *  whose live state still carries user values never re-persists them. */
    keepEnvironmentName?: (name: string) => boolean;
  } = {},
): Record<string, unknown> | null {
  const sandboxState = (state as any)?._sandbox;
  if (!sandboxState) {
    return null;
  }
  const entry =
    sandboxState.sessionsByAgent?.[sandboxState.currentAgentKey] ??
    (sandboxState.currentAgentKey && sandboxState.sessionState
      ? {
          backendId: sandboxState.backendId,
          currentAgentKey: sandboxState.currentAgentKey,
          currentAgentName: sandboxState.currentAgentName,
          sessionState: sandboxState.sessionState,
        }
      : null);
  if (!entry || !entry.sessionState) {
    return null;
  }
  const persisted = sandboxEntryForPersistence(entry as Record<string, unknown>);
  return normalizeProtocolJsonValue(
    options.keepEnvironmentName
      ? sandboxEntryWithConstantEnvironment(persisted, options.keepEnvironmentName)
      : persisted,
    '$["sandboxSessionEnvelope"]',
  ) as Record<string, unknown>;
}

function filterEnvironmentRecord(value: unknown, keep: (name: string) => boolean): unknown {
  if (!isObjectRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => keep(name)));
}

/** Copy of a persisted entry whose `sessionState.manifest.environment`,
 *  `sessionState.environment` and `sessionState.providerState.environment` keep
 *  only accepted names. Values are never inspected. */
export function sandboxEntryWithConstantEnvironment(
  entry: Record<string, unknown>,
  keep: (name: string) => boolean,
): Record<string, unknown> {
  const sessionState = entry.sessionState;
  if (!isObjectRecord(sessionState)) return entry;
  const next: Record<string, unknown> = { ...sessionState };
  const manifest = sessionState.manifest;
  if (isObjectRecord(manifest) && Object.hasOwn(manifest, "environment")) {
    const plain =
      Object.getPrototypeOf(manifest) === Object.prototype ||
      Object.getPrototypeOf(manifest) === null
        ? manifest
        : (serializeSdkManifestForEnvelope(manifest) as Record<string, unknown>);
    next.manifest = { ...plain, environment: filterEnvironmentRecord(plain.environment, keep) };
  }
  if (Object.hasOwn(sessionState, "environment")) {
    next.environment = filterEnvironmentRecord(sessionState.environment, keep);
  }
  const providerState = sessionState.providerState;
  if (isObjectRecord(providerState) && Object.hasOwn(providerState, "environment")) {
    next.providerState = {
      ...providerState,
      environment: filterEnvironmentRecord(providerState.environment, keep),
    };
  }
  return { ...entry, sessionState: next };
}

/**
 * The Agents SDK session envelope carries its canonical serialized manifest at
 * `sessionState.manifest`. Some provider serializers also repeat a hydrated
 * `Manifest` instance at `sessionState.providerState.manifest`; the SDK restore
 * path always overlays the canonical outer value, so the duplicate is neither
 * read nor JSON-protocol-safe. Remove only that known redundant field before the
 * envelope crosses Opengeni's durable canonical-JSON boundary.
 */
function sandboxEntryForPersistence(entry: Record<string, unknown>): Record<string, unknown> {
  const sessionState = entry.sessionState;
  if (!isObjectRecord(sessionState) || !Object.hasOwn(sessionState, "manifest")) {
    return entry;
  }
  const providerState = sessionState.providerState;
  if (!isObjectRecord(providerState) || !Object.hasOwn(providerState, "manifest")) {
    return entry;
  }
  const { manifest: _redundantManifest, ...canonicalProviderState } = providerState;
  return {
    ...entry,
    sessionState: {
      ...sessionState,
      providerState: canonicalProviderState,
    },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function providerStateWithoutDuplicateManifest(value: object): Record<string, unknown> {
  const { manifest: _manifest, ...providerState } = value as Record<string, unknown>;
  return providerState;
}

export function serializeSdkManifestForEnvelope(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value;
  return serializeManifestRecord(value as Manifest);
}

/**
 * Items-mode counterpart of restoredSandboxSessionState: rebuild the live
 * sandbox session state from a stored entry (as produced by
 * sandboxStateEntryFromRunState) instead of from a RunState blob.
 */
export async function restoredSandboxSessionStateFromEntry(
  entry: Record<string, unknown>,
  client: unknown,
): Promise<SandboxSessionState | undefined> {
  if (!client || !entry || typeof entry !== "object" || !("sessionState" in entry)) {
    return undefined;
  }
  if (entry.backendId && (client as SandboxClient).backendId !== entry.backendId) {
    throw new Error("Stored sandbox envelope backend does not match the configured sandbox client");
  }
  return await deserializeSandboxSessionStateEnvelope(client as SandboxClient, entry.sessionState);
}

/**
 * Read the persisted /workspace snapshot archive off a lease envelope's
 * `sessionState` (sandbox-file-persistence). The reaper (persistDrainSnapshot)
 * folds the base64 archive — a Modal native snapshot-ref or a tar archive, the
 * exact bytes `session.persistWorkspace()` returned — at
 * `sessionState.workspaceArchive`. Cold-restore decodes it and replays it via
 * `session.hydrateWorkspace(archive)` on the freshly-created box so /workspace is
 * restored. Returns undefined when the envelope carries no archive (a box that
 * was never drain-persisted, or a non-persistence config that stored none).
 *
 * It is deliberately read SEPARATELY from deserializeSandboxSessionStateEnvelope:
 * the archive does NOT ride serializeSessionState (it originates at reaper time),
 * and the SDK's deserializeSessionState must NOT receive it (it is an opaque
 * runtime-level field, not provider state).
 */
export function readWorkspaceArchiveFromEnvelopeSessionState(
  sessionState: unknown,
): Uint8Array | undefined {
  if (!sessionState || typeof sessionState !== "object") {
    return undefined;
  }
  const b64 = (sessionState as { workspaceArchive?: unknown }).workspaceArchive;
  if (typeof b64 !== "string" || b64.length === 0) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(b64, "base64");
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  } catch {
    return undefined;
  }
}

/** Decode the Modal snapshot id out of a persisted base64 archive ref, or
 *  undefined when the archive is a tar payload or is unparseable. */
export function decodeModalSnapshotId(archive: Uint8Array): string | undefined {
  const ref = decodeNativeSnapshotRef(archive);
  return ref?.provider === "modal_snapshot_filesystem" ||
    ref?.provider === "modal_snapshot_directory"
    ? ref.snapshotId
    : undefined;
}

/** RunState owns `exposedPorts` as a port-keyed endpoint record; provider
 * clients keep their configured port arrays in provider state. */
export function runStateExposedPortsRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? structuredClone(value) : undefined;
}

export async function deserializeSandboxSessionStateEnvelope(
  client: SandboxClient,
  envelope: unknown,
  expectedInstanceId?: string,
): Promise<SandboxSessionState | undefined> {
  if (!envelope || typeof envelope !== "object") {
    return undefined;
  }
  if (!client.deserializeSessionState) {
    throw new Error(
      "Sandbox client must implement deserializeSessionState() to resume RunState sandbox state",
    );
  }
  const state = envelope as {
    providerState?: Record<string, unknown>;
    manifest?: unknown;
    snapshot?: unknown;
    snapshotFingerprint?: unknown;
    snapshotFingerprintVersion?: unknown;
    workspaceReady?: unknown;
    exposedPorts?: unknown;
  };
  const providerState = { ...(state.providerState ?? {}) };
  if (expectedInstanceId) {
    const backend = sandboxBackendForSdkBackendId(client.backendId) ?? client.backendId;
    const observedInstanceId = liveProviderInstanceIdFromState(backend, providerState);
    if (observedInstanceId && observedInstanceId !== expectedInstanceId) {
      throw new SandboxResumeIdentityMismatchError(backend, expectedInstanceId, observedInstanceId);
    }
    if (!observedInstanceId) {
      const instanceIdField = PROVIDER_REGISTRY[backend as SandboxBackend]?.instanceIdFields[0];
      if (instanceIdField) {
        // New envelopes persist one provider-neutral Opengeni identity. SDK
        // deserializers still require their legacy provider-specific address,
        // so materialize it into a cloned payload at this adapter boundary.
        // The live resumed handle is independently identity-checked before use.
        providerState[instanceIdField] = expectedInstanceId;
      }
    }
  }
  const exposedPorts = runStateExposedPortsRecord(state.exposedPorts);
  return await client.deserializeSessionState({
    ...providerState,
    manifest: state.manifest,
    ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}),
    ...(state.snapshotFingerprint !== undefined
      ? { snapshotFingerprint: state.snapshotFingerprint }
      : {}),
    ...(state.snapshotFingerprintVersion !== undefined
      ? { snapshotFingerprintVersion: state.snapshotFingerprintVersion }
      : {}),
    workspaceReady: state.workspaceReady,
    ...(exposedPorts !== undefined ? { exposedPorts } : {}),
  });
}
