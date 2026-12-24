import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC,
  editableArtifactPdfConversionOptions,
} from "@opengeni/core/editable-artifacts";
import {
  EditableArtifactMaterializationPersistenceError,
  type ClaimedEditableArtifactConversion,
  type EditableArtifactConversionRepository,
  type EditableArtifactMaterializationLease,
} from "@opengeni/db";
import {
  BoundedObjectReadError,
  BoundedObjectWriteError,
  type BoundedImmutableObjectWritePort,
  type BoundedObjectReadPort,
} from "@opengeni/storage";

import { assertSelfContainedOfficeFile } from "./editable-artifact-materializer-storage";

/**
 * PDF export of documents and presentations, on the control worker.
 *
 * The isolated materializer writes and verifies the DOCX/PPTX; this loop
 * claims the PDF job that names it (claim_editable_artifact_conversions, as
 * the materializer's database identity), converts that exact verified file
 * with the LibreOffice already in the worker image, and settles through the
 * materializer's own renew/succeed/fail routines. One conversion runs at a
 * time per worker, in a fresh temporary directory and LibreOffice profile,
 * with a minimal environment, a wall-clock timeout and kernel resource limits.
 * Anything decided by the input (a failed source, a rejected or oversized
 * file, a conversion that fails or times out) fails the job at once; only
 * infrastructure errors retry, and those a bounded number of times.
 */

export const EDITABLE_ARTIFACT_PDF_CONVERTER_MAX_SOURCE_BYTES = 128 * 1024 * 1024;
export const EDITABLE_ARTIFACT_PDF_CONVERTER_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const WORK_DIRECTORY_PREFIX = "opengeni-artifact-pdf-";
/** Far beyond one conversion's lifetime, so only a dead process's directory qualifies. */
const STALE_WORK_DIRECTORY_MS = 60 * 60 * 1000;
/**
 * Memory one LibreOffice run is given: its data limit (LIBREOFFICE_DATA_BYTES)
 * plus the shared libraries that limit does not count, measured at about
 * 110 MB.
 */
export const EDITABLE_ARTIFACT_PDF_CONVERTER_MEMORY_BYTES = 640 * 1024 * 1024;
const LIBREOFFICE_DATA_BYTES = 512 * 1024 * 1024;

/** Closed, diagnostics-free failure codes this loop persists. */
export type EditableArtifactPdfConversionFailureCode =
  | "invalid_job_manifest"
  | "source_failed"
  | "source_identity_mismatch"
  | "source_size_limit"
  | "source_rejected"
  | "conversion_failed"
  | "conversion_timeout"
  | "output_size_limit"
  | "output_verification_failed"
  | "retry_exhausted";

export class EditableArtifactPdfConversionError extends Error {
  constructor(readonly code: EditableArtifactPdfConversionFailureCode) {
    super(`Editable artifact PDF conversion cannot continue: ${code}`);
    this.name = "EditableArtifactPdfConversionError";
  }
}

export interface OfficePdfConverterPort {
  /**
   * Converts sourcePath to PDF inside workDirectory and returns the PDF's path.
   * Throws EditableArtifactPdfConversionError for failures the input decides.
   */
  convert(
    input: Readonly<{
      sourcePath: string;
      format: "docx" | "pptx";
      workDirectory: string;
      maxOutputBytes: number;
      signal: AbortSignal;
    }>,
  ): Promise<string>;
}

export type EditableArtifactPdfConverterMetricOutcome =
  | "claimed"
  | "succeeded"
  | "failed"
  | "retry_deferred"
  | "lease_lost"
  | "cancelled"
  | "claim_failed";

export type EditableArtifactPdfConverterDependencies = Readonly<{
  store: EditableArtifactConversionRepository;
  /** Reader and writer scoped to the materialization object prefix. */
  objects: Readonly<{ read: BoundedObjectReadPort; write: BoundedImmutableObjectWritePort }>;
  converter: OfficePdfConverterPort;
  clock?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  logger?: Readonly<{
    warn(message: string, attributes: Readonly<Record<string, string>>): void;
  }>;
  metrics?: Readonly<{ increment(outcome: EditableArtifactPdfConverterMetricOutcome): void }>;
  /** Parent directory for per-conversion temporary directories. */
  temporaryRoot?: string;
  /**
   * The worker's shared budget for memory-heavy native work. A conversion
   * waits here, holding its lease, until LibreOffice fits beside the rest.
   */
  memory?: Readonly<{ take(bytes: number, signal: AbortSignal): Promise<() => void> }>;
}>;

