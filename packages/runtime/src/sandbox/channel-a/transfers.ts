import type { FsChangedPayload } from "@opengeni/contracts";
import type { SandboxChannelAService } from "../channel-a";
import {
  FILE_FINGERPRINT_FUNCTION,
  WORKSPACE_TRANSFER_ROOT,
  type WorkspaceTransferState,
  meteredBytesExpression,
  meteredCopyStage,
  parseWorkspaceTransferMeta,
  parseWorkspaceTransferPoll,
  workspaceImportReceiptLine,
  workspaceTransferDirectory,
  workspaceTransferFrame,
  workspaceTransferJobScript,
  workspaceTransferLaunchSteps,
  workspaceTransferPollScript,
  workspaceTransferRemoveScript,
} from "../workspace-transfer-job";
import { WINDOWS_EXEC_COMMAND_SHELL } from "../selfhosted/session/constants";
import {
  isWindowsConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import { internalBashCommand, isNonReplayableCommandFault } from "./commands";
import {
  ChannelAConflictError,
  ChannelANotFoundError,
  ChannelAPartialMutationError,
  ChannelAUnavailableError,
  ChannelAValidationError,
  WorkspaceTransferGoneError,
} from "./errors";
import { ChannelADirectTransfers, isDirectFingerprint } from "./direct-transfers";
import {
  PORTABLE_REALPATH_EXISTING_FUNCTION,
  PORTABLE_SHA256_FILE_FUNCTION,
  PORTABLE_SHA256_STDIN_FUNCTION,
  shellQuote,
} from "./shell-functions";
import {
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
  WORKSPACE_TRANSFER_POLL_SECONDS,
  workspaceTransferStalledMessage,
  workspaceTransferUnreachableMessage,
} from "./transfer-messages";
import {
  CURL_TIMING_OUTPUT,
  type WorkspaceFileMarkers,
  throwWorkspaceFileMarkerError,
  windowsLinkedFileScript,
  workspaceExportCurlConfig,
  workspaceExportPartsConfig,
  workspaceExportProgress,
  workspaceFileMarkers,
  workspaceImportCurlConfig,
  workspaceImportOperationId,
  workspaceImportSha256,
  workspaceImportSource,
  workspaceTransferTimeoutSteps,
} from "./transfer-scripts";
import type {
  SandboxFilePathOptions,
  WorkspaceFileDigest,
  WorkspaceFileDigestStep,
  WorkspaceFileExportRequest,
  WorkspaceFileExportStep,
  WorkspaceFilePublishOptions,
  WorkspaceFileImportOptions,
  WorkspaceFileImportReceipt,
  WorkspaceFileImportRequest,
  WorkspaceFileImportStep,
  WorkspaceTransferJobOptions,
} from "./types";
import { assertPortableWorkspaceFilePath, assertSafeRelPath } from "./workspace-paths";

/** Moves whole files between the workspace and file storage, in steps that survive a lost connection. @internal */
export class ChannelATransfers extends ChannelADirectTransfers {
  /** Start a workspace transfer job's launch script. The script prints its
   * launch marker and then becomes the job, which keeps running after the
   * launch yields; a small transfer may finish before that. */
  private async launchWorkspaceTransferJob(
    script: string,
    options?: WorkspaceTransferJobOptions,
  ): Promise<{
    stdout: string;
    exitCode: number | null;
    running: boolean;
  }> {
    const args = {
      cmd: internalBashCommand(script),
      yieldTimeMs: this.transferLaunchYieldMs,
      maxOutputTokens: 2_048,
    };
    if (this.session.execRetainedJob) {
      const result = await this.session.execRetainedJob(
        this.runAs ? { ...args, runAs: this.runAs } : args,
        options,
      );
      return {
        stdout: result.stdout ?? result.output ?? "",
        exitCode: result.exitCode ?? null,
        running:
          typeof result.sessionId === "number" || typeof result.backgroundCommandId === "string",
      };
    }
    // Only a raw managed provider session (a direct local, Docker or Modal
    // session, as the worker uses for connector imports when routing is off)
    // gets here: every Connected Machine and compute session has
    // execRetainedJob, which refuses rather than block. A managed native
    // exec yields after yieldTimeMs with its provider session id.
    const result = await this.run(args);
    return {
      stdout: result.stdout,
      exitCode: result.exitCode,
      running: typeof result.sessionId === "number",
    };
  }

  /** Import one logical batch of exact signed objects. A routing session keeps
   * the complete batch on one resolved backend and emits URL-free file events
   * only after the enclosing mutation settlement succeeds. */
  async importWorkspaceFiles(
    requests: readonly WorkspaceFileImportRequest[],
  ): Promise<readonly WorkspaceFileImportReceipt[]> {
    if (requests.length === 0) return [];
    const routedBatch = this.session.importWorkspaceFilesOnResolvedBackend?.bind(this.session);
    if (
      routedBatch &&
      requests.every((request) => !request.overwrite && !request.mayReplaceExisting)
    ) {
      const receipts = await routedBatch({
        requests,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
      if (receipts.length !== requests.length) {
        throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
      }
      let revision = this.revision;
      const changes: FsChangedPayload["changes"] = [];
      for (const [index, request] of requests.entries()) {
        const receipt = receipts[index];
        if (!receipt) {
          throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
        }
        const expectedRevision = revision + (receipt.replayed ? 0 : 1);
        if (
          receipt.destinationPath !== request.destinationPath ||
          receipt.sizeBytes !== request.sizeBytes ||
          receipt.sha256 !== request.sha256 ||
          receipt.revision !== expectedRevision
        ) {
          throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
        }
        revision = receipt.revision;
        if (!receipt.replayed) {
          changes.push({
            path: receipt.destinationPath,
            kind: "created",
            isDir: false,
            sizeBytes: receipt.sizeBytes,
          });
        }
      }
      this.revision = revision;
      if (changes.length > 0) await this.emitFsChanged(changes, "write");
      return receipts;
    }

    const receipts: WorkspaceFileImportReceipt[] = [];
    let mutated = false;
    for (const request of requests) {
      try {
        const receipt = await this.importWorkspaceFile(request);
        receipts.push(receipt);
        if (!receipt.replayed) mutated = true;
      } catch (error) {
        if (isNonReplayableCommandFault(error)) throw error;
        if (mutated) {
          throw new ChannelAPartialMutationError(
            "Workspace file import batch failed after an earlier file was applied",
            { cause: error },
          );
        }
        throw error;
      }
    }
    return receipts;
  }

  /** Inspect whether every exact target in a logical batch already exists.
   * This path validates the complete request but never stages source authority,
   * creates parents, advances revision, or emits fs.changed. */
  async inspectWorkspaceFiles(
    requests: readonly WorkspaceFileImportRequest[],
  ): Promise<readonly WorkspaceFileImportReceipt[] | null> {
    if (requests.length === 0) return [];
    const routedInspect = this.session.inspectWorkspaceFilesOnResolvedBackend?.bind(this.session);
    if (
      routedInspect &&
      requests.every((request) => !request.overwrite && !request.mayReplaceExisting)
    ) {
      const receipts = await routedInspect({
        requests,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
      if (receipts === null) return null;
      if (receipts.length !== requests.length) {
        throw new ChannelAUnavailableError("Workspace file inspection returned invalid receipts.");
      }
      for (const [index, request] of requests.entries()) {
        const receipt = receipts[index];
        if (
          !receipt ||
          receipt.destinationPath !== request.destinationPath ||
          receipt.sizeBytes !== request.sizeBytes ||
          receipt.sha256 !== request.sha256 ||
          !receipt.replayed ||
          receipt.revision !== this.revision
        ) {
          throw new ChannelAUnavailableError(
            "Workspace file inspection returned invalid receipts.",
          );
        }
      }
      return receipts;
    }

    const receipts: WorkspaceFileImportReceipt[] = [];
    for (const request of requests) {
      const receipt = await this.inspectWorkspaceFile(request);
      if (receipt === null) return null;
      receipts.push(receipt);
    }
    return receipts;
  }

  private async inspectWorkspaceFile(
    req: WorkspaceFileImportRequest,
  ): Promise<WorkspaceFileImportReceipt | null> {
    workspaceImportOperationId(req.operationId);
    const destinationPath = assertPortableWorkspaceFilePath(req.destinationPath);
    if (typeof req.overwrite !== "boolean" || typeof req.mayReplaceExisting !== "boolean") {
      throw new ChannelAValidationError("workspace import overwrite policy is invalid");
    }
    if (req.createParents !== undefined && typeof req.createParents !== "boolean") {
      throw new ChannelAValidationError("workspace import parent policy is invalid");
    }
    if (req.mayReplaceExisting && !req.overwrite) {
      throw new ChannelAValidationError("workspace import replacement authority is invalid");
    }
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace import size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    workspaceImportSource(req.source);
    const machine = await this.directMachine("send");
    if (machine) {
      const { entry } = await machine.statFile({
        path: this.joinRoot(destinationPath),
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
      if (!entry || entry.size !== req.sizeBytes) return null;
      const found = await this.digestWorkspaceFile(destinationPath);
      if (found.sha256 !== expectedSha256) return null;
      const step = await this.importedStep(
        destinationPath,
        req.sizeBytes,
        expectedSha256,
        "replayed",
      );
      return step.state === "completed" ? step.receipt : null;
    }
    const destination = this.workspaceRoot
      ? this.joinRoot(destinationPath)
      : `./${destinationPath}`;
    const root = this.providerWorkspaceRoot();
    const frame = crypto.randomUUID().replaceAll("-", "");
    const replayMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_REPLAY__`;
    const absentMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_ABSENT__`;
    const escapeMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_ESCAPE__`;
    const unavailableMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_UNAVAILABLE__`;
    const script = [
      "set +e",
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_SHA256_FILE_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `destination=${shellQuote(destination)}`,
      `if test ! -e "$destination" && test ! -L "$destination"; then printf %s ${shellQuote(absentMarker)}; exit 0; fi`,
      `test -f "$destination" && test ! -L "$destination" || { printf %s ${shellQuote(escapeMarker)}; exit 68; }`,
      `target=$(opengeni_realpath_existing "$destination") || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf %s ${shellQuote(escapeMarker)}; exit 67 ;; esac`,
      `bytes=$(wc -c <"$target" | tr -d ' \\n') || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `digest=$(opengeni_sha256_file "$target") || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `if test "$bytes" != ${shellQuote(String(req.sizeBytes))} || test "$digest" != ${shellQuote(expectedSha256)}; then printf %s ${shellQuote(absentMarker)}; exit 0; fi`,
      `printf %s ${shellQuote(replayMarker)}`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    if (result.sessionId !== undefined) {
      throw new ChannelAUnavailableError("Workspace file inspection did not settle; retry it.");
    }
    if (result.stdout.includes(escapeMarker) || result.exitCode === 67 || result.exitCode === 68) {
      throw new ChannelAValidationError(
        `destination resolves outside workspace: ${destinationPath}`,
      );
    }
    if (result.exitCode === 0 && result.stdout.includes(absentMarker)) return null;
    if (
      !result.stdout.includes(replayMarker) ||
      result.exitCode !== 0 ||
      result.stdout.includes(unavailableMarker)
    ) {
      throw new ChannelAUnavailableError("Workspace file inspection is temporarily unavailable.");
    }
    return {
      destinationPath,
      sizeBytes: req.sizeBytes,
      sha256: expectedSha256,
      replayed: true,
      revision: this.revision,
    };
  }

  /**
   * Size and SHA-256 of one regular workspace file, computed where the file
   * lives, by a job keyed by `transferKey` (see workspace-transfer-job): a
   * call that finds it running joins it, and with `waitMs` this returns
   * `running` (with the bytes read so far) once that time passes. The digest
   * carries the file's `fingerprint` (size, inode, modification and change
   * time) from when it was read, and the read fails when the file changed
   * while it was read, so an upload can later prove it sends exactly the
   * bytes that were hashed without reading the file a third time. A finished
   * digest stays until {@link finishWorkspaceFileExport}; one whose file has
   * changed since is read again.
   */
  async beginWorkspaceFileDigest(
    req: { transferKey: string; path: string },
    options: WorkspaceFilePublishOptions = {},
  ): Promise<WorkspaceFileDigestStep> {
    const shell = options.pathScope === "shell";
    const path = shell
      ? this.shellFilePath(req.path)
      : assertSafeRelPath(req.path, this.workspaceRoot);
    const machine = await this.directMachine("send");
    if (machine)
      return await this.directDigest(
        machine,
        req.transferKey,
        path,
        shell,
        async () => await this.linkedFileIdentity(path, shell),
        options.waitMs,
        options.stopSignal,
      );
    let dir: string;
    try {
      dir = workspaceTransferDirectory("digest", req.transferKey);
    } catch {
      throw new ChannelAValidationError("workspace digest transfer key is invalid");
    }
    const frame = workspaceTransferFrame(req.transferKey);
    const markers = workspaceFileMarkers("DIGEST", frame);
    const launchedMarker = `__OPENGENI_WORKSPACE_DIGEST_${frame}_LAUNCHED__`;
    const progress = meteredBytesExpression('"$dir/meter"');
    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const resolve = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      FILE_FINGERPRINT_FUNCTION,
      ...this.workspaceFileScript(path, markers, shell),
    ];
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });
    const read = (stdout: string): (WorkspaceFileDigest & { fingerprint: string }) | null => {
      const prefix = `${markers.ok}\t`;
      const index = stdout.indexOf(prefix);
      if (index < 0) return null;
      const line = stdout.slice(index + prefix.length).split("\n")[0] ?? "";
      const [bytes, digest, ...fingerprint] = line.split("\t");
      const sizeBytes = Number(bytes);
      if (
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 0 ||
        !digest ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        fingerprint.join("\t").trim() === ""
      )
        return null;
      return { path, sizeBytes, sha256: digest, fingerprint: fingerprint.join("\t").trim() };
    };

    for (let attempt = 0; ; attempt += 1) {
      let followed = await follow().catch((error: unknown) => {
        // Nothing reads this file yet: start reading it.
        if (error instanceof WorkspaceTransferGoneError) return null;
        throw error;
      });
      if (followed === null) {
        const jobBody = [
          ...resolve,
          PORTABLE_SHA256_FILE_FUNCTION,
          `before=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          // Its size, for a joining request's progress.
          'printf %s "${before%% *}" >"$dir/meta"',
          // Read once, through a meter, so a joining request sees how far it got.
          `digest=$( ${meteredCopyStage('"$dir/meter"')} <"$target" | opengeni_sha256_file /dev/stdin ) || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          `after=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          `test "$before" = "$after" || { printf %s ${shellQuote(markers.integrity)}; exit 74; }`,
          `printf '%s\\t%s\\t%s\\t%s\\n' ${shellQuote(markers.ok)} "\${before%% *}" "$digest" "$before"`,
        ].join("; ");
        const launch = [
          "set +e",
          "umask 077",
          'staged=""',
          `dir=${shellQuote(dir)}`,
          ...workspaceTransferLaunchSteps({
            launchedMarker,
            unavailableMarker: markers.unavailable,
            jobScript: workspaceTransferJobScript(dir, jobBody),
            withConfig: false,
          }),
        ].join("; ");
        const launched = await this.launchWorkspaceTransferJob(launch);
        if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
          throw new ChannelAUnavailableError("Workspace file digest is temporarily unavailable.");
        }
        followed = await follow();
      }
      if (followed.kind === "running") {
        const size = Number(followed.meta);
        return {
          state: "running",
          transferredBytes: followed.transferredBytes,
          sizeBytes: followed.meta && Number.isSafeInteger(size) && size >= 0 ? size : null,
        };
      }
      throwWorkspaceFileMarkerError(followed, markers, path, "read");
      const digest = followed.exitCode === 0 ? read(followed.stdout) : null;
      if (!digest) {
        await this.removeWorkspaceTransfer(dir);
        throw new ChannelAUnavailableError("Workspace file digest is temporarily unavailable.");
      }
      // A digest kept from an earlier call is used only while the file is
      // still exactly the one it read (a quick check of its metadata).
      if ((await this.workspaceFileFingerprint(path, markers, shell)) === digest.fingerprint) {
        return { state: "completed", digest };
      }
      await this.removeWorkspaceTransfer(dir);
      if (attempt >= 1) {
        throw new ChannelAConflictError(
          `file changed while it was being read: ${path}; publish it again once it stops changing`,
        );
      }
    }
  }

  /** The current fingerprint (size, inode, modification and change time) of
   * the regular file at the resolved `path`: a quick metadata check, no read. */
  private async workspaceFileFingerprint(
    path: string,
    markers: WorkspaceFileMarkers,
    shell: boolean,
  ): Promise<string | null> {
    const check = await this.runReadOnly({
      cmd: internalBashCommand(
        [
          "set +e",
          PORTABLE_REALPATH_EXISTING_FUNCTION,
          FILE_FINGERPRINT_FUNCTION,
          ...this.workspaceFileScript(path, markers, shell),
          `printf '%s\\t%s\\n' ${shellQuote(markers.ok)} "$(opengeni_fingerprint "$target")"`,
        ].join("; "),
      ),
      yieldTimeMs: 30_000,
      maxOutputTokens: 2_048,
    });
    throwWorkspaceFileMarkerError(check, markers, path, "read");
    if (check.exitCode !== 0) return null;
    return check.stdout.split(`${markers.ok}\t`)[1]?.split("\n")[0]?.trim() || null;
  }

  /** Which file a link on a Connected Machine leads to, and its size and
   * times; null when that cannot be told. */
  private async linkedFileIdentity(path: string, shell: boolean): Promise<string | null> {
    if (!isWindowsConnectedMachinePath(this.workspaceRoot)) {
      const markers = workspaceFileMarkers("DIGEST", workspaceTransferFrame(crypto.randomUUID()));
      return await this.workspaceFileFingerprint(path, markers, shell);
    }
    const link = resolveConnectedMachinePath(this.workspaceRoot, path);
    const { exitCode, stdout } = await this.runReadOnly({
      cmd: windowsLinkedFileScript(link),
      shell: WINDOWS_EXEC_COMMAND_SHELL,
      yieldTimeMs: 30_000,
      maxOutputTokens: 2_048,
    });
    return exitCode === 0 ? stdout.trim() || null : null;
  }

  /** Size, SHA-256 and fingerprint of one regular workspace file, read to the
   * end however long it takes, keeping nothing in the box afterwards. See
   * {@link beginWorkspaceFileDigest}. */
  async digestWorkspaceFile(
    path: string,
    options: SandboxFilePathOptions = {},
  ): Promise<WorkspaceFileDigest & { fingerprint: string }> {
    const transferKey = crypto.randomUUID();
    let fingerprint: string | undefined;
    try {
      const step = await this.beginWorkspaceFileDigest({ transferKey, path }, options);
      if (step.state !== "completed") {
        throw new ChannelAUnavailableError("Workspace file digest did not finish.");
      }
      fingerprint = step.digest.fingerprint;
      return step.digest;
    } finally {
      if (!fingerprint || !isDirectFingerprint(fingerprint))
        await this.finishWorkspaceFileExport(transferKey).catch(() => undefined);
    }
  }

  /** Upload one exact workspace file and wait for it, however long it takes,
   * then remove its finished job. See {@link beginWorkspaceFileExport}. */
  async exportWorkspaceFile(
    req: WorkspaceFileExportRequest & { transferKey?: string; fingerprint: string },
    options: SandboxFilePathOptions = {},
  ): Promise<WorkspaceFileDigest> {
    const { upload, transferKey = crypto.randomUUID(), ...file } = req;
    const step = await this.beginWorkspaceFileExport(
      { ...file, transferKey, upload: async () => upload },
      options,
    );
    if (step.state !== "completed") {
      throw new ChannelAUnavailableError("Workspace file upload did not finish.");
    }
    await this.finishWorkspaceFileExport(transferKey, req.fingerprint);
    return step.digest;
  }

  /**
   * Upload one exact workspace file to signed PUT URLs from the box. Like an
   * import, the signed URLs and headers are staged outside the workspace and
   * never enter argv, environment, stdout or events. The upload reads the
   * file once: it is checked against the `fingerprint` of the digest before
   * and after the upload, so a file changed since it was hashed, or during
   * the upload, is reported instead of published.
   *
   * The upload runs in the box as a job keyed by `transferKey` (see
   * workspace-transfer-job). `upload` is asked for the signed target only
   * when a new job starts; a call that finds the job running joins it, and one
   * that finds it finished reads its result. With `waitMs`, this returns
   * `running` (with the bytes sent so far) once that time passes; without it,
   * it waits for the end. A finished upload stays recorded in the box until
   * the caller has made it durable and calls
   * {@link finishWorkspaceFileExport}, so every request that joins it in the
   * meantime reads the same result.
   */
  async beginWorkspaceFileExport(
    req: {
      transferKey: string;
      path: string;
      sizeBytes: number;
      sha256: string;
      fingerprint: string;
      upload: () => Promise<WorkspaceFileExportRequest["upload"]>;
    },
    options: WorkspaceFilePublishOptions = {},
  ): Promise<WorkspaceFileExportStep> {
    const shell = options.pathScope === "shell";
    const path = shell
      ? this.shellFilePath(req.path)
      : assertSafeRelPath(req.path, this.workspaceRoot);
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace export size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    const fingerprint = req.fingerprint.trim();
    if (!fingerprint || fingerprint.length > 256 || /[\n\r]/u.test(fingerprint)) {
      throw new ChannelAValidationError("workspace export fingerprint is invalid");
    }
    if (isDirectFingerprint(fingerprint)) {
      const machine = await this.directMachine("send");
      // The file was read on a machine or by an agent that is not there now.
      if (!machine) throw new WorkspaceTransferGoneError("lost");
      return await this.directExport(
        machine,
        { ...req, path, sha256: expectedSha256, fingerprint },
        shell,
        options.waitMs,
        options.stopSignal,
      );
    }
    let dir: string;
    try {
      dir = workspaceTransferDirectory("export", req.transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    const frame = workspaceTransferFrame(req.transferKey);
    const markers = workspaceFileMarkers("EXPORT", frame);
    const launchedMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_LAUNCHED__`;
    const stalledMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_STALLED__`;
    const unreachableMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_UNREACHABLE__`;
    const progress = workspaceExportProgress;
    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });

    // A job for this upload that runs or has finished is joined; only a new
    // job asks for a signed target. A job for other contents of the same file
    // is not this upload.
    const found = await this.inspectWorkspaceExport(dir, frame, progress);
    let join =
      found.state.kind === "running" ||
      found.state.kind === "starting" ||
      found.state.kind === "done";
    if (
      join &&
      found.meta &&
      (found.meta.sizeBytes !== req.sizeBytes || found.meta.sha256 !== expectedSha256)
    ) {
      if (found.state.kind !== "done") {
        throw new ChannelAConflictError(
          `an earlier version of ${path} is still uploading; publish it again once that upload ends`,
        );
      }
      await this.removeWorkspaceTransfer(dir);
      join = false;
    }
    let followed: Awaited<ReturnType<typeof follow>>;
    if (join) {
      followed = await follow();
    } else {
      const upload = await req.upload();
      const config =
        "parts" in upload
          ? workspaceExportPartsConfig(upload, req.sizeBytes, this.transferTiming)
          : workspaceExportCurlConfig(upload, upload.expiresAt, this.transferTiming);
      // The file must still be exactly the one that was hashed, before and
      // after it is sent; its metadata proves that without reading it again.
      // Metadata alone misses a change that keeps it (a write through a
      // memory mapping, or a filesystem with coarse timestamps), so the bytes
      // actually sent are hashed as they stream out and must be the bytes
      // that were hashed: each part's first attempt feeds one whole-file
      // hash, and a retried part must send exactly what its first attempt
      // sent. Nothing reads the file an extra time for it.
      const unchanged = (when: string) =>
        `now=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }; if test "$now" != ${shellQuote(fingerprint)}; then printf '%s\\t%s' ${shellQuote(markers.integrity)} ${when}; exit 74; fi`;
      const changedWhileSent = `{ printf '%s\\t%s' ${shellQuote(markers.integrity)} sent; exit 74; }`;
      const hashUnavailable = `{ printf %s ${shellQuote(markers.unavailable)}; exit 73; }`;
      const sentFail = `if test "$sent" != 0; then if test "$sent" = 28; then ${workspaceTransferTimeoutSteps({ stalledMarker, unreachableMarker })}; fi; printf %s ${shellQuote(markers.unavailable)}; exit 73; fi`;
      const hasher = (fifo: string, out: string) =>
        `( opengeni_sha256_stdin <"$dir/${fifo}" >"$dir/${out}" 2>/dev/null ) &`;
      const sendRange = `tail -c +$((offset + 1)) "$target" | head -c "$length"`;
      const partCurl = `curl --config "$part_config" -H "Transfer-Encoding:" -H "Content-Length: $length" --upload-file - -o /dev/null ${CURL_TIMING_OUTPUT}`;
      const jobBody = [
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        FILE_FINGERPRINT_FUNCTION,
        PORTABLE_SHA256_STDIN_FUNCTION,
        ...this.workspaceFileScript(path, markers, shell),
        // Whether a hasher's output is a whole sha256 (64 hex digits).
        `opengeni_hash_ok() { case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac; test \${#1} = 64; }`,
        unchanged("before"),
        `opengeni_sha256_stdin </dev/null >/dev/null 2>&1 || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
        `rm -f "$dir/whole.fifo" "$dir/part.fifo"; mkfifo "$dir/whole.fifo" "$dir/part.fifo" || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
        `${hasher("whole.fifo", "whole.sha")} whole_hasher=$!`,
        ...("parts" in upload
          ? [
              // Each part is its byte range of the file, read in place and
              // sent with its exact length (never chunked), tried three times
              // with a growing, jittered pause. Its first attempt also feeds
              // the whole-file hash, all of it even when the attempt fails
              // midway; a retry is hashed on its own.
              'part_config="$dir/part.curl"',
              "done_bytes=0",
              'exec 5>"$dir/whole.fifo"',
              `while read -r _ number offset length; do awk -v n="$number" '$1 == "#part" { current = $2; next } current == n' "$config" >"$part_config" || exit 73; ${hasher("part.fifo", "part.sha")} part_hasher=$!; ${sendRange} | tee "$dir/part.fifo" "$dir/whole.fifo" | ${meteredCopyStage('"$dir/meter"')} | { ${partCurl}; c=$?; cat >/dev/null; exit $c; }; sent=$?; wait "$part_hasher"; first=$(cat "$dir/part.sha" 2>/dev/null); opengeni_hash_ok "$first" || ${hashUnavailable}; attempt=1; until test "$sent" = 0; do if test "$attempt" -ge 3; then ${sentFail}; fi; sleep $((attempt * 2 + RANDOM % (attempt * 2 + 1))); attempt=$((attempt + 1)); rm -f "$dir/meter"; ${hasher("part.fifo", "part.sha")} part_hasher=$!; ${sendRange} | tee "$dir/part.fifo" | ${meteredCopyStage('"$dir/meter"')} | ${partCurl}; sent=$?; wait "$part_hasher"; if test "$sent" = 0; then again=$(cat "$dir/part.sha" 2>/dev/null); opengeni_hash_ok "$again" || ${hashUnavailable}; test "$again" = "$first" || ${changedWhileSent}; fi; done; rm -f "$dir/meter"; done_bytes=$((done_bytes + length)); printf %s "$done_bytes" >"$dir/done"; done < <(grep '^#part ' "$config")`,
              'rm -f "$part_config"',
              "exec 5>&-",
            ]
          : [
              `${meteredCopyStage('"$dir/meter"')} <"$target" | tee "$dir/whole.fifo" | curl --config "$config" -H "Transfer-Encoding:" -H ${shellQuote(`Content-Length: ${req.sizeBytes}`)} --upload-file - -o /dev/null ${CURL_TIMING_OUTPUT}; sent=$?`,
              sentFail,
            ]),
        'wait "$whole_hasher"',
        // A hash that was never written whole (the hasher failed, or the
        // private directory is full) says nothing about the file.
        'whole=$(cat "$dir/whole.sha" 2>/dev/null)',
        `opengeni_hash_ok "$whole" || ${hashUnavailable}`,
        `test "$whole" = ${shellQuote(expectedSha256)} || ${changedWhileSent}`,
        unchanged("after"),
        `printf %s ${shellQuote(markers.ok)}`,
      ].join("; ");
      const staged = `${WORKSPACE_TRANSFER_ROOT}/staged-${crypto.randomUUID()}.curl`;
      const launch = [
        "set +e",
        "umask 077",
        `staged=${shellQuote(staged)}`,
        `dir=${shellQuote(dir)}`,
        ...workspaceTransferLaunchSteps({
          launchedMarker,
          unavailableMarker: markers.unavailable,
          jobScript: workspaceTransferJobScript(dir, jobBody),
          // What it uploads, so a later request can join it without hashing
          // the file again.
          claimFiles: [
            `printf '%s %s %s' ${shellQuote(String(req.sizeBytes))} ${shellQuote(expectedSha256)} ${shellQuote(fingerprint)} >"$dir/meta"`,
          ],
        }),
      ].join("; ");
      let launched: Awaited<ReturnType<SandboxChannelAService["launchWorkspaceTransferJob"]>>;
      let unsettled = false;
      let stillLaunching = false;
      try {
        await this.writePlacementPrivate(staged, config);
        launched = await this.launchWorkspaceTransferJob(launch);
        stillLaunching = launched.running;
      } catch (error) {
        unsettled = isNonReplayableCommandFault(error);
        throw error;
      } finally {
        // A launch that ended moved or removed the staged authority, and one
        // that never ran left it. One still running (replacing a lost job,
        // say) moves it itself; removing it now would take it from under it.
        if (!unsettled && !stillLaunching) {
          await this.session.deletePlacementPrivate?.(staged, this.runAs);
        }
      }
      // A launch still running became the job (or, on a very slow box, is
      // about to start or join it); a poll reports it as starting until then.
      if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
        throw new ChannelAUnavailableError("Workspace file upload is temporarily unavailable.");
      }
      followed = await follow();
    }
    if (followed.kind === "running") {
      return {
        state: "running",
        transferredBytes: Math.min(followed.transferredBytes, req.sizeBytes),
        sizeBytes: req.sizeBytes,
      };
    }
    throwWorkspaceFileMarkerError(followed, markers, path, "upload");
    if (followed.stdout.includes(unreachableMarker) || followed.exitCode === 76) {
      throw new ChannelAUnavailableError(
        workspaceTransferUnreachableMessage(this.transferConnectSeconds),
      );
    }
    if (followed.stdout.includes(stalledMarker) || followed.exitCode === 75) {
      throw new ChannelAUnavailableError(
        workspaceTransferStalledMessage(this.transferStallSeconds),
      );
    }
    if (followed.exitCode !== 0 || !followed.stdout.includes(markers.ok)) {
      throw new ChannelAUnavailableError("Workspace file upload is temporarily unavailable.");
    }
    return {
      state: "completed",
      digest: { path, sizeBytes: req.sizeBytes, sha256: expectedSha256 },
    };
  }

  /** Remove the finished upload job `transferKey` names, and its digest,
   * once the caller has made the upload durable. Removing an absent job is a
   * no-op; a job still running is stopped. `fingerprint` is the digest's. */
  async finishWorkspaceFileExport(transferKey: string, fingerprint?: string): Promise<void> {
    if (fingerprint && isDirectFingerprint(fingerprint)) {
      const machine = await this.directMachine("send");
      if (machine) await this.finishDirectExport(machine, fingerprint);
      return;
    }
    let exportDir: string;
    let digestDir: string;
    try {
      exportDir = workspaceTransferDirectory("export", transferKey);
      digestDir = workspaceTransferDirectory("digest", transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    // One command for both: the finished upload and the digest it came from.
    await this.removeWorkspaceTransfer([exportDir, digestDir]);
  }

  /**
   * The upload job `transferKey` names, if one runs or has finished: what it
   * uploads and how far it got. A caller that knows the key (for example one
   * derived from the file's path) can join it with
   * {@link beginWorkspaceFileExport} without hashing the file again.
   * Given the file it uploads, a finished upload whose file has changed
   * since (by its fingerprint) is removed and reported as none, so a kept
   * result never stands for different bytes.
   */
  async peekWorkspaceFileExport(
    transferKey: string,
    file?: { path: string } & SandboxFilePathOptions,
  ): Promise<{
    state: "running" | "done";
    sizeBytes: number;
    sha256: string;
    fingerprint: string;
    transferredBytes: number;
  } | null> {
    // A machine that uploads by itself is asked for the digest instead, which
    // it answers at once while it knows it.
    if (await this.directMachine("send")) return null;
    let dir: string;
    try {
      dir = workspaceTransferDirectory("export", transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    const frame = workspaceTransferFrame(transferKey);
    const found = await this.inspectWorkspaceExport(dir, frame, workspaceExportProgress);
    if (!found.meta) return null;
    if (found.state.kind === "running" || found.state.kind === "starting") {
      return {
        state: "running",
        ...found.meta,
        transferredBytes:
          found.state.kind === "running"
            ? Math.min(found.state.transferredBytes, found.meta.sizeBytes)
            : 0,
      };
    }
    if (found.state.kind === "done") {
      if (file) {
        const shell = file.pathScope === "shell";
        const path = shell
          ? this.shellFilePath(file.path)
          : assertSafeRelPath(file.path, this.workspaceRoot);
        const now = await this.workspaceFileFingerprint(
          path,
          workspaceFileMarkers("EXPORT", frame),
          shell,
        ).catch(() => null);
        if (now !== found.meta.fingerprint) {
          await this.finishWorkspaceFileExport(transferKey);
          return null;
        }
      }
      return { state: "done", ...found.meta, transferredBytes: found.meta.sizeBytes };
    }
    return null;
  }

  private async inspectWorkspaceExport(
    dir: string,
    frame: string,
    progress: string,
  ): Promise<{
    state: WorkspaceTransferState;
    meta: { sizeBytes: number; sha256: string; fingerprint: string } | null;
  }> {
    const peek = await this.runReadOnly({
      cmd: internalBashCommand(
        workspaceTransferPollScript({ dir, frame, waitSeconds: 0, progress }),
      ),
      yieldTimeMs: 30_000,
      maxOutputTokens: 2_048,
    });
    const state =
      peek.sessionId === undefined && peek.exitCode === 0
        ? parseWorkspaceTransferPoll(peek.stdout, frame)
        : null;
    if (!state) {
      throw new ChannelAUnavailableError("Workspace file transfer status is unavailable.");
    }
    const [size, sha256, ...fingerprint] = (
      parseWorkspaceTransferMeta(peek.stdout, frame) ?? ""
    ).split(" ");
    const sizeBytes = Number(size);
    const meta =
      Number.isSafeInteger(sizeBytes) &&
      sizeBytes >= 0 &&
      /^[0-9a-f]{64}$/u.test(sha256 ?? "") &&
      fingerprint.length > 0
        ? { sizeBytes, sha256: sha256!, fingerprint: fingerprint.join(" ") }
        : null;
    return { state, meta };
  }

  /** Shell steps that set `$target` to the resolved regular file at `path`,
   * failing with the frame's markers when it is missing or escapes the root.
   * A shell-scoped `path` is already the absolute path the shell opens and is
   * not confined to the root. */
  private workspaceFileScript(
    path: string,
    markers: WorkspaceFileMarkers,
    shell = false,
  ): string[] {
    if (shell) {
      return [
        `target=$(opengeni_realpath_existing ${shellQuote(path)}) || { printf %s ${shellQuote(markers.missing)}; exit 66; }`,
        `test -f "$target" || { printf %s ${shellQuote(markers.notFile)}; exit 65; }`,
      ];
    }
    const file = this.workspaceRoot ? this.joinRoot(path) : `./${path}`;
    return [
      `root=$(opengeni_realpath_existing ${shellQuote(this.providerWorkspaceRoot())}) || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
      `file=${shellQuote(file)}`,
      `target=$(opengeni_realpath_existing "$file") || { printf %s ${shellQuote(markers.missing)}; exit 66; }`,
      `case "$target" in "\${root%/}/"*) ;; *) printf %s ${shellQuote(markers.escape)}; exit 67 ;; esac`,
      `test -f "$target" || { printf %s ${shellQuote(markers.notFile)}; exit 65; }`,
    ];
  }

  /** Import one exact signed object into /workspace and wait for it, however
   * long the download takes. See {@link beginWorkspaceFileImport}. */
  async importWorkspaceFile(req: WorkspaceFileImportRequest): Promise<WorkspaceFileImportReceipt> {
    const step = await this.beginWorkspaceFileImport(req);
    if (step.state !== "completed") {
      throw new ChannelAUnavailableError("Workspace file import did not finish.");
    }
    return step.receipt;
  }

  /**
   * Import one exact signed object into /workspace. The signed URL is staged
   * outside the workspace and never enters argv, environment, stdout, events,
   * or the public receipt. The download runs in the box as a job keyed by the
   * operation (see workspace-transfer-job), into a hidden file beside the
   * destination, and is verified there. The job then puts it in place itself,
   * with the replacement authority of the request that started it, and
   * records a receipt of what it did as its result; every request that reads
   * the result only reads that receipt, so two requests that both find it
   * finished both report the same saved file, and a finished import nobody
   * reads still leaves its file in place (the reconciler reads its receipt).
   * With `waitMs`, this returns `running` (with the bytes received so far)
   * once that time passes; calling again with the same operation joins the
   * same download. Without it, it waits for the end. Target hashing makes
   * response-loss retries safe.
   */
  async beginWorkspaceFileImport(
    req: WorkspaceFileImportRequest,
    options: WorkspaceFileImportOptions = {},
  ): Promise<WorkspaceFileImportStep> {
    const routedImport = this.session.importWorkspaceFileOnResolvedBackend?.bind(this.session);
    // The routed composite currently returns the existing public receipt, which
    // distinguishes replay from mutation but not create from replace. Use it
    // only for non-replacing imports so fs.changed remains exact; replacement
    // callers retain the existing per-operation path until the receipt grows an
    // internal outcome field.
    if (routedImport && !req.overwrite && !req.mayReplaceExisting) {
      const result = await routedImport({
        request: req,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
        ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
        ...(options.keepResult ? { keepResult: true } : {}),
        ...(options.alreadySaved ? { alreadySaved: options.alreadySaved } : {}),
      });
      if ("state" in result) {
        if (result.state !== "running" || result.sizeBytes !== req.sizeBytes) {
          throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
        }
        return result;
      }
      const receipt = result;
      const expectedRevision = this.revision + (receipt.replayed ? 0 : 1);
      if (
        receipt.destinationPath !== req.destinationPath ||
        receipt.sizeBytes !== req.sizeBytes ||
        receipt.sha256 !== req.sha256 ||
        receipt.revision !== expectedRevision
      ) {
        throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
      }
      this.revision = receipt.revision;
      if (!receipt.replayed) {
        await this.emitFsChanged(
          [
            {
              path: receipt.destinationPath,
              kind: "created",
              isDir: false,
              sizeBytes: receipt.sizeBytes,
            },
          ],
          "write",
        );
      }
      return { state: "completed", receipt };
    }

    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const operationId = workspaceImportOperationId(req.operationId).toLowerCase();
    const destinationPath = assertPortableWorkspaceFilePath(req.destinationPath);
    if (typeof req.overwrite !== "boolean" || typeof req.mayReplaceExisting !== "boolean") {
      throw new ChannelAValidationError("workspace import overwrite policy is invalid");
    }
    if (req.createParents !== undefined && typeof req.createParents !== "boolean") {
      throw new ChannelAValidationError("workspace import parent policy is invalid");
    }
    if (req.mayReplaceExisting && !req.overwrite) {
      throw new ChannelAValidationError("workspace import replacement authority is invalid");
    }
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace import size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    const source = workspaceImportSource(req.source);
    const machine = await this.directMachine("fetch");
    if (machine) {
      const outcome = await this.directImport(machine, req, options);
      if (typeof outcome === "object") return outcome;
      return await this.importedStep(destinationPath, req.sizeBytes, expectedSha256, outcome);
    }
    const destination = this.workspaceRoot
      ? this.joinRoot(destinationPath)
      : `./${destinationPath}`;
    await this.assertConfinedMutationParent(destinationPath, {
      allowMissingParents: req.createParents === true,
      rejectFinalSymlink: true,
    });
    const dir = workspaceTransferDirectory("import", operationId);
    const frame = workspaceTransferFrame(operationId);
    const marker = (name: string) => `__OPENGENI_WORKSPACE_IMPORT_${frame}_${name}__`;
    const okMarker = marker("OK");
    const launchedMarker = marker("LAUNCHED");
    const conflictMarker = marker("CONFLICT");
    const missingMarker = marker("MISSING_PARENT");
    const escapeMarker = marker("ESCAPE");
    const unavailableMarker = marker("UNAVAILABLE");
    const integrityMarker = marker("INTEGRITY");
    const stalledMarker = marker("STALLED");
    const unreachableMarker = marker("UNREACHABLE");
    const goneMarker = marker("GONE");
    const appearedMarker = marker("APPEARED");
    const root = this.providerWorkspaceRoot();
    const tempName = `.opengeni-download-${operationId}.tmp`;
    // Where the partial file is, for the job's custody to remove it if the
    // job is lost together with its private directory (only an absolute
    // destination names it outside the job).
    const transferPartialPath = destination.startsWith("/")
      ? `${destination.slice(0, destination.lastIndexOf("/"))}/${tempName}`
      : undefined;
    const allowReplace = req.overwrite && req.mayReplaceExisting;
    const sized = shellQuote(String(req.sizeBytes));
    const fail = (markerText: string, code: number, cleanup = "") =>
      `{ ${cleanup}printf %s ${shellQuote(markerText)}; exit ${code}; }`;
    // Resolves `$parent_real`, the destination's confined parent, and `$target`.
    const resolveDestination = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `dir=${shellQuote(dir)}`,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || ${fail(unavailableMarker, 70)}`,
      `destination=${shellQuote(destination)}`,
      'parent=$(dirname "$destination")',
      'name=$(basename "$destination")',
      'target="./$name"',
      ...(req.createParents ? [`mkdir -p -- "$parent" || ${fail(unavailableMarker, 70)}`] : []),
      `test -d "$parent" || ${fail(missingMarker, 66)}`,
      `test ! -L "$destination" || ${fail(escapeMarker, 68)}`,
      `cd -P -- "$parent" || ${fail(missingMarker, 66)}`,
      "parent_real=$(pwd -P)",
      `case "$parent_real" in "$root"|"\${root%/}/"*) ;; *) printf %s ${shellQuote(escapeMarker)}; exit 67 ;; esac`,
    ];
    const receipt = workspaceImportReceiptLine({
      operationId,
      destinationPath,
      sizeBytes: req.sizeBytes,
      sha256: expectedSha256,
    });
    // The job first checks a file already at the destination (hashing it,
    // through a meter, only when its size matches), so a retry of an import
    // that already finished reports it as replayed and a different file is a
    // conflict unless it may be replaced. In `download` mode it then
    // downloads into the hidden file beside the destination (the same
    // filesystem, so putting it in place is a rename), verifies it and puts
    // it in place; in `check` mode it only reports whether the destination
    // holds the file.
    const targetCheck = [
      PORTABLE_SHA256_FILE_FUNCTION,
      FILE_FINGERPRINT_FUNCTION,
      'target=$(cat "$dir/target") || exit 70',
      'allow=$(cat "$dir/replace" 2>/dev/null)',
      `if test -e "$target" || test -L "$target"; then if test -f "$target" && test ! -L "$target" && test "$(opengeni_size "$target")" = ${sized}; then digest=$( ${meteredCopyStage('"$dir/meter"')} <"$target" | opengeni_sha256_file /dev/stdin ); rm -f "$dir/meter"; if test "$digest" = ${shellQuote(expectedSha256)}; then ${receipt("replayed")}; printf '%s\\t%s' ${shellQuote(okMarker)} replayed; exit 0; fi; fi; if test "$(cat "$dir/mode" 2>/dev/null)" = check; then printf %s ${shellQuote(goneMarker)}; exit 71; fi; test "$allow" = 1 || { printf %s ${shellQuote(conflictMarker)}; exit 72; }; fi`,
      `if test "$(cat "$dir/mode" 2>/dev/null)" = check; then printf %s ${shellQuote(goneMarker)}; exit 71; fi`,
    ];
    const jobBody = [
      ...targetCheck,
      'temp=$(cat "$dir/temp") || exit 70',
      'rm -f "$temp"',
      // Whatever ends this job before its file is in place leaves no partial
      // file (once in place, there is none left to remove).
      `trap 'rm -f -- "$temp"' EXIT`,
      `curl --config "$config" --output "$temp" ${CURL_TIMING_OUTPUT}; fetched=$?; if test "$fetched" != 0; then if test "$fetched" = 28; then ${workspaceTransferTimeoutSteps({ stalledMarker, unreachableMarker })}; fi; printf %s ${shellQuote(unavailableMarker)}; exit 73; fi`,
      `bytes=$(wc -c <"$temp" | tr -d ' \\n') || ${fail(unavailableMarker, 70)}`,
      `digest=$(opengeni_sha256_file "$temp") || ${fail(unavailableMarker, 70)}`,
      `if test "$bytes" != ${sized} || test "$digest" != ${shellQuote(expectedSha256)}; then printf %s ${shellQuote(integrityMarker)}; exit 74; fi`,
      `chmod 0644 "$temp" || ${fail(unavailableMarker, 70)}`,
      // Put the verified download in place, with the replacement authority
      // recorded when it started. The destination is resolved again (its
      // parent must still be confined to the workspace), and nothing here
      // reads the file: the job already checked what was at the destination,
      // so a file that appeared there since is reported, never hashed.
      ...resolveDestination,
      `test "$temp" = "\${parent_real%/}/"${shellQuote(tempName)} || ${fail(unavailableMarker, 70)}`,
      `test -f "$temp" && test ! -L "$temp" && test "$(opengeni_size "$temp")" = ${sized} || ${fail(integrityMarker, 74)}`,
      `existed=0; if test -e "$target" || test -L "$target"; then existed=1; test "$allow" = 1 || ${fail(appearedMarker, 77)}; fi`,
      `if test "$allow" = 1; then mv -f -- "$temp" "$target" || ${fail(unavailableMarker, 70)}; else ln -- "$temp" "$target" 2>/dev/null || ${fail(appearedMarker, 77)}; rm -f -- "$temp"; fi`,
      `if test "$existed" = 1; then outcome=replaced; else outcome=created; fi`,
      receipt('"$outcome"'),
      `printf '%s\\t%s' ${shellQuote(okMarker)} "$outcome"`,
    ].join("; ");
    // The partial download, named for this operation beside the destination.
    // A job directory lost with its sandbox's /tmp no longer records it, so
    // its known name is removed too; a parent that resolves outside the
    // workspace is left alone.
    const removeTemp = [
      'temp=$(cat "$dir/temp" 2>/dev/null); test -n "$temp" && rm -f -- "$temp"',
      `(${[
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        `root=$(opengeni_realpath_existing ${shellQuote(root)}) || exit 0`,
        `cd -P -- "$(dirname ${shellQuote(destination)})" 2>/dev/null || exit 0`,
        "here=$(pwd -P)",
        `case "$here" in "$root"|"\${root%/}/"*) rm -f -- ${shellQuote(tempName)} ;; esac`,
      ].join("; ")})`,
    ].join("; ");
    const throwPlacementError = (result: { stdout: string; exitCode: number | null }) => {
      if (result.stdout.includes(appearedMarker) || result.exitCode === 77) {
        throw new ChannelAConflictError(
          `destination was created by something else while this download ran: ${destinationPath}`,
        );
      }
      if (result.stdout.includes(conflictMarker) || result.exitCode === 72) {
        throw new ChannelAConflictError(
          `destination differs from this download: ${destinationPath}`,
        );
      }
      if (result.stdout.includes(missingMarker) || result.exitCode === 66) {
        throw new ChannelANotFoundError(`destination parent not found: ${destinationPath}`);
      }
      if (
        result.stdout.includes(escapeMarker) ||
        result.exitCode === 67 ||
        result.exitCode === 68
      ) {
        throw new ChannelAValidationError(
          `destination resolves outside workspace: ${destinationPath}`,
        );
      }
    };
    const replayedReceipt = {
      state: "completed" as const,
      receipt: {
        destinationPath,
        sizeBytes: req.sizeBytes,
        sha256: expectedSha256,
        replayed: true,
        revision: this.revision,
      },
    };
    const progress =
      'if test -f "$dir/meter"; then ' +
      meteredBytesExpression('"$dir/meter"') +
      '; else t=$(cat "$dir/temp" 2>/dev/null) && test -f "$t" && wc -c <"$t" | tr -d " \\n"; fi';
    // Start the job for this operation (or join the one already there). In
    // `check` mode a newly started job only checks the destination.
    const launchJob = async (mode: "download" | "check") => {
      const staged = `${WORKSPACE_TRANSFER_ROOT}/staged-${crypto.randomUUID()}.curl`;
      const launch = [
        "set +e",
        "umask 077",
        `staged=${shellQuote(staged)}`,
        // A Connected Machine's paths are relative to the workspace, and the
        // job (and its cleanup) resolves the destination again: it has to
        // start where this launch did, not in the destination's folder.
        `workspace_dir=$(pwd -P) || ${fail(unavailableMarker, 70)}`,
        ...resolveDestination,
        `cd -- "$workspace_dir" || ${fail(unavailableMarker, 70)}`,
        ...workspaceTransferLaunchSteps({
          launchedMarker,
          unavailableMarker,
          // A stopped download removes its partial file itself, so one that
          // idle containment ends leaves nothing in the workspace.
          jobScript: workspaceTransferJobScript(dir, jobBody, {
            onStop: 'temp=$(cat "$dir/temp" 2>/dev/null); test -n "$temp" && rm -f -- "$temp"',
          }),
          lostJobCleanup: removeTemp,
          claimFiles: [
            // The replacement authority of the request that started the
            // download is the one its result is put in place with.
            `printf %s ${allowReplace ? "1" : "0"} >"$dir/replace"`,
            `printf %s ${mode} >"$dir/mode"`,
            `printf '%s' "\${parent_real%/}/$name" >"$dir/target"`,
            `printf '%s' "\${parent_real%/}/"${shellQuote(tempName)} >"$dir/temp"`,
          ],
        }),
      ].join("; ");
      let launched: Awaited<ReturnType<SandboxChannelAService["launchWorkspaceTransferJob"]>>;
      let unsettled = false;
      let stillLaunching = false;
      try {
        await this.writePlacementPrivate(
          staged,
          workspaceImportCurlConfig(source.url, this.transferTiming),
        );
        launched = await this.launchWorkspaceTransferJob(
          launch,
          mode === "download" && transferPartialPath ? { transferPartialPath } : undefined,
        );
        stillLaunching = launched.running;
      } catch (error) {
        unsettled = isNonReplayableCommandFault(error);
        throw error;
      } finally {
        // A launch that ended moved or removed the staged authority; one that
        // never ran leaves it. Observation loss cannot authorize removing it,
        // and neither can a launch still running (replacing a lost job, say),
        // which moves it itself; a launch lost before that leaves a staged
        // file the next launch sweeps after an hour, long after it expired.
        if (!unsettled && !stillLaunching) {
          await this.session.deletePlacementPrivate?.(staged, this.runAs);
        }
      }
      throwPlacementError(launched);
      // A launch still running became the job (or, on a very slow box, is
      // about to start or join it); a poll reports it as starting until then.
      if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
        throw new ChannelAUnavailableError("Workspace file import is temporarily unavailable.");
      }
    };
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        cleanup: removeTemp,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });

    await launchJob("download");
    let followed: Awaited<ReturnType<typeof follow>>;
    try {
      followed = await follow();
    } catch (error) {
      if (!(error instanceof WorkspaceTransferGoneError)) throw error;
      // The job is gone: it may have been lost, or it finished and its
      // result was recorded and removed. The caller's record tells first;
      // otherwise only the destination tells, so a job is started that only
      // checks it.
      if (await options.alreadySaved?.()) return replayedReceipt;
      await launchJob("check");
      followed = await follow();
    }
    if (followed.kind === "running") {
      return {
        state: "running",
        transferredBytes: Math.min(followed.transferredBytes, req.sizeBytes),
        sizeBytes: req.sizeBytes,
      };
    }
    throwPlacementError(followed);
    if (followed.stdout.includes(goneMarker) || followed.exitCode === 71) {
      throw new WorkspaceTransferGoneError("lost");
    }
    if (followed.stdout.includes(unreachableMarker) || followed.exitCode === 76) {
      throw new ChannelAUnavailableError(
        workspaceTransferUnreachableMessage(this.transferConnectSeconds),
      );
    }
    if (followed.stdout.includes(stalledMarker) || followed.exitCode === 75) {
      throw new ChannelAUnavailableError(
        workspaceTransferStalledMessage(this.transferStallSeconds),
      );
    }
    if (followed.stdout.includes(integrityMarker) || followed.exitCode === 74) {
      throw new ChannelAUnavailableError("Workspace file source failed integrity verification.");
    }
    const prefix = `${okMarker}\t`;
    const markerIndex = followed.stdout.indexOf(prefix);
    if (followed.exitCode !== 0 || markerIndex < 0) {
      throw new ChannelAUnavailableError("Workspace file import is temporarily unavailable.");
    }
    // The job put the file in place (or found it there) and recorded what it
    // did; every reader reports exactly that.
    const outcome = followed.stdout
      .slice(markerIndex + prefix.length)
      .split("\n")[0]
      ?.trim();
    if (outcome !== "created" && outcome !== "replaced" && outcome !== "replayed") {
      throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
    }
    if (!options.keepResult) await this.removeWorkspaceTransfer(dir);
    return await this.importedStep(destinationPath, req.sizeBytes, expectedSha256, outcome);
  }

  /** Report one finished import, with the change it made to the workspace. */
  private async importedStep(
    destinationPath: string,
    sizeBytes: number,
    sha256: string,
    outcome: "created" | "replaced" | "replayed",
  ): Promise<WorkspaceFileImportStep> {
    const replayed = outcome === "replayed";
    if (!replayed) {
      this.revision++;
      await this.emitFsChanged(
        [
          {
            path: destinationPath,
            kind: outcome === "created" ? "created" : "modified",
            isDir: false,
            sizeBytes,
          },
        ],
        "write",
      );
    }
    return {
      state: "completed",
      receipt: { destinationPath, sizeBytes, sha256, replayed, revision: this.revision },
    };
  }

  /** Remove the finished import job of `operationId` (see the `keepResult`
   * option of {@link beginWorkspaceFileImport}), once its result is
   * recorded. Removing an absent job is a no-op; one still running is
   * stopped. */
  async finishWorkspaceFileImport(operationId: string): Promise<void> {
    const machine = await this.directMachine("fetch");
    if (machine)
      return await this.finishDirectImport(machine, workspaceImportOperationId(operationId));
    let dir: string;
    try {
      dir = workspaceTransferDirectory("import", workspaceImportOperationId(operationId));
    } catch {
      throw new ChannelAValidationError("workspace import operation id is invalid");
    }
    await this.removeWorkspaceTransfer(dir);
  }

  /**
   * Follow the transfer job in `dir` until it ends, or until `waitMs` passes
   * (then `running`, with the job's `meta` line). A launch that has not
   * claimed its directory yet counts as running. A job that is gone or was
   * lost (its sandbox restarted or its process ended) ends here with a
   * {@link WorkspaceTransferGoneError}: it is removed, with `cleanup`, so
   * trying again starts afresh. A job that is gone may also have finished and
   * been removed by another request after it made the result durable, so a
   * caller that joined a running job checks that before reporting it lost. A
   * failed job is removed here; a successful one stays until its caller has
   * made the result durable and removes it.
   */
  private async followWorkspaceTransfer(input: {
    dir: string;
    frame: string;
    progress: string;
    cleanup?: string;
    waitMs?: number;
  }): Promise<
    | { kind: "running"; transferredBytes: number; meta: string | null }
    | { kind: "done"; exitCode: number; stdout: string }
  > {
    const deadline = input.waitMs === undefined ? Infinity : Date.now() + input.waitMs;
    for (;;) {
      const waitSeconds = Math.max(
        0,
        Math.min(WORKSPACE_TRANSFER_POLL_SECONDS, Math.floor((deadline - Date.now()) / 1_000)),
      );
      // A request that follows a transfer keeps going while it moves.
      this.extendDeadline?.((waitSeconds + 60) * 1_000 + WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS);
      const result = await this.runReadOnly({
        cmd: internalBashCommand(
          workspaceTransferPollScript({
            dir: input.dir,
            frame: input.frame,
            waitSeconds,
            progress: input.progress,
          }),
        ),
        yieldTimeMs: (waitSeconds + 30) * 1_000,
        maxOutputTokens: 2_048,
      });
      const state =
        result.sessionId === undefined && result.exitCode === 0
          ? parseWorkspaceTransferPoll(result.stdout, input.frame)
          : null;
      if (!state) {
        throw new ChannelAUnavailableError("Workspace file transfer status is unavailable.");
      }
      if (state.kind === "done") {
        if (state.exitCode !== 0) await this.removeWorkspaceTransfer(input.dir, input.cleanup);
        return state;
      }
      if (state.kind === "absent" || state.kind === "lost") {
        await this.removeWorkspaceTransfer(input.dir, input.cleanup);
        throw new WorkspaceTransferGoneError(state.kind);
      }
      if (Date.now() >= deadline) {
        return {
          kind: "running",
          transferredBytes: state.kind === "running" ? state.transferredBytes : 0,
          meta: parseWorkspaceTransferMeta(result.stdout, input.frame),
        };
      }
    }
  }

  /** Stop a transfer job if it still runs and remove it, with `cleanup`. */
  private async removeWorkspaceTransfer(
    dir: string | readonly string[],
    cleanup?: string,
  ): Promise<void> {
    try {
      await this.runSynchronous({
        cmd: internalBashCommand(workspaceTransferRemoveScript(dir, cleanup)),
        maxOutputTokens: 256,
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      // A job left behind is replaced by the next launch for its operation.
    }
  }
}
