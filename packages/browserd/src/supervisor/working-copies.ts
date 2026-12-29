import { join, resolve } from "node:path";
import type { DirectoryIdentity } from "../directory-identity";
import {
  type BrowserWorkingCopyAdoptionStatus,
  type BrowserWorkingCopyAuthorityInput,
  type BrowserWorkingCopyInspection,
  type BrowserWorkingCopyRefusal,
  WorkingCopyAdoptionError,
  adoptWorkingCopy,
  adoptionAuthority,
  adoptionLocked,
  adoptionPaths,
  assertWorkingCopyJournalsIntact,
  emptyWorkingCopyEvidence,
  observeActiveAdoption,
  readActiveAdoption,
  readAdoptionRecord,
  revertWorkingCopyAdoption,
  workingCopyAdoptionStatus,
  workingCopyManifest,
  workingCopyRefusalError,
} from "../working-copy-adoption";
import {
  type BrowserWorkingRuntimeReceipt,
  SqliteBrowserWorkingRuntimeJournal,
  adoptableSourceReceipt,
  assertDirectory,
  currentBootId,
  sameRecordedProfile,
} from "../working-runtime-journal";
import { SupervisorTabs } from "./tab-operations";

/** Handing a browser profile from one controller to the next. @internal */
export abstract class SupervisorWorkingCopies extends SupervisorTabs {
  /** Read-only evidence about a preserved working copy that this controller
   * holds no runtime for: its manifest digest, latest receipt and whether it
   * can be adopted. Inspection never settles or changes an adoption, and
   * writes nothing except SQLite's own shared-memory index of the
   * controller journal, which is not part of the working copy. */
  async inspectWorkingCopy(
    input: BrowserWorkingCopyAuthorityInput,
  ): Promise<BrowserWorkingCopyInspection> {
    this.assertOpen();
    const paths = adoptionPaths(this.rootDirectory, input.browserSessionId);
    const blocking = this.adopting.has(input.browserSessionId)
      ? ("in_flight" as const)
      : await observeActiveAdoption(paths);
    const evidence = await this.workingCopyEvidence(input);
    return {
      ...evidence,
      platformSupported: process.platform === "linux",
      activeAdoption:
        blocking && typeof blocking !== "string"
          ? await workingCopyAdoptionStatus(paths, blocking)
          : null,
      refusal:
        process.platform !== "linux"
          ? "unsupported_platform"
          : blocking
            ? "adoption_unresolved"
            : evidence.refusal,
    };
  }

  /** Adopt the exact approved bytes of a preserved working copy. See
   * working-copy-adoption.ts for the durable protocol. A new adoption checks
   * that the browser is stopped and its copy adoptable while it holds the
   * working directory lock, so no launch or end can start in between. */
  async adoptWorkingCopy(
    input: BrowserWorkingCopyAuthorityInput & { operationId: string; manifestDigest: string },
  ): Promise<BrowserWorkingCopyAdoptionStatus> {
    this.assertOpen();
    if (process.platform !== "linux") {
      throw new WorkingCopyAdoptionError(
        "unsupported_platform",
        "working copy adoption is supported only on Linux controllers",
      );
    }
    const paths = adoptionPaths(this.rootDirectory, input.browserSessionId);
    if (this.adopting.has(input.browserSessionId))
      throw workingCopyRefusalError("adoption_unresolved");
    this.assertNotRunning(input.browserSessionId);
    this.adopting.add(input.browserSessionId);
    try {
      return await workingCopyAdoptionStatus(paths, await this.performAdoption(paths, input));
    } finally {
      this.adopting.delete(input.browserSessionId);
    }
  }

