import { createHash, randomUUID } from "node:crypto";
import {
  EDITABLE_ARTIFACT_MATERIALIZER_CODECS,
  editableArtifactMaterializerCapabilitiesForRuntime,
  type EditableArtifactNativeMaterializerCapabilities,
} from "@opengeni/artifact-tool/runtime/materializer";
import {
  EditableArtifactDurableExportService,
  EditableArtifactAgentApplication,
  EDITABLE_ARTIFACT_EXPORT_FORMATS,
  EDITABLE_ARTIFACT_EXPORT_MAX_DOWNLOAD_BYTES,
  EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC,
  editableArtifactMaterializationOptionsHash,
  editableArtifactPdfConversionOptions,
  EditableArtifactCompactionPipeline,
  EditableArtifactGenesisPipeline,
  EditableArtifactService,
  MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES,
  ProductionEditableArtifactSnapshotVerifier,
  SystemEditableArtifactClock,
  editableArtifactLiveReadPortFromPostgres,
  editableArtifactLiveTicketStorePortFromPostgres,
  editableArtifactStorePortFromPostgres,
  editableArtifactDurableExportStorePortFromPostgres,
  ogatxEditableArtifactMutationIntentCodec,
  editableArtifactId,
  type EditableArtifactAuthorizationDecision,
  type EditableArtifactAuthorizationPort,
  type EditableArtifactAuthorizationRequest,
  type EditableArtifactStableIdFactoryPort,
  type EditableArtifactStableIdKind,
  type EditableArtifactDurableExportIdFactoryPort,
  type EditableArtifactExactSnapshotPort,
  type EditableArtifactAgentAssociationPort,
  type EditableArtifactMaterializationFormat,
  type EditableArtifactMaterializationProfilePort,
  type EditableArtifactModality,
} from "@opengeni/core/editable-artifacts";
import {
  EditableArtifactApplication,
  EditableArtifactCompatibilityError,
  EditableArtifactLiveServer,
  SystemEditableArtifactLiveClock,
  SystemEditableArtifactLiveScheduler,
  WebCryptoEditableArtifactLiveTokens,
  type EditableArtifactApplicationPort,
  type EditableArtifactLiveAuthorizationInvalidationPort,
  type EditableArtifactLiveCompatibilityPort,
} from "@opengeni/core/editable-artifact-live";
import { currentEditableArtifactCompatibility } from "@opengeni/contracts/editable-artifacts";
import { EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS } from "@opengeni/contracts/editable-artifact-versions";
import {
  PostgresEditableArtifactLiveReadStore,
  PostgresEditableArtifactLiveTicketStore,
  PostgresEditableArtifactStore,
  listEditableArtifactIdsForSession,
  touchEditableArtifactSessionLink,
  recordNativeDocumentInspection,
  dbSql,
  withRlsContext,
  type Database,
  type PersistedEditableArtifactSnapshotBytesPort,
  type PersistedEditableArtifactSnapshotMetadata,
} from "@opengeni/db";
import { PostgresEditableArtifactDurableExportStore } from "@opengeni/db/editable-artifact-durable-export";
import type { EventBus } from "@opengeni/events";
import {
  MAX_BOUNDED_OBJECT_CHUNK_BYTES,
  createObjectStorageBoundedPorts,
  type BoundedObjectReadPort,
  type ObjectStorage,
} from "@opengeni/storage";
import { EventBusEditableArtifactLiveHints } from "./editable-artifact-live-hints";
import { OffThreadEditableArtifactKernel } from "./editable-artifact-kernel-pool";
import { loadVerifiedNativeArtifactRuntimeBinding } from "./editable-artifact-native-kernel";
import { EditableArtifactOfficeImportAdapter } from "./editable-artifact-office-import";
import { EditableArtifactWorkspaceFileAdapter } from "./editable-artifact-workspace-files";

const INVALIDATION_POLL_MS = 1_000;
const TICKET_CLEANUP_MS = 30_000;

