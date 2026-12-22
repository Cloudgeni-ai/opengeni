import { isRecord } from "@opengeni/contracts/values";
import type { OpenGeniClient } from "@opengeni/sdk";
import type { Page } from "playwright";
import { sessionControlUrl } from "./access";
import {
  CONTROL_CANCELLATION_WORST_MS,
  CONTROL_FIXTURE_READY_MS,
  PAUSE_FIXTURE_DELAYED_WRITE_SECONDS,
  PAUSE_ZOMBIE_PROBE_MARGIN_MS,
} from "./constants";
import {
  type ControlCancellationAudit,
  LIVE_STOPPING_STATE_PATTERN,
  auditCancelledPredecessorEvents,
  finishStoppingStateObservation,
  isRunningControlCommandMarkerEvent,
  liveStoppingStateLocator,
  startStoppingStateObservation,
  writeControlCancellationPartialEvidence,
} from "./control-cancellation";
import {
  type ControlFixtureCustody,
  adoptedControlCommands,
  assertAdoptedControlFixtureInvocation,
  controlFixtureCustody,
  registerControlFixtureCustody,
} from "./control-custody";
import {
  PAUSE_QUEUE_RECONCILE_REQUIRED_AFTER_MS,
  controlFailureDetail,
  observeStoppingQueueSnapshots,
} from "./control-diagnostics";
import {
  controlFixturePrompt,
  controlFixtureReadyLabel,
  installControlFixture,
} from "./control-fixture";
import {
  controlCancellationDurationMs,
  listAllSessionEventsAfter,
  waitForSessionEvent,
  waitForSettled,
} from "./events";

