import { createSign, randomUUID } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";
import type { Settings } from "@opengeni/config";
import { withoutProviderTrackingInText } from "@opengeni/contracts/citation-urls";
import { withoutProviderCitationHandles } from "@opengeni/contracts/provider-citation-handles";
import { approvableUnseen } from "@opengeni/contracts/tool-review-reach";
import {
  claimNativePushDeliveries,
  decisionCardAlertStands,
  getToolActionReview,
  listPauseApprovals,
  listSessionHumanInputRequests,
  nativePushReplyRead,
  pruneNativePushDeliveries,
  QUEUE_DUE_WAKE_TRIGGERS,
  requestAlertStands,
  requestStillWaits,
  sessionListChangesFor,
  settleNativePushDelivery,
  type ClaimedNativePushDelivery,
  type Database,
  type NativePushOutcome,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { queueWakeTriggersReady, startWakeablePump } from "./queue-wake-pump";

// Sends queued native app pushes (0638) through APNs (token auth over HTTP/2)
// and FCM HTTP v1. At-least-once: a delivery is settled only after the
// provider answered; an unknown token removes the registration.

const POLL_INTERVAL_MS = 1_000;
const CLAIM_SECONDS = 60;
/**
 * A send gives up this long before its claim's lease ends, so it is never
 * still in flight once another dispatcher may send the thread's next push
 * (1957: one of a thread's pushes to a phone at a time).
 */
const SEND_LEASE_MARGIN_MS = 10_000;
/** The longest one provider request (or FCM token exchange) may take. */
const PROVIDER_REQUEST_MS = 10_000;
const MAX_ATTEMPTS = 6;
/**
 * The longest a question's or approval's push waits for each thing it checks:
 * whether it may alert, whether it is already answered, and whether it may
 * offer Approve. At most two of them run into it, well within the send's lease.
 */
const APPROVE_CHECK_MS = 3_000;
/** Settled deliveries are pruned about every ten minutes. */
const PRUNE_EVERY_MS = 600_000;
/** How a reply push that is not sent because its person already read the answer is settled. */
export const REPLY_ALREADY_READ = "Not sent: the reply was already read";
/** How a push about a decision card that its person can't see any more is settled. */
export const CARD_ALERT_GONE = "Not sent: the card no longer needs them";
/** How a push about a question or approval that waits quietly in the stack is settled. */
export const REQUEST_WAITS_QUIETLY = "Not sent: it waits in the stack without a sound";

/** How a push about a request that was answered while it waited to be checked is settled. */
export const REQUEST_ALREADY_ANSWERED = "Not sent: it was already answered";
/** Pushes held back on purpose, which are no failure to warn about. */
const HELD_BACK = new Set([CARD_ALERT_GONE, REQUEST_WAITS_QUIETLY, REQUEST_ALREADY_ANSWERED]);

/** What `work` gives, or `late` when it takes longer than this. */
async function withinMs<T, L>(work: Promise<T>, limitMs: number, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return await Promise.race([
    work,
    new Promise<L>((resolve) => {
      timer = setTimeout(() => resolve(late), limitMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

export type NativePushSendResult = { outcome: NativePushOutcome; error?: string };

export type NativePushSender = (
  delivery: ClaimedNativePushDelivery,
  /** When the send must have finished (epoch ms); it doesn't start after. */
  options?: { deadline?: number },
) => Promise<NativePushSendResult>;

/** How long a provider step may take before `deadline`; 0 when it's too late. */
export function nativePushStepMs(deadline: number | undefined, now = Date.now()): number {
  if (deadline === undefined) return PROVIDER_REQUEST_MS;
  return Math.max(0, Math.min(PROVIDER_REQUEST_MS, deadline - now));
}

const LEASE_ENDED: NativePushSendResult = {
  outcome: "retry",
  error: "The send's claim ran out before it could start",
};

/**
 * A claimed payload, marked when its question asks for a secret or is
 * Opengeni's own secret-use approval card.
 */
export type NativePushPayload = ClaimedNativePushDelivery["payload"] & {
  secretQuestion?: boolean;
  secretUseApproval?: boolean;
  /** The approval may only be given where its card shows what it does and whom it reaches. */
  approveOnCard?: boolean;
  /** A notice's `link` as an absolute web address the app opens on tap. */
  url?: string;
};

/**
 * Give a chat-less notice's push (1503) the absolute web address of its link,
 * from the deployment's web address, so a tap opens it. Without a web address
 * the push still shows; a tap then opens the app.
 */
export function withNativePushLinkUrls(
  deliveries: ClaimedNativePushDelivery[],
  webBaseUrl: string | undefined,
): ClaimedNativePushDelivery[] {
  const base = webBaseUrl?.replace(/\/+$/u, "");
  return deliveries.map((delivery) => {
    const link = delivery.payload.link;
    if (!base || typeof link !== "string" || !/^\/(?![/\\])/u.test(link)) return delivery;
    const payload: NativePushPayload = { ...delivery.payload, url: `${base}${link}` };
    return { ...delivery, payload };
  });
}

const SECRET_QUESTION_PUSH_BODY = "Open Opengeni to answer. The answer is saved to a vault.";

/**
 * Mark question pushes whose pending request asks for a secret, or allows a
 * secret's use, so they carry no inline answer action and point to the app
 * instead: both are answered only in the signed-in app's card.
 */
async function markSecretQuestionDeliveries(
  db: Database,
  deliveries: ClaimedNativePushDelivery[],
): Promise<ClaimedNativePushDelivery[]> {
  const secretSessions = new Map<
    string,
    Promise<{ secretQuestion: boolean; secretUseApproval: boolean }>
  >();
  return await Promise.all(
    deliveries.map(async (delivery) => {
      if (
        delivery.payload.eventType !== "session.humanInput.requested" ||
        !delivery.payload.sessionId
      )
        return delivery;
      const key = `${delivery.payload.workspaceId}:${delivery.payload.sessionId}`;
      let lookup = secretSessions.get(key);
      if (!lookup) {
        lookup = listSessionHumanInputRequests(
          db,
          delivery.payload.workspaceId,
          delivery.payload.sessionId!,
          { status: "pending", limit: 20 },
        )
          .then((requests) => ({
            secretQuestion: requests.some((request) =>
              request.questions.some((question) => question.kind === "secret"),
            ),
            secretUseApproval: requests.some((request) => request.origin === "secret_use_approval"),
          }))
          .catch(() => ({ secretQuestion: false, secretUseApproval: false }));
        secretSessions.set(key, lookup);
      }
      const marks = await lookup;
      if (!marks.secretQuestion && !marks.secretUseApproval) return delivery;
      const payload: NativePushPayload = {
        ...delivery.payload,
        ...(marks.secretQuestion ? { secretQuestion: true } : {}),
        ...(marks.secretUseApproval ? { secretUseApproval: true } : {}),
      };
      return { ...delivery, payload };
    }),
  );
}

/**
 * Reply pushes (1987) whose person already read the answer, on any device:
 * the web and phone apps advance the chat's read marker while it is on
 * screen, and the push waited long enough for that to land. A failed read
 * sends the push, as before. Each reply push checks on its own, so other
 * pushes in the batch (calls, questions) never wait for these reads; pushes
 * for the same answer share one read.
 */
function replyReadCheck(db: Database): (delivery: ClaimedNativePushDelivery) => Promise<boolean> {
  const reads = new Map<string, Promise<boolean>>();
  return async (delivery) => {
    const { payload } = delivery;
    if (
      payload.rule !== "reply_ready" ||
      !payload.sessionId ||
      typeof payload.sequence !== "number"
    ) {
      return false;
    }
    const key = `${payload.workspaceId}:${payload.subjectId}:${payload.sessionId}:${payload.sequence}`;
    let lookup = reads.get(key);
    if (!lookup) {
      lookup = nativePushReplyRead(db, {
        workspaceId: payload.workspaceId,
        subjectId: payload.subjectId,
        sessionId: payload.sessionId,
        sequence: payload.sequence,
      }).catch(() => false);
      reads.set(key, lookup);
    }
    return await lookup;
  };
}

/** An approval a turn is paused for, or an email that waits while the agent goes on. */
const asksApproval = ({ eventType }: { eventType?: string | undefined }): boolean =>
  eventType === "session.requiresAction" || eventType === "session.approval.waiting";

/**
 * Mark an iPhone approval push that must not offer Approve: the action
 * reaches people the notification doesn't show, or can be changed on its
 * card. The phone holds such an approval back too (`approvableUnseen`), so its
 * button would only open the app. A pause with several approvals keeps
 * Approve only when each may be approved unseen. One that can't be checked in
 * time is marked, and the push still goes out. Android shows no actions.
 */
function approveOnCardMark(
  db: Database,
  limitMs: number,
): (delivery: ClaimedNativePushDelivery) => Promise<ClaimedNativePushDelivery> {
  const checks = new Map<string, Promise<boolean>>();
  return async (delivery) => {
    const { payload } = delivery;
    if (
      delivery.platform !== "ios" ||
      !asksApproval(payload) ||
      (payload as NativePushPayload).approveOnCard ||
      // An MCP server's question offers no action in any case.
      payload.serverQuestionKind
    ) {
      return delivery;
    }
    const key = `${payload.workspaceId}:${payload.subjectId}:${payload.sessionId}:${payload.sequence}`;
    let check = checks.get(key);
    if (!check) {
      check = withinMs(
        everyApprovalApprovableUnseen(db, payload).catch(() => false),
        limitMs,
        false,
      );
      checks.set(key, check);
    }
    if (await check) return delivery;
    const marked: NativePushPayload = { ...payload, approveOnCard: true };
    return { ...delivery, payload: marked };
  };
}

async function everyApprovalApprovableUnseen(
  db: Database,
  payload: ClaimedNativePushDelivery["payload"],
): Promise<boolean> {
  const { workspaceId, subjectId, sessionId, sequence } = payload;
  if (!sessionId || typeof sequence !== "number") return false;
  const pause = await listPauseApprovals(db, { workspaceId, subjectId, sessionId, sequence });
  if (!pause) return false;
  for (const approvalId of pause.approvalIds) {
    const review = await getToolActionReview(db, {
      accountId: pause.accountId,
      workspaceId,
      sessionId,
      approvalId,
      viewerSubjectId: subjectId,
      viewerIsSignedInPerson: true,
    });
    if (!review || !approvableUnseen(review)) return false;
  }
  return true;
}

/**
 * Why a push must not go out after all, or null when it may. A decision card's
 * push is checked against the card's alert at the last moment, as its person: a
 * deleted chat, or someone who left the workspace, leaves its push queued. A
 * check that fails throws, so the push waits instead of showing what it may not.
 *
 * A question's or approval's push that can't be checked in time still goes out,
 * marked so it offers no Approve. One more short look keeps it back when the
 * request was answered meanwhile. If that fails too, it goes out: a tap opens
 * the chat, which shows the request as it stands.
 */
async function decisionCardPushCheck(
  db: Database,
  delivery: ClaimedNativePushDelivery,
  limitMs: number,
): Promise<{ refusal: string } | { delivery: ClaimedNativePushDelivery }> {
  const { payload } = delivery;
  if (
    !payload.cardId &&
    (payload.rule === "needs_input" || payload.eventType === "session.notification.posted")
  ) {
    if (!payload.sessionId || typeof payload.sequence !== "number") return { delivery };
    const request = {
      workspaceId: payload.workspaceId,
      subjectId: payload.subjectId,
      sessionId: payload.sessionId,
      sequence: payload.sequence,
    };
    const stands = await withinMs(
      // One alert too many beats a question nobody hears of.
      requestAlertStands(db, request).catch(() => true),
      limitMs,
      "late" as const,
    );
    if (stands !== "late") return stands ? { delivery } : { refusal: REQUEST_WAITS_QUIETLY };
    const waits = await withinMs(
      requestStillWaits(db, request).catch(() => true),
      limitMs,
      true,
    );
    if (!waits) return { refusal: REQUEST_ALREADY_ANSWERED };
    const marked: NativePushPayload = asksApproval(payload)
      ? { ...payload, approveOnCard: true }
      : payload;
    return { delivery: { ...delivery, payload: marked } };
  }
  if (!payload.cardId || !payload.cardAlertKey) return { delivery };
  const stands = await decisionCardAlertStands(db, {
    workspaceId: payload.workspaceId,
    subjectId: payload.subjectId,
    cardId: payload.cardId,
    alertKey: payload.cardAlertKey,
  });
  return stands ? { delivery } : { refusal: CARD_ALERT_GONE };
}

export type NativePushDispatchDeps = {
  db: Database;
  settings: Settings;
  observability?: Pick<Observability, "info" | "warn" | "error">;
  senders?: Partial<Record<"ios" | "android", NativePushSender>>;
  /** Overrides how long a push waits for each check of its request; tests shorten it. */
  approveCheckMs?: number;
};

/**
 * A notification message as plain text for the lock screen: links keep their
 * text, emphasis and code marks go, "- " bullets become "•", bare source
 * links lose the tracking a hosted web search tagged onto them, and web-search
 * citation handles that name no openable page are removed.
 */
export function plainNotificationText(markdown: string): string {
  return withoutProviderTrackingInText(withoutProviderCitationHandles(markdown))
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/gu, "$1")
    .replace(/(\*\*|__)(.+?)\1/gu, "$2")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^[ \t]*[-*][ \t]+/gmu, "• ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** The visible text of a push: title, optional subtitle, and the message with its facts. */
export function nativePushAlert(payload: NativePushPayload): {
  title: string;
  subtitle?: string;
  body?: string;
} {
  if (payload.secretQuestion) {
    // A secret is answered only in the app's secure card (AC-5): no inline reply.
    return { title: payload.title ?? "The agent needs a secret", body: SECRET_QUESTION_PUSH_BODY };
  }
  if (payload.rule === "call" || payload.rule === "call_members") {
    // Android shows a call as a notification; iOS rings through PushKit instead.
    return {
      title: `${payload.title ?? "Your agent"} is calling`,
      body: payload.body ? plainNotificationText(payload.body) : "Tap to answer.",
    };
  }
  const fallback =
    payload.rule === "needs_input"
      ? "The agent needs you"
      : payload.rule === "failed"
        ? "A turn failed"
        : payload.rule === "reply_ready"
          ? "Reply ready"
          : "Opengeni";
  const facts = (payload.facts ?? [])
    .slice(0, 4)
    .map((fact) => `${fact.label}: ${fact.value}`)
    .join("\n");
  const message = payload.body ? plainNotificationText(payload.body) : "";
  // A notification with no message of its own carries its title as the body;
  // show the title once.
  const lines = [message === payload.title ? "" : message, facts].filter(Boolean);
  const body = lines.join("\n\n");
  return {
    title: payload.title ?? fallback,
    ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
    ...(body || payload.rule !== "agent" ? { body: body || fallback } : {}),
  };
}

/**
 * What breaks through Focus: an agent notification the agent marked
 * time-sensitive, and questions and approvals for a person who asked for them
 * to (their setting puts the urgency on the delivery). Everything else, and
 * replies and failures always, arrive as ordinary alerts, so Focus and the
 * person's own notification settings decide when they show.
 */
export function nativePushInterruptionLevel(
  payload: ClaimedNativePushDelivery["payload"],
): "time-sensitive" | "active" {
  if (
    ((payload.rule === "agent" || payload.rule === "needs_input") &&
      payload.urgency === "time_sensitive") ||
    payload.rule === "call"
  ) {
    return "time-sensitive";
  }
  return "active";
}

/**
 * What the app reads on tap: enough to open the session in the right account,
 * or for a notice about something other than a chat, the address to open.
 */
/**
 * How iOS groups and replaces an alert. A chat-less notice (1503) groups
 * with the other notices and shows on its own; one session's alerts of a
 * rule replace each other; one schedule's notes (1957) group and replace
 * each other across the chats its runs post from.
 */
export function nativeApnsGrouping(payload: ClaimedNativePushDelivery["payload"]): {
  threadId: string;
  collapseId?: string;
} {
  const collapseId =
    payload.collapseKey ?? (payload.sessionId ? `${payload.sessionId}:${payload.rule}` : undefined);
  return {
    threadId: payload.collapseKey ?? payload.sessionId ?? "notices",
    ...(collapseId ? { collapseId: collapseId.slice(0, 64) } : {}),
  };
}

export function nativePushData(payload: NativePushPayload) {
  return {
    ...(payload.url ? { url: payload.url } : {}),
    sessionId: payload.sessionId,
    workspaceId: payload.workspaceId,
    subjectId: payload.subjectId,
    rule: payload.rule,
    // A schedule's note (1957): the app keeps its alert while the thread is open.
    ...(payload.collapseKey ? { thread: payload.collapseKey } : {}),
    // Which of the thread's alerts is newest, whatever order they reach the phone in.
    ...(payload.collapseKey && typeof payload.threadOrder === "number"
      ? { threadOrder: payload.threadOrder }
      : {}),
    ...(payload.eventType ? { eventType: payload.eventType } : {}),
    ...(payload.sequence ? { sequence: payload.sequence } : {}),
    ...(payload.cardId ? { cardId: payload.cardId } : {}),
    ...(payload.callId ? { callId: payload.callId } : {}),
    ...(payload.ringUntil ? { ringUntil: payload.ringUntil } : {}),
  };
}

/** Whether a delivery rings a call (rather than showing a notification). */
export function nativePushRingsCall(payload: ClaimedNativePushDelivery["payload"]): boolean {
  return payload.rule === "call" && typeof payload.callId === "string" && !payload.callEnded;
}

/** Whether a delivery stops a ring that was settled elsewhere (Android only). */
export function nativePushEndsCall(payload: ClaimedNativePushDelivery["payload"]): boolean {
  return payload.rule === "call" && typeof payload.callId === "string" && !!payload.callEnded;
}

/**
 * The PushKit payload of a call ring. iOS hands it to the app, which must
 * report it to CallKit at once: the ring screen shows `title` (who calls) and
 * the app keeps `reason` for the call.
 */
export function nativeCallPushBody(payload: ClaimedNativePushDelivery["payload"]) {
  return {
    aps: {},
    call: nativeCallRing(payload),
  };
}

function nativeCallRing(payload: ClaimedNativePushDelivery["payload"]) {
  return {
    callId: payload.callId,
    sessionId: payload.sessionId,
    workspaceId: payload.workspaceId,
    subjectId: payload.subjectId,
    title: payload.title ?? null,
    reason: payload.body ?? null,
    ringUntil: payload.ringUntil ?? null,
  };
}

/**
 * The FCM message of a push. Android notifications are data messages that
 * expo-notifications shows. A call ring also carries `opengeniCall`, which an
 * app with Android system calls turns into the incoming-call notification and
 * ring screen; an app without them shows the ordinary "is calling"
 * notification from the same message. A ring that can no longer arrive while
 * the call rings is dropped by FCM. The end of a ring settled elsewhere is a
 * data-only message with nothing to show: it replaces the ring when that has
 * not arrived yet (same collapse key), and expo-notifications presents no
 * notification for it.
 */
export type NativeFcmMessage = {
  token: string;
  android: { priority: "HIGH"; collapse_key?: string | undefined; ttl?: string };
  data: { title?: string; message?: string; body?: string; opengeniCall?: string };
};

export function nativeFcmMessage(
  delivery: Pick<ClaimedNativePushDelivery, "token" | "payload">,
  now = Date.now(),
): NativeFcmMessage {
  const ringSeconds =
    delivery.payload.rule === "call"
      ? Math.max(0, Math.floor((Date.parse(delivery.payload.ringUntil ?? "") - now) / 1000))
      : NaN;
  if (nativePushEndsCall(delivery.payload)) {
    return {
      token: delivery.token,
      android: {
        priority: "HIGH",
        collapse_key: delivery.payload.callId,
        ...(Number.isFinite(ringSeconds) ? { ttl: `${ringSeconds}s` } : {}),
      },
      data: {
        opengeniCall: JSON.stringify({
          type: "ended",
          callId: delivery.payload.callId,
          reason: delivery.payload.callEnded,
        }),
      },
    };
  }
  const alert = nativePushAlert(delivery.payload);
  const ring = nativePushRingsCall(delivery.payload);
  return {
    token: delivery.token,
    android: {
      priority: "HIGH",
      collapse_key: ring
        ? delivery.payload.callId
        : (delivery.payload.collapseKey ?? delivery.payload.sessionId),
      ...(Number.isFinite(ringSeconds) ? { ttl: `${ringSeconds}s` } : {}),
    },
    data: {
      title: alert.title,
      message: [alert.subtitle, alert.body].filter(Boolean).join("\n") || alert.title,
      body: JSON.stringify(nativePushData(delivery.payload)),
      // No `tag`: each alert keeps its own identifier (the message id), so the
      // app can dismiss exactly one delivery. It clears a thread's older
      // alerts itself once a newer one is shown (`thread` in the data).
      ...(ring
        ? { opengeniCall: JSON.stringify({ type: "ring", ...nativeCallRing(delivery.payload) }) }
        : {}),
    },
  };
}

/**
 * The notification category the app registers actions for: an approval can be
 * approved (behind device unlock) or denied, a question answered inline. An
 * MCP server's question opens the app: an approval must name the question it
 * answers, which a lock-screen action cannot do. So does an approval whose
 * card has more to show than the notification (`approveOnCard`).
 */
export function nativePushCategory(
  payload: NativePushPayload,
): "og.approval" | "og.question" | undefined {
  if (payload.secretQuestion || payload.secretUseApproval) return undefined;
  if (payload.serverQuestionKind || payload.approveOnCard) return undefined;
  if (asksApproval(payload)) return "og.approval";
  if (payload.eventType === "session.humanInput.requested") return "og.question";
  return undefined;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signJwt(
  header: Record<string, string>,
  claims: Record<string, unknown>,
  privateKey: string,
  algorithm: "ES256" | "RS256",
): string {
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const signer = createSign("SHA256");
  signer.update(unsigned);
  const signature =
    algorithm === "ES256"
      ? signer.sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
      : signer.sign(privateKey);
  return `${unsigned}.${base64Url(signature)}`;
}

function pem(value: string): string {
  return value.includes("\\n") ? value.replace(/\\n/gu, "\n") : value;
}

/** APNs with a token-based (.p8) key; one HTTP/2 connection per environment. */
export function createApnsSender(input: {
  keyId: string;
  teamId: string;
  privateKey: string;
  /** Opens the connection to an APNs origin; tests point it at their own server. */
  connect?: (authority: string) => ClientHttp2Session;
}): NativePushSender {
  const open = input.connect ?? ((authority: string) => connect(authority));
  const key = pem(input.privateKey);
  let token: { value: string; issuedAt: number } | null = null;
  const sessions = new Map<string, ClientHttp2Session>();
  const bearer = () => {
    const now = Math.floor(Date.now() / 1000);
    // Apple accepts a provider token for an hour and rejects refreshes more
    // often than every 20 minutes.
    if (!token || now - token.issuedAt > 40 * 60) {
      token = {
        value: signJwt(
          { alg: "ES256", kid: input.keyId },
          { iss: input.teamId, iat: now },
          key,
          "ES256",
        ),
        issuedAt: now,
      };
    }
    return token.value;
  };
  // Only while it is still the current one: a later connection stays.
  const forget = (host: string, stale: ClientHttp2Session) => {
    if (sessions.get(host) === stale) sessions.delete(host);
  };
  /**
   * Stop using a connection that didn't answer in time: it may be dead without
   * either side having noticed, and it would then time out every later push.
   * Sends already on it get their own time to finish before it is torn down.
   */
  const retire = (host: string, stale: ClientHttp2Session) => {
    forget(host, stale);
    stale.close();
    setTimeout(() => stale.destroy(), PROVIDER_REQUEST_MS).unref();
  };
  const session = (host: string) => {
    const existing = sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const created = open(`https://${host}`);
    created.on("error", () => forget(host, created));
    created.on("close", () => forget(host, created));
    sessions.set(host, created);
    return created;
  };
  return async (delivery, options) => {
    const host =
      delivery.environment === "development" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
    if (nativePushEndsCall(delivery.payload)) {
      // CallKit hears a call's outcome from the app; only Android gets these.
      return { outcome: "failed", error: "Ended-call pushes are Android only" };
    }
    const ring = nativePushRingsCall(delivery.payload);
    if (ring && !delivery.voipToken) {
      return { outcome: "failed", error: "No PushKit token for this phone" };
    }
    const alert = nativePushAlert(delivery.payload);
    const category = nativePushCategory(delivery.payload);
    const body = JSON.stringify(
      ring
        ? nativeCallPushBody(delivery.payload)
        : {
            aps: {
              alert,
              sound: "default",
              // A chat-less notice (1503) groups with the other notices.
              "thread-id": nativeApnsGrouping(delivery.payload).threadId,
              "interruption-level": nativePushInterruptionLevel(delivery.payload),
              ...(category ? { category } : {}),
            },
            body: nativePushData(delivery.payload),
          },
    );
    const ringUntil = Date.parse(delivery.payload.ringUntil ?? "");
    const requestHeaders = ring
      ? {
          ":method": "POST",
          ":path": `/3/device/${delivery.voipToken}`,
          authorization: `bearer ${bearer()}`,
          "apns-topic": `${delivery.appId}.voip`,
          "apns-push-type": "voip",
          "apns-priority": "10",
          // A ring that cannot arrive before the call stops ringing is dropped.
          "apns-expiration": String(Number.isFinite(ringUntil) ? Math.floor(ringUntil / 1000) : 0),
          "content-type": "application/json",
        }
      : {
          ":method": "POST",
          ":path": `/3/device/${delivery.token}`,
          authorization: `bearer ${bearer()}`,
          "apns-topic": delivery.appId,
          "apns-push-type": "alert",
          "apns-priority": "10",
          ...(() => {
            const { collapseId } = nativeApnsGrouping(delivery.payload);
            return collapseId ? { "apns-collapse-id": collapseId } : {};
          })(),
          "content-type": "application/json",
        };
    const stepMs = nativePushStepMs(options?.deadline);
    if (stepMs <= 0) return LEASE_ENDED;
    return await new Promise<NativePushSendResult>((resolve) => {
      const connection = session(host);
      const request = connection.request(requestHeaders);
      let status = 0;
      let text = "";
      // A hard limit, not an idle one: the send ends within its lease. It
      // settles here because a request on a connection that never opened
      // reports neither an error nor its close.
      const limit = setTimeout(() => {
        resolve({ outcome: "retry", error: `APNs did not answer within ${stepMs} ms` });
        request.close();
        retire(host, connection);
      }, stepMs);
      request.on("close", () => clearTimeout(limit));
      request.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      request.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      request.on("error", (error) => resolve({ outcome: "retry", error: String(error) }));
      request.on("close", () => {
        if (status === 200) return resolve({ outcome: "delivered" });
        const reason = (() => {
          try {
            return (JSON.parse(text) as { reason?: string }).reason ?? text;
          } catch {
            return text || `status ${status}`;
          }
        })();
        if (status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") {
          // A stale PushKit token must not drop the phone's notifications; the
          // app registers a fresh one on its next launch.
          return resolve({
            outcome: ring ? "failed" : "unregistered",
            error: `${status} ${reason}`,
          });
        }
        resolve({
          outcome: status === 429 || status >= 500 || status === 0 ? "retry" : "failed",
          error: `${status} ${reason}`,
        });
      });
      request.end(body);
    });
  };
}

/** FCM HTTP v1 with a service account; data-only, so the app presents it. */
export function createFcmSender(input: {
  serviceAccountJson: string;
  fetch?: typeof fetch;
}): NativePushSender {
  const account = JSON.parse(input.serviceAccountJson) as {
    project_id: string;
    client_email: string;
    private_key: string;
    token_uri?: string;
  };
  const http = input.fetch ?? fetch;
  let access: { token: string; expiresAt: number } | null = null;
  const accessToken = async (timeoutMs: number) => {
    if (access && access.expiresAt - 60_000 > Date.now()) return access.token;
    const now = Math.floor(Date.now() / 1000);
    const tokenUri = account.token_uri ?? "https://oauth2.googleapis.com/token";
    const assertion = signJwt(
      { alg: "RS256", typ: "JWT" },
      {
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: tokenUri,
        iat: now,
        exp: now + 3600,
      },
      pem(account.private_key),
      "RS256",
    );
    const response = await http(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
      // The whole exchange, reading the answer included, stays within the send's lease.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`FCM token exchange failed: ${response.status}`);
    const json = (await response.json()) as { access_token: string; expires_in: number };
    access = { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return access.token;
  };
  return async (delivery, options) => {
    try {
      const tokenMs = nativePushStepMs(options?.deadline);
      if (tokenMs <= 0) return LEASE_ENDED;
      const authorization = `Bearer ${await accessToken(tokenMs)}`;
      // The token exchange may have used up the lease: never start the send then.
      const sendMs = nativePushStepMs(options?.deadline);
      if (sendMs <= 0) return LEASE_ENDED;
      const response = await http(
        `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
        {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/json",
          },
          body: JSON.stringify({ message: nativeFcmMessage(delivery) }),
          signal: AbortSignal.timeout(sendMs),
        },
      );
      if (response.ok) return { outcome: "delivered" };
      const text = await response.text();
      if (response.status === 404 || text.includes("UNREGISTERED")) {
        return { outcome: "unregistered", error: `${response.status} ${text.slice(0, 200)}` };
      }
      return {
        outcome: response.status === 429 || response.status >= 500 ? "retry" : "failed",
        error: `${response.status} ${text.slice(0, 200)}`,
      };
    } catch (error) {
      return { outcome: "retry", error: String(error).slice(0, 300) };
    }
  };
}

/** Whether this deployment has the credentials that push to a platform. */
export function nativePushConfigured(
  settings: Pick<Settings, "apnsKeyId" | "apnsTeamId" | "apnsPrivateKey" | "fcmServiceAccountJson">,
  platform: "ios" | "android",
): boolean {
  return platform === "ios"
    ? Boolean(settings.apnsKeyId && settings.apnsTeamId && settings.apnsPrivateKey)
    : Boolean(settings.fcmServiceAccountJson);
}

/** The senders this deployment has credentials for. */
export function configuredNativePushSenders(
  settings: Settings,
): Partial<Record<"ios" | "android", NativePushSender>> {
  const senders: Partial<Record<"ios" | "android", NativePushSender>> = {};
  if (nativePushConfigured(settings, "ios")) {
    senders.ios = createApnsSender({
      keyId: settings.apnsKeyId!,
      teamId: settings.apnsTeamId!,
      privateKey: settings.apnsPrivateKey!,
    });
  }
  if (nativePushConfigured(settings, "android")) {
    senders.android = createFcmSender({ serviceAccountJson: settings.fcmServiceAccountJson! });
  }
  return senders;
}

export async function drainNativePushDeliveries(deps: NativePushDispatchDeps): Promise<{
  claimed: number;
  delivered: number;
  /** When each push this batch left to retry comes due, ascending. */
  retryAts: number[];
}> {
  const senders = deps.senders ?? configuredNativePushSenders(deps.settings);
  const claimId = randomUUID();
  // Measured before the claim, so it ends before the lease the database sets.
  const deadline = Date.now() + CLAIM_SECONDS * 1000 - SEND_LEASE_MARGIN_MS;
  const claimed = withNativePushLinkUrls(
    await markSecretQuestionDeliveries(
      deps.db,
      await claimNativePushDeliveries(deps.db, {
        claimId,
        limit: 32,
        claimSeconds: CLAIM_SECONDS,
      }),
    ),
    deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
  );
  const alreadyRead = replyReadCheck(deps.db);
  const checkMs = deps.approveCheckMs ?? APPROVE_CHECK_MS;
  const markApproveOnCard = approveOnCardMark(deps.db, checkMs);
  let delivered = 0;
  const retryAts = new Set<number>();
  await Promise.all(
    claimed.map(async (delivery) => {
      if (await alreadyRead(delivery)) {
        // Settled as not sent (as a call that stopped ringing is), so only
        // pushes that went out count as delivered.
        await settleNativePushDelivery(deps.db, {
          claimId,
          deliveryId: delivery.deliveryId,
          outcome: "failed",
          error: REPLY_ALREADY_READ,
        });
        return;
      }
      const sender = senders[delivery.platform];
      const rangOut =
        delivery.payload.rule === "call" &&
        Date.parse(delivery.payload.ringUntil ?? "") <= Date.now();
      const send = async (): Promise<NativePushSendResult> => {
        if (rangOut) {
          return { outcome: "failed", error: "The call stopped ringing before it could be sent" };
        }
        const checked = await decisionCardPushCheck(deps.db, delivery, checkMs);
        if ("refusal" in checked) return { outcome: "failed", error: checked.refusal };
        return sender
          ? await sender(await markApproveOnCard(checked.delivery), { deadline })
          : { outcome: "failed", error: `No ${delivery.platform} push credentials configured` };
      };
      const result = await send().catch((error: unknown) => ({
        outcome: "retry" as const,
        error: String(error),
      }));
      const outcome =
        result.outcome === "retry" && delivery.attempts >= MAX_ATTEMPTS ? "failed" : result.outcome;
      if (outcome === "delivered") delivered += 1;
      else if (!HELD_BACK.has(result.error ?? ""))
        deps.observability?.warn("Native push not delivered", {
          platform: delivery.platform,
          outcome,
          error: result.error,
        });
      const retrySeconds = Math.min(3600, 5 * 2 ** delivery.attempts);
      await settleNativePushDelivery(deps.db, {
        claimId,
        deliveryId: delivery.deliveryId,
        outcome,
        error: result.error ?? null,
        retrySeconds,
      });
      if (outcome === "retry") {
        // Each failed push reports its own due time: with only the earliest,
        // a later one waited for the pump's idle cap instead.
        retryAts.add(Date.now() + retrySeconds * 1000);
      }
    }),
  );
  return { claimed: claimed.length, delivered, retryAts: [...retryAts].sort((a, b) => a - b) };
}

/**
 * Claims queued pushes every second while there are some; when idle it waits
 * for the database's hint that a push was queued (see `startWakeablePump`).
 */
export function startNativePushDispatchPump(deps: NativePushDispatchDeps): () => Promise<void> {
  const senders = deps.senders ?? configuredNativePushSenders(deps.settings);
  let prunedAt = Date.now();
  return startWakeablePump({
    queues: ["native_push"],
    source: sessionListChangesFor(deps.db),
    intervalMs: POLL_INTERVAL_MS,
    // A held reply push (1987) hints when it comes due.
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.native_push),
    pass: async (context) => {
      try {
        const { claimed, retryAts } = await drainNativePushDeliveries({ ...deps, senders });
        for (const at of retryAts) context.retryAt(at);
        if (claimed > 0) deps.observability?.info("Native push batch", { claimed });
        if (Date.now() - prunedAt >= PRUNE_EVERY_MS) {
          prunedAt = Date.now();
          await pruneNativePushDeliveries(deps.db);
        }
        return claimed > 0;
      } catch (error) {
        deps.observability?.error("Native push dispatch failed", { error: String(error) });
        return true;
      }
    },
  });
}
