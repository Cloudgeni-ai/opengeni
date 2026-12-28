import type { BrowserSession, BrowserTargetListResponse } from "@opengeni/contracts";
import { type InteractionTransport, OpenGeniApiError, type OpenGeniClient } from "@opengeni/sdk";
import type { z } from "zod";
import { BrowserTargetResolutionError } from "../browser-current-tab";
import { browserTabsText } from "../browser-model-text";
import { derivedOperationId } from "./computer-batches";
import type { InteractionToolContext, ResumedTabs } from "./context";
import { agentTargetList } from "./page-readings";
import { projectBrowserObservation } from "./page-view";

/** This browser's resume that the caller of a call started at `startedAt`
 * has not seen, if any. */
export function unseenResume(
  tools: InteractionToolContext,
  browserSessionId: string,
  startedAt: number,
) {
  const resume = tools.lastResumes.get(browserSessionId);
  return resume &&
    (resume.count > startedAt || resume.shownAt === null || resume.shownAt > startedAt)
    ? resume
    : null;
}

/** The tabs a resume restored, read again if the resume could not. */
export async function restoredTabs(
  tools: InteractionToolContext,
  browserSessionId: string,
  resume: { tabs: ResumedTabs | null },
): Promise<ResumedTabs> {
  return (
    resume.tabs ??
    (await tools.input.transport.listBrowserTargets(tools.input.workspaceId, browserSessionId))
  );
}

/** A result about the browser's current tabs reached the caller. */
export function markResumeShown(tools: InteractionToolContext, browserSessionId: string) {
  const resume = tools.lastResumes.get(browserSessionId);
  if (resume && resume.shownAt === null) resume.shownAt = ++tools.browserEventCount;
}

/** Resume a browser the API refused to use because it is not running. A
 * browser suspended while idle (to make room for another one on its
 * machine) or lost to a restarted controller resumes from its saved working
 * copy, the way browser_open resumes it. Concurrent calls share one resume.
 * Returns the resumed browser's tabs, or null when the browser was not
 * paused, so the original error stands. */
export async function resumePausedBrowser(
  tools: InteractionToolContext,
  browserSessionId: string,
  operationId: string,
  startedAt: number,
): Promise<ResumedTabs | null> {
  const inFlight = tools.resumesInFlight.get(browserSessionId);
  if (inFlight) return await inFlight;
  // The browser was resumed while this call ran, so its refusal came from
  // before that resume.
  const completed = tools.lastResumes.get(browserSessionId);
  if (completed && completed.count > startedAt) {
    return await restoredTabs(tools, browserSessionId, completed);
  }
  const count = ++tools.browserEventCount;
  const resume = resumeBrowser(tools, browserSessionId, operationId, count).catch(
    (error: unknown) => {
      // A failed resume is the answer for every call waiting on it; none of
      // them retries it.
      if (error instanceof Error) tools.resumeFailures.add(error);
      throw error;
    },
  );
  tools.resumesInFlight.set(browserSessionId, resume);
  try {
    return await resume;
  } finally {
    tools.resumesInFlight.delete(browserSessionId);
  }
}

