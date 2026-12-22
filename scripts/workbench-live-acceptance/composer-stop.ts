import { isRecord } from "@opengeni/contracts/values";
import type { OpenGeniClient } from "@opengeni/sdk";
import type { Page } from "playwright";
import { sessionControlPath } from "./access";
import { CONTROL_CANCELLATION_WORST_MS, CONTROL_FIXTURE_READY_MS } from "./constants";
import { isRunningControlCommandMarkerEvent } from "./control-cancellation";
import { controlFailureDetail } from "./control-diagnostics";
import { controlFixturePrompt } from "./control-fixture";
import { listAllSessionEventsAfter, waitForSessionEvent, waitForSettled } from "./events";
import { waitForUi } from "./page";

/**
 * How long the Stop test command sleeps: well past the time the script may
 * take to queue the waiting message and reach Stop. The quiet window after
 * Stop outlasts it.
 */
export const STOP_FIXTURE_SLEEP_SECONDS = 90;

const STOP_QUIET_MARGIN_MS = 15_000;

/** The Stop test command: prints its marker, then sleeps. It writes nothing. */
export function stopFixtureCommand(marker: string): string {
  if (!/^OPENGENI_WORKBENCH_[A-Z0-9_]+$/.test(marker)) {
    throw new Error("invalid owned Stop fixture identity");
  }
  return `printf '%s\\n' 'STOP_READY_${marker}'; sleep ${STOP_FIXTURE_SLEEP_SECONDS}`;
}

/** The composer's Stop: a POST to the session control route with action stop. */
export function isLiveStopSubmission(
  response: { url(): string; request(): { method(): string; postDataJSON(): unknown } },
  workspaceId: string,
  sessionId: string,
): boolean {
  if (response.request().method() !== "POST") return false;
  let path: string;
  try {
    path = new URL(response.url()).pathname;
  } catch {
    return false;
  }
  if (path !== sessionControlPath(workspaceId, sessionId)) return false;
  try {
    return (response.request().postDataJSON() as any)?.action === "stop";
  } catch {
    return false;
  }
}

/**
 * Why a Stop response does not prove the run was stopped, or null. Stop ends
 * the running turn but never pauses the workstream. Its cancelledTurnCount
 * counts only parked turns: the worker settles the running turn, and the
 * waiting message goes back to the composer.
 */
export function liveStopReceiptProblem(result: unknown): string | null {
  if (
    !isRecord(result) ||
    !isRecord(result.receipt) ||
    typeof result.receipt.id !== "string" ||
    result.receipt.action !== "session.stop"
  ) {
    return "live Stop returned a malformed receipt";
  }
  if (!isRecord(result.effectiveControl) || result.effectiveControl.state !== "active") {
    return "live Stop left the workstream in a state other than active";
  }
  if (typeof result.interruptionCount !== "number" || result.interruptionCount < 1) {
    return "live Stop did not interrupt the running attempt";
  }
  return null;
}

/**
 * Proves the hosted composer's real run control: Stop on a live run ends the
 * running turn as stopped, puts the waiting message back in the composer, and
 * leaves the chat idle with nothing starting again, even after the stopped
 * command would have finished.
 */
