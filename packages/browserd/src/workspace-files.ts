import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BrowserWorkspaceFileAuthority,
  BrowserWorkspaceFileStageRequest,
  BrowserWorkspaceFileStageResponse,
  type BrowserWorkspaceFileAuthority as BrowserWorkspaceFileAuthorityValue,
  type BrowserWorkspaceFileStageRequest as BrowserWorkspaceFileStageRequestValue,
  type BrowserWorkspaceFileStageResponse as BrowserWorkspaceFileStageResponseValue,
  type BrowserWorkspaceFileStagingStatus,
} from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";

const MANIFEST_VERSION = 1;
/** A file download that receives no byte for this long has stalled and
 * fails. There is no limit on how long a moving download takes, nor on how
 * many bytes are staged: only the disk bounds them. */
export const DEFAULT_WORKSPACE_FILE_STALL_TIMEOUT_MS = 2 * 60_000;
/** Staging refuses files the disk could not hold with this much to spare, so
 * a full disk fails the upload clearly instead of the browser beside it. */
const DISK_RESERVE_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 4;
const MANIFEST_FILENAME = "manifest.json";
const MANIFEST_MAX_BYTES = 256 * 1024;
const StableWorkspaceFileSchema = BrowserWorkspaceFileAuthority.omit({ download: true });

type StableWorkspaceFile = Omit<BrowserWorkspaceFileAuthorityValue, "download">;

type StagingManifest = {
  version: typeof MANIFEST_VERSION;
  operationId: string;
  digest: string;
  files: StableWorkspaceFile[];
};

/** One file's bytes being fetched, or fetched: any staging of the same exact
 * file joins it, so asking again (a new upload of the same files after a
 * caller gave up waiting) continues the copy instead of starting over. */
type FileTransfer = {
  /** Where the bytes land; the transfer is forgotten when that staging goes. */
  path: string;
  sizeBytes: number;
  receivedBytes: number;
  settled: boolean;
  done: Promise<string>;
};

/** The page document a staging's files were given to. Its File objects read
 * the staged bytes, so they stay until that document is gone. */
export type StagedUploadDocument = { targetId: string; documentGeneration: string | null };

/** A staging no upload used within this time is discarded: the upload that
 * asked for it gave up before giving the files to a page. */
const UNUSED_STAGING_MS = 60 * 60_000;

type OperationStaging = {
  digest: string;
  totalBytes: number;
  receivedBytes: () => number;
  done: Promise<BrowserWorkspaceFileStageResponseValue>;
  settled: boolean;
};

export type BrowserWorkspaceFileStagerOptions = {
  rootDirectory: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Fail a file download that receives no byte for this long. */
  stallTimeoutMs?: number;
  /** Free bytes on the disk holding `path`; null when unknown. */
  freeDiskBytes?: (path: string) => Promise<number | null>;
};

/** Placement-private, operation-scoped workspace-file materialization.
 * Durable metadata never contains the signed read authority; only verified
 * local bytes and their stable file envelope survive the staging request. */
export class BrowserWorkspaceFileStager {
  readonly rootDirectory: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly stallTimeoutMs: number;
  private readonly freeDiskBytes: (path: string) => Promise<number | null>;
  private readonly operations = new Map<string, OperationStaging>();
  private readonly transfers = new Map<string, FileTransfer>();
  /** Stagings given to a page, by operation. */
  private readonly documents = new Map<string, StagedUploadDocument>();
  /** When each staging this process made finished, until a page receives it. */
  private readonly unused = new Map<string, number>();

  private constructor(options: BrowserWorkspaceFileStagerOptions) {
    this.rootDirectory = resolve(options.rootDirectory);
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.stallTimeoutMs = boundedStallTimeout(
      options.stallTimeoutMs ?? DEFAULT_WORKSPACE_FILE_STALL_TIMEOUT_MS,
    );
    this.freeDiskBytes = options.freeDiskBytes ?? freeDiskBytes;
  }