export type EditableArtifactPdfConverterOptions = Readonly<{
  owner: string;
  leaseDurationMs?: number;
  leaseRenewIntervalMs?: number;
  pollIntervalMs?: number;
  claimBackoffMs?: number;
  maxAttempts?: number;
  maxSourceBytes?: number;
  maxOutputBytes?: number;
}>;

export type EditableArtifactPdfConversionOutcome =
  | "idle"
  | "succeeded"
  | "failed"
  | "retry_deferred"
  | "lease_lost"
  | "cancelled"
  | "claim_failed";

const OFFICE_MIME_TYPES = Object.freeze({
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
});

export class EditableArtifactPdfConverter {
  readonly #options: Required<EditableArtifactPdfConverterOptions>;

  constructor(
    private readonly dependencies: EditableArtifactPdfConverterDependencies,
    options: EditableArtifactPdfConverterOptions,
  ) {
    this.#options = {
      owner: options.owner,
      leaseDurationMs: options.leaseDurationMs ?? 120_000,
      leaseRenewIntervalMs: options.leaseRenewIntervalMs ?? 30_000,
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
      claimBackoffMs: options.claimBackoffMs ?? 5_000,
      // Only infrastructure failures and shutdowns use attempts; anything the
      // input decides fails at once.
      maxAttempts: options.maxAttempts ?? 10,
      maxSourceBytes: options.maxSourceBytes ?? EDITABLE_ARTIFACT_PDF_CONVERTER_MAX_SOURCE_BYTES,
      maxOutputBytes: options.maxOutputBytes ?? EDITABLE_ARTIFACT_PDF_CONVERTER_MAX_OUTPUT_BYTES,
    };
    const o = this.#options;
    if (
      typeof o.owner !== "string" ||
      o.owner.length < 1 ||
      o.owner.length > 256 ||
      o.owner.trim() !== o.owner ||
      !(o.leaseRenewIntervalMs > 0 && o.leaseRenewIntervalMs < o.leaseDurationMs) ||
      !(o.maxAttempts >= 1 && o.maxAttempts <= 1_000) ||
      !(o.maxSourceBytes > 0 && o.maxOutputBytes > 0)
    ) {
      throw new TypeError("Editable artifact PDF converter options are invalid");
    }
  }

  /** Claims and converts one job at a time until signal aborts. */
  async run(signal: AbortSignal): Promise<void> {
    await this.#sweepStaleWorkDirectories();
    while (!signal.aborted) {
      const outcome = await this.runOnce(signal);
      if (signal.aborted) break;
      const delay =
        outcome === "claim_failed"
          ? this.#options.claimBackoffMs
          : outcome === "idle"
            ? this.#options.pollIntervalMs
            : 0;
      if (delay > 0 && !(await this.#sleep(delay, signal))) break;
    }
  }

  /** One claim and, when a job was due, its conversion. */
  async runOnce(signal: AbortSignal): Promise<EditableArtifactPdfConversionOutcome> {
    let jobs: readonly ClaimedEditableArtifactConversion[];
    try {
      jobs = await this.dependencies.store.claimConversions({
        owner: this.#options.owner,
        leaseDurationMs: this.#options.leaseDurationMs,
        limit: 1,
        onUnreadableJob: (error) =>
          this.#warn("PDF conversion job is unreadable by this worker", "claim_unreadable", error),
      });
    } catch (error) {
      this.#metric("claim_failed");
      this.#warn("PDF conversion claim failed", "claim_failed", error);
      return "claim_failed";
    }
    const job = jobs[0];
    if (!job) return "idle";
    this.#metric("claimed");
    return await this.#process(job, signal);
  }

  async #process(
    job: ClaimedEditableArtifactConversion,
    parentSignal: AbortSignal,
  ): Promise<EditableArtifactPdfConversionOutcome> {
    const lease: EditableArtifactMaterializationLease = Object.freeze({
      scope: job.scope,
      artifactId: job.artifactId,
      jobId: job.jobId,
      owner: this.#options.owner,
      attemptCount: job.attemptCount,
    });
    if (!isCurrentConversionCodec(job)) {
      // A newer release's conversion: leave it to a worker that knows it.
      if (job.attemptCount > this.#options.maxAttempts) {
        return await this.#fail(lease, "retry_exhausted");
      }
      this.#metric("retry_deferred");
      return "retry_deferred";
    }
    let plan: ConversionPlan;
    try {
      plan = conversionPlan(job, this.#options.maxSourceBytes);
    } catch (error) {
      return await this.#fail(lease, permanentCode(error) ?? "invalid_job_manifest");
    }
    if (plan.kind === "source_failed") return await this.#fail(lease, plan.errorCode);
    if (job.attemptCount > this.#options.maxAttempts) {
      return await this.#fail(lease, "retry_exhausted");
    }

    const operation = new AbortController();
    const stopRenewal = new AbortController();
    const onParentAbort = () => operation.abort(parentSignal.reason);
    if (parentSignal.aborted) operation.abort(parentSignal.reason);
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    let leaseLost = false;
    const renewal = this.#renew(lease, stopRenewal.signal, () => {
      leaseLost = true;
      operation.abort(new Error("PDF conversion lease was lost"));
    });
    let workDirectory: string | null = null;
    let releaseMemory: (() => void) | null = null;
    try {
      if (this.dependencies.memory) {
        releaseMemory = await this.dependencies.memory.take(
          EDITABLE_ARTIFACT_PDF_CONVERTER_MEMORY_BYTES,
          operation.signal,
        );
      }
      workDirectory = await mkdtemp(
        join(this.dependencies.temporaryRoot ?? tmpdir(), WORK_DIRECTORY_PREFIX),
      );
      await chmod(workDirectory, 0o700);
      const sourcePath = join(workDirectory, `source.${plan.format}`);
      await this.#download(plan, sourcePath, operation.signal);
      try {
        await assertSelfContainedOfficeFile(
          sourcePath,
          plan.byteSize,
          plan.format,
          operation.signal,
        );
      } catch (error) {
        if (operation.signal.aborted) throw error;
        throw new EditableArtifactPdfConversionError("source_rejected");
      }
      const pdfPath = await this.dependencies.converter.convert({
        sourcePath,
        format: plan.format,
        workDirectory,
        maxOutputBytes: this.#options.maxOutputBytes,
        signal: operation.signal,
      });
      const byteSize = await assertPdfFile(pdfPath, this.#options.maxOutputBytes);
      const written = await this.dependencies.objects.write.write({
        chunks: fileChunks(pdfPath, byteSize, operation.signal),
        contentType: "application/pdf",
        maxBytes: this.#options.maxOutputBytes,
        expectedByteSize: byteSize,
        signal: operation.signal,
      });
      stopRenewal.abort();
      await renewal;
      if (leaseLost) throw leaseLostError();
      if (operation.signal.aborted) throw abortError();
      await this.dependencies.store.renew({
        ...lease,
        leaseDurationMs: this.#options.leaseDurationMs,
      });
      await this.dependencies.store.succeed({
        ...lease,
        ...resultIds(job, written.contentHash),
        objectReference: written.opaqueReference,
        byteSize: written.byteSize,
        contentHash: written.contentHash,
        mimeType: "application/pdf",
        verifiedAt: (this.dependencies.clock?.() ?? new Date()).toISOString(),
      });
      this.#metric("succeeded");
      return "succeeded";
    } catch (error) {
      stopRenewal.abort();
      await renewal;
      if (leaseLost || isLeaseFence(error)) {
        this.#metric("lease_lost");
        this.#warn("PDF conversion lease was lost", "lease_lost", error);
        return "lease_lost";
      }
      if (parentSignal.aborted) {
        this.#metric("cancelled");
        return "cancelled";
      }
      const code = permanentCode(error);
      if (code) return await this.#fail(lease, code, error);
      // Infrastructure (object storage, database): another attempt may work.
      // The lease expires and a worker reclaims it, at most maxAttempts times.
      this.#metric("retry_deferred");
      this.#warn("PDF conversion will retry after its lease expires", "retry_deferred", error);
      return "retry_deferred";
    } finally {
      stopRenewal.abort();
      parentSignal.removeEventListener("abort", onParentAbort);
      if (workDirectory) {
        await rm(workDirectory, { recursive: true, force: true }).catch((error: unknown) =>
          this.#warn("PDF conversion directory cleanup failed", "cleanup_failed", error),
        );
      }
      releaseMemory?.();
    }
  }

  async #download(plan: ReadyPlan, path: string, signal: AbortSignal): Promise<void> {
    const handle = await open(path, "wx", 0o600);
    try {
      const reader = await this.dependencies.objects.read.open({
        opaqueReference: plan.objectReference,
        maxBytes: this.#options.maxSourceBytes,
        expectedByteSize: plan.byteSize,
        signal,
      });
      try {
        if (reader.contentType !== undefined && reader.contentType !== plan.mimeType) {
          throw new EditableArtifactPdfConversionError("source_identity_mismatch");
        }
        const digest = createHash("sha256");
        let offset = 0;
        for await (const chunk of reader.chunks({ signal })) {
          if (offset + chunk.byteLength > plan.byteSize) {
            throw new EditableArtifactPdfConversionError("source_identity_mismatch");
          }
          let written = 0;
          while (written < chunk.byteLength) {
            const { bytesWritten } = await handle.write(
              chunk,
              written,
              chunk.byteLength - written,
              offset + written,
            );
            written += bytesWritten;
          }
          digest.update(chunk);
          offset += chunk.byteLength;
        }
        if (offset !== plan.byteSize || `sha256:${digest.digest("hex")}` !== plan.contentHash) {
          throw new EditableArtifactPdfConversionError("source_identity_mismatch");
        }
        await reader.assertUnchanged(signal);
      } finally {
        await reader.close();
      }
    } finally {
      await handle.close();
    }
  }

  async #renew(
    lease: EditableArtifactMaterializationLease,
    signal: AbortSignal,
    onLost: () => void,
  ): Promise<void> {
    while (await this.#sleep(this.#options.leaseRenewIntervalMs, signal)) {
      try {
        await this.dependencies.store.renew({
          ...lease,
          leaseDurationMs: this.#options.leaseDurationMs,
        });
      } catch {
        onLost();
        return;
      }
    }
  }

  async #fail(
    lease: EditableArtifactMaterializationLease,
    code: string,
    cause?: unknown,
  ): Promise<EditableArtifactPdfConversionOutcome> {
    try {
      await this.dependencies.store.renew({
        ...lease,
        leaseDurationMs: this.#options.leaseDurationMs,
      });
      await this.dependencies.store.fail({ ...lease, errorCode: code });
    } catch (error) {
      this.#metric("lease_lost");
      this.#warn("PDF conversion failure could not be recorded", "lease_lost", error);
      return "lease_lost";
    }
    this.#metric("failed");
    if (cause !== undefined) this.#warn("PDF conversion failed", code, cause);
    return "failed";
  }

  async #sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (this.dependencies.sleep) return await this.dependencies.sleep(ms, signal);
    return await sleepOrAbort(ms, signal);
  }

  /**
   * Removes work directories that a crashed or killed earlier process left
   * behind (cleanup normally runs in each conversion's finally block).
   */
  async #sweepStaleWorkDirectories(): Promise<void> {
    const root = this.dependencies.temporaryRoot ?? tmpdir();
    const cutoff = (this.dependencies.clock?.() ?? new Date()).getTime() - STALE_WORK_DIRECTORY_MS;
    let names: string[];
    try {
      names = await readdir(root);
    } catch (error) {
      this.#warn("PDF conversion could not list its temporary root", "cleanup_failed", error);
      return;
    }
    for (const name of names) {
      if (!name.startsWith(WORK_DIRECTORY_PREFIX)) continue;
      const path = join(root, name);
      try {
        const info = await lstat(path);
        if (!info.isDirectory() || info.mtimeMs > cutoff) continue;
        await rm(path, { recursive: true, force: true });
      } catch (error) {
        this.#warn("PDF conversion directory cleanup failed", "cleanup_failed", error);
      }
    }
  }

  #metric(outcome: EditableArtifactPdfConverterMetricOutcome): void {
    try {
      this.dependencies.metrics?.increment(outcome);
    } catch {
      // Observability is never part of the correctness boundary.
    }
  }

  #warn(message: string, code: string, error: unknown): void {
    try {
      this.dependencies.logger?.warn(message, {
        code,
        errorClass: error instanceof Error ? error.name : "UnknownError",
      });
    } catch {
      // Logging is never part of the correctness boundary.
    }
  }
}

