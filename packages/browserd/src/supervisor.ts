import type { BrowserObservation } from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readAttachedTabLedger, removeAttachedTabLedger } from "./attached-tab-ledger";
import type { BrowserRuntimeSnapshot } from "./cdp-driver/types";
import { EphemeralChromiumContextPool } from "./chromium-context-pool";
import { removeDetachedBrowserRecord } from "./detached-browsers";
import { ManagedBrowserRunner } from "./runner";
import {
  managedProfileUseInventory,
  reapManagedBrowserProcesses,
} from "./runner/managed-processes";
import { reapOrphanedAgentBrowserDaemons } from "./runner/agent-browser-daemons";
import { captureEncryptedBrowserProfile } from "./state-artifact";
import {
  type BrowserStateCaptureReceipt,
  BrowserStateTransferConflictError,
  BrowserStateTransferOutcomeUnknownError,
} from "./state-journal";
import {
  type ValidatedBrowserStateCaptureInput,
  captureRequestDigest,
  validateCaptureInput,
} from "./supervisor/capture";
import { binding, waitHoldEnds } from "./supervisor/idle-rules";
import { isUuid } from "./supervisor/launch-failure";
import { aggregateFailure, hasPreservableWorkingRuntime } from "./supervisor/limits";
import { profileManifest } from "./supervisor/restore-profile";
import { validateSessionOptions } from "./supervisor/session-options";
import type {
  BrowserSessionReference,
  BrowserStateCaptureInput,
  BrowserSupervisorCreation,
  BrowserSupervisorDriver,
  BrowserSupervisorDriverContext,
  BrowserSupervisorOptions,
  BrowserSupervisorSession,
  BrowserSupervisorSessionOptions,
  BrowserSupervisorTransport,
  Runtime,
  ValidatedBrowserSupervisorSessionOptions,
} from "./supervisor/types";
import { SupervisorWorkingCopies } from "./supervisor/working-copies";
import {
  lastRecordedBrowserProcess,
  unavailable as workingRuntimeUnavailable,
} from "./working-runtime-journal";

