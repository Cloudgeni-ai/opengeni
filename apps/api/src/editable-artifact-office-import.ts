import { createHash } from "node:crypto";
import {
  ArtifactOfficeSourceUnsupportedError,
  type ArtifactOfficeMimeType,
} from "@opengeni/artifact-tool/office-import";
import {
  MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES,
  EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES,
  editableArtifactCausalFrontier,
  editableArtifactContentHash,
  editableArtifactReplicaId,
  editableArtifactStateHash,
  EditableArtifactOfficeImportError,
  type EditableArtifactActor,
  type EditableArtifactOfficeImportPort,
  type EditableArtifactModality,
  type EditableArtifactScope,
} from "@opengeni/core/editable-artifacts";
import { requireLiveAgentAttemptAuthorization } from "@opengeni/core";
import { getFilesForSubject } from "@opengeni/db";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import {
  BusyError,
  type FairTurns,
  IsolatedProcessLimitError,
  type TurnWait,
} from "@opengeni/documents";
import {
  MAX_BOUNDED_OBJECT_CHUNK_BYTES,
  type BoundedImmutableObjectWritePort,
  retryWhileMissing,
  type ObjectStorage,
} from "@opengeni/storage";
import type { Database } from "@opengeni/db";
import { API_IMPORT_WAIT, apiFileTurns } from "./document-reading";
import type { VerifiedNativeArtifactRuntimeBinding } from "./editable-artifact-native-kernel";
import {
  officeImportPreparation,
  type PrepareOfficeImport,
} from "./editable-artifact-office-import-runner";

const SNAPSHOT_MIME = "application/vnd.opengeni.editable-artifact-snapshot" as const;
// With the wait for a turn and the import itself, still inside the 240 seconds
// an agent's tool call may take.
const SOURCE_READ_MS = 30_000;

export type EditableArtifactOfficeImportAdapterDependencies = Readonly<{
  db: Database;
  objectStorage: ObjectStorage;
  runtime: VerifiedNativeArtifactRuntimeBinding;
  sourceObjects: BoundedImmutableObjectWritePort;
  snapshotObjects: BoundedImmutableObjectWritePort;
  readFiles?: typeof getFilesForSubject;
  resolveFileAuthoritySubjectId?: typeof editableArtifactFileAuthoritySubjectId;
  prepareOffice?: PrepareOfficeImport;
  turns?: FairTurns;
  wait?: TurnWait;
  sourceReadMs?: number;
}>;

/** Trusted import boundary from one ready workspace file into native sequence-zero state. */
export class EditableArtifactOfficeImportAdapter implements EditableArtifactOfficeImportPort {
  private readonly readFiles: typeof getFilesForSubject;
  private readonly resolveFileAuthoritySubjectId: typeof editableArtifactFileAuthoritySubjectId;
  private readonly prepareOffice: PrepareOfficeImport;

  constructor(private readonly dependencies: EditableArtifactOfficeImportAdapterDependencies) {
    this.readFiles = dependencies.readFiles ?? getFilesForSubject;
    this.resolveFileAuthoritySubjectId =
      dependencies.resolveFileAuthoritySubjectId ?? editableArtifactFileAuthoritySubjectId;
    this.prepareOffice =
      dependencies.prepareOffice ??
      officeImportPreparation(dependencies.runtime.location.skillFacadeEntrypoint);
  }