  /** Revert an unfinished adoption under the browser's current authority:
   * the browser's own directory goes back to its live path and the staged
   * copy is kept. See revertWorkingCopyAdoption. */
  async revertWorkingCopyAdoption(
    input: BrowserWorkingCopyAuthorityInput & { operationId: string },
  ): Promise<{ inFlight: false; adoption: BrowserWorkingCopyAdoptionStatus }> {
    this.assertOpen();
    const paths = adoptionPaths(this.rootDirectory, input.browserSessionId);
    if (this.adopting.has(input.browserSessionId))
      throw workingCopyRefusalError("adoption_unresolved");
    this.assertNotRunning(input.browserSessionId);
    this.adopting.add(input.browserSessionId);
    try {
      // The same shape as workingCopyAdoptionStatus: this call held the
      // browser's adoption claim until now, so nothing is in flight.
      const adoption = await workingCopyAdoptionStatus(
        paths,
        await revertWorkingCopyAdoption(paths, {
          operationId: input.operationId,
          authority: adoptionAuthority(input),
          ...(this.afterAdoptionPhase ? { afterPhase: this.afterAdoptionPhase } : {}),
        }),
      );
      return { inFlight: false, adoption };
    } finally {
      this.adopting.delete(input.browserSessionId);
    }
  }

  private assertNotRunning(browserSessionId: string) {
    if (
      this.endingWorkingCopies.has(browserSessionId) ||
      this.sessions.has(browserSessionId) ||
      this.creating.has(browserSessionId)
    )
      throw workingCopyRefusalError("browser_running");
  }

  private async performAdoption(
    paths: ReturnType<typeof adoptionPaths>,
    input: BrowserWorkingCopyAuthorityInput & { operationId: string; manifestDigest: string },
  ) {
    return await adoptWorkingCopy(paths, {
      operationId: input.operationId,
      browserSessionId: input.browserSessionId,
      authority: adoptionAuthority(input),
      manifestDigest: input.manifestDigest,
      ...(this.afterAdoptionPhase ? { afterPhase: this.afterAdoptionPhase } : {}),
      beforeIntent: async () => {
        this.assertNotRunning(input.browserSessionId);
        const evidence = await this.workingCopyEvidence(input);
        if (evidence.refusal) throw workingCopyRefusalError(evidence.refusal);
      },
      appendReceipt: async (stagingDirectory) => {
        await assertWorkingCopyJournalsIntact(stagingDirectory);
        const writer = await SqliteBrowserWorkingRuntimeJournal.open({
          browserSessionId: input.browserSessionId,
          controllerGeneration: input.controllerGeneration,
          sessionDirectory: stagingDirectory,
        });
        try {
          const latest = writer.latest();
          if (!latest) throw workingCopyRefusalError("receipt_not_adoptable");
          const source =
            latest.intent === "adopt" && latest.adoption?.operationId === input.operationId
              ? null
              : latest;
          if (source && !adoptableSourceReceipt(source))
            throw workingCopyRefusalError("receipt_not_adoptable");
          if (source && JSON.stringify(source.authority) !== JSON.stringify(input.authority))
            throw workingCopyRefusalError("authority_changed");
          writer.adopt({
            source: source ?? latest,
            operationId: input.operationId,
            manifestDigest: input.manifestDigest,
            sourceProfile: await assertDirectory(
              join(this.rootDirectory, "sessions", input.browserSessionId, "profile"),
            ),
            profile: await assertDirectory(join(stagingDirectory, "profile")),
          });
        } finally {
          writer.close();
        }
      },
    });
  }

  /** Status of one adoption by its operation id, read without changing
   * anything. A missing record proves the operation changed nothing here,
   * because the record precedes every side effect. A recorded adoption that
   * stopped part way is reported in its recorded phase; retrying the same
   * adoption under the authority that approved it, or a launch under that
   * authority, settles it, and a revert puts the browser's own directory
   * back. It is in flight while it holds the browser's active claim and an
   * operation in any process holds the working directory lock. */
  async workingCopyAdoptionStatus(input: {
    browserSessionId: string;
    operationId: string;
  }): Promise<{ inFlight: boolean; adoption: BrowserWorkingCopyAdoptionStatus | null }> {
    this.assertOpen();
    const paths = adoptionPaths(this.rootDirectory, input.browserSessionId);
    const inFlight =
      (this.adopting.has(input.browserSessionId) ||
        (await readActiveAdoption(paths)) === input.operationId) &&
      (await adoptionLocked(paths));
    const record = await readAdoptionRecord(paths, input.operationId);
    return {
      inFlight,
      adoption: record ? await workingCopyAdoptionStatus(paths, record) : null,
    };
  }

