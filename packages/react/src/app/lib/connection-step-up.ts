import {
  authorizeConnectAttempt,
  ConnectPopupClosedError,
  type ConnectAttempt,
  type ConnectNavigation,
  type ConnectTransport,
} from "@opengeni/connect";

import { connectProviderAcceptsRequestedScopes } from "@opengeni/contracts/connect";
import type { OpenGeniText } from "../../messages/runtime";
import type { ConnectRecoveryTarget } from "./connect-recovery-account";
import {
  cancelLeftover,
  emptyDetailsAdvance,
  nativeConnectApiInput,
  sameScopes,
  type NativeConnectRequest,
} from "./native-connect-request";

/** What asking a connected account's provider for more access ended with. */
export type ConnectionStepUpOutcome =
  /** The provider granted it and the account was updated. */
  | { status: "allowed"; attempt: ConnectAttempt }
  /**
   * The provider asks for something the card can't do in one step (for
   * example choosing an account): the full setup continues this attempt.
   */
  | { status: "needs_setup"; attempt: ConnectAttempt };

/** The person declined, or the provider failed or the attempt expired. */
export class ConnectionStepUpNotFinishedError extends Error {
  constructor(readonly attempt: ConnectAttempt) {
    super(attempt.error?.message ?? "More access was not allowed.");
    this.name = "ConnectionStepUpNotFinishedError";
  }
}

/**
 * What to tell the person when asking for more access ended without it:
 * `consent` ("Google") said no, said why, or couldn't be asked at all.
 */
export function moreAccessFailure(t: OpenGeniText, error: unknown, consent: string): Error {
  const attempt = error instanceof ConnectionStepUpNotFinishedError ? error.attempt : null;
  const failure = attempt?.error;
  const account = attempt?.account?.label;
  const text = () => {
    if (failure?.code === "account_mismatch" && account)
      return t("approvalSurface.accessOtherAccount", { account, consent });
    // A permission left unticked on the provider's page: say what to tick.
    if (failure && LEFT_UNTICKED.has(failure.code))
      return t("connectSetup.notEveryPermissionAllowed");
    if (failure && attempt.state !== "cancelled") return failure.message;
    const refused = attempt !== null || error instanceof ConnectPopupClosedError;
    return t(
      refused ? "approvalSurface.accessNotAllowed" : "approvalSurface.accessCouldNotBeAsked",
      { consent },
    );
  };
  return new Error(text(), { cause: error });
}

const LEFT_UNTICKED = new Set(["insufficient_scope", "scope_not_granted"]);

const ENDED = new Set<ConnectAttempt["state"]>(["cancelled", "expired", "failed", "uncertain"]);

/**
 * Earlier tries at the same access for the same account, which this one
 * replaces: they would otherwise pile up until they expire.
 */
function cancelEarlierTries(
  transport: Pick<ConnectTransport, "pending" | "cancel">,
  workspaceId: string,
  attempt: ConnectAttempt,
  begin: Parameters<ConnectTransport["begin"]>[1],
) {
  if (!begin.reconnectAccountId) return;
  void Promise.resolve()
    .then(() => transport.pending(workspaceId))
    .then((pending) => {
      for (const earlier of pending)
        if (
          earlier.id !== attempt.id &&
          earlier.providerId === begin.providerId &&
          earlier.account?.id === begin.reconnectAccountId &&
          sameScopes(earlier.requestedScopes, begin.requestedScopes)
        )
          cancelLeftover(transport, workspaceId, earlier);
    })
    .catch(() => undefined);
}

/**
 * Ask the provider of a connected account for more access in one step: start
 * the reconnect that requests it, then send the window the person's click
 * reserved straight to the provider's consent page, and follow the attempt
 * until the backend says how it ended. The window ends on Opengeni's own
 * closing page (`finishInPopup`), never on a second copy of the app; a phone's
 * sign-in browser instead closes on `returnUrl`, which hands back to the app.
 *
 * `window` must be reserved synchronously in the click
 * (`reserveBrowserConnectNavigation`); it is always released here. Aborting
 * `signal` (the person pressed again) stops following. Whenever it ends
 * without the provider's answer (aborted, failed to follow), the attempt is
 * cancelled when it can be, so a later setup never finds it pending.
 */
