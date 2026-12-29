/* ----------------------------------------------------------------------------
   Pictures from the server, kept on the phone while the app runs. A signed
   link lasts minutes and React Native soon lets go of a picture it has drawn,
   so what a thumbnail shows is one file here, which the full-screen viewer
   and Share use too. Links are only for fetching that file.
   -------------------------------------------------------------------------- */
import {
  readStoredFilePreviewUrl,
  type StoredFilePreview,
  type StoredFileSource,
} from "@opengeni/react/session";
import { Directory, File, Paths } from "expo-file-system";
import { useCallback, useEffect, useState } from "react";
import type { NativeViewerImage } from "./image-viewer";

const FOLDER = "opengeni-pictures";
/** Copies under their own names, for the share sheet. */
export const SHARED_FOLDER = "opengeni-share";
/** Beyond this the copies used longest ago go; those pictures are then fetched again. */
const KEPT_BYTES = 200 * 1024 * 1024;

const kept = new Map<string, { file: File; bytes: number }>();
const fetching = new Map<string, Promise<string>>();
/** Pictures open in full screen, which keep their copies. */
const held = new Map<string, number>();
let folder: Directory | null = null;
let generation = 0;
let nextFile = 0;

const clientNumbers = new WeakMap<object, number>();
let nextClient = 0;

/** What a picture is kept under: its file, for this client, so no account meets another's. */
export function pictureId(client: object, workspaceId: string, file: string): string {
  let number = clientNumbers.get(client);
  if (number === undefined) {
    number = ++nextClient;
    clientNumbers.set(client, number);
  }
  return `${number}/${workspaceId}/${file}`;
}

/** This run's folder. What an earlier run left is deleted first. */
function openFolder(): Directory {
  if (folder) return folder;
  const opened = new Directory(Paths.cache, FOLDER);
  if (opened.exists) opened.delete();
  opened.create({ intermediates: true, idempotent: true });
  folder = opened;
  return opened;
}

function deleteQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // The system clears its cache folder too.
  }
}