async function resumeBrowser(
  tools: InteractionToolContext,
  browserSessionId: string,
  operationId: string,
  count: number,
): Promise<z.infer<typeof BrowserTargetListResponse> | null> {
  let before: z.infer<typeof BrowserSession>;
  try {
    before = await tools.input.transport.getBrowserSession(
      tools.input.workspaceId,
      browserSessionId,
    );
  } catch {
    // When even the browser's state can't be read, the original refusal stands.
    return null;
  }
  // Every call waiting on this browser gets the same plain answer.
  if (isReconnectedAttachedBrowser(before)) throw reconnectedAttachedBrowserError(browserSessionId);
  if (!isResumablePausedBrowser(before)) return null;
  let response: Awaited<ReturnType<InteractionTransport["resumeBrowserSession"]>>;
  try {
    response = await tools.input.transport.resumeBrowserSession(
      tools.input.workspaceId,
      browserSessionId,
      {
        operationId: derivedOperationId("browser-tool-resume", operationId, browserSessionId),
      },
    );
  } catch (error) {
    throw (
      (await workingCopyRecoveryError(
        tools.input.transport,
        tools.input.workspaceId,
        browserSessionId,
      )) ?? error
    );
  }
  const resumed = { count, tabs: null as ResumedTabs | null, shownAt: null as number | null };
  if (response.operation.state !== "failed") {
    // From here the browser may have reloaded its tabs, even if what
    // follows fails. Earlier tab IDs are gone.
    tools.lastResumes.set(browserSessionId, resumed);
    tools.currentTab.use(browserSessionId, null);
  }
  const failure = response.operation.error;
  if (response.operation.state === "outcome_unknown") {
    throw new OpenGeniApiError(
      409,
      `BrowserSession ${browserSessionId} had stopped, and whether it resumed is unknown: ${failure?.message ?? "no answer"}. Check it with browser_open before retrying.`,
      { code: failure?.code ?? "outcome_unknown", retryable: false, outcomeUnknown: true },
    );
  }
  if (response.operation.state === "failed") {
    const recovery = await workingCopyRecoveryError(
      tools.input.transport,
      tools.input.workspaceId,
      browserSessionId,
    );
    if (recovery) throw recovery;
    throw new OpenGeniApiError(
      409,
      `BrowserSession ${browserSessionId} had stopped and could not be resumed: ${failure?.message ?? response.operation.state}`,
      {
        code: failure?.code ?? "browser_resume_failed",
        retryable: failure?.retryable ?? false,
      },
    );
  }
  if (response.session.lifecycle !== "active") {
    throw new OpenGeniApiError(
      409,
      `BrowserSession ${browserSessionId} had stopped and is still resuming from its saved state; try again shortly.`,
      { code: "browser_resuming", retryable: true },
    );
  }
  resumed.tabs = await tools.input.transport.listBrowserTargets(
    tools.input.workspaceId,
    browserSessionId,
  );
  // Later calls on the current tab use the restored selected tab, whether
  // or not this call goes on to succeed.
  tools.currentTab.use(
    browserSessionId,
    resumed.tabs.targets.find((target) => target.selected)?.id ?? null,
  );
  return resumed.tabs;
}

/** After a resume, tab IDs are new and unsaved page state may be gone, so a
 * call aimed at an earlier tab does not run. Report the restored tabs and
 * the selected tab's outline, so the next call can act on them directly.
 * `completed` names a tab operation that had already run before the
 * browser stopped, so the caller does not repeat it. */
export async function resumedBrowserError(
  tools: InteractionToolContext,
  tabs: z.infer<typeof BrowserTargetListResponse>,
  completed?: string,
): Promise<BrowserTargetResolutionError> {
  const selectedTab = tabs.targets.find((target) => target.selected);
  const observation = selectedTab
    ? await tools.input.transport
        .observeBrowserTarget(tools.input.workspaceId, tabs.browserSessionId, selectedTab.id)
        .then((observed) => projectBrowserObservation(observed, "compact"))
        .catch(() => undefined)
    : undefined;
  markResumeShown(tools, tabs.browserSessionId);
  return new BrowserTargetResolutionError(
    "browser_resumed",
    [
      completed
        ? `The tab ${completed} completed, then this browser stopped (it was idle while its machine needed room, or its controller restarted) and has been resumed from its saved state.`
        : "This browser had stopped (it was idle while its machine needed room, or its controller restarted) and has been resumed from its saved state.",
      completed
        ? "Its tabs reloaded with new targetIds and unsaved page input may be gone. Check the tabs below for the result before repeating it."
        : "Its tabs reloaded with new targetIds and unsaved page input may be gone, so this call did not run. Continue from the tabs below.",
      browserTabsText({
        ...agentTargetList(tabs),
        ...(observation ? { mutationObservation: observation } : {}),
      }),
    ].join("\n"),
  );
}

/** Failures the browser resume route can continue from the browser's own
 * working copy (an expired resume, or a suspension that found its controller
 * restarted). Every other lost browser stays as it is. */