  async prepare(
    input: Parameters<EditableArtifactOfficeImportPort["prepare"]>[0],
  ): ReturnType<EditableArtifactOfficeImportPort["prepare"]> {
    throwIfAborted(input.signal);
    const subjectId = await this.resolveFileAuthoritySubjectId(
      this.dependencies.db,
      input.scope,
      input.actor,
    );
    const [file] = await this.readFiles(this.dependencies.db, {
      accountId: input.scope.accountId,
      workspaceId: input.scope.workspaceId,
      subjectId,
      fileIds: [input.fileId],
    });
    if (!file || file.status !== "ready") {
      throw new EditableArtifactOfficeImportError("invalid_source");
    }
    const expectedMimeType = officeMimeType(input.modality);
    if (
      file.contentType !== expectedMimeType ||
      !officeFilenameMatches(file.filename, input.modality) ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 1 ||
      file.sizeBytes > EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(file.sha256)
    ) {
      throw new EditableArtifactOfficeImportError("invalid_source");
    }
    // The file is read after its turn comes up, so a waiting import holds no bytes.
    const { sourceBytes, prepared } = await this.inTurn(input, async () => {
      const bytes = await readInTime(
        (signal) => readVerifiedWorkspaceFile(this.dependencies.objectStorage, file, signal),
        this.dependencies.sourceReadMs ?? SOURCE_READ_MS,
        input.signal,
      );
      const result = await prepareOfficeImport({
        runtime: this.dependencies.runtime,
        modality: input.modality,
        filename: file.filename,
        mimeType: expectedMimeType,
        bytes,
        signal: input.signal,
        prepare: this.prepareOffice,
      });
      return { sourceBytes: bytes, prepared: result };
    });
    const retainedSource = await this.dependencies.sourceObjects.write({
      chunks: byteChunks(sourceBytes),
      contentType: expectedMimeType,
      maxBytes: EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES,
      expectedByteSize: prepared.source.byteSize,
      expectedContentHash: prepared.source.contentHash,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const retainedSnapshot = await this.dependencies.snapshotObjects.write({
      chunks: byteChunks(prepared.snapshot.bytes),
      contentType: SNAPSHOT_MIME,
      maxBytes: MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES,
      expectedByteSize: prepared.snapshot.byteSize,
      expectedContentHash: prepared.snapshot.contentHash,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const common = {
      modality: prepared.snapshot.modality,
      blobReference: retainedSnapshot.opaqueReference,
      byteSize: prepared.snapshot.byteSize,
      contentHash: editableArtifactContentHash(prepared.snapshot.contentHash),
      mimeType: SNAPSHOT_MIME,
      coveredHeadSequence: 0 as const,
      stateHash: editableArtifactStateHash(prepared.snapshot.stateHash),
      modelSchemaVersion: prepared.snapshot.modelSchemaVersion,
      kernelVersion: prepared.snapshot.kernelVersion,
    };
    return Object.freeze({
      sourcePrivate: file.scope === "personal",
      originalImport: Object.freeze({
        fileId: file.id,
        blobReference: retainedSource.opaqueReference,
        byteSize: prepared.source.byteSize,
        contentHash: editableArtifactContentHash(prepared.source.contentHash),
        mimeType: expectedMimeType,
        ...(prepared.leftOut ? { leftOut: prepared.leftOut } : {}),
        ...(prepared.formulaValues ? { formulaValues: prepared.formulaValues } : {}),
      }),
      snapshot:
        prepared.snapshot.modality === "spreadsheet"
          ? Object.freeze({
              ...common,
              modality: "spreadsheet" as const,
              coveredCausalFrontier: editableArtifactCausalFrontier(
                prepared.snapshot.coveredCausalFrontier.map((entry) => ({
                  replicaId: editableArtifactReplicaId(entry.replicaId),
                  counter: entry.counter,
                })),
              ),
              operationProtocolVersion: prepared.snapshot.operationProtocolVersion,
              crdtStateVersion: prepared.snapshot.crdtStateVersion,
            })
          : Object.freeze({
              ...common,
              modality: prepared.snapshot.modality,
              nativeRevision: prepared.snapshot.nativeRevision,
            }),
    });
  }

  private async inTurn<Result>(
    input: Parameters<EditableArtifactOfficeImportPort["prepare"]>[0],
    task: () => Promise<Result>,
  ): Promise<Result> {
    const { turns = apiFileTurns, wait = API_IMPORT_WAIT } = this.dependencies;
    try {
      return await turns.run(input.scope.workspaceId, { signal: input.signal, wait }, task);
    } catch (error) {
      if (!(error instanceof BusyError)) throw error;
      throw new EditableArtifactOfficeImportError(
        "busy",
        "Other files are being imported right now. Try again in a moment.",
      );
    }
  }
}

async function prepareOfficeImport(input: {
  runtime: VerifiedNativeArtifactRuntimeBinding;
  modality: EditableArtifactModality;
  filename: string;
  mimeType: ArtifactOfficeMimeType;
  bytes: Uint8Array;
  signal: AbortSignal | undefined;
  prepare: PrepareOfficeImport;
}) {
  try {
    return await input.prepare({
      facade: input.runtime.facade,
      modality: input.modality,
      filename: input.filename,
      mimeType: input.mimeType,
      bytes: input.bytes,
      expectedRuntimeTarget: input.runtime.location.target,
      expectedKernelVersion: input.runtime.runtime.buildIdentity,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (error instanceof ArtifactOfficeSourceUnsupportedError) {
      throw new EditableArtifactOfficeImportError(
        "unsupported_content",
        officeRefusalReason(error.cause),
      );
    }
    if (error instanceof IsolatedProcessLimitError) {
      throw new EditableArtifactOfficeImportError(
        "unsupported_content",
        "The file is too large or complex. Split it into smaller files.",
      );
    }
    throwIfAborted(input.signal);
    logFailure("the import failed", error);
    throw new EditableArtifactOfficeImportError(
      "interrupted",
      "The import stopped unexpectedly. Try again.",
    );
  }
}

/** For the operator only: the error's text can name internal paths and addresses. */
function logFailure(what: string, error: unknown): void {
  console.error(`[office-import] ${what}`, {
    ...errorCauseAttributes(error),
    message: errorCauseMessage(error),
  });
}

/**
 * Settles when the request is cancelled or the time is up, even if storage
 * never answers: the read holds a turn that other imports wait for.
 */
async function readInTime<Result>(
  read: (signal: AbortSignal) => Promise<Result>,
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<Result> {
  throwIfAborted(signal);
  const stop = new AbortController();
  const stopped = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
  });
  const cancel = () => stop.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    logFailure("the file could not be read", new Error(`No answer in ${milliseconds} ms`));
    stop.abort(
      new EditableArtifactOfficeImportError(
        "interrupted",
        "The file could not be read in time. Try again.",
      ),
    );
  }, milliseconds);
  try {
    return await Promise.race([read(stop.signal), stopped]);
  } catch (error) {
    if (error instanceof EditableArtifactOfficeImportError) throw error;
    throwIfAborted(signal);
    logFailure("the file could not be read", error);
    throw new EditableArtifactOfficeImportError(
      "interrupted",
      "The file could not be read. Try again.",
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

// The importers' own refusals. They are matched by name because the production
// facade is a separate bundle with its own copies of these classes.
const OFFICE_REFUSAL_ERROR_NAMES = new Set([
  "ArtifactLimitError",
  "DocxImportError",
  "PresentationSecurityError",
  "SpreadsheetSecurityError",
  "UnsupportedArtifactFeatureError",
  "UnsupportedPresentationFeatureError",
]);
const MAX_OFFICE_REFUSAL_REASON_CHARACTERS = 300;

/**
 * A refusal can quote names from the file, so it is kept to one short printable
 * line. It is plain text from outside: never render it as markup.
 */
function officeRefusalReason(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || !OFFICE_REFUSAL_ERROR_NAMES.has(cause.name)) return undefined;
  const characters = Array.from(
    cause.message
      .slice(0, 4 * MAX_OFFICE_REFUSAL_REASON_CHARACTERS)
      .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\s]+/gu, " ")
      .trim(),
  );
  if (characters.length === 0) return undefined;
  return characters.length > MAX_OFFICE_REFUSAL_REASON_CHARACTERS
    ? `${characters.slice(0, MAX_OFFICE_REFUSAL_REASON_CHARACTERS - 1).join("")}…`
    : characters.join("");
}

function officeMimeType(modality: EditableArtifactModality): ArtifactOfficeMimeType {
  if (modality === "spreadsheet") {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (modality === "document") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
}

function officeFilenameMatches(filename: string, modality: EditableArtifactModality): boolean {
  const extension =
    modality === "spreadsheet" ? ".xlsx" : modality === "document" ? ".docx" : ".pptx";
  return filename.toLowerCase().endsWith(extension);
}

async function readVerifiedWorkspaceFile(
  storage: ObjectStorage,
  file: NonNullable<Awaited<ReturnType<typeof getFilesForSubject>>>[number],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  const before = await retryWhileMissing(async () => {
    try {
      return await storage.headFile(file);
    } catch (error) {
      if (typeof storage.fileExists === "function" && !(await storage.fileExists(file))) {
        return null;
      }
      throw error;
    }
  });
  if (!before) {
    throw new EditableArtifactOfficeImportError("source_changed");
  }
  if (
    before.ContentLength !== file.sizeBytes ||
    before.ContentType !== file.contentType ||
    // An upload that declared no checksum has none in storage. The bytes read
    // below are checked against the file's own checksum either way.
    (before.Metadata?.sha256 !== undefined && before.Metadata.sha256 !== file.sha256) ||
    typeof before.VersionToken !== "string" ||
    before.VersionToken.length < 1
  ) {
    throw new EditableArtifactOfficeImportError("source_changed");
  }
  const bytes = new Uint8Array(file.sizeBytes);
  const digest = createHash("sha256");
  for (let start = 0; start < file.sizeBytes; start += MAX_BOUNDED_OBJECT_CHUNK_BYTES) {
    throwIfAborted(signal);
    const end = Math.min(file.sizeBytes, start + MAX_BOUNDED_OBJECT_CHUNK_BYTES) - 1;
    const chunk = await retryWhileMissing(async () => storage.getFileRange(file, { start, end }));
    if (!chunk || chunk.byteLength !== end - start + 1) {
      throw new EditableArtifactOfficeImportError("source_changed");
    }
    bytes.set(chunk, start);
    digest.update(chunk);
  }
  const after = await retryWhileMissing(async () => {
    try {
      return await storage.headFile(file);
    } catch (error) {
      if (typeof storage.fileExists === "function" && !(await storage.fileExists(file))) {
        return null;
      }
      throw error;
    }
  });
  if (!after) {
    throw new EditableArtifactOfficeImportError("source_changed");
  }
  const sha256 = digest.digest("hex");
  if (
    after.ContentLength !== before.ContentLength ||
    after.ContentType !== before.ContentType ||
    after.Metadata?.sha256 !== before.Metadata?.sha256 ||
    after.VersionToken !== before.VersionToken ||
    sha256 !== file.sha256
  ) {
    throw new EditableArtifactOfficeImportError("source_changed");
  }
  return bytes;
}

export async function editableArtifactFileAuthoritySubjectId(
  db: Database,
  scope: EditableArtifactScope,
  actor: EditableArtifactActor,
): Promise<string | null> {
  if (actor.kind !== "agent") return actor.subjectId;
  const authorization = await requireLiveAgentAttemptAuthorization(
    db,
    {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      subjectId: actor.subjectId,
      permissions: [],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: actor.sessionId,
        turnId: actor.turnId,
        attemptId: actor.attemptId,
        executionGeneration: actor.generation,
      },
    },
    actor.sessionId,
  );
  return authorization.initiatingHumanSubjectId;
}

async function* byteChunks(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_BOUNDED_OBJECT_CHUNK_BYTES) {
    yield bytes.subarray(offset, offset + MAX_BOUNDED_OBJECT_CHUNK_BYTES);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Artifact import aborted");
}
