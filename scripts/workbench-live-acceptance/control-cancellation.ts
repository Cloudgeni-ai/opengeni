import { isRecord } from "@opengeni/contracts/values";
import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import { writeFile } from "node:fs/promises";
import type { Locator, Page } from "playwright";
import { CONTROL_CANCELLATION_WORST_MS, CONTROL_FIXTURE_READY_MS } from "./constants";
import {
  adoptedControlCommands,
  assertAdoptedControlFixtureInvocation,
  assertControlFixtureCustody,
  controlFixtureCustody,
  registerControlFixtureCustody,
} from "./control-custody";
import { controlFailureDetail } from "./control-diagnostics";
import {
  controlFixturePrompt,
  controlFixtureReadyLabel,
  installControlFixture,
  releaseSteerControlFixture,
} from "./control-fixture";
import {
  controlCancellationTimelineMs,
  listAllSessionEventsAfter,
  waitForCaptureTurn,
  waitForSessionEvent,
  waitForSettled,
} from "./events";
import { readFixtureEventPage } from "./fixture";
import {
  assertSteerablePredecessor,
  isLiveSteerSubmission,
  isSteerHandoverSettlement,
  steerPredecessorSettlement,
} from "./steering";

type ControlCancellationPartialEvidence = {
  schemaVersion: "opengeni/workbench-control-cancellation-partial/v2";
  control: "Steer" | "Pause";
  iteration: number | null;
  stage: "control-committed" | "physical-fence-observed";
  recordedAt: string;
  committedAt: string;
  predecessorTurnId: string;
  predecessorAttemptId: string;
  replacementTurnId: string | null;
  controlRequestedSequence: number | null;
  quiescedAt: string | null;
  quiescedSequence: number | null;
  replacementStartedAt: string | null;
  replacementStartedSequence: number | null;
  physicalQuiescenceMs: number | null;
  replacementStartedMs: number | null;
  stoppingStateRendered: boolean | null;
  stoppingStateText: string;
};

export type CancelledPredecessorFence = {
  control: "Steer" | "Pause";
  controlRequestedSequence: number;
  physicallyStoppedSequence: number;
  /** Sequence of the control plane's own paused_recovery_settled event, once seen. */
  pausedRecoverySettledSequence?: number;
};

export type ControlCancellationAudit = {
  cursor: number;
  evidencePath: string;
  fences: Map<string, CancelledPredecessorFence>;
};

export async function writeControlCancellationPartialEvidence(
  audit: ControlCancellationAudit,
  evidence: Omit<ControlCancellationPartialEvidence, "schemaVersion" | "recordedAt">,
): Promise<void> {
  await writeFile(
    audit.evidencePath,
    JSON.stringify(
      {
        schemaVersion: "opengeni/workbench-control-cancellation-partial/v2",
        recordedAt: new Date().toISOString(),
        ...evidence,
      } satisfies ControlCancellationPartialEvidence,
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
}

export async function startStoppingStateObservation(
  page: Page,
  control: "steer" | "pause",
): Promise<void> {
  await page.evaluate((observedControl) => {
    const key = "__opengeniAcceptanceStoppingStateObservationV2";
    type BrowserObservation = {
      visible: boolean;
      text: string;
      observer: MutationObserver | null;
      record: () => boolean;
    };
    const root = window as unknown as Record<string, BrowserObservation | undefined>;
    root[key]?.observer?.disconnect();
    const expectedCopy =
      observedControl === "steer"
        ? /Stopping previous (?:work|attempt)|Previous work stopping/
        : /Stopping current (?:work|attempt)|Current work stopping/;
    const observation: BrowserObservation = {
      visible: false,
      text: "",
      observer: null,
      record: () => false,
    };
    observation.record = (): boolean => {
      const element = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="session-chrome-stopping"], [data-testid="stopping-previous-attempt"]',
        ),
      ).find((candidate) => {
        if (!expectedCopy.test(candidate.textContent ?? "")) return false;
        const candidateStyle = getComputedStyle(candidate);
        return (
          candidateStyle.display !== "none" &&
          candidateStyle.visibility !== "hidden" &&
          candidateStyle.visibility !== "collapse" &&
          candidate.getClientRects().length > 0
        );
      });
      const text = element?.textContent ?? "";
      if (!element || !expectedCopy.test(text)) return false;
      const style = getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        element.getClientRects().length === 0
      ) {
        return false;
      }
      observation.visible = true;
      observation.text = text;
      return true;
    };
    root[key] = observation;
    if (observation.record()) return;
    observation.observer = new MutationObserver(() => {
      if (!observation.record()) return;
      observation.observer?.disconnect();
    });
    observation.observer.observe(document.documentElement, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
  }, control);
}

