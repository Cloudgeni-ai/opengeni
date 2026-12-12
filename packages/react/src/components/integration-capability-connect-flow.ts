// The renderer-neutral flow behind the in-chat Connect card for a reviewed
// integration. The web card and the React Native card draw it; no DOM here.
import {
  authorizeConnectAttempt,
  ConnectController,
  ConnectPopupClosedError,
  type ConnectAttempt,
  type ConnectNavigation,
  type ConnectPopup,
  type ConnectTransport,
} from "@opengeni/connect";
import type { ChatClient } from "@opengeni/sdk";
import { integrationDefinitionIdFromCapabilityId } from "@opengeni/contracts/integration-capability-id";
import { organizationAppApproval, type OrganizationAppApproval } from "@opengeni/contracts/connect";
import type { OpenGeniBrowserClient as OpenGeniClient } from "@opengeni/sdk/browser";
import { useEffect, useRef, useState } from "react";
import { attemptHint, type ConnectWindowHost } from "../connect-window-host";
import {
  browserSignInMemory,
  forgetSignIn,
  forgetSignInsTo,
  rememberSignIn,
  signInNeverReturned,
  unreturnedSignIn,
} from "../connect-sign-in-memory";
import type { OrganizationApproval } from "../connect-setup-model";
import { useConnect } from "../hooks/use-connect";
import { useOpenGeniText } from "../messages/runtime";
import {
  attachSessionCapability,
  settleFinishedCapabilityCard,
} from "../session-capability-policy";
import { fetchSharedQuery } from "../hooks/shared-query";
import { connectCardSessionQueryKey } from "./mcp-capability-connect-flow";

export type IntegrationCapabilityConnectInput = {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  /** `api:integration:<definition id>` from the agent's recommendation. */
  capabilityId: string;
  name: string;
  /** Exact host route the provider returns to after sign-in. */
  returnUrl: string;
  /** Where the provider's sign-in opens. */
  windows: ConnectWindowHost;
  onConfigured?: (() => void | Promise<void>) | undefined;
  /**
   * The chat card this is (its timeline item id): a card that finds setup
   * already done settles its own wait once, apart from earlier cards for the
   * same capability in the chat.
   */
  cardId?: string | undefined;
};

export type IntegrationCapabilityAvailability =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "connected" }
  | { kind: "unavailable"; reason: string }
  | { kind: "error" };

type ListedIntegration = Awaited<
  ReturnType<ChatClient<OpenGeniClient>["listApiIntegrations"]>
>["integrations"][number];

const RESTARTABLE = new Set<ConnectAttempt["state"]>(["failed", "cancelled", "expired"]);

/** The person pressed Cancel while the sign-in window was open. */
class SetupCancelled extends Error {}
/** The person asked for a fresh sign-in window; a new wait takes over. */
class SignInReopened extends Error {}
/** The provider moved setup to another place (a code to enter, a page to visit). */
class SignInHandedOff extends Error {}
/** The sign-in window could not open. */
class SignInBlocked extends Error {}

/** Which step of setup a card message was written for. */
const stepOf = (attempt: ConnectAttempt | null | undefined) =>
  attempt ? `${attempt.id}:${attempt.state}` : "none";

