import {
  completeKnowledgeFilePreparation,
  inspectKnowledgeFilePreparation,
  type KnowledgeContext,
} from "@opengeni/db";
import type { ApiRouteDeps } from "../dependencies";
import {
  KnowledgeFileRefusedError,
  KnowledgeFileRetryableError,
  parserRefusal,
} from "./knowledge-file-errors";
import {
  knowledgeFileReader,
  loadKnowledgeFile,
  readKnowledgeFileInWorker,
} from "./knowledge-file-reads";

type KnowledgeFileDeps = Pick<ApiRouteDeps, "db" | "objectStorage" | "getDocumentServices"> &
  Partial<Pick<ApiRouteDeps, "workflowClient">>;

/** Existing original -> one source revision, through the ordinary task policy. */
export async function prepareKnowledgeFile(
  deps: KnowledgeFileDeps,
  context: KnowledgeContext,
  fileId: string,
  purpose: "evidence" | "reference" = "evidence",
  options: { waitMs?: number } = {},
) {
  const inspected = await inspectKnowledgeFilePreparation(deps.db, context, fileId);
  if (inspected.status !== "prepare") return inspected;
  const { file } = inspected;
  const { objectStorage } = deps;
  if (!objectStorage) throw new Error("File storage is unavailable");
  // A screenshot/diagram can support a visual finding without containing text.
  // Keep its exact original; OCR is neither required evidence nor the finding.
  const parser =
    purpose === "evidence" && file.contentType.startsWith("image/")
      ? null
      : deps.getDocumentServices().parser;
  const save = async (sourceVersion: string, content: string) =>
    await completeKnowledgeFilePreparation(deps.db, context, {
      fileId,
      title: file.filename,
      sourceVersion,
      content,
      purpose,
    });
  if (parser?.readsHere?.(file) === false) {
    const reader = knowledgeFileReader(
      objectStorage,
      deps.workflowClient,
      context.workspaceId,
      file,
    );
    if (!reader) throw new KnowledgeFileRefusedError("knowledge_file_not_read_here");
    try {
      const read = await readKnowledgeFileInWorker(
        reader,
        context.workspaceId,
        file,
        async () =>
          (await inspectKnowledgeFilePreparation(deps.db, context, fileId)).status !== "prepare",
        options.waitMs,
      );
      const saved = await save(read.sourceVersion, read.text);
      await read.discard();
      return saved;
    } catch (error) {
      if (
        !(error instanceof KnowledgeFileRetryableError) ||
        error.code !== "knowledge_file_interrupted"
      )
        throw error;
      // The read is gone when another request has just saved its text.
      const now = await inspectKnowledgeFilePreparation(deps.db, context, fileId);
      if (now.status !== "prepare") return now;
      throw error;
    }
  }
  const read = async () => {
    const { bytes, sourceVersion } = await loadKnowledgeFile(objectStorage, file);
    return { sourceVersion, text: parser ? (await parser.parse(bytes, file)).text : "" };
  };
  // The file is downloaded only once the parser has a place for it.
  const { sourceVersion, text } = await (parser?.turn?.(file, {}, read) ?? read()).catch(
    (error: unknown) => {
      throw parserRefusal(error) ?? error;
    },
  );
  if (parser && !text.trim()) throw new KnowledgeFileRefusedError("knowledge_file_no_text");
  return await save(sourceVersion, text);
}
