import type {
  GetWorkspaceCaptureResponse,
  OpenGeniClient,
  Session,
  SessionEvent,
} from "@opengeni/sdk";
import { SETTLED, WAIT_PROGRESS_INTERVAL_MS } from "./constants";
import { readFixtureEventPage } from "./fixture";
import { progress } from "./receipt";

export async function waitForSettled(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
): Promise<Session> {
  const deadline = Date.now() + timeoutMs;
  let last: Session | null = null;
  const startedAt = Date.now();
  let nextProgressAt = startedAt + WAIT_PROGRESS_INTERVAL_MS;
  while (Date.now() < deadline) {
    last = await client.getSession(workspaceId, sessionId);
    if (SETTLED.has(last.status)) return last;
    if (Date.now() >= nextProgressAt) {
      nextProgressAt += WAIT_PROGRESS_INTERVAL_MS;
      progress(
        `still waiting for the session to settle: ${Math.round((Date.now() - startedAt) / 1_000)}s, status ${last.status}`,
      );
    }
    await Bun.sleep(2_000);
  }
  throw new Error(`session did not settle before timeout (last=${last?.status ?? "unknown"})`);
}

export async function listAllToolOutputEvents(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
): Promise<SessionEvent[]> {
  const collected: SessionEvent[] = [];
  let cursor = 0;
  while (true) {
    const page = await readFixtureEventPage(client, workspaceId, sessionId, cursor);
    collected.push(...page.events);
    cursor = page.nextAfter;
    if (!page.hasMore) return collected;
  }
}

export async function listAllSessionEventsAfter(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  after: number,
): Promise<Awaited<ReturnType<OpenGeniClient["listEvents"]>>> {
  const collected: Awaited<ReturnType<OpenGeniClient["listEvents"]>> = [];
  let cursor = after;
  while (true) {
    const page = await readFixtureEventPage(client, workspaceId, sessionId, cursor);
    collected.push(...page.events);
    cursor = page.nextAfter;
    if (!page.hasMore) return collected;
  }
}

export function controlCancellationDurationMs(committedAt: number, replacementStartedAt: number) {
  if (!Number.isFinite(committedAt) || !Number.isFinite(replacementStartedAt)) {
    throw new Error("control cancellation timestamps must be finite");
  }
  if (replacementStartedAt < committedAt) {
    throw new Error("physical cancellation completed before its control commit timestamp");
  }
  return replacementStartedAt - committedAt;
}

export function controlCancellationTimelineMs(
  committedAt: number,
  quiescedAt: number,
  replacementStartedAt: number,
): { physicalQuiescenceMs: number; replacementStartedMs: number } {
  const physicalQuiescenceMs = controlCancellationDurationMs(committedAt, quiescedAt);
  const replacementStartedMs = controlCancellationDurationMs(committedAt, replacementStartedAt);
  if (replacementStartedAt < quiescedAt) {
    throw new Error("replacement turn started before physical quiescence");
  }
  return { physicalQuiescenceMs, replacementStartedMs };
}

export async function waitForSessionEvent(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  after: number,
  timeoutMs: number,
  predicate: (event: Awaited<ReturnType<OpenGeniClient["listEvents"]>>[number]) => boolean,
  label: string,
): Promise<Awaited<ReturnType<OpenGeniClient["listEvents"]>>[number]> {
  const deadline = Date.now() + timeoutMs;
  let cursor = after;
  const startedAt = Date.now();
  let nextProgressAt = startedAt + WAIT_PROGRESS_INTERVAL_MS;
  while (Date.now() < deadline) {
    const page = await readFixtureEventPage(client, workspaceId, sessionId, cursor);
    const events = page.events;
    const found = events.find(predicate);
    if (found) return found;
    cursor = page.nextAfter;
    if (Date.now() >= nextProgressAt) {
      nextProgressAt += WAIT_PROGRESS_INTERVAL_MS;
      progress(
        `still waiting for ${label}: ${Math.round((Date.now() - startedAt) / 1_000)}s of ${Math.round(timeoutMs / 1_000)}s, session event cursor ${cursor}`,
      );
    }
    if (!page.hasMore) await Bun.sleep(25);
  }
  throw new Error(`timed out after ${Math.round(timeoutMs / 1_000)}s waiting for ${label}`);
}

export async function waitForCaptureTurn(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  timeoutMs: number,
): Promise<Extract<GetWorkspaceCaptureResponse, { available: true }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const capture = await client.getWorkspaceCapture(workspaceId, sessionId);
    if (capture.available && capture.turnId === turnId) return capture;
    if (!capture.available && capture.degradedReason)
      throw new Error(`replacement capture degraded: ${capture.degradedReason}`);
    await Bun.sleep(250);
  }
  throw new Error("replacement turn capture did not become authoritative before timeout");
}