export type StandaloneEditableArtifactApplication = Readonly<{
  application: EditableArtifactApplicationPort;
  durableExports: EditableArtifactDurableExportService;
  agent: EditableArtifactAgentApplication;
  officeImports: EditableArtifactOfficeImportAdapter;
  kernelVersion: string;
  close(): void;
}>;

/**
 * Standalone production composition. Every authority is durable: PostgreSQL
 * owns admission/authorization/history, object storage owns immutable model
 * bytes, and NATS carries wake-up hints only.
 */
export async function createStandaloneEditableArtifactApplication(input: {
  db: Database;
  bus: EventBus;
  objectStorage: ObjectStorage;
  /** Native kernel worker threads; defaults to DEFAULT_EDITABLE_ARTIFACT_KERNEL_THREADS. */
  kernelThreads?: number;
  /** The control worker converts DOCX/PPTX exports to PDF on this deployment. */
  pdfConversion?: boolean;
}): Promise<StandaloneEditableArtifactApplication> {
  const boundedObjects = createObjectStorageBoundedPorts(input.objectStorage);
  const materializationObjects = createObjectStorageBoundedPorts(input.objectStorage, {
    keyPrefix: "editable-artifacts/materializations/v1/sha256/",
  });
  const importSourceObjects = createObjectStorageBoundedPorts(input.objectStorage, {
    keyPrefix: "editable-artifacts/imports/v1/sha256/",
  });
  const runtimeBinding = await loadVerifiedNativeArtifactRuntimeBinding();
  const runtime = runtimeBinding.runtime;
  // The native kernel is synchronous; running it on worker threads keeps large
  // snapshot replays from stalling every other request on this API process.
  const kernel = new OffThreadEditableArtifactKernel({
    objects: boundedObjects.read,
    ...(input.kernelThreads !== undefined ? { threads: input.kernelThreads } : {}),
  });
  const persistedStore = new PostgresEditableArtifactStore(input.db);
  const store = editableArtifactStorePortFromPostgres(persistedStore);
  const authorization = new PostgresEditableArtifactAuthorization(input.db);
  const ids = new RandomEditableArtifactStableIds();
  const clock = new SystemEditableArtifactClock();
  const snapshotVerifier = new ProductionEditableArtifactSnapshotVerifier({
    objects: boundedObjects.read,
    kernel,
  });
  const genesis = new EditableArtifactGenesisPipeline({
    kernel,
    objects: boundedObjects.write,
    now: () => clock.now(),
  });
  const compaction = new EditableArtifactCompactionPipeline({
    kernel,
    objects: boundedObjects.write,
    now: () => clock.now(),
  });
  const domain = new EditableArtifactService({
    authorization,
    kernel,
    store,
    intentCodec: ogatxEditableArtifactMutationIntentCodec,
    clock,
    ids,
    snapshotVerifier,
    genesis,
    compaction,
  });
  const materializerCapabilities = editableArtifactMaterializerCapabilitiesForRuntime(
    runtime,
    runtimeBinding.location.artifactTool.packageVersion,
  );
  const durableExports = new EditableArtifactDurableExportService({
    authorization,
    exactSnapshots: Object.freeze({
      ensure: async (request: Parameters<EditableArtifactExactSnapshotPort["ensure"]>[0]) =>
        await domain.compactCurrentHead(request),
    }),
    store: editableArtifactDurableExportStorePortFromPostgres(
      new PostgresEditableArtifactDurableExportStore(input.db),
    ),
    ids: new RandomEditableArtifactDurableExportIds(),
    profiles: materializationProfiles(materializerCapabilities, {
      pdfConversion: input.pdfConversion === true,
    }),
    materializationObjects: materializationObjects.read,
  });
  const officeImports = new EditableArtifactOfficeImportAdapter({
    db: input.db,
    objectStorage: input.objectStorage,
    runtime: runtimeBinding,
    sourceObjects: importSourceObjects.write,
    snapshotObjects: boundedObjects.write,
  });
  const agent = new EditableArtifactAgentApplication({
    domain,
    exports: durableExports,
    associations: Object.freeze({
      listArtifactIds: async ({ scope, sessionId, limit }) =>
        (await listEditableArtifactIdsForSession(input.db, scope, sessionId, limit)).map(
          editableArtifactId,
        ),
      touch: async ({ scope, sessionId, artifactId }) =>
        await touchEditableArtifactSessionLink(input.db, scope, sessionId, artifactId),
    } satisfies EditableArtifactAgentAssociationPort),
    inspector: kernel,
    recordInspection: async (inspection) => {
      if (inspection.actor.kind !== "agent")
        throw new Error("Inspection proof requires an agent attempt");
      return recordNativeDocumentInspection(input.db, { ...inspection, actor: inspection.actor });
    },
    officeImports,
    workspaceFiles: new EditableArtifactWorkspaceFileAdapter({
      db: input.db,
      objectStorage: input.objectStorage,
      durableExports,
    }),
  });
  const ticketStore = new PostgresEditableArtifactLiveTicketStore(input.db);
  const liveRead = new PostgresEditableArtifactLiveReadStore(input.db, {
    snapshotBytes: snapshotBytesPort(boundedObjects.read),
  });
  const invalidations = new PollingEditableArtifactAuthorizationInvalidations(authorization);
  const live = new EditableArtifactLiveServer({
    authorization,
    domain,
    tickets: editableArtifactLiveTicketStorePortFromPostgres(ticketStore),
    tokens: new WebCryptoEditableArtifactLiveTokens(),
    clock: new SystemEditableArtifactLiveClock(),
    scheduler: new SystemEditableArtifactLiveScheduler(),
    read: editableArtifactLiveReadPortFromPostgres(liveRead),
    hints: new EventBusEditableArtifactLiveHints(input.bus),
    invalidations,
  });
  const compatibility: EditableArtifactLiveCompatibilityPort = Object.freeze({
    assertCompatible(
      request: Parameters<EditableArtifactLiveCompatibilityPort["assertCompatible"]>[0],
    ) {
      const current = currentEditableArtifactCompatibility(request.artifact.modality);
      if (
        request.modality !== request.artifact.modality ||
        request.liveProtocolVersion !== current.liveProtocolVersion ||
        request.modelSchemaVersion !== current.modelSchemaVersion ||
        request.snapshotVersion !== current.snapshotVersion ||
        request.commandProtocolVersion !== current.commandProtocolVersion ||
        request.committedTransactionProtocolVersion !== current.committedTransactionProtocolVersion
      ) {
        throw new EditableArtifactCompatibilityError();
      }
    },
  });
  const application = new EditableArtifactApplication({
    domain,
    live,
    compatibility,
  });
  const cleanup = setInterval(() => {
    void ticketStore.cleanupExpired().catch(() => undefined);
  }, TICKET_CLEANUP_MS);
  cleanup.unref?.();
  return Object.freeze({
    application,
    durableExports,
    agent,
    officeImports,
    kernelVersion: runtime.buildIdentity,
    close() {
      clearInterval(cleanup);
      invalidations.close();
      kernel.close();
    },
  });
}