  static async open(
    options: BrowserWorkspaceFileStagerOptions,
  ): Promise<BrowserWorkspaceFileStager> {
    const stager = new BrowserWorkspaceFileStager(options);
    await mkdir(stager.rootDirectory, { recursive: true, mode: 0o700 });
    await chmod(stager.rootDirectory, 0o700);
    return stager;
  }

  /** Stage the files and wait for them, however long they take to copy. */
  async stage(
    requestInput: BrowserWorkspaceFileStageRequestValue,
  ): Promise<BrowserWorkspaceFileStageResponseValue> {
    const request = BrowserWorkspaceFileStageRequest.parse(requestInput);
    return await this.join(request).done;
  }

  /** Start staging the files, or join the staging of the same operation, and
   * wait at most `waitMs` for it. Large files keep copying after this
   * returns `staging`; asking again reports their progress. */
  async staging(
    requestInput: BrowserWorkspaceFileStageRequestValue,
    waitMs: number,
  ): Promise<BrowserWorkspaceFileStagingStatus> {
    const request = BrowserWorkspaceFileStageRequest.parse(requestInput);
    const operation = this.join(request);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>((settle) => {
      timer = setTimeout(() => settle(null), waitMs);
      timer.unref?.();
    });
    let response: BrowserWorkspaceFileStageResponseValue | null;
    try {
      response = await Promise.race([operation.done, waited]);
    } finally {
      clearTimeout(timer);
    }
    return {
      operationId: request.operationId,
      state: response ? "staged" : "staging",
      receivedBytes: response ? operation.totalBytes : operation.receivedBytes(),
      totalBytes: operation.totalBytes,
      response,
    };
  }

  /** Resolve only bytes previously staged for this exact operation. A missing
   * or corrupted envelope returns no paths so the driver produces a definite
   * pre-side-effect resource_not_found receipt. */
  async resolve(operationId: string, workspaceFileIds: readonly string[]): Promise<string[]> {
    const parsedOperationId =
      BrowserWorkspaceFileStageResponse.shape.operationId.parse(operationId);
    const requested = workspaceFileIds.map((fileId) =>
      BrowserWorkspaceFileAuthority.shape.fileId.parse(fileId),
    );
    const manifest = await this.readManifest(parsedOperationId);
    if (!manifest) return [];
    const byId = new Map(manifest.files.map((file) => [file.fileId, file]));
    const paths: string[] = [];
    for (const fileId of requested) {
      const file = byId.get(fileId);
      if (!file) return [];
      const path = this.filePath(parsedOperationId, file);
      try {
        const metadata = await stat(path);
        if (!metadata.isFile() || metadata.size !== file.sizeBytes) return [];
      } catch {
        return [];
      }
      paths.push(path);
    }
    return paths;
  }

  async discard(operationId: string): Promise<void> {
    const parsedOperationId =
      BrowserWorkspaceFileStageResponse.shape.operationId.parse(operationId);
    await this.operations.get(parsedOperationId)?.done.catch(() => undefined);
    await this.removeOperationDirectory(parsedOperationId);
    this.documents.delete(parsedOperationId);
    this.unused.delete(parsedOperationId);
  }

  /** Remove one operation's staged bytes. A file whose bytes were there is
   * fetched again by a later staging, and counted again when the disk is
   * checked. */
  private async removeOperationDirectory(operationId: string): Promise<void> {
    const directory = this.operationDirectory(operationId);
    await rm(directory, { recursive: true, force: true });
    for (const [key, transfer] of this.transfers) {
      if (transfer.settled && transfer.path.startsWith(`${directory}/`)) {
        this.transfers.delete(key);
      }
    }
  }

  /** Record that an upload gave this staging's files to a page document. */
  given(operationId: string, document: StagedUploadDocument): void {
    const parsedOperationId =
      BrowserWorkspaceFileStageResponse.shape.operationId.parse(operationId);
    this.unused.delete(parsedOperationId);
    this.documents.set(parsedOperationId, document);
  }

  /** Whether any staging waits for its page document to go. */
  get holdsGivenFiles(): boolean {
    return this.documents.size > 0 || this.unused.size > 0;
  }

