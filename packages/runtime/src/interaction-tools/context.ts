import type { AttemptToolDefinition } from "@opengeni/codemode";
import {
  type BrowserTargetListResponse,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  type FirstPartyMcpToolName,
  type InteractionDiagnosticSummary,
  type InteractionPlacement,
  OPENGENI_BROWSER_EXTENSION_URL,
  type Permission,
} from "@opengeni/contracts";
import type { InteractionTransport, OpenGeniClient } from "@opengeni/sdk";
import type { z } from "zod";
import { CurrentBrowserTab } from "../browser-current-tab";
import type { BrowserTextFailedRequest, BrowserTextObservation } from "../browser-model-text";
import { CurrentComputerWindow } from "../computer-current-window";
import type { computerObservationText } from "../computer-model-text";
import { filterDiscoveredSessions } from "./discovery";
import { isGoneBrowserError } from "./gone-targets";
import type { PersonalComputer } from "./personal-computers";
import {
  type InteractionPlacementTransport,
  newestRelevant,
  placementFieldsMatch,
  readCurrentInteractionPlacement,
} from "./placement";
import type { InteractionInterventionResume } from "./schemas/browser-sessions";
import type { CardRequiredPoster, UserSetupCardPoster } from "./setup-refusals";

export type CreateInteractionAttemptToolsInput = {
  /** The session's API client. Publishing is optional so narrower transports
   * still work; an upload by path then reports that it is unavailable. The
   * session read is optional too: without it, a placement-less open reuses a
   * live session on any non-personal placement. */
  transport: InteractionPlacementTransport &
    Partial<
      Pick<
        OpenGeniClient,
        | "publishSandboxFileArtifact"
        | "saveBrowserDownloadStep"
        | "startBrowserRecording"
        | "getBrowserRecording"
        | "saveBrowserRecording"
      >
    >;
  workspaceId: string;
  sessionId: string;
  selectedTools?: readonly FirstPartyMcpToolName[];
  permissions?: readonly Permission[];
  interventionResume?: InteractionInterventionResume | null;
  /**
   * Put the setup card for a refusal the person can fix (USER_SETUP_BLOCKERS)
   * in this chat. Any tool here that hits one calls it, so the person sees the
   * fix on the first attempt. Resolves once the card is in the chat (including
   * one this turn already posted), with the chat link; null when none could be
   * posted.
   */
  postSetupCard?: UserSetupCardPoster | undefined;
  /**
   * Record in this chat that a tool was refused for a missing verified card,
   * so the chat shows Add a card at that step whenever it is read. Any tool
   * here that is refused that way calls it.
   */
  postCardRequired?: CardRequiredPoster | undefined;
  /**
   * The Chrome extension people add to connect their own Chrome, as agents
   * name and link it. Default: Opengeni Browser.
   */
  browserExtension?: { name: string; installUrl: string };
  /**
   * Whether the server accepts `storageMode: "ephemeral_context"` (the API's
   * OPENGENI_EXPERIMENTAL_BROWSER_CONTEXT_POOL_ENABLED). When false, browser_open
   * does not offer that mode to the model. Default: false, like the server.
   */
  ephemeralBrowserContexts?: boolean;
};

export type ResumedTabs = z.infer<typeof BrowserTargetListResponse>;

/** The sessions on the placement this chat runs on now. One left on a
 * machine the chat has since moved away from is used only when named, as
 * computer_open and browser_open reuse. The person's own Chrome and an
 * external provider's session are on neither machine. */
export async function onCurrentPlacement<
  T extends { placement: z.infer<typeof InteractionPlacement> },
>(input: CreateInteractionAttemptToolsInput, listed: Promise<T[]>): Promise<T[]> {
  const [sessions, current] = await Promise.all([
    listed,
    readCurrentInteractionPlacement(input.transport, input.workspaceId, input.sessionId),
  ]);
  return sessions.filter(
    (session) =>
      current === null ||
      (session.placement.kind !== "sandbox_group" &&
        session.placement.kind !== "connected_machine") ||
      placementFieldsMatch(session.placement, current),
  );
}

