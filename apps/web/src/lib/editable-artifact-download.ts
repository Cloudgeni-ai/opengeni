import {
  exportEditableArtifact,
  type EditableArtifactMaterializationFormat,
  type OpenGeniClient,
} from "@opengeni/sdk/artifacts";
import type { OpenedEditableArtifact } from "@opengeni/react/artifacts";

/**
 * Export a server-pinned native head as its Office format (DOCX, XLSX, or PPTX)
 * or PDF, never the imported file or a browser projection (the SDK's shared
 * export).
 */
export async function downloadEditableArtifact(
  client: OpenGeniClient,
  workspaceId: string,
  opened: OpenedEditableArtifact,
  format: EditableArtifactMaterializationFormat,
  signal: AbortSignal,
): Promise<Blob> {
  const file = await exportEditableArtifact(
    client,
    workspaceId,
    {
      artifactId: opened.artifact.id,
      modality: opened.artifact.modality,
      replicaId: opened.replicaId,
    },
    { format, signal },
  );
  return new Blob([file.bytes], { type: file.mimeType });
}