  /** Discard every staging whose page document is gone: its tab or frame
   * closed or navigated to another document. `targets` are the browser's
   * open tabs now. A tab whose document is unknown keeps its stagings. */
  async sweep(targets: readonly StagedUploadDocument[]): Promise<number> {
    const open = new Map(targets.map((target) => [target.targetId, target]));
    const gone: string[] = [];
    for (const [operationId, document] of this.documents) {
      const target = open.get(document.targetId);
      if (
        !target ||
        (target.documentGeneration !== null &&
          document.documentGeneration !== null &&
          target.documentGeneration !== document.documentGeneration)
      ) {
        gone.push(operationId);
      }
    }
    const now = this.now().valueOf();
    for (const [operationId, stagedAt] of this.unused) {
      if (now - stagedAt >= UNUSED_STAGING_MS && !this.operations.has(operationId)) {
        gone.push(operationId);
      }
    }
    for (const operationId of gone) await this.discard(operationId);
    return gone.length;
  }

  /** Discard every finished staging: the browser closed or restarted, so no
   * page holds their files any more. A staging still copying is kept for the
   * upload waiting for it. */
  async discardAll(): Promise<void> {
    for (const entry of await readdir(this.rootDirectory).catch(() => [] as string[])) {
      const operationId = BrowserWorkspaceFileStageResponse.shape.operationId.safeParse(entry);
      if (operationId.success && this.operations.has(operationId.data)) continue;
      if (operationId.success) await this.removeOperationDirectory(operationId.data);
      else await rm(join(this.rootDirectory, entry), { recursive: true, force: true });
    }
    this.documents.clear();
    this.unused.clear();
  }

  /** The staging of `request`'s operation: the one running, or a new one. */
  private join(request: BrowserWorkspaceFileStageRequestValue): OperationStaging {
    const stableFiles = request.files.map(stableWorkspaceFile);
    const digest = stableDigest(request.operationId, stableFiles);
    const running = this.operations.get(request.operationId);
    if (running) {
      if (running.digest !== digest) {
        throw new InteractionControllerError(
          "operation_conflict",
          "browser upload operation is already bound to different workspace files",
        );
      }
      return running;
    }
    const keys = request.files.map(transferKey);
    const totalBytes = stableFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
    const operation: OperationStaging = {
      digest,
      totalBytes,
      receivedBytes: () =>
        Math.min(
          totalBytes,
          keys.reduce((sum, key) => sum + (this.transfers.get(key)?.receivedBytes ?? 0), 0),
        ),
      done: this.stageOperation(request, stableFiles, digest),
      settled: false,
    };
    this.operations.set(request.operationId, operation);
    const settle = () => {
      operation.settled = true;
      if (this.operations.get(request.operationId) === operation) {
        this.operations.delete(request.operationId);
      }
    };
    operation.done.then(() => {
      if (!this.documents.has(request.operationId)) {
        this.unused.set(request.operationId, this.now().valueOf());
      }
      settle();
    }, settle);
    return operation;
  }

  private async stageOperation(
    request: BrowserWorkspaceFileStageRequestValue,
    stableFiles: StableWorkspaceFile[],
    digest: string,
  ): Promise<BrowserWorkspaceFileStageResponseValue> {
    const existing = await this.readManifest(request.operationId);
    if (existing) {
      if (existing.digest !== digest) {
        throw new InteractionControllerError(
          "operation_conflict",
          "browser upload operation is already bound to different workspace files",
        );
      }
      const resolved = await this.resolve(
        request.operationId,
        request.files.map((file) => file.fileId),
      );
      if (resolved.length === request.files.length) {
        return BrowserWorkspaceFileStageResponse.parse({
          operationId: request.operationId,
          fileIds: request.files.map((file) => file.fileId),
          replayed: true,
        });
      }
    }
    this.assertAuthoritiesFresh(request.files);

    const operationDirectory = this.operationDirectory(request.operationId);
    await this.removeOperationDirectory(request.operationId);
    await this.cleanOrphans();
    await this.assertDiskHolds(request.files);
    await mkdir(operationDirectory, { recursive: true, mode: 0o700 });
    try {
      await mapWithConcurrency(request.files, DOWNLOAD_CONCURRENCY, async (file) => {
        const stable = stableWorkspaceFile(file);
        await this.stageFile(this.filePath(request.operationId, stable), file);
      });
      const manifest: StagingManifest = {
        version: MANIFEST_VERSION,
        operationId: request.operationId,
        digest,
        files: stableFiles,
      };
      const temporaryManifest = join(operationDirectory, `${MANIFEST_FILENAME}.partial`);
      await writeFile(temporaryManifest, JSON.stringify(manifest), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporaryManifest, join(operationDirectory, MANIFEST_FILENAME));
      return BrowserWorkspaceFileStageResponse.parse({
        operationId: request.operationId,
        fileIds: request.files.map((file) => file.fileId),
        replayed: false,
      });
    } catch (error) {
      await this.removeOperationDirectory(request.operationId).catch(() => undefined);
      if (error instanceof InteractionControllerError) throw error;
      if (isDiskFull(error)) throw diskFullError();
      throw new InteractionControllerError(
        "resource_unavailable",
        "workspace files could not be staged on the browser placement",
        true,
      );
    }
  }

