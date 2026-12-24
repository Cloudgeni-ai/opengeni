import type { RunCredentialCommandSession } from "@opengeni/runtime/sandbox";
import type {
  GitCredentialTokenWriterSession,
  CodemodeTokenWriterSession,
} from "@opengeni/runtime";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";
import type { RenewalState, SandboxRuntimeState } from "./turn-context";

type ReplacementSession = GitCredentialTokenWriterSession &
  CodemodeTokenWriterSession &
  RunCredentialCommandSession;

/**
 * Gives a replacement this turn's own files and then calls `publish`, which
 * makes it the box the turn runs on. Rejects without publishing it.
 */
export type RewriteRunFilesOnReplacement = (
  sandbox: ResumedTurnSandbox,
  publish: () => void,
) => Promise<void>;

/**
 * Where a renewal writes. A renewal keeps the session it started with; once
 * that box is replaced, its writes go to the replacement under its own lease.
 */
export function createRunFileTargets(sandboxState: Pick<SandboxRuntimeState, "resolvedSandbox">) {
  let prepared: { session: object; sandbox: ResumedTurnSandbox } | null = null;
  const replacedBy = new WeakMap<object, object>();
  return {
    resolve<Session extends object>(
      session: Session,
      initialSandbox?: ResumedTurnSandbox,
    ): { session: Session; sandbox: ResumedTurnSandbox | undefined } {
      let current: object = session;
      for (let next = replacedBy.get(current); next; next = replacedBy.get(current)) {
        current = next;
      }
      return {
        session: current as Session,
        sandbox:
          prepared?.session === current
            ? prepared.sandbox
            : (sandboxState.resolvedSandbox ?? initialSandbox),
      };
    },
    /** Whether `session` is a replacement that is not published yet. */
    isBeingPrepared: (session: object): boolean => prepared?.session === session,
    begin(session: object, sandbox: ResumedTurnSandbox): void {
      prepared = { session, sandbox };
    },
    /** `session` takes over from `previous`; call together with publishing it. */
    published(previous: unknown, session: object): void {
      // The newest box ends the chain, also when it was replaced before.
      replacedBy.delete(session);
      if (previous && typeof previous === "object" && previous !== session) {
        replacedBy.set(previous, session);
      }
    },
    end(): void {
      prepared = null;
    },
  };
}

type RunFileWriter = (session: ReplacementSession, sandbox: ResumedTurnSandbox) => Promise<void>;

/**
 * A box restored from a whole-machine image holds the files of whenever the
 * image was taken. Replace them with this turn's own and move the renewals
 * over before the box is published, so no command, Git operation or background
 * command runs beside the image's files. A failure leaves the box unpublished:
 * the operation that needed it fails, and the next one resumes and tries again.
 */
export function createReplacedSandboxRunFiles(deps: {
  targets: ReturnType<typeof createRunFileTargets>;
  renewals: RenewalState;
  sandboxState: Pick<SandboxRuntimeState, "setupBoxSession">;
  throwIfCancelled: () => void;
  /**
   * Each `write` puts the turn's files there and renews them. Git and run
   * credentials the image held are removed first; a Codemode token of an
   * earlier attempt goes with the usual sweep and is refused once stale.
   */
  git: {
    stop: () => Promise<void>;
    write: RunFileWriter;
    /** Whether `write` gave the turn's newest mint; an approved attach mints again. */
    isCurrent: () => boolean;
  };
  codemode: { write: RunFileWriter; detach: () => Promise<void> };
  /** Null for a turn without run credentials. */
  runCredentials: {
    write: RunFileWriter;
    detach: () => Promise<void>;
    /** Best effort: reports its own failure and also works once the turn has ended. */
    clear: RunFileWriter;
  } | null;
}): RewriteRunFilesOnReplacement {
  const { targets, renewals, sandboxState, git, codemode, runCredentials } = deps;
  const assertOpen = (): void => {
    deps.throwIfCancelled();
    if (
      renewals.gitCredentialRenewalClosed ||
      renewals.codemodeTokenRenewalClosed ||
      renewals.runCredentialRenewalClosed
    ) {
      throw new Error("The turn ended while its sandbox was being replaced");
    }
  };
  return async (sandbox, publish) => {
    assertOpen();
    const session = sandbox.established.session as ReplacementSession;
    const previousRunCredentialSession = renewals.runCredentialSession;
    let runCredentialsStarted = false;
    targets.begin(session, sandbox);
    try {
      // First, so what the loops wrote last is what the replacement gets.
      await git.stop();
      await git.write(session, sandbox);
      assertOpen();
      await codemode.write(session, sandbox);
      assertOpen();
      if (runCredentials) {
        runCredentialsStarted = true;
        await runCredentials.write(session, sandbox);
      }
      assertOpen();
      while (!git.isCurrent()) {
        await git.write(session, sandbox);
        assertOpen();
      }
      // Nothing may run between those checks and the last assignment.
      const previous = sandboxState.setupBoxSession;
      publish();
      targets.published(previous, session);
      if (runCredentials) renewals.runCredentialSession = session;
    } catch (error) {
      // No renewal may go on writing to a box the turn does not use.
      await git.stop().catch(() => undefined);
      await codemode.detach().catch(() => undefined);
      if (runCredentials) {
        await runCredentials.detach().catch(() => undefined);
        if (!renewals.runCredentialRenewalClosed) {
          renewals.runCredentialSession = previousRunCredentialSession;
        }
        if (runCredentialsStarted) {
          await runCredentials.clear(session, sandbox).catch(() => undefined);
        }
      }
      throw error;
    } finally {
      targets.end();
    }
  };
}
