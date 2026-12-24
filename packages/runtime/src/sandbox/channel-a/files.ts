import type {
  FsChangedPayload,
  FsDeleteRequest,
  FsDeleteResponse,
  FsListRequest,
  FsListResponse,
  FsMkdirRequest,
  FsMkdirResponse,
  FsMoveRequest,
  FsMoveResponse,
  FsReadRequest,
  FsReadResponse,
  FsTreeNode,
  FsWriteRequest,
  FsWriteResponse,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import type { SandboxChannelAService } from "../channel-a";
import { confinedFileReadCommand, parseConfinedFileRead } from "../confined-file-read";
import {
  isConnectedMachineAbsolutePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import {
  WRITE_FILES_COMMAND_MAX_BYTES,
  type WriteFilesOutput,
  type WriteFilesScriptDirectory,
  type WriteFilesScriptFile,
  directoryCheckFragment,
  directoryCreateFragment,
  fileCheckFragment,
  filePutFragment,
  parseWriteFilesOutput,
  quotedByteLength,
  writeFilesPrelude,
  writeFilesScript,
} from "../write-files-script";
import { ChannelACommands, internalBashCommand, isNonReplayableCommandFault } from "./commands";
import {
  ChannelAConflictError,
  ChannelANotFoundError,
  ChannelAPartialMutationError,
  ChannelAUnavailableError,
  ChannelAUnsupportedError,
  ChannelAValidationError,
} from "./errors";
import { findTypeToNode, mtimeToMs, safeInt, safeOctal, sniffBinary, sortTree } from "./file-kinds";
import { FS_LIST_MAX_OUTPUT_BYTES, FS_LIST_TRUNCATED_MARKER, NUL } from "./framing";
import {
  PORTABLE_DESCRIPTOR_FUNCTIONS,
  PORTABLE_REALPATH_EXISTING_FUNCTION,
  PORTABLE_SHA256_FILE_FUNCTION,
} from "./shell-functions";
import type { FsWriteFilesRequest, FsWriteFilesResponse, SandboxFilePathOptions } from "./types";
import {
  assertSafePruneDirectoryName,
  assertSafeRelPath,
  assertSafeRelPathOrRoot,
  basename,
  dirnameAbs,
  dirnameRel,
  isDefinitePathNotFoundError,
  isWorkspaceEscapeError,
  strictWorkspaceRelativePath,
  stripDotSlash,
} from "./workspace-paths";
import { shellQuote } from "@opengeni/contracts/values";

/** Lists, reads, writes, moves and deletes files of the workspace. @internal */
export class ChannelAFiles extends ChannelACommands {
  // ════════════════════════════ FileSystem (A2) ═════════════════════════════

  async fsList(req: FsListRequest): Promise<FsListResponse> {
    return await this.fsListInternal(req, []);
  }

  /**
   * Worker-only fast path for a bounded whole-workspace index. Matching
   * directory nodes are emitted but pruned by `find` before descent, so residue
   * such as node_modules cannot consume the result budget. The public fs/list
   * wire remains unchanged; interactive callers still expand every directory
   * they explicitly request.
   */
  async fsListPruned(
    req: FsListRequest,
    pruneDirectoryNames: readonly string[],
  ): Promise<FsListResponse> {
    return await this.fsListInternal(req, pruneDirectoryNames);
  }

  private async fsListInternal(
    req: FsListRequest,
    pruneDirectoryNames: readonly string[],
  ): Promise<FsListResponse> {
    this.assertFileSystemRoute(req.route);
    const root = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const pruneNames = [...new Set(pruneDirectoryNames)].map(assertSafePruneDirectoryName);
    if (pruneNames.length === 0 && this.session.listDir && Math.max(req.depth, 1) === 1) {
      try {
        return await this.fsListFromNativeListDir(req);
      } catch (error) {
        if (isNonReplayableCommandFault(error)) throw error;
        // Native listing is an accelerator. The find/exec path remains the
        // authoritative Channel-A contract when the provider listing fails.
      }
    }
    // A single bounded command (NUL-delimited) builds the whole subtree in one
    // round-trip. Prefer GNU find's -printf on the Ubuntu-based images; on
    // macOS/BSD, use a depth-bounded Bash glob walker because their find has no
    // -mindepth/-maxdepth/-printf contract.
    const findRoot = ".";
    const depthArg = Math.max(1, req.depth);
    const maxCommandEntries = req.maxEntries + 1;
    const gnuPrint = `-printf '%y\\t%s\\t%T@\\t%m\\t%p\\0'`;
    const gnuSelector = pruneNames.length
      ? `\\( -type d \\( ${pruneNames.map((name) => `-name ${shellQuote(name)}`).join(" -o ")} \\) ${gnuPrint} -prune \\) -o ${gnuPrint}`
      : gnuPrint;
    const gnuVisibleSelector = req.includeHidden
      ? gnuSelector
      : `\\( -path '*/.*' -prune \\) -o \\( ${gnuSelector} \\)`;
    const gnuFind = `find ${findRoot} -mindepth 1 -maxdepth ${depthArg} \\( ${gnuVisibleSelector} \\) 2>/dev/null`;
    const portableHiddenGuard = req.includeHidden
      ? ""
      : `if [[ "$base" == .* ]]; then continue; fi;`;
    const portablePruneCase = pruneNames.length
      ? `case "$base" in ${pruneNames.map(shellQuote).join("|")}) pruned=1 ;; *) pruned=0 ;; esac;`
      : "pruned=0;";
    // Whole-workspace capture deliberately omits optional metadata on the
    // portable branch: stock macOS/BSD would otherwise fork wc/date/stat for
    // every entry. Interactive depth-1 browsing retains the historical
    // metadata because its bounded directory fan-out is small.
    const portableTypeAndMetadata = pruneNames.length
      ? [
          `if [ -L "$p" ]; then t=l; elif [ -d "$p" ]; then t=d; elif [ -f "$p" ]; then t=f; else t=o; fi;`,
          `printf '%s\\t\\t\\t\\t%s\\0' "$t" "$p";`,
        ]
      : [
          `if [ -L "$p" ]; then t=l; size=0; elif [ -d "$p" ]; then t=d; size=0; elif [ -f "$p" ]; then t=f; size=$(wc -c < "$p" | tr -d ' '); else t=o; size=0; fi;`,
          `mtime=$(date -r "$p" +%s 2>/dev/null || stat -c %Y "$p" 2>/dev/null || echo 0);`,
          `mode=$(stat -f %Lp "$p" 2>/dev/null || stat -c %a "$p" 2>/dev/null || echo 0);`,
          `printf '%s\\t%s\\t%s\\t%s\\t%s\\0' "$t" "$size" "$mtime" "$mode" "$p";`,
        ];
    const portableWalk = [
      "shopt -s nullglob dotglob; count=0; stop=0;",
      'walk() { local dir="$1" level="$2" p base t size mtime mode pruned;',
      'for p in "$dir"/*; do [ "$stop" -eq 1 ] && return; base=${p##*/};',
      portableHiddenGuard,
      ...portableTypeAndMetadata,
      `count=$((count + 1)); if [ "$count" -ge ${maxCommandEntries} ]; then stop=1; return; fi;`,
      portablePruneCase,
      `if [ "$t" = d ] && [ "$pruned" -eq 0 ] && [ "$level" -lt ${depthArg} ]; then walk "$p" $((level + 1)); fi;`,
      "done; }; walk . 1",
    ].join(" ");
    // Capability selection lives inside the confined command. Even a BSD/macOS
    // box therefore pays exactly one provider round-trip, and an empty GNU
    // listing cannot be mistaken for a failed capability probe.
    const rawFindCommand = [
      `if find --version >/dev/null 2>&1 && head -z -n 0 </dev/null >/dev/null 2>&1; then`,
      `${gnuFind};`,
      "else",
      `${portableWalk};`,
      "fi",
    ].join(" ");
    const boundedOutput = [
      "LC_ALL=C; bytes=0; records=0; truncated=0;",
      "while IFS= read -r -d '' record; do",
      "record_bytes=${#record};",
      `if [ "$records" -ge ${req.maxEntries} ] || [ $((bytes + record_bytes + 1)) -gt ${FS_LIST_MAX_OUTPUT_BYTES} ]; then truncated=1; break; fi;`,
      "printf '%s\\0' \"$record\"; bytes=$((bytes + record_bytes + 1)); records=$((records + 1));",
      "done;",
      `if [ "$truncated" -eq 1 ]; then printf '%s\\0' ${shellQuote(FS_LIST_TRUNCATED_MARKER)}; fi`,
    ].join(" ");
    const findCommand = [
      `{ ${rawFindCommand}; } | { ${boundedOutput}; };`,
      "producer_status=${PIPESTATUS[0]};",
      `if [ "$producer_status" -ne 0 ] && [ "$producer_status" -ne 141 ]; then printf '%s\\0' ${shellQuote(FS_LIST_TRUNCATED_MARKER)}; fi`,
    ].join(" ");
    const { stdout, exitCode } = await this.runInConfinedDirectory(root, {
      cmd: internalBashCommand(findCommand),
      yieldTimeMs: 10_000,
      maxOutputTokens: Math.ceil(FS_LIST_MAX_OUTPUT_BYTES / 4) + 1_024,
    });
    if (exitCode !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file list.",
      );
    }

    const entries = stdout.split(NUL).filter((s) => s.length > 0);
    const transportTruncated = entries.at(-1) === FS_LIST_TRUNCATED_MARKER;
    if (transportTruncated) entries.pop();
    const rootNode: FsTreeNode = {
      name: basename(root) || (root === "" ? "" : root),
      path: root,
      type: "dir",
      sizeBytes: null,
      mtimeMs: null,
      mode: null,
      children: [],
      truncated: false,
    };
    // Index nodes by path for O(1) parent attach.
    const byPath = new Map<string, FsTreeNode>();
    byPath.set(root, rootNode);
    let count = 0;
    let truncated = transportTruncated;
    for (const entry of entries) {
      if (count >= req.maxEntries) {
        truncated = true;
        break;
      }
      const parts = entry.split("\t");
      if (parts.length < 5) continue;
      const [typeChar, sizeStr, mtimeStr, modeStr, ...pathParts] = parts;
      const rawPath = pathParts.join("\t");
      const relPath = stripDotSlash(rawPath, root, this.workspaceRoot);
      const node: FsTreeNode = {
        name: basename(relPath),
        path: relPath,
        type: findTypeToNode(typeChar ?? ""),
        sizeBytes: typeChar === "d" ? null : safeInt(sizeStr),
        mtimeMs: mtimeToMs(mtimeStr),
        mode: safeOctal(modeStr),
        ...(typeChar === "d" ? { children: [] as FsTreeNode[] } : {}),
        truncated: false,
      };
      byPath.set(relPath, node);
      count++;
    }
    // Second pass: attach each node to its parent (parents always present
    // because find emits ancestors before descendants at increasing depth).
    for (const [path, node] of byPath) {
      if (path === root) continue;
      const parentPath = dirnameRel(path, root);
      const parent = byPath.get(parentPath) ?? rootNode;
      (parent.children ??= []).push(node);
    }
    sortTree(rootNode);
    return { root: rootNode, revision: this.revision, truncated };
  }

  async fsRead(req: FsReadRequest, options: SandboxFilePathOptions = {}): Promise<FsReadResponse> {
    this.assertFileSystemRoute(req.route);
    if (options.pathScope === "shell" && !req.workspaceOnly) {
      const path = this.shellFilePath(req.path);
      // A Connected Machine reads host paths natively. A managed box's native
      // read confines to the workspace, so read through its shell instead.
      return this.fileReadScope === "machine"
        ? await this.readFileAt(path, req)
        : await this.fsReadViaExec(path, req, { confine: false });
    }
    if (req.workspaceOnly) {
      const canonical = assertSafeRelPath(req.path, this.workspaceRoot);
      const relative = isConnectedMachineAbsolutePath(canonical)
        ? relativeConnectedMachinePath(this.workspaceRoot, canonical)
        : canonical;
      if (!relative || /[\u0000-\u001f\u007f\\]/u.test(relative)) {
        throw new ChannelAValidationError("invalid workspace file path");
      }
      const result = await this.runReadOnly({
        cmd: confinedFileReadCommand(this.workspaceRoot, relative, req.maxBytes),
        login: false,
        maxOutputTokens: Math.ceil((req.maxBytes * 4) / 3) + 1024,
      });
      if (result.exitCode === 66) throw new ChannelANotFoundError("workspace file not found");
      if (result.exitCode === 67) {
        throw new ChannelAValidationError("workspace file path must not contain symlinks");
      }
      const bytes =
        result.sessionId === undefined && result.exitCode === 0
          ? parseConfinedFileRead(result.stdout, req.maxBytes)
          : null;
      if (!bytes)
        throw new ChannelAUnavailableError(
          "Confined workspace reads are unavailable on this provider.",
        );
      return this.shapeRead(canonical, Buffer.from(bytes), req);
    }
    const path =
      this.fileReadScope === "machine" && isConnectedMachineAbsolutePath(req.path)
        ? resolveConnectedMachinePath(this.workspaceRoot, req.path)
        : assertSafeRelPath(req.path, this.workspaceRoot);
    return await this.readFileAt(path, req);
  }

  private async readFileAt(path: string, req: FsReadRequest): Promise<FsReadResponse> {
    if (!this.session.readFile) {
      // No native readFile: read an exact descriptor through exec, retaining
      // workspace confinement for managed providers.
      return await this.fsReadViaExec(path, req);
    }
    let raw: string | Uint8Array;
    try {
      raw = await this.session.readFile({
        path: this.fileReadPath(path),
        maxBytes: req.maxBytes,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      // A provider guard is the final race-safe check after our preflight. Never
      // bypass it through exec: that would turn an in-workspace symlink into an
      // arbitrary read outside the workspace root.
      if (isWorkspaceEscapeError(error)) {
        throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
      }
      if (isDefinitePathNotFoundError(error)) {
        throw new ChannelANotFoundError(`file not found: ${path}`);
      }
      // A native provider read can fail while exec on the same live box remains
      // healthy. The descriptor path below uses the same scope and is binary-safe,
      // so use it as a single recovery path. Unknown provider failures must never
      // be downgraded into a false 404.
      if (this.session.exec || this.session.execCommand) {
        return await this.fsReadViaExec(path, req);
      }
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw);
    return this.shapeRead(path, bytes, req);
  }

  /** Binary-safe fallback for sessions without native reads. Match the resolved
   * path to the open descriptor's inode before reading; managed providers also
   * require that path to remain beneath the workspace. */
  private async fsReadViaExec(
    path: string,
    req: FsReadRequest,
    { confine = this.fileReadScope === "workspace" }: { confine?: boolean } = {},
  ): Promise<FsReadResponse> {
    const root = this.providerWorkspaceRoot();
    const abs = !confine && isConnectedMachineAbsolutePath(path) ? path : this.fileReadPath(path);
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_DESCRIPTOR_FUNCTIONS,
      ...(confine
        ? [
            `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
          ]
        : []),
      `exec 3<${shellQuote(abs)} || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      ...(confine
        ? [
            `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
          ]
        : []),
      `test -f "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `opened_identity=$(opengeni_fd_identity 3) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `target_identity=$(opengeni_path_identity "$target") || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `test "$opened_identity" = "$target_identity" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `printf '__OPENGENI_FS_READ_OK__\\n'`,
      `head -c ${req.maxBytes} <&3 | base64 | tr -d '\\n'`,
    ].join("; ");
    let result: Awaited<ReturnType<SandboxChannelAService["run"]>>;
    try {
      result = await this.runReadOnly({
        cmd: internalBashCommand(script),
        maxOutputTokens: Math.ceil((req.maxBytes * 4) / 3) + 1_024,
      });
    } catch (error) {
      if (error instanceof ChannelAUnsupportedError || isNonReplayableCommandFault(error))
        throw error;
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const { stdout, exitCode, sessionId } = result;
    if (sessionId !== undefined) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    if (stdout.includes("__OPENGENI_FS_ESCAPE__") || exitCode === 67) {
      throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
    }
    if (stdout.includes("__OPENGENI_FS_NOT_FOUND__") || exitCode === 66) {
      throw new ChannelANotFoundError(`file not found: ${path}`);
    }
    const prefix = "__OPENGENI_FS_READ_OK__\n";
    const successIndex = stdout.indexOf(prefix);
    if (successIndex < 0 || exitCode !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const bytes = Buffer.from(
      stdout.slice(successIndex + prefix.length).replace(/\n/g, ""),
      "base64",
    );
    return this.shapeRead(path, bytes, req);
  }

  private shapeRead(path: string, bytes: Buffer, req: FsReadRequest): FsReadResponse {
    bytes = bytes.subarray(0, req.maxBytes);
    const truncated = bytes.byteLength >= req.maxBytes;
    const isBinary = sniffBinary(bytes);
    const encoding = req.encoding === "base64" || isBinary ? "base64" : "utf8";
    const content = encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8");
    return {
      path,
      encoding,
      content,
      sizeBytes: bytes.byteLength,
      truncated,
      isBinary,
      revision: this.revision,
    };
  }

  async fsWrite(req: FsWriteRequest): Promise<FsWriteResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    const bytes =
      req.encoding === "base64"
        ? Buffer.from(req.content, "base64")
        : Buffer.from(req.content, "utf8");

    await this.assertConfinedMutationParent(path, {
      allowMissingParents: req.createParents,
      rejectFinalSymlink: true,
    });

    if (!req.overwrite) {
      const { exitCode } = await this.runReadOnly({
        cmd: `test -e ${shellQuote(abs)} || test -L ${shellQuote(abs)}`,
      });
      if (exitCode === 0) {
        throw new ChannelAConflictError(`path exists and overwrite is false: ${path}`);
      }
      if (exitCode !== 1)
        throw new ChannelAUnavailableError("Workspace path existence could not be established.");
    }
    if (req.createParents) {
      const dir = dirnameAbs(abs);
      if (dir) {
        const result = await this.runSynchronous({ cmd: `mkdir -p ${shellQuote(dir)}` });
        if (result.exitCode !== 0)
          throw new ChannelAValidationError(
            `failed to create parent directory: ${result.stderr || result.exitCode}`,
          );
      }
      await this.assertConfinedMutationParent(path, {
        allowMissingParents: false,
        rejectFinalSymlink: true,
      });
    }
    // Large payloads must not become a shell argument. Provider writes carry
    // bytes out of band; native agents use a verified chunked transaction.
    // A failed mutation is never replayed through a second write path.
    if (bytes.byteLength > 64 * 1024 && !this.runAs && this.session.writeFile) {
      await this.session.writeFile({ path: abs, content: bytes, createParents: req.createParents });
    } else {
      // base64-decode heredoc — raw + binary capable, single round-trip, last-
      // writer-wins (the I4 default; no read-modify-write race because we write
      // the whole file). A non-existent parent with createParents:false surfaces a
      // non-zero exit -> 400.
      const b64 = bytes.toString("base64");
      const { exitCode, stderr } = await this.runSynchronous({
        cmd: `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(abs)}`,
      });
      if (exitCode !== 0) {
        // A failed shell write can already have changed bytes. Never replay it
        // through the editor (nor use observation loss to select another path).
        throw new ChannelAValidationError(
          `failed to write ${path}: ${stderr || `exit ${exitCode}`}`,
        );
      }
    }
    this.revision++;
    await this.emitFsChanged(
      [{ path, kind: "modified", isDir: false, sizeBytes: bytes.byteLength }],
      "write",
    );
    return { path, sizeBytes: bytes.byteLength, revision: this.revision };
  }

  /**
   * Create every missing file beneath one workspace-relative directory in as
   * few provider commands as possible, normally one. Nothing is replaced: an
   * existing regular file with the same bytes is reported unchanged, while any
   * other entry at a file path, a symbolic link on the directory path, or a
   * path resolving outside the workspace fails before anything is written.
   * A failed write can leave earlier files of the request in place (a later
   * batch of a large request, or a later file of one batch); it then fails
   * with ChannelAPartialMutationError. Repeating a request after any failure
   * is safe because files it already wrote are reported unchanged.
   */
  async fsWriteFiles(req: FsWriteFilesRequest): Promise<FsWriteFilesResponse> {
    this.assertFileSystemRoute(req.route);
    const plan = this.planWriteFiles(req);
    const prelude = writeFilesPrelude({
      root: this.providerWorkspaceRoot(),
      realpathFunction: PORTABLE_REALPATH_EXISTING_FUNCTION,
      sha256Function: PORTABLE_SHA256_FILE_FUNCTION,
    });
    // A runAs wrapper quotes the command twice more, multiplying each quote.
    const budget = this.runAs
      ? Math.floor(WRITE_FILES_COMMAND_MAX_BYTES / 4)
      : WRITE_FILES_COMMAND_MAX_BYTES;
    // Prelude, the bash -c wrapper, and the trailing marker.
    const fixedCost = prelude.reduce((total, line) => total + quotedByteLength(line), 0) + 256;
    const written = new Set<number>();
    const unchanged = new Set<number>();
    const createdDirectories = new Set<number>();
    const emittedSeparately = new Set<number>();
    const scriptFile = (file: PlannedWriteFile, withContent: boolean): WriteFilesScriptFile => ({
      index: file.index,
      providerPath: file.providerPath,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      ...(withContent ? { base64: file.base64 } : {}),
    });
    // "directories" packs only the files' parent directories into write
    // commands, leaving the files themselves out of the batches.
    const pack = (files: readonly PlannedWriteFile[], mode: "check" | "write" | "directories") => {
      const batches: { files: PlannedWriteFile[]; directories: Set<number> }[] = [];
      const oversize: PlannedWriteFile[] = [];
      let current: { files: PlannedWriteFile[]; directories: Set<number> } | null = null;
      let cost = 0;
      const directoryCost = (index: number) => {
        const directory = plan.directories[index]!;
        return (
          quotedByteLength(directoryCheckFragment(directory)) +
          (mode === "check" ? 0 : quotedByteLength(directoryCreateFragment(directory)))
        );
      };
      for (const file of files) {
        const fileCost =
          mode === "directories"
            ? 0
            : quotedByteLength(fileCheckFragment(scriptFile(file, false), mode)) +
              (mode === "write" ? quotedByteLength(filePutFragment(scriptFile(file, true))) : 0);
        const standalone =
          fixedCost +
          fileCost +
          file.chain.reduce((total, index) => total + directoryCost(index), 0);
        if (standalone > budget) {
          oversize.push(file);
          continue;
        }
        const added = file.chain
          .filter((index) => !current?.directories.has(index))
          .reduce((total, index) => total + directoryCost(index), 0);
        if (current && cost + fileCost + added > budget) {
          batches.push(current);
          current = null;
        }
        if (!current) {
          current = { files: [], directories: new Set() };
          cost = fixedCost;
        }
        for (const index of file.chain) {
          if (current.directories.has(index)) continue;
          current.directories.add(index);
          cost += directoryCost(index);
        }
        if (mode !== "directories") current.files.push(file);
        cost += fileCost;
      }
      if (current) batches.push(current);
      return { batches, oversize };
    };
    const command = (
      mode: "check" | "write",
      batch: { files: PlannedWriteFile[]; directories: Set<number> },
    ): string => {
      const cmd = internalBashCommand(
        writeFilesScript({
          prelude,
          mode,
          directories: [...batch.directories]
            .sort((left, right) => left - right)
            .map((index) => plan.directories[index]!),
          files: batch.files.map((file) => scriptFile(file, mode === "write")),
        }),
      );
      if (Buffer.byteLength(cmd, "utf8") > budget) {
        throw new Error("workspace file batch exceeded its command budget");
      }
      return cmd;
    };
    const execute = async (
      mode: "check" | "write",
      batch: { files: PlannedWriteFile[]; directories: Set<number> },
    ): Promise<WriteFilesOutput> => {
      const cmd = command(mode, batch);
      const result =
        mode === "check" ? await this.runReadOnly({ cmd }) : await this.runSynchronous({ cmd });
      const output = parseWriteFilesOutput(result.stdout);
      for (const index of output.written) written.add(index);
      for (const index of output.same) unchanged.add(index);
      for (const index of output.createdDirectories) createdDirectories.add(index);
      const reported = new Set([...output.same, ...output.missing, ...output.written]);
      if (
        output.failure ||
        !output.complete ||
        result.exitCode !== 0 ||
        batch.files.some((file) => !reported.has(file.index))
      ) {
        throw this.writeFilesError(plan, output, result.stderr);
      }
      return output;
    };

    try {
      const whole = pack(plan.files, "write");
      if (whole.oversize.length === 0 && whole.batches.length === 1) {
        await execute("write", whole.batches[0]!);
      } else {
        // Too large for one command: prove every path first with read-only
        // checks, then create only the missing files.
        const checks = pack(plan.files, "check");
        // A path whose directory chain alone overflows a command could never
        // be proven or written; refuse the request instead of skipping it.
        const unverifiable = checks.oversize[0];
        if (unverifiable) {
          throw new ChannelAValidationError(
            `path is too deep to verify in one command: ${unverifiable.workspacePath}`,
          );
        }
        const missing = new Set<number>();
        for (const batch of checks.batches) {
          for (const index of (await execute("check", batch)).missing) missing.add(index);
        }
        const remaining = pack(
          plan.files.filter((file) => missing.has(file.index)),
          "write",
        );
        for (const batch of remaining.batches) await execute("write", batch);
        // A large file's directories are created by the checked script too, so
        // they are confined, announced, and count toward createdDirectory.
        // A chain too long even for that is left to the single-file path.
        for (const batch of pack(remaining.oversize, "directories").batches) {
          await execute("write", batch);
        }
        // A file too large to inline takes the single-file path, which moves
        // bytes out of band when the provider can. It emits its own change.
        for (const file of remaining.oversize) {
          await this.fsWrite({
            path: file.workspacePath,
            content: file.base64,
            encoding: "base64",
            overwrite: false,
            createParents: true,
          });
          written.add(file.index);
          emittedSeparately.add(file.index);
        }
      }
    } catch (error) {
      await this.emitWriteFilesChanges(plan, written, createdDirectories, emittedSeparately).catch(
        () => undefined,
      );
      if (isNonReplayableCommandFault(error)) throw error;
      if (written.size > 0 && !(error instanceof ChannelAPartialMutationError)) {
        throw new ChannelAPartialMutationError(
          "Workspace file batch failed after some files were written; inspect the applied files before further changes",
          { cause: error },
        );
      }
      throw error;
    }
    await this.emitWriteFilesChanges(plan, written, createdDirectories, emittedSeparately);
    return {
      directory: plan.directory,
      written: plan.files.filter((file) => written.has(file.index)).map((file) => file.requestPath),
      unchanged: plan.files
        .filter((file) => unchanged.has(file.index) && !written.has(file.index))
        .map((file) => file.requestPath),
      createdDirectory: createdDirectories.has(plan.directoryIndex),
      revision: this.revision,
    };
  }

  private planWriteFiles(req: FsWriteFilesRequest): WriteFilesPlan {
    const directory = strictWorkspaceRelativePath(req.directory, "directory");
    if (req.files.length === 0) throw new ChannelAValidationError("files are required");
    const directoryPaths = new Map<string, number>();
    const directorySegments = directory.split("/");
    const ancestors: string[] = [];
    for (let depth = 1; depth <= directorySegments.length; depth += 1) {
      ancestors.push(directorySegments.slice(0, depth).join("/"));
    }
    const filePaths = new Set<string>();
    const prepared = req.files.map((file) => {
      const requestPath = strictWorkspaceRelativePath(file.path, "file");
      const workspacePath = `${directory}/${requestPath}`;
      if (filePaths.has(workspacePath)) {
        throw new ChannelAValidationError(`duplicate file path: ${requestPath}`);
      }
      filePaths.add(workspacePath);
      const bytes =
        file.encoding === "base64"
          ? Buffer.from(file.content, "base64")
          : Buffer.from(file.content, "utf8");
      const segments = workspacePath.split("/");
      const parents: string[] = [];
      for (let depth = 1; depth < segments.length; depth += 1) {
        parents.push(segments.slice(0, depth).join("/"));
      }
      return { requestPath, workspacePath, bytes, parents };
    });
    const allDirectories = new Set<string>(ancestors);
    for (const file of prepared) for (const parent of file.parents) allDirectories.add(parent);
    for (const path of allDirectories) {
      if (filePaths.has(path)) {
        throw new ChannelAValidationError(`path is both a file and a directory: ${path}`);
      }
    }
    // Parents precede children, so creation runs shallowest first.
    const ordered = [...allDirectories].sort(
      (left, right) => left.split("/").length - right.split("/").length || (left < right ? -1 : 1),
    );
    const directories = ordered.map((workspacePath, index) => {
      directoryPaths.set(workspacePath, index);
      return { index, workspacePath, providerPath: this.joinRoot(workspacePath) };
    });
    const files = prepared.map((file, index) => ({
      index,
      requestPath: file.requestPath,
      workspacePath: file.workspacePath,
      providerPath: this.joinRoot(file.workspacePath),
      sizeBytes: file.bytes.byteLength,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      base64: file.bytes.toString("base64"),
      chain: file.parents.map((parent) => directoryPaths.get(parent)!),
    }));
    return { directory, directories, files, directoryIndex: directoryPaths.get(directory)! };
  }

  private writeFilesError(plan: WriteFilesPlan, output: WriteFilesOutput, stderr: string): Error {
    const failure = output.failure;
    const target = failure?.target
      ? failure.target.kind === "file"
        ? plan.files[failure.target.index]?.workspacePath
        : plan.directories[failure.target.index]?.workspacePath
      : undefined;
    const detail = stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : "";
    switch (failure?.code) {
      case "CONFLICT":
        return new ChannelAConflictError(
          `path exists with different content and was not overwritten: ${target ?? "unknown"}`,
        );
      case "UNVERIFIED":
        return new ChannelAConflictError(
          `path exists and could not be compared, so it was not overwritten: ${target ?? "unknown"}`,
        );
      case "NOT_DIR":
        return new ChannelAConflictError(
          `path exists and is not a directory: ${target ?? "unknown"}`,
        );
      case "SYMLINK":
        return new ChannelAValidationError(
          `directory path must not be a symbolic link: ${target ?? "unknown"}`,
        );
      case "ESCAPE":
        return new ChannelAValidationError(
          `path resolves outside workspace: ${target ?? "unknown"}`,
        );
      case "WRITE_FAILED":
        return new ChannelAValidationError(`failed to write ${target ?? "unknown"}${detail}`);
      case "NOT_FOUND":
        if (!target) return new ChannelANotFoundError("workspace root not found");
        break;
      default:
        break;
    }
    return new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  private async emitWriteFilesChanges(
    plan: WriteFilesPlan,
    written: ReadonlySet<number>,
    createdDirectories: ReadonlySet<number>,
    emittedSeparately: ReadonlySet<number>,
  ): Promise<void> {
    const changes: FsChangedPayload["changes"] = [
      ...plan.directories
        .filter((directory) => createdDirectories.has(directory.index))
        .map((directory) => ({
          path: directory.workspacePath,
          kind: "created" as const,
          isDir: true,
          sizeBytes: null,
        })),
      ...plan.files
        .filter((file) => written.has(file.index) && !emittedSeparately.has(file.index))
        .map((file) => ({
          path: file.workspacePath,
          kind: "created" as const,
          isDir: false,
          sizeBytes: file.sizeBytes,
        })),
    ];
    if (changes.length === 0) return;
    this.revision++;
    await this.emitFsChanged(changes, "write");
  }

  protected async writePlacementPrivate(path: string, content: string): Promise<void> {
    const write =
      this.session.writePlacementPrivate?.bind(this.session) ??
      this.session.writeFile?.bind(this.session);
    if (!write) {
      throw new ChannelAUnsupportedError("the box cannot stage private workspace-import authority");
    }
    try {
      await write({
        path,
        content,
        createParents: true,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      throw new ChannelAUnavailableError("Workspace file import could not be staged.");
    }
  }

  async fsDelete(req: FsDeleteRequest): Promise<FsDeleteResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    await this.assertConfinedMutationParent(path, {
      allowMissingParents: false,
      rejectFinalSymlink: false,
    });
    const flag = req.recursive ? "-rf" : "-f";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `rm ${flag} ${shellQuote(abs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(
        `failed to delete ${path}: ${stderr || `exit ${exitCode}`}`,
      );
    }
    this.revision++;
    await this.emitFsChanged([{ path, kind: "deleted", isDir: false, sizeBytes: null }], "write");
    return { revision: this.revision };
  }

  async fsMove(req: FsMoveRequest): Promise<FsMoveResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const newPath = assertSafeRelPath(req.newPath, this.workspaceRoot);
    const abs = this.joinRoot(path);
    const newAbs = this.joinRoot(newPath);

    await this.assertConfinedMutationParent(path, {
      allowMissingParents: false,
      rejectFinalSymlink: false,
    });
    await this.assertConfinedMutationParent(newPath, {
      allowMissingParents: req.createParents,
      rejectFinalSymlink: true,
    });

    if (!req.overwrite) {
      const { exitCode } = await this.runReadOnly({
        cmd: `test -e ${shellQuote(newAbs)} || test -L ${shellQuote(newAbs)}`,
      });
      if (exitCode === 0) {
        throw new ChannelAConflictError(`destination exists and overwrite is false: ${newPath}`);
      }
      if (exitCode !== 1)
        throw new ChannelAUnavailableError(
          "Workspace destination existence could not be established.",
        );
    }
    if (req.createParents) {
      const dir = dirnameAbs(newAbs);
      if (dir) {
        const result = await this.runSynchronous({ cmd: `mkdir -p ${shellQuote(dir)}` });
        if (result.exitCode !== 0)
          throw new ChannelAValidationError(
            `failed to create parent directory: ${result.stderr || result.exitCode}`,
          );
      }
      await this.assertConfinedMutationParent(newPath, {
        allowMissingParents: false,
        rejectFinalSymlink: true,
      });
    }
    // -f only when overwrite — otherwise a clobber would silently succeed past
    // the guard above on a race. A missing source surfaces a non-zero exit -> 400.
    const flag = req.overwrite ? "-f " : "";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `mv ${flag}${shellQuote(abs)} ${shellQuote(newAbs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(
        `failed to move ${path} -> ${newPath}: ${stderr || `exit ${exitCode}`}`,
      );
    }
    this.revision++;
    await this.emitFsChanged(
      [
        { path, kind: "deleted", isDir: false, sizeBytes: null },
        { path: newPath, kind: "created", isDir: false, sizeBytes: null },
      ],
      "write",
    );
    return { path, newPath, revision: this.revision };
  }

  async fsMkdir(req: FsMkdirRequest): Promise<FsMkdirResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    await this.assertConfinedMutationParent(path, {
      allowMissingParents: req.recursive,
      rejectFinalSymlink: true,
    });
    // A plain mkdir on an existing path returns non-zero -> 400, matching the
    // write-on-existing semantics; -p makes the create idempotent + builds parents.
    const flag = req.recursive ? "-p " : "";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `mkdir ${flag}${shellQuote(abs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(`failed to mkdir ${path}: ${stderr || `exit ${exitCode}`}`);
    }
    await this.assertConfinedExistingDirectory(path);
    this.revision++;
    await this.emitFsChanged([{ path, kind: "created", isDir: true, sizeBytes: null }], "write");
    return { path, revision: this.revision };
  }

  private async fsListFromNativeListDir(req: FsListRequest): Promise<FsListResponse> {
    const listDir = this.session.listDir;
    if (!listDir) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file list.",
      );
    }
    const root = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const listed = await listDir(
      {
        path: this.joinRoot(root),
        ...(this.runAs ? { runAs: this.runAs } : {}),
      },
      this.commandRunner,
    );
    const children: FsTreeNode[] = [];
    let truncated = false;
    for (const entry of listed) {
      const relPath = stripDotSlash(entry.path, root, this.workspaceRoot);
      const name = entry.name || basename(relPath);
      if (!req.includeHidden && name.startsWith(".")) continue;
      if (children.length >= req.maxEntries) {
        truncated = true;
        break;
      }
      const type: FsTreeNode["type"] =
        entry.type === "dir" ? "dir" : entry.type === "file" ? "file" : "other";
      children.push({
        name,
        path: relPath || name,
        type,
        sizeBytes: null,
        mtimeMs: null,
        mode: null,
        ...(type === "dir" ? { children: [] as FsTreeNode[] } : {}),
        truncated: false,
      });
    }
    const rootNode: FsTreeNode = {
      name: basename(root) || (root === "" ? "" : root),
      path: root,
      type: "dir",
      sizeBytes: null,
      mtimeMs: null,
      mode: null,
      children,
      truncated,
    };
    sortTree(rootNode);
    return { root: rootNode, revision: this.revision, truncated };
  }
}

type PlannedWriteFile = {
  index: number;
  requestPath: string;
  workspacePath: string;
  providerPath: string;
  sizeBytes: number;
  sha256: string;
  base64: string;
  /** Directory indexes from the shallowest ancestor to the file's parent. */
  chain: number[];
};

type WriteFilesPlan = {
  directory: string;
  directories: (WriteFilesScriptDirectory & { workspacePath: string })[];
  files: PlannedWriteFile[];
  directoryIndex: number;
};
