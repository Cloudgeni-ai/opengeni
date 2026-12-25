import { runKnowledgeFileRead, type KnowledgeFileReadInput } from "@opengeni/core";
import type { DocumentServices } from "@opengeni/documents";
import { withActivityLivenessHeartbeat } from "./activity-liveness";
import { currentActivityContext } from "./streaming";
import type { ControlActivityServices } from "./types";

export function createKnowledgeFileReadActivities(
  services: () => Promise<ControlActivityServices>,
  resolveDocumentServices?: () => Promise<DocumentServices>,
) {
  return {
    readKnowledgeFile: async (input: KnowledgeFileReadInput): Promise<void> => {
      const { objectStorage } = await services();
      if (!objectStorage) throw new Error("object storage is not configured");
      if (!resolveDocumentServices) throw new Error("document services are not configured");
      const { parser } = await resolveDocumentServices();
      const context = currentActivityContext();
      await withActivityLivenessHeartbeat(
        () => ({ fileId: input.fileId }),
        () =>
          runKnowledgeFileRead(objectStorage, parser, input, {
            attempt: context?.info.attempt ?? 1,
            signal: context?.cancellationSignal,
          }),
      );
    },
  };
}