export async function proveLiveComposerStop(input: {
  client: OpenGeniClient;
  page: Page;
  workspaceId: string;
  sessionId: string;
  marker: string;
  sessionTimeoutMs: number;
}): Promise<void> {
  const { client, page, workspaceId, sessionId, marker, sessionTimeoutMs } = input;
  const before = await client.getSession(workspaceId, sessionId);
  if (before.status !== "idle") throw new Error(`Stop began with the chat ${before.status}`);
  const afterSequence = before.lastSequence;
  const stopMarker = `STOP_READY_${marker}`;
  await client.sendMessage(workspaceId, sessionId, {
    text: controlFixturePrompt(stopFixtureCommand(marker)),
    controlEtag: (await client.getQueue(workspaceId, sessionId)).effectiveControl.controlEtag,
    clientEventId: `workbench-stop-initial:${crypto.randomUUID()}`,
  });
  const ready = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    afterSequence,
    CONTROL_FIXTURE_READY_MS,
    (event) => isRunningControlCommandMarkerEvent(event, stopMarker),
    "the running Stop test command marker",
  );
  if (!ready.turnId) throw new Error("Stop test output was not bound to its turn");
  const stoppedTurnId = ready.turnId;
  const commandEndsAt = performance.now() + STOP_FIXTURE_SLEEP_SECONDS * 1_000;

  // A message sent while the run works waits in the queue; Stop returns it to
  // its sender's composer.
  const waitingText = `Waiting message ${marker}: reply only STOP_WAITING_${marker}.`;
  await client.sendMessage(workspaceId, sessionId, {
    text: waitingText,
    controlEtag: (await client.getQueue(workspaceId, sessionId)).effectiveControl.controlEtag,
    clientEventId: `workbench-stop-waiting:${crypto.randomUUID()}`,
  });
  const queueDeadline = Date.now() + 15_000;
  let waitingTurnId: string | null = null;
  while (Date.now() < queueDeadline && waitingTurnId === null) {
    const items = (await client.getQueue(workspaceId, sessionId)).items;
    if (items.length === 1 && items[0]!.id !== stoppedTurnId) waitingTurnId = items[0]!.id;
    else await Bun.sleep(500);
  }
  if (waitingTurnId === null) throw new Error("the waiting message did not wait in the queue");

  const composer = page.getByLabel("Message the agent");
  const stopButton = page.locator("[data-og-composer-stop]");
  await stopButton.waitFor({ state: "visible", timeout: 30_000 });
  if ((await stopButton.getAttribute("aria-label")) !== "Stop") {
    throw new Error("the composer's run control is not labelled Stop");
  }
  const stopResponsePromise = page.waitForResponse(
    (response) => isLiveStopSubmission(response, workspaceId, sessionId),
    { timeout: 30_000 },
  );
  await stopButton.click();
  const stopResponse = await stopResponsePromise;
  if (stopResponse.status() !== 200) {
    throw new Error(`live Stop returned ${await controlFailureDetail(stopResponse)}`);
  }
  const stopResult = (await stopResponse.json()) as any;
  const receiptProblem = liveStopReceiptProblem(stopResult);
  if (receiptProblem) throw new Error(receiptProblem);
  const operationId = stopResult.receipt.id as string;

  // The Stop transaction marks the chat stopped under this operation; the
  // worker then settles the running turn as stopped.
  await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    ready.sequence,
    CONTROL_CANCELLATION_WORST_MS,
    (event) =>
      event.type === "session.status.changed" &&
      isRecord(event.payload) &&
      event.payload.reason === "stopped" &&
      event.payload.operationId === operationId,
    "the chat marked stopped by this Stop",
  );
  await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    ready.sequence,
    CONTROL_CANCELLATION_WORST_MS,
    (event) =>
      event.type === "turn.cancelled" &&
      event.turnId === stoppedTurnId &&
      isRecord(event.payload) &&
      event.payload.reason === "stopped",
    "the running turn ended as stopped",
  );
  await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    ready.sequence,
    CONTROL_CANCELLATION_WORST_MS,
    (event) =>
      event.type === "session.queue.changed" &&
      event.turnId === waitingTurnId &&
      isRecord(event.payload) &&
      event.payload.operation === "edit" &&
      event.payload.reason === "stopped",
    "the waiting message returned to the composer",
  );
  const settled = await waitForSettled(client, workspaceId, sessionId, sessionTimeoutMs);
  if (settled.status !== "idle") throw new Error(`the stopped chat ended ${settled.status}`);
  const draft = await client.getComposerDraft(workspaceId, sessionId);
  if (!draft.text.includes(waitingText)) {
    throw new Error("Stop did not return the waiting message to the composer draft");
  }
  await waitForUi(
    async () => (await composer.inputValue()).includes(waitingText),
    20_000,
    "the composer to show the waiting message Stop returned",
  );

  // Nothing starts again, not even once the stopped command would have ended.
  await Bun.sleep(Math.max(0, commandEndsAt - performance.now()) + STOP_QUIET_MARGIN_MS);
  const after = await client.getSession(workspaceId, sessionId);
  if (after.status !== "idle") throw new Error(`the stopped chat restarted (${after.status})`);
  const restarted = (
    await listAllSessionEventsAfter(client, workspaceId, sessionId, ready.sequence)
  ).find((event) => event.type === "turn.started");
  if (restarted) throw new Error("a turn started after Stop without a new message");
  if ((await client.getQueue(workspaceId, sessionId)).items.length !== 0) {
    throw new Error("work is waiting in the queue after Stop");
  }

  // Leave the composer empty for the rest of the run.
  await composer.fill("");
  await waitForUi(
    async () => (await client.getComposerDraft(workspaceId, sessionId)).text === "",
    20_000,
    "the cleared composer draft to save",
  );
  // With an empty composer, Stop shows only while the chat works.
  await waitForUi(
    async () => (await stopButton.count()) === 0,
    10_000,
    "the composer to stop offering Stop on the idle chat",
  );
}
