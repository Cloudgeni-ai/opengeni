// The renderer-neutral flow behind the OAuth MCP connect card: read the live
// catalog entry, sign in, enable it with the chosen account, add it to the
// chat and let the agent continue. The web card and the React Native card
// both draw it; no DOM here.
import {
  authorizeConnectAttempt,
  ConnectController,
  ConnectPopupClosedError,
  type ConnectAttempt,
  type ConnectNavigation,
  type ConnectOwnership,
} from "@opengeni/connect";
import type { ChatClient } from "@opengeni/sdk";
import {
  OpenGeniApiError,
  type CapabilityCatalogResponse,
  type CapabilityCatalogItem,
  type ChatSession,
  type ConnectionMetadata,
} from "@opengeni/sdk";
import type { OpenGeniBrowserClient as OpenGeniClient } from "@opengeni/sdk/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdminStepUpHandler } from "../admin-step-up";
import {
  connectionHealthAccountsQueryKey,
  readConnectionHealthAccounts,
  readWorkspaceCapabilities,
  workspaceCapabilitiesQueryKey,
} from "../app/lib/shared-catalog-reads";
import { ConnectCardMessage, type CardStepUp } from "../connect-card-message";
import { attemptHint, type ConnectWindowHost } from "../connect-window-host";
import { fetchSharedQuery, peekRetainedSharedQuery, useSharedQuery } from "../hooks/shared-query";
import { useConnect, type ConnectView } from "../hooks/use-connect";
import { matchingActiveMcpConnections } from "../mcp-connection-status";
import {
  ownLoginOffHere,
  turnOnOwnLoginHere,
} from "../app/components/capabilities/own-login-turned-on";
import { useOpenGeniText } from "../messages/runtime";
import {
  attachSessionCapability,
  continueAfterCapabilitySetup,
  sessionUsesCapability,
  settleFinishedCapabilityCard,
} from "../session-capability-policy";
import { workspaceHasNobodyToShareWith } from "../workspace-sharing";
import { ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE } from "@opengeni/contracts/managed-sign-in-methods";
import { organizationAppApproval, type OrganizationAppApproval } from "@opengeni/contracts/connect";
import { otherSignInHost } from "@opengeni/contracts/service-domains";
import { organizationApprovalFor, type OrganizationApproval } from "../connect-setup-model";
import { setupRefusalText, signInRefusalText } from "../connect-provider-refusal";

const GOOGLE_DRIVE_MCP_URL = "https://drivemcp.googleapis.com/mcp/v1";
/** Google's connectors only ever connect a person's own account; the API refuses sharing. */
const PERSONAL_ONLY_MCP_URLS = new Set([
  "https://gmailmcp.googleapis.com/mcp/v1",
  GOOGLE_DRIVE_MCP_URL,
  "https://calendarmcp.googleapis.com/mcp/v1",
]);
const RESTART_STATES = ["failed", "expired", "cancelled"];

/**
 * The person's own login a subject-scoped connector's card reconnects: their
 * one login for this endpoint, or none to connect a new one. A removed
 * (revoked) login is no account at all, as on the Connected accounts list, so
 * a removed duplicate never makes the choice ambiguous; only two logins that
 * still exist do.
 */
export function personalReconnectTarget(
  connections: readonly ConnectionMetadata[],
  mcpUrl: string,
): { ambiguous: true } | { ambiguous: false; connectionId: string | undefined } {
  const logins = connections.filter(
    (entry) =>
      entry.subjectId !== null &&
      entry.kind === "oauth2" &&
      entry.status !== "revoked" &&
      entry.metadata.mcpUrl === mcpUrl,
  );
  return logins.length > 1
    ? { ambiguous: true }
    : { ambiguous: false, connectionId: logins[0]?.id };
}

/**
 * The person's one own login for this endpoint, for a capability not yet set
 * up here: the card offers to use it here instead of signing in again (D-54).
 * Whether the login is already turned on here doesn't matter; using it turns
 * it on only when it is off. None when they have no such login, or more than
 * one (a sign-in then says which account).
 */
export function ownLoginToUseHere(
  accounts: readonly ConnectionMetadata[],
  mcpUrl: string | null | undefined,
): ConnectionMetadata | null {
  if (!mcpUrl) return null;
  const logins = accounts.filter(
    (entry) =>
      entry.subjectId !== null &&
      entry.kind === "oauth2" &&
      entry.status === "active" &&
      entry.metadata.mcpUrl === mcpUrl,
  );
  return logins.length === 1 ? logins[0]! : null;
}

function personalOnlyService(item: Pick<CapabilityCatalogItem, "mcpUrl" | "endpointUrl"> | null) {
  const url = item?.mcpUrl ?? item?.endpointUrl;
  return !!url && PERSONAL_ONLY_MCP_URLS.has(url);
}

/** The chat a connect card reads whether the connector is already used in, shared by its cards. */
export function connectCardSessionQueryKey(workspaceId: string, sessionId: string) {
  return ["connect-card-session", workspaceId, sessionId] as const;
}

/** What an OAuth MCP card shows for this viewer: their account, and whether this chat uses it. */
export type McpCardReading = {
  /** One usable account of theirs (or the shared one) is connected. */
  connected: boolean;
  /** Their own login it could use here instead of a sign-in. */
  ownLogin: ConnectionMetadata | null;
  /** Connected and already used in this chat: nothing left to do. */
  complete: boolean;
};

/**
 * The card's state from the catalog entry, the viewer's account inventory
 * (`loadConnectionHealthAccounts`: this workspace's shared accounts and their
 * own from every workspace, lapsed ones included) and the chat. Null while
 * something it depends on is unknown: the card then offers no action yet.
 *
 * `session` is null without a chat, undefined while the chat is unknown.
 */