const RESUMABLE_LOST_BROWSER_FAILURES: ReadonlySet<string> = new Set([
  "controller_resource_missing",
  "controller_transition_expired",
]);

/** A browser that is not running but continues from its saved working copy
 * when resumed: suspended, or lost to a restarted controller. A session in
 * the person's own Chrome has no working copy: it never resumes. */
export function isResumablePausedBrowser(session: z.infer<typeof BrowserSession>): boolean {
  return (
    (session.lifecycle === "suspended" ||
      // A browser lost to a restarted controller continues from its preserved
      // working copy. The resume refuses, and says why, when it cannot.
      (session.lifecycle === "lost" &&
        RESUMABLE_LOST_BROWSER_FAILURES.has(session.failureCode ?? ""))) &&
    session.placement.kind !== "attached_device"
  );
}

export type WorkingCopyTransport = Partial<
  Pick<OpenGeniClient, "inspectBrowserSessionWorkingCopy" | "adoptBrowserSessionWorkingCopy">
>;

/** Why a browser's working copy can never be continued, as a person reads it,
 * by the controller's refusal. Other refusals (a copy that can be adopted, an
 * adoption still settling, a process that may still use the copy) are not
 * final, so an open does not replace the browser over them. */
const UNCONTINUABLE_WORKING_COPY: Readonly<Record<string, string>> = {
  receipt_not_adoptable: "its last launch left no record of a running browser",
  authority_changed: "it was launched under another controller",
  working_copy_invalid: "its working directory is missing or incomplete",
};

/** Why a browser that an open failed to continue can never be continued, or
 * null when it might be (or the failure is about something else). Only a
 * definite conflict is inspected, and inspecting changes nothing. */
export async function uncontinuableBrowserReason(
  transport: WorkingCopyTransport,
  workspaceId: string,
  browserSessionId: string,
  error: unknown,
): Promise<string | null> {
  if (
    !(error instanceof OpenGeniApiError) ||
    error.status !== 409 ||
    error.retryable ||
    !transport.inspectBrowserSessionWorkingCopy
  )
    return null;
  const inspection = await transport
    .inspectBrowserSessionWorkingCopy(workspaceId, browserSessionId)
    .catch(() => null);
  if (!inspection || inspection.activeAdoption || !inspection.refusal) return null;
  return UNCONTINUABLE_WORKING_COPY[inspection.refusal] ?? null;
}

/**
 * A stopped browser whose working directory was moved, copied or restored
 * (for example when its machine's disk was restored) does not continue from
 * it by itself, because how recent that copy is cannot be proven. Its
 * refusal then says what the agent can do with the tools it has: adopt
 * exactly that copy through browser_open, or open a new browser. Read after
 * a resume failed; null when the working copy is not why (or cannot be read),
 * so the original refusal stands. Inspection changes nothing.
 */
export async function workingCopyRecoveryError(
  transport: WorkingCopyTransport,
  workspaceId: string,
  browserSessionId: string,
): Promise<OpenGeniApiError | null> {
  if (!transport.inspectBrowserSessionWorkingCopy || !transport.adoptBrowserSessionWorkingCopy)
    return null;
  const inspection = await transport
    .inspectBrowserSessionWorkingCopy(workspaceId, browserSessionId)
    .catch(() => null);
  if (!inspection) return null;
  const unfinished = inspection.activeAdoption;
  if (
    unfinished &&
    unfinished.operationId ===
      workingCopyAdoptionOperationId(browserSessionId, unfinished.manifestDigest)
  )
    return new OpenGeniApiError(
      409,
      `BrowserSession ${browserSessionId} cannot continue yet: adopting its working copy did not finish. Call browser_open with browserSessionId "${browserSessionId}" and adoptWorkingCopy "${unfinished.manifestDigest}" again to finish it.`,
      { code: "conflict", retryable: false },
    );
  if (!inspection.adoptable || !inspection.manifest) return null;
  const checkpoint = inspection.freshness.latestCheckpointAt;
  return new OpenGeniApiError(
    409,
    `BrowserSession ${browserSessionId} cannot continue by itself: its working directory was moved, copied or restored since it last ran, and how recent that copy is cannot be proven${
      checkpoint ? ` (its latest saved checkpoint is from ${checkpoint})` : ""
    }. To continue from exactly this copy (${inspection.manifest.entries} files, ${inspection.manifest.bytes} bytes), call browser_open with browserSessionId "${browserSessionId}" and adoptWorkingCopy "${inspection.manifest.digest}"; the directory it replaces is kept. To start over without it, call browser_open with mode "new".`,
    { code: "conflict", retryable: false },
  );
}