  /** Put one file's verified bytes at `destination`: a link to the same file
   * already fetched for another staging, else a fetch that any concurrent
   * staging of the same file joins. */
  private async stageFile(
    destination: string,
    file: BrowserWorkspaceFileAuthorityValue,
  ): Promise<void> {
    await mkdir(resolve(destination, ".."), { recursive: true, mode: 0o700 });
    const key = transferKey(file);
    const earlier = this.transfers.get(key);
    if (earlier) {
      const source = await earlier.done.catch(() => null);
      if (source && (await isExactFile(source, file.sizeBytes))) {
        await linkOrCopy(source, destination);
        return;
      }
      if (this.transfers.get(key) === earlier) this.transfers.delete(key);
    }
    const transfer: FileTransfer = {
      path: destination,
      sizeBytes: file.sizeBytes,
      receivedBytes: 0,
      settled: false,
      done: Promise.resolve(destination),
    };
    transfer.done = this.downloadFile(destination, file, (bytes) => {
      transfer.receivedBytes = bytes;
    });
    this.transfers.set(key, transfer);
    try {
      await transfer.done;
      transfer.settled = true;
    } catch (error) {
      if (this.transfers.get(key) === transfer) this.transfers.delete(key);
      throw error;
    }
  }

  private async downloadFile(
    destination: string,
    file: BrowserWorkspaceFileAuthorityValue,
    onProgress: (receivedBytes: number) => void,
  ): Promise<string> {
    const temporary = `${destination}.partial`;
    await rm(temporary, { force: true });
    const controller = new AbortController();
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        controller.abort();
      }, this.stallTimeoutMs);
      timer.unref?.();
    };
    const stallError = () =>
      new InteractionControllerError(
        "resource_unavailable",
        `workspace file download stalled: no data arrived for ${Math.round(this.stallTimeoutMs / 1_000)} seconds`,
        true,
      );
    arm();
    try {
      let response: Response;
      try {
        response = await this.fetch(file.download.url, {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        if (stalled) throw stallError();
        throw new InteractionControllerError(
          "resource_unavailable",
          "workspace file download transport failed",
          true,
        );
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new InteractionControllerError(
          "resource_unavailable",
          `workspace file download returned HTTP ${response.status}`,
          true,
        );
      }
      const contentLength = response.headers.get("content-length");
      if (
        contentLength !== null &&
        (!/^(0|[1-9][0-9]*)$/u.test(contentLength) || Number(contentLength) !== file.sizeBytes)
      ) {
        await response.body.cancel().catch(() => undefined);
        throw new InteractionControllerError(
          "resource_unavailable",
          "workspace file download length does not match its authority",
          true,
        );
      }
      const verifier = new WorkspaceFileVerifier(file.sizeBytes, file.sha256, (bytes) => {
        arm();
        onProgress(bytes);
      });
      try {
        await pipeline(
          Readable.fromWeb(response.body as never),
          verifier,
          createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
        );
      } catch (error) {
        if (error instanceof InteractionControllerError) throw error;
        if (isDiskFull(error)) throw diskFullError();
        if (stalled) throw stallError();
        throw new InteractionControllerError(
          "resource_unavailable",
          "workspace file download stream failed",
          true,
        );
      }
      verifier.verify();
      await rename(temporary, destination);
      await chmod(destination, 0o400);
      return destination;
    } finally {
      clearTimeout(timer);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /** Refuse, before fetching anything, files the disk cannot hold, counting
   * the bytes copies already under way still have to write. */
  private async assertDiskHolds(
    files: readonly BrowserWorkspaceFileAuthorityValue[],
  ): Promise<void> {
    let neededBytes = 0;
    for (const file of new Map(files.map((entry) => [transferKey(entry), entry])).values()) {
      const transfer = this.transfers.get(transferKey(file));
      // A copy under way is counted below; a finished one is linked, unless
      // its bytes are gone.
      if (transfer && (!transfer.settled || (await isExactFile(transfer.path, file.sizeBytes)))) {
        continue;
      }
      neededBytes += file.sizeBytes;
    }
    for (const transfer of this.transfers.values()) {
      if (!transfer.settled)
        neededBytes += Math.max(0, transfer.sizeBytes - transfer.receivedBytes);
    }
    const free = await this.freeDiskBytes(this.rootDirectory);
    if (free === null || free >= neededBytes + DISK_RESERVE_BYTES) return;
    throw new InteractionControllerError(
      "resource_unavailable",
      `the browser's disk has ${formatBytes(Math.max(0, free - DISK_RESERVE_BYTES))} free, but the files to upload need ${formatBytes(neededBytes)}. ${DISK_FULL_ADVICE}`,
      false,
    );
  }

  private assertAuthoritiesFresh(files: readonly BrowserWorkspaceFileAuthorityValue[]): void {
    const now = this.now().valueOf();
    if (files.some((file) => Date.parse(file.download.expiresAt) <= now)) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "workspace file download authority expired",
        true,
      );
    }
  }

  private async readManifest(operationId: string): Promise<StagingManifest | null> {
    let value: unknown;
    try {
      const path = join(this.operationDirectory(operationId), MANIFEST_FILENAME);
      const metadata = await stat(path);
      if (!metadata.isFile() || metadata.size > MANIFEST_MAX_BYTES) return null;
      const text = await readFile(path, "utf8");
      if (Buffer.byteLength(text) > MANIFEST_MAX_BYTES) return null;
      value = JSON.parse(text);
    } catch (error) {
      if (isMissingFile(error)) return null;
      return null;
    }
    const manifest = parseStagingManifest(value);
    return manifest?.operationId === operationId ? manifest : null;
  }

  /** Remove what failed or interrupted stagings left: anything but a staged
   * operation or one still staging. */
  private async cleanOrphans(): Promise<void> {
    for (const entry of await readdir(this.rootDirectory, { withFileTypes: true })) {
      const operationId = BrowserWorkspaceFileStageResponse.shape.operationId.safeParse(entry.name);
      if (!entry.isDirectory() || !operationId.success) {
        await rm(join(this.rootDirectory, entry.name), { recursive: true, force: true });
        continue;
      }
      if (this.operations.has(operationId.data)) continue;
      if (!(await this.readManifest(operationId.data))) {
        await this.removeOperationDirectory(operationId.data);
      }
    }
  }

  private operationDirectory(operationId: string): string {
    return join(this.rootDirectory, operationId);
  }

  private filePath(operationId: string, file: StableWorkspaceFile): string {
    return join(this.operationDirectory(operationId), file.fileId, file.safeFilename);
  }
}