type ReadyPlan = Readonly<{
  kind: "convert";
  format: "docx" | "pptx";
  mimeType: string;
  objectReference: string;
  byteSize: number;
  contentHash: string;
}>;

type ConversionPlan = ReadyPlan | Readonly<{ kind: "source_failed"; errorCode: string }>;

function isCurrentConversionCodec(job: ClaimedEditableArtifactConversion): boolean {
  return (
    job.format === "pdf" &&
    job.codecId === EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecId &&
    job.codecVersion === EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecVersion
  );
}

/**
 * Both jobs must describe the same artifact state: the source is this
 * artifact type's Office export of the same snapshot and kernel, and it is the
 * exact export the PDF job's options name.
 */
function conversionPlan(
  job: ClaimedEditableArtifactConversion,
  maxSourceBytes: number,
): ConversionPlan {
  const source = job.source;
  const format =
    job.modality === "document" ? "docx" : job.modality === "presentation" ? "pptx" : null;
  if (
    !source ||
    !format ||
    source.format !== format ||
    source.inputSnapshotId !== job.inputSnapshotId ||
    source.stateHash !== job.stateHash ||
    source.kernelVersion !== job.kernelVersion ||
    source.fontRegistryHash !== job.fontRegistryHash ||
    source.policyHash !== job.policyHash ||
    job.normalizedOptions !==
      editableArtifactPdfConversionOptions({
        format: source.format,
        codecId: source.codecId,
        codecVersion: source.codecVersion,
        optionsHash: source.optionsHash,
      })
  ) {
    throw new EditableArtifactPdfConversionError("invalid_job_manifest");
  }
  if (source.state === "failed") {
    return Object.freeze({ kind: "source_failed", errorCode: source.errorCode ?? "source_failed" });
  }
  const result = source.result;
  if (!result || result.mimeType !== OFFICE_MIME_TYPES[format]) {
    throw new EditableArtifactPdfConversionError("invalid_job_manifest");
  }
  if (result.byteSize > maxSourceBytes) {
    throw new EditableArtifactPdfConversionError("source_size_limit");
  }
  return Object.freeze({
    kind: "convert",
    format,
    mimeType: result.mimeType,
    objectReference: result.objectReference,
    byteSize: result.byteSize,
    contentHash: result.contentHash,
  });
}