/** The in-chat Connect card for a reviewed integration, as a renderer draws it. */
export type IntegrationCapabilityConnect = {
  controller: ConnectController;
  attempt: ConnectAttempt | null;
  availability: IntegrationCapabilityAvailability;
  busy: boolean;
  /** The sign-in window is open and the card waits for it. */
  waiting: boolean;
  /**
   * While {@link waiting}, the card can no longer see the sign-in window: the
   * person closed it, or the provider's page cut the card off from it (Google's
   * sign-in pages do, while staying open). The card keeps waiting and says
   * something true either way; it never claims the window closed.
   */
  signInWindowGone: boolean;
  /**
   * A plain line when starting or signing in failed, or null. Never a raw
   * server message. Like {@link notice}, it shows only while setup is still at
   * the step it was written for, so it is never stale.
   */
  error: string | null;
  /**
   * The person closed the sign-in window before finishing. Not an error: the
   * card says so and its sign-in button offers to try again.
   */
  signInClosed: boolean;
  /**
   * "Sign-in window closed…" while {@link signInClosed}; after Cancel, a
   * reminder to close a sign-in window the card couldn't close itself.
   */
  notice: string | null;
  chatAccessFailed: boolean;
  notRequester: boolean;
  /** The last attempt ended (failed, cancelled, expired) and a new one can start. */
  restartable: boolean;
  /**
   * The person was sent to sign in and never came back, in this card or on an
   * earlier visit to this connection: offer the help for an organization that
   * must approve the app first. Null while signing in, and when the provider
   * answered (its own outcome then says what happened).
   */
  organizationApproval: OrganizationApproval | null;
  start: () => void;
  /**
   * Sign in for an attempt that already waits for authorization. It never
   * rejects: the card's own {@link error} and {@link notice} say what happened,
   * and they stay while the setup controls are hidden.
   */
  authorizeAttempt: (next: ConnectAttempt) => Promise<void>;
  /**
   * End the attempt. The card closes the sign-in window when the browser lets
   * it; when it can't, {@link notice} asks the person to close it.
   */
  stopWaiting: () => void;
  /**
   * Bring the sign-in window back while waiting. Call it from their tap. A
   * window the card can still see comes to the front; one that closed or that
   * the card lost track of is opened again, for the same attempt.
   */
  reopenSignIn: () => void;
  reload: () => void;
};

/** The viewer's own accounts of this definition; workspace accounts are not this card's. */
function ownInstances(integrations: readonly ListedIntegration[], definitionId: string) {
  return integrations.filter(
    (instance) => instance.definitionId === definitionId && instance.ownership === "personal",
  );
}

/** The most recently used account that needs sign-in and was not revoked. */
export function reconnectCandidate(
  integrations: readonly ListedIntegration[],
  definitionId: string,
): ListedIntegration | null {
  const disconnected = ownInstances(integrations, definitionId).filter(
    (instance) => !instance.connected && !instance.connectionRevoked && !!instance.connectionId,
  );
  const lastUsed = (instance: ListedIntegration) =>
    instance.connectionLastUsedAt ? Date.parse(instance.connectionLastUsedAt) || 0 : 0;
  return (
    [...disconnected].sort(
      (left, right) =>
        lastUsed(right) - lastUsed(left) || left.instanceKey.localeCompare(right.instanceKey),
    )[0] ?? null
  );
}

/**
 * One-tap Connect for a reviewed integration recommended in chat. The person
 * viewing it signs in with their own account; setup then installs the
 * integration's reviewed tools for that personal account only, adds them to
 * this chat and lets the agent continue the request that asked. It follows
 * the viewer's own state, so a teammate in a shared chat connects their own.
 * Mount it once per client, workspace, session and capability.
 */
