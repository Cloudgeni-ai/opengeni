import { isRecord } from "@opengeni/contracts/values";
import { randomUUID } from "node:crypto";
import {
  navigateBrowserMetadataDocument,
  navigateToInterceptedMetadataDocument,
} from "../browser-metadata";
import { CdpProtocolError, CdpTransportError } from "../cdp";
import { completeClientHints, hasEmptiedHighEntropyHints, hostClientHints } from "../client-hints";
import {
  actionBudget,
  budgetedConnection,
  dialogScopedConnection,
  dialogWork,
} from "./action-budget";
import {
  assertOwnedCdpProcess,
  boundedTextField,
  boundedUrlField,
  missingExecutionContext,
} from "./limits";
import { BrowserPageDiagnostics } from "./page-diagnostics";
import { normalizeTargetInfo } from "./tabs";
import type {
  BrowserCdpConnection,
  BrowserUserAgentMetadata,
  PresentedUserAgent,
  TargetInfo,
} from "./types";

const USER_AGENT_METADATA_EXPRESSION = `(async () => {
  const data = navigator.userAgentData;
  if (!data || typeof data.getHighEntropyValues !== "function") return null;
  const high = await data.getHighEntropyValues([
    "architecture", "bitness", "formFactors", "fullVersionList", "model",
    "platformVersion", "wow64"
  ]);
  return {
    brands: data.brands,
    mobile: data.mobile,
    platform: data.platform,
    ...high,
  };
})()`;

/** The browser connection and the User-Agent, Client Hints and emulation settings every page and worker sees. @internal */
export class BrowserConnection extends BrowserPageDiagnostics {
  protected async ensureConnection(): Promise<BrowserCdpConnection> {
    const connection = await this.openConnection();
    const budget = actionBudget.getStore();
    const budgeted = budget?.active ? budgetedConnection(connection, budget) : connection;
    const scope = dialogWork.getStore();
    return scope ? dialogScopedConnection(budgeted, scope) : budgeted;
  }