function permanentCode(error: unknown): EditableArtifactPdfConversionFailureCode | null {
  if (error instanceof EditableArtifactPdfConversionError) return error.code;
  if (error instanceof BoundedObjectReadError) {
    if (error.code === "size_limit") return "source_size_limit";
    if (
      error.code === "object_changed" ||
      error.code === "truncated" ||
      error.code === "object_missing" ||
      error.code === "invalid_request"
    ) {
      return "source_identity_mismatch";
    }
  }
  if (error instanceof BoundedObjectWriteError) {
    if (error.code === "size_limit") return "output_size_limit";
    if (
      error.code === "content_hash_mismatch" ||
      error.code === "readback_mismatch" ||
      error.code === "truncated" ||
      error.code === "invalid_request"
    ) {
      return "output_verification_failed";
    }
  }
  return null;
}

function isLeaseFence(error: unknown): boolean {
  return (
    error instanceof EditableArtifactMaterializationPersistenceError &&
    error.code === "lease_fenced"
  );
}

/** Returns the size of a non-empty, bounded file framed as a PDF. */
async function assertPdfFile(path: string, maxBytes: number): Promise<number> {
  let byteSize: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("not a file");
    byteSize = info.size;
  } catch {
    throw new EditableArtifactPdfConversionError("conversion_failed");
  }
  if (byteSize > maxBytes) throw new EditableArtifactPdfConversionError("output_size_limit");
  if (byteSize < 16) throw new EditableArtifactPdfConversionError("conversion_failed");
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(5);
    const tailLength = Math.min(byteSize, 1_024);
    const tail = Buffer.alloc(tailLength);
    await handle.read(head, 0, 5, 0);
    await handle.read(tail, 0, tailLength, byteSize - tailLength);
    if (head.toString("latin1") !== "%PDF-" || !tail.toString("latin1").includes("%%EOF")) {
      throw new EditableArtifactPdfConversionError("conversion_failed");
    }
  } finally {
    await handle.close();
  }
  return byteSize;
}