/** What the browser and computer tools of one attempt share: the transport, what the agent has already been shown, and which tab and computer a call without an address means. */
export class InteractionToolContext {
  readonly input: CreateInteractionAttemptToolsInput;
  readonly selected: ReadonlySet<FirstPartyMcpToolName>;
  readonly permissions: readonly Permission[];
  readonly extension: { name: string; installUrl: string };
  readonly ephemeralContexts: boolean;
  readonly ephemeralGuidance: string;
  readonly definitions: AttemptToolDefinition[] = [];
  // A retried browser_act (same operation) must dispatch the same File IDs, so
  // each operation publishes a given path at most once.
  readonly publishedUploads = new Map<string, Promise<string>>();
  // The latest reading of each computer window and browser tab this attempt
  // showed the model (not a Code Mode program, whose results the model never
  // reads). An action's receipt shows only what changed since (refs stay with
  // their element), rendered once when the call returns, like every tool result.
  readonly computerSeen = new Map<string, Parameters<typeof computerObservationText>[0]>();
  // The size of the last full (not zoomed) screenshot of each computer target
  // this attempt captured: a zoom region is measured on it, which is not
  // always 1024x768-bounded (a busy screen falls back to a smaller image).
  readonly fullFrameSizes = new Map<string, { width: number; height: number }>();
  readonly browserSeen = new Map<string, BrowserTextObservation>();
  // The page's diagnostic counts at the model's last reading of each tab, so a
  // reading reports what the page did since then instead of repeating a
  // count kept since the tab opened. Counts restart with a new controller or
  // target generation.
  readonly browserDiagnosticsSeen = new Map<
    string,
    { generation: string; diagnostics: z.infer<typeof InteractionDiagnosticSummary> }
  >();
  // How far each tab's failed requests were read, and the ones a call found
  // for its model text (the structured result stays the browser's own).
  readonly failedRequestCursors = new Map<string, { generation: string; cursor: number }>();
  readonly failedRequestsFound = new Map<string, BrowserTextFailedRequest[]>();
  browserOpenGuidanceShown = false;
  // Whether a ComputerSession runs a computer_act batch as one operation.
  // The computer fixes the answer for the session's life, across agent
  // updates, so every try of one batch, concurrent or retried, picks the same
  // way and cannot send its actions under both ways' operation IDs. A yes is
  // kept; a no is asked again, since a new session may say yes. An
  // unreadable or not yet reported answer sends nothing (see
  // actInComputerBatch).
  readonly actionBatchSupport = new Map<string, Promise<boolean>>();
  readonly currentTab: CurrentBrowserTab;
  // Whether a computer_open result already named the person's own online
  // computers in this attempt (or one is about to): once is enough to choose.
  personalComputersNamed = false;
  // One read of those computers per attempt, shared by parallel opens. A read
  // that failed or ran out of time is dropped, so a later open reads again.
  personalComputersLookup!: Promise<PersonalComputer[] | null> | undefined;
  readonly currentComputer: CurrentComputerWindow;
  // Every call notes the event count when it starts. A browser resumed after
  // that, or whose resume no result had shown by then, has new tab IDs and
  // reloaded pages the call's caller had not seen when it chose the call.
  browserEventCount = 0;
  readonly resumeFailures = new WeakSet<Error>();
  /** Resumes in flight, shared by concurrent calls on the same browser. */
  readonly resumesInFlight = new Map<string, Promise<ResumedTabs | null>>();
  /** Each browser's latest resume that may have reloaded its tabs, with the
   * restored tabs once they were read. */
  readonly lastResumes = new Map<
    string,
    { count: number; tabs: ResumedTabs | null; shownAt: number | null }
  >();

  constructor(input: CreateInteractionAttemptToolsInput) {
    this.input = input;
    this.selected = new Set(input.selectedTools ?? DEFAULT_FIRST_PARTY_MCP_TOOLS);
    this.permissions = input.permissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
    this.extension = input.browserExtension ?? {
      name: "Opengeni Browser",
      installUrl: OPENGENI_BROWSER_EXTENSION_URL,
    };
    this.ephemeralContexts = input.ephemeralBrowserContexts ?? false;
    this.ephemeralGuidance = this.ephemeralContexts
      ? " Operator-enabled disposable sandbox verification may explicitly request storageMode=ephemeral_context with headless=true: no saved identity, route, Computer, checkpoint or resume; process loss ends the session."
      : "";
    this.currentTab = new CurrentBrowserTab({
      listLiveSessions: async () =>
        await onCurrentPlacement<
          Awaited<ReturnType<InteractionTransport["listBrowserSessions"]>>["sessions"][number]
        >(
          input,
          input.transport
            .listBrowserSessions(input.workspaceId, {
              associatedSessionId: input.sessionId,
              includeTerminal: false,
            })
            .then(({ sessions }) =>
              filterDiscoveredSessions(sessions, input.sessionId, "current_session", false),
            ),
        ),
      listTargets: async (browserSessionId) =>
        (await input.transport.listBrowserTargets(input.workspaceId, browserSessionId)).targets,
      personsBrowser: async (browserSessionId) =>
        (await input.transport.getBrowserSession(input.workspaceId, browserSessionId)).placement
          .kind === "attached_device",
    });
    this.currentComputer = new CurrentComputerWindow({
      latestLiveSession: async () =>
        newestRelevant(
          await onCurrentPlacement(
            input,
            input.transport
              .listComputerSessions(input.workspaceId, {
                associatedSessionId: input.sessionId,
                includeTerminal: false,
              })
              .then(({ sessions }) => sessions),
          ),
          input.sessionId,
        )?.id ?? null,
      currentTarget: async (computerSessionId, reading) => {
        try {
          const { targets } = await input.transport.listComputerTargets(
            input.workspaceId,
            computerSessionId,
          );
          const current = targets.find((target) => target.current);
          if (current || !reading) return current?.id ?? null;
          // A first read without a window starts where the person would look:
          // the focused window, or the only screen when no window is focused.
          const only = (found: typeof targets) => (found.length === 1 ? found[0]!.id : null);
          return (
            only(targets.filter((target) => target.kind === "window" && target.focused)) ??
            only(targets.filter((target) => target.kind === "screen"))
          );
        } catch (error) {
          // The computer itself is gone: resolve afresh next time.
          if (isGoneBrowserError(error)) this.currentComputer.forgetSession(computerSessionId);
          throw error;
        }
      },
    });
  }
}