  private async openConnection(): Promise<BrowserCdpConnection> {
    if (this.connection) return this.connection;
    if (this.connectionPromise) return await this.connectionPromise;
    this.connectionPromise = (async () => {
      const result = await this.runner.run<{ cdpUrl?: unknown }>(["get", "cdp-url"]);
      if (typeof result.cdpUrl !== "string") {
        throw new Error("managed browser did not expose its private CDP endpoint");
      }
      const connection = await this.connect(result.cdpUrl);
      this.connectionEndpoint = result.cdpUrl;
      connection.onDroppedMessage?.((message) => {
        // Counted and named, never its content: an event the connection could
        // not take is lost, but the connection and its tabs carry on.
        console.error(
          JSON.stringify({
            service: "opengeni-browserd",
            event: "cdp_message_dropped",
            ...(message.method ? { method: message.method } : {}),
            reason: message.reason,
            bytes: message.bytes,
          }),
        );
      });
      if (this.runner.reattachedOwnedProcess) {
        try {
          await assertOwnedCdpProcess(connection, this.runner.reattachedOwnedProcess);
        } catch (error) {
          connection.close();
          throw error;
        }
      }
      const version = await connection.send<{
        product?: unknown;
        userAgent?: unknown;
      }>("Browser.getVersion");
      this.browserProduct = typeof version.product === "string" ? version.product : "";
      this.userAgent = typeof version.userAgent === "string" ? version.userAgent : "";
      if (this.runner.proxyCredentials) {
        this.browserUnsubscribe.push(
          ...(await answerProxyChallenges(connection, this.runner.proxyCredentials)),
        );
      }
      this.presentedUserAgent = this.completeClientHints
        ? await this.loadPresentedUserAgent(connection)
        : null;
      if (this.downloadDirectory) {
        await connection.send("Browser.setDownloadBehavior", {
          ...this.contextScope(),
          // Chromium names each file as in any downloads folder, so its
          // Downloads page shows the real name and opens it by type.
          behavior: "allow",
          downloadPath: this.downloadDirectory,
          eventsEnabled: true,
        });
      }
      if (this.emulation?.geolocation) {
        await connection.send("Browser.grantPermissions", {
          ...this.contextScope(),
          permissions: ["geolocation"],
        });
      }
      await connection.send("Target.setDiscoverTargets", { discover: true });
      this.browserUnsubscribe.push(
        connection.on("Target.targetDestroyed", (event) => {
          if (typeof event.params.targetId !== "string") return;
          this.rememberClosedTarget(event.params.targetId);
          this.removeState(event.params.targetId);
        }),
        connection.on("Target.detachedFromTarget", (event) => {
          const sessionId = event.params.sessionId;
          if (typeof sessionId !== "string") return;
          const targetId =
            typeof event.params.targetId === "string"
              ? event.params.targetId
              : ([...this.states.values()].find((state) => state.sessionId === sessionId)
                  ?.targetId ??
                [...this.attachingSessions].find(([, attached]) => attached === sessionId)?.[0]);
          if (
            !targetId ||
            (this.states.get(targetId)?.sessionId !== sessionId &&
              this.attachingSessions.get(targetId) !== sessionId)
          )
            return;
          // Commands and controls of the ended attachment never reach a new
          // one, even when the tab, loader and frame ids are unchanged. Other
          // tabs keep their authority. A new attachment that finds the same
          // document takes the ended one's authority back (attachTarget).
          const replaced = this.targetPhysicalGeneration(targetId);
          const replacedBy = randomUUID();
          const ended = this.states.get(targetId);
          const earlier = this.endedAttachments.get(targetId);
          if (ended?.sessionId === sessionId) {
            this.endedAttachments.set(targetId, {
              authorityGeneration: ended.authorityGeneration,
              replacedBy,
              loaderId: ended.frame.loaderId,
              frameId: ended.frame.id,
              accessibility: ended.accessibility,
              accessibilityBounded: ended.accessibilityBounded,
              ...(ended.inputDrawnDocument !== undefined
                ? { inputDrawnDocument: ended.inputDrawnDocument }
                : {}),
            });
          } else if (earlier?.replacedBy === replaced) {
            // An attachment that ended before it was ready knew nothing new.
            this.endedAttachments.set(targetId, { ...earlier, replacedBy });
          } else {
            this.endedAttachments.delete(targetId);
          }
          this.targetPhysicalGenerations.set(targetId, replacedBy);
          this.attachingSessions.delete(targetId);
          this.removeState(targetId, true);
        }),
        connection.on("Browser.downloadWillBegin", (event) => {
          const frameId = typeof event.params.frameId === "string" ? event.params.frameId : null;
          const state = [...this.states.values()].find(
            (candidate) => candidate.frame.id === frameId,
          );
          // Browser download events are process-wide. Unknown frames must not
          // become downloads belonging to another context, nor, in the
          // person's own browser, to this session.
          if ((this.browserContextId || this.downloadsSavedByPerson) && !state) return;
          if (this.downloadEvents) {
            const guid = typeof event.params.guid === "string" ? event.params.guid : "";
            if (this.browserContextId || this.downloadsSavedByPerson) this.ownedDownloads.add(guid);
            const suggestedFilename =
              typeof event.params.suggestedFilename === "string"
                ? event.params.suggestedFilename
                : "download";
            void this.downloadEvents
              .begin({
                guid,
                targetId: state ? this.tabIdOf(state.targetId) : null,
                suggestedFilename,
              })
              .catch(() => undefined);
          }
          if (state) {
            state.diagnostics.downloadCount += 1;
            this.appendDiagnostic(state, {
              kind: "download",
              level: "info",
              message: "Browser download started",
              url: boundedUrlField(event.params.url),
              method: null,
              status: null,
              filename: boundedTextField(event.params.suggestedFilename, 4_096),
            });
          }
        }),
        connection.on("Browser.downloadProgress", (event) => {
          if (!this.downloadEvents) return;
          const guid = typeof event.params.guid === "string" ? event.params.guid : "";
          if (
            (this.browserContextId || this.downloadsSavedByPerson) &&
            !this.ownedDownloads.has(guid)
          )
            return;
          const state = event.params.state;
          if (state !== "inProgress" && state !== "completed" && state !== "canceled") return;
          const receivedBytes = event.params.receivedBytes;
          const totalBytes = event.params.totalBytes;
          const filePath =
            state === "completed" && typeof event.params.filePath === "string"
              ? event.params.filePath
              : null;
          if (typeof receivedBytes !== "number" || !Number.isSafeInteger(receivedBytes)) return;
          if (
            totalBytes !== undefined &&
            (typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes))
          ) {
            return;
          }
          void this.downloadEvents
            .progress({
              guid,
              state,
              receivedBytes,
              totalBytes: typeof totalBytes === "number" ? totalBytes : null,
              ...(this.downloadsSavedByPerson
                ? state === "completed"
                  ? { personFilePath: filePath }
                  : {}
                : { filePath }),
              // Browser events and replies share this connection in order, so
              // a reply proves every earlier download event was delivered.
              ...(state === "completed" && !this.downloadsSavedByPerson
                ? {
                    eventBarrier: () => connection.send("Browser.getVersion").then(() => undefined),
                  }
                : {}),
            })
            .then(async ({ cancelReason }) => {
              if (state !== "inProgress") this.ownedDownloads.delete(guid);
              if (!cancelReason) return;
              // The person's download is theirs to keep; only this session's
              // copy is refused, and the store kept none.
              if (this.downloadsSavedByPerson) {
                await this.downloadEvents?.reject(guid, cancelReason, "confirmed");
                return;
              }
              const cancelled = await connection
                .send("Browser.cancelDownload", { guid, ...this.contextScope() })
                .then(
                  () => true,
                  () => false,
                );
              await this.downloadEvents?.reject(
                guid,
                cancelReason,
                cancelled ? "confirmed" : "uncertain",
              );
            })
            .catch(() => undefined);
        }),
      );
      if (this.targetAutoAttach) await this.enableTargetAutoAttach(connection);
      this.connection = connection;
      return connection;
    })();
    try {
      return await this.connectionPromise;
    } catch (error) {
      this.connectionPromise = null;
      throw error;
    }
  }

  /**
   * Attach every page target in this controller's context as Chromium creates
   * it, including window.open popups, while it is paused before its first
   * script. Each gets its passkey authenticator and presented User-Agent, then
   * resumes. These sessions only host per-target setup; actions keep their own
   * lazily attached session. Shared workers always attach the same way, so a
   * page's request for a shared worker's script, which finishes only on the
   * worker's own session, counts as finished. Service workers attach only
   * when the presented User-Agent must reach them.
   */
  private async enableTargetAutoAttach(connection: BrowserCdpConnection): Promise<void> {
    const unsubscribe = [
      connection.on("Target.attachedToTarget", (event) => {
        // Child sessions (cross-origin iframes) belong to their page session.
        if (event.sessionId !== null) return;
        void this.onTargetAutoAttached(connection, event.params);
      }),
      connection.on("Target.detachedFromTarget", (event) => {
        const sessionId = event.params.sessionId;
        if (event.sessionId !== null || typeof sessionId !== "string") return;
        for (const [targetId, autoSession] of this.autoSessions) {
          if (autoSession === sessionId) this.autoSessions.delete(targetId);
        }
        for (const stop of this.sharedWorkerSessions.get(sessionId) ?? []) stop();
        this.sharedWorkerSessions.delete(sessionId);
        this.forgetPresentationSession(sessionId);
        this.passkeys?.detachSession(sessionId);
      }),
      connection.on("Target.targetDestroyed", (event) => {
        if (event.params.targetId === this.frontTargetId) this.frontTargetId = null;
      }),
    ];
    this.browserUnsubscribe.push(...unsubscribe);
    try {
      await connection.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        // Shared and service workers take no User-Agent from any page; they
        // present it only through their own attachment. Shared workers attach
        // in any case: a page's request for one's script finishes only on the
        // worker's own session.
        filter: this.presentedUserAgent
          ? [{ type: "page" }, { type: "shared_worker" }, { type: "service_worker" }]
          : [{ type: "page" }, { type: "shared_worker" }],
      });
    } catch (error) {
      if (error instanceof CdpTransportError) throw error;
      // Engines without browser-level auto-attach keep lazy per-target attachment.
      for (const stop of unsubscribe) stop();
    }
  }

  private async onTargetAutoAttached(
    connection: BrowserCdpConnection,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    let info: TargetInfo;
    try {
      info = normalizeTargetInfo(params.targetInfo);
    } catch {
      return;
    }
    const waiting = params.waitingForDebugger === true;
    const resume = async () => {
      if (!waiting) return;
      await connection
        .send("Runtime.runIfWaitingForDebugger", {}, { sessionId, timeoutMs: 5_000 })
        .catch(() => undefined);
    };
    const worker = info.type === "shared_worker" || info.type === "service_worker";
    // The filter means every other attachment is our own explicit
    // Target.attachToTarget (for example the hidden metadata target, which
    // Chromium reports as "other"). That session belongs to its caller.
    if (info.type !== "page" && !worker) return;
    // Also reported as "page" while it closes; it needs no page setup.
    if (this.metadataTargetIds.has(info.targetId)) {
      await resume();
      return;
    }
    if (this.browserContextId !== undefined && info.browserContextId !== this.browserContextId) {
      // Another controller's context: never hold it.
      await resume();
      await connection
        .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 5_000 })
        .catch(() => undefined);
      return;
    }
    if (worker) {
      // The worker keeps this session, and with it the override, for its
      // lifetime. Send both at once: a worker waiting for its debugger
      // answers the override only after it resumes.
      const presented = this.presentedUserAgentOverride();
      if (info.type === "shared_worker" && !this.sharedWorkerSessions.has(sessionId))
        this.sharedWorkerSessions.set(sessionId, this.finishPageRequests(connection, sessionId));
      await Promise.all([
        presented
          ? connection
              .send("Network.setUserAgentOverride", presented, { sessionId, timeoutMs: 5_000 })
              .catch(() => undefined)
          : undefined,
        info.type === "shared_worker"
          ? connection
              .send("Network.enable", {}, { sessionId, timeoutMs: 5_000 })
              .catch(() => undefined)
          : undefined,
        resume(),
      ]);
      return;
    }
    // Our own explicit Target.attachToTarget also reports an attachment. The
    // auto-attached session always arrives first; keep exactly one per target
    // (Chromium allows one internal virtual authenticator per target).
    if (this.autoSessions.has(info.targetId)) {
      await resume();
      return;
    }
    this.autoSessions.set(info.targetId, sessionId);
    // A new tab or popup may have taken the front.
    if (waiting) this.frontTargetId = null;
    try {
      await Promise.all([
        this.presentUserAgent(connection, sessionId, null),
        this.passkeys?.attachTarget(connection, { targetId: info.targetId, sessionId }),
      ]);
    } finally {
      await resume();
    }
  }

  /** The User-Agent override every scope gets: the completed Client Hints,
   * with the emulated locale's Accept-Language. */
  private presentedUserAgentOverride(): Record<string, unknown> | null {
    if (!this.presentedUserAgent) return null;
    const locale = this.emulation?.locale;
    return { ...this.presentedUserAgent, ...(locale ? { acceptLanguage: locale } : {}) };
  }

  /**
   * Present the completed User-Agent on an auto-attached page or frame
   * session, and on each cross-origin frame it hosts, nested ones included,
   * before that frame runs its first script. Same-origin frames and dedicated
   * workers inherit it from their document. A cross-origin frame shares its
   * page's virtual authenticator, so with passkeys it also gets the page's
   * passkey autofill withdrawal. Never fails the attachment: a target that
   * closed meanwhile simply needs nothing.
   */
  private async presentUserAgent(
    connection: BrowserCdpConnection,
    sessionId: string,
    parent: string | null,
    frame = false,
  ): Promise<void> {
    const presented = this.presentedUserAgentOverride();
    if ((!presented && !this.passkeys) || this.presentationSessions.has(sessionId)) return;
    this.presentationSessions.set(sessionId, {
      parent,
      stop: [
        connection.on(
          "Target.attachedToTarget",
          (event) => void this.onPresentationFrameAttached(connection, sessionId, event.params),
          sessionId,
        ),
        connection.on(
          "Target.detachedFromTarget",
          (event) => {
            if (typeof event.params.sessionId === "string")
              this.forgetPresentationSession(event.params.sessionId);
          },
          sessionId,
        ),
      ],
    });
    // A frame waiting for its debugger answers the withdrawal only once it
    // runs (see withdrawAutofill), so it is sent now and not awaited.
    if (frame) void this.passkeys?.withdrawAutofill(connection, sessionId);
    await Promise.all([
      presented
        ? connection
            .send("Emulation.setUserAgentOverride", presented, { sessionId, timeoutMs: 5_000 })
            .catch(() => undefined)
        : undefined,
      connection
        .send(
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            // Chromium holds this page's dedicated workers before their
            // first script too, filtered or not; attach them only to resume.
            filter: [{ type: "iframe" }, { type: "worker" }],
          },
          { sessionId, timeoutMs: 5_000 },
        )
        .catch(() => undefined),
    ]);
  }

  private async onPresentationFrameAttached(
    connection: BrowserCdpConnection,
    parentSessionId: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    const frame = (params.targetInfo as { type?: unknown } | undefined)?.type === "iframe";
    try {
      await this.presentUserAgent(connection, sessionId, parentSessionId, frame);
    } finally {
      if (params.waitingForDebugger === true)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId, timeoutMs: 5_000 })
          .catch(() => undefined);
    }
  }

  private forgetPresentationSession(sessionId: string): void {
    const entry = this.presentationSessions.get(sessionId);
    if (!entry) return;
    this.presentationSessions.delete(sessionId);
    for (const stop of entry.stop) stop();
    // Nested frames went with their parent session.
    for (const [child, nested] of [...this.presentationSessions]) {
      if (nested.parent === sessionId) this.forgetPresentationSession(child);
    }
  }

  protected forgetAutoAttachments(): void {
    this.autoSessions.clear();
    for (const stop of [...this.sharedWorkerSessions.values()].flat()) stop();
    this.sharedWorkerSessions.clear();
    for (const sessionId of [...this.presentationSessions.keys()])
      this.forgetPresentationSession(sessionId);
    this.frontTargetId = null;
    if (this.connection) this.passkeys?.detachConnection(this.connection);
  }

  protected async applyEmulation(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<void> {
    if (this.focusEmulation) {
      // Hidden pages otherwise pause animation callbacks when no viewer is
      // capturing them. This target-local DevTools override keeps them active
      // without activating a tab or taking the desktop's foreground seat.
      // Chrome also holds each mouse event sent to a hidden page for about
      // five seconds before acknowledging it.
      // Chromium clears the override when this attachment disconnects.
      try {
        await connection.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          { sessionId },
        );
      } catch (error) {
        // A connected Chrome extension released before it admitted this
        // method rejects it; the page still works, only slower.
        if (!(error instanceof CdpProtocolError)) throw error;
        this.focusEmulation = false;
      }
    }
    if (this.presentedUserAgent && !this.emulation?.locale) {
      // The auto-attached session already presents it; this attachment holds
      // it too, so a page attached without one still presents it.
      await connection.send("Emulation.setUserAgentOverride", this.presentedUserAgent, {
        sessionId,
      });
    }
    if (!this.emulation) return;
    if (this.emulation.locale) {
      if (!this.userAgent) {
        throw new Error("browser did not expose a user agent for locale emulation");
      }
      const userAgentMetadata = await this.normalUserAgentMetadata(connection, sessionId);
      await this.applyInheritedStringOverride({
        connection,
        sessionId,
        method: "Emulation.setLocaleOverride",
        params: { locale: this.emulation.locale },
        expression: "Intl.DateTimeFormat().resolvedOptions().locale",
        expected: this.emulation.locale,
        normalize: normalizeLocale,
      });
      await connection.send(
        "Emulation.setUserAgentOverride",
        {
          userAgent: this.userAgent,
          acceptLanguage: this.emulation.locale,
          userAgentMetadata,
        },
        { sessionId },
      );
    }
    if (this.emulation.timezone) {
      await this.applyInheritedStringOverride({
        connection,
        sessionId,
        method: "Emulation.setTimezoneOverride",
        params: { timezoneId: this.emulation.timezone },
        expression: "Intl.DateTimeFormat().resolvedOptions().timeZone",
        expected: this.emulation.timezone,
        normalize: (value) => value,
      });
    }
    if (this.emulation.geolocation) {
      await connection.send(
        "Emulation.setGeolocationOverride",
        {
          latitude: this.emulation.geolocation.latitude,
          longitude: this.emulation.geolocation.longitude,
          accuracy: this.emulation.geolocation.accuracyMeters,
        },
        { sessionId },
      );
    }
  }

  private async applyInheritedStringOverride(options: {
    connection: BrowserCdpConnection;
    sessionId: string;
    method: "Emulation.setLocaleOverride" | "Emulation.setTimezoneOverride";
    params: Readonly<Record<string, unknown>>;
    expression: string;
    expected: string;
    normalize: (value: string) => string;
  }): Promise<void> {
    try {
      await options.connection.send(options.method, options.params, {
        sessionId: options.sessionId,
      });
      return;
    } catch (error) {
      if (!(error instanceof CdpProtocolError) || error.method !== options.method) throw error;
      const current = await options.connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        { expression: options.expression, returnByValue: true },
        { sessionId: options.sessionId },
      );
      const value = isRecord(current.result) ? current.result.value : null;
      if (
        current.exceptionDetails ||
        typeof value !== "string" ||
        options.normalize(value) !== options.normalize(options.expected)
      ) {
        throw error;
      }
    }
  }

  private async normalUserAgentMetadata(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<BrowserUserAgentMetadata> {
    if (this.presentedUserAgent) return this.presentedUserAgent.userAgentMetadata;
    if (!this.userAgentMetadataPromise) {
      this.userAgentMetadataPromise = this.loadNormalUserAgentMetadata(connection, sessionId);
    }
    try {
      return await this.userAgentMetadataPromise;
    } catch (error) {
      this.userAgentMetadataPromise = null;
      throw error;
    }
  }

  private async loadNormalUserAgentMetadata(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<BrowserUserAgentMetadata> {
    let evaluated: { result?: unknown; exceptionDetails?: unknown } | null = null;
    try {
      evaluated = await connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        {
          expression: USER_AGENT_METADATA_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        },
        { sessionId },
      );
    } catch (error) {
      // A page still loading after a relaunch restored it may have no
      // JavaScript context yet; the hidden target below has its own.
      if (!missingExecutionContext(error)) throw error;
    }
    if (
      evaluated &&
      !evaluated.exceptionDetails &&
      isRecord(evaluated.result) &&
      evaluated.result.value !== null &&
      evaluated.result.value !== undefined
    ) {
      return parseUserAgentMetadata(evaluated.result.value);
    }
    return await this.loadUserAgentMetadataFromHiddenTarget(connection);
  }

  /**
   * The User-Agent to present when Chrome's switch emptied its high-entropy
   * Client Hints: Chrome's own brands and full version with this machine's
   * platform version and architecture. Null when the hints are already
   * complete, or cannot be read or derived; Chrome's own then stay.
   */
  private async loadPresentedUserAgent(
    connection: BrowserCdpConnection,
  ): Promise<PresentedUserAgent | null> {
    const separator = this.browserProduct.indexOf("/");
    const browserVersion = separator >= 0 ? this.browserProduct.slice(separator + 1) : "";
    if (!this.userAgent || !/^\d+(\.\d+){3}$/u.test(browserVersion)) return null;
    let metadata: BrowserUserAgentMetadata;
    try {
      metadata = await this.loadUserAgentMetadataFromHiddenTarget(connection);
    } catch (error) {
      if (error instanceof CdpTransportError) throw error;
      return null;
    }
    if (!hasEmptiedHighEntropyHints(metadata)) return null;
    const host = await hostClientHints().catch(() => null);
    if (!host) return null;
    return {
      userAgent: this.userAgent,
      userAgentMetadata: completeClientHints(metadata, browserVersion, host),
    };
  }

  private async loadUserAgentMetadataFromHiddenTarget(
    connection: BrowserCdpConnection,
  ): Promise<BrowserUserAgentMetadata> {
    const created = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
      ...this.contextScope(),
      url: "about:blank",
      hidden: true,
    });
    if (typeof created.targetId !== "string") {
      throw new Error("browser could not create a hidden metadata target");
    }
    this.metadataTargetIds.add(created.targetId);
    let metadata: BrowserUserAgentMetadata | null = null;
    let metadataError: unknown = null;
    try {
      const attached = await connection.send<{ sessionId?: unknown }>("Target.attachToTarget", {
        targetId: created.targetId,
        flatten: true,
      });
      if (typeof attached.sessionId !== "string") {
        throw new Error("browser could not attach its hidden metadata target");
      }
      await connection.send("Page.enable", {}, { sessionId: attached.sessionId });
      if (this.userAgentMetadataSource === "intercepted_local") {
        await navigateToInterceptedMetadataDocument(connection, attached.sessionId);
      } else {
        await navigateBrowserMetadataDocument(connection, attached.sessionId, "chrome://version/");
      }
      const evaluated = await connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        {
          expression: USER_AGENT_METADATA_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        },
        { sessionId: attached.sessionId },
      );
      if (evaluated.exceptionDetails || !isRecord(evaluated.result)) {
        throw new Error("browser could not preserve User-Agent metadata for locale emulation");
      }
      metadata = parseUserAgentMetadata(evaluated.result.value);
    } catch (error) {
      metadataError = error;
    }
    let closeError: unknown = null;
    try {
      const closed = await connection.send<{ success?: unknown }>("Target.closeTarget", {
        targetId: created.targetId,
      });
      if (closed.success !== true) {
        throw new Error("browser could not close its hidden metadata target");
      }
    } catch (error) {
      closeError = error;
    }
    if (metadataError && closeError) {
      throw new AggregateError(
        [metadataError, closeError],
        "browser metadata discovery and cleanup both failed",
      );
    }
    if (metadataError) throw metadataError;
    if (closeError) throw closeError;
    if (!metadata) throw new Error("browser returned no User-Agent metadata");
    return metadata;
  }
}

