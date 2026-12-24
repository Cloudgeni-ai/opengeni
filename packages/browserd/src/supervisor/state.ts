import {
  BROWSER_WAIT_HOLD_MAX_MS,
  type BrowserObservation,
  type BrowserTarget,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { InteractionControllerError } from "@opengeni/interaction";
import { join, resolve } from "node:path";
import {
  type AttachedBrowserBridgeConnector,
  connectAttachedBrowserBridge,
} from "../attached-cdp/bridge";
import { discardBrowserCaches, sweepStoppedBrowserCaches } from "../browser-cache";
import type { EphemeralChromiumContextPool } from "../chromium-context-pool";
import { readDetachedBrowserRecord, writeDetachedBrowserRecord } from "../detached-browsers";
import { uploadBrowserDownload } from "../download-upload";
import { BROWSER_LEASE_TTL_MS, browserLeasePath, extendProcessLease } from "../process-lease";
import type { RecordingFrameSource } from "../recording";
import { type OwnedManagedBrowserProcess } from "../runner/types";
import {
  assertManagedBrowserProfileUnused,
  inspectOwnedManagedBrowserProcess,
  managedProfileUseInventory,
  stopEndedManagedBrowserProcess,
} from "../runner/managed-processes";
import { type BrowserStateUploadAuthority, uploadBrowserStateArtifact } from "../state-upload";
import { writeLiveBrowserTabs, writeStoppedBrowserTabs } from "../stopped-browser-tabs";
import { RECENT_USE_UPDATE_HOLD_MS, type UpdateBlocker } from "../update-admission";
import {
  ADOPTION_IN_FLIGHT,
  type AdoptionBoundary,
  activeAdoptionLocked,
  adoptionAuthority,
  adoptionPaths,
  withWorkingDirectoryLock,
} from "../working-copy-adoption";
import {
  type BrowserWorkingRuntimeAuthority,
  unavailable as workingRuntimeUnavailable,
} from "../working-runtime-journal";
import { createBrowserDriver } from "./driver-factory";
import {
  type WaitHold,
  binding,
  nextWaitHold,
  restartPreservesRuntime,
  waitHoldEnds,
} from "./idle-rules";
import { BROWSER_IDLE_RELEASE_MS, snapshotWithTargets } from "./limits";
import { networkRouteMaterialDigest, restoreAuthorityDigest } from "./restore-authority";
import { restorableTargets, stoppedTabsOf } from "./stopped-tabs";
import type {
  BrowserObservationNoticeOptions,
  BrowserProcessState,
  BrowserSessionReference,
  BrowserSupervisorDriver,
  BrowserSupervisorDriverContext,
  BrowserSupervisorOptions,
  BrowserSupervisorSession,
  PresenceHold,
  Runtime,
  ValidatedBrowserSupervisorSessionOptions,
} from "./types";
import { boundedPositiveInteger } from "./values";
import { canonicalJson } from "@opengeni/interaction/browser-state-authority";

const DEFAULT_MAX_SESSIONS = 64;

const IDLE_RELEASE_SWEEP_MS = 60_000;

/** A browser whose own process leaves this many browser-level probes in a row
 * unanswered, this far apart, is hung (about 30 s of silence with each probe's
 * 2 s wait). A busy or stuck page does not stop the browser process from
 * answering, so this only catches a browser that can no longer serve any call. */
const HUNG_BROWSER_PROBES = 5;

const HUNG_BROWSER_PROBE_INTERVAL_MS = 4_000;

/** The sessions one supervisor holds, what it was configured with, and the checks every operation starts with. @internal */
export abstract class SupervisorState {
  readonly rootDirectory: string;
  protected readonly maxSessions: number;
  protected readonly ephemeralContextPoolEnabled: boolean;
  protected readonly passkeysEnabled: boolean;
  protected readonly contextPools = new Map<string, EphemeralChromiumContextPool>();
  protected readonly createDriver: (
    context: BrowserSupervisorDriverContext,
  ) => Promise<BrowserSupervisorDriver>;
  protected readonly uploadArtifact: (
    artifactPath: string,
    authority: BrowserStateUploadAuthority,
  ) => Promise<void>;
  protected readonly uploadFile: typeof uploadBrowserDownload;
  protected readonly inspectOwnedProcess: typeof inspectOwnedManagedBrowserProcess;
  protected readonly stopEndedProcess: typeof stopEndedManagedBrowserProcess;
  protected readonly assertProfileUnused: typeof assertManagedBrowserProfileUnused;
  protected readonly afterAdoptionPhase:
    | ((boundary: AdoptionBoundary) => Promise<void>)
    | undefined;
  private readonly afterWorkingDirectoryClaim:
    | ((operation: "end" | "launch", browserSessionId: string) => Promise<void>)
    | undefined;
  protected readonly sessions = new Map<string, Runtime>();
  protected readonly creating = new Map<string, Promise<Runtime>>();
  /** Browsers whose working copy is being adopted by this process. */
  protected readonly adopting = new Set<string>();
  /** Browsers whose preserved working copy is being ended, retired or set
   * aside by this process; an adoption may not start meanwhile. */
  protected readonly endingWorkingCopies = new Set<string>();
  protected readonly creationRequests = new Set<Promise<BrowserSupervisorSession>>();
  protected readonly ending = new Map<string, Promise<void>>();
  protected readonly stateTransferTails = new Map<string, Promise<void>>();
  protected closed = false;
  protected closePromise: Promise<void> | null = null;
  protected cleanupUncertain = false;
  /** Browsers whose failed reattach could not prove its transport detached. */
  protected readonly recoveryTransportsUncertain = new Set<string>();
  protected readonly idleReleaseMs: number;
  protected readonly now: () => number;
  private readonly hungBrowserProbes: number;
  private readonly hungBrowserProbeIntervalMs: number;
  protected idleReleaseTimer: ReturnType<typeof setInterval> | null = null;
  /** Browsers an earlier controller handed off that this one is stopping. */
  protected readonly releasingDetached = new Map<string, Promise<unknown>>();
  /** Wait holds on handed-off browsers this controller has not adopted, by
   * browser session id (supervisor clock); see `holdForWait`. Read without
   * yielding by the sweep, so a hold set before its claim always counts. */
  protected readonly detachedWaitHolds = new Map<string, number>();
  /** Handed-off browsers the last sweep found still waiting for their idle
   * time; the controller is not empty while any remain. */
  protected detachedWaiting = 0;
  protected detachedSweep: Promise<string[]> | null = null;
  protected attachedSweep: Promise<string[]> | null = null;
  protected cacheSweep: Promise<string[]> | null = null;
  protected readonly connectAttachedBridge: AttachedBrowserBridgeConnector;
  /** Sessions whose failed attached cleanup was already reported. */
  protected readonly attachedLeftoverWarnings = new Set<string>();

  protected constructor(options: BrowserSupervisorOptions) {
    this.rootDirectory = resolve(options.rootDirectory);
    this.connectAttachedBridge = options.connectAttachedBridge ?? connectAttachedBrowserBridge;
    this.ephemeralContextPoolEnabled = options.ephemeralContextPoolEnabled === true;
    this.passkeysEnabled = options.passkeys !== false;
    this.maxSessions = boundedPositiveInteger(
      options.maxSessions ?? DEFAULT_MAX_SESSIONS,
      "maxSessions",
    );
    this.createDriver =
      options.createDriver ??
      (async (context) =>
        await (context.transport.kind === "managed" && context.transport.ephemeralPartition
          ? this.createEphemeralDriver(context, options)
          : createBrowserDriver(
              context,
              options.lightpandaBinary,
              options.headlessShell,
              options.networkIsolation !== false,
              this.connectAttachedBridge,
            )));
    this.uploadArtifact = options.uploadArtifact ?? uploadBrowserStateArtifact;
    this.uploadFile = options.uploadDownload ?? uploadBrowserDownload;
    this.inspectOwnedProcess = options.inspectOwnedProcess ?? inspectOwnedManagedBrowserProcess;
    this.stopEndedProcess = options.stopEndedProcess ?? stopEndedManagedBrowserProcess;
    this.assertProfileUnused = options.assertProfileUnused ?? assertManagedBrowserProfileUnused;
    this.afterAdoptionPhase = options.afterAdoptionPhase;
    this.afterWorkingDirectoryClaim = options.afterWorkingDirectoryClaim;
    this.now = options.now ?? Date.now;
    this.hungBrowserProbes = Math.max(1, options.hungBrowserProbes ?? HUNG_BROWSER_PROBES);
    this.hungBrowserProbeIntervalMs = Math.max(
      0,
      options.hungBrowserProbeIntervalMs ?? HUNG_BROWSER_PROBE_INTERVAL_MS,
    );
    this.idleReleaseMs = options.idleReleaseMs ?? BROWSER_IDLE_RELEASE_MS;
    if (this.idleReleaseMs > 0) {
      this.idleReleaseTimer = setInterval(
        () => {
          void this.releaseIdleBrowsers();
          void this.releaseDetachedBrowsers();
          void this.releaseAttachedLeftovers();
          void this.sweepStagedUploads();
        },
        Math.min(IDLE_RELEASE_SWEEP_MS, this.idleReleaseMs),
      );
      this.idleReleaseTimer.unref?.();
    }
  }

  /**
   * Drops what stopped browsers no longer need. Every session directory
   * whose browser is not running loses its disposable caches; its profile
   * state, journals and downloads stay for a later resume. Caches that
   * sessions which already ended left under ~/.cache (Linux launches before
   * the cache directory was named) are removed. Sessions this controller
   * holds or acts on, and profiles a running browser uses, are left alone.
   * Runs at startup; ending or stopping a browser later removes its caches
   * as it goes. Returns the session ids whose caches were removed.
   */
  async releaseStoppedBrowserCaches(): Promise<string[]> {
    if (this.closed) return [];
    this.cacheSweep ??= sweepStoppedBrowserCaches({
      sessionsDirectory: join(this.rootDirectory, "sessions"),
      busy: (browserSessionId) =>
        this.sessions.has(browserSessionId) ||
        this.creating.has(browserSessionId) ||
        this.ending.has(browserSessionId) ||
        this.adopting.has(browserSessionId) ||
        this.endingWorkingCopies.has(browserSessionId) ||
        this.releasingDetached.has(browserSessionId),
      profileInUse: managedProfileUseInventory,
      stopped: () => this.closed,
    })
      .catch((error: unknown) => {
        console.warn("browserd.cache_sweep_failed", { error: errorMessage(error) });
        return [];
      })
      .finally(() => {
        this.cacheSweep = null;
      });
    return await this.cacheSweep;
  }

  /** The browser on this session's profile has stopped: its caches go.
   * Best effort, since they never decide anything a later resume needs. */
  protected async discardStoppedBrowserCaches(sessionDirectory: string): Promise<void> {
    try {
      await discardBrowserCaches(sessionDirectory);
    } catch (error) {
      console.warn("browserd.cache_discard_failed", {
        sessionDirectory,
        error: errorMessage(error),
      });
    }
  }

  /** Run `body` as the single owner of a browser's working directory: it
   * holds the directory lock (see withWorkingDirectoryLock) for its whole
   * duration, after proving no adoption owns the directory. An adoption,
   * revert, launch or end in any process that holds the lock makes this
   * refuse as busy; a recorded adoption that is not finished makes it refuse
   * as unresolved. With the launch's authority, a recorded adoption that
   * authority approved is carried forward first. */
  protected async withOwnedWorkingDirectory<T>(
    operation: "end" | "launch",
    options: {
      browserSessionId: string;
      controllerGeneration?: string;
      workingRuntimeAuthority?: BrowserWorkingRuntimeAuthority | undefined;
    },
    body: () => Promise<T>,
  ): Promise<T> {
    if (this.adopting.has(options.browserSessionId))
      throw workingRuntimeUnavailable("working_directory_busy");
    const paths = adoptionPaths(this.rootDirectory, options.browserSessionId);
    const authority =
      options.workingRuntimeAuthority && options.controllerGeneration !== undefined
        ? adoptionAuthority({
            controllerGeneration: options.controllerGeneration,
            authority: options.workingRuntimeAuthority,
          })
        : null;
    const result = await withWorkingDirectoryLock(paths, async () => {
      if (await activeAdoptionLocked(paths, authority))
        throw workingRuntimeUnavailable("adoption_unresolved");
      await this.afterWorkingDirectoryClaim?.(operation, options.browserSessionId);
      return { value: await body() };
    });
    if (result === ADOPTION_IN_FLIGHT) throw workingRuntimeUnavailable("working_directory_busy");
    return result.value;
  }

  /** Update safety includes work hidden from the public active-session list.
   * An open session does not by itself make a restart unsafe: a quiescent
   * managed session with a completed working-runtime launch is preserved by
   * graceful shutdown and reattached on its next causal request, and a session
   * whose driver already ended has nothing left to lose. A quiescent attached
   * Chrome session is likewise left intact in the user's browser. Any other
   * session (external providers, launches without a durable working runtime),
   * a JavaScript dialog an agent has yet to answer, or any admitted command
   * still blocks. */
  isIdle(): boolean {
    return this.updateBlockers().length === 0;
  }

  updateBlockers(): UpdateBlocker[] {
    const blockers: UpdateBlocker[] = [];
    if (this.cleanupUncertain) blockers.push({ kind: "browser_cleanup", count: 1 });
    // Each admitted creation is also a creation request. These are overlapping
    // ownership views, not two distinct openings.
    const openings = Math.max(this.creationRequests.size, this.creating.size);
    if (openings) blockers.push({ kind: "browser_creation", count: openings });
    for (const resourceId of this.ending.keys())
      blockers.push({ kind: "browser_closing", resourceId, count: 1 });
    if (this.stateTransferTails.size)
      blockers.push({ kind: "browser_state_transfer", count: this.stateTransferTails.size });
    for (const runtime of this.sessions.values()) {
      // A restart in the middle of a task fails the agent's next calls while
      // it lasts, even for a session that survives it. A session used within
      // the hold is mid-task, so the update waits for a pause.
      if (
        runtime.lifecycle === "active" &&
        runtime.controller.isIdle() &&
        this.now() - runtime.lastUsedAt < RECENT_USE_UPDATE_HOLD_MS
      ) {
        blockers.push({
          kind: "browser_recent_use",
          resourceId: runtime.options.browserSessionId,
          count: 1,
        });
        continue;
      }
      if (restartPreservesRuntime(runtime, this.now())) continue;
      const kind =
        runtime.recovery !== null
          ? "browser_recovery"
          : runtime.externalAuthTail !== null
            ? "browser_authentication"
            : !runtime.controller.isIdle()
              ? "browser_action"
              : "browser_session";
      blockers.push({ kind, resourceId: runtime.options.browserSessionId, count: 1 });
    }
    return blockers;
  }

  /** No session of any lifecycle remains and no work is in flight. */
  isEmpty(): boolean {
    return (
      this.sessions.size === 0 &&
      this.detachedWaiting === 0 &&
      this.detachedSweep === null &&
      this.attachedSweep === null &&
      this.cacheSweep === null &&
      this.isIdle()
    );
  }

  listSessions(): BrowserSessionReference[] {
    return [...this.sessions.values()]
      .filter(
        (runtime) =>
          (runtime.lifecycle === "active" || runtime.lifecycle === "recovering") &&
          !runtime.driver.isTerminal?.(),
      )
      .map(binding);
  }

  /** Discard stagings whose page document is gone (tab closed or navigated
   * to another document), in every running browser or only `only`. */
  protected async sweepStagedUploads(only?: Runtime): Promise<void> {
    for (const runtime of only ? [only] : [...this.sessions.values()]) {
      if (runtime.lifecycle !== "active" || !runtime.workspaceFileStager.holdsGivenFiles) continue;
      try {
        const targets = await runtime.driver.listTargets();
        await runtime.workspaceFileStager.sweep(
          targets.map((target) => ({
            targetId: target.id,
            documentGeneration: target.documentGeneration,
          })),
        );
      } catch (error) {
        console.warn("browserd.staged_upload_sweep_failed", {
          browserSessionId: runtime.options.browserSessionId,
          error: errorMessage(error),
        });
      }
    }
  }

  private recordingSource(runtime: Runtime): RecordingFrameSource {
    const driver = runtime.driver;
    const record = driver.recordFrames;
    if (!record) {
      throw new InteractionControllerError("unsupported", "this browser cannot record video");
    }
    return async (targetId, onFrame, onEnd) => await record.call(driver, targetId, onFrame, onEnd);
  }

  private readonly recordingSources = new WeakMap<BrowserSupervisorDriver, RecordingFrameSource>();

  protected recordingSourceFor(runtime: Runtime): RecordingFrameSource {
    const existing = this.recordingSources.get(runtime.driver);
    if (existing) return existing;
    const source = this.recordingSource(runtime);
    this.recordingSources.set(runtime.driver, source);
    return source;
  }

  /** Runs one use of the browser with its windows presented. Idle windowed
   * browsers park their windows so pages nobody uses stop rendering. */
  protected async presented<T>(runtime: Runtime, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquirePresence(runtime);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  protected async acquirePresence(runtime: Runtime): Promise<() => void> {
    const hold: PresenceHold = { driver: null, release: () => undefined };
    runtime.presence.add(hold);
    await this.bindPresence(runtime, hold);
    return () => {
      if (!runtime.presence.delete(hold)) return;
      runtime.lastUsedAt = this.now();
      hold.driver = null;
      hold.release();
    };
  }

  /** Moves a presence hold onto the runtime's current driver. Presenting is
   * best effort, so this never fails an operation. */
  protected async bindPresence(runtime: Runtime, hold: PresenceHold): Promise<void> {
    while (runtime.presence.has(hold) && hold.driver !== runtime.driver) {
      const driver = runtime.driver;
      let release: () => void = () => undefined;
      try {
        release = (await driver.acquirePresence?.()) ?? release;
      } catch {
        /* Best effort. */
      }
      // Released, or recovery replaced the driver, while acquiring.
      if (!runtime.presence.has(hold) || runtime.driver !== driver) {
        release();
        continue;
      }
      const previous = hold.release;
      hold.driver = driver;
      hold.release = release;
      previous();
    }
  }

  /**
   * Whether the browser process still serves calls. A command deadline alone
   * proves nothing: a busy page or a stuck renderer leaves the browser process
   * answering browser-level probes, and replacing a live browser would lose
   * page state a relaunch can't restore. A process that leaves several probes
   * in a row unanswered, about 30 s of silence, can serve no call at all (its
   * main thread is blocked), so it is hung and only a restart helps. Callers
   * that fail at the same time share one check.
   */
  protected async browserProcessState(runtime: Runtime): Promise<BrowserProcessState> {
    const driver = runtime.driver;
    if (!driver.connectionState) return (await driver.isAvailable!()) ? "connected" : "lost";
    if (runtime.hangCheck) return await runtime.hangCheck;
    const check = (async (): Promise<BrowserProcessState> => {
      for (let probe = 1; ; probe += 1) {
        const state = await driver.connectionState!();
        if (state !== "unresponsive") return state;
        // Recovery already replaced this browser.
        if (runtime.driver !== driver) return "connected";
        if (probe >= this.hungBrowserProbes) return "hung";
        if (this.hungBrowserProbeIntervalMs > 0) await Bun.sleep(this.hungBrowserProbeIntervalMs);
      }
    })();
    runtime.hangCheck = check;
    try {
      return await check;
    } finally {
      if (runtime.hangCheck === check) runtime.hangCheck = null;
    }
  }

  protected rememberObservation(runtime: Runtime, observation: BrowserObservation): void {
    this.rememberTarget(runtime, observation.target);
  }

  /** An observation for a caller that asked for notices says, once, that a
   * relaunch reloaded its tab's page. Other callers (a person's viewer, auth
   * checks, API clients) neither see the notice nor use it up. */
  protected reported(
    runtime: Runtime,
    observation: BrowserObservation,
    options: BrowserObservationNoticeOptions,
  ): BrowserObservation {
    const notice = options.notices
      ? runtime.driver.takeReloadedTabNotice?.(observation.target.id)
      : null;
    return notice ? { ...observation, notice } : observation;
  }

  private rememberTarget(runtime: Runtime, target: BrowserTarget): void {
    const index = runtime.lastTargets.findIndex((entry) => entry.id === target.id);
    if (target.selected) {
      runtime.lastTargets = runtime.lastTargets.map((entry) => ({
        ...entry,
        selected: false,
      }));
    }
    if (index >= 0) runtime.lastTargets[index] = target;
    else runtime.lastTargets.push(target);
    runtime.lastSnapshot = snapshotWithTargets(runtime.lastSnapshot, runtime.lastTargets);
    this.recordLiveTabs(runtime);
  }

  protected rememberTargets(runtime: Runtime, targets: readonly BrowserTarget[]): void {
    runtime.lastTargets = targets.map((target) => ({ ...target }));
    runtime.lastSnapshot = snapshotWithTargets(runtime.lastSnapshot, runtime.lastTargets);
    this.recordLiveTabs(runtime);
  }

  /** Keep the live-tabs record matching this browser's tabs, so a browser
   * that ends together with its controller still leaves them for the next
   * launch. Writes only on a change, in order. Best effort: without the
   * record such a browser's missing tabs are only unexplained. */
  protected recordLiveTabs(runtime: Runtime): void {
    const live = runtime.liveTabs;
    const transport = runtime.options.transport;
    if (!live.ready || transport.kind !== "managed" || transport.ephemeralPartition) return;
    const tabs = stoppedTabsOf(runtime.lastTargets);
    const key = JSON.stringify(tabs);
    if (key === live.key) return;
    live.key = key;
    live.write = live.write
      .then(() => writeLiveBrowserTabs(runtime.sessionDirectory, tabs))
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        console.warn("browserd.live_tabs_record_failed", {
          browserSessionId: runtime.options.browserSessionId,
          error: errorMessage(error),
        });
      });
  }

  protected assertSameBinding(
    runtime: Runtime,
    requested: ValidatedBrowserSupervisorSessionOptions,
  ): void {
    if (runtime.options.controllerGeneration !== requested.controllerGeneration) {
      throw new InteractionControllerError(
        "controller_stale",
        "browser session is already owned by another controller generation",
      );
    }
    if (
      runtime.options.headed !== requested.headed ||
      runtime.options.browserExecutablePath !== requested.browserExecutablePath ||
      (!requested.recoverExistingWorkingDirectory &&
        runtime.options.initialUrl !== requested.initialUrl) ||
      canonicalJson(runtime.options.transport) !== canonicalJson(requested.transport) ||
      canonicalJson(runtime.options.linkedComputer ?? null) !==
        canonicalJson(requested.linkedComputer ?? null) ||
      (!requested.recoverExistingWorkingDirectory &&
        runtime.options.restoreAuthorityDigest !== restoreAuthorityDigest(requested.restore)) ||
      runtime.options.networkRouteAuthorityDigest !==
        (requested.networkRoute?.authorityDigest ?? null) ||
      ((requested.networkRoute?.proxyUrl !== undefined ||
        requested.networkRoute?.providerRoute !== undefined) &&
        runtime.options.networkRouteMaterialDigest !==
          networkRouteMaterialDigest(requested.networkRoute))
    ) {
      throw new InteractionControllerError(
        "operation_conflict",
        "browser session is already active with different launch options",
      );
    }
  }

  protected async recordWorkingAuthority(
    runtime: Runtime,
    options: ValidatedBrowserSupervisorSessionOptions,
  ) {
    if (!runtime.workingJournal || !runtime.workingReceipt || !options.workingRuntimeAuthority) {
      if (options.recoverExistingWorkingDirectory) throw workingRuntimeUnavailable();
      return;
    }
    const previous = runtime.workingReceipt.authority;
    const current = options.workingRuntimeAuthority;
    if (
      current.placementDigest !== previous.placementDigest ||
      current.tokenGeneration < previous.tokenGeneration ||
      (current.tokenGeneration === previous.tokenGeneration &&
        JSON.stringify(current) !== JSON.stringify(previous))
    ) {
      throw workingRuntimeUnavailable();
    }
    if (current.tokenGeneration === previous.tokenGeneration) return;
    const receipt = runtime.workingJournal.begin({
      ...runtime.workingReceipt,
      authority: current,
      process: null,
    });
    let ownedProcess: OwnedManagedBrowserProcess | null = null;
    try {
      ownedProcess = (await runtime.driver.ownedProcessIdentity?.()) ?? null;
    } catch {
      /* An unattested receipt cannot be used for directory recovery. */
    }
    runtime.workingReceipt = runtime.workingJournal.complete(receipt, ownedProcess);
  }

  supportsFencedInputBatches(reference: BrowserSessionReference): boolean {
    return this.requireBound(reference).driver.fencedInputBatches === true;
  }

  supportsFocusedInputObservations(reference: BrowserSessionReference): boolean {
    return this.requireBound(reference).driver.focusedInputObservations === true;
  }

  protected requireActive(reference: BrowserSessionReference): Runtime {
    const runtime = this.requireBound(reference);
    if (runtime.driver.isTerminal?.()) {
      throw new InteractionControllerError(
        "controller_lost",
        "ephemeral browser process generation ended; create a new session",
        false,
      );
    }
    if (runtime.lifecycle !== "active") {
      throw new InteractionControllerError(
        "resource_unavailable",
        "browser session is changing state",
        true,
      );
    }
    return runtime;
  }

  protected requireBound(reference: BrowserSessionReference): Runtime {
    const runtime = this.sessions.get(reference.browserSessionId);
    if (!runtime) {
      throw new InteractionControllerError("resource_not_found", "browser session is not active");
    }
    if (runtime.options.controllerGeneration !== reference.controllerGeneration) {
      throw new InteractionControllerError(
        "controller_stale",
        "browser request targets a stale controller generation",
      );
    }
    runtime.lastUsedAt = this.now();
    return runtime;
  }

  /**
   * Keeps a browser while the agent session using it works or deliberately
   * waits: the control plane renews a short hold every few minutes for as long
   * as that lasts, and the idle release leaves the browser running, page
   * state and all, until the latest hold (see `waitHoldEnds` for the cap). The
   * normal idle time then counts from the hold's end, so a session that just
   * stopped still finds its browser for a while. A hold only ever extends: no
   * renewal, from whichever API process, shortens another, and nothing ever
   * needs to end one. This is not a use of the browser. A time already past
   * changes nothing.
   *
   * A browser handed off by an earlier controller and not adopted yet is
   * held too, so a wait right after a restart or update keeps it. A browser
   * this controller does not hold is left alone, never launched for this.
   * Returns whether the browser is held.
   */
  async holdForWait(reference: BrowserSessionReference, hold: WaitHold): Promise<boolean> {
    const runtime = this.sessions.get(reference.browserSessionId);
    if (runtime) {
      if (runtime.options.controllerGeneration !== reference.controllerGeneration) return false;
      runtime.waitHoldUntil = nextWaitHold(runtime.waitHoldUntil, hold, this.now());
      const ends = waitHoldEnds(runtime.lastUsedAt, runtime.waitHoldUntil);
      await this.leaseWaitHold(runtime.sessionDirectory, ends);
      return this.now() < ends;
    }
    return await this.holdDetachedForWait(reference.browserSessionId, hold);
  }

  /** A wait hold keeps the browser's lease too (process-lease.ts), so a
   * browser whose controller is killed during the wait outlives the wait,
   * and the session finds it again when it resumes. Best effort. */
  protected async leaseWaitHold(sessionDirectory: string, ends: number): Promise<void> {
    if (!Number.isFinite(ends) || ends <= this.now()) return;
    await extendProcessLease(
      browserLeasePath(sessionDirectory),
      Date.now() + (ends - this.now()),
      BROWSER_LEASE_TTL_MS,
    );
  }

  protected detachedUnsettled(browserSessionId: string): boolean {
    return (
      this.closed ||
      this.sessions.has(browserSessionId) ||
      this.creating.has(browserSessionId) ||
      this.ending.has(browserSessionId) ||
      this.adopting.has(browserSessionId) ||
      this.endingWorkingCopies.has(browserSessionId) ||
      this.releasingDetached.has(browserSessionId)
    );
  }

  /** The hold for a handed-off browser: kept in memory for the sweep and in
   * its record, so a further restart keeps it too (best effort). */
  private async holdDetachedForWait(browserSessionId: string, hold: WaitHold): Promise<boolean> {
    if (this.detachedUnsettled(browserSessionId)) return false;
    const sessionDirectory = join(this.rootDirectory, "sessions", browserSessionId);
    const record = await readDetachedBrowserRecord(sessionDirectory, browserSessionId);
    if (!record) {
      // A browser a killed controller left has no record; it is not held,
      // but its lease is kept past the wait for the session to recover it.
      if (!this.detachedUnsettled(browserSessionId)) {
        await this.leaseWaitHold(
          sessionDirectory,
          Math.min(hold.until, this.now() + BROWSER_WAIT_HOLD_MAX_MS),
        );
      }
      return false;
    }
    if (this.detachedUnsettled(browserSessionId)) return false;
    const current = this.detachedWaitHolds.get(browserSessionId) ?? record.waitHoldUntil ?? null;
    const next = nextWaitHold(current, hold, this.now());
    if (next === null) this.detachedWaitHolds.delete(browserSessionId);
    else this.detachedWaitHolds.set(browserSessionId, next);
    const { waitHoldUntil: _previous, ...unheld } = record;
    await writeDetachedBrowserRecord(
      sessionDirectory,
      next === null ? unheld : { ...unheld, waitHoldUntil: next },
    ).catch((error: unknown) => {
      console.warn("browserd.detached_record_failed", {
        browserSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return this.now() < waitHoldEnds(record.lastUsedAt, next);
  }

  /** Keep the tabs a managed browser has as its controller stops it or lets
   * it go, so a browser launched on its profile later can say what became of
   * each. Best effort: without the record a missing tab is only unexplained. */
  protected async recordStoppedTabs(
    runtime: Runtime,
    reason: "idle_release" | "controller_restart",
    driverAvailable: boolean,
  ): Promise<void> {
    const transport = runtime.options.transport;
    if (transport.kind !== "managed" || transport.ephemeralPartition) return;
    let targets: readonly BrowserTarget[] = runtime.lastTargets;
    if (driverAvailable) {
      try {
        targets = await restorableTargets(runtime.driver, await runtime.driver.listTargets());
      } catch {
        // The last tabs this controller saw.
      }
    }
    try {
      await writeStoppedBrowserTabs(runtime.sessionDirectory, {
        version: 2,
        reason,
        ...(reason === "idle_release"
          ? { idleReleaseMinutes: Math.max(1, Math.round(this.idleReleaseMs / 60_000)) }
          : {}),
        stoppedAt: new Date(this.now()).toISOString(),
        tabs: stoppedTabsOf(targets),
      });
    } catch (error) {
      console.warn("browserd.stopped_tabs_record_failed", {
        browserSessionId: runtime.options.browserSessionId,
        error: errorMessage(error),
      });
    }
  }

  protected assertOpen(): void {
    if (this.closed) {
      throw new InteractionControllerError("resource_unavailable", "browser supervisor is closed");
    }
  }
  protected abstract createEphemeralDriver(
    context: BrowserSupervisorDriverContext,
    options: BrowserSupervisorOptions,
  ): Promise<BrowserSupervisorDriver>;
  abstract releaseIdleBrowsers(): Promise<string[]>;
  abstract releaseDetachedBrowsers(): Promise<string[]>;
  abstract releaseAttachedLeftovers(): Promise<string[]>;
}