/** One adoption per browser and copy, so a retry of the same adoption (after
 * a lost reply or one that stopped part way) settles it instead of starting
 * another. */
function workingCopyAdoptionOperationId(browserSessionId: string, manifestDigest: string): string {
  return derivedOperationId("browser-working-copy-adoption", manifestDigest, browserSessionId);
}

/** Adopt exactly the inspected bytes of a stopped browser's working copy, as
 * the refusal from workingCopyRecoveryError offered. The controller refuses
 * when the bytes changed since, and keeps the directory it replaces. */
export async function adoptBrowserWorkingCopy(
  transport: WorkingCopyTransport,
  workspaceId: string,
  browserSessionId: string,
  manifestDigest: string,
): Promise<void> {
  if (!transport.adoptBrowserSessionWorkingCopy)
    throw new Error("this browser transport cannot adopt a working copy");
  const adopted = await transport.adoptBrowserSessionWorkingCopy(workspaceId, browserSessionId, {
    operationId: workingCopyAdoptionOperationId(browserSessionId, manifestDigest),
    manifestDigest,
  });
  const phase = adopted.adoption?.phase ?? null;
  if (phase === "adopted") return;
  const again = `call browser_open with browserSessionId "${browserSessionId}" and adoptWorkingCopy "${manifestDigest}" again`;
  const reason = adopted.inFlight
    ? `the adoption is still running; ${again} in a moment`
    : phase === "interrupted" || phase === "failed" || phase === "reverted" || phase === null
      ? `the adoption stopped before the copy took the browser's place${
          adopted.adoption?.failureCode ? ` (${adopted.adoption.failureCode})` : ""
        }, and the browser's own directory is unchanged. Call browser_open with browserSessionId "${browserSessionId}" alone to see whether its copy can still be adopted, or with mode "new" to start over`
      : phase === "collision" || phase === "reverting"
        ? `the adoption found the browser's directories in an unexpected state and stopped without removing anything, so this browser stays unavailable until a person reverts the adoption. Call browser_open with mode "new" to continue in a new browser`
        : `the adoption stopped part way; ${again} to finish it`;
  throw new OpenGeniApiError(
    409,
    `BrowserSession ${browserSessionId}'s working copy was not adopted: ${reason}.`,
    { code: "conflict", retryable: adopted.inFlight },
  );
}

/** A session in the person's own Chrome that ended because that Chrome
 * reconnected (Chrome, or its extension's background worker, restarted). The
 * new connection cannot inherit the old one's tabs and debugger attachments,
 * so the session stays lost; a new session on the same profile continues. */
export function isReconnectedAttachedBrowser(
  session: z.infer<typeof BrowserSession>,
): session is z.infer<typeof BrowserSession> & {
  placement: { kind: "attached_device"; deviceId: string };
} {
  return (
    session.lifecycle === "lost" &&
    session.failureCode === "controller_transition_expired" &&
    session.placement.kind === "attached_device"
  );
}

function reconnectedAttachedBrowserError(browserSessionId: string): OpenGeniApiError {
  return new OpenGeniApiError(
    409,
    `BrowserSession ${browserSessionId} ended when the person's Chrome reconnected (Chrome or its extension restarted). Call browser_open with this browserSessionId to continue in the same Chrome profile.`,
    { code: "attached_browser_reconnected", retryable: false },
  );
}
