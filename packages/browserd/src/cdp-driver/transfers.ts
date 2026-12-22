import {
  type BrowserAction,
  BrowserClipboard,
  type BrowserClipboard as BrowserClipboardValue,
  BrowserExternalAuthCommand,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  BrowserExternalAuthResult,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  type BrowserLocator,
  INTERACTION_MAX_CLIPBOARD_BYTES,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { createHash } from "node:crypto";
import { open as openFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { CdpProtocolError } from "../cdp";
import { BrowserForms } from "./forms";
import { flattenFrameTree } from "./limits";
import { DialogOpenedSignal } from "./page-errors";
import { COPY_ACTIVE_BROWSER_TEXT_FUNCTION, COPY_BROWSER_TEXT_FUNCTION } from "./page-text";
import {
  type BrowserPermissionAction,
  CDP_PERMISSION_DESCRIPTORS,
  PERMISSION_OPENED_TABS_ONLY,
} from "./permissions";
import { EMPTY_CLIPBOARD_PASTE, clipboardCopyFailure } from "./tabs";
import type { TargetState } from "./types";
import {
  ATTACHED_TRANSFER_CHUNKS_IN_FLIGHT,
  ATTACHED_TRANSFER_CHUNK_BYTES,
  DEFAULT_ACTION_TIMEOUT_MS,
  TRANSFER_UPLOAD_BUFFER_FUNCTION,
  TRANSFER_UPLOAD_CHUNK_FUNCTION,
  TRANSFER_UPLOAD_FILES_FUNCTION,
  uploadMediaType,
} from "./upload-scripts";
import { json } from "./values";

/** File uploads, the clipboard, permissions and external sign-in. @internal */
export class BrowserTransfers extends BrowserForms {
  readClipboard(): BrowserClipboardValue {
    return this.clipboardValue();
  }

  private clipboardValue(): BrowserClipboardValue {
    return BrowserClipboard.parse({
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      revision: this.clipboardRevision,
      text: this.clipboardText,
      source: this.clipboardSource,
      sourceTargetId: this.clipboardSourceTargetId
        ? this.tabIdOf(this.clipboardSourceTargetId)
        : null,
      updatedAt: this.clipboardUpdatedAt,
    });
  }

  /** Controller-private provider authentication. Provider credentials and
   * hosted-login URLs never enter an ordinary browser action. */
  async externalAuth(
    commandInput: BrowserExternalAuthCommandValue,
  ): Promise<BrowserExternalAuthResultValue> {
    const command = BrowserExternalAuthCommand.parse(commandInput);
    if (
      command.browserSessionId !== this.browserSessionId ||
      command.controllerGeneration !== this.controllerGeneration
    ) {
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "external authentication targets another browser controller",
      );
    }
    if (!this.runner.externalAuth) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser placement does not support provider-managed authentication",
      );
    }
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          browserSessionId: command.browserSessionId,
          controllerGeneration: command.controllerGeneration,
          authRunId: command.authRunId,
          adapterId: command.adapterId,
          connectionId: command.connectionId,
          action: command.action,
        }),
      )
      .digest("hex");
    const replay = this.externalAuthResults.get(command.operationId);
    if (replay) {
      if (replay.digest !== digest) {
        throw new InteractionDefiniteDriverError(
          "operation_conflict",
          "external-auth operation id was reused with another request",
        );
      }
      return replay.result;
    }
    const dispatched = await this.runner.externalAuth(command);
    const result = BrowserExternalAuthResult.parse(dispatched.result);
    if (dispatched.browserReconfigured) {
      await this.reconnectAfterProviderReconfiguration();
    }
    this.externalAuthResults.set(command.operationId, { digest, result });
    while (this.externalAuthResults.size > 512) {
      this.externalAuthResults.delete(this.externalAuthResults.keys().next().value as string);
    }
    return result;
  }

  /** The total size of the files this request's uploads select, read from
   * their staged copies, so the action's own deadline follows its bytes the
   * same way the API's does. Unknown (no uploads resolved, a missing staging)
   * leaves the deadline for files of any size; the upload itself then reports
   * what is missing. */
  protected async stagedUploadBytes(
    operationId: string,
    actions: readonly BrowserAction[],
  ): Promise<number | undefined> {
    const fileIds = [
      ...new Set(
        actions.flatMap((action) => (action.type === "upload" ? action.workspaceFileIds : [])),
      ),
    ];
    if (fileIds.length === 0 || !this.resolveWorkspaceFiles) return undefined;
    try {
      const paths = await this.resolveWorkspaceFiles(operationId, fileIds);
      if (paths.length !== fileIds.length) return undefined;
      const sizes = await Promise.all(paths.map(async (path) => (await stat(path)).size));
      return sizes.reduce((sum, size) => sum + size, 0);
    } catch {
      return undefined;
    }
  }

  protected async uploadFiles(
    state: TargetState,
    locator: BrowserLocator,
    paths: readonly string[],
  ): Promise<void> {
    const node = await this.resolveActionLocator(state, locator);
    const frameId = node.frameId ?? state.frame.id;
    if (this.engine === "lightpanda") {
      // Lightpanda supports direct file inputs, not Chromium's native chooser.
      await this.setUploadFiles(state, node.backendDOMNodeId, frameId, paths);
      return;
    }
    const isFileInput = await this.callOnNode(
      state,
      node.backendDOMNodeId,
      "function () { return this instanceof HTMLInputElement && this.type === 'file'; }",
      [],
      { isolatedFrameId: frameId },
    );
    if (isFileInput === true) {
      await this.setUploadFiles(state, node.backendDOMNodeId, frameId, paths);
      return;
    }

    // A cross-origin frame renders in its own process: its frame tree, file
    // chooser interception and chooser events belong to that frame's session.
    const frameSessionId = this.oopifForFrame(state, frameId)?.sessionId ?? state.sessionId;
    const sourceFrame = flattenFrameTree(await this.frameTree(frameSessionId)).find(
      (frame) => frame.id === frameId,
    );
    if (!sourceFrame) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "upload control frame is unavailable",
      );
    }
    const connection = await this.ensureConnection();
    // Intercept only for this upload. The normal browser/native picker remains
    // untouched outside the target's serialized action.
    try {
      await connection.send(
        "Page.setInterceptFileChooserDialog",
        { enabled: true },
        {
          sessionId: frameSessionId,
        },
      );
    } catch (error) {
      if (error instanceof CdpProtocolError) {
        throw new InteractionDefiniteDriverError(
          "unsupported",
          "this browser cannot intercept file choosers; target a file input directly",
        );
      }
      throw error;
    }
    const abort = new AbortController();
    const chooser = connection
      .waitForEvent("Page.fileChooserOpened", {
        sessionId: frameSessionId,
        timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
        signal: abort.signal,
        predicate: (params) => params.frameId === frameId,
      })
      .then(
        (event) => event,
        () => null,
      );
    // The click's input can be acknowledged before a dialog it opened is
    // reported; a dialog instead of a chooser still means nothing was chosen.
    let dialogOpened = false;
    const dialog = new Promise<"dialog">((resolve) => {
      const stops = [...new Set([state.sessionId, frameSessionId])].map((sessionId) =>
        connection.on(
          "Page.javascriptDialogOpening",
          () => {
            dialogOpened = true;
            resolve("dialog");
          },
          sessionId,
        ),
      );
      abort.signal.addEventListener("abort", () => {
        for (const stop of stops) stop();
      });
    });
    let clicked = false;
    try {
      await this.clickNode(state, node.backendDOMNodeId, "left", 1, frameId);
      clicked = true;
      const event = await Promise.race([chooser, dialog]);
      if (event === "dialog") throw new DialogOpenedSignal("upload control opened a dialog");
      if (!event) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control was clicked but no file chooser was confirmed; inspect the page before continuing",
        );
      }
      const currentFrame = flattenFrameTree(await this.frameTree(frameSessionId)).find(
        (frame) => frame.id === frameId,
      );
      if (currentFrame?.loaderId !== sourceFrame.loaderId) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control changed documents; no files were selected",
        );
      }
      const backendNodeId = event.params.backendNodeId;
      if (typeof backendNodeId !== "number" || !Number.isSafeInteger(backendNodeId)) {
        throw new InteractionDefiniteDriverError(
          "unsupported",
          "this file chooser is not backed by a file input",
        );
      }
      await this.setUploadFiles(state, backendNodeId, frameId, paths);
    } catch (error) {
      if (error instanceof DialogOpenedSignal) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control opened a JavaScript dialog; no file selection was confirmed",
        );
      }
      if (clicked && error instanceof InteractionDefiniteDriverError) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `upload control was clicked, but file selection failed (${error.code}): ${error.message}`,
        );
      }
      throw error;
    } finally {
      abort.abort();
      const restored = connection.send(
        "Page.setInterceptFileChooserDialog",
        { enabled: false },
        {
          sessionId: frameSessionId,
        },
      );
      // An open dialog holds the page's commands until it is answered; the
      // restore stays queued behind it instead of hiding the dialog outcome.
      if (dialogOpened || state.dialog) void restored.catch(() => undefined);
      else await restored;
    }
  }

  private async setUploadFiles(
    state: TargetState,
    backendNodeId: number | null,
    frameId: string,
    paths: readonly string[],
  ): Promise<void> {
    if (this.engine !== "lightpanda") {
      const input = await this.callOnNode(
        state,
        backendNodeId,
        `function () {
        return {
          file: this instanceof HTMLInputElement && this.type === 'file',
          disabled: this.matches(':disabled'), multiple: this.multiple,
          directory: this.webkitdirectory
        };
      }`,
        [],
        { isolatedFrameId: frameId },
      );
      if (!isRecord(input) || input.file !== true || input.disabled === true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload requires an enabled file input",
        );
      }
      if (input.directory === true || (paths.length > 1 && input.multiple !== true)) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          input.directory === true
            ? "directory selection is not supported; choose a file upload control"
            : "this file input accepts only one file",
        );
      }
    }
    const effectsBeforeSelection = state.actionEffectCount;
    try {
      await this.sendActionTarget(state, "DOM.setFileInputFiles", {
        files: [...paths],
        backendNodeId,
      });
    } catch (error) {
      if (
        this.engine === "chrome" &&
        error instanceof CdpProtocolError &&
        error.message === "Not allowed"
      ) {
        // Chrome lets an extension's debugger pick local files only when the
        // person allowed it file URL access. Without that, put the same files
        // on the input from the page, as a drag-and-drop would. The refusal
        // selected nothing, so it is not a page effect.
        state.actionEffectCount = effectsBeforeSelection;
        await this.transferUploadFiles(state, backendNodeId, frameId, paths);
        return;
      }
      if (
        error instanceof CdpProtocolError &&
        error.message === "Node is not a file input element"
      ) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload target is no longer a file input",
        );
      }
      throw error;
    }
  }

  /** Set a file input's files from inside the page, in bounded chunks that fit
   * the attached browser's one-megabyte command limit. The input receives the
   * same input and change events as when Chrome selects the files itself. */
  private async transferUploadFiles(
    state: TargetState,
    backendNodeId: number | null,
    frameId: string,
    paths: readonly string[],
  ): Promise<void> {
    if (backendNodeId === null) {
      throw new InteractionDefiniteDriverError("invalid_action", "upload requires a file input");
    }
    const files = await Promise.all(paths.map(async (path) => ({ path, info: await stat(path) })));
    const world = await this.sendTarget<{ executionContextId?: unknown }>(
      state,
      "Page.createIsolatedWorld",
      { frameId, worldName: "opengeni-upload" },
    );
    if (!Number.isSafeInteger(world.executionContextId)) {
      throw new Error("CDP did not create an isolated upload world");
    }
    const resolved = await this.sendTarget<{ object?: unknown }>(state, "DOM.resolveNode", {
      backendNodeId,
      executionContextId: world.executionContextId,
    });
    if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "upload file input is no longer present",
      );
    }
    const inputId = resolved.object.objectId;
    let partsId: string | null = null;
    try {
      const buffer = await this.sendTarget<{ result?: unknown }>(state, "Runtime.callFunctionOn", {
        objectId: inputId,
        functionDeclaration: TRANSFER_UPLOAD_BUFFER_FUNCTION,
        returnByValue: false,
      });
      if (!isRecord(buffer.result) || typeof buffer.result.objectId !== "string") {
        throw new Error("CDP did not create an upload buffer");
      }
      partsId = buffer.result.objectId;
      for (const [index, file] of files.entries()) {
        await this.streamUploadFile(state, partsId, index, file.path, file.info);
      }
      const effectsBeforeSelection = state.actionEffectCount;
      const result = await this.sendActionTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId: inputId,
          functionDeclaration: TRANSFER_UPLOAD_FILES_FUNCTION,
          arguments: [
            { objectId: partsId },
            {
              value: files.map((file) => ({
                name: basename(file.path),
                type: uploadMediaType(file.path),
                size: file.info.size,
                lastModified: Math.trunc(file.info.mtimeMs),
              })),
            },
          ],
          returnByValue: true,
          awaitPromise: true,
        },
        { potentialEffect: true },
      );
      if (result.exceptionDetails) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "the page failed while receiving the upload; inspect the file input before continuing",
        );
      }
      const selected = isRecord(result.result) ? result.result.value : undefined;
      if (selected === "incomplete" || selected === "unreadable" || selected === "not_file_input") {
        // The page returned before it touched the input: nothing was selected
        // and no event fired, so this is not a page effect.
        state.actionEffectCount = effectsBeforeSelection;
      }
      if (selected === "incomplete") {
        throw new InteractionDefiniteDriverError(
          "resource_unavailable",
          "the browser did not receive every byte of the upload; nothing was selected, so try the upload again",
        );
      }
      if (selected === "unreadable") {
        throw new InteractionDefiniteDriverError(
          "resource_unavailable",
          "Chrome could not keep the upload for the page, so nothing was selected. Without file access the extension passes the file's bytes to the page, and Chrome holds such page data in at most 2 GiB of memory plus a tenth of the browser profile's disk (half on ChromeOS). Ask the person to turn on \"Allow access to file URLs\" for the Opengeni Browser extension in chrome://extensions, which lets Chrome upload files directly at any size, or upload smaller files",
        );
      }
      if (selected === "not_file_input") {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload target is no longer an enabled file input",
        );
      }
    } finally {
      for (const objectId of [partsId, inputId]) {
        if (objectId) {
          await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(
            () => undefined,
          );
        }
      }
    }
  }

  /** Send one file to the page's upload buffer in chunks that fit Chrome's
   * native messaging limit, several in flight at once, reading the file as it
   * goes so neither side holds the whole file in memory. */
  private async streamUploadFile(
    state: TargetState,
    bufferId: string,
    index: number,
    path: string,
    info: { size: number; mtimeMs: number },
  ): Promise<void> {
    const changed = () =>
      new InteractionDefiniteDriverError(
        "resource_unavailable",
        "an upload file changed while it was being read",
      );
    const size = info.size;
    const handle = await openFile(path, "r");
    const inFlight: Promise<void>[] = [];
    let failure: unknown = null;
    try {
      for (let offset = 0, seq = 0; offset < size; offset += ATTACHED_TRANSFER_CHUNK_BYTES) {
        const length = Math.min(ATTACHED_TRANSFER_CHUNK_BYTES, size - offset);
        const chunk = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(chunk, filled, length - filled, offset + filled);
          if (bytesRead === 0) throw changed();
          filled += bytesRead;
        }
        const sent = this.sendTarget<{ exceptionDetails?: unknown }>(
          state,
          "Runtime.callFunctionOn",
          {
            objectId: bufferId,
            functionDeclaration: TRANSFER_UPLOAD_CHUNK_FUNCTION,
            arguments: [{ value: index }, { value: seq }, { value: chunk.toString("base64") }],
            returnByValue: true,
          },
        ).then((appended) => {
          if (appended.exceptionDetails) throw new Error("browser upload buffer failed");
        });
        sent.catch((error: unknown) => {
          failure ??= error;
        });
        inFlight.push(sent);
        seq += 1;
        if (inFlight.length >= ATTACHED_TRANSFER_CHUNKS_IN_FLIGHT) await inFlight.shift();
        if (failure !== null) break;
      }
      await Promise.allSettled(inFlight);
      if (failure !== null) throw failure;
      const after = await handle.stat();
      if (after.size !== size || after.mtimeMs !== info.mtimeMs) throw changed();
    } finally {
      await Promise.allSettled(inFlight);
      await handle.close();
    }
  }

  protected async dispatchClipboardAction(
    state: TargetState,
    action: Extract<BrowserAction, { type: "clipboard" }>,
  ): Promise<void> {
    if (action.operation === "clear") {
      this.setClipboard("", "clear", state.targetId);
      return;
    }
    if (action.operation === "write") {
      if (action.text === undefined) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser clipboard write requires text",
        );
      }
      this.setClipboard(action.text, "write", state.targetId);
      return;
    }
    if (action.operation === "copy") {
      // Copying an element without saying what copies what it shows, or its
      // selected part; without an element, the page's selection.
      const text = await this.copyBrowserText(
        state,
        action.locator,
        action.content ?? (action.locator ? "whole" : "selection"),
      );
      this.setClipboard(text, "copy", state.targetId);
      return;
    }
    const text = action.text ?? this.clipboardText;
    // This clipboard holds only what clipboard actions put there. A page's
    // own Copy button writes to the browser's clipboard instead, which this
    // one never reads, so pasting it here would type nothing and look done.
    if (action.text === undefined && text === "") {
      throw new InteractionDefiniteDriverError("invalid_action", EMPTY_CLIPBOARD_PASTE);
    }
    if (action.text !== undefined) this.setClipboard(text, "paste", state.targetId);
    if (action.locator) {
      const node = await this.resolveActionLocator(state, action.locator);
      await this.focusNode(state, node.backendDOMNodeId);
    }
    if (text) {
      await this.sendActionTarget(state, "Input.insertText", { text });
    }
  }

  protected async dispatchPermissionAction(
    state: TargetState,
    action: BrowserPermissionAction,
  ): Promise<void> {
    if (!this.permissionControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser placement cannot set web permissions programmatically",
      );
    }
    const origin = webOrigin(state.frame.url);
    const inOpenedTab = this.permissionControl === "opened_tabs";
    if (
      inOpenedTab &&
      (!this.createdTargetIds.has(state.targetId) ||
        this.ownedTabs?.inUseElsewhere?.(state.targetId) === true)
    ) {
      throw new InteractionDefiniteDriverError("permission_denied", PERMISSION_OPENED_TABS_ONLY);
    }
    let sent = false;
    try {
      const connection = await this.ensureConnection();
      // Setting the permission is the action's effect: once sent, a later
      // failure (a lost connection, an unresponsive tab) leaves its outcome
      // unknown rather than definitely not run. Only a definite refusal (the
      // browser's own, or one its connection reports) proves it did not
      // apply.
      state.actionEffectCount += 1;
      sent = true;
      await connection.send(
        "Browser.setPermission",
        {
          ...this.contextScope(),
          permission: { ...CDP_PERMISSION_DESCRIPTORS[action.permission] },
          setting: action.setting,
          origin,
        },
        inOpenedTab ? { sessionId: state.sessionId } : undefined,
      );
    } catch (error) {
      if (
        sent &&
        (error instanceof CdpProtocolError || error instanceof InteractionDefiniteDriverError)
      )
        state.actionEffectCount -= 1;
      if (error instanceof CdpProtocolError) {
        throw new InteractionDefiniteDriverError(
          error.code === -32_601 ? "unsupported" : "invalid_action",
          error.code === -32_601
            ? "this browser engine does not support programmatic permission control"
            : "the browser rejected this permission setting",
        );
      }
      throw error;
    }
  }

  private async copyBrowserText(
    state: TargetState,
    locator: BrowserLocator | undefined,
    content: "selection" | "value" | "text" | "whole",
  ): Promise<string> {
    let value: unknown;
    if (locator) {
      const node = await this.resolveActionLocator(state, locator, { input: false });
      value = await this.callOnNode(state, node.backendDOMNodeId, COPY_BROWSER_TEXT_FUNCTION, [
        { value: content },
      ]);
    } else {
      value = await this.evaluateAction(
        state,
        `(${COPY_ACTIVE_BROWSER_TEXT_FUNCTION})(${json(content)})`,
      );
      if (!isRecord(value) || value.ok !== true) {
        const accessibility = await this.refreshAccessibility(state);
        const focused = accessibility.focusedRef
          ? accessibility.entriesByRef.get(accessibility.focusedRef)
          : null;
        if (focused?.backendDOMNodeId) {
          state.nodeRoute = this.oopifForFrame(state, focused.frameId);
          value = await this.callOnNode(
            state,
            focused.backendDOMNodeId,
            COPY_BROWSER_TEXT_FUNCTION,
            [{ value: content }],
          );
        }
      }
    }
    if (!isRecord(value) || value.ok !== true || typeof value.text !== "string") {
      const reason =
        isRecord(value) && typeof value.error === "string" ? value.error : "unavailable";
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        clipboardCopyFailure(reason, locator !== undefined),
      );
    }
    this.assertClipboardText(value.text);
    return value.text;
  }

  private setClipboard(
    text: string,
    source: Exclude<BrowserClipboardValue["source"], "empty">,
    targetId: string,
  ): void {
    this.assertClipboardText(text);
    if (this.clipboardRevision >= Number.MAX_SAFE_INTEGER) {
      throw new InteractionDefiniteDriverError(
        "resource_unavailable",
        "browser clipboard revision capacity is exhausted",
      );
    }
    this.clipboardRevision += 1;
    this.clipboardText = text;
    this.clipboardSource = source;
    this.clipboardSourceTargetId = targetId;
    this.clipboardUpdatedAt = this.timestamp();
  }

  private assertClipboardText(text: string): void {
    if (Buffer.byteLength(text, "utf8") > INTERACTION_MAX_CLIPBOARD_BYTES) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser clipboard text exceeds its UTF-8 byte envelope",
      );
    }
  }
}

function webOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser permission control requires an HTTP(S) top-level document",
    );
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser permission control requires an HTTP(S) top-level document",
    );
  }
  return url.origin;
}
