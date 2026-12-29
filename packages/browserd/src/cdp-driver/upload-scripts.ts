import { BROWSER_DEFAULT_WAIT_MS } from "@opengeni/contracts";
import { extname } from "node:path";

/** The request deadline that carries an action is derived from this bound and
 * the other declared waits (see browserActionDeadlineMs). */
export const DEFAULT_ACTION_TIMEOUT_MS = BROWSER_DEFAULT_WAIT_MS;

// Attached Chrome without file access receives upload bytes over its
// extension's native messaging channel, which Chrome limits to 1 MB per
// message: 384 KiB per chunk is 512 KiB of base64 plus the command around it.
// There is no total limit; the page keeps decoded bytes in Blobs, which Chrome
// moves out of the renderer (and to disk when large).
export const ATTACHED_TRANSFER_CHUNK_BYTES = 384 * 1024;

// Chunks in flight at once, so the transfer is not paced by round trips.
export const ATTACHED_TRANSFER_CHUNKS_IN_FLIGHT = 8;

export const TRANSFER_UPLOAD_BUFFER_FUNCTION = `function () {
  return { files: [] };
}`;

// Decodes each chunk as it arrives into one reused scratch buffer and copies
// the buffer into a Blob whenever it fills, so page memory holds neither the
// base64 text nor a growing set of byte arrays, however large the file is.
// Chunks normally arrive in order; one that arrives early waits as text.
export const TRANSFER_UPLOAD_CHUNK_FUNCTION = `function (index, seq, data) {
  const SCRATCH_BYTES = 8 * 1024 * 1024;
  const file = this.files[index] || (this.files[index] = {
    next: 0, waiting: new Map(), blobs: [], scratch: null, filled: 0, size: 0
  });
  const flush = () => {
    if (file.filled === 0) return;
    file.blobs.push(new Blob([file.scratch.subarray(0, file.filled)]));
    file.filled = 0;
  };
  const append = (text) => {
    // 512 KiB of base64 never decodes to more than 384 KiB.
    const most = Math.ceil(text.length / 4) * 3;
    if (!file.scratch) file.scratch = new Uint8Array(SCRATCH_BYTES);
    if (file.filled + most > SCRATCH_BYTES) flush();
    let written;
    if (typeof file.scratch.setFromBase64 === 'function') {
      written = file.scratch.subarray(file.filled).setFromBase64(text).written;
    } else {
      const binary = atob(text);
      for (let i = 0; i < binary.length; i += 1) file.scratch[file.filled + i] = binary.charCodeAt(i);
      written = binary.length;
    }
    file.filled += written;
    file.size += written;
  };
  file.waiting.set(seq, data);
  while (file.waiting.has(file.next)) {
    const text = file.waiting.get(file.next);
    file.waiting.delete(file.next);
    file.next += 1;
    append(text);
  }
}`;

// Chrome keeps a page's Blob bytes in its blob storage, which on 64-bit
// desktop holds at most 2 GiB in memory plus a tenth of the profile's disk
// (half on ChromeOS); beyond that the Blob is still created but cannot be
// read. So read a slice at the start, middle and end of every file before
// handing the files to the page, and select nothing when one cannot be read.
export const TRANSFER_UPLOAD_FILES_FUNCTION = `async function (buffer, files) {
  if (!(this instanceof HTMLInputElement) || this.type !== 'file' || this.disabled) {
    return 'not_file_input';
  }
  const transfer = new DataTransfer();
  const built = [];
  for (const [index, file] of files.entries()) {
    const received = buffer.files[index] ||
      { waiting: new Map(), blobs: [], scratch: null, filled: 0, size: 0 };
    if (received.waiting.size > 0 || received.size !== file.size) return 'incomplete';
    if (received.filled > 0) {
      received.blobs.push(new Blob([received.scratch.subarray(0, received.filled)]));
      received.filled = 0;
    }
    received.scratch = null;
    built.push(new File(received.blobs, file.name, {
      type: file.type, lastModified: file.lastModified
    }));
  }
  buffer.files = [];
  const SAMPLE_BYTES = 4096;
  for (const file of built) {
    if (file.size === 0) continue;
    const middle = Math.floor(file.size / 2);
    for (const start of [0, middle, Math.max(0, file.size - SAMPLE_BYTES)]) {
      const end = Math.min(file.size, start + SAMPLE_BYTES);
      try {
        const read = await file.slice(start, end).arrayBuffer();
        if (read.byteLength !== end - start) return 'unreadable';
      } catch {
        return 'unreadable';
      }
    }
  }
  if (!this.isConnected || this.disabled) return 'not_file_input';
  for (const file of built) transfer.items.add(file);
  this.files = transfer.files;
  // What the page then does with them shows on the page, as with files a
  // person picks: a change handler may read them and clear the input (so the
  // same file can be picked again), or turn a file away.
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return 'selected';
}`;

// Chrome derives an uploaded file's type from its extension; mirror the
// common ones so pages that check File.type accept the transferred file.
const UPLOAD_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".zip": "application/zip",
};

export function uploadMediaType(path: string): string {
  return UPLOAD_MEDIA_TYPES[extname(path).toLowerCase()] ?? "";
}
