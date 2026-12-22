import { isRecord } from "@opengeni/contracts/values";
import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import { listAllSessionEventsAfter } from "./events";

function clipControlDiagnostic(value: unknown, max: number): unknown {
  if (value === undefined || value === null) return value;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= max) return value;
  return text.slice(0, max) + "...[truncated " + (text.length - max) + " chars]";
}

export function compactControlDiagnosticEvent(event: SessionEvent): Record<string, unknown> {
  const payload: any =
    event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? event.payload
      : {};
  const out: Record<string, unknown> = {
    sequence: event.sequence,
    type: event.type,
    occurredAt: event.occurredAt,
    turnId: event.turnId ?? null,
    turnAttemptId: event.turnAttemptId ?? null,
  };
  for (const key of [
    "name",
    "id",
    "operation",
    "status",
    "attemptId",
    "replacedTurnId",
    "targetTurnId",
    "triggerEventId",
    "reason",
    "code",
  ]) {
    if (typeof payload[key] === "string") out[key] = clipControlDiagnostic(payload[key], 300);
  }
  if (payload.arguments !== undefined)
    out.arguments = clipControlDiagnostic(payload.arguments, 1_000);
  if (payload.output !== undefined) out.output = clipControlDiagnostic(payload.output, 1_500);
  if (typeof payload.text === "string") out.text = clipControlDiagnostic(payload.text, 1_500);
  if (payload.error !== undefined) out.error = clipControlDiagnostic(payload.error, 1_000);
  return out;
}

// Failure evidence for the run-owned synthetic control session: compact
// events, session and composer state, and a screenshot. No cookies, storage
// or network traces. Never masks the original error.
/** A Pause stopping state can only render once the page holds a queue snapshot
 * with stoppingPreviousAttempt. The client learns it from a debounced queue
 * refetch, so a fast physical stop can settle before the page ever sees it.
 * Require the rendered state only when the page received such a snapshot with
 * enough lead before the observation ended; otherwise record that the state
 * was not observable in the window. */
export const STOPPING_SNAPSHOT_RENDER_LEAD_MS = 300;

/** Beyond this physical stop time the page must have reconciled the queue
 * after Pause (debounce plus round trip fit comfortably), so a client that
 * never refetches cannot pass silently. */
export const PAUSE_QUEUE_RECONCILE_REQUIRED_AFTER_MS = 1_000;

export function observeStoppingQueueSnapshots(
  page: Pick<Page, "on" | "off">,
  workspaceId: string,
  sessionId: string,
) {
  const path =
    "/v1/workspaces/" +
    encodeURIComponent(workspaceId) +
    "/sessions/" +
    encodeURIComponent(sessionId) +
    "/queue";
  const pending: Promise<void>[] = [];
  let snapshots = 0;
  let firstStoppingAt: number | null = null;
  let firstPausedAt: number | null = null;
  const listener = (response: any) => {
    try {
      if (
        response.request().method() !== "GET" ||
        new URL(response.url()).pathname !== path ||
        !response.ok()
      )
        return;
    } catch {
      return;
    }
    const receivedAt = Date.now();
    pending.push(
      (async () => {
        try {
          const body: any = await response.json();
          snapshots += 1;
          if (
            body?.stoppingPreviousAttempt === true &&
            (firstStoppingAt === null || receivedAt < firstStoppingAt)
          )
            firstStoppingAt = receivedAt;
          if (
            body?.effectiveControl?.state === "paused" &&
            (firstPausedAt === null || receivedAt < firstPausedAt)
          )
            firstPausedAt = receivedAt;
        } catch {}
      })(),
    );
  };
  page.on("response", listener);
  return {
    async stop(observationEndedAt: number) {
      page.off("response", listener);
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((wake) => setTimeout(wake, 2_000)),
      ]);
      const leadMs = firstStoppingAt === null ? null : observationEndedAt - firstStoppingAt;
      const pausedReconciled = firstPausedAt !== null && firstPausedAt <= observationEndedAt;
      return {
        snapshots,
        stoppingSnapshotLeadMs: leadMs,
        renderRequired: leadMs !== null && leadMs >= STOPPING_SNAPSHOT_RENDER_LEAD_MS,
        pausedReconciled,
      };
    },
  };
}