export function mcpCardReading(
  resolved: CapabilityCatalogItem,
  accounts: readonly ConnectionMetadata[] | null,
  session: ChatSession | null | undefined,
  reconnectConnectionId: string | undefined,
): McpCardReading | null {
  let connected = false;
  let ownLogin: ConnectionMetadata | null = null;
  if (resolved.enabled && resolved.connectionRef) {
    if (!accounts) return null;
    const matches = matchingActiveMcpConnections(resolved, [...accounts]);
    const usableHere = matches.filter((entry) => !ownLoginOffHere(entry));
    // Asked to reconnect one account: another working account does not
    // finish that, only this one working again does.
    connected = reconnectConnectionId
      ? usableHere.some((entry) => entry.id === reconnectConnectionId)
      : usableHere.length === 1;
    if (usableHere.length === 0) ownLogin = matches.find(ownLoginOffHere) ?? null;
  } else if (
    !resolved.enabled &&
    !reconnectConnectionId &&
    // A shared account it was set up with before stays its account: turning
    // it on again connects that, not someone's own login.
    (!resolved.connectionRef || resolved.connectionRef.subjectScope === "subject")
  ) {
    // Not set up here yet, but the person may already have their own login
    // for it, turned on here or not. Only an offer: without the inventory the
    // card signs in as usual.
    ownLogin = ownLoginToUseHere(accounts ?? [], resolved.mcpUrl ?? resolved.endpointUrl);
  }
  if (connected && session === undefined) return null;
  // Already used in this chat: read from the session the way adding it
  // does, so a reload shows the same finished card.
  const complete = connected && !!session && sessionUsesCapability(session, resolved);
  return { connected, ownLogin, complete };
}

/** Retained reads older than this never draw a finished card before its own check. */
const REMEMBERED_READ_MAX_AGE_MS = 60_000;

/**
 * A finished card from reads this client retains (another card, the chat's
 * own reads, or a chat opened before), for the first paint. Only a
 * finished reading is drawn before this card's own check: an action is never
 * offered from remembered reads.
 */
function rememberedFinishedReading(
  client: object,
  workspaceId: string,
  sessionId: string | undefined,
  capabilityId: string,
  reconnectConnectionId: string | undefined,
): { item: CapabilityCatalogItem; reading: McpCardReading } | null {
  // A reconnect card exists because the account was seen lapsing: it never
  // draws "Connected" from reads taken before that.
  if (!sessionId || reconnectConnectionId) return null;
  const recent = <T>(snapshot: { data: T | null; updatedAt: number | null } | null) =>
    snapshot?.updatedAt != null && Date.now() - snapshot.updatedAt < REMEMBERED_READ_MAX_AGE_MS
      ? snapshot.data
      : null;
  const catalog = recent(
    peekRetainedSharedQuery<CapabilityCatalogResponse>(
      client,
      workspaceCapabilitiesQueryKey(workspaceId),
    ),
  );
  const item = catalog?.items.find((entry) => entry.id === capabilityId);
  if (!item || item.kind !== "mcp" || item.authKind !== "oauth2") return null;
  const accounts = recent(
    peekRetainedSharedQuery<ConnectionMetadata[]>(
      client,
      connectionHealthAccountsQueryKey(workspaceId),
    ),
  );
  const session =
    recent(
      peekRetainedSharedQuery<ChatSession>(
        client,
        connectCardSessionQueryKey(workspaceId, sessionId),
      ),
    ) ?? undefined;
  const reading = mcpCardReading(item, accounts, session, reconnectConnectionId);
  return reading?.complete ? { item, reading } : null;
}

/** Where an attempt signs a person in, when that is another site than its server's. */
export function attemptSignInHost(
  attempt: Pick<ConnectAttempt, "account" | "nextAction"> | null,
  serverUrl: string | null | undefined,
): string | null {
  if (!serverUrl || attempt?.nextAction.type !== "authorize" || attempt.account) return null;
  return otherSignInHost(serverUrl, attempt.nextAction.url);
}

/** The OAuth MCP connect card, as a renderer draws it. */
export type McpCapabilityConnect = {
  controller: ConnectController;
  view: ConnectView;
  /** The live catalog entry, once read. */
  item: CapabilityCatalogItem | null;
  /**
   * The card knows this viewer's state. Until then it offers no action
   * (never a Connect or Reconnect for an account that may be connected).
   */
  settled: boolean;
  /**
   * The first check couldn't read this person's state (a network or server
   * failure): the closed card says so and offers `recheck`, never an action
   * that may not be needed. Cleared once the reads succeed.
   */
  checkFailed: boolean;
  /** Read the card's state again without opening setup. */
  recheck: () => Promise<void>;
  personalOnly: boolean;
  expanded: boolean;
  complete: boolean;
  /** An account is connected; the capability still has to be added here. */
  connected: boolean;
  /**
   * Your own login the card offers to use here instead of a sign-in (D-54):
   * one that is off in this workspace, or your one login for a capability
   * not set up here yet (on here or not). Offered while the card would
   * connect your own account, which it starts with when you have such a
   * login; choosing a connection for everyone instead withdraws it. The card
   * asks once whether to use it.
   */
  offHere: ConnectionMetadata | null;
  /**
   * The account a reconnect card signs in to again, once known: the person may
   * have several, so the card names it.
   */
  reconnectAccount: ConnectionMetadata | null;
  waiting: boolean;
  reconciling: boolean;
  busy: boolean;
  /** A plain line for the person when a step failed, or null. Never a raw server message. */
  error: string | null;
  /** "Sign-in window closed…" or "Sign-in was cancelled…", or null. */
  notice: string | null;
  ownership: ConnectOwnership;
  setOwnership: (ownership: ConnectOwnership) => void;
  /** The sign-in button says "Try signing in again" rather than continuing. */
  retrySignIn: boolean;
  /**
   * Setup stopped because a new connection's sign-in page is on another site
   * than the service's server: its host, to show as the step whose button is
   * `signIn`. Null otherwise.
   */
  signInHost: string | null;
  /**
   * The person's organization must, or may have to, approve the app first:
   * the provider said so, declined (how leaving its "needs admin approval"
   * page comes back), or the person gave up on its sign-in page.
   */
  approval: OrganizationApproval | null;
  /**
   * Turning it on waits for the person to confirm it's them with a passkey.
   * `opened`: the host's step-up went elsewhere (a page it opened) without
   * confirming here, so the next action is Try again.
   */
  stepUp: (CardStepUp & { opened: boolean }) | null;
  /** Confirm with the host's step-up, then turn it on again; or Try again. */
  confirmStepUp: () => void;
  open: () => void;
  /**
   * Open the setup and start the sign-in at once: for reconnecting one exact
   * account, which leaves nothing to choose first.
   */
  reconnect: () => void;
  signIn: () => void;
  addHere: () => void;
  /**
   * Use `offHere` here: set the capability up for each person's own account
   * when it isn't yet, turn the login on in this workspace when it is off,
   * then add it here like `addHere`.
   */
  useHere: () => void;
  close: () => void;
  stopWaiting: () => void;
};

