import type { OpenGeniClient } from "./artifact-client";
import type { EditableArtifactMaterializationFormat } from "./editable-artifact-resources";
import type { EditableArtifactModality } from "./editable-artifacts/types";

/**
 * The Office file each kind of editable artifact exports as: DOCX, XLSX or
 * PPTX. A deployment may not serve every entry; the artifact's
 * `exportFormats` (when present) lists what it serves, and it refuses the
 * others with `unsupported_format`.
 */
export const EDITABLE_ARTIFACT_OFFICE_FORMAT = {
  document: {
    format: "docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  spreadsheet: {
    format: "xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  presentation: {
    format: "pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
} as const satisfies Record<
  EditableArtifactModality,
  { format: EditableArtifactMaterializationFormat; mimeType: string }
>;

/* The words for the pinned version's name and a failure. */
const EXPORT_WORDS: Record<EditableArtifactModality, { label: string; noun: string }> = {
  document: { label: "DOCX", noun: "document" },
  spreadsheet: { label: "XLSX", noun: "workbook" },
  presentation: { label: "PPTX", noun: "presentation" },
};

export type EditableArtifactExportClient = Pick<
  OpenGeniClient,
  | "pinEditableArtifactVersion"
  | "createEditableArtifactMaterialization"
  | "getEditableArtifactMaterialization"
  | "downloadEditableArtifactMaterialization"
>;

export type EditableArtifactExport = Readonly<{
  bytes: ArrayBuffer;
  mimeType: string;
  /** The file extension, without a dot: `docx`, `xlsx` or `pptx`. */
  format: EditableArtifactMaterializationFormat;
}>;

export type ExportEditableArtifactOptions = Readonly<{
  signal?: AbortSignal | undefined;
  /** A fresh idempotency key per request (default `crypto.randomUUID`). */
  newKey?: (() => string) | undefined;
  /** How long the server may take to make the file (default two minutes). */
  deadlineMs?: number | undefined;
  /** Waits between status checks; tests pass their own. */
  wait?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
}>;

export const EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS = 120_000;
const POLL_INTERVAL_MS = 1_000;

/**
 * Export an editable artifact's saved head as its Office file, the way every
 * Download does: pin the head as a version, have the server make the DOCX,
 * XLSX or PPTX, wait for it, then fetch it. Never the imported file or a
 * client-side projection. `replicaId` is a replica that has joined the
 * artifact. Aborting the signal stops it at the next step.
 */
export async function exportEditableArtifact(
  client: EditableArtifactExportClient,
  workspaceId: string,
  target: Readonly<{ artifactId: string; modality: string; replicaId: string }>,
  options: ExportEditableArtifactOptions = {},
): Promise<EditableArtifactExport> {
  const { signal } = options;
  const newKey = options.newKey ?? (() => crypto.randomUUID());
  const wait = options.wait ?? delay;
  const now = options.now ?? Date.now;
  const modality = target.modality as EditableArtifactModality;
  const office = EDITABLE_ARTIFACT_OFFICE_FORMAT[modality] ?? null;
  const words = EXPORT_WORDS[modality];
  if (!office || !words) throw new Error("This artifact type cannot be downloaded.");
  const { artifactId, replicaId } = target;
  throwIfAborted(signal);
  const version = await client.pinEditableArtifactVersion(
    workspaceId,
    artifactId,
    { replicaId, idempotencyKey: newKey(), name: `${words.label} download` },
    { signal },
  );
  throwIfAborted(signal);
  let job = await client.createEditableArtifactMaterialization(
    workspaceId,
    artifactId,
    { replicaId, idempotencyKey: newKey(), versionId: version.id, format: office.format },
    { signal },
  );
  const deadline = now() + (options.deadlineMs ?? EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS);
  while (job.state === "pending" || job.state === "running") {
    await wait(POLL_INTERVAL_MS, signal);
    throwIfAborted(signal);
    job = await client.getEditableArtifactMaterialization(workspaceId, artifactId, job.id, {
      replicaId,
      signal,
    });
    // Checked after a fresh status, so time spent asleep (a phone in the
    // background) never fails a job that has finished meanwhile.
    if ((job.state === "pending" || job.state === "running") && now() >= deadline)
      throw new Error("Export is taking too long. Try again.");
  }
  if (job.state !== "succeeded" || !job.result)
    throw new Error(`Could not export this ${words.noun}.`);
  const response = await client.downloadEditableArtifactMaterialization(
    workspaceId,
    artifactId,
    job.id,
    { replicaId, signal },
  );
  throwIfAborted(signal);
  const bytes = await response.arrayBuffer();
  throwIfAborted(signal);
  return { bytes, mimeType: job.result.mimeType || office.mimeType, format: office.format };
}

/* React Native's AbortSignal has no throwIfAborted, and may carry no reason. */
function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ?? Object.assign(new Error("The export was cancelled."), { name: "AbortError" })
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