export function useIntegrationCapabilityConnect({
  client,
  workspaceId,
  sessionId,
  capabilityId,
  name,
  returnUrl,
  windows,
  onConfigured,
  cardId,
}: IntegrationCapabilityConnectInput): IntegrationCapabilityConnect {
  const t = useOpenGeniText();
  const definitionId = integrationDefinitionIdFromCapabilityId(capabilityId) ?? capabilityId;
  const [controller] = useState(
    () => new ConnectController(client.connectTransport(), workspaceId),
  );
  // The controller is never disposed: StrictMode and Fast Refresh replay
  // effects on the same state, and a disposed controller can't be used
  // again. Every request it starts is fenced by this card's lifetime below.
  const view = useConnect(controller);
  const attempt = view.attempt;
  const [availability, setAvailability] = useState<IntegrationCapabilityAvailability>({
    kind: "loading",
  });
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInClosed, setSignInClosed] = useState(false);
  const [leftOpen, setLeftOpen] = useState(false);
  const [windowGone, setWindowGone] = useState(false);
  // Messages belong to the step they were written for (see `stepOf`).
  const [messageStep, setMessageStep] = useState("none");
  const [chatAccessFailed, setChatAccessFailed] = useState(false);
  const [notRequester, setNotRequester] = useState(false);
  // A sign-in to this connection the person never came back from: an earlier
  // one (remembered across chats), or one they just left in this card.
  const [unreturned, setUnreturned] = useState<OrganizationAppApproval | null>(null);
  const [leftSignIn, setLeftSignIn] = useState<OrganizationAppApproval | null>(null);
  const [memory] = useState(() =>
    windows.signInMemory !== undefined ? windows.signInMemory : browserSignInMemory,
  );
  const lifetime = useRef<AbortController | null>(null);
  const authorization = useRef<AbortController | null>(null);
  const signInWindow = useRef<ConnectPopup | null>(null);
  const finished = useRef<string | null>(null);
  const configured = useRef(onConfigured);
  configured.current = onConfigured;
  const windowHost = useRef(windows);
  windowHost.current = windows;
  const hints = windows.hints ?? attemptHint;
  const storageKey = `opengeni:session-integration-connect:${workspaceId}:${sessionId}:${capabilityId}`;
  /** Show a message for the step setup is at now. */
  const pin = () => setMessageStep(stepOf(controller.getSnapshot().attempt));
  const clearMessages = () => {
    setError(null);
    setSignInClosed(false);
    setLeftOpen(false);
    setWindowGone(false);
  };

  // Every line must be true while it shows: the "close the sign-in window"
  // reminder goes once the window closes, and while waiting the card notices
  // when it can no longer see the window. A window the provider cut off reads
  // as closed too, so the card keeps waiting and only offers to open it again.
  useEffect(() => {
    if (!waiting && !leftOpen) return;
    const timer = setInterval(() => {
      if (signInWindow.current?.isOpen?.() !== false) return;
      setLeftOpen(false);
      if (waiting) setWindowGone(true);
    }, 1000);
    return () => clearInterval(timer);
  }, [waiting, leftOpen]);

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    const live = () => !abort.signal.aborted;
    setAvailability({ kind: "loading" });
    void (async () => {
      // A setup the person signed in to but whose tools were never added (the
      // app closed before the last step) finishes on the server meanwhile.
      // The card never waits for it; if it finishes this integration, the
      // card picks it up as if setup had just completed here.
      void (
        controller.transport.finishUnfinished?.(workspaceId, { signal: abort.signal }) ??
        Promise.resolve([])
      )
        .then(async (finishedNow) => {
          const leftover = finishedNow.find((entry) => entry.providerId === definitionId);
          if (!leftover || !live()) return;
          // Never take over a setup the person is going through on this card.
          const current = controller.getSnapshot().attempt;
          if (current && current.id !== leftover.id && !RESTARTABLE.has(current.state)) return;
          await controller.recover(leftover.id);
        })
        .catch(() => undefined);
      const [providers, installed] = await Promise.all([
        controller.transport.catalog(workspaceId, { signal: abort.signal }),
        client.listApiIntegrations(workspaceId),
      ]);
      if (!live()) return;
      // Connected means signed in now; an expired or revoked account
      // reconnects from this card.
      const connectedNow = ownInstances(installed.integrations, definitionId).some(
        (instance) => instance.connected,
      );
      // An attempt this card started and never saw finish (the page reloaded
      // or the app restarted while the person signed in) is picked up first,
      // so a finished one still adds the tools here and lets the agent continue.
      const saved = hints.read(storageKey);
      if (saved) {
        const recovered = await controller.recover(saved).catch(() => null);
        if (!live()) return;
        if (recovered?.state === "complete" && recovered.integrationInstalled) return;
        if (!recovered || connectedNow) hints.forget(storageKey);
      }
      if (connectedNow) {
        setAvailability({ kind: "connected" });
        // Connected before this card did anything, yet the chat may still
        // wait on it: setup finished where no card saw it. Settle that wait,
        // as finishing here would have; the server checks it is this card's.
        void fetchSharedQuery(
          client,
          connectCardSessionQueryKey(workspaceId, sessionId),
          async () => await client.getSession(workspaceId, sessionId, { fresh: true }),
          { fresh: false },
        )
          .then((session) => {
            if (live() && session?.awaitingConnectionSince)
              settleFinishedCapabilityCard(
                client,
                workspaceId,
                sessionId,
                { capabilityId },
                `${cardId ?? ""}\u0000${session.awaitingConnectionSince}`,
                abort.signal,
              );
          })
          .catch(() => undefined);
        return;
      }
      const provider = providers.find((entry) => entry.id === definitionId);
      if (!provider || provider.readiness !== "available") {
        setAvailability({
          kind: "unavailable",
          reason:
            provider?.readiness === "unsupported"
              ? t("sessionIntegrationCapabilityCard.noPermission", { name })
              : t("sessionIntegrationCapabilityCard.notSetUp", { name }),
        });
        return;
      }
      // Only ever the person's own account: a mailbox connected as a
      // workspace account would serve every member's chats.
      if (!provider.ownership.includes("personal")) {
        setAvailability({
          kind: "unavailable",
          reason: t("sessionIntegrationCapabilityCard.personalUnavailable", { name }),
        });
        return;
      }
      // A leftover finished meanwhile may already have connected the card.
      setAvailability((shown) => (shown.kind === "connected" ? shown : { kind: "ready" }));
      // The last time the person was sent to sign in here, they never came
      // back: often a provider page saying an administrator must approve.
      const approval = await unreturnedSignIn(
        memory,
        controller.transport,
        workspaceId,
        definitionId,
        { signal: abort.signal },
      ).catch(() => null);
      if (live()) setUnreturned(approval);
    })().catch(() => {
      if (live()) setAvailability({ kind: "error" });
    });
    return () => {
      abort.abort();
      authorization.current?.abort();
    };
    // The flow is mounted once per client/workspace/session/capability.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloads]);

  // A cancelled, failed or expired attempt has nothing left to pick up after a
  // reload or app restart; forget it so the next setup starts fresh.
  const attemptState = attempt?.state;
  useEffect(() => {
    if (attemptState && RESTARTABLE.has(attemptState)) hints.forget(storageKey);
  }, [attemptState, hints, storageKey]);

  // The provider answered (or setup moved on): no sign-in left to explain.
  useEffect(() => {
    if (!attempt || signInNeverReturned(attempt)) return;
    forgetSignIn(memory, attempt);
    setUnreturned(null);
    setLeftSignIn(null);
  }, [attempt, memory]);
  useEffect(() => {
    if (availability.kind === "connected") forgetSignInsTo(memory, workspaceId, definitionId);
  }, [availability.kind, memory, workspaceId, definitionId]);

  // Setup installs the reviewed tools by itself; once it is complete, select
  // them for this chat (default-mode chats pick them up on their own).
  useEffect(() => {
    if (!attempt || attempt.state !== "complete" || !attempt.integrationInstalled) return;
    if (finished.current === attempt.id) return;
    finished.current = attempt.id;
    const live = () => !lifetime.current?.signal.aborted;
    void (async () => {
      hints.forget(storageKey);
      const instances = ownInstances(
        (await client.listApiIntegrations(workspaceId)).integrations,
        definitionId,
      ).filter((instance) => instance.connected);
      for (const instance of instances) {
        await attachSessionCapability(
          t,
          client,
          workspaceId,
          sessionId,
          {
            kind: "api",
            tools: [{ kind: "mcp", id: instance.serverId, optional: true }],
            runtime: { available: true, notes: null },
            metadata: {},
          },
          live,
        );
      }
      // The agent continues the request that asked for this connection, when
      // that request was this person's own.
      void Promise.resolve()
        .then(() => client.continueAfterCapabilitySetup(workspaceId, sessionId, { capabilityId }))
        .then((result) => {
          if (live() && result.outcome === "not_needed" && result.reason === "not_requester")
            setNotRequester(true);
        })
        .catch(() => undefined);
    })()
      .catch(() => {
        if (live()) setChatAccessFailed(true);
      })
      .finally(() => {
        if (!live()) return;
        setAvailability({ kind: "connected" });
        void Promise.resolve(configured.current?.()).catch(() => {});
      });
  }, [attempt, client, workspaceId, sessionId, capabilityId, definitionId, storageKey, hints, t]);

  /**
   * Follow one sign-in window until the attempt moves on. Rejects only with
   * the failures {@link reportFailure} turns into plain card copy.
   */
  async function authorize(next: ConnectAttempt, navigation: ConnectNavigation) {
    const pending = new AbortController();
    authorization.current = pending;
    clearMessages();
    rememberSignIn(memory, next);
    setLeftSignIn(null);
    setWaiting(true);
    let blocked = false;
    const watched: ConnectNavigation = {
      openPopup(url) {
        const popup = navigation.openPopup(url);
        if (!popup) blocked = true;
        signInWindow.current = popup;
        return popup;
      },
      redirect: (url) => navigation.redirect(url),
    };
    // When the provider asks the person to finish somewhere else (enter a
    // code, visit a page), stop following the window and show that step now.
    const following: Pick<ConnectTransport, "get"> = {
      async get(...args) {
        const latest = await controller.transport.get(...args);
        if (
          latest.nextAction.type === "wait" &&
          (latest.nextAction.userCode || latest.nextAction.verificationUrl)
        )
          pending.abort(new SignInHandedOff());
        return latest;
      },
    };
    try {
      try {
        const result = await authorizeConnectAttempt(following, next, watched, {
          mode: "popup",
          signal: pending.signal,
        });
        if (result && !pending.signal.aborted) await controller.recover(result.id);
      } catch (failure) {
        if (blocked) throw new SignInBlocked();
        const reason: unknown = pending.signal.aborted ? pending.signal.reason : failure;
        if (reason instanceof SignInHandedOff) {
          await controller.recover(next.id);
          return;
        }
        if (reason instanceof SignInReopened) return;
        if (reason instanceof SetupCancelled) {
          // Stopping while the provider's page is still open is how a person
          // gives up on a "needs admin approval" page.
          if (next.nextAction.type === "authorize")
            setLeftSignIn(
              organizationAppApproval(next.nextAction.url, next.nextAction.organizationApprovalUrl),
            );
          // End the attempt itself, so finishing in a window left open can't
          // still connect. If it finished just before, show what really
          // happened instead.
          await controller
            .cancel(crypto.randomUUID())
            .catch(() => controller.recover(next.id))
            .catch(() => undefined);
          // A browser can't close a window that shows the provider's site;
          // say so only when the window is really still open.
          if (lifetime.current?.signal.aborted === false && signInWindow.current?.isOpen?.()) {
            setLeftOpen(true);
            pin();
          }
          return;
        }
        throw failure;
      }
    } finally {
      if (authorization.current === pending) {
        authorization.current = null;
        setWaiting(false);
      }
    }
  }

  /** Plain card copy for a sign-in that stopped; never a raw server message. */
  function reportFailure(failure: unknown) {
    if (!lifetime.current || lifetime.current.signal.aborted) return;
    // Closing the sign-in window is the person's choice: say so and offer to
    // try again.
    if (failure instanceof ConnectPopupClosedError) {
      setSignInClosed(true);
      const left = controller.getSnapshot().attempt;
      if (left?.nextAction.type === "authorize")
        setLeftSignIn(
          organizationAppApproval(left.nextAction.url, left.nextAction.organizationApprovalUrl),
        );
    } else if (failure instanceof SignInBlocked) setError(t("connectWindowHost.allowPopups"));
    else setError(t("sessionIntegrationCapabilityCard.signInFailed"));
    pin();
  }

  /** Fresh setup from one tap: the sign-in window is reserved inside the tap. */
  function start() {
    if (busy || availability.kind !== "ready") return;
    clearMessages();
    let reserved: ReturnType<ConnectWindowHost["reserve"]>;
    try {
      reserved = windowHost.current.reserve();
    } catch {
      setError(t("connectWindowHost.allowPopups"));
      pin();
      return;
    }
    setBusy(true);
    let signingIn = false;
    void (async () => {
      // Repair a sign-in that lapsed, but don't silently pin a new sign-in
      // to a revoked account or transfer an old instance to another account.
      const existing = reconnectCandidate(
        (await client.listApiIntegrations(workspaceId)).integrations,
        definitionId,
      );
      const begun = await controller.begin({
        providerId: definitionId,
        ownership: "personal",
        returnUrl,
        // A browser popup ends on a page that closes itself instead of
        // loading this page a second time; a phone returns to the app.
        ...(windowHost.current.finishInPopup ? { finishInPopup: true as const } : {}),
        idempotencyKey: crypto.randomUUID(),
        ...(existing?.connectionId ? { reconnectAccountId: existing.connectionId } : {}),
        // A new account gets a fresh instance the server names after the
        // attempt, so connecting can never overwrite someone else's.
        ...(existing
          ? {
              installationTarget: {
                instanceKey: existing.instanceKey,
                displayName: existing.displayName,
                expectedInstanceVersion: existing.instanceVersion,
              },
            }
          : {}),
      });
      hints.remember(storageKey, begun.id);
      if (begun.nextAction.type !== "authorize") return;
      signingIn = true;
      await authorize(begun, reserved.navigation);
    })()
      .catch((failure) => {
        if (signingIn) reportFailure(failure);
        else if (lifetime.current && !lifetime.current.signal.aborted) {
          setError(t("sessionIntegrationCapabilityCard.couldNotStart"));
          pin();
        }
      })
      .finally(() => {
        reserved.close();
        setBusy(false);
      });
  }

  const current = messageStep === stepOf(attempt);
  const leftBehind = leftSignIn ?? unreturned;
  const approval =
    !leftBehind || waiting || busy || availability.kind !== "ready" || attempt?.error
      ? null
      : attempt?.nextAction.type === "authorize"
        ? (organizationAppApproval(
            attempt.nextAction.url,
            attempt.nextAction.organizationApprovalUrl,
          ) ?? leftBehind)
        : leftBehind;
  return {
    controller,
    attempt,
    availability,
    busy,
    waiting,
    signInWindowGone: waiting && windowGone,
    error: current ? error : null,
    signInClosed: current && signInClosed,
    notice: !current
      ? null
      : signInClosed
        ? t("connectSetup.signInWindowClosed")
        : leftOpen
          ? t("sessionIntegrationCapabilityCard.closeSignInWindow")
          : null,
    chatAccessFailed,
    notRequester,
    restartable: !!attempt && RESTARTABLE.has(attempt.state),
    organizationApproval: approval
      ? { reason: "unfinished", url: approval.approvalUrl, appId: approval.appId }
      : null,
    start,
    authorizeAttempt: (next: ConnectAttempt) =>
      authorize(next, windowHost.current.open()).catch(reportFailure),
    stopWaiting: () => {
      clearMessages();
      authorization.current?.abort(new SetupCancelled());
    },
    reopenSignIn: () => {
      const waitingOn = controller.getSnapshot().attempt;
      if (!authorization.current || waitingOn?.nextAction.type !== "authorize") return;
      // A window still open behind others comes forward; a second one would
      // only pile up, as the card can't close the first.
      const shown = signInWindow.current;
      if (shown?.isOpen?.()) {
        shown.focus?.();
        return;
      }
      authorization.current.abort(new SignInReopened());
      // Synchronously inside the tap, so the browser lets the window open.
      void authorize(waitingOn, windowHost.current.open()).catch(reportFailure);
    },
    reload: () => setReloads((value) => value + 1),
  };
}