class WorkspaceFileVerifier extends Transform {
  private readonly hash = createHash("sha256");
  private bytes = 0;

  constructor(
    private readonly expectedBytes: number,
    private readonly expectedSha256: string | null,
    private readonly onProgress: (receivedBytes: number) => void = () => undefined,
  ) {
    super();
  }

  override _transform(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    this.bytes += bytes.byteLength;
    if (this.bytes > this.expectedBytes) {
      callback(
        new InteractionControllerError(
          "resource_unavailable",
          "workspace file download exceeds its authorized size",
          true,
        ),
      );
      return;
    }
    this.hash.update(bytes);
    this.onProgress(this.bytes);
    callback(null, bytes);
  }

  verify(): void {
    if (this.bytes !== this.expectedBytes) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "workspace file download was truncated",
        true,
      );
    }
    const digest = this.hash.digest("hex");
    if (this.expectedSha256 && digest !== this.expectedSha256) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "workspace file download checksum does not match its authority",
        true,
      );
    }
  }
}

function stableWorkspaceFile(file: BrowserWorkspaceFileAuthorityValue): StableWorkspaceFile {
  return {
    fileId: file.fileId,
    safeFilename: file.safeFilename,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
  };
}

function stableDigest(operationId: string, files: readonly StableWorkspaceFile[]): string {
  return createHash("sha256").update(JSON.stringify({ operationId, files })).digest("hex");
}