export async function writeControlFailureDiagnostics(input: {
  client: OpenGeniClient;
  page: Page;
  workspaceId: string;
  sessionId: string;
  afterSequence: number;
  outputDir: string;
  error: unknown;
}): Promise<void> {
  const { client, page, workspaceId, sessionId, afterSequence, outputDir } = input;
  const diagnostics: Record<string, unknown> = {
    schemaVersion: "opengeni/workbench-control-failure/v1",
    recordedAt: new Date().toISOString(),
    error: clipControlDiagnostic(
      input.error instanceof Error ? input.error.message : String(input.error),
      2_000,
    ),
    afterSequence,
  };
  // After a full Steer loop the session holds thousands of events; read only
  // the recent tail so the bounded diagnostics window is not spent paging.
  let eventsAfter = afterSequence;
  try {
    const session: any = await client.getSession(workspaceId, sessionId);
    diagnostics.session = {
      status: session.status,
      activeTurnId: session.activeTurnId ?? null,
      lastSequence: session.lastSequence,
    };
    if (typeof session.lastSequence === "number")
      eventsAfter = Math.max(afterSequence, session.lastSequence - 1_500);
  } catch (error) {
    diagnostics.sessionError = clipControlDiagnostic(String(error), 500);
  }
  try {
    const queue: any = await client.getQueue(workspaceId, sessionId);
    diagnostics.control = { state: queue.effectiveControl?.state ?? null };
  } catch (error) {
    diagnostics.controlError = clipControlDiagnostic(String(error), 500);
  }
  try {
    diagnostics.ui = await page.evaluate(() => {
      const text = (node: Element | null, max: number) =>
        node ? (node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, max) : null;
      const alternate = document.querySelector("[data-og-composer-alternate-send]");
      return {
        path: location.pathname,
        composerChoice: alternate ? alternate.getAttribute("data-analytics-action") : null,
        stopOffered: document.querySelector("[data-og-composer-stop]") !== null,
        resumeOffered: Array.from(document.querySelectorAll("button")).some(
          (button) => button.getAttribute("aria-label") === "Resume this workstream",
        ),
        composer: text(document.querySelector("[data-og-composer-surface]"), 600),
        sessionChrome: text(document.querySelector('[data-testid="session-chrome"]'), 300),
        stoppingSurfaces: Array.from(
          document.querySelectorAll(
            '[data-testid="session-chrome-stopping"], [data-testid="stopping-previous-attempt"]',
          ),
        ).map((node) => text(node, 160)),
      };
    });
  } catch (error) {
    diagnostics.uiError = clipControlDiagnostic(String(error), 500);
  }
  const retain = async () => {
    try {
      await writeFile(
        resolve(outputDir, "workbench-control-failure.json"),
        JSON.stringify(diagnostics, null, 2) + "\n",
      );
    } catch {
      console.error("Could not retain control failure diagnostics.");
    }
  };
  await retain();
  try {
    await page.screenshot({
      path: resolve(outputDir, "workbench-control-failure.png"),
      fullPage: true,
      timeout: 5_000,
    });
  } catch {
    console.error("Could not retain the control failure screenshot.");
  }
  try {
    diagnostics.eventsAfter = eventsAfter;
    const events = await listAllSessionEventsAfter(client, workspaceId, sessionId, eventsAfter);
    const relevant = events.filter((event) => !event.type.endsWith(".delta"));
    diagnostics.eventCount = events.length;
    diagnostics.omittedEarlierEvents = Math.max(0, relevant.length - 400);
    diagnostics.events = relevant.slice(-400).map(compactControlDiagnosticEvent);
  } catch (error) {
    diagnostics.eventsError = clipControlDiagnostic(String(error), 500);
  }
  await retain();
}

const FAILURE_TEXT_LIMIT = 300;

/** A failure message that never carries a bearer token or other long opaque value. */
export function redactFailureText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 [redacted]")
    .replace(/[A-Za-z0-9+/_=.-]{32,}/g, "[redacted]")
    .slice(0, FAILURE_TEXT_LIMIT);
}

/**
 * The status and the error body's code and message of a failed control
 * response, redacted. Never the raw body or any header.
 */
export async function controlFailureDetail(response: {
  status(): number;
  text(): Promise<string>;
}): Promise<string> {
  const status = `HTTP ${response.status()}`;
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    return status;
  }
  if (!isRecord(body)) return status;
  const code =
    typeof body.code === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(body.code) ? body.code : null;
  const message = typeof body.message === "string" ? redactFailureText(body.message) : null;
  const detail = [code, message].filter((part): part is string => !!part).join(": ");
  return detail ? `${status} (${detail})` : status;
}
