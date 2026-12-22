import { errorMessage } from "@opengeni/contracts/values";
import { join } from "node:path";
import { settleAttachedTabLedger } from "../attached-cdp/tab-ledger-settlement";
import {
  processRunning,
  readAttachedTabLedger,
  readAttachedTabLedgers,
  writeAttachedTabLedger,
} from "../attached-tab-ledger";
import { CdpConnection } from "../cdp";
import { readDetachedBrowserRecords, removeDetachedBrowserRecord } from "../detached-browsers";
import type { OwnedManagedBrowserProcess } from "../runner/types";
import { downloadInProgress, idleReleasable, idleSince } from "./idle-rules";
import { SupervisorRuntimes } from "./runtimes";
import { ATTACHED_LEFTOVER_RETRY_MS, HANDED_OFF_CLOSE_TIMEOUT_MS } from "./types";

/** Releasing browsers nobody uses, and tidying what earlier runtimes left behind. @internal */
export abstract class SupervisorIdleRelease extends SupervisorRuntimes {
  /**
   * Closes every managed browser nobody used for the idle release time.
   * Each keeps its working directory and a recoverable working-runtime
   * receipt, exactly as a controller shutdown leaves it, except that its
   * browser process stops instead of running on. The session leaves this
   * controller; its next request finds it missing, and the control plane
   * recovers it from that directory: the same profile, relaunched with its
   * last tabs.
   *
   * A session in the person's own Chrome is released the same way: the empty
   * tabs it opened close and Chrome's debugger lets go of the browser, so
   * Chrome stops showing that it is being debugged. Its recovery continues
   * in the tab it was using. Returns the released browser session ids.
   */
  async releaseIdleBrowsers(): Promise<string[]> {
    if (this.closed) return [];
    return await this.releaseIdleRuntimes();
  }

  protected async releaseIdleRuntimes(): Promise<string[]> {
    if (this.idleReleaseMs <= 0) return [];
    const idleBefore = this.now() - this.idleReleaseMs;
    const released: string[] = [];
    for (const runtime of [...this.sessions.values()]) {
      if (!idleReleasable(runtime, idleBefore, this.now())) continue;
      // A download still transferring is the browser at work with nobody
      // calling it; stopping the browser would fail the download.
      if (await downloadInProgress(runtime)) continue;
      if (!idleReleasable(runtime, idleBefore, this.now())) continue;
      const browserSessionId = runtime.options.browserSessionId;
      if (this.sessions.get(browserSessionId) !== runtime || this.ending.has(browserSessionId))
        continue;
      runtime.lifecycle = "ending";
      const ending = (async () => {
        await runtime.controller.waitForIdle();
        await this.disposeRuntime(runtime, false, false, true, true);
      })();
      this.ending.set(browserSessionId, ending);
      try {
        await ending;
        if (this.sessions.get(browserSessionId) === runtime) this.sessions.delete(browserSessionId);
        released.push(browserSessionId);
      } catch (error) {
        console.warn("browserd.idle_release_failed", {
          browserSessionId,
          error: errorMessage(error),
        });
      } finally {
        if (this.ending.get(browserSessionId) === ending) this.ending.delete(browserSessionId);
      }
    }
    return released;
  }

  /**
   * Stops browsers an earlier controller left running at its shutdown (an
   * agent update or restart) once they have gone unused for the idle release
   * time. A handed-off browser is adopted again only when its session's next
   * request arrives; without this, a browser whose session never returns
   * would run forever. The browser's receipt already records a recoverable
   * suspension, so its next request relaunches it on the same profile, as
   * after any idle release. The recorded process is stopped only while its
   * PID birth and exact profile still identify it. Returns the released ids.
   */
  async releaseDetachedBrowsers(): Promise<string[]> {
    if (this.closed || this.idleReleaseMs <= 0) return [];
    this.detachedSweep ??= this.sweepDetachedBrowsers().finally(() => {
      this.detachedSweep = null;
    });
    return await this.detachedSweep;
  }

  /**
   * Cleans up the person's own Chrome after attached browser sessions whose
   * controller went away without doing it (it crashed, or the cleanup could
   * not reach the browser): closes the tabs each opened that are still blank
   * and releases Chrome's debugger attachments it held. Tabs that show a page,
   * tabs the session did not open and attachments a live session holds are
   * left alone. A session whose next request arrives meanwhile waits for its
   * cleanup and then continues in the tab it was using. Returns the settled
   * browser session ids.
   */
  async releaseAttachedLeftovers(): Promise<string[]> {
    if (this.closed) return [];
    this.attachedSweep ??= this.sweepAttachedLeftovers().finally(() => {
      this.attachedSweep = null;
    });
    return await this.attachedSweep;
  }

  private async sweepAttachedLeftovers(): Promise<string[]> {
    let ledgers;
    try {
      ledgers = await readAttachedTabLedgers(this.rootDirectory);
    } catch (error) {
      console.warn("browserd.attached_leftover_release_failed", {
        error: errorMessage(error),
      });
      return [];
    }
    const settled: string[] = [];
    for (const ledger of ledgers) {
      if (this.closed) break;
      if (ledger.settled || this.attachedSessionBusy(ledger.browserSessionId)) continue;
      // Another live controller on this machine may still hold the session.
      if (ledger.ownerPid !== process.pid && processRunning(ledger.ownerPid)) continue;
      if (await this.settleAttachedLeftovers(ledger.browserSessionId)) {
        settled.push(ledger.browserSessionId);
      }
    }
    return settled;
  }