function parseStagingManifest(value: unknown): StagingManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const operationId = BrowserWorkspaceFileStageResponse.shape.operationId.safeParse(
    record.operationId,
  );
  if (
    record.version !== MANIFEST_VERSION ||
    !operationId.success ||
    typeof record.digest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.digest) ||
    !Array.isArray(record.files) ||
    record.files.length < 1 ||
    record.files.length > 100
  ) {
    return null;
  }
  const parsedFiles: StableWorkspaceFile[] = [];
  for (const file of record.files) {
    const parsed = StableWorkspaceFileSchema.safeParse(file);
    if (!parsed.success) return null;
    parsedFiles.push(parsed.data);
  }
  if (new Set(parsedFiles.map((file) => file.fileId)).size !== parsedFiles.length) return null;
  if (stableDigest(operationId.data, parsedFiles) !== record.digest) return null;
  return {
    version: MANIFEST_VERSION,
    operationId: operationId.data,
    digest: record.digest,
    files: parsedFiles,
  };
}

function isMissingFile(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

function boundedStallTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000) {
    throw new Error("workspace-file stall timeout is invalid");
  }
  return value;
}

function transferKey(file: StableWorkspaceFile): string {
  return `${file.fileId}:${file.sizeBytes}:${file.sha256 ?? "-"}`;
}

async function isExactFile(path: string, sizeBytes: number): Promise<boolean> {
  try {
    const metadata = await stat(path);
    return metadata.isFile() && metadata.size === sizeBytes;
  } catch {
    return false;
  }
}

/** The same bytes at `target`: a hard link, else a copy. */
async function linkOrCopy(source: string, target: string): Promise<void> {
  await rm(target, { force: true });
  try {
    await link(source, target);
  } catch {
    await copyFile(source, target);
    await chmod(target, 0o400);
  }
}

export async function freeDiskBytes(path: string): Promise<number | null> {
  try {
    const facts = await statfs(path);
    return Number(facts.bavail) * Number(facts.bsize);
  } catch {
    return null;
  }
}

export function isDiskFull(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

/** What an agent can do about a full browser disk. Files given to a page
 * stay on that disk until the page navigates away or its tab closes. */
const DISK_FULL_ADVICE =
  "Upload fewer or smaller files at a time, or close or navigate away from tabs that received earlier uploads, which frees their copies, then try again";

function diskFullError(): InteractionControllerError {
  return new InteractionControllerError(
    "resource_unavailable",
    `the browser's disk filled up while the files to upload were copied to it. ${DISK_FULL_ADVICE}`,
    false,
  );
}

/** Bytes for people: 1.5 GB, 320 MB, 12 KB. */
function formatBytes(bytes: number): string {
  for (const [unit, size] of [
    ["TB", 1e12],
    ["GB", 1e9],
    ["MB", 1e6],
    ["KB", 1e3],
  ] as const) {
    if (bytes >= size) return `${(bytes / size).toFixed(bytes >= 10 * size ? 0 : 1)} ${unit}`;
  }
  return `${bytes} bytes`;
}

async function mapWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let failed = false;
  let failure: unknown;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (!failed && cursor < values.length) {
      const index = cursor;
      cursor += 1;
      try {
        await operation(values[index]!);
      } catch (error) {
        failed = true;
        failure = error;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw failure;
}