function parseUserAgentMetadata(value: unknown): BrowserUserAgentMetadata {
  if (!isRecord(value) || typeof value.mobile !== "boolean") {
    throw new Error("browser returned invalid User-Agent metadata");
  }
  const metadata: BrowserUserAgentMetadata = {
    platform: userAgentMetadataString(value.platform),
    platformVersion: userAgentMetadataString(value.platformVersion),
    architecture: userAgentMetadataString(value.architecture),
    model: userAgentMetadataString(value.model),
    mobile: value.mobile,
  };
  const brands = userAgentBrandList(value.brands);
  const fullVersionList = userAgentBrandList(value.fullVersionList);
  const bitness = optionalUserAgentMetadataString(value.bitness);
  const formFactors = userAgentStringList(value.formFactors);
  if (brands) metadata.brands = brands;
  if (fullVersionList) metadata.fullVersionList = fullVersionList;
  if (bitness !== undefined) metadata.bitness = bitness;
  if (typeof value.wow64 === "boolean") metadata.wow64 = value.wow64;
  if (formFactors) metadata.formFactors = formFactors;
  return metadata;
}

function userAgentBrandList(value: unknown): Array<{ brand: string; version: string }> | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error("browser returned invalid User-Agent brands");
  }
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("browser returned invalid User-Agent brand");
    return {
      brand: userAgentMetadataString(entry.brand),
      version: userAgentMetadataString(entry.version),
    };
  });
}

