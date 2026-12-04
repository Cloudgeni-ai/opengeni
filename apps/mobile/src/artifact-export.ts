import {
  exportEditableArtifact as exportOfficeFile,
  type ChatClient,
  type EditableArtifactExportClient,
  type OpenGeniClient,
} from "@opengeni/sdk";
import type { EditableKind } from "@/artifacts";

/*
 * A document, spreadsheet or presentation as the web's Download makes it (the
 * SDK's shared export): DOCX, XLSX or PPTX from a pinned version of the saved
 * head. Kept free of React Native and Expo so it is tested directly.
 */

export type ExportClient = EditableArtifactExportClient &
  Pick<ChatClient<OpenGeniClient>, "getEditableArtifact">;

export type ExportedFile = { bytes: Uint8Array; mimeType: string; extension: string };

export async function exportEditableArtifact(
  client: ExportClient,
  workspaceId: string,
  item: { id: string; kind: EditableKind },
  ids: { replicaId: string; newKey: () => string },
  signal?: AbortSignal,
): Promise<ExportedFile> {
  const { replicaId } = ids;
  // Joining as a replica makes the server's saved head the one exported.
  await client.getEditableArtifact(workspaceId, item.id, { replicaId, signal });
  const file = await exportOfficeFile(
    client,
    workspaceId,
    { artifactId: item.id, modality: item.kind, replicaId },
    { signal, newKey: ids.newKey },
  );
  return { bytes: new Uint8Array(file.bytes), mimeType: file.mimeType, extension: file.format };
}
