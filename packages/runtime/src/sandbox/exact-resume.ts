import type { SandboxBackend, SandboxProviderContinuityRecovery } from "@opengeni/contracts";
import {
  SandboxConfigError,
  SandboxExactResumeReplacedError,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
} from "./errors";
import { terminateManagedSandboxSession } from "./established-session";
import {
  continuityMatchesState,
  preserveContinuityWorkspaceForDiscard,
} from "./provider-continuity";
import { readInstanceId } from "./provider-identity";
import type { ModalCreateIntent } from "./providers/modal-create-boundary";

// The structural slice we need from a provider SandboxClient to resume by id and
// cold-restore. Narrowed (not the full agent-loop SandboxClient) so the leaf
// stays agent-loop-free.
export type ResumeCapableClient = {
  backendId: string;
  deserializeSessionState?: (state: Record<string, unknown>) => Promise<unknown>;
  resume?: (state: unknown, options?: unknown) => Promise<unknown>;
  /** Opengeni extension implemented by providers whose ordinary SDK resume may
   * create a replacement. This method must either return the addressed wrapper
   * or prove it unavailable without creating anything. */
  resumeExact?: (state: unknown) => Promise<unknown>;
  create?: (manifest?: unknown, options?: unknown) => Promise<unknown>;
  createWithLifecycle?: (
    args: { manifest: unknown },
    lifecycle: {
      beforeDispatch: (intent: ModalCreateIntent, providerContext: unknown) => Promise<void>;
      onCreated: (session: unknown, intent: ModalCreateIntent) => Promise<void>;
    },
  ) => Promise<unknown>;
};

function exactResumeStateForBackend(backend: string, state: unknown): unknown {
  if (backend !== "vercel" || !state || typeof state !== "object" || Array.isArray(state)) {
    return state;
  }
  // Vercel's ordinary resume intentionally creates a replacement whenever the
  // serialized state carries a fresh snapshot. Exact attach/reaper recovery
  // must address sandboxId instead; clearing only this freshness marker makes
  // the SDK use Sandbox.get while retaining the snapshot as recovery data.
  const exactState = { ...(state as Record<string, unknown>) };
  delete exactState.snapshotSandboxId;
  return exactState;
}

export async function resumeExactSandboxSession(
  clientInput: unknown,
  backend: SandboxBackend | string,
  state: unknown,
  expectedInstanceId: string,
  options?: { continuity?: SandboxProviderContinuityRecovery },
): Promise<{
  session: unknown;
  sessionState: unknown;
  instanceId: string;
  providerContinuity?: SandboxProviderContinuityRecovery;
}> {
  const client = clientInput as ResumeCapableClient;
  if (!client.resume) {
    throw new SandboxConfigError(backend, `Sandbox backend "${backend}" does not support resume()`);
  }
  const exactState = exactResumeStateForBackend(client.backendId, state);
  const continuity = options?.continuity;
  if (
    continuity &&
    (continuity.backend !== backend ||
      continuity.sourceInstanceId !== expectedInstanceId ||
      !continuityMatchesState(continuity, exactState))
  ) {
    throw new SandboxResumeIdentityMismatchError(
      backend,
      expectedInstanceId,
      continuity.sourceInstanceId,
    );
  }
  if (!continuity && !client.resumeExact) {
    throw new SandboxConfigError(
      backend,
      `Sandbox backend "${backend}" has no non-replacing resumeExact()`,
    );
  }
  // A durable continuity receipt is creation authority owned by either the
  // unique cold->warming winner or a durable teardown claim. Ordinary attached
  // callers use resumeExact so an SDK cannot silently create a rival wrapper.
  const session = continuity
    ? await client.resume(exactState)
    : await client.resumeExact!(exactState);
  const actualInstanceId = readInstanceId(backend, session);
  if (!actualInstanceId) {
    // Do not tear down an unidentifiable handle: it may be the requested live
    // provider. The adapter must expose a stable identity before Opengeni can
    // safely command, publish, snapshot, or delete it.
    throw new SandboxResumeIdentityUnavailableError(backend, expectedInstanceId);
  }
  if (actualInstanceId !== expectedInstanceId) {
    const replacementState = (session as { state?: unknown }).state ?? exactState;
    if (continuity && continuityMatchesState(continuity, replacementState)) {
      return {
        session,
        sessionState: replacementState,
        instanceId: actualInstanceId,
        providerContinuity: continuity,
      };
    }
    // A provider may race from running to absent between an exact preflight and
    // its SDK resume. If that produced a same-workspace wrapper, discard only
    // the wrapper; deleting the shared workspace would destroy recovery truth.
    preserveContinuityWorkspaceForDiscard(backend, exactState, session, replacementState);
    try {
      await terminateManagedSandboxSession(client, replacementState, session);
    } catch (cleanupError) {
      throw new SandboxResumeIdentityMismatchError(backend, expectedInstanceId, actualInstanceId, {
        cause: cleanupError,
      });
    }
    throw new SandboxExactResumeReplacedError(backend, expectedInstanceId, actualInstanceId);
  }
  return {
    session,
    sessionState: (session as { state?: unknown }).state ?? exactState,
    instanceId: actualInstanceId,
    ...(continuity ? { providerContinuity: continuity } : {}),
  };
}
