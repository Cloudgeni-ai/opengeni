import {
  BROWSER_WAIT_HOLD_MAX_MS,
  type BrowserExternalAuthCommand,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  type BrowserObservation,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  BrowserInteractionController,
  InteractionControllerError,
  InteractionDefiniteDriverError,
} from "@opengeni/interaction";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BrowserRuntimeSnapshot } from "../cdp-driver/types";
import { UnsettledCleanupError } from "../cleanup-error";
import { reportUnexpectedDispatchError } from "../controller-diagnostics";
import { writeDetachedBrowserRecord } from "../detached-browsers";
import { BrowserDownloadStore } from "../downloads";
import type { HeadlessSessionCookies } from "../headless-session-cookies";
import { SqliteBrowserOperationJournal } from "../journal";
import { BrowserPasskeyManager } from "../passkeys";
import { browserLeasePath, handOffProcessLease } from "../process-lease";
import { markProfileExitedCleanly } from "../profile-exit-state";
import type { OwnedManagedBrowserProcess } from "../runner/types";
import type { BrowserProfileManifest } from "../state-artifact";
import { SqliteBrowserStateTransferJournal } from "../state-journal";
import {
  type BrowserRelaunchReason,
  takeLiveBrowserTabs,
  takeStoppedBrowserTabs,
} from "../stopped-browser-tabs";
import {
  type BrowserWorkingRuntimeReceipt,
  BrowserWorkingRuntimeUnavailableError,
  type InterruptedRecovery,
  SqliteBrowserWorkingRuntimeJournal,
  adoptedCopyNeedsResettle,
  assertDirectory,
  assertWorkingRuntimeReceipt,
  currentBootId,
  isAbandonedLaunchReceipt,
  isInterruptedLaunchReceipt,
  recordedProcessReceipt,
  sameRecordedProfile,
  unavailable as workingRuntimeUnavailable,
} from "../working-runtime-journal";
import { BrowserWorkspaceFileStager } from "../workspace-files";
import { idleSince, waitHoldEnds } from "./idle-rules";
import { browserLaunchFailure, launchFailureCode } from "./launch-failure";
import { BROWSER_IDLE_RELEASE_MS, aggregateFailure, snapshotWithTargets } from "./limits";
import {
  assertOptionalDirectory,
  assertOptionalRegularFile,
  assertRestoredRuntimeCompatible,
  eligibleWorkingRuntime,
  restoreAuthorityDigest,
  workingLaunchDigest,
} from "./restore-authority";
import { materializeRestoredProfile } from "./restore-profile";
import { runtimeOptions, supportsPasskeys } from "./session-options";
import { SupervisorState } from "./state";
import {
  adoptRecordedTabIds,
  noteRelaunchedTabs,
  recordTabIds,
  restoreTabs,
  stoppedTabsOf,
} from "./stopped-tabs";
import type {
  BrowserSessionReference,
  BrowserSupervisorDriver,
  BrowserSupervisorDriverContext,
  Runtime,
  ValidatedBrowserSupervisorSessionOptions,
} from "./types";

/** Building, recovering and disposing of the browser behind a session. @internal */
export abstract class SupervisorRuntimes extends SupervisorState {
  /** A launch is the single owner of its browser's working directory from
   * the moment it decides which directory to use until its browser process
   * runs (or the launch fails): no adoption or end in any controller can
   * move the directory meanwhile. An adoption that owns the directory, and
   * is not one this launch's authority carries forward, refuses the launch;
   * the launch never falls back to anything else. */
  protected async buildRuntime(
    options: ValidatedBrowserSupervisorSessionOptions,
    acceptsNoObservation: boolean,
  ): Promise<Runtime> {
    try {
      return await this.withOwnedWorkingDirectory(
        "launch",
        options,
        async () => await this.buildOwnedRuntime(options, acceptsNoObservation),
      );
    } catch (error) {
      throw browserLaunchFailure(error);
    }
  }