async function* fileChunks(
  path: string,
  byteSize: number,
  signal: AbortSignal,
): AsyncIterableIterator<Uint8Array> {
  const handle = await open(path, "r");
  try {
    let offset = 0;
    const buffer = new Uint8Array(1024 * 1024);
    while (offset < byteSize) {
      if (signal.aborted) throw abortError();
      const length = Math.min(buffer.byteLength, byteSize - offset);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new EditableArtifactPdfConversionError("conversion_failed");
      offset += bytesRead;
      yield buffer.slice(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

function resultIds(
  job: ClaimedEditableArtifactConversion,
  contentHash: string,
): { resultId: string; blobRefId: string } {
  const id = (kind: "result" | "blob") => {
    const digest = createHash("sha256");
    digest.update(`OpenGeni editable artifact materialization ${kind}\0v1\0`, "utf8");
    for (const value of [
      job.scope.accountId,
      job.scope.workspaceId,
      job.artifactId,
      job.jobId,
      contentHash,
    ]) {
      const bytes = Buffer.from(value, "utf8");
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      digest.update(length);
      digest.update(bytes);
    }
    const hex = digest.digest("hex").slice(0, 32);
    return /^0+$/u.test(hex) ? `1${hex.slice(1)}` : hex;
  };
  return { resultId: id("result"), blobRefId: id("blob") };
}

function leaseLostError(): Error {
  const error = new Error("PDF conversion lease was lost");
  error.name = "EditableArtifactPdfConversionLeaseLost";
  return error;
}

function abortError(): DOMException {
  return new DOMException("PDF conversion was cancelled", "AbortError");
}

export async function sleepOrAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// LibreOffice

export type LibreOfficePdfConverterOptions = Readonly<{
  sofficePath?: string;
  prlimitPath?: string;
  nicePath?: string;
  wallTimeoutMs?: number;
  cpuSeconds?: number;
  dataBytes?: number;
  openFiles?: number;
}>;

const DEFAULT_SOFFICE = "/usr/bin/soffice";
const DEFAULT_PRLIMIT = "/usr/bin/prlimit";
const DEFAULT_NICE = "/usr/bin/nice";

/**
 * The per-conversion LibreOffice profile: no macros, Writer links never
 * updated, and every HTTP/HTTPS/FTP request sent to a closed loopback
 * port. Inputs are already refused when they reference anything outside the
 * package, so the proxy only backs that up.
 */
const PROFILE_REGISTRY = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetProxyType" oor:op="fuse"><value>1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPProxyPort" oor:op="fuse"><value>9</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPSProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>9</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetFTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetFTPProxyPort" oor:op="fuse"><value>9</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetNoProxy" oor:op="fuse"><value></value></prop></item>
</oor:items>
`;

/** True when this host can run the LibreOffice conversion. */
export async function libreOfficePdfConversionAvailable(
  options: LibreOfficePdfConverterOptions = {},
): Promise<boolean> {
  try {
    for (const path of [
      options.sofficePath ?? DEFAULT_SOFFICE,
      options.prlimitPath ?? DEFAULT_PRLIMIT,
      options.nicePath ?? DEFAULT_NICE,
    ]) {
      await access(path, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `soffice --convert-to pdf` once per call in its own process group,
 * under prlimit (data, CPU, file size, open files, no core dumps) and nice,
 * with an environment holding nothing from this process. The whole group is
 * killed on timeout, cancellation and exit.
 */
export function createLibreOfficePdfConverter(
  options: LibreOfficePdfConverterOptions = {},
): OfficePdfConverterPort {
  const soffice = options.sofficePath ?? DEFAULT_SOFFICE;
  const prlimit = options.prlimitPath ?? DEFAULT_PRLIMIT;
  const nice = options.nicePath ?? DEFAULT_NICE;
  // The wall timeout is well above the CPU limit, so a conversion slowed by a
  // busy pod (it runs at nice 10) still finishes; the CPU limit bounds the work.
  const wallTimeoutMs = options.wallTimeoutMs ?? 300_000;
  const cpuSeconds = options.cpuSeconds ?? 120;
  const dataBytes = options.dataBytes ?? LIBREOFFICE_DATA_BYTES;
  const openFiles = options.openFiles ?? 512;
  return Object.freeze({
    async convert(input: Parameters<OfficePdfConverterPort["convert"]>[0]): Promise<string> {
      const profile = join(input.workDirectory, "profile");
      const output = join(input.workDirectory, "out");
      const temporary = join(input.workDirectory, "tmp");
      await mkdir(join(profile, "user"), { recursive: true, mode: 0o700 });
      await mkdir(output, { mode: 0o700 });
      await mkdir(temporary, { mode: 0o700 });
      await writeFile(join(profile, "user", "registrymodifications.xcu"), PROFILE_REGISTRY, {
        mode: 0o600,
      });
      const args = [
        `--data=${dataBytes}`,
        // Soft below hard: the soft limit's SIGXCPU makes LibreOffice abort (a
        // failing exit, so permanent), and a SIGKILL is then never the CPU
        // limit but something outside the input, such as the OOM killer.
        `--cpu=${cpuSeconds}:${cpuSeconds + 30}`,
        // A little above the output cap so an oversized PDF is detected, not
        // silently truncated.
        `--fsize=${input.maxOutputBytes + 1}`,
        `--nofile=${openFiles}`,
        "--core=0",
        "--",
        nice,
        "-n",
        "10",
        soffice,
        "--headless",
        "--invisible",
        "--norestore",
        "--nologo",
        "--nodefault",
        "--nolockcheck",
        "--nofirststartwizard",
        `-env:UserInstallation=${new URL(`file://${profile}`).href}`,
        "--convert-to",
        "pdf",
        "--outdir",
        output,
        input.sourcePath,
      ];
      const exit = await runProcessGroup(prlimit, args, {
        cwd: input.workDirectory,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: input.workDirectory,
          TMPDIR: temporary,
          LANG: "C.UTF-8",
          SAL_USE_VCLPLUGIN: "svp",
        },
        timeoutMs: wallTimeoutMs,
        signal: input.signal,
      });
      if (exit.kind === "aborted") throw abortError();
      // Not the input's fault (for example LibreOffice is missing): retry.
      if (exit.kind === "spawn_failed") throw new Error("LibreOffice could not be started");
      if (exit.kind === "timeout")
        throw new EditableArtifactPdfConversionError("conversion_timeout");
      // The spawned process is LibreOffice's launcher (oosplash), which reports
      // soffice.bin killed by a signal as 128 + signal. A SIGKILL is never the
      // CPU limit (its soft limit makes LibreOffice abort, 134 = SIGABRT) but
      // something outside the input, such as the OOM killer: retry.
      if (exit.signal === "SIGKILL" || exit.code === 128 + 9) {
        throw new Error("LibreOffice was killed");
      }
      // Everything else the input decides, including the CPU limit and an
      // output over the file-size limit (LibreOffice removes its partial PDF
      // and exits 1), fails for good.
      if (exit.code !== 0) throw new EditableArtifactPdfConversionError("conversion_failed");
      const base = input.sourcePath.slice(input.sourcePath.lastIndexOf("/") + 1);
      return join(output, `${base.slice(0, base.lastIndexOf("."))}.pdf`);
    },
  });
}

type ProcessExit =
  | Readonly<{ kind: "exited"; code: number | null; signal: NodeJS.Signals | null }>
  | Readonly<{ kind: "timeout"; code: null; signal: null }>
  | Readonly<{ kind: "aborted"; code: null; signal: null }>
  | Readonly<{ kind: "spawn_failed"; code: null; signal: null }>;

async function runProcessGroup(
  command: string,
  args: readonly string[],
  options: Readonly<{
    cwd: string;
    env: Readonly<Record<string, string>>;
    timeoutMs: number;
    signal: AbortSignal;
  }>,
): Promise<ProcessExit> {
  if (options.signal.aborted) return { kind: "aborted", code: null, signal: null };
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...options.env },
    detached: true,
    stdio: "ignore",
  });
  const killGroup = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  let stopped: "timeout" | "aborted" | null = null;
  const timer = setTimeout(() => {
    stopped ??= "timeout";
    killGroup();
  }, options.timeoutMs);
  const onAbort = () => {
    stopped ??= "aborted";
    killGroup();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await new Promise<
      { code: number | null; signal: NodeJS.Signals | null } | "spawn_failed"
    >((resolve) => {
      child.once("error", () => resolve("spawn_failed"));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (stopped) return { kind: stopped, code: null, signal: null };
    if (result === "spawn_failed") return { kind: "spawn_failed", code: null, signal: null };
    return { kind: "exited", ...result };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
    // soffice hands the work to soffice.bin; never leave any of the group behind.
    killGroup();
  }
}
