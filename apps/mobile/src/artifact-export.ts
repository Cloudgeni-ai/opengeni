import type { ChatClient, OpenGeniClient } from "@opengeni/sdk";
import { OFFICE_FORMAT, type EditableKind } from "@/artifacts";

/*
 * A document, spreadsheet or presentation exported as the web's Download
 * does (apps/web editable-artifact-download): pin the saved head as a version,
 * have the server turn it into DOCX, XLSX or PPTX, wait for that, then fetch
 * the file. Kept free of React Native and Expo so it is tested directly.
 */

export type ExportClient = Pick<
  ChatClient<OpenGeniClient>,
  | "getEditableArtifact"
  | "pinEditableArtifactVersion"
  | "createEditableArtifactMaterialization"
  | "getEditableArtifactMaterialization"
  | "downloadEditableArtifactMaterialization"
>;

const OFFICE_EXPORT = {
  document: {
    label: "DOCX",
    noun: "document",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  spreadsheet: {
    label: "XLSX",
    noun: "workbook",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  presentation: {
    label: "PPTX",
    noun: "presentation",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
} as const satisfies Record<EditableKind, { label: string; noun: string; mimeType: string }>;

export const EXPORT_DEADLINE_MS = 120_000;
const POLL_INTERVAL_MS = 1_000;

export type ExportedFile = { bytes: Uint8Array; mimeType: string; extension: string };

export async function exportEditableArtifact(
  client: ExportClient,
  workspaceId: string,
  item: { id: string; kind: EditableKind },
  ids: { replicaId: string; newKey: () => string },
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => number = Date.now,
): Promise<ExportedFile> {
  const format = OFFICE_FORMAT[item.kind];
  const target = OFFICE_EXPORT[item.kind];
  const { replicaId } = ids;
  // Joining as a replica makes the server's saved head the one exported.
  await client.getEditableArtifact(workspaceId, item.id, { replicaId });
  const version = await client.pinEditableArtifactVersion(workspaceId, item.id, {
    replicaId,
    idempotencyKey: ids.newKey(),
    name: `${target.label} download`,
  });
  let job = await client.createEditableArtifactMaterialization(workspaceId, item.id, {
    replicaId,
    idempotencyKey: ids.newKey(),
    versionId: version.id,
    format,
  });
  const deadline = now() + EXPORT_DEADLINE_MS;
  while (job.state === "pending" || job.state === "running") {
    if (now() >= deadline) throw new Error("Export is taking too long. Try again.");
    await wait(POLL_INTERVAL_MS);
    job = await client.getEditableArtifactMaterialization(workspaceId, item.id, job.id, {
      replicaId,
    });
  }
  if (job.state !== "succeeded" || !job.result)
    throw new Error(`Couldn't export this ${target.noun}.`);
  const response = await client.downloadEditableArtifactMaterialization(
    workspaceId,
    item.id,
    job.id,
    { replicaId },
  );
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    mimeType: job.result.mimeType || target.mimeType,
    extension: format,
  };
}