export class PostgresEditableArtifactAuthorization implements EditableArtifactAuthorizationPort {
  constructor(private readonly db: Database) {}

  async authorize(
    request: EditableArtifactAuthorizationRequest,
  ): Promise<EditableArtifactAuthorizationDecision> {
    const actor = request.actor;
    const rows = await withRlsContext(this.db, request.scope, async (tx) =>
      rawRows<{ allowed: boolean; authorization_revision: number | string | bigint }>(
        await tx.execute(dbSql`select *
          from opengeni_private.authorize_editable_artifact_actor(
            ${request.scope.accountId}::uuid,
            ${request.scope.workspaceId}::uuid,
            ${request.artifactId},
            ${actor.kind},
            ${actor.subjectId},
            ${actor.kind === "agent" ? actor.sessionId : null},
            ${actor.kind === "agent" ? actor.turnId : null},
            ${actor.kind === "agent" ? actor.attemptId : null},
            ${actor.kind === "agent" ? actor.generation : null},
            ${actor.kind === "service" ? actor.service : null},
            ${request.permission},
            current_schema()
          )`),
      ),
    );
    if (rows.length !== 1) throw new Error("Editable artifact authorization returned no decision");
    const revision = Number(rows[0]!.authorization_revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Editable artifact authorization returned an invalid revision");
    }
    return Object.freeze({ allowed: rows[0]!.allowed === true, revision });
  }
}