export type McpCapabilityConnectInput = {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  /** Omit for connection management: no session tool selection is written. */
  sessionId?: string | undefined;
  capabilityId: string;
  /** Exact host route the provider returns to after sign-in. */
  returnUrl: string;
  /** Where the provider's sign-in opens. */
  windows: ConnectWindowHost;
  onConfigured?: (() => void | Promise<void>) | undefined;
  /** The card opens straight into setup (a dialog), loading and recovering at once. */
  dialogOnly?: boolean | undefined;
  onClose?: (() => void) | undefined;
  /**
   * Offer only a personal connection: the provider only ever connects
   * someone's own account, or the person may only connect their own account.
   */
  personalOnly?: boolean | undefined;
  /**
   * The account the agent asked to reconnect: a connection of this person's
   * that stopped working. When it is theirs to reconnect here, the card signs
   * in again to that same connection instead of adding a new one.
   */
  reconnectConnectionId?: string | undefined;
  /**
   * The chat card this is (its timeline item id): a card that finds setup
   * already done settles its own wait once, apart from earlier cards for the
   * same capability in the chat.
   */
  cardId?: string | undefined;
  /**
   * How the host lets the person confirm it's them with a passkey when turning
   * the capability on asks for it. Without one, the card says what to do.
   */
  adminStepUp?: AdminStepUpHandler | undefined;
};

/**
 * The OAuth MCP connect flow. Identity and endpoint come from the live
 * catalog, never from model-authored recommendation text. Mount it once per
 * client, workspace, session and capability.
 */