export async function proveLivePauseCancellation(input: {
  client: OpenGeniClient;
  page: Page;
  apiUrl: string;
  appMutationHeaders: () => Record<string, string> | null;
  workspaceId: string;
  sessionId: string;
  marker: string;
  audit: ControlCancellationAudit;
  sessionTimeoutMs: number;
}): Promise<number> {
  const { client, page, apiUrl, workspaceId, sessionId, marker, audit, sessionTimeoutMs } = input;
  const terminalCommand = await installControlFixture(
    client,
    workspaceId,
    sessionId,
    marker,
    "pause",
    0,
  );

  const afterSequence = (await client.getSession(workspaceId, sessionId)).lastSequence;
  const controlMarker = `PAUSE_READY_${marker}`;
  const zombiePath = "pause-stress/zombie-pause.txt";
  // The first execution leaves `claimed` behind before it blocks. If recovery
  // resumes the interrupted logical turn, a repeated exact command takes the
  // safe branch and cannot manufacture a false zombie after Resume.
  const pauseAccepted = await client.sendMessage(workspaceId, sessionId, {
    text: controlFixturePrompt(terminalCommand),
    controlEtag: (await client.getQueue(workspaceId, sessionId)).effectiveControl.controlEtag,
    clientEventId: `workbench-pause-initial:${crypto.randomUUID()}`,
  });
  const ready = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    afterSequence,
    CONTROL_FIXTURE_READY_MS,
    (event) => isRunningControlCommandMarkerEvent(event, controlMarker),
    controlFixtureReadyLabel("Pause"),
  );
  // The fixture prints its marker immediately before its delayed-write sleep.
  const pauseZombieProbeAt =
    performance.now() + PAUSE_FIXTURE_DELAYED_WRITE_SECONDS * 1_000 + PAUSE_ZOMBIE_PROBE_MARGIN_MS;
  if (!ready.turnId || !ready.turnAttemptId) {
    throw new Error("Pause fixture output was not bound to its owning turn attempt");
  }
  assertAdoptedControlFixtureInvocation(
    await listAllSessionEventsAfter(client, workspaceId, sessionId, afterSequence),
    ready,
    terminalCommand,
    pauseAccepted.id,
    "Pause",
    adoptedControlCommands(controlFixtureCustody.get(audit)),
  );
  const predecessorTurnId = ready.turnId;
  const predecessorAttemptId = ready.turnAttemptId;

  const stoppingState = liveStoppingStateLocator(page, "pause");
  await startStoppingStateObservation(page, "pause"); // Pause full-fence observer
  const pauseQueueSnapshots = observeStoppingQueueSnapshots(page, workspaceId, sessionId);
  // The hosted composer's run control is Stop (#8765) and no hosted surface
  // offers Pause, which stays a supported session control (API and SDK). Send
  // the composer's former Pause request through the page's own authenticated
  // browser context; the page then reconciles the paused workstream, and the
  // Resume below is still its real control.
  const pauseResponse = await sendLivePause(page.request, {
    apiUrl,
    workspaceId,
    sessionId,
    appHeaders: input.appMutationHeaders(),
  });
  if (pauseResponse.status() !== 200) {
    throw new Error(`live Pause returned ${await controlFailureDetail(pauseResponse)}`);
  }
  const pauseResult = (await pauseResponse.json()) as unknown;
  if (
    !isRecord(pauseResult) ||
    !isRecord(pauseResult.receipt) ||
    !isRecord(pauseResult.effectiveControl) ||
    pauseResult.effectiveControl.state !== "paused" ||
    pauseResult.interruptionCount !== 1
  ) {
    throw new Error("live Pause returned a malformed or non-interrupting receipt");
  }
  const operationId = pauseResult.receipt.id;
  const committedAt = Date.parse(String(pauseResult.receipt.createdAt));
  if (typeof operationId !== "string" || !Number.isFinite(committedAt)) {
    throw new Error("live Pause receipt omitted its operation identity or commit time");
  }
  await writeControlCancellationPartialEvidence(audit, {
    control: "Pause",
    iteration: null,
    stage: "control-committed",
    committedAt: new Date(committedAt).toISOString(),
    predecessorTurnId,
    predecessorAttemptId,
    replacementTurnId: null,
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
  const pauseRequested = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    ready.sequence,
    CONTROL_CANCELLATION_WORST_MS,
    (event) =>
      event.type === "session.control.paused" &&
      isRecord(event.payload) &&
      event.payload.operationId === operationId,
    "the durable Pause request",
  );
  const quiesced = await waitForSessionEvent(
    client,
    workspaceId,
    sessionId,
    pauseRequested.sequence,
    CONTROL_CANCELLATION_WORST_MS,
    (event) =>
      event.type === "session.queue.changed" &&
      event.turnId === predecessorTurnId &&
      isRecord(event.payload) &&
      event.payload.operation === "attempt_quiesced",
    "Pause physical quiescence inside the 2s budget",
  );
  const controlCancellationMs = controlCancellationDurationMs(
    committedAt,
    Date.parse(quiesced.occurredAt),
  );
  const renderedStoppingState = await finishStoppingStateObservation(page);
  const pauseStoppingSnapshot = await pauseQueueSnapshots.stop(Date.now());
  console.log(
    JSON.stringify({
      status: "running",
      at: new Date().toISOString(),
      message:
        "Pause stopping state: quiesced in " +
        controlCancellationMs +
        "ms, rendered " +
        renderedStoppingState.visible +
        ", " +
        pauseStoppingSnapshot.snapshots +
        " queue snapshots, stopping snapshot lead " +
        pauseStoppingSnapshot.stoppingSnapshotLeadMs +
        "ms, paused snapshot " +
        pauseStoppingSnapshot.pausedReconciled,
    }),
  );
  await writeControlCancellationPartialEvidence(audit, {
    control: "Pause",
    iteration: null,
    stage: "physical-fence-observed",
    committedAt: new Date(committedAt).toISOString(),
    predecessorTurnId,
    predecessorAttemptId,
    replacementTurnId: null,
    controlRequestedSequence: pauseRequested.sequence,
    quiescedAt: quiesced.occurredAt,
    quiescedSequence: quiesced.sequence,
    replacementStartedAt: null,
    replacementStartedSequence: null,
    physicalQuiescenceMs: controlCancellationMs,
    replacementStartedMs: null,
    stoppingStateRendered: renderedStoppingState.visible,
    stoppingStateText: renderedStoppingState.text,
  });
  if (controlCancellationMs > CONTROL_CANCELLATION_WORST_MS) {
    throw new Error(
      `Pause physical cancellation took ${controlCancellationMs}ms; budget is ${CONTROL_CANCELLATION_WORST_MS}ms`,
    );
  }
  if (
    controlCancellationMs > PAUSE_QUEUE_RECONCILE_REQUIRED_AFTER_MS &&
    !pauseStoppingSnapshot.pausedReconciled
  ) {
    throw new Error(
      `Pause took ${controlCancellationMs}ms to stop physically but the page never reconciled the queue after Pause`,
    );
  }
  if (
    controlCancellationMs > 100 &&
    !renderedStoppingState.visible &&
    pauseStoppingSnapshot.renderRequired
  ) {
    throw new Error(
      `Pause spent ${controlCancellationMs}ms behind the physical fence without rendering its stopping state, ${pauseStoppingSnapshot.stoppingSnapshotLeadMs}ms after the page received a stopping queue snapshot`,
    );
  }
  if (
    renderedStoppingState.visible &&
    !LIVE_STOPPING_STATE_PATTERN.pause.test(renderedStoppingState.text)
  ) {
    throw new Error("Pause rendered misleading control-state copy while cancellation settled");
  }
  await stoppingState.waitFor({ state: "hidden", timeout: 5_000 });
  // "Paused here" can render on more than one surface at once (for example a
  // session header chip as well as the composer's pause banner), so a bare
  // page-wide text match is ambiguous. Prove it inside the composer's pause
  // banner: the row that holds the Resume control this flow clicks next.
  const resumeControl = page.getByRole("button", { name: "Resume this workstream", exact: true });
  await resumeControl.waitFor({ timeout: 5_000 });
  await resumeControl
    .locator("..")
    .getByText("Paused here", { exact: true })
    .waitFor({ timeout: 5_000 });

  const pauseCustody: ControlFixtureCustody = {
    mode: "pause",
    afterSequence,
    acceptedEventId: pauseAccepted.id,
    ready,
    command: terminalCommand,
    control: pauseRequested,
    quiesced,
    resumeOutput: "PAUSE_RESUMED_SAFE_" + marker + "\n",
  };
  registerControlFixtureCustody(audit, pauseCustody);
  audit.fences.set(predecessorAttemptId, {
    control: "Pause",
    controlRequestedSequence: pauseRequested.sequence,
    physicallyStoppedSequence: quiesced.sequence,
  });
  await Bun.sleep(6_000);
  await auditCancelledPredecessorEvents(client, workspaceId, sessionId, audit);
  // Probe only after the delayed write would have landed: an earlier probe
  // cannot tell a stopped process from one that is still sleeping.
  await Bun.sleep(Math.max(0, pauseZombieProbeAt - performance.now()));
  const zombieProbe = await client.terminalExec(workspaceId, sessionId, {
    command: `test ! -e '${zombiePath}'`,
    cwd: "",
    timeoutMs: 20_000,
    emitStream: false,
  });
  if (zombieProbe.exitCode !== 0) {
    throw new Error("a Paused predecessor terminal process performed a delayed write");
  }

  const resumeResponsePromise = page.waitForResponse(
    (response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "POST" &&
        url.pathname ===
          `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/control`
      );
    },
    { timeout: 30_000 },
  );
  await page.getByRole("button", { name: "Resume this workstream", exact: true }).click();
  const resumeResponse = await resumeResponsePromise;
  if (resumeResponse.status() !== 200) {
    throw new Error(`live Resume returned ${await controlFailureDetail(resumeResponse)}`);
  }
  const resumeResult = (await resumeResponse.json()) as unknown;
  if (
    !isRecord(resumeResult) ||
    !isRecord(resumeResult.effectiveControl) ||
    resumeResult.effectiveControl.state !== "active"
  ) {
    throw new Error("live Resume did not reactivate the Paused workstream");
  }
  if (!isRecord(resumeResult.receipt) || typeof resumeResult.receipt.id !== "string")
    throw new Error("Resume omitted its custody receipt");
  pauseCustody.resumeOperationId = resumeResult.receipt.id;
  const settled = await waitForSettled(client, workspaceId, sessionId, sessionTimeoutMs);
  if (settled.status !== "idle") {
    throw new Error(`resumed Pause fixture ended in ${settled.status}`);
  }
  await Bun.sleep(6_000);
  const postResumeZombieProbe = await client.terminalExec(workspaceId, sessionId, {
    command: `test ! -e '${zombiePath}'`,
    cwd: "",
    timeoutMs: 20_000,
    emitStream: false,
  });
  if (postResumeZombieProbe.exitCode !== 0) {
    throw new Error("the interrupted Pause fixture performed a delayed write after Resume");
  }
  return controlCancellationMs;
}

/**
 * Sends live Pause through a browser context's request API, with the API
 * contract and account headers the page's own last admitted request carried:
 * a cookie-only mutation is refused as API_CONTRACT_CHANGED outside tests.
 */
export async function sendLivePause<Response>(
  request: {
    post(
      url: string,
      options: { headers: Record<string, string>; data: unknown; timeout: number },
    ): Promise<Response>;
  },
  input: {
    apiUrl: string;
    workspaceId: string;
    sessionId: string;
    appHeaders: Record<string, string> | null;
  },
): Promise<Response> {
  if (!input.appHeaders) {
    throw new Error("the page made no admitted request whose headers live Pause could carry");
  }
  return await request.post(sessionControlUrl(input.apiUrl, input.workspaceId, input.sessionId), {
    headers: input.appHeaders,
    data: { action: "pause", clientEventId: `workbench-pause:${crypto.randomUUID()}` },
    timeout: 30_000,
  });
}