class PollingEditableArtifactAuthorizationInvalidations implements EditableArtifactLiveAuthorizationInvalidationPort {
  private readonly stops = new Set<() => void>();

  constructor(private readonly authorization: EditableArtifactAuthorizationPort) {}

  async subscribe(
    input: Parameters<EditableArtifactLiveAuthorizationInvalidationPort["subscribe"]>[0],
  ): Promise<() => void> {
    let active = true;
    let polling = false;
    let baseline = await this.read(input);
    const timer = setInterval(() => {
      if (!active || polling) return;
      polling = true;
      void this.read(input)
        .then((next) => {
          if (!active) return;
          if (next !== baseline) {
            baseline = next;
            input.onInvalidated();
          }
        })
        .catch(() => {
          if (active) input.onInvalidated();
        })
        .finally(() => {
          polling = false;
        });
    }, INVALIDATION_POLL_MS);
    timer.unref?.();
    const stop = () => {
      if (!active) return;
      active = false;
      clearInterval(timer);
      this.stops.delete(stop);
    };
    this.stops.add(stop);
    return stop;
  }

  close(): void {
    for (const stop of [...this.stops]) stop();
  }

  private async read(
    input: Parameters<EditableArtifactLiveAuthorizationInvalidationPort["subscribe"]>[0],
  ): Promise<string> {
    const decision = await this.authorization.authorize({
      scope: input.scope,
      artifactId: input.artifactId,
      actor: input.actor,
      permission: "read",
    });
    return `${decision.allowed ? 1 : 0}:${decision.revision}`;
  }
}

class RandomEditableArtifactStableIds implements EditableArtifactStableIdFactoryPort {
  next(_kind: EditableArtifactStableIdKind) {
    return randomUUID().replaceAll("-", "") as ReturnType<
      EditableArtifactStableIdFactoryPort["next"]
    >;
  }
}

class RandomEditableArtifactDurableExportIds implements EditableArtifactDurableExportIdFactoryPort {
  next(_kind: "version" | "materialization_job" | "receipt"): string {
    return randomUUID().replaceAll("-", "");
  }
}