export function useMcpCapabilityConnect({
  client,
  workspaceId,
  sessionId,
  capabilityId,
  returnUrl,
  windows,
  onConfigured,
  dialogOnly = false,
  onClose,
  personalOnly: configuredPersonalOnly = false,
  reconnectConnectionId,
  cardId,
  adminStepUp,
}: McpCapabilityConnectInput): McpCapabilityConnect {
  const t = useOpenGeniText();
  const [controller] = useState(
    () => new ConnectController(client.connectTransport(), workspaceId),
  );
  const view = useConnect(controller);
  // Every card in a chat (and the chat's own catalog and account reads) shares
  // one read per resource in the client's shared reads: a chat with several
  // cards sends no request per card, and a card that mounts again draws from
  // what is already held while it checks.
  const loadCatalog = useMemo(
    () => readWorkspaceCapabilities(client, workspaceId),
    [client, workspaceId],
  );
  const loadAccounts = useMemo(
    () => readConnectionHealthAccounts(client, workspaceId),
    [client, workspaceId],
  );
  // Fresh: never joins an SDK request that started before this card's action.
  const loadSession = useCallback(
    async () => await client.getSession(workspaceId, sessionId!, { fresh: true }),
    [client, workspaceId, sessionId],
  );
  const catalogRead = useSharedQuery(
    client,
    workspaceCapabilitiesQueryKey(workspaceId),
    loadCatalog,
  );
  const accountsRead = useSharedQuery(
    client,
    connectionHealthAccountsQueryKey(workspaceId),
    loadAccounts,
  );
  const sessionRead = useSharedQuery(
    client,
    connectCardSessionQueryKey(workspaceId, sessionId ?? ""),
    loadSession,
    { enabled: Boolean(sessionId) },
  );
  const [remembered] = useState(() =>
    dialogOnly
      ? null
      : rememberedFinishedReading(
          client,
          workspaceId,
          sessionId,
          capabilityId,
          reconnectConnectionId,
        ),
  );
  const [item, setItem] = useState<CapabilityCatalogItem | null>(remembered?.item ?? null);
  const [settled, setSettled] = useState(remembered !== null);
  const [checkFailed, setCheckFailed] = useState(false);
  // Nobody else is in this workspace: there is no one to share with, so the
  // card connects the person's own account without asking.
  const [alone, setAlone] = useState(false);
  const personalOnly = configuredPersonalOnly || personalOnlyService(item) || alone;
  const [expanded, setExpanded] = useState(dialogOnly);
  const [complete, setComplete] = useState(remembered?.reading.complete ?? false);
  const [connected, setConnected] = useState(remembered?.reading.connected ?? false);
  const [ownLogin, setOwnLogin] = useState<ConnectionMetadata | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState<(CardStepUp & { opened: boolean }) | null>(null);
  const [retryFresh, setRetryFresh] = useState(false);
  // Setup stopped to show where the sign-in is; the next `signIn` opens it.
  const [askedHost, setAskedHost] = useState<string | null>(null);
  const shownHost = useRef<string | null>(null);
  // A sign-in the person left (closed its window or stopped waiting): its
  // page may have said an administrator has to approve the app.
  const [leftSignIn, setLeftSignIn] = useState<OrganizationAppApproval | null>(null);
  const [ownership, setOwnership] = useState<ConnectOwnership>(
    personalOnly ? "personal" : "workspace",
  );
  // Offered only while the card would connect the person's own account: a
  // shared connection is not theirs to replace with their login.
  const offHere = ownership === "personal" ? ownLogin : null;
  const reconnectAccount =
    (reconnectConnectionId
      ? accountsRead.data?.find((entry) => entry.id === reconnectConnectionId)
      : undefined) ?? null;
  const lifetime = useRef<AbortController | null>(null);
  const authorization = useRef<AbortController | null>(null);
  const operation = useRef<AbortController | null>(null);
  const reservedPopup = useRef<(() => void) | null>(null);
  const steppingUp = useRef(false);
  // The host's step-up already ran once. If turning on is still refused (its
  // confirmation didn't reach this session), the card says so plainly and
  // offers Try again instead of opening the step-up again and again.
  const steppedUp = useRef(false);
  // When this card last changed its own state by an action: shared reads that
  // finished before then never overwrite what the action just showed. A read
  // still in flight from before an action can't finish after it with old data:
  // the action's own fresh read replaces it (see shared-query's readInto).
  const actedAt = useRef(0);
  // When the card's last check failed: shared reads that finish after it
  // recheck the card (through `load`), so it recovers without a click.
  const failedAt = useRef(0);
  // Mirrors `checkFailed` so a successful `load` clears it without a render.
  const checkFailedRef = useRef(false);
  // Whether a check ever succeeded: until one does, a failed read anywhere
  // (the mount check, or setup that opened at once) leaves the closed card
  // on "couldn't check", never on Connect.
  const checkedOnce = useRef(remembered !== null);
  // This mount already asked the server to settle a wait its card found done.
  const startKey = useRef(crypto.randomUUID());
  const advanceKey = useRef(crypto.randomUUID());
  const startInput = useRef<string | null>(null);
  const windowHost = useRef(windows);
  windowHost.current = windows;
  const hints = windows.hints ?? attemptHint;
  const storageKey = sessionId
    ? `opengeni:session-connect:${workspaceId}:${sessionId}:${capabilityId}`
    : `opengeni:workspace-connect:${workspaceId}:${capabilityId}`;
  const current = () => !!lifetime.current && !lifetime.current.signal.aborted;

  // A cancelled, failed or expired attempt has nothing left to pick up after a
  // reload or app restart; forget it so the next setup starts fresh.
  const attemptState = view.attempt?.state;
  useEffect(() => {
    if (attemptState && RESTART_STATES.includes(attemptState)) hints.forget(storageKey);
  }, [attemptState, hints, storageKey]);

  /**
   * Read the card's state. The first read on mount takes the shared reads in
   * flight or a few seconds old; every read after an action reads afresh and
   * updates the shared reads, which the other settled cards follow.
   */
  async function load(
    active: () => boolean = current,
    options: { fresh?: boolean; mount?: boolean } = {},
  ) {
    const invocation = lifetime.current;
    const fresh = options.fresh ?? true;
    const [catalog, accounts, session] = await Promise.all([
      fetchSharedQuery(client, workspaceCapabilitiesQueryKey(workspaceId), loadCatalog, { fresh }),
      // Only needed for an account; its failure is decided below.
      fetchSharedQuery(client, connectionHealthAccountsQueryKey(workspaceId), loadAccounts, {
        fresh,
        // A reconnect card exists because an account just stopped working:
        // never take a finished earlier read as its answer. A read already
        // in flight is still shared, so several such cards make one request.
        staleTimeMs: reconnectConnectionId ? 0 : undefined,
      }).catch((failure: unknown) => ({ failure })),
      sessionId
        ? fetchSharedQuery(
            client,
            connectCardSessionQueryKey(workspaceId, sessionId),
            // After an action, never join a chat read that started before it.
            fresh
              ? async () => await client.getSession(workspaceId, sessionId, { fresh })
              : loadSession,
            { fresh },
          )
        : Promise.resolve(null),
    ]);
    if (!invocation || invocation.signal.aborted || lifetime.current !== invocation || !active())
      return null;
    let resolved = catalog.items.find((entry) => entry.id === capabilityId);
    // Custom catalog entries may not declare authentication. Discover it from
    // the live catalog's endpoint, never from recommendation/host copy.
    if (resolved?.kind === "mcp" && !resolved.enabled && !resolved.authKind) {
      const endpoint = resolved.mcpUrl ?? resolved.endpointUrl;
      if (endpoint) {
        const inspected = await client.inspectMcpAuthentication(workspaceId, endpoint);
        if (invocation.signal.aborted || lifetime.current !== invocation || !active()) return null;
        if (inspected.kind === "oauth2") resolved = { ...resolved, authKind: "oauth2" };
        else if (inspected.kind === "unknown")
          // The server's own explanation is for operators; the card says it plainly.
          throw new ConnectCardMessage(t("sessionMcpCapabilityCard.couldNotDetermineHowTo"));
      }
    }
    if (!resolved || resolved.kind !== "mcp" || resolved.authKind !== "oauth2")
      throw new ConnectCardMessage(t("sessionMcpCapabilityCard.thisRecommendationIsNotAn"));
    const inventory = Array.isArray(accounts) ? accounts : null;
    // A connected connector's state needs the accounts; without them the
    // card says it couldn't load rather than guessing either way.
    if (!inventory && resolved.enabled && resolved.connectionRef)
      throw (accounts as { failure: unknown }).failure;
    // Only a choice the card would otherwise ask about needs the workspace's people.
    const nobodyToShareWith =
      !resolved.connectionRef && !personalOnly && !personalOnlyService(resolved)
        ? await workspaceHasNobodyToShareWith(client, workspaceId)
        : false;
    if (invocation.signal.aborted || lifetime.current !== invocation || !active()) return null;
    setItem(resolved);
    if (nobodyToShareWith) setAlone(true);
    if (resolved.connectionRef)
      setOwnership(resolved.connectionRef.subjectScope === "subject" ? "personal" : "workspace");
    else if (
      !item &&
      (personalOnly ||
        nobodyToShareWith ||
        personalOnlyService(resolved) ||
        resolved.metadata?.defaultConnectionOwnership === "personal")
    )
      setOwnership("personal");
    const reading = mcpCardReading(resolved, inventory, session, reconnectConnectionId)!;
    // Your own login is offered first, as yours, without asking who can use
    // it; connecting one for everyone stays a choice.
    if (reading.ownLogin && !resolved.enabled && !item && !resolved.connectionRef)
      setOwnership("personal");
    setConnected(reading.connected);
    setOwnLogin(reading.ownLogin);
    setComplete(reading.complete);
    setSettled(true);
    checkedOnce.current = true;
    // Done before this card did anything, yet the chat still waits on a
    // connection card: setup finished where no card saw it (another window or
    // device, or after the card was closed). Settle that wait once, as
    // finishing setup here would have; the server checks it is this card's.
    if (
      options.mount &&
      reading.complete &&
      sessionId &&
      session?.awaitingConnectionSince &&
      invocation
    )
      settleFinishedCapabilityCard(
        client,
        workspaceId,
        sessionId,
        // A reconnect card is the account's: its wait is found by the account.
        reconnectConnectionId
          ? { connectionId: reconnectConnectionId }
          : { capabilityId: resolved.id },
        `${cardId ?? ""}\u0000${session.awaitingConnectionSince}`,
        invocation.signal,
      );
    if (checkFailedRef.current) {
      checkFailedRef.current = false;
      setCheckFailed(false);
      setError(null);
    }
    return resolved;
  }

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    // Mount reads are scoped to this effect, not to the user-action lock.
    // Strict Mode may cancel the first mount while its promise is still in
    // flight; that must not suppress the replacement mount's initialization.
    if (dialogOnly) setBusy(true);
    void (async () => {
      await load(current, { fresh: false, mount: true });
      if (abort.signal.aborted || !dialogOnly) return;
      await recoverSavedAttempt();
    })()
      .catch((failure) => {
        if (abort.signal.aborted) return;
        // A card that couldn't check says so; it never waits forever.
        setSettled(true);
        // A definitive answer (not an OAuth server, unknown sign-in) stays
        // the card's error; a failed read is only "couldn't check".
        if (!(failure instanceof ConnectCardMessage) && !checkedOnce.current) markCheckFailed();
        // An action that already finished owns the card's error; a card that
        // already showed a checked state keeps following the shared reads.
        if (
          actedAt.current === 0 &&
          (failure instanceof ConnectCardMessage || !checkedOnce.current)
        ) {
          setError(
            failure instanceof ConnectCardMessage
              ? failure.message
              : t("sessionMcpCapabilityCard.couldnTLoadConnectionDetails"),
          );
        }
      })
      .finally(() => {
        if (!abort.signal.aborted && dialogOnly) setBusy(false);
      });
    return () => {
      abort.abort();
    };
    // The flow is mounted once per client/workspace/session/capability.
    // These reads initialize that scope; rerunning on action closures would
    // cancel initialization whenever its own state updates render the card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, sessionId, capabilityId, dialogOnly, t]);

  // A settled card follows the shared reads: another card connecting, a
  // revoke seen by the chat, or a background re-read updates it in place.
  // Never during setup, and never from a read older than this card's own
  // last action.
  useEffect(() => {
    if (!sessionId || !settled) return;
    // Live setup is open, running or waiting; a finished sign-in is not.
    if (dialogOnly || expanded || busy || waiting || reconciling) return;
    if (operation.current) return;
    const stamps = [accountsRead.updatedAt, sessionRead.updatedAt];
    // A card whose check failed rechecks once a shared read succeeds after
    // the failure; `load` applies the same first-read defaults as on mount.
    if (checkFailed) {
      const since = [catalogRead.updatedAt, ...stamps];
      if (!since.some((stamp) => stamp !== null && stamp > failedAt.current)) return;
      void recheck({ fresh: false });
      return;
    }
    // Any other error is the card's answer until the person acts.
    if (error) return;
    if (stamps.some((stamp) => stamp === null || stamp < actedAt.current)) return;
    const latest = catalogRead.data?.items.find((entry) => entry.id === capabilityId);
    // Keep an authentication kind this card discovered from the server.
    const resolved = latest
      ? { ...latest, authKind: latest.authKind ?? item?.authKind ?? null }
      : item;
    if (!resolved || resolved.kind !== "mcp" || resolved.authKind !== "oauth2") return;
    const reading = mcpCardReading(
      resolved,
      Array.isArray(accountsRead.data) ? accountsRead.data : null,
      sessionRead.data ?? undefined,
      reconnectConnectionId,
    );
    if (!reading) return;
    setItem(resolved);
    setConnected(reading.connected);
    setOwnLogin(reading.ownLogin);
    setComplete(reading.complete);
    // Re-run when the reads change and when a guard lifts, so an update that
    // arrived during setup still lands after it; `actedAt` keeps reads older
    // than this card's own action from undoing it. `item` is written here and
    // is not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    catalogRead.data,
    accountsRead.data,
    sessionRead.data,
    settled,
    error,
    checkFailed,
    expanded,
    busy,
    waiting,
    reconciling,
  ]);

  async function run(action: (active: () => boolean) => Promise<void>) {
    if (operation.current || !current()) return;
    const pending = new AbortController();
    operation.current = pending;
    const active = () => current() && operation.current === pending && !pending.signal.aborted;
    setBusy(true);
    setError(null);
    setNotice(null);
    setStepUp(null);
    setRetryFresh(false);
    setLeftSignIn(null);
    try {
      await action(active);
    } catch (failure) {
      if (active()) {
        if (failure instanceof ConnectPopupClosedError) {
          setNotice(t("connectSetup.signInWindowClosed"));
          const left = controller.getSnapshot().attempt;
          if (left?.nextAction.type === "authorize")
            setLeftSignIn(
              organizationAppApproval(left.nextAction.url, left.nextAction.organizationApprovalUrl),
            );
        } else {
          setError(
            // This flow's own steps explain themselves; a server or network
            // failure gets the card's plain line instead of its raw text,
            // unless the service refused setup and said why.
            failure instanceof ConnectCardMessage
              ? failure.message
              : (setupRefusalText(t, failure) ??
                  t("sessionMcpCapabilityCard.connectionSetupCouldNotFinish")),
          );
          if (failure instanceof ConnectCardMessage && failure.stepUp)
            setStepUp({
              ...failure.stepUp,
              hostAction: failure.stepUp.hostAction ?? false,
              opened: false,
            });
        }
      }
    } finally {
      actedAt.current = Date.now();
      if (operation.current === pending) {
        operation.current = null;
        if (current()) setBusy(false);
      }
    }
  }

  async function reconcile(attempt: ConnectAttempt, active: () => boolean = current) {
    if (!active()) return;
    if (attempt.state !== "complete" || !attempt.account || !attempt.credentialsCommitted) return;
    const resolved = await load(active);
    if (!resolved || !active()) return;
    let connection = (await client.listConnections(workspaceId)).find(
      (entry) => entry.id === attempt.account!.id,
    );
    if (!active()) return;
    // Signing in with your own login already added in another workspace
    // reuses that login (D-54): it is listed with your accounts, not with
    // this workspace's connections.
    if (!connection && attempt.ownership === "personal") {
      connection = (await client.listOwnConnectionAccounts(workspaceId)).find(
        (entry) => entry.id === attempt.account!.id,
      );
      if (!active()) return;
    }
    if (
      !connection ||
      connection.status !== "active" ||
      connection.kind !== "oauth2" ||
      connection.metadata.mcpUrl !== (resolved.mcpUrl ?? resolved.endpointUrl) ||
      (connection.subjectId !== null) !== (attempt.ownership === "personal")
    )
      throw new ConnectCardMessage(t("sessionMcpCapabilityCard.theAuthorizedAccountDoesNot"));
    const previous = resolved.connectionRef;
    if (
      resolved.enabled &&
      previous?.subjectScope !== "subject" &&
      previous?.connectionId &&
      previous.connectionId !== connection.id
    )
      throw new ConnectCardMessage(t("sessionMcpCapabilityCard.thisIntegrationSSelectedAccount"));
    // The server turns a reused login on where it was connected, best
    // effort; signing in here is the person's choice to use it here.
    if (ownLoginOffHere(connection)) {
      await turnOnOwnLoginHere(client, workspaceId, connection);
      if (!active()) return;
    }
    // Enabling is a workspace installation change. When the capability is
    // already enabled with exactly this binding (each person's own account,
    // or this shared account), connecting an account needs no installation
    // change, and no permission to make one.
    const alreadyBound =
      resolved.enabled &&
      previous?.providerDomain === connection.providerDomain &&
      (attempt.ownership === "personal"
        ? previous.subjectScope === "subject"
        : previous.subjectScope !== "subject" && previous.connectionId === connection.id);
    if (!alreadyBound) {
      await enableWith(resolved, connection, attempt.ownership);
      if (!active()) return;
    }
    const enabled = await load(active);
    if (enabled && active()) {
      await finishConnection(enabled, active);
    }
    if (!active()) return;
    hints.forget(storageKey);
  }

  /** Turn the capability on here with this account: each person's own, or this shared one. */
  async function enableWith(
    resolved: CapabilityCatalogItem,
    connection: ConnectionMetadata,
    accountOwnership: ConnectOwnership,
  ) {
    try {
      await client.enableCapability(workspaceId, capabilityId, {
        connectionRef:
          accountOwnership === "personal"
            ? {
                providerDomain: connection.providerDomain,
                kind: "oauth2",
                subjectScope: "subject",
              }
            : {
                providerDomain: connection.providerDomain,
                kind: "oauth2",
                subjectScope: "workspace",
                connectionId: connection.id,
              },
      });
    } catch (failure) {
      // An admin who hasn't confirmed it's them with a passkey is asked to;
      // the account is connected and turning it on works once they do.
      if (
        failure instanceof OpenGeniApiError &&
        failure.status === 403 &&
        failure.details?.code === ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE
      ) {
        const registered = failure.details.passkeyRegistered !== false;
        // With a host step-up the card offers it as the next action.
        const hostAction = Boolean(adminStepUp) && !steppedUp.current;
        throw new ConnectCardMessage(
          t(
            hostAction
              ? registered
                ? "sessionMcpCapabilityCard.confirmWithPasskeyToTurnOnHere"
                : "sessionMcpCapabilityCard.addAPasskeyToTurnOnHere"
              : registered
                ? "sessionMcpCapabilityCard.confirmWithPasskeyToTurnOn"
                : "sessionMcpCapabilityCard.addAPasskeyToTurnOn",
            { name: resolved.name },
          ),
          { stepUp: { passkeyRegistered: registered, hostAction } },
        );
      }
      // The account is connected, but turning the integration on here is an
      // admin's step. Say so: the account is used once an admin turns it on.
      if (failure instanceof OpenGeniApiError && failure.status === 403)
        throw new ConnectCardMessage(
          t("sessionMcpCapabilityCard.onlyAnAdminCanTurnOn", { name: resolved.name }),
        );
      throw failure;
    }
  }

  /** Turn it on again with the connected account: after a step-up, or Try again. */
  function retryTurnOn() {
    // Using your own login here retries that, not a sign-in.
    if (offHere) {
      void useHere();
      return;
    }
    void run(async (active) => {
      const attempt = controller.getSnapshot().attempt;
      if (attempt?.state === "complete") await reconcile(attempt, active);
      else await recoverSavedAttempt(active);
    });
  }

  async function confirmStepUp() {
    const asked = stepUp;
    if (!asked || operation.current || steppingUp.current) return;
    if (asked.opened || !asked.hostAction || !adminStepUp) {
      retryTurnOn();
      return;
    }
    let confirmed = false;
    steppingUp.current = true;
    steppedUp.current = true;
    try {
      confirmed = await adminStepUp({ passkeyRegistered: asked.passkeyRegistered });
    } catch {
      confirmed = false;
    } finally {
      steppingUp.current = false;
    }
    if (!current()) return;
    if (confirmed) retryTurnOn();
    else setStepUp({ ...asked, opened: true });
  }

  function markCheckFailed() {
    failedAt.current = Date.now();
    checkFailedRef.current = true;
    setCheckFailed(true);
  }

  /**
   * Check again after a failed check. Its own errors stay a check's errors:
   * a failed read is "couldn't load", a definitive answer ends the retrying.
   */
  async function recheck(options: { fresh?: boolean } = {}) {
    if (operation.current || !current()) return;
    const pending = new AbortController();
    operation.current = pending;
    const active = () => current() && operation.current === pending && !pending.signal.aborted;
    setBusy(true);
    try {
      await load(active, options);
    } catch (failure) {
      if (active()) {
        if (failure instanceof ConnectCardMessage) {
          checkFailedRef.current = false;
          setCheckFailed(false);
          setError(failure.message);
        } else {
          markCheckFailed();
          setError(t("sessionMcpCapabilityCard.couldnTLoadConnectionDetails"));
        }
      }
    } finally {
      if (operation.current === pending) {
        operation.current = null;
        if (current()) setBusy(false);
      }
    }
  }

  async function open() {
    setExpanded(true);
    await run(async (active) => {
      try {
        await load(active);
      } catch (failure) {
        if (active() && !(failure instanceof ConnectCardMessage) && !checkedOnce.current)
          markCheckFailed();
        throw failure;
      }
      if (!active()) return;
      await recoverSavedAttempt(active);
    });
  }

  async function recoverSavedAttempt(active: () => boolean = current) {
    const saved = hints.read(storageKey);
    if (saved) {
      const attempt = await controller.recover(saved);
      if (!active()) return;
      if (RESTART_STATES.includes(attempt.state)) setRetryFresh(true);
      if (attempt.state === "complete") setReconciling(true);
      try {
        await reconcile(attempt, active);
      } finally {
        if (active()) setReconciling(false);
      }
    }
  }

  function reserveWindow() {
    let reserved: ReturnType<ConnectWindowHost["reserve"]>;
    try {
      reserved = windowHost.current.reserve();
    } catch {
      // The browser refused the sign-in window (usually a pop-up blocker);
      // its own error text is technical and untranslated.
      throw new ConnectCardMessage(t("connectWindowHost.allowPopups"));
    }
    reservedPopup.current = reserved.close;
    return reserved;
  }

  function releaseWindow(reserved: ReturnType<ConnectWindowHost["reserve"]>) {
    if (reservedPopup.current === reserved.close) reservedPopup.current = null;
    reserved.close();
  }

  async function begin(fresh = false, onlyIfLapsed = false) {
    await run(async (active) => {
      if (fresh || (view.attempt && RESTART_STATES.includes(view.attempt.state))) {
        startKey.current = crypto.randomUUID();
        advanceKey.current = crypto.randomUUID();
      }
      const reserved = reserveWindow();
      try {
        const resolved = await load(active);
        if (!resolved || !active()) return;
        const mcpUrl = resolved.mcpUrl ?? resolved.endpointUrl;
        if (!mcpUrl)
          throw new ConnectCardMessage(t("sessionMcpCapabilityCard.theCurrentCatalogHasNo"));
        // The agent asked to reconnect one exact account that stopped working.
        // Only a connection this person can see here, for this same endpoint,
        // is reconnected; anything else connects as before (a teammate viewing
        // the card connects their own account).
        const saved = reconnectConnectionId
          ? (await client.listConnections(workspaceId)).find(
              (entry) => entry.id === reconnectConnectionId,
            )
          : undefined;
        if (!active()) return;
        if (onlyIfLapsed && saved?.status === "active") {
          // Reconnected somewhere else meanwhile: `load` already shows it connected.
          await recoverSavedAttempt(active);
          return;
        }
        const lapsed =
          saved &&
          saved.kind === "oauth2" &&
          saved.status !== "active" &&
          (typeof saved.metadata.mcpUrl !== "string" || saved.metadata.mcpUrl === mcpUrl)
            ? saved
            : undefined;
        const beginOwnership: ConnectOwnership = lapsed
          ? lapsed.subjectId === null
            ? "workspace"
            : "personal"
          : ownership;
        if (beginOwnership !== ownership) setOwnership(beginOwnership);
        if (
          resolved.connectionRef &&
          beginOwnership !==
            (resolved.connectionRef.subjectScope === "subject" ? "personal" : "workspace")
        )
          throw new ConnectCardMessage(
            t("sessionMcpCapabilityCard.theConnectionOwnershipChangedReview"),
          );
        // Never silently replace an already selected account. Reauthorization
        // stays on its exact native connection ID.
        let reconnectAccountId = lapsed?.id ?? resolved.connectionRef?.connectionId ?? undefined;
        if (!lapsed && resolved.connectionRef?.subjectScope === "subject") {
          const target = personalReconnectTarget(await client.listConnections(workspaceId), mcpUrl);
          if (!active()) return;
          if (target.ambiguous)
            throw new ConnectCardMessage(t("sessionMcpCapabilityCard.moreThanOnePersonalAccount"));
          reconnectAccountId = target.connectionId;
        }
        // A closed request can still have reached the server. Keep its key for
        // an exact replay, but never reuse it when ownership or another input
        // changes while the user reopens setup.
        const input = JSON.stringify({
          ownership: beginOwnership,
          returnUrl,
          reconnectAccountId,
          mcpUrl,
        });
        if (startInput.current !== null && startInput.current !== input) {
          startKey.current = crypto.randomUUID();
          advanceKey.current = crypto.randomUUID();
        }
        startInput.current = input;
        let attempt = await controller.begin({
          providerId: mcpUrl === GOOGLE_DRIVE_MCP_URL ? "google-drive" : "mcp-oauth",
          ownership: beginOwnership,
          returnUrl,
          // A browser popup ends on a page that closes itself instead of
          // loading this page a second time; a phone returns to the app.
          ...(windowHost.current.finishInPopup ? { finishInPopup: true as const } : {}),
          idempotencyKey: startKey.current,
          ...(reconnectAccountId ? { reconnectAccountId } : {}),
        });
        if (!active()) return;
        hints.remember(storageKey, attempt.id);
        if (attempt.state === "credential_input")
          attempt = await controller.advance(
            {
              type: "credentials",
              values: mcpUrl === GOOGLE_DRIVE_MCP_URL ? {} : { mcpUrl },
            },
            advanceKey.current,
          );
        if (!active()) return;
        if (attempt.nextAction.type === "authorize") {
          const host = reconnectAccountId ? null : attemptSignInHost(attempt, mcpUrl);
          if (host && host !== shownHost.current) {
            setAskedHost(host);
            return;
          }
          await performAuthorization(attempt, reserved.navigation, active);
        } else await reconcile(attempt, active);
      } finally {
        releaseWindow(reserved);
      }
    });
  }

  async function performAuthorization(
    attempt: ConnectAttempt,
    navigation: ConnectNavigation,
    active: () => boolean,
  ) {
    if (!active()) return;
    const pending = new AbortController();
    authorization.current = pending;
    const abortOnUnmount = () => pending.abort(lifetime.current?.signal.reason);
    lifetime.current!.signal.addEventListener("abort", abortOnUnmount, { once: true });
    setWaiting(true);
    try {
      const result = await authorizeConnectAttempt(controller.transport, attempt, navigation, {
        mode: "popup",
        signal: pending.signal,
      });
      if (!active() || !result) return;
      // The controller's view only learns the finished attempt (and the
      // provider's error, which carries any admin approval link) through recover.
      const finished = (await controller.recover(result.id).catch(() => null)) ?? result;
      if (!active()) return;
      setWaiting(false);
      setReconciling(true);
      await reconcile(result, active);
      if (!active()) return;
      if (finished.state !== "complete" && organizationApprovalFor(finished)) {
        // The approval panel explains what happened and offers the retry.
        setRetryFresh(true);
        return;
      }
      if (result.state === "cancelled") {
        setNotice(t("sessionMcpCapabilityCard.signInWasCancelledYou"));
        setRetryFresh(true);
        return;
      }
      if (result.state !== "complete") {
        if (["failed", "expired"].includes(result.state)) setRetryFresh(true);
        throw new ConnectCardMessage(
          signInRefusalText(t, finished) ?? t("sessionMcpCapabilityCard.signInDidNotFinish"),
        );
      }
    } finally {
      lifetime.current?.signal.removeEventListener("abort", abortOnUnmount);
      if (authorization.current === pending) authorization.current = null;
      if (active()) {
        setReconciling(false);
        setWaiting(false);
      }
    }
  }

  function authorize(attempt: ConnectAttempt) {
    // run invokes action synchronously, retaining the person's tap gesture.
    return run(async (active) => {
      const reserved = reserveWindow();
      try {
        await performAuthorization(attempt, reserved.navigation, active);
      } finally {
        releaseWindow(reserved);
      }
    });
  }

  async function finishConnection(
    capability: CapabilityCatalogItem,
    active: () => boolean = current,
  ) {
    if (!sessionId) {
      // Connection management does not select session tools.
      await onConfigured?.();
      if (!active()) return;
      setComplete(true);
      setExpanded(false);
      onClose?.();
      return;
    }
    // A reconnect card is the account's: its request is found by the account,
    // once that very account works again (a teammate may connect their own).
    let reconnected = false;
    if (capability.connectionRef && capability.connectionRef.subjectScope !== "subject") {
      const selected = (await client.listConnections(workspaceId)).find(
        (entry) => entry.id === capability.connectionRef?.connectionId,
      );
      if (!active()) return;
      if (!selected || selected.status !== "active")
        throw new ConnectCardMessage(
          t("sessionMcpCapabilityCard.thisAccountNeedsReconnectionBefore"),
        );
      reconnected = selected.id === reconnectConnectionId;
    }
    if (capability.connectionRef?.subjectScope === "subject") {
      const accounts = await client.listOwnConnectionAccounts(workspaceId);
      if (!active()) return;
      if (
        matchingActiveMcpConnections(capability, accounts).filter(
          (entry) => !ownLoginOffHere(entry),
        ).length === 0
      )
        throw new ConnectCardMessage(
          t("sessionMcpCapabilityCard.yourAccountNeedsReconnectionBefore"),
        );
      reconnected = accounts.some(
        (entry) => entry.id === reconnectConnectionId && entry.status === "active",
      );
    }
    if (!active()) return;
    await attachSessionCapability(t, client, workspaceId, sessionId, capability, active);
    // Attached: setup is done whether or not this card is still on screen
    // (a remount or a closed chat must not leave the chat waiting on it).
    continueAfterCapabilitySetup(
      client,
      workspaceId,
      sessionId,
      reconnected && reconnectConnectionId
        ? { connectionId: reconnectConnectionId }
        : capability.id,
    );
    if (!active()) return;
    await onConfigured?.();
    if (!active()) return;
    setComplete(true);
    setExpanded(false);
    // Other cards for this service, and this chat's other views, follow.
    refreshSharedReads();
  }

  function refreshSharedReads() {
    void fetchSharedQuery(client, connectionHealthAccountsQueryKey(workspaceId), loadAccounts, {
      fresh: true,
    }).catch(() => undefined);
    if (sessionId)
      void fetchSharedQuery(
        client,
        connectCardSessionQueryKey(workspaceId, sessionId),
        async () => await client.getSession(workspaceId, sessionId, { fresh: true }),
        { fresh: true },
      ).catch(() => undefined);
  }

  async function addHere() {
    await run(async (active) => {
      if (item) await finishConnection(item, active);
    });
  }

  async function useHere() {
    let finished = false;
    await run(async (active) => {
      const login = offHere;
      if (!item || !login) return;
      // Not set up here yet: turn it on for each person's own account first,
      // so a refusal (only an admin can) leaves the login as it was.
      const enabling = !item.enabled || !item.connectionRef;
      if (enabling) {
        await enableWith(item, login, "personal");
        if (!active()) return;
      }
      // Already on here (a standing grant, where it was added, or the
      // Personal workspace): there is nothing to turn on.
      if (ownLoginOffHere(login)) {
        await turnOnOwnLoginHere(client, workspaceId, login);
        if (!active()) return;
      }
      setOwnLogin(null);
      let capability = item;
      if (enabling) {
        const enabled = await load(active);
        if (!enabled || !active()) return;
        capability = enabled;
      }
      setConnected(true);
      await finishConnection(capability, active);
      finished = true;
    });
    // Started from the closed card: open it so a failure is shown, not lost.
    if (!finished && current()) setExpanded(true);
  }

  function close() {
    const pending = operation.current;
    if (pending) {
      operation.current = null;
      pending.abort(new ConnectPopupClosedError());
      authorization.current?.abort(new ConnectPopupClosedError());
      authorization.current = null;
      reservedPopup.current?.();
      setBusy(false);
      setWaiting(false);
      setReconciling(false);
    }
    setAskedHost(null);
    shownHost.current = null;
    setExpanded(false);
    onClose?.();
  }

  /** The setup's main button: a fresh sign-in, or the waiting attempt's sign-in. */
  function signIn(onlyIfLapsed = false) {
    if (askedHost) shownHost.current = askedHost;
    setAskedHost(null);
    if (notice || retryFresh) void begin(true, onlyIfLapsed);
    else if (
      view.attempt?.nextAction.type === "authorize" &&
      view.attempt.ownership === ownership
    ) {
      // A sign-in found waiting when the card opened shows its site first too.
      const host = attemptSignInHost(view.attempt, item?.mcpUrl ?? item?.endpointUrl);
      if (host && host !== shownHost.current) setAskedHost(host);
      else void authorize(view.attempt);
    } else void begin(false, onlyIfLapsed);
  }

  const attempt = view.attempt;
  const approval = busy
    ? null
    : attempt && (attempt.error || !leftSignIn)
      ? organizationApprovalFor(attempt)
      : leftSignIn
        ? { reason: "unfinished" as const, url: leftSignIn.approvalUrl, appId: leftSignIn.appId }
        : null;

  return {
    controller,
    view,
    item,
    settled,
    checkFailed,
    recheck: () => recheck(),
    personalOnly,
    expanded,
    complete,
    connected,
    offHere,
    reconnectAccount,
    waiting,
    reconciling,
    busy,
    // A refused sign-in with an approval link sets no error (see
    // performAuthorization), so any error here is newer and stays visible.
    error,
    notice,
    ownership,
    setOwnership,
    /** The sign-in button says "Try signing in again" rather than continuing. */
    retrySignIn:
      retryFresh ||
      // The card already knows the last sign-in ended (it recovers the
      // finished attempt), so the next one starts afresh.
      (!!attemptState && RESTART_STATES.includes(attemptState)) ||
      (Boolean(error || notice) && view.attempt?.nextAction.type === "authorize"),
    signInHost: askedHost,
    approval,
    stepUp,
    confirmStepUp: () => void confirmStepUp(),
    open: () => void open(),
    reconnect: () => {
      setExpanded(true);
      signIn(true);
    },
    signIn: () => signIn(),
    addHere: () => void addHere(),
    useHere: () => void useHere(),
    close,
    stopWaiting: () => authorization.current?.abort(new ConnectPopupClosedError()),
  };
}