export async function runConnectionStepUp(input: {
  transport: Pick<ConnectTransport, "begin" | "advance" | "get" | "cancel" | "pending">;
  workspaceId: string;
  begin: Parameters<ConnectTransport["begin"]>[1];
  window: { navigation: ConnectNavigation; close(): void };
  finishInPopup?: boolean | undefined;
  signal?: AbortSignal | undefined;
}): Promise<ConnectionStepUpOutcome> {
  const { transport, workspaceId, signal } = input;
  let attempt: ConnectAttempt | null = null;
  try {
    // Not aborted mid-request: the attempt would exist without its id here.
    attempt = await transport.begin(workspaceId, {
      ...input.begin,
      ...(input.finishInPopup === false ? {} : { finishInPopup: true as const }),
    });
    signal?.throwIfAborted();
    cancelEarlierTries(transport, workspaceId, attempt, input.begin);
    const advance = emptyDetailsAdvance(attempt);
    if (advance) {
      attempt = await transport.advance(workspaceId, attempt.id, {
        expectedRevision: attempt.revision,
        idempotencyKey: crypto.randomUUID(),
        action: advance,
      });
      signal?.throwIfAborted();
    }
    let result = attempt;
    if (attempt.state !== "complete" && attempt.nextAction.type === "authorize") {
      const followed = await authorizeConnectAttempt(transport, attempt, input.window.navigation, {
        mode: "popup",
        ...(signal ? { signal } : {}),
      });
      if (followed) result = followed;
    }
    if (result.state === "complete") return { status: "allowed", attempt: result };
    if (ENDED.has(result.state)) throw new ConnectionStepUpNotFinishedError(result);
    return { status: "needs_setup", attempt: result };
  } catch (error) {
    // Best effort: a newer press starts its own attempt either way.
    if (
      attempt &&
      attempt.state !== "complete" &&
      !ENDED.has(attempt.state) &&
      !(error instanceof ConnectionStepUpNotFinishedError)
    ) {
      cancelLeftover(transport, workspaceId, attempt);
    }
    throw error;
  } finally {
    input.window.close();
  }
}

/** What pressing a step-up card ended with, for the chat to act on. */
export type CardStepUpOutcome =
  /** The provider granted the access; the agent was told to carry on. */
  | { status: "allowed" }
  /** The card can't do it in one step: the setup dialog takes this request. */
  | { status: "resume_in_dialog"; request: NativeConnectRequest }
  /** Not an account the card can step up (for example held by a connector). */
  | { status: "not_handled" };

/**
 * The step-up a card runs for its connected account, after the click
 * reserved the consent window: find the exact account, ask its provider for
 * the card's scopes in that window, and tell the agent to carry on once the
 * account has them. Anything the card can't finish itself is handed back,
 * and the reserved window is always closed.
 */
export async function stepUpFromCard(input: {
  connectionId: string;
  scopes: readonly string[];
  window: { navigation: ConnectNavigation; close(): void };
  transport: ConnectTransport;
  findTarget: () => Promise<ConnectRecoveryTarget<{
    id: string;
    providerId: string;
    ownership: "personal" | "workspace";
    label?: string | undefined;
  }> | null>;
  returnUrl: string;
  /** Whether the window ends on the closing page (default) or on `returnUrl`. */
  finishInPopup?: boolean | undefined;
  /** Tell the agent to carry on once allowed (a card); an approval resumes it itself. */
  continueAfterSetup?: (() => Promise<unknown>) | undefined;
  signal?: AbortSignal | undefined;
}): Promise<CardStepUpOutcome> {
  try {
    const target = await input.findTarget();
    if (
      !target ||
      target.via !== "native" ||
      !connectProviderAcceptsRequestedScopes(target.account.providerId)
    ) {
      return { status: "not_handled" };
    }
    const { account } = target;
    const request: NativeConnectRequest = {
      scope: { workspaceId: target.workspaceId, transport: input.transport },
      providerId: account.providerId,
      ownership: account.ownership,
      reconnectAccountId: account.id,
      requestedScopes: [...input.scopes],
      ...(account.label ? { displayName: account.label } : {}),
      returnUrl: input.returnUrl,
      ...(input.finishInPopup === false ? {} : { finishInPopup: true as const }),
      idempotencyKey: crypto.randomUUID(),
    };
    const outcome = await runConnectionStepUp({
      transport: input.transport,
      workspaceId: target.workspaceId,
      // The dialog's own body, so a hand-off to it replays the same start.
      begin: nativeConnectApiInput(request),
      window: input.window,
      finishInPopup: input.finishInPopup,
      signal: input.signal,
    });
    if (outcome.status === "needs_setup") return { status: "resume_in_dialog", request };
    // Same continuation as after setup from the dialog: the server checks the
    // account now has what the card asked for and wakes the agent at most once
    // per card. It never fails the finished step-up.
    const continueAfterSetup = input.continueAfterSetup;
    if (continueAfterSetup)
      void Promise.resolve()
        .then(continueAfterSetup)
        .catch(() => undefined);
    return { status: "allowed" };
  } finally {
    input.window.close();
  }
}