/** The extension in a file name or an address, for the share sheet and Android's decoder. */
export function pictureExtension(name: string | undefined, url: string): string {
  const pattern = /\.([A-Za-z0-9]{2,5})$/u;
  const found = name?.match(pattern)?.[1] ?? url.split(/[?#]/u)[0]?.match(pattern)?.[1];
  return found?.toLowerCase() ?? "jpg";
}

const onServer = (url: string): boolean => /^https?:/iu.test(url);

/** The copy on the phone, when there is one. */
export function keptPicture(id: string): string | null {
  return kept.get(id)?.file.uri ?? null;
}

/** Let go of a copy that can't be drawn. */
export function dropPicture(id: string): void {
  const copy = kept.get(id);
  if (!copy) return;
  kept.delete(id);
  deleteQuietly(copy.file);
}

/** Keep a picture's copy while it is open. Returns what lets go of it. */
export function holdPicture(id: string): () => void {
  held.set(id, (held.get(id) ?? 0) + 1);
  return () => {
    const left = (held.get(id) ?? 1) - 1;
    if (left > 0) held.set(id, left);
    else held.delete(id);
  };
}

/**
 * Forget every picture, also what an earlier run left: at sign-out, so nothing
 * of an account stays, and when the app starts.
 */
export function forgetPictures(): void {
  generation += 1;
  kept.clear();
  fetching.clear();
  folder = null;
  for (const name of [FOLDER, SHARED_FOLDER]) {
    try {
      const left = new Directory(Paths.cache, name);
      if (left.exists) left.delete();
    } catch {
      // The next start deletes what is left.
    }
  }
}

const signedOut = () => new Error("The account signed out.");

/** Fetch a picture once and keep it. An address already on the phone is used as it is. */
export function keepPicture(id: string, url: string): Promise<string> {
  if (!onServer(url)) return Promise.resolve(keptPicture(id) ?? url);
  return keep(id, pictureExtension(undefined, url), (target) =>
    File.downloadFileAsync(url, target, { idempotent: true }),
  );
}

/** The same for a picture that has no link, only bytes the client reads. */
export function keepPictureBytes(
  id: string,
  contentType: string,
  read: () => Promise<Uint8Array>,
): Promise<string> {
  const extension = contentType === "image/jpeg" ? "jpg" : contentType.replace(/^image\//u, "");
  return keep(id, extension, async (target) => {
    const bytes = await read();
    // A write that was started before a sign-out must not bring its file back.
    if (!folder || !target.uri.startsWith(folder.uri)) throw signedOut();
    target.write(bytes);
    return target;
  });
}

function keep(
  id: string,
  extension: string,
  write: (target: File) => Promise<File>,
): Promise<string> {
  const have = keptPicture(id);
  if (have) return Promise.resolve(have);
  const running = fetching.get(id);
  if (running) return running;
  const started = generation;
  const fetched = (async () => {
    const target = new File(openFolder(), `${++nextFile}.${extension}`);
    try {
      const file = await write(target);
      if (started !== generation) throw signedOut();
      kept.set(id, { file, bytes: file.size });
      let bytes = 0;
      for (const copy of kept.values()) bytes += copy.bytes;
      for (const [oldest, copy] of kept) {
        if (bytes <= KEPT_BYTES) break;
        if (oldest === id || held.has(oldest)) continue;
        bytes -= copy.bytes;
        dropPicture(oldest);
      }
      return file.uri;
    } catch (error) {
      deleteQuietly(target);
      throw error;
    }
  })();
  fetching.set(id, fetched);
  const done = () => {
    if (fetching.get(id) === fetched) fetching.delete(id);
  };
  fetched.then(done, done);
  return fetched;
}

/**
 * An address the picture can be drawn or shared from now: the copy on the
 * phone, or a new one. A link that no longer works is replaced by a fresh one
 * once. `again` starts over after a copy that couldn't be drawn.
 */
export async function loadPicture(
  image: NativeViewerImage,
  options: { again?: boolean } = {},
): Promise<string> {
  const { id, link } = image;
  if (!id || !link) return image.url;
  if (options.again) dropPicture(id);
  const have = kept.get(id);
  if (have) {
    // Used now, so the last to go.
    kept.delete(id);
    kept.set(id, have);
    return have.file.uri;
  }
  const started = generation;
  const fetchFrom = async (refresh: boolean) => {
    const url = await link({ refresh });
    if (started !== generation) throw signedOut();
    return await keepPicture(id, url);
  };
  try {
    return await fetchFrom(false);
  } catch (error) {
    if (started !== generation) throw error;
    return await fetchFrom(true);
  }
}

/** A file stored on the server, for the full-screen viewer. */
export function storedPicture(
  source: StoredFileSource,
  fileId: string,
  about: { alt: string; filename?: string | undefined },
): NativeViewerImage {
  return {
    ...about,
    url: "",
    id: pictureId(source.client, source.workspaceId, fileId),
    link: (options) => readStoredFilePreviewUrl(source, fileId, options),
  };
}

/**
 * What a thumbnail draws: the copy on the phone, fetched from `link` the first
 * time. When a copy can't be made or drawn, the link itself is drawn and its
 * errors go to `onError`.
 */
export function useKeptPicture(
  id: string,
  link: string | undefined,
  onError?: () => void,
): Pick<StoredFilePreview, "url" | "onError"> {
  const local = link !== undefined && !onServer(link);
  const [direct, setDirect] = useState<{ id: string; link: string } | null>(null);
  const [, fetched] = useState(0);
  const copy = local ? null : keptPicture(id);
  const drawsLink = local || (direct !== null && direct.id === id && direct.link === link);
  useEffect(() => {
    if (!link || copy || drawsLink) return;
    let active = true;
    keepPicture(id, link).then(
      () => active && fetched((count) => count + 1),
      () => active && setDirect({ id, link }),
    );
    return () => {
      active = false;
    };
  }, [copy, drawsLink, id, link]);
  const failed = useCallback(() => {
    if (copy) {
      dropPicture(id);
      if (link) setDirect({ id, link });
      else onError?.();
    } else onError?.();
  }, [copy, id, link, onError]);
  return { url: copy ?? (drawsLink ? link : undefined), onError: failed };
}