  private async buildOwnedRuntime(
    options: ValidatedBrowserSupervisorSessionOptions,
    acceptsNoObservation: boolean,
  ): Promise<Runtime> {
    const sessionDirectory = join(this.rootDirectory, "sessions", options.browserSessionId);
    const profileDirectory = join(sessionDirectory, "profile");
    const downloadDirectory = join(sessionDirectory, "downloads");
    const uploadDirectory = join(sessionDirectory, "uploads");
    if (
      !options.recoverExistingWorkingDirectory &&
      !options.restore &&
      eligibleWorkingRuntime(options) &&
      options.workingRuntimeAuthority
    ) {
      try {
        await lstat(join(sessionDirectory, "working-runtime.sqlite"));
        // A retry with no private recovery intent cannot execute a durable
        // completed or potentially accepted launch again after memory loss.
        throw workingRuntimeUnavailable();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    let recoveredReceipt: BrowserWorkingRuntimeReceipt | null = null;
    // Whether this launch starts a new browser on a profile a previous browser
    // already ran, rather than reattaching to a live one.
    let relaunchesProfile = false;
    if (options.recoverExistingWorkingDirectory) {
      try {
        await assertDirectory(this.rootDirectory);
        await assertDirectory(join(this.rootDirectory, "sessions"));
        await assertDirectory(sessionDirectory);
        const profile = await assertDirectory(profileDirectory).catch(() => {
          throw workingRuntimeUnavailable("working_copy_invalid");
        });
        // Lets the same directory through after a reboot renumbered its device.
        const restart = { profileDirectory, bootId: await currentBootId() };
        const reader = await SqliteBrowserWorkingRuntimeJournal.open(
          { ...options, sessionDirectory },
          true,
        );
        let receipt: BrowserWorkingRuntimeReceipt | null;
        let interruptedRecovery: InterruptedRecovery | null;
        try {
          receipt = reader.latest();
          interruptedRecovery = reader.interruptedRecovery(receipt);
        } finally {
          reader.close();
        }
        if (
          interruptedRecovery &&
          receipt &&
          JSON.stringify(receipt.authority) === JSON.stringify(options.workingRuntimeAuthority) &&
          receipt.launchDigest === workingLaunchDigest(options) &&
          sameRecordedProfile(receipt, profile, restart)
        ) {
          // An earlier recovery of this browser was cut short, by a controller
          // restart or a failure whose cleanup could not reinstate it. The
          // receipt it started from is reinstated once its browser is provably
          // the same live process, or provably gone with no process using the
          // profile; an adopted copy whose browser is gone is resettled to its
          // copy below instead. A transport this controller could not detach
          // keeps the browser refused: another reattach would share it. A
          // shutdown suspension cut short (the browser was killed while the
          // controller stopped) is completed only once that browser is
          // provably gone and no process uses the profile, so the profile is
          // relaunched as after an idle release; a browser that may still be
          // live stays refused, since the stopped controller's transport may
          // still hold it.
          if (this.recoveryTransportsUncertain.has(options.browserSessionId))
            throw workingRuntimeUnavailable("process_state_unknown");
          const recorded =
            interruptedRecovery.kind === "interrupted"
              ? interruptedRecovery.base.process
              : interruptedRecovery.receipt.process!;
          const state = await this.inspectOwnedProcess(recorded).catch(() => {
            throw workingRuntimeUnavailable("process_state_unknown");
          });
          if (state === "exited")
            await this.assertProfileUnused(profileDirectory).catch(() => {
              throw workingRuntimeUnavailable("process_state_unknown");
            });
          const admitted =
            interruptedRecovery.kind === "suspending"
              ? state === "exited"
              : state === "live" || !receipt.adoption;
          if (admitted) {
            const writer = await SqliteBrowserWorkingRuntimeJournal.open({
              ...options,
              sessionDirectory,
            });
            try {
              receipt = writer.reinstate(interruptedRecovery);
            } finally {
              writer.close();
            }
          }
        }
        if (
          adoptedCopyNeedsResettle(receipt) &&
          JSON.stringify(receipt.authority) === JSON.stringify(options.workingRuntimeAuthority) &&
          receipt.launchDigest === workingLaunchDigest(options) &&
          sameRecordedProfile(receipt, profile, restart)
        ) {
          // A launch from an adopted copy was cut short by a controller
          // restart. Once no process provably uses the profile, the same
          // adopted copy becomes launchable again; it is never set aside for
          // an older checkpoint.
          await this.assertProfileUnused(profileDirectory).catch(() => {
            throw workingRuntimeUnavailable("process_state_unknown");
          });
          const writer = await SqliteBrowserWorkingRuntimeJournal.open({
            ...options,
            sessionDirectory,
          });
          try {
            receipt = writer.resettleAdoptedCopy(receipt);
          } finally {
            writer.close();
          }
        }
        assertWorkingRuntimeReceipt(
          receipt,
          options.workingRuntimeAuthority!,
          workingLaunchDigest(options),
          profile,
          restart,
        );
        if (receipt.process.profileDirectory !== resolve(profileDirectory))
          throw workingRuntimeUnavailable("profile_identity_changed");
        if (receipt.intent === "adopt") {
          // An adopted copy is launched fresh in its own directory. The
          // process it was copied from is history, never reattached; the
          // exact profile must be unused by any process.
          await this.assertProfileUnused(profileDirectory).catch(() => {
            throw workingRuntimeUnavailable("process_state_unknown");
          });
          relaunchesProfile = true;
        } else {
          const state = await this.inspectOwnedProcess(receipt.process).catch(() => {
            throw workingRuntimeUnavailable("process_state_unknown");
          });
          if (state === "exited" && !receipt.directoryLaunchAllowed)
            throw workingRuntimeUnavailable("receipt_not_adoptable");
          relaunchesProfile = state === "exited";
        }
        recoveredReceipt = receipt;
        // Validate every path consumed by the existing writers before opening
        // any journal RW or creating a driver. Missing adjunct directories may
        // be recreated only after the exact profile/receipt proof above.
        for (const path of [downloadDirectory, uploadDirectory, join(downloadDirectory, "files")])
          await assertOptionalDirectory(path);
        for (const path of ["operations.sqlite", "state-transfers.sqlite"])
          await assertOptionalRegularFile(join(sessionDirectory, path));
        await assertOptionalRegularFile(join(downloadDirectory, "downloads.sqlite"));
      } catch (error) {
        throw error instanceof BrowserWorkingRuntimeUnavailableError && error.reason
          ? error
          : workingRuntimeUnavailable(
              error instanceof BrowserWorkingRuntimeUnavailableError
                ? undefined
                : "working_copy_invalid",
            );
      }
    }
    if (
      options.networkRoute?.kind === "proxy" &&
      !options.networkRoute.proxyUrl &&
      (!recoveredReceipt ||
        recoveredReceipt.intent === "adopt" ||
        (await this.inspectOwnedProcess(recoveredReceipt.process!)) === "exited")
    ) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "proxy authority is unavailable for a new browser launch",
        true,
      );
    }
    if (relaunchesProfile) {
      // When the previous browser on this profile never shut down (it was
      // lost, killed, or this is an adopted copy of a running one), Chromium
      // would skip restoring its tabs. A failure here costs only the tabs,
      // never the launch.
      await markProfileExitedCleanly(profileDirectory).catch(() => false);
    }
    for (const directory of [sessionDirectory, downloadDirectory, uploadDirectory]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
    }
    if (options.transport.kind === "managed" && options.transport.ephemeralPartition) {
      try {
        await writeFile(
          join(sessionDirectory, "ephemeral-generation.json"),
          JSON.stringify({
            controllerGeneration: options.controllerGeneration,
            partition: options.transport.ephemeralPartition,
          }),
          { flag: "wx", mode: 0o600 },
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        throw new InteractionControllerError(
          "controller_lost",
          "ephemeral context generation already issued; create a new session",
          false,
        );
      }
    }
    let restoredManifest: BrowserProfileManifest | null = null;
    let restoredCookies: HeadlessSessionCookies | undefined;
    let restoredProfileMaterialized = false;
    if (options.restore) {
      const restored = await materializeRestoredProfile({
        sessionDirectory,
        profileDirectory,
        restore: options.restore,
      });
      restoredManifest = restored.manifest;
      restoredCookies = restored.headlessSessionCookies;
      restoredProfileMaterialized = true;
    } else if (!recoveredReceipt) {
      await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
      await chmod(profileDirectory, 0o700);
    }
    const workspaceFileStager = await BrowserWorkspaceFileStager.open({
      rootDirectory: uploadDirectory,
    });
    const journal = await SqliteBrowserOperationJournal.open({
      path: join(sessionDirectory, "operations.sqlite"),
      browserSessionId: options.browserSessionId,
      controllerGeneration: options.controllerGeneration,
    });
    let stateJournal: SqliteBrowserStateTransferJournal;
    try {
      stateJournal = await SqliteBrowserStateTransferJournal.open({
        path: join(sessionDirectory, "state-transfers.sqlite"),
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
      });
    } catch (error) {
      journal.close();
      throw error;
    }
    let downloadStore: BrowserDownloadStore | null = null;
    if (
      options.transport.kind === "attached_chrome" ||
      (options.transport.kind === "managed" && options.transport.engine !== "lightpanda")
    ) {
      try {
        downloadStore = await BrowserDownloadStore.open({
          rootDirectory: downloadDirectory,
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        });
      } catch (error) {
        journal.close();
        stateJournal.close();
        throw error;
      }
    }
    const driverContext: BrowserSupervisorDriverContext = {
      browserSessionId: options.browserSessionId,
      controllerGeneration: options.controllerGeneration,
      sessionDirectory,
      profileDirectory,
      restoredProfile: restoredProfileMaterialized,
      ...(recoveredReceipt && recoveredReceipt.intent !== "adopt"
        ? {
            recoverOwnedProcess: recoveredReceipt.process!,
            allowOwnedProcessLaunch: recoveredReceipt.directoryLaunchAllowed,
          }
        : {}),
      ...(restoredCookies ? { headlessSessionCookies: restoredCookies } : {}),
      downloadDirectory: downloadStore?.filesDirectory ?? downloadDirectory,
      headed: options.headed,
      transport: options.transport,
      resolveWorkspaceFiles: async (operationId, workspaceFileIds) =>
        await workspaceFileStager.resolve(operationId, workspaceFileIds),
      ...(downloadStore
        ? {
            downloadEvents: {
              begin: downloadStore.begin.bind(downloadStore),
              progress: downloadStore.progress.bind(downloadStore),
              reject: downloadStore.reject.bind(downloadStore),
            },
          }
        : {}),
      ...(options.browserExecutablePath
        ? { browserExecutablePath: options.browserExecutablePath }
        : {}),
      ...(options.linkedComputer ? { linkedComputer: options.linkedComputer } : {}),
      ...(options.launchEnvironment ? { launchEnvironment: options.launchEnvironment } : {}),
      ...(options.networkRoute ? { networkRoute: options.networkRoute } : {}),
      ...(this.passkeysEnabled && supportsPasskeys(options.transport)
        ? {
            passkeys: new BrowserPasskeyManager({
              browserSessionId: options.browserSessionId,
              controllerGeneration: options.controllerGeneration,
            }),
          }
        : {}),
    };
    let driver: BrowserSupervisorDriver | null = null;
    let workingJournal: SqliteBrowserWorkingRuntimeJournal | null = null;
    let workingReceipt: BrowserWorkingRuntimeReceipt | null = null;
    let workingReceiptCompleted = false;
    try {
      if (eligibleWorkingRuntime(options) && options.workingRuntimeAuthority) {
        workingJournal = await SqliteBrowserWorkingRuntimeJournal.open({
          ...options,
          sessionDirectory,
        });
        workingReceipt = workingJournal.begin(
          {
            browserSessionId: options.browserSessionId,
            controllerGeneration: options.controllerGeneration,
            intent: "launch",
            authority: options.workingRuntimeAuthority,
            launchDigest: workingLaunchDigest(options),
            restoreAuthorityDigest:
              recoveredReceipt?.restoreAuthorityDigest ?? restoreAuthorityDigest(options.restore),
            profile: await assertDirectory(profileDirectory),
            process: null,
            directoryLaunchAllowed: recoveredReceipt?.directoryLaunchAllowed ?? false,
            ...(recoveredReceipt?.adoption ? { adoption: recoveredReceipt.adoption } : {}),
          },
          recoveredReceipt?.operationId,
        );
      }
      driver = await this.createDriver(driverContext);
      const runtime: Runtime = {
        options: runtimeOptions(options),
        sessionDirectory,
        driverContext,
        journal,
        stateJournal,
        workingJournal,
        workingReceipt,
        driver,
        lifecycle: "active" as const,
        externalAuthTail: null,
        controller: null as unknown as BrowserInteractionController,
        workspaceFileStager,
        downloadStore,
        lastSnapshot: {
          engine:
            options.transport.kind === "attached_chrome"
              ? "chrome"
              : options.transport.kind === "managed"
                ? (options.transport.engine ?? "chromium")
                : "chromium",
          engineVersion: null,
          tabs: [],
        },
        lastTargets: [],
        liveTabs: { ready: false, key: null, write: Promise.resolve() },
        creationObservation: null,
        startedWithoutTab: false,
        recovery: null,
        hangCheck: null,
        presence: new Set(),
        recording: null,
        lastUsedAt: this.now(),
        waitHoldUntil: null,
      };
      runtime.controller = this.createController(runtime, driver);
      // Startup and tab restoration are a use of the browser: nothing may park
      // its windows before they finish.
      const startupPresence = await this.acquirePresence(runtime);
      try {
        if (restoredManifest) {
          await restoreTabs(
            driver,
            options.initialUrl
              ? [{ url: options.initialUrl, selected: true }]
              : restoredManifest.tabs,
          );
          runtime.lastSnapshot = await driver.runtimeSnapshot();
          assertRestoredRuntimeCompatible(restoredManifest, runtime.lastSnapshot);
          runtime.lastTargets = await driver.listTargets();
          runtime.lastSnapshot = snapshotWithTargets(runtime.lastSnapshot, runtime.lastTargets);
        } else {
          // The browser opens even when its first page fails to load: the tab
          // shows the browser's error page, which names the failure. A first
          // page whose server never answers (a sign-in redirect behind a
          // stalled proxy, say) is kept too, on the browser's timed-out error
          // page, so the caller gets a usable browser instead of none.
          // A session continuing in the person's browser carries on in a
          // tab it left there, and opens none when it has none left. A
          // caller that cannot take a session without an observation (one
          // from before such sessions) gets a new tab, as before.
          const observation =
            options.initialUrl === undefined && driver.resume && acceptsNoObservation
              ? await driver.resume()
              : await driver.start(options.initialUrl, {
                  keepTabOnLoadError: true,
                  keepTabOnTimeout: true,
                });
          runtime.creationObservation = observation;
          runtime.startedWithoutTab = observation === null;
          runtime.lastTargets = observation ? [observation.target] : [];
          runtime.lastSnapshot = snapshotWithTargets(runtime.lastSnapshot, runtime.lastTargets);
        }
      } finally {
        startupPresence();
      }
      delete driverContext.headlessSessionCookies;
      if (workingJournal && workingReceipt) {
        let ownedProcess: OwnedManagedBrowserProcess | null = null;
        try {
          ownedProcess = (await driver.ownedProcessIdentity?.()) ?? null;
        } catch (error) {
          if (recoveredReceipt) throw error;
        }
        if (recoveredReceipt && !ownedProcess) throw workingRuntimeUnavailable();
        workingReceipt = {
          ...workingReceipt,
          directoryLaunchAllowed: driver.requiresExplicitProfileRestore !== true,
        };
        runtime.workingReceipt = workingJournal.complete(workingReceipt, ownedProcess);
        workingReceiptCompleted = true;
        if (recoveredReceipt)
          runtime.options.restoreAuthorityDigest = recoveredReceipt.restoreAuthorityDigest;
      }
      // The tabs the previous browser on this profile had when it was stopped
      // or let go. Every successful launch takes the record, so it never
      // outlives the launch right after the stop it describes, while a failed
      // launch leaves it for its retry. A relaunch reopened those tabs, which
      // keep their IDs; a reattached browser kept its tabs, so the record no
      // longer applies, and its tabs get the IDs its last controller gave them.
      // A browser that ended together with its controller (its sandbox or
      // computer was stopped or discarded) had no stop to record its tabs; its
      // live-tabs record stands in, as a lost browser's.
      const stoppedTabs = await takeStoppedBrowserTabs(sessionDirectory);
      const liveTabs = await takeLiveBrowserTabs(sessionDirectory);
      const reattached =
        recoveredReceipt !== null && recoveredReceipt.intent !== "adopt" && !relaunchesProfile;
      let adopted = false;
      if (reattached) {
        adopted = await adoptRecordedTabIds(driver, sessionDirectory);
      } else if (relaunchesProfile && !restoredManifest) {
        if (stoppedTabs) {
          adopted = await noteRelaunchedTabs(driver, stoppedTabs.reason, stoppedTabs.tabs, {
            ...(stoppedTabs.idleReleaseMinutes !== undefined
              ? { idleReleaseMinutes: stoppedTabs.idleReleaseMinutes }
              : {}),
          });
        } else if (liveTabs) {
          adopted = await noteRelaunchedTabs(driver, "browser_lost", liveTabs, {});
        }
      }
      await recordTabIds(driver, sessionDirectory);
      if (adopted) {
        // Read before the tabs took their earlier IDs.
        runtime.creationObservation = null;
        try {
          runtime.lastTargets = await driver.listTargets();
          runtime.lastSnapshot = snapshotWithTargets(runtime.lastSnapshot, runtime.lastTargets);
        } catch {
          // The next tab list reads them.
        }
      }
      runtime.liveTabs.ready = true;
      this.recordLiveTabs(runtime);
      await runtime.liveTabs.write;
      return runtime;
    } catch (error) {
      if (error instanceof UnsettledCleanupError) this.cleanupUncertain = true;
      const failures: unknown[] = [error];
      let driverClosed = driver === null;
      let restoredProfileRemoved = false;
      // A launch from an adopted copy started a new process; it is closed,
      // never detached, so the copy is provably unused again. So is a
      // recovery that relaunched the profile because its recorded browser had
      // exited: detaching would leave that new browser running with nothing
      // tracking it, and every later recovery refused because the profile
      // could not be proven unused. Once it is closed, the next recovery
      // reinstates the receipt it started from and relaunches the profile.
      const adoptedLaunch = recoveredReceipt?.intent === "adopt";
      try {
        if (recoveredReceipt && !adoptedLaunch && !relaunchesProfile) await driver?.detach?.();
        else await driver?.close();
        driverClosed = true;
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      if (restoredProfileMaterialized && driverClosed) {
        try {
          await rm(profileDirectory, { recursive: true, force: true });
          restoredProfileRemoved = true;
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      // A fresh launch (not a reattach) whose driver closed and whose restored
      // profile is gone can never be adopted. Settle its receipt failed so the
      // exact binding can be cleaned up and restored again from durable state.
      let launchReceiptSettled = false;
      if (
        workingJournal &&
        workingReceipt &&
        !workingReceiptCompleted &&
        !recoveredReceipt &&
        driverClosed &&
        (!restoredProfileMaterialized || restoredProfileRemoved)
      ) {
        try {
          workingReceipt = workingJournal.fail(workingReceipt, launchFailureCode(error));
          launchReceiptSettled = true;
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      // A failed launch from an adopted copy keeps the copy: once its driver
      // closed, the launch is settled failed and the adopt receipt becomes the
      // latest again, so the next attempt uses the same copy and never an
      // older checkpoint. An unsettled close leaves the launch receipt as the
      // honest unknown state.
      if (
        adoptedLaunch &&
        workingJournal &&
        workingReceipt &&
        !workingReceiptCompleted &&
        driverClosed
      ) {
        try {
          workingReceipt = workingJournal.fail(workingReceipt, launchFailureCode(error));
          launchReceiptSettled = true;
          workingJournal.readopt(recoveredReceipt!, workingReceipt);
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      // A failed reattach left the browser running untouched once its
      // transport detached. While it is provably the same live process, the
      // receipt it was reattached from becomes the latest again, so the
      // browser can be continued or ended instead of staying refused.
      let recoveryReinstated = false;
      if (
        recoveredReceipt &&
        !adoptedLaunch &&
        !relaunchesProfile &&
        recordedProcessReceipt(recoveredReceipt) &&
        workingJournal &&
        workingReceipt &&
        !workingReceiptCompleted &&
        driverClosed
      ) {
        try {
          if ((await this.inspectOwnedProcess(recoveredReceipt.process)) === "live") {
            workingJournal.reinstate({
              kind: "interrupted",
              base: recoveredReceipt,
              interrupted: workingReceipt,
            });
            recoveryReinstated = true;
          }
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      // A relaunch whose browser would not close is caught by the next
      // recovery's own check that no process still uses the profile.
      if (recoveredReceipt && !adoptedLaunch && !driverClosed && !relaunchesProfile)
        this.recoveryTransportsUncertain.add(options.browserSessionId);
      if (workingReceipt) {
        console.error("browser launch failed before its working-runtime receipt completed", {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          operationId: workingReceipt.operationId,
          restoredProfile: restoredProfileMaterialized,
          receiptState: workingReceiptCompleted
            ? "completed"
            : launchReceiptSettled
              ? "failed"
              : recoveryReinstated
                ? "reinstated"
                : "dispatched",
          failureCode: launchFailureCode(error),
          error,
        });
      }
      try {
        workingJournal?.close();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      try {
        journal.close();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      try {
        stateJournal.close();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      try {
        await downloadStore?.close();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      if (failures.length > 1) {
        this.cleanupUncertain = true;
        throw aggregateFailure(failures, "browser session creation did not clean up safely", error);
      }
      throw error;
    }
  }

  protected async restartRuntime(
    runtime: Runtime,
    snapshot: BrowserRuntimeSnapshot,
    reason: Extract<BrowserRelaunchReason, "browser_lost" | "browser_hung" | "state_capture">,
  ): Promise<void> {
    delete runtime.driverContext.recoverOwnedProcess;
    delete runtime.driverContext.allowOwnedProcessLaunch;
    const previousTabs = stoppedTabsOf(runtime.lastTargets);
    const launch =
      runtime.workingJournal && runtime.workingReceipt
        ? runtime.workingJournal.begin({
            ...runtime.workingReceipt,
            intent: "launch",
            process: null,
          })
        : null;
    const driver = await this.createDriver(runtime.driverContext);
    // The replacement stays presented while it restores tabs and until every
    // outstanding use has moved to it.
    const restorePresence = (await driver.acquirePresence?.()) ?? (() => undefined);
    try {
      await restoreTabs(driver, snapshot.tabs);
      const currentSnapshot = await driver.runtimeSnapshot();
      let currentTargets = await driver.listTargets();
      if (await noteRelaunchedTabs(driver, reason, previousTabs, {}, currentTargets))
        currentTargets = await driver.listTargets();
      await recordTabIds(driver, runtime.sessionDirectory);
      runtime.driver = driver;
      // Every page is a new document now: no File holds the staged bytes.
      await runtime.workspaceFileStager.discardAll().catch(() => undefined);
      // The replacement's lease starts fresh; keep a wait still in progress.
      await this.leaseWaitHold(
        runtime.sessionDirectory,
        waitHoldEnds(runtime.lastUsedAt, runtime.waitHoldUntil),
      );
      for (const hold of runtime.presence) await this.bindPresence(runtime, hold);
      runtime.controller = this.createController(runtime, driver);
      runtime.lastTargets = currentTargets;
      runtime.lastSnapshot = snapshotWithTargets(currentSnapshot, currentTargets);
      this.recordLiveTabs(runtime);
      delete runtime.driverContext.headlessSessionCookies;
      if (launch && runtime.workingJournal) {
        let process: OwnedManagedBrowserProcess | null = null;
        try {
          process = (await driver.ownedProcessIdentity?.()) ?? null;
        } catch {
          /* No recovery proof. */
        }
        runtime.workingReceipt = runtime.workingJournal.complete(
          { ...launch, directoryLaunchAllowed: driver.requiresExplicitProfileRestore !== true },
          process,
        );
      }
    } catch (error) {
      try {
        await driver.close();
      } catch (cleanupError) {
        this.cleanupUncertain = true;
        throw new UnsettledCleanupError(
          [error, cleanupError],
          "replacement browser cleanup failed",
        );
      }
      throw error;
    } finally {
      restorePresence();
    }
  }

  protected async performExternalAuth(
    runtime: Runtime,
    command: BrowserExternalAuthCommand,
  ): Promise<BrowserExternalAuthResultValue> {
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
    if (!runtime.driver.externalAuth) {
      throw new InteractionControllerError(
        "unsupported",
        "browser placement does not support provider-managed authentication",
      );
    }
    runtime.lifecycle = "reconfiguring";
    try {
      await runtime.controller.waitForIdle();
      const result = await runtime.driver.externalAuth(command);
      if (result.profileLoaded) {
        const [snapshot, targets] = await Promise.all([
          runtime.driver.runtimeSnapshot(),
          runtime.driver.listTargets(),
        ]);
        this.rememberTargets(runtime, targets);
        runtime.lastSnapshot = snapshotWithTargets(snapshot, targets);
      }
      return result;
    } finally {
      if (runtime.lifecycle === "reconfiguring") runtime.lifecycle = "active";
    }
  }

  protected async readWithRecovery<T>(runtime: Runtime, operation: () => Promise<T>): Promise<T> {
    return await this.presented(runtime, async () => {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof InteractionDefiniteDriverError) throw error;
        if (!(await this.recoverIfUnavailable(runtime))) throw error;
        return await operation();
      }
    });
  }

  protected async mutateWithRecovery<T>(runtime: Runtime, operation: () => Promise<T>): Promise<T> {
    return await this.presented(runtime, async () => {
      try {
        return await operation();
      } catch (error) {
        try {
          await this.recoverIfUnavailable(runtime);
        } catch (recoveryError) {
          throw aggregateFailure(
            [error, recoveryError],
            "browser mutation failed and its runtime could not recover",
            error,
          );
        }
        // Never replay a mutation whose dispatch boundary is not represented by
        // the durable action journal. Recovery only makes later calls usable.
        throw error;
      }
    });
  }

  /** Opening a tab needs nothing from the browser that was there before, so a
   * browser found to have ended before the call sent anything is relaunched
   * first. One that ends later is still never sent the change again: whether
   * it opened the tab is unknown. */
  protected async openWithRecovery<T>(runtime: Runtime, operation: () => Promise<T>): Promise<T> {
    return await this.presented(runtime, async () => {
      // A relaunch that fails ends the call: it is not tried a second time.
      if (
        this.relaunchable(runtime) &&
        !runtime.driver.requiresExplicitProfileRestore &&
        (await runtime.driver.connectionState?.()) === "lost"
      )
        await this.recoverRuntimeAfterLoss(runtime, "browser_lost");
      return await this.mutateWithRecovery(runtime, operation);
    });
  }

  private relaunchable(runtime: Runtime): boolean {
    const { transport } = runtime.options;
    return (
      transport.kind !== "attached_chrome" &&
      !(transport.kind === "managed" && transport.ephemeralPartition) &&
      Boolean(runtime.driver.isAvailable || runtime.driver.connectionState)
    );
  }

  protected async recoverIfUnavailable(runtime: Runtime): Promise<boolean> {
    if (!this.relaunchable(runtime)) return false;
    const state = await this.browserProcessState(runtime);
    if (state === "connected") return false;
    if (runtime.driver.requiresExplicitProfileRestore) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "Headless shell lost its live identity; restore saved browser state or create a new browser session",
      );
    }
    await this.recoverRuntimeAfterLoss(runtime, state === "hung" ? "browser_hung" : "browser_lost");
    return true;
  }

  private async recoverRuntimeAfterLoss(
    runtime: Runtime,
    reason: Extract<BrowserRelaunchReason, "browser_lost" | "browser_hung">,
  ): Promise<void> {
    if (runtime.recovery) return await runtime.recovery;
    const recovery = this.performRuntimeRecovery(runtime, reason);
    runtime.recovery = recovery;
    try {
      await recovery;
    } finally {
      if (runtime.recovery === recovery) runtime.recovery = null;
    }
  }

  private async performRuntimeRecovery(
    runtime: Runtime,
    reason: Extract<BrowserRelaunchReason, "browser_lost" | "browser_hung">,
  ): Promise<void> {
    if (runtime.lifecycle !== "active") {
      throw new InteractionControllerError(
        "resource_unavailable",
        "browser session cannot recover while changing state",
        true,
      );
    }
    runtime.lifecycle = "recovering";
    const previousDriver = runtime.driver;
    const snapshot = runtime.lastSnapshot;
    try {
      // A hung browser answers nothing, so calls still waiting on it would
      // hold recovery until each one's deadline: stop it first, which fails
      // them at once.
      if (reason === "browser_hung") await previousDriver.close({ hung: true });
      await runtime.controller.waitForIdle();
      await runtime.downloadStore?.interruptInProgress("browser_restarted");
      this.retireWorkingRuntime(runtime);
      if (reason !== "browser_hung") await previousDriver.close();
      await this.restartRuntime(runtime, snapshot, reason);
      runtime.lifecycle = "active";
    } catch (error) {
      // Keep the binding addressable so a later request can retry recovery;
      // the old driver remains unavailable and no operation is replayed.
      runtime.lifecycle = "active";
      throw error;
    }
  }

  private createController(
    runtime: Runtime,
    driver: BrowserSupervisorDriver,
  ): BrowserInteractionController {
    return runtime.journal.withRecoveredRecords(
      (initialJournal) =>
        new BrowserInteractionController({
          browserSessionId: runtime.options.browserSessionId,
          controllerGeneration: runtime.options.controllerGeneration,
          driver,
          initialJournal,
          onJournalRecord: (record) => runtime.journal.write(record),
          loadJournalRecord: (operationId) => runtime.journal.read(operationId),
          onUnexpectedDispatchError: (error, command) =>
            reportUnexpectedDispatchError("browser", error, command),
          authority: {
            authorizeDispatch: async (command) => {
              if (runtime.lifecycle !== "active") {
                throw new InteractionControllerError(
                  "resource_unavailable",
                  "browser session is changing state",
                  true,
                );
              }
              await runtime.options.authority?.authorizeDispatch(command);
            },
          },
        }),
    );
  }

  /** The selected tab's observation. In the person's own browser, its other
   * tabs are theirs, not this session's: with no tab selected the session
   * has none, and it is given none when the caller can take that (null), or
   * else a new tab of its own. */
  protected async currentObservation(
    runtime: Runtime,
    acceptsNoObservation: boolean,
  ): Promise<BrowserObservation | null> {
    const targets = await this.readWithRecovery(runtime, async () => {
      return await runtime.driver.listTargets();
    });
    this.rememberTargets(runtime, targets);
    const personsBrowser = runtime.options.transport.kind === "attached_chrome";
    const selected =
      targets.find((target) => target.selected) ?? (personsBrowser ? undefined : targets[0]);
    if (selected) {
      const observation = await this.readWithRecovery(runtime, async () => {
        return await runtime.controller.observe(selected.id);
      });
      this.rememberObservation(runtime, observation);
      return observation;
    }
    if (personsBrowser && acceptsNoObservation) return null;
    const observation = await this.mutateWithRecovery(runtime, async () => {
      return await runtime.driver.openTarget();
    });
    this.rememberObservation(runtime, observation);
    return observation;
  }

  /** Cleanup for a non-resident session whose latest working-runtime receipt,
   * in this exact controller generation, is a launch that provably never
   * completed. Any other history stays preserved for exact recovery. With
   * removeState the session directory is removed so the next resume restores
   * from durable state; nothing outside this session is touched. */
  protected async cleanupAbandonedLaunch(
    reference: BrowserSessionReference,
    sessionDirectory: string,
    removeState: boolean,
  ): Promise<void> {
    let abandoned = false;
    try {
      const reader = await SqliteBrowserWorkingRuntimeJournal.open(
        {
          sessionDirectory,
          browserSessionId: reference.browserSessionId,
          controllerGeneration: reference.controllerGeneration,
        },
        true,
      );
      try {
        abandoned = await isAbandonedLaunchReceipt(
          reader.latest(),
          join(sessionDirectory, "profile"),
        );
      } finally {
        reader.close();
      }
    } catch {
      abandoned = false;
    }
    if (!abandoned) throw workingRuntimeUnavailable();
    if (removeState) await rm(sessionDirectory, { recursive: true, force: true });
    await this.discardStoppedBrowserCaches(sessionDirectory);
  }

  /** An explicit end of a session this controller no longer holds in memory
   * (it restarted, or the browser's runtime was lost), for the exact
   * controller generation the control plane still binds. Ending discards the
   * runtime, so nothing here needs preserving for recovery: any browser still
   * running the session's private profile is stopped by verified identity
   * and the working runtime is retired. With removeState the session's state
   * is removed; without it (a browser whose task moved to another machine)
   * the profile and downloads stay on disk. After an agent restart such a
   * browser keeps running detached until something ends it here. History
   * that belongs to another generation stays preserved. */
  protected async retireNonResidentWorkingRuntime(
    reference: BrowserSessionReference,
    sessionDirectory: string,
    removeState: boolean,
  ): Promise<void> {
    let journal: SqliteBrowserWorkingRuntimeJournal;
    let latest: BrowserWorkingRuntimeReceipt | null;
    try {
      journal = await SqliteBrowserWorkingRuntimeJournal.open({
        sessionDirectory,
        browserSessionId: reference.browserSessionId,
        controllerGeneration: reference.controllerGeneration,
      });
    } catch {
      throw workingRuntimeUnavailable();
    }
    try {
      try {
        latest = journal.latest();
      } catch {
        throw workingRuntimeUnavailable();
      }
      await this.stopEndedProcess(join(sessionDirectory, "profile"), latest?.process ?? null);
      if (latest && latest.intent !== "retire") {
        const retiring = journal.retire(latest);
        // A kept directory must record that its runtime ended, so no later
        // recovery adopts it as a live browser.
        if (!removeState) journal.complete(retiring, null);
      } else if (latest?.intent === "retire" && latest.state !== "completed" && !removeState) {
        journal.complete(latest, null);
      }
    } finally {
      journal.close();
    }
    if (removeState) await rm(sessionDirectory, { recursive: true, force: true });
    // Its browser was stopped above; a kept profile keeps only its state.
    await this.discardStoppedBrowserCaches(sessionDirectory);
  }

  /** Move an interrupted launch of this exact generation out of the session's
   * path so the same browser can be restored from its checkpoint under a new
   * generation. Only a launch that never recorded completion (no owned
   * process) qualifies; a completed launch must be adopted instead. The move
   * is a same-filesystem rename of the whole session directory, so its
   * profile, journals and receipts are kept byte for byte under
   * `set-aside/<browserSessionId>/<controllerGeneration>`. It happens only
   * after a complete process inventory proves no browser runs that profile. */
  protected async setAsideInterruptedLaunch(
    reference: BrowserSessionReference,
    sessionDirectory: string,
  ): Promise<void> {
    // The generation names the set-aside directory: one plain path segment.
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(reference.controllerGeneration) ||
      reference.controllerGeneration.includes("..")
    )
      throw workingRuntimeUnavailable();
    let latest: BrowserWorkingRuntimeReceipt | null;
    try {
      const reader = await SqliteBrowserWorkingRuntimeJournal.open(
        {
          sessionDirectory,
          browserSessionId: reference.browserSessionId,
          controllerGeneration: reference.controllerGeneration,
        },
        true,
      );
      try {
        latest = reader.latest();
      } finally {
        reader.close();
      }
    } catch {
      throw workingRuntimeUnavailable();
    }
    // A launch from an adopted copy is never set aside: the adopted copy is
    // the browser's chosen state, and setting it aside would let an older
    // checkpoint replace it. Its next recovery re-settles it instead.
    if (!isInterruptedLaunchReceipt(latest) || latest.adoption) throw workingRuntimeUnavailable();
    try {
      await this.assertProfileUnused(join(sessionDirectory, "profile"));
    } catch {
      throw workingRuntimeUnavailable();
    }
    const setAsideParent = join(this.rootDirectory, "set-aside", reference.browserSessionId);
    await mkdir(setAsideParent, { recursive: true, mode: 0o700 });
    await chmod(setAsideParent, 0o700);
    const target = join(setAsideParent, reference.controllerGeneration);
    try {
      await lstat(target);
      // A generation is set aside at most once; never overwrite evidence.
      throw workingRuntimeUnavailable();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(sessionDirectory, target);
    // The set-aside directory stays byte for byte; only the ~/.cache
    // counterpart of the now empty session path goes.
    await this.discardStoppedBrowserCaches(sessionDirectory);
  }

  protected retireWorkingRuntime(runtime: Runtime) {
    if (
      runtime.workingJournal &&
      runtime.workingReceipt?.intent !== "retire" &&
      runtime.workingReceipt
    ) {
      runtime.workingReceipt = runtime.workingJournal.retire(runtime.workingReceipt);
    }
  }

  protected async disposeRuntime(
    runtime: Runtime,
    removeState: boolean,
    driverAlreadyClosed = false,
    suspendForShutdown = false,
    /** Suspend recoverably but stop the browser too (idle release). */
    stopSuspendedBrowser = false,
  ): Promise<void> {
    // No live-tabs write may land after this runtime's state is removed.
    runtime.liveTabs.ready = false;
    await runtime.liveTabs.write;
    const failures: unknown[] = [];
    let driverClosed = driverAlreadyClosed;
    let workingReceiptSettled =
      runtime.workingJournal === null ||
      (runtime.workingReceipt?.intent === "retire" && runtime.workingReceipt.state === "completed");
    let workingJournalClosed = runtime.workingJournal === null;
    let actionJournalClosed = false;
    let stateJournalClosed = false;
    let downloadStoreClosed = runtime.downloadStore === null;
    // Shutdown intent becomes durable before process cleanup; only confirmed
    // suspension permits recovery. Explicit end/capture still retires the runtime.
    // Failed acceptance preserves the live driver and all journals.
    let keepBrowserRunning = false;
    if (
      suspendForShutdown &&
      runtime.workingJournal &&
      runtime.workingReceipt?.intent === "launch" &&
      runtime.workingReceipt.state === "completed" &&
      runtime.workingReceipt.process &&
      runtime.workingReceipt.directoryLaunchAllowed
    ) {
      runtime.workingReceipt = runtime.workingJournal.suspend(runtime.workingReceipt);
      // A controller restart (upgrade, crash recovery) must not cost the page
      // state an agent is working in. Release only this controller's transport;
      // the successor adopts the same live browser from the suspended receipt.
      keepBrowserRunning = !stopSuspendedBrowser && runtime.driver.detach !== undefined;
      // Its tabs get new IDs if a browser is launched on this profile again.
      await this.recordStoppedTabs(
        runtime,
        stopSuspendedBrowser ? "idle_release" : "controller_restart",
        !driverAlreadyClosed,
      );
    } else {
      this.retireWorkingRuntime(runtime);
    }
    if (keepBrowserRunning && runtime.workingReceipt?.process) {
      // Tell the successor about the browser it inherits, so it stops it once
      // unused for the idle release time even if its session never returns.
      // Best effort: a missing record only means the browser waits for its
      // session, as before.
      // A live view, recording or request still open at shutdown is a use
      // that has not ended yet, so the successor's idle time starts now.
      const lastUsedAt = runtime.presence.size > 0 ? this.now() : runtime.lastUsedAt;
      let recorded = false;
      try {
        await writeDetachedBrowserRecord(runtime.sessionDirectory, {
          version: 1,
          browserSessionId: runtime.options.browserSessionId,
          lastUsedAt,
          ...(runtime.waitHoldUntil !== null ? { waitHoldUntil: runtime.waitHoldUntil } : {}),
          process: runtime.workingReceipt.process,
        });
        recorded = true;
      } catch (error) {
        console.warn("browserd.detached_record_failed", {
          browserSessionId: runtime.options.browserSessionId,
          error: errorMessage(error),
        });
      }
      // And the browser itself: if no controller ever takes it over, its
      // guard stops it when its successor would have (process-lease.ts).
      const idleMs = this.idleReleaseMs > 0 ? this.idleReleaseMs : BROWSER_IDLE_RELEASE_MS;
      const releaseAt = idleSince(lastUsedAt, runtime.waitHoldUntil) + idleMs;
      try {
        await handOffProcessLease(browserLeasePath(runtime.sessionDirectory), {
          expiresAt: Date.now() + (releaseAt - this.now()),
          handoff: recorded ? { idleMs, waitHoldMaxMs: BROWSER_WAIT_HOLD_MAX_MS } : null,
        });
      } catch (error) {
        console.warn("browserd.browser_lease_handoff_failed", {
          browserSessionId: runtime.options.browserSessionId,
          error: errorMessage(error),
        });
      }
    }
    if (!driverAlreadyClosed) {
      try {
        await runtime.downloadStore?.interruptInProgress("browser_ended");
      } catch (error) {
        failures.push(error);
      }
      try {
        if (keepBrowserRunning) await runtime.driver.detach!();
        else await runtime.driver.close();
        driverClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
    if (
      driverClosed &&
      runtime.workingJournal &&
      (runtime.workingReceipt?.intent === "retire" ||
        runtime.workingReceipt?.intent === "suspend") &&
      runtime.workingReceipt.state !== "completed"
    ) {
      try {
        runtime.workingReceipt = runtime.workingJournal.complete(
          runtime.workingReceipt,
          runtime.workingReceipt.intent === "suspend" ? runtime.workingReceipt.process : null,
        );
        workingReceiptSettled = true;
      } catch (error) {
        failures.push(error);
      }
    }
    // An unsettled retirement keeps this journal open for the exact cleanup retry.
    if (driverClosed && workingReceiptSettled) {
      try {
        runtime.workingJournal?.close();
        workingJournalClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      runtime.journal.close();
      actionJournalClosed = true;
    } catch (error) {
      failures.push(error);
    }
    try {
      runtime.stateJournal.close();
      stateJournalClosed = true;
    } catch (error) {
      failures.push(error);
    }
    try {
      await runtime.downloadStore?.close();
      downloadStoreClosed = true;
      // A later process-cleanup retry must not interrupt an already closed store.
      runtime.downloadStore = null;
    } catch (error) {
      failures.push(error);
    }
    const recording = runtime.recording;
    runtime.recording = null;
    await recording?.discard();
    if (
      removeState &&
      driverClosed &&
      workingReceiptSettled &&
      workingJournalClosed &&
      actionJournalClosed &&
      stateJournalClosed &&
      downloadStoreClosed
    ) {
      try {
        await rm(runtime.sessionDirectory, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    // A browser that stopped needs no caches, whether its session is removed
    // or kept for a later resume. One handed off to the next controller keeps
    // running and keeps them.
    if (driverClosed && !keepBrowserRunning) {
      await this.discardStoppedBrowserCaches(runtime.sessionDirectory);
      // No page of a stopped browser holds the files staged for its uploads.
      await runtime.workspaceFileStager.discardAll().catch(() => undefined);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "browser session cleanup did not complete cleanly");
    }
  }
}