function userAgentStringList(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error("browser returned invalid User-Agent form factors");
  }
  return value.map(userAgentMetadataString);
}

function optionalUserAgentMetadataString(value: unknown): string | undefined {
  return value === undefined ? undefined : userAgentMetadataString(value);
}

function userAgentMetadataString(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 512 || /[\r\n\0]/u.test(value)) {
    throw new Error("browser returned invalid User-Agent metadata");
  }
  return value;
}

function normalizeLocale(value: string): string {
  return value.replaceAll("_", "-").toLocaleLowerCase();
}

/** Answer an authenticating proxy for every page, worker and new tab of the
 * browser. Browser-wide request interception is the only CDP surface that
 * reaches proxy challenges, so each request pauses briefly and is continued
 * unchanged; only a challenge from the proxy itself receives the
 * credentials, and every other challenge keeps the browser's default. */
async function answerProxyChallenges(
  connection: BrowserCdpConnection,
  credentials: { username: string; password: string },
): Promise<Array<() => void>> {
  const unsubscribe = [
    connection.on("Fetch.requestPaused", (event) => {
      const requestId = event.params.requestId;
      if (typeof requestId !== "string") return;
      void connection.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
    }),
    connection.on("Fetch.authRequired", (event) => {
      const requestId = event.params.requestId;
      if (typeof requestId !== "string") return;
      const challenge = event.params.authChallenge;
      const fromProxy = isRecord(challenge) && challenge.source === "Proxy";
      void connection
        .send("Fetch.continueWithAuth", {
          requestId,
          authChallengeResponse: fromProxy
            ? {
                response: "ProvideCredentials",
                username: credentials.username,
                password: credentials.password,
              }
            : { response: "Default" },
        })
        .catch(() => undefined);
    }),
  ];
  try {
    await connection.send("Fetch.enable", {
      handleAuthRequests: true,
      patterns: [{ urlPattern: "*" }],
    });
  } catch (error) {
    for (const stop of unsubscribe) stop();
    throw error;
  }
  return unsubscribe;
}