export async function finishStoppingStateObservation(
  page: Page,
): Promise<{ visible: boolean; text: string }> {
  return await page.evaluate(() => {
    const key = "__opengeniAcceptanceStoppingStateObservationV2";
    type BrowserObservation = {
      visible: boolean;
      text: string;
      observer: MutationObserver | null;
      record: () => boolean;
    };
    const root = window as unknown as Record<string, BrowserObservation | undefined>;
    const observation = root[key];
    observation?.record();
    observation?.observer?.disconnect();
    delete root[key];
    return { visible: observation?.visible ?? false, text: observation?.text ?? "" };
  });
}

export function classifyControlCommandMarkerEvent(
  event: Pick<SessionEvent, "type" | "payload">,
  marker: string,
): "running" | "completed" | "malformed" | null {
  if (event.type !== "agent.toolCall.output" || !isRecord(event.payload)) return null;
  const output = event.payload.output;
  if (typeof output !== "string" || !output.includes(marker)) return null;
  const running = /^Process running with session ID [1-9][0-9]*$/mu.test(output);
  const completed = /^Process exited with code -?[0-9]+$/mu.test(output);
  if (running && !completed) return "running";
  if (completed && !running) return "completed";
  return "malformed";
}

export function isRunningControlCommandMarkerEvent(event: SessionEvent, marker: string): boolean {
  const state = classifyControlCommandMarkerEvent(event, marker);
  if (state === "completed") {
    throw new Error("the cancellation fixture command completed before control was requested");
  }
  if (state === "malformed") {
    throw new Error("the cancellation fixture command marker had no running-process receipt");
  }
  return state === "running";
}

/** Stopping copy for each control: SessionChrome's chip, or the queue's own
 * status. Neither control's copy matches the other's, and the optimistic
 * "Changing direction" state matches neither. The in-page observer repeats
 * these patterns because it runs in the browser. */
export const LIVE_STOPPING_STATE_PATTERN = {
  steer: /Stopping previous (?:work|attempt)|Previous work stopping/,
  pause: /Stopping current (?:work|attempt)|Current work stopping/,
} as const;

/** Every element that can render a stopping state. */
export const LIVE_STOPPING_SURFACES =
  '[data-testid="session-chrome-stopping"], [data-testid="stopping-previous-attempt"]';

/**
 * The production session route renders control state in SessionChrome and the
 * queue. Match their stable test ids and this control's stopping copy.
 */
export function liveStoppingStateLocator(
  page: Pick<Page, "locator">,
  control: "steer" | "pause",
): Locator {
  // Every rendered stopping surface for this control must clear, so wait on
  // the last match: hidden resolves only once no matching surface remains.
  return page
    .locator(LIVE_STOPPING_SURFACES)
    .filter({ hasText: LIVE_STOPPING_STATE_PATTERN[control] })
    .last();
}