export function materializationProfiles(
  capabilities: EditableArtifactNativeMaterializerCapabilities,
  options: Readonly<{
    /** The control worker converts DOCX/PPTX exports to PDF on this deployment. */
    pdfConversion?: boolean;
  }> = {},
): EditableArtifactMaterializationProfilePort {
  const spreadsheetCompatibility = currentEditableArtifactCompatibility("spreadsheet");
  if (
    capabilities.protocol !== "OGAMC001" ||
    capabilities.runtimeKind !== "native" ||
    capabilities.maxOutputBytes !== EDITABLE_ARTIFACT_EXPORT_MAX_DOWNLOAD_BYTES ||
    capabilities.codecVersions["opengeni.xlsx"] === undefined ||
    capabilities.supportedModelSchemaVersions[0] !== spreadsheetCompatibility.modelSchemaVersion ||
    capabilities.supportedOperationProtocolVersions[0] !==
      spreadsheetCompatibility.committedTransactionProtocolVersion ||
    capabilities.supportedSnapshotProtocolVersions[0] !== spreadsheetCompatibility.snapshotVersion
  ) {
    throw new Error("Verified artifact materializer profile is incompatible");
  }
  // One codec per artifact type, offered only when the verified materializer
  // reports both the codec and the type's current source versions.
  const served = new Map<
    EditableArtifactModality,
    Readonly<{
      format: EditableArtifactMaterializationFormat;
      codecId: string;
      codecVersion: string;
    }>
  >();
  for (const modality of ["spreadsheet", "document", "presentation"] as const) {
    const codec = EDITABLE_ARTIFACT_MATERIALIZER_CODECS[modality];
    const codecVersion = capabilities.codecVersions[codec.codecId];
    const versions = capabilities.modalityVersions[modality];
    const current = EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS[modality];
    if (
      codecVersion === undefined ||
      versions?.modelSchemaVersion !== current.modelSchemaVersion ||
      versions.operationProtocolVersion !== current.operationProtocolVersion ||
      versions.snapshotProtocolVersion !== current.snapshotProtocolVersion ||
      !EDITABLE_ARTIFACT_EXPORT_FORMATS[modality].includes(codec.format)
    ) {
      continue;
    }
    served.set(modality, Object.freeze({ ...codec, codecVersion }));
  }
  if (!served.has("spreadsheet")) {
    throw new Error("Verified artifact materializer profile is incompatible");
  }
  // PDF is the served DOCX/PPTX export converted on the control worker, so it
  // is offered only beside that export and only where the conversion runs.
  const convertsToPdf = (modality: EditableArtifactModality): boolean =>
    options.pdfConversion === true &&
    served.has(modality) &&
    modality !== "spreadsheet" &&
    EDITABLE_ARTIFACT_EXPORT_FORMATS[modality].includes("pdf");
  const formatsFor = (modality: EditableArtifactModality) => {
    const codec = served.get(modality);
    if (!codec) return Object.freeze([]);
    return Object.freeze(convertsToPdf(modality) ? [codec.format, "pdf" as const] : [codec.format]);
  };
  const supportedFormats = Object.freeze({
    spreadsheet: formatsFor("spreadsheet"),
    document: formatsFor("document"),
    presentation: formatsFor("presentation"),
  });
  return Object.freeze({
    supportedFormats,
    async resolve(input: Parameters<EditableArtifactMaterializationProfilePort["resolve"]>[0]) {
      const codec = served.get(input.modality);
      if (!codec || Object.keys(input.options).length !== 0) return null;
      const office = Object.freeze({
        modality: input.modality,
        format: codec.format,
        codecId: codec.codecId,
        codecVersion: codec.codecVersion,
        kernelVersion: capabilities.kernelVersion,
        fontRegistryHash: capabilities.fontRegistryHash,
        policyHash: capabilities.policyHash,
        normalizedOptions: "{}",
      });
      if (input.format === codec.format) return office;
      if (input.format !== "pdf" || !convertsToPdf(input.modality)) return null;
      return Object.freeze({
        ...office,
        format: "pdf" as const,
        codecId: EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecId,
        codecVersion: EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecVersion,
        normalizedOptions: editableArtifactPdfConversionOptions({
          ...office,
          optionsHash: editableArtifactMaterializationOptionsHash(office.normalizedOptions),
        }),
        source: office,
      });
    },
  });
}

function snapshotBytesPort(
  objects: BoundedObjectReadPort,
): PersistedEditableArtifactSnapshotBytesPort {
  return Object.freeze({
    async readSnapshotBytes(snapshot: PersistedEditableArtifactSnapshotMetadata) {
      const object = await objects.open({
        opaqueReference: snapshot.blobReference,
        maxBytes: MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES,
        expectedByteSize: snapshot.byteSize,
      });
      try {
        if (object.contentType !== undefined && object.contentType !== snapshot.mimeType) {
          throw new Error("Editable artifact snapshot content type mismatch");
        }
        const bytes = new Uint8Array(snapshot.byteSize);
        const digest = createHash("sha256");
        let offset = 0;
        for await (const chunk of object.chunks({
          chunkBytes: MAX_BOUNDED_OBJECT_CHUNK_BYTES,
        })) {
          if (offset + chunk.byteLength > bytes.byteLength) {
            throw new Error("Editable artifact snapshot exceeds its declared size");
          }
          bytes.set(chunk, offset);
          digest.update(chunk);
          offset += chunk.byteLength;
        }
        if (
          offset !== bytes.byteLength ||
          `sha256:${digest.digest("hex")}` !== snapshot.contentHash
        ) {
          throw new Error("Editable artifact snapshot digest or size mismatch");
        }
        await object.assertUnchanged();
        return bytes;
      } finally {
        await object.close();
      }
    },
  });
}

function rawRows<T extends Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  if (Array.isArray(rows)) return rows as T[];
  throw new Error("Unsupported database execute result shape");
}