  /** Run an end, retire or set-aside of a preserved working copy as the
   * single owner of its directory (see withOwnedWorkingDirectory). The
   * browser is also marked in this process, so an adoption here refuses as
   * running before it even tries the lock. */
  protected async whileNoAdoption(browserSessionId: string, body: () => Promise<void>) {
    const marked = !this.endingWorkingCopies.has(browserSessionId);
    this.endingWorkingCopies.add(browserSessionId);
    try {
      await this.withOwnedWorkingDirectory("end", { browserSessionId }, body);
    } finally {
      if (marked) this.endingWorkingCopies.delete(browserSessionId);
    }
  }

  private async workingCopyEvidence(
    input: BrowserWorkingCopyAuthorityInput,
  ): Promise<Omit<BrowserWorkingCopyInspection, "platformSupported" | "activeAdoption">> {
    if (this.sessions.has(input.browserSessionId) || this.creating.has(input.browserSessionId)) {
      return emptyWorkingCopyEvidence(input, "browser_running");
    }
    const sessionDirectory = join(this.rootDirectory, "sessions", input.browserSessionId);
    const profileDirectory = join(sessionDirectory, "profile");
    let profile: DirectoryIdentity;
    try {
      await assertDirectory(sessionDirectory);
      profile = await assertDirectory(profileDirectory);
    } catch {
      return emptyWorkingCopyEvidence(input, "working_copy_invalid");
    }
    let receipt: BrowserWorkingRuntimeReceipt | null;
    try {
      const reader = await SqliteBrowserWorkingRuntimeJournal.open(
        { ...input, sessionDirectory },
        true,
      );
      try {
        receipt = reader.latest();
      } finally {
        reader.close();
      }
    } catch {
      return {
        ...emptyWorkingCopyEvidence(input, "working_copy_invalid"),
        currentProfile: profile,
      };
    }
    let profileInUse: boolean | null;
    try {
      await this.assertProfileUnused(profileDirectory);
      profileInUse = false;
    } catch {
      profileInUse = process.platform === "linux" ? true : null;
    }
    const authorityMatches =
      receipt !== null && JSON.stringify(receipt.authority) === JSON.stringify(input.authority);
    const identityMatches =
      receipt !== null &&
      sameRecordedProfile(receipt, profile, {
        profileDirectory,
        bootId: await currentBootId(),
      });
    const refusal: BrowserWorkingCopyRefusal | null = !receipt
      ? "receipt_not_adoptable"
      : !adoptableSourceReceipt(receipt) ||
          receipt.process?.profileDirectory !== resolve(profileDirectory)
        ? "receipt_not_adoptable"
        : !authorityMatches
          ? "authority_changed"
          : profileInUse !== false
            ? "process_state_unknown"
            : identityMatches
              ? "adoption_not_needed"
              : null;
    const manifest = refusal === null ? await workingCopyManifest(sessionDirectory) : null;
    return {
      browserSessionId: input.browserSessionId,
      controllerGeneration: input.controllerGeneration,
      manifest,
      currentProfile: profile,
      receipt: receipt
        ? {
            operationId: receipt.operationId,
            intent: receipt.intent,
            state: receipt.state,
            recordedProfile: receipt.profile,
            restoreAuthorityDigest: receipt.restoreAuthorityDigest,
            directoryLaunchAllowed: receipt.directoryLaunchAllowed,
            authorityMatches,
            adoption: receipt.adoption ?? null,
          }
        : null,
      profileIdentityMatches: identityMatches,
      profileInUse,
      refusal,
    };
  }
}