export async function proveLiveSteerCancellation(input: {
  client: OpenGeniClient;
  page: Page;
  workspaceId: string;
  sessionId: string;
  marker: string;
  iteration: number;
  verifyReplacementCapture: boolean;
  audit: ControlCancellationAudit;
  sessionTimeoutMs: number;
}): Promise<number> {
  const {
    client,
    page,
    workspaceId,
    sessionId,
    marker,
    iteration,
    verifyReplacementCapture,
    audit,
    sessionTimeoutMs,
  } = input;
  const afterSequence = (await client.getSession(workspaceId, sessionId)).lastSequence;
  const controlMarker = `CONTROL_READY_${marker}_${iteration}`;
  const terminalCommand = await installControlFixture(
    client,
    workspaceId,
    sessionId,
    marker,
    "steer",
    iteration,
  );
  const queue = await client.getQueue(workspaceId, sessionId);
  const initialAccepted = await client.sendMessage(workspaceId, sessionId, {
    text: controlFixturePrompt(terminalCommand),
    controlEtag: queue.effectiveControl.controlEtag,
    clientEventId: `workbench-control-initial:${crypto.randomUUID()}`,
  });
  const ready = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    afterSequence,
    CONTROL_FIXTURE_READY_MS,
    (event) => isRunningControlCommandMarkerEvent(event, controlMarker),
    controlFixtureReadyLabel("Steer"),
  );
  if (!ready.turnId || !ready.turnAttemptId) {
    throw new Error("control fixture output was not bound to its owning turn attempt");
  }
  assertAdoptedControlFixtureInvocation(
    await listAllSessionEventsAfter(client, workspaceId, sessionId, afterSequence),
    ready,
    terminalCommand,
    initialAccepted.id,
    "Steer",
    adoptedControlCommands(controlFixtureCustody.get(audit)),
  );
  const predecessorTurnId = ready.turnId;
  const predecessorAttemptId = ready.turnAttemptId;
  const predecessorStarted = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    afterSequence,
    10_000,
    (event) => event.type === "turn.started" && event.turnId === predecessorTurnId,
    "the predecessor turn start",
  );
  if (predecessorStarted.sequence >= ready.sequence) {
    throw new Error("control fixture output preceded its turn.start ownership event");
  }
  const initialEvents = await listAllSessionEventsAfter(
    client,
    workspaceId,
    sessionId,
    afterSequence,
  );
  if (!initialEvents.some((event) => event.id === initialAccepted.id)) {
    throw new Error("the initial control fixture prompt disappeared from canonical history");
  }

  const composer = page.getByLabel("Message the agent");
  await composer.waitFor({ timeout: 20_000 });
  const replacementCaptureOwnershipCommandV1 = `test "$(find steer-stress -type f | wc -l)" -ge 4350 && printf 'REPLACEMENT_CAPTURE_READY_${marker}_${iteration}\n'`;
  await composer.fill(
    [
      "Run exactly one terminal command and do nothing else before replying.",
      "Ignore background command completion notices.",
      "The command is read-only and proves the replacement owns the live workspace.",
      "```bash",
      replacementCaptureOwnershipCommandV1,
      "```",
      `Then reply exactly REPLACED_${marker}.`,
    ].join("\n"),
  );
  await assertSteerablePredecessor(client, page, workspaceId, sessionId, predecessorTurnId);
  const stoppingState = liveStoppingStateLocator(page, "steer");
  await startStoppingStateObservation(page, "steer"); // Steer full-fence observer
  const steerResponsePromise = page.waitForResponse(
    (response) => isLiveSteerSubmission(response, workspaceId, sessionId),
    { timeout: 30_000 },
  );
  await composer.press("Control+Enter");
  const steerResponse = await steerResponsePromise;
  if (steerResponse.status() !== 202) {
    throw new Error(`live Steer returned ${await controlFailureDetail(steerResponse)}`);
  }
  const steerResult = (await steerResponse.json()) as unknown;
  if (!isRecord(steerResult) || !isRecord(steerResult.accepted) || !isRecord(steerResult.turn)) {
    throw new Error("live Steer returned a malformed receipt");
  }
  const replacementTurnId = steerResult.turn.id;
  const committedAt = Date.parse(String(steerResult.accepted.occurredAt));
  if (typeof replacementTurnId !== "string" || !Number.isFinite(committedAt)) {
    throw new Error("live Steer receipt omitted its turn identity or commit time");
  }
  await writeControlCancellationPartialEvidence(audit, {
    control: "Steer",
    iteration,
    stage: "control-committed",
    committedAt: new Date(committedAt).toISOString(),
    predecessorTurnId,
    predecessorAttemptId,
    replacementTurnId,
    controlRequestedSequence: null,
    quiescedAt: null,
    quiescedSequence: null,
    replacementStartedAt: null,
    replacementStartedSequence: null,
    physicalQuiescenceMs: null,
    replacementStartedMs: null,
    stoppingStateRendered: null,
    stoppingStateText: "",
  });
  const observationDeadline = performance.now() + CONTROL_CANCELLATION_WORST_MS;
  const remainingBudgetMs = (label: string): number => {
    const remaining = Math.ceil(observationDeadline - performance.now());
    if (remaining <= 0) {
      throw new Error(
        `Steer ${label} exhausted the shared ${CONTROL_CANCELLATION_WORST_MS}ms control budget`,
      );
    }
    return remaining;
  };
  const quiesced = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    ready.sequence,
    remainingBudgetMs("physical quiescence"),
    steerPredecessorSettlement(predecessorTurnId, predecessorAttemptId),
    "predecessor Steer handover or physical quiescence inside the shared control budget",
  );
  const replacementStarted = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    quiesced.sequence,
    remainingBudgetMs("replacement admission"),
    (event) => event.type === "turn.started" && event.turnId === replacementTurnId,
    "replacement turn start inside the shared control budget",
  );
  const cancellationTimeline = controlCancellationTimelineMs(
    committedAt,
    Date.parse(quiesced.occurredAt),
    Date.parse(replacementStarted.occurredAt),
  );
  const renderedStoppingState = await finishStoppingStateObservation(page);
  await writeControlCancellationPartialEvidence(audit, {
    control: "Steer",
    iteration,
    stage: "physical-fence-observed",
    committedAt: new Date(committedAt).toISOString(),
    predecessorTurnId,
    predecessorAttemptId,
    replacementTurnId,
    controlRequestedSequence: null,
    quiescedAt: quiesced.occurredAt,
    quiescedSequence: quiesced.sequence,
    replacementStartedAt: replacementStarted.occurredAt,
    replacementStartedSequence: replacementStarted.sequence,
    physicalQuiescenceMs: cancellationTimeline.physicalQuiescenceMs,
    replacementStartedMs: cancellationTimeline.replacementStartedMs,
    stoppingStateRendered: renderedStoppingState.visible,
    stoppingStateText: renderedStoppingState.text,
  });
  if (cancellationTimeline.physicalQuiescenceMs > CONTROL_CANCELLATION_WORST_MS) {
    throw new Error(
      `Steer physical cancellation took ${cancellationTimeline.physicalQuiescenceMs}ms; budget is ${CONTROL_CANCELLATION_WORST_MS}ms`,
    );
  }
  if (cancellationTimeline.replacementStartedMs > CONTROL_CANCELLATION_WORST_MS) {
    throw new Error(
      `Steer replacement took ${cancellationTimeline.replacementStartedMs}ms; budget is ${CONTROL_CANCELLATION_WORST_MS}ms`,
    );
  }
  if (
    !isSteerHandoverSettlement(quiesced) &&
    cancellationTimeline.physicalQuiescenceMs > 100 &&
    !renderedStoppingState.visible
  ) {
    throw new Error(
      `Steer spent ${cancellationTimeline.physicalQuiescenceMs}ms behind the physical fence without rendering its stopping state`,
    );
  }
  await stoppingState.waitFor({ state: "hidden", timeout: 5_000 });

  const settled = await waitForSettled(client, workspaceId, sessionId, sessionTimeoutMs);
  if (settled.status !== "idle") {
    throw new Error(`replacement Steer ended in ${settled.status}`);
  }
  await releaseSteerControlFixture(client, workspaceId, sessionId, marker, iteration);
  await Bun.sleep(500);
  const finalEvents = await listAllSessionEventsAfter(
    client,
    workspaceId,
    sessionId,
    afterSequence,
  );
  if (
    !finalEvents.some(
      (event) => event.type === "turn.superseded" && event.turnId === predecessorTurnId,
    )
  ) {
    throw new Error("predecessor turn was not durably superseded");
  }
  const steerRequested = finalEvents.find(
    (event) =>
      event.type === "session.control.steer_requested" &&
      isRecord(event.payload) &&
      event.payload.targetTurnId === replacementTurnId &&
      event.payload.replacedTurnId === predecessorTurnId,
  );
  if (!steerRequested) {
    throw new Error("Steer receipt had no matching durable control-request event");
  }
  if (
    quiesced.sequence <= steerRequested.sequence ||
    quiesced.sequence >= replacementStarted.sequence
  ) {
    throw new Error("Steer quiescence receipt was outside its control-to-replacement fence");
  }
  registerControlFixtureCustody(audit, {
    mode: "steer",
    afterSequence,
    acceptedEventId: initialAccepted.id,
    ready,
    command: terminalCommand,
    control: steerRequested,
    quiesced,
    replacementTurnId,
    replacementCommand: replacementCaptureOwnershipCommandV1,
    replacementOutput: "REPLACEMENT_CAPTURE_READY_" + marker + "_" + iteration + "\n",
  });
  assertControlFixtureCustody(
    finalEvents,
    controlFixtureCustody.get(audit)!.slice(-1),
    controlFixtureCustody.get(audit)!.slice(0, -1),
  );
  audit.fences.set(predecessorAttemptId, {
    control: "Steer",
    controlRequestedSequence: steerRequested.sequence,
    physicallyStoppedSequence: quiesced.sequence,
  });
  await auditCancelledPredecessorEvents(client, workspaceId, sessionId, audit);
  if (verifyReplacementCapture) {
    const replacementCapture = await waitForCaptureTurn(
      client,
      workspaceId,
      sessionId,
      replacementTurnId,
      sessionTimeoutMs,
    );
    if (replacementCapture.stats.treeEntryCount < 4_500) {
      throw new Error(
        `replacement capture indexed only ${replacementCapture.stats.treeEntryCount} stress-tree entries`,
      );
    }
    const replacementCapturePerformancePolicyV1 =
      "contracted-user-visible-budgets-with-bounded-authoritative-availability-v1";
    if (
      !Number.isFinite(replacementCapture.stats.durationMs) ||
      replacementCapture.stats.durationMs < 0
    ) {
      throw new Error(
        `replacement capture reported invalid duration ${replacementCapture.stats.durationMs}ms under ${replacementCapturePerformancePolicyV1}`,
      );
    }
  }
  return cancellationTimeline.replacementStartedMs;
}

