import type {
  ArtifactCatalogItem,
  ChatClient,
  OpenGeniClient,
  RetainedArtifactReference,
} from "@opengeni/sdk";
import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Alert, Platform, Share } from "react-native";
import { newReplicaId } from "@/artifact-library";
import { exportEditableArtifact, type ExportClient } from "@/artifact-export";
import { downloadFilename, downloadFormat, isEditableKind } from "@/artifacts";
import { onForgetArtifactPreviews } from "@/site-preview-store";

/*
 * Download in the web's format: a Site's page as HTML, an image or file as
 * itself, a spreadsheet as XLSX (the web's exporter). iOS offers the share
 * sheet (Save to Files and the rest); Android asks for a folder to save into.
 * Each download gets its own folder in the app's cache, removed once handed
 * over; sign-out empties the downloads folder too.
 */

export type DownloadClient = Pick<
  ChatClient<OpenGeniClient>,
  "getWorkspaceArtifactHtml" | "createRetainedArtifactDownloadUrl"
> &
  ExportClient;

const MIME_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/json": "json",
  "video/mp4": "mp4",
};

function extensionOf(name: string | undefined, file: RetainedArtifactReference): string {
  return (
    (name ?? "").match(/\.([A-Za-z0-9]{1,8})$/u)?.[1] ??
    MIME_EXTENSION[file.contentType.split(";")[0]!.trim().toLowerCase()] ??
    ""
  );
}

const downloadFolder = () => new Directory(Paths.cache, "opengeni-downloads");

onForgetArtifactPreviews(() => {
  try {
    const folder = downloadFolder();
    if (folder.exists) folder.delete();
  } catch {
    // Best effort: the system clears its cache folder too.
  }
});

/**
 * Write the file into a cache folder of its own (so a cancelled download still
 * finishing never touches the next one's file) and hand it to the system,
 * unless the download was cancelled meanwhile. The folder is removed after,
 * whether the hand-over happened or the write failed.
 */
async function hand(
  name: string,
  mimeType: string,
  signal: AbortSignal | undefined,
  write: (file: File) => File | Promise<File>,
): Promise<void> {
  const folder = new Directory(downloadFolder(), Crypto.randomUUID());
  try {
    folder.create({ intermediates: true, idempotent: true });
    const file = await write(new File(folder, name));
    if (signal?.aborted) return;
    await handOver(file, mimeType);
  } finally {
    try {
      if (folder.exists) folder.delete();
    } catch {
      // Best effort: the cache folder is emptied on sign-out.
    }
  }
}

async function handOver(file: File, mimeType: string): Promise<void> {
  if (Platform.OS === "ios") {
    await Share.share({ url: file.uri });
    return;
  }
  let target: Directory;
  try {
    target = await Directory.pickDirectoryAsync();
  } catch {
    // The person closed the folder picker: nothing to save, nothing went wrong.
    return;
  }
  const saved = target.createFile(file.name, mimeType);
  saved.write(await file.bytes());
  Alert.alert("Saved", file.name);
}

/**
 * Download an artifact and hand it to the system. Throws with words to show.
 * Aborting `signal` (the screen closed, the account changed) stops it without
 * a share sheet or folder picker appearing later.
 */
export async function downloadArtifact(
  client: DownloadClient,
  workspaceId: string,
  item: Pick<
    ArtifactCatalogItem,
    "kind" | "id" | "title" | "versionId" | "file" | "filename" | "exportFormats"
  >,
  signal?: AbortSignal,
): Promise<void> {
  const format = downloadFormat(item);
  if (format === "html") {
    const html = await client.getWorkspaceArtifactHtml(workspaceId, item.id, {
      versionId: item.versionId!,
    });
    await hand(downloadFilename(item.title, "html"), "text/html", signal, (file) => {
      file.write(html);
      return file;
    });
    return;
  }
  if (format && isEditableKind(item.kind)) {
    const exported = await exportEditableArtifact(
      client,
      workspaceId,
      { id: item.id, kind: item.kind },
      { replicaId: newReplicaId(), newKey: () => Crypto.randomUUID() },
      signal,
    );
    await hand(
      downloadFilename(item.title, exported.extension),
      exported.mimeType,
      signal,
      (file) => {
        file.write(exported.bytes);
        return file;
      },
    );
    return;
  }
  if (format === "original" && item.file) {
    const link = await client.createRetainedArtifactDownloadUrl(workspaceId, item.file);
    const name = downloadFilename(
      item.filename ?? item.title,
      extensionOf(item.filename ?? undefined, item.file),
    );
    await hand(name, item.file.contentType || "application/octet-stream", signal, (file) =>
      File.downloadFileAsync(link.url, file, { idempotent: true }),
    );
    return;
  }
  throw new Error("This artifact can't be downloaded.");
}
