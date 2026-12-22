import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import { controlPayload, controlSettledStatuses } from "./control-fixture";

// The session page persists drafts, so its Steer (Cmd/Ctrl+Enter or the Steer
// button) submits the draft with delivery "steer"; hosts without durable
// drafts call /steer directly. Both return the same accepted Steer receipt.
export function isLiveSteerSubmission(
  response: { url(): string; request(): { method(): string; postDataJSON(): unknown } },
  workspaceId: string,
  sessionId: string,
): boolean {
  if (response.request().method() !== "POST") return false;
  const base =
    "/v1/workspaces/" +
    encodeURIComponent(workspaceId) +
    "/sessions/" +
    encodeURIComponent(sessionId);
  let path: string;
  try {
    path = new URL(response.url()).pathname;
  } catch {
    return false;
  }
  if (path === base + "/steer") return true;
  if (path !== base + "/composer-draft/submit") return false;
  try {
    return (response.request().postDataJSON() as any)?.delivery === "steer";
  } catch {
    return false;
  }
}

function isSteerHandoverSupersede(event: SessionEvent, turnId: string, attemptId: string): boolean {
  const payload = controlPayload(event);
  return (
    event.type === "turn.superseded" &&
    event.turnId === turnId &&
    event.turnAttemptId === attemptId &&
    payload.reason === "steer" &&
    payload.atModelStep === true
  );
}

export function steerPredecessorSettlement(
  turnId: string,
  attemptId: string,
): (event: SessionEvent) => boolean {
  let handedOver = false;
  return (event: SessionEvent): boolean => {
    if (event.turnId !== turnId || event.turnAttemptId !== attemptId) return false;
    const payload = controlPayload(event);
    if (event.type === "session.queue.changed")
      return payload.operation === "attempt_quiesced" && payload.attemptId === attemptId;
    if (isSteerHandoverSupersede(event, turnId, attemptId)) {
      handedOver = true;
      return false;
    }
    return handedOver && event.type === "session.status.changed" && payload.status === "queued";
  };
}

export function isSteerHandoverSettlement(event: SessionEvent): boolean {
  return event.type === "session.status.changed" && controlPayload(event).status === "queued";
}

export function isSteerHandoverFence(
  events: readonly SessionEvent[],
  quiesced: SessionEvent,
  control: SessionEvent,
): boolean {
  if (!isSteerHandoverSettlement(quiesced) || !quiesced.turnId || !quiesced.turnAttemptId)
    return false;
  const supersedes = events.filter(
    (event) =>
      event.turnId === quiesced.turnId &&
      event.turnAttemptId === quiesced.turnAttemptId &&
      event.type === "turn.superseded",
  );
  return (
    supersedes.length === 1 &&
    isSteerHandoverSupersede(supersedes[0]!, quiesced.turnId, quiesced.turnAttemptId) &&
    supersedes[0]!.sequence > control.sequence &&
    supersedes[0]!.sequence < quiesced.sequence &&
    !events.some(
      (event) =>
        event.turnId === quiesced.turnId &&
        event.turnAttemptId === quiesced.turnAttemptId &&
        event.sequence > supersedes[0]!.sequence &&
        event.sequence < quiesced.sequence,
    )
  );
}

// Steer only means something while the predecessor turn still runs. Wait until
// the API reports that exact turn active and the composer offers Steer as its
// Cmd/Ctrl+Enter choice; fail clearly if the turn already ended.
export async function assertSteerablePredecessor(
  client: Pick<OpenGeniClient, "getSession">,
  page: { locator(selector: string): any },
  workspaceId: string,
  sessionId: string,
  predecessorTurnId: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const session: any = await client.getSession(workspaceId, sessionId);
    const activeTurnId = typeof session.activeTurnId === "string" ? session.activeTurnId : null;
    if (
      controlSettledStatuses.has(session.status) ||
      (activeTurnId !== null && activeTurnId !== predecessorTurnId)
    ) {
      throw new Error(
        "the Steer target turn ended before the harness could Steer (session " +
          String(session.status) +
          ", active turn " +
          String(activeTurnId ?? "none") +
          ")",
      );
    }
    const alternate = page.locator("[data-og-composer-alternate-send]");
    const alternateSend: string | null =
      (await alternate.count()) === 1 && (await alternate.isVisible())
        ? await alternate.getAttribute("data-analytics-action")
        : null;
    if (alternateSend === "queue") {
      throw new Error(
        "the composer offers Queue as its Cmd/Ctrl+Enter choice (busy Send steers), so the keyboard cannot Steer",
      );
    }
    if (activeTurnId === predecessorTurnId && alternateSend === "steer") return;
    if (Date.now() >= deadline) {
      throw new Error(
        "the composer did not offer Steer for the running predecessor (session " +
          String(session.status) +
          ", active turn " +
          String(activeTurnId ?? "none") +
          ", composer choice " +
          String(alternateSend ?? "none") +
          ")",
      );
    }
    await new Promise((wake) => setTimeout(wake, 250));
  }
}
