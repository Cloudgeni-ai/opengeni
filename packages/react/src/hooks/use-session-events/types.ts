import type { ChatClient, SessionEvent, SessionStatus, StreamConnectionState } from "@opengeni/sdk";
import type { OlderHistoryLoadReceipt } from "../../older-history";
import type { EmbeddedSessionClientOverride } from "../../session-context";
import type { TimelineItem } from "../../timeline/types";
import type { LatestQuestionOptions } from "../latest-question";

export type SessionEventsConnectionState = StreamConnectionState | "idle" | "ended" | "error";

export type UseSessionEventsOptions = EmbeddedSessionClientOverride<ChatClient> & {
  /** Resume after this sequence (exclusive). Nonzero keeps full replay/resume semantics. */
  after?: number | undefined;
  /** Load a bounded tail by default, or opt back into full replay from `after`. */
  replay?: "windowed" | "full" | undefined;
  /** Pause the stream without unmounting (e.g. hidden tab). Defaults to true. */
  enabled?: boolean | undefined;
  /** Say in the timeline when OpenAI blocked an answer. Off by default. */
  nameProviderBlocks?: boolean | undefined;
};

export type UseSessionEventsResult = {
  /**
   * Loaded events, ordered by sequence, no duplicates. Windowed history holds a
   * session's conversation; a turn's steps (tool calls and outputs, streamed
   * reasoning and command output) are included while live and once a reader
   * opens that turn. Full replay holds every event.
   */
  events: SessionEvent[];
  /** Renderable timeline, including the bounded navigation witness for a distant queued prompt. */
  timeline: TimelineItem[];
  /** Latest session status observed in the event log, if any. */
  sessionStatus: SessionStatus | null;
  /** Sequence of the retained status projection, including events evicted from the window. */
  sessionStatusSequence?: number;
  connectionState: SessionEventsConnectionState;
  /**
   * True while the stream is reconnecting and Opengeni answered its last try
   * with the maintenance marker: an update is running. A plain dropped
   * connection leaves it false, so surfaces never call it an update.
   */
  serviceUpdating?: boolean | undefined;
  /** Highest sequence seen so far (0 before the first event). */
  lastSequence: number;
  /** Exact serialized bytes retained in the current browser event window. */
  windowBytes: number;
  /** Whether older delivered events were evicted from the browser window. */
  windowTruncated: boolean;
  /** True until the initial tail window has been applied (windowed mode). */
  initialLoading: boolean;
  /** A history window (including an empty tail) succeeded for this session/replay
   * identity. Stays true through later stream errors and navigation/reloads.
   * Full replay has no snapshot-completion watermark and does not set this by itself. */
  initialHistoryReady: boolean;
  /** Whether older durable events are available before the current window. */
  hasOlder: boolean;
  /** True while an older window is being fetched. */
  loadingOlder: boolean;
  /** Prepend an older density-bounded window; resolves true when more remain. */
  loadOlder: () => OlderHistoryLoadReceipt;
  /**
   * Durable events exist after the current window (history view jumped away
   * from the live tip, or a forward page is incomplete).
   */
  hasNewer: boolean;
  /** True while a newer history page is being fetched. */
  loadingNewer: boolean;
  /**
   * Append one density-bounded newer page without pulling the whole gap.
   * Resolves true when more newer history remains.
   */
  loadNewer: () => Promise<boolean>;
  /** True while replacing the window with the session start. */
  loadingOldest: boolean;
  /**
   * Jump to the durable session start: one bounded oldest window, no middle.
   * Leaves live streaming until {@link jumpToLatest} (or loadNewer catches up).
   */
  loadOldest: () => Promise<boolean>;
  /** True while reloading the live tip window. */
  loadingLatest: boolean;
  /**
   * Reload the newest bounded tip and resume live streaming. Use for
   * "Jump to latest" when the tip is not in memory (history view).
   */
  jumpToLatest: () => Promise<void>;
  /** Resolve the newest eligible durable human question. Pending prompts use the
   * optional queue destination and return null; started prompts load their actual
   * turn context (pass `timeline` to MessageTimeline as `items`). */
  jumpToLatestQuestion: (options?: LatestQuestionOptions) => Promise<number | null>;
  /** Replace history with a bounded window containing this exact durable event. */
  jumpToSequence: (sequence: number, options?: { signal?: AbortSignal }) => Promise<boolean>;
  loadingTarget: boolean;
  error: Error | null;
};