export async function auditCancelledPredecessorEvents(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  audit: ControlCancellationAudit,
): Promise<void> {
  while (true) {
    const page = await readFixtureEventPage(client, workspaceId, sessionId, audit.cursor);
    for (const event of page.events) assertCancelledPredecessorEvent(event, audit.fences);
    audit.cursor = page.nextAfter;
    if (!page.hasMore) return;
  }
}

type CancelledPredecessorAuditEvent = Pick<
  SessionEvent,
  "sequence" | "type" | "payload" | "clientEventId" | "turnId" | "turnAttemptId" | "turnAssociation"
>;

/**
 * Pausing a turn parks it `recovering` and, in the same commit that records
 * the attempt quiesced, the control plane settles the session `idle` with
 * reason `paused_recovery_settled` (packages/db, docs/run-lifecycle.md). That
 * row carries the fenced attempt's id but is the control plane's own write,
 * not a late write by the cancelled worker, so it is the one event exempt
 * from the post-stop fence, and only once per fenced attempt.
 */
function isPausedRecoverySettlement(
  event: CancelledPredecessorAuditEvent,
  fence: CancelledPredecessorFence,
): boolean {
  return (
    fence.control === "Pause" &&
    fence.pausedRecoverySettledSequence === undefined &&
    event.type === "session.status.changed" &&
    (event.turnAssociation ?? null) === null &&
    event.clientEventId === `opengeni:paused-recovery-settled:${event.turnAttemptId}` &&
    isRecord(event.payload) &&
    event.payload.status === "idle" &&
    event.payload.reason === "paused_recovery_settled"
  );
}

export function assertCancelledPredecessorEvent(
  event: CancelledPredecessorAuditEvent,
  fences: ReadonlyMap<string, CancelledPredecessorFence>,
): void {
  const fence = event.turnAttemptId ? fences.get(event.turnAttemptId) : undefined;
  if (!fence) return;
  if (
    event.sequence > fence.controlRequestedSequence &&
    event.type.startsWith("workspace.revision.")
  ) {
    throw new Error(
      `cancelled predecessor ${event.turnId} committed forbidden ${event.type} after ${fence.control} acceptance`,
    );
  }
  if (event.sequence <= fence.physicallyStoppedSequence) return;
  if (event.turnAssociation === "late_rejected") return;
  if (isPausedRecoverySettlement(event, fence)) {
    fence.pausedRecoverySettledSequence = event.sequence;
    return;
  }
  throw new Error(
    `cancelled predecessor ${event.turnId} emitted authoritative ${event.type} after ${fence.control} physical cancellation`,
  );
}