  private attachedSessionBusy(browserSessionId: string): boolean {
    return (
      this.sessions.has(browserSessionId) ||
      this.creating.has(browserSessionId) ||
      this.ending.has(browserSessionId) ||
      this.adopting.has(browserSessionId) ||
      this.releasingDetached.has(browserSessionId)
    );
  }

  /** Settle one session's leftovers, claimed like a handed-off browser's
   * release so that its recovery or end waits instead of racing it. The
   * check and claim happen without yielding. Returns whether it settled; a
   * session another live controller on this machine took over meanwhile is
   * left to that controller. */
  protected async settleAttachedLeftovers(browserSessionId: string): Promise<boolean> {
    if (this.attachedSessionBusy(browserSessionId)) return false;
    const sessionDirectory = join(this.rootDirectory, "sessions", browserSessionId);
    const release = (async (): Promise<boolean> => {
      const ledger = readAttachedTabLedger(sessionDirectory);
      if (!ledger || ledger.settled) return true;
      if (ledger.ownerPid !== process.pid && processRunning(ledger.ownerPid)) return false;
      let next;
      try {
        next = await settleAttachedTabLedger(ledger, this.connectAttachedBridge, Date.now());
      } catch (error) {
        if (Date.now() - ledger.updatedAt < ATTACHED_LEFTOVER_RETRY_MS) throw error;
        next = {
          ...ledger,
          settled: true,
          createdTabs: [],
          attachedTabs: [],
          updatedAt: Date.now(),
        };
      }
      writeAttachedTabLedger(sessionDirectory, next);
      if (!next.settled) throw new Error("some tabs could not be cleaned up yet");
      return true;
    })();
    this.releasingDetached.set(browserSessionId, release);
    try {
      if (!(await release)) return false;
      this.attachedLeftoverWarnings.delete(browserSessionId);
      return true;
    } catch (error) {
      if (!this.attachedLeftoverWarnings.has(browserSessionId)) {
        this.attachedLeftoverWarnings.add(browserSessionId);
        console.warn("browserd.attached_leftover_release_failed", {
          browserSessionId,
          error: errorMessage(error),
        });
      }
      return false;
    } finally {
      if (this.releasingDetached.get(browserSessionId) === release)
        this.releasingDetached.delete(browserSessionId);
    }
  }

  private async sweepDetachedBrowsers(): Promise<string[]> {
    let records;
    try {
      records = await readDetachedBrowserRecords(this.rootDirectory);
    } catch (error) {
      console.warn("browserd.detached_release_failed", {
        error: errorMessage(error),
      });
      return [];
    }
    const idleBefore = this.now() - this.idleReleaseMs;
    const released: string[] = [];
    let waiting = 0;
    for (const record of records) {
      const browserSessionId = record.browserSessionId;
      const sessionDirectory = join(this.rootDirectory, "sessions", browserSessionId);
      const profileDirectory = join(sessionDirectory, "profile");
      if (
        this.sessions.has(browserSessionId) ||
        this.creating.has(browserSessionId) ||
        this.ending.has(browserSessionId) ||
        this.adopting.has(browserSessionId) ||
        this.endingWorkingCopies.has(browserSessionId)
      )
        continue;
      if (this.closed) break;
      const waitHoldUntil =
        this.detachedWaitHolds.get(browserSessionId) ?? record.waitHoldUntil ?? null;
      if (idleSince(record.lastUsedAt, waitHoldUntil) > idleBefore) {
        waiting += 1;
        continue;
      }
      // Checked and claimed without yielding, so a request that recovers the
      // same session waits for this stop instead of adopting a dying browser.
      const release = (async () => {
        if (record.process.profileDirectory === profileDirectory) {
          await this.closeHandedOffBrowser(record.process);
          await this.stopEndedProcess(profileDirectory, record.process);
          await this.discardStoppedBrowserCaches(sessionDirectory);
        }
        await removeDetachedBrowserRecord(sessionDirectory);
      })();
      this.releasingDetached.set(browserSessionId, release);
      try {
        await release;
        this.detachedWaitHolds.delete(browserSessionId);
        released.push(browserSessionId);
      } catch (error) {
        waiting += 1;
        console.warn("browserd.detached_release_failed", {
          browserSessionId,
          error: errorMessage(error),
        });
      } finally {
        if (this.releasingDetached.get(browserSessionId) === release)
          this.releasingDetached.delete(browserSessionId);
      }
    }
    this.detachedWaiting = waiting;
    return released;
  }

  /** Ask a handed-off browser to shut down over its own DevTools endpoint,
   * as an idle release does, so Chromium saves its session and the next
   * launch restores its tabs. Best effort: the identity-checked stop that
   * follows ends it either way. */
  private async closeHandedOffBrowser(owned: OwnedManagedBrowserProcess): Promise<void> {
    if ((await this.inspectOwnedProcess(owned).catch(() => "exited")) !== "live") return;
    let connection: CdpConnection;
    try {
      connection = await CdpConnection.connect(owned.cdpEndpoint, { timeoutMs: 2_000 });
    } catch {
      return;
    }
    try {
      await connection.send("Browser.close", {}, { timeoutMs: 5_000 });
    } catch {
      // The browser may drop the connection while it closes.
    } finally {
      connection.close();
    }
    const deadline = Date.now() + HANDED_OFF_CLOSE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if ((await this.inspectOwnedProcess(owned).catch(() => "exited")) === "exited") return;
      await Bun.sleep(100);
    }
  }
}