/** One placement-local authority hosting many independently fenced browser sessions. */
export class BrowserSupervisor extends SupervisorWorkingCopies {
  protected async createEphemeralDriver(
    context: BrowserSupervisorDriverContext,
    options: BrowserSupervisorOptions,
  ): Promise<BrowserSupervisorDriver> {
    if (
      !options.ephemeralContextPoolEnabled ||
      context.transport.kind !== "managed" ||
      !context.transport.ephemeralPartition
    ) {
      throw new InteractionControllerError(
        "unsupported",
        "ephemeral browser contexts are disabled by the operator",
      );
    }
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          context.transport.ephemeralPartition,
          context.browserExecutablePath ?? "default",
          "headless-default-egress-v1",
        ]),
      )
      .digest("hex");
    let pool = this.contextPools.get(key);
    if (!pool || pool.isTerminal()) {
      // A failed terminal pool still owns the only cleanup proof. Do not
      // replace it until its retained shutdown has positively completed.
      if (pool) await pool.close();
      const poolDirectory = join(this.rootDirectory, "sessions", randomUUID());
      pool = new EphemeralChromiumContextPool({
        authorityKey: key,
        onTerminal: () => {
          if (this.closed) return;
          // Do not await retirement from pool shutdown: driver.close joins that
          // same shutdown promise. Each end is fenced/deduplicated by `ending`.
          void this.retireTerminalSessions().catch((error) => {
            console.error("browser terminal-session retirement failed", error);
          });
        },
        launch: async () => {
          const runner = await ManagedBrowserRunner.create({
            profileDirectory: join(poolDirectory, "profile"),
            headed: false,
            ...(options.networkIsolation === false ? { networkIsolation: false } : {}),
            ...(context.browserExecutablePath
              ? { browserExecutablePath: context.browserExecutablePath }
              : {}),
          });
          return {
            run: runner.run.bind(runner),
            terminate: async () => {
              await runner.terminate();
              await rm(poolDirectory, { recursive: true, force: true });
              await this.discardStoppedBrowserCaches(poolDirectory);
            },
          };
        },
      });
      this.contextPools.set(key, pool);
    }
    return await pool.createDriver(key, {
      browserSessionId: context.browserSessionId,
      controllerGeneration: context.controllerGeneration,
      resolveWorkspaceFiles: context.resolveWorkspaceFiles,
      downloadDirectory: context.downloadDirectory,
      ...(context.downloadEvents ? { downloadEvents: context.downloadEvents } : {}),
      ...(context.passkeys ? { passkeys: context.passkeys } : {}),
    });
  }

  static async open(options: BrowserSupervisorOptions): Promise<BrowserSupervisor> {
    const supervisor = new BrowserSupervisor(options);
    await mkdir(join(supervisor.rootDirectory, "sessions"), {
      recursive: true,
      mode: 0o700,
    });
    await chmod(supervisor.rootDirectory, 0o700);
    if (!options.createDriver) {
      await reapManagedBrowserProcesses(supervisor.rootDirectory, async (directory) => {
        // A durable launch/retirement history can include an accepted unknown
        // outcome. Startup has no current human admission to settle it. Keep
        // that exact directory; explicit bound cleanup remains authoritative.
        try {
          await lstat(join(directory, "working-runtime.sqlite"));
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      // Launcher daemons an earlier release left behind after their browser
      // ended serve nothing and never exit on their own. Startup must not
      // fail because one of them could not be stopped.
      await reapOrphanedAgentBrowserDaemons(supervisor.rootDirectory).catch(() => 0);
      // Caches of browsers that are no longer running, including those of
      // sessions that ended before launches kept caches in the session.
      void supervisor.releaseStoppedBrowserCaches();
    }
    // Browsers an earlier controller handed off and nobody used since are
    // stopped now rather than at the first sweep; recent ones are counted so
    // this controller is not stopped as empty before their idle time ends.
    void supervisor.releaseDetachedBrowsers();
    // Cleanup a crashed controller left undone in a person's own Chrome.
    void supervisor.releaseAttachedLeftovers();
    return supervisor;
  }

  /** A browser this controller launches always shows a tab. */
  async createSession(
    optionsInput: BrowserSupervisorSessionOptions & {
      transport?: Exclude<BrowserSupervisorTransport, { kind: "attached_chrome" }>;
    },
    creation?: BrowserSupervisorCreation,
  ): Promise<BrowserSupervisorSession & { observation: BrowserObservation }>;
  async createSession(
    optionsInput: BrowserSupervisorSessionOptions,
    creation?: BrowserSupervisorCreation,
  ): Promise<BrowserSupervisorSession>;
  async createSession(
    optionsInput: BrowserSupervisorSessionOptions,
    creation: BrowserSupervisorCreation = {},
  ): Promise<BrowserSupervisorSession> {
    this.assertOpen();
    const options = validateSessionOptions(optionsInput);
    if (
      options.transport.kind === "managed" &&
      options.transport.ephemeralPartition &&
      !this.ephemeralContextPoolEnabled
    ) {
      throw new InteractionControllerError(
        "unsupported",
        "ephemeral browser contexts are disabled by the operator",
      );
    }
    const request = this.createValidatedSession(options, creation.acceptsNoObservation === true);
    this.creationRequests.add(request);
    try {
      return await request;
    } finally {
      this.creationRequests.delete(request);
      options.restore?.dataKey.fill(0);
      options.restore?.aad.fill(0);
    }
  }

  private async createValidatedSession(
    options: ValidatedBrowserSupervisorSessionOptions,
    acceptsNoObservation: boolean,
  ): Promise<BrowserSupervisorSession> {
    await this.retireTerminalSessions();
    // A handed-off browser being stopped for idleness is never adopted while
    // it dies; its recovery relaunches it once the stop settles. The check
    // must not yield when nothing is being stopped, so the claim below stays
    // atomic with it.
    for (
      let releasing = this.releasingDetached.get(options.browserSessionId);
      releasing;
      releasing = this.releasingDetached.get(options.browserSessionId)
    ) {
      await releasing.catch(() => undefined);
    }
    const active = this.sessions.get(options.browserSessionId);
    if (active) {
      this.assertSameBinding(active, options);
      await this.recordWorkingAuthority(active, options);
      return {
        ...binding(active),
        ...displayOf(active),
        observation: await this.currentObservation(active, acceptsNoObservation),
      };
    }
    const pending = this.creating.get(options.browserSessionId);
    if (pending) {
      const runtime = await pending;
      this.assertSameBinding(runtime, options);
      await this.recordWorkingAuthority(runtime, options);
      return {
        ...binding(runtime),
        ...displayOf(runtime),
        observation: await this.currentObservation(runtime, acceptsNoObservation),
      };
    }
    if (this.sessions.size + this.creating.size >= this.maxSessions) {
      throw new InteractionControllerError(
        "capacity_exhausted",
        `This machine is already running its limit of ${this.maxSessions} managed browsers. End browser sessions that are no longer needed, then open a new one; retrying will not help until one ends.`,
      );
    }
    const creation = this.buildRuntime(options, acceptsNoObservation);
    this.creating.set(options.browserSessionId, creation);
    try {
      const runtime = await creation;
      if (this.closed) {
        try {
          await this.disposeRuntime(runtime, false);
        } catch (error) {
          this.cleanupUncertain = true;
          throw error;
        }
        throw new InteractionControllerError(
          "resource_unavailable",
          "browser supervisor is closed",
        );
      }
      // This controller holds the browser now; an earlier handoff record
      // must not outlive that.
      await removeDetachedBrowserRecord(runtime.sessionDirectory).catch(() => undefined);
      // A wait hold set on the handed-off browser carries over: another
      // session's use does not end the waiting session's wait.
      const detachedHold = this.detachedWaitHolds.get(options.browserSessionId);
      this.detachedWaitHolds.delete(options.browserSessionId);
      if (detachedHold !== undefined && runtime.waitHoldUntil === null) {
        runtime.waitHoldUntil = detachedHold;
        await this.leaseWaitHold(
          runtime.sessionDirectory,
          waitHoldEnds(runtime.lastUsedAt, runtime.waitHoldUntil),
        );
      }
      this.sessions.set(options.browserSessionId, runtime);
      const observation =
        runtime.creationObservation ??
        (runtime.startedWithoutTab
          ? null
          : await this.currentObservation(runtime, acceptsNoObservation));
      runtime.creationObservation = null;
      runtime.startedWithoutTab = false;
      // The browser opened even if its first page did not load; say why in
      // plain words rather than leave the caller to infer it from the
      // browser's error page.
      const loadError = runtime.driver.startLoadError;
      const notice = [
        loadError
          ? `initialUrl did not load (${loadError}); the tab shows the browser's error page.`
          : null,
        runtime.driver.networkNotice,
        runtime.driver.display === "offscreen" ? offscreenBrowserNotice(process.platform) : null,
      ]
        .filter((line): line is string => Boolean(line))
        .join(" ");
      return {
        ...binding(runtime),
        ...displayOf(runtime),
        observation,
        ...(notice ? { notice } : {}),
      };
    } finally {
      if (this.creating.get(options.browserSessionId) === creation) {
        this.creating.delete(options.browserSessionId);
      }
    }
  }

  captureState(inputValue: BrowserStateCaptureInput): Promise<BrowserStateCaptureReceipt> {
    this.assertOpen();
    const input = validateCaptureInput(inputValue);
    const previous = this.stateTransferTails.get(input.browserSessionId) ?? Promise.resolve();
    const result = previous
      .then(async () => await this.performCapture(input))
      .finally(() => {
        input.dataKey.fill(0);
        input.aad.fill(0);
      });
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.stateTransferTails.set(input.browserSessionId, tail);
    void tail.finally(() => {
      if (this.stateTransferTails.get(input.browserSessionId) === tail) {
        this.stateTransferTails.delete(input.browserSessionId);
      }
    });
    return result;
  }

  async endSession(
    reference: BrowserSessionReference,
    options: {
      removeState?: boolean;
      /** The person explicitly ends this browser after its controller lost
       * it: discard a preserved working runtime instead of refusing. Cleanup
       * paths (a failed or expired resume) never set this, so a possibly
       * accepted launch stays preserved for recovery there. */
      discardWorkingRuntime?: boolean;
      /** The control plane is returning an expired resume to its checkpoint:
       * when this generation's launch never recorded completion and no
       * process runs its profile, move its whole session directory aside
       * intact instead of refusing. Nothing is deleted. */
      setAsideInterruptedLaunch?: boolean;
    } = {},
  ): Promise<void> {
    return await this.finishSession(reference, options, false);
  }

  private async finishSession(
    reference: BrowserSessionReference,
    options: {
      removeState?: boolean;
      discardWorkingRuntime?: boolean;
      setAsideInterruptedLaunch?: boolean;
    },
    suspendForShutdown: boolean,
  ): Promise<void> {
    if (!isUuid(reference.browserSessionId)) throw new Error("browserSessionId must be a UUID");
    const pending = this.creating.get(reference.browserSessionId);
    if (pending) await pending;
    const stateTransfer = this.stateTransferTails.get(reference.browserSessionId);
    if (stateTransfer) await stateTransfer.catch(() => undefined);
    if (!this.sessions.has(reference.browserSessionId)) {
      for (
        let releasing = this.releasingDetached.get(reference.browserSessionId);
        releasing;
        releasing = this.releasingDetached.get(reference.browserSessionId)
      ) {
        await releasing.catch(() => undefined);
      }
      const sessionDirectory = join(this.rootDirectory, "sessions", reference.browserSessionId);
      // An attached session released earlier: its end still cleans up what
      // the release could not, then forgets the session's tabs.
      if (!suspendForShutdown) await this.endReleasedAttachedSession(sessionDirectory);
      let workingRuntimePresent = true;
      try {
        await lstat(join(sessionDirectory, "working-runtime.sqlite"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        workingRuntimePresent = false;
      }
      // Missing memory cannot acknowledge cleanup of a possibly accepted
      // launch. Its exact binding/holder must stay addressable for cleanup,
      // unless this generation's latest launch provably never completed, or
      // the control plane explicitly discards this exact generation: a
      // person's end (removing its state) or the retirement of a browser
      // whose task moved to another machine (keeping its state on disk).
      if (workingRuntimePresent) {
        await this.whileNoAdoption(reference.browserSessionId, async () => {
          if (options.discardWorkingRuntime === true && !suspendForShutdown) {
            await this.retireNonResidentWorkingRuntime(
              reference,
              sessionDirectory,
              options.removeState === true,
            );
          } else if (
            options.removeState === true &&
            options.setAsideInterruptedLaunch === true &&
            !suspendForShutdown
          ) {
            await this.setAsideInterruptedLaunch(reference, sessionDirectory);
          } else {
            await this.cleanupAbandonedLaunch(
              reference,
              sessionDirectory,
              options.removeState === true,
            );
          }
        });
        return;
      }
    }
    const usedAt = this.sessions.get(reference.browserSessionId)?.lastUsedAt;
    const runtime = this.requireBound(reference);
    // A controller shutdown is not a use: the handoff record keeps the time
    // of the browser's last real request.
    if (suspendForShutdown && usedAt !== undefined) runtime.lastUsedAt = usedAt;
    if (runtime.externalAuthTail) await runtime.externalAuthTail;
    const existing = this.ending.get(reference.browserSessionId);
    if (existing) {
      await existing;
      // An explicit end must never acknowledge a recoverable shutdown as retirement.
      if (!suspendForShutdown && runtime.workingReceipt?.intent === "suspend")
        throw workingRuntimeUnavailable();
      return;
    }
    if (runtime.recovery) await runtime.recovery.catch(() => undefined);
    const raced = this.ending.get(reference.browserSessionId);
    if (raced) {
      await raced;
      if (!suspendForShutdown && runtime.workingReceipt?.intent === "suspend")
        throw workingRuntimeUnavailable();
      return;
    }
    const driverAlreadyClosed = runtime.lifecycle === "captured";
    const preserveWorkingRuntime = suspendForShutdown && hasPreservableWorkingRuntime(runtime);
    runtime.lifecycle = "ending";
    const ending = (async () => {
      if (runtime.driver.isTerminal?.() || preserveWorkingRuntime) {
        // Settle already-dispatched commands before their durable journals close.
        // lifecycle=ending fences queued/new dispatches without replaying input.
        await runtime.controller.waitForIdle();
      }
      // Closing the driver also closes the empty tabs a session opened in the
      // person's own Chrome, on every path: an end, a shutdown or a restart.
      await this.disposeRuntime(
        runtime,
        options.removeState ?? false,
        driverAlreadyClosed,
        preserveWorkingRuntime,
      );
    })();
    this.ending.set(reference.browserSessionId, ending);
    try {
      await ending;
      this.sessions.delete(reference.browserSessionId);
      // An ended attached session will not continue in its tabs.
      if (!suspendForShutdown && runtime.options.transport.kind === "attached_chrome") {
        const ledger = readAttachedTabLedger(runtime.sessionDirectory);
        if (ledger?.settled) removeAttachedTabLedger(runtime.sessionDirectory);
      }
    } finally {
      if (this.ending.get(reference.browserSessionId) === ending) {
        this.ending.delete(reference.browserSessionId);
      }
    }
  }

  /** Browser sessions whose directory is on this machine while no browser of
   * theirs is held here: finished ones, and ones a later request continues.
   * Only the control plane knows which are which. */
  async storedSessions(): Promise<string[]> {
    this.assertOpen();
    const entries = await readdir(join(this.rootDirectory, "sessions"), {
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return entries
      .filter((entry) => entry.isDirectory() && isUuid(entry.name))
      .map((entry) => entry.name)
      .filter((id) => !this.detachedUnsettled(id));
  }

  /** Which private profiles any process names now, for `removeStoredSession`. */
  async profileUse(): Promise<((profileDirectory: string) => boolean) | null> {
    return await managedProfileUseInventory();
  }

  /** Remove everything a finished browser session left on this machine. The
   * control plane names only sessions that can never be used again. One this
   * controller holds, is starting, ending or adopting is left alone. A
   * browser still running the private profile is stopped by verified identity
   * first, and the files stay (this throws) while any process may still use
   * them. `usesProfile` is one process inventory shared by a batch, because
   * reading every process per session takes seconds on a busy machine; null
   * where there is none. Returns whether the session's files are gone. */
  async removeStoredSession(
    browserSessionId: string,
    usesProfile: ((profileDirectory: string) => boolean) | null,
  ): Promise<boolean> {
    this.assertOpen();
    if (!isUuid(browserSessionId)) throw new Error("browserSessionId must be a UUID");
    if (this.detachedUnsettled(browserSessionId)) return false;
    const sessionDirectory = join(this.rootDirectory, "sessions", browserSessionId);
    await this.endReleasedAttachedSession(sessionDirectory);
    // Tabs left in the person's own browser still need this record to close.
    if (readAttachedTabLedger(sessionDirectory)) return false;
    let removed = false;
    await this.whileNoAdoption(browserSessionId, async () => {
      if (this.sessions.has(browserSessionId) || this.creating.has(browserSessionId)) return;
      const profileDirectory = join(sessionDirectory, "profile");
      if (usesProfile?.(profileDirectory) !== false) {
        // Only Linux finds a browser by its profile alone; macOS needs the
        // process the session recorded.
        const recorded = await lastRecordedBrowserProcess(sessionDirectory, browserSessionId);
        await this.stopEndedProcess(
          profileDirectory,
          recorded?.profileDirectory === profileDirectory ? recorded : null,
        );
        await this.assertProfileUnused(profileDirectory);
      }
      await rm(sessionDirectory, { recursive: true, force: true });
      await rm(join(this.rootDirectory, "set-aside", browserSessionId), {
        recursive: true,
        force: true,
      });
      await this.discardStoppedBrowserCaches(sessionDirectory);
      this.detachedWaitHolds.delete(browserSessionId);
      removed = true;
    });
    return removed;
  }

  /** The end of an attached session no runtime holds (it was released): settle
   * whatever cleanup its release left, and forget its tabs once settled. */
  private async endReleasedAttachedSession(sessionDirectory: string): Promise<void> {
    const ledger = readAttachedTabLedger(sessionDirectory);
    if (!ledger) return;
    if (!ledger.settled && !(await this.settleAttachedLeftovers(ledger.browserSessionId))) return;
    removeAttachedTabLedger(sessionDirectory);
  }

  private async retireTerminalSessions(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()]
        .filter((runtime) => runtime.driver.isTerminal?.())
        .map((runtime) => this.endSession(binding(runtime))),
    );
  }

  async close(): Promise<void> {
    if (this.closePromise) return await this.closePromise;
    this.closed = true;
    if (this.idleReleaseTimer) clearInterval(this.idleReleaseTimer);
    this.idleReleaseTimer = null;
    this.closePromise = this.performClose();
    return await this.closePromise;
  }

  private async performClose(): Promise<void> {
    await this.attachedSweep?.catch(() => undefined);
    await this.cacheSweep?.catch(() => undefined);
    await Promise.allSettled([...this.creationRequests]);
    await Promise.allSettled([...this.creating.values()]);
    // A browser already unused for the idle release time is stopped, not
    // handed off: its successor would only stop it later, and if its session
    // never returns nothing would. Its next request relaunches it as usual.
    await this.releaseIdleRuntimes().catch(() => undefined);
    const active = [...this.sessions.values()];
    const results = await Promise.allSettled(
      active.map(async (runtime) => await this.finishSession(binding(runtime), {}, true)),
    );
    const poolResults = await Promise.allSettled(
      [...this.contextPools.values()].map((pool) => pool.close()),
    );
    this.contextPools.clear();
    const failures = [...results, ...poolResults].flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (this.cleanupUncertain)
      failures.push(new Error("previous browser cleanup remains unsettled"));
    if (failures.length > 0) {
      this.cleanupUncertain = true;
      throw new AggregateError(failures, "browser supervisor shutdown failed");
    }
  }

  private async performCapture(input: ValidatedBrowserStateCaptureInput) {
    const runtime = this.requireBound(input);
    if (
      runtime.options.transport.kind === "attached_chrome" ||
      runtime.options.transport.kind === "external_provider" ||
      runtime.options.transport.engine === "lightpanda" ||
      Boolean(runtime.options.transport.ephemeralPartition)
    ) {
      throw new InteractionControllerError(
        "unsupported",
        "this browser engine does not support portable profile capture",
      );
    }
    const requestDigest = captureRequestDigest(input);
    let replay: BrowserStateCaptureReceipt | null;
    try {
      replay = runtime.stateJournal.begin(input.operationId, requestDigest);
    } catch (error) {
      if (error instanceof BrowserStateTransferOutcomeUnknownError) {
        throw new InteractionControllerError(
          "outcome_unknown",
          "browser state upload outcome is unknown and must be reconciled before retry",
        );
      }
      if (error instanceof BrowserStateTransferConflictError) {
        throw new InteractionControllerError(
          "operation_conflict",
          "browser state operation id is already bound to another request",
        );
      }
      throw error;
    }
    if (replay) return replay;
    if (runtime.lifecycle !== "active") {
      runtime.stateJournal.abandonPrepared(input.operationId, requestDigest);
      throw new InteractionControllerError(
        "resource_unavailable",
        "browser session is not available for state capture",
      );
    }

    const transferDirectory = join(runtime.sessionDirectory, "state-transfers");
    const artifactPath = join(transferDirectory, `${input.operationId}.ogbs`);
    await mkdir(transferDirectory, { recursive: true, mode: 0o700 });
    await rm(artifactPath, { force: true });
    let snapshot: BrowserRuntimeSnapshot | null = null;
    let driverClosed = false;
    let uploadDispatched = false;
    try {
      // Capture needs a live snapshot. Recover a definitively lost managed
      // process before entering the capture fence; explicit-restore engines
      // still refuse this path, and no input or upload is replayed.
      await this.recoverIfUnavailable(runtime);
      if (runtime.lifecycle !== "active") {
        throw new InteractionControllerError(
          "resource_unavailable",
          "browser session is not available for state capture",
        );
      }
      runtime.lifecycle = "capturing";
      await runtime.controller.waitForIdle();
      await runtime.downloadStore?.interruptInProgress("browser_restarted");
      snapshot = await runtime.driver.runtimeSnapshot();
      const cookies = await runtime.driver.captureSessionCookies?.();
      if (cookies) runtime.driverContext.headlessSessionCookies = cookies;
      this.retireWorkingRuntime(runtime);
      await runtime.driver.close();
      driverClosed = true;
      if (runtime.workingJournal && runtime.workingReceipt?.intent === "retire") {
        runtime.workingReceipt = runtime.workingJournal.complete(runtime.workingReceipt, null);
      }
      const manifest = profileManifest(runtime, snapshot);
      const artifact = await captureEncryptedBrowserProfile({
        profileDirectory: runtime.driverContext.profileDirectory,
        artifactPath,
        dataKey: input.dataKey,
        aad: input.aad,
        manifest,
        ...(cookies ? { headlessSessionCookies: cookies } : {}),
      });
      if (input.afterCapture === "restart") {
        await this.restartRuntime(runtime, snapshot, "state_capture");
        driverClosed = false;
        runtime.lifecycle = "active";
      }

      runtime.stateJournal.markDispatched(input.operationId, requestDigest);
      uploadDispatched = true;
      await this.uploadArtifact(artifactPath, input.upload);
      const receipt = runtime.stateJournal.complete(input.operationId, requestDigest, {
        operationId: input.operationId,
        browserSessionId: input.browserSessionId,
        controllerGeneration: input.controllerGeneration,
        objectKey: input.objectKey,
        ...artifact,
      });
      if (input.afterCapture === "stop") {
        runtime.lifecycle = "captured";
        delete runtime.driverContext.headlessSessionCookies;
      }
      return receipt;
    } catch (error) {
      const failures: unknown[] = [error];
      if (driverClosed && snapshot) {
        try {
          await this.restartRuntime(runtime, snapshot, "state_capture");
          driverClosed = false;
          runtime.lifecycle = "active";
        } catch (restartError) {
          failures.push(restartError);
        }
      } else if (runtime.lifecycle === "capturing") {
        runtime.lifecycle = "active";
      }
      try {
        if (uploadDispatched) {
          runtime.stateJournal.markOutcomeUnknown(input.operationId, requestDigest);
        } else {
          runtime.stateJournal.abandonPrepared(input.operationId, requestDigest);
        }
      } catch (journalError) {
        failures.push(journalError);
      }
      if (failures.length > 1) {
        throw aggregateFailure(failures, "browser state capture did not recover cleanly", error);
      }
      throw error;
    } finally {
      await rm(artifactPath, { force: true }).catch(() => undefined);
    }
  }
}

/** The display the running browser was launched with, for the caller to
 * report instead of inferring it from the requested mode. */
function displayOf(runtime: Runtime): { display?: "window" | "offscreen" } {
  const display = runtime.driver.display;
  return display ? { display } : {};
}

/** One short line for the agent when a headed browser was launched offscreen
 * (the session line already says it has no window): what a person at the
 * machine can see, and what to use for a step only they can do. On macOS a
 * managed browser is offscreen so it never takes over the person's screen; on
 * Linux only when there is no display. */
export function offscreenBrowserNotice(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? "A person sees it only in the live view; for a step they must do at this Mac, use placement attached_device, or computer_open then browser_open with linkedComputerSessionId."
    : "A person sees it only in the live view; for a step that needs a real window, use placement attached_device.";
}
