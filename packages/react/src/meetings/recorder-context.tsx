/**
 * The workspace's one meeting recorder, held above the routes so a recording
 * keeps going while the person moves around the app.
 *
 * The capture code (MediaRecorder, IndexedDB, the uploader) loads lazily: the
 * host mounts the first time someone opens Meetings, or at startup when this
 * browser still holds a recording that hasn't finished uploading. The live
 * snapshot changes several times a second while recording, so it lives in an
 * external store; only the components that read it re-render.
 *
 * In the desktop app, the provider also carries out the call notifications'
 * choices; the host says where Meetings and a meeting are with
 * `onOpenMeetings` and `onOpenMeeting`.
 *
 * A recording belongs to the workspace it started in and keeps going when the
 * person moves to another workspace: the recorder follows the host's current
 * workspace only while nothing is being captured. It belongs to the person
 * too: a host that signs people in passes them as `scope`, and a recording
 * ends at once when they sign out or someone else signs in.
 */
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  getDesktopBridge,
  getDesktopMeetingDetection,
  type DesktopAppShot,
} from "@opengeni/sdk/desktop-bridge";
import {
  APP_SHOT_ORDER,
  handleDesktopAppShots,
  hasDesktopAppShotHandler,
  passDesktopAppShot,
} from "../lib/desktop-app-shots";
import { useOpenGeniText } from "../messages/runtime";
import { OpenGeniContext } from "../session-context";
import type { UseRecorderResult } from "../recordings";
import { canStartRecording, capturing } from "./recorder-state";

export { canStartRecording } from "./recorder-state";

export type MeetingRecorder = UseRecorderResult;

/**
 * A recording someone asked for outside the recorder, such as from a desktop
 * call notification. An empty title leaves the name to Opengeni; `app` marks
 * a title the app guessed (the call app's name), which a calendar event or
 * the conversation replaces. `calendarEvent` is the owner's calendar event
 * the meeting is of, such as one joined from a reminder; it names the meeting.
 * `callApp` is the app the call is in (not a browser), so a calendar event
 * whose link joins another service never names it.
 */
export type MeetingStartRequest = {
  title: string;
  titleSource?: "person" | "app";
  calendarEvent?: { provider: "google" | "microsoft"; id: string };
  callApp?: string;
};

export type MeetingRecorderStore = {
  get: () => MeetingRecorder | null;
  subscribe: (listener: () => void) => () => void;
  /** Publish the recorder, and the workspace its recordings go to. */
  set: (recorder: MeetingRecorder | null, workspaceId?: string | null) => void;
  /** Recordings whose upload finished in this tab, newest last. */
  finished: () => readonly string[];
  markFinished: (recordingId: string) => void;
  /** A start the recorder panel should make as soon as it can, or null. */
  pendingStart: () => MeetingStartRequest | null;
  requestStart: (request: MeetingStartRequest) => void;
  /** Take the pending start, so it happens once. */
  takeStart: () => MeetingStartRequest | null;
  /** Load the capture code. Idempotent. */
  activate: () => void;
  /**
   * The workspace the recorder's recordings go to: while one records, the
   * workspace it started in, even after the person moved to another one.
   * Absent from stores made before it existed.
   */
  workspaceId?: () => string | null;
  /**
   * Open a recorded meeting in its own workspace, through the host's
   * `onOpenMeeting`. False when the host gave no way to.
   */
  openMeeting?: (recordingId: string, workspaceId: string) => boolean;
};

export function createMeetingRecorderStore(
  onActivate: () => void = () => {},
  onOpenMeeting: (recordingId: string, workspaceId: string) => boolean = () => false,
): MeetingRecorderStore {
  let current: MeetingRecorder | null = null;
  let currentWorkspaceId: string | null = null;
  let finished: string[] = [];
  let pending: MeetingStartRequest | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (recorder, workspaceId = null) => {
      current = recorder;
      currentWorkspaceId = recorder ? workspaceId : null;
      // A recording that started some other way (the Start button) uses up a
      // start still waiting, so it can't begin a second one after Stop.
      if (pending && capturing(recorder?.state)) pending = null;
      notify();
    },
    workspaceId: () => currentWorkspaceId,
    finished: () => finished,
    markFinished: (recordingId) => {
      finished = [...finished.filter((id) => id !== recordingId), recordingId];
      notify();
    },
    pendingStart: () => pending,
    requestStart: (request) => {
      pending = request;
      onActivate();
      notify();
    },
    takeStart: () => {
      const request = pending;
      if (request) {
        pending = null;
        notify();
      }
      return request;
    },
    activate: onActivate,
    openMeeting: (recordingId, workspaceId) => onOpenMeeting(recordingId, workspaceId),
  };
}

const MeetingRecorderContext = createContext<MeetingRecorderStore | null>(null);

export const MeetingRecorderStoreProvider = MeetingRecorderContext.Provider;

const LazyRecorderHost = lazy(() => import("./recorder-host"));

const RECORDING_DATABASE = "opengeni-recordings";

/** True when this browser still holds recording chunks from an earlier visit. */
async function hasLocalRecordings(): Promise<boolean> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return false;
  try {
    const databases = await indexedDB.databases();
    return databases.some((database) => database.name === RECORDING_DATABASE);
  } catch {
    return false;
  }
}

export function MeetingRecorderProvider({
  workspaceId,
  scope,
  ownerId,
  client,
  onOpenMeetings,
  onOpenMeeting,
  children,
}: {
  /** The workspace recordings go to; null while the host is still finding it. */
  workspaceId: string | null;
  /**
   * Who records, such as the signed-in person's id, for a host that mounts
   * this above sign-in. A new value ends a recording at once and starts a
   * fresh recorder; null means nobody is signed in, so there is no recorder.
   * Omit it when the host remounts the provider when the person changes.
   */
  scope?: string | null | undefined;
  /**
   * The recording person's key for their recordings on this device, such as
   * their sign-in email (see `recordingOwnerKey`), so signing them out finds
   * and removes what is still here. Absent: recordings carry no owner.
   */
  ownerId?: string | null | undefined;
  /**
   * The SDK client the recorder uploads with, for a host that mounts this
   * above its routes without an <OpenGeniProvider> there. The provider's
   * client otherwise.
   */
  client?: object | undefined;
  /** Show the Meetings page, where a desktop call notification's recording starts. */
  onOpenMeetings?: (() => void) | undefined;
  /**
   * Show one meeting, after a desktop call notification stopped its recording
   * or a recording made in another workspace stopped. `workspaceId` is the
   * workspace the meeting is in, which may not be the one shown.
   */
  onOpenMeeting?: ((recordingId: string, workspaceId: string) => void) | undefined;
  children: ReactNode;
}) {
  const [active, setActive] = useState(false);
  const openMeeting = useRef(onOpenMeeting);
  useEffect(() => {
    openMeeting.current = onOpenMeeting;
  });
  const store = useMemo(
    () =>
      createMeetingRecorderStore(
        () => setActive(true),
        (recordingId, recordingWorkspaceId) => {
          if (!openMeeting.current) return false;
          openMeeting.current(recordingId, recordingWorkspaceId);
          return true;
        },
      ),
    [],
  );
  useEffect(() => {
    let cancelled = false;
    void hasLocalRecordings().then((found) => {
      if (found && !cancelled) setActive(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Leaving a workspace must not end a recording made in it: the host, and
  // with it the capture, stays in the recording's workspace until it stops,
  // then follows the host's current workspace. Another person (scope) gets a
  // fresh host at once, which ends the capture.
  const busy = useSyncExternalStore(
    store.subscribe,
    () => capturing(store.get()?.state),
    () => false,
  );
  useDesktopMeetingRequests(store, {
    // The desktop app asks about calls only while a page can record them:
    // someone signed in, with a workspace to record to, or a recording going.
    canRecord: scope !== null && (workspaceId !== null || busy),
    signedOut: scope === null,
    onOpenMeetings,
  });
  const sessionClient = useContext(OpenGeniContext)?.client;
  useDesktopMeetingShots(store, client ?? sessionClient);
  // A start someone asked for belongs to who was signed in then.
  useEffect(() => {
    store.takeStart();
  }, [store, scope]);
  const [host, setHost] = useState({ scope, workspaceId });
  if (host.scope !== scope || (!busy && host.workspaceId !== workspaceId)) {
    setHost({ scope, workspaceId });
  }
  const hostWorkspaceId = host.scope === scope ? host.workspaceId : workspaceId;
  return (
    <MeetingRecorderContext.Provider value={store}>
      {children}
      {active && scope !== null && hostWorkspaceId ? (
        <Suspense fallback={null}>
          <LazyRecorderHost
            key={`${scope ?? ""}:${hostWorkspaceId}`}
            store={store}
            workspaceId={hostWorkspaceId}
            ownerId={ownerId ?? null}
            client={client}
          />
        </Suspense>
      ) : null}
    </MeetingRecorderContext.Provider>
  );
}

const NO_FINISHED: readonly string[] = [];

/**
 * The desktop app's screenshot shortcut while this page records a meeting:
 * the window goes to the meeting at the moment the shortcut was pressed.
 * What the meeting doesn't take goes on to the host's chats, when it has
 * them; otherwise this says what happened.
 */
function useDesktopMeetingShots(store: MeetingRecorderStore, base: object | undefined): void {
  const recordingAt = useRecordingAtOf(store);
  const msg = useOpenGeniText();
  const latest = useRef({ recordingAt, base, msg });
  useEffect(() => {
    latest.current = { recordingAt, base, msg };
  });
  useEffect(() => {
    const bridge = getDesktopBridge()?.appShots;
    if (!bridge) return;
    const load = () => import("./desktop-meeting-shots");
    // A chat to send a capture to instead, when the host has one.
    const chat = () =>
      hasDesktopAppShotHandler(APP_SHOT_ORDER.meeting)
        ? (shot: DesktopAppShot) => passDesktopAppShot({ ok: true, shot }, APP_SHOT_ORDER.meeting)
        : null;
    const stopCaptures = handleDesktopAppShots(APP_SHOT_ORDER.meeting, (result, next) => {
      const current = latest.current;
      if (result.ok && result.meeting) {
        // The meeting recording when the shortcut was pressed, even if it has
        // stopped since: never one started while the window was being read.
        const meeting = current.recordingAt(Date.parse(result.shot.capturedAt));
        const { meeting: taken, ...unpinned } = result;
        if (meeting && current.base) {
          const sdkClient = current.base;
          void load().then(({ addShotToMeeting }) =>
            addShotToMeeting({
              base: sdkClient,
              bridge,
              shot: result.shot,
              meeting,
              positionMilliseconds: taken.positionMilliseconds,
              toChat: chat(),
              msg: current.msg,
            }),
          );
          return;
        }
        // The app saw a recording this page didn't.
        const inChat = next(unpinned);
        bridge.meetingImage?.({
          kind: "failed",
          message: "This window wasn't recording that meeting.",
          toChat: inChat,
        });
        if (!inChat) {
          void load().then(({ explainUnhandledShot }) =>
            explainUnhandledShot(bridge, unpinned, current.msg),
          );
        }
        return;
      }
      if (next(result)) return;
      void load().then(({ explainUnhandledShot }) =>
        explainUnhandledShot(bridge, result, current.msg),
      );
    });
    const stopMoves = bridge.onSendToChat?.((imageId) => {
      const toChat = chat();
      const { base: sdkClient, msg: text } = latest.current;
      if (!toChat || !sdkClient) return;
      void load().then(({ moveShotToChat }) => moveShotToChat(sdkClient, imageId, toChat, text));
    });
    return () => {
      stopCaptures();
      stopMoves?.();
    };
  }, []);
}

/**
 * The desktop app's meeting card: "Record" opens Meetings and starts
 * recording the call; "Stop recording" (the call ended) stops and opens the
 * meeting.
 */
function useDesktopMeetingRequests(
  store: MeetingRecorderStore,
  navigation: {
    canRecord: boolean;
    signedOut: boolean;
    onOpenMeetings?: (() => void) | undefined;
  },
): void {
  const latest = useRef(navigation);
  useEffect(() => {
    latest.current = navigation;
  });
  const canRecord = navigation.canRecord;
  useEffect(() => {
    // Taking choices tells the app this page can record; stopping while the
    // page stays (signed out, no workspace) tells it nobody can.
    if (!canRecord) return;
    // The bridge itself, not the app layer's helper, which would bring every
    // contract into this module, mounted above a host's routes. Any Electron
    // app that embeds these pages can offer it, not only the Opengeni app.
    const detection = getDesktopMeetingDetection();
    if (!detection) return;
    return detection.onRequest((request) => {
      const recorder = store.get();
      if (request.kind === "record") {
        // Nobody signed in: a start kept for later would record, for whoever
        // signs in next, a call that may be long over.
        if (latest.current.signedOut) return;
        // The call app's name is only a guess at the meeting's; the calendar
        // event a reminder joined names it.
        const start: MeetingStartRequest = {
          title: request.title,
          titleSource: "app",
          ...(request.calendarEvent ? { calendarEvent: request.calendarEvent } : {}),
          ...(typeof request.callApp === "string" && request.callApp.trim()
            ? { callApp: request.callApp.trim().slice(0, 100) }
            : {}),
        };
        // Already recording shows that recording rather than start a second
        // one, unless the person chose to switch to recording the next meeting:
        // this one stops and is kept, then the next starts.
        if (canStartRecording(recorder?.state)) {
          store.requestStart(start);
        } else if (
          request.replace === true &&
          recorder &&
          (recorder.state === "recording" || recorder.state === "paused")
        ) {
          // A stop that fails leaves that recording showing its error, and starts nothing.
          void recorder.stop().then(
            () => store.requestStart(start),
            () => undefined,
          );
        }
        latest.current.onOpenMeetings?.();
        return;
      }
      const recordingId = recorder?.recordingId ?? null;
      const recordingWorkspaceId = store.workspaceId?.() ?? null;
      if (request.kind === "open") {
        // The app's menu: show the meeting this page records, its live transcript.
        const opened =
          recordingId && recordingWorkspaceId && capturing(recorder?.state)
            ? store.openMeeting?.(recordingId, recordingWorkspaceId)
            : false;
        if (!opened) latest.current.onOpenMeetings?.();
        return;
      }
      if (request.kind !== "stop") return;
      if (!recorder || (recorder.state !== "recording" && recorder.state !== "paused")) return;
      void recorder.stop().then(() => {
        if (recordingId && recordingWorkspaceId) {
          store.openMeeting?.(recordingId, recordingWorkspaceId);
        }
      });
    });
  }, [store, canRecord]);
}

/** The start a desktop notification asked for, until the recorder panel takes it. */
export function usePendingMeetingStart(): {
  request: MeetingStartRequest | null;
  take: () => MeetingStartRequest | null;
} {
  const store = useContext(MeetingRecorderContext);
  const request = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.pendingStart ?? nullSnapshot,
    nullSnapshot,
  );
  return { request, take: store?.takeStart ?? nullSnapshot };
}

/** The live recorder, loading it on first use. Null until the capture code is ready. */
export function useMeetingRecorder(): {
  recorder: MeetingRecorder | null;
  finished: readonly string[];
  /** The workspace the recorder's recording is in; may differ from the one shown. */
  workspaceId: string | null;
  /**
   * Open a meeting the recorder made in its own workspace. False when the
   * host gave no way to, so the caller opens it as usual.
   */
  openMeeting: (recordingId: string, workspaceId: string) => boolean;
} {
  const store = useContext(MeetingRecorderContext);
  useEffect(() => store?.activate(), [store]);
  const recorder = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.get ?? nullSnapshot,
    nullSnapshot,
  );
  const finished = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.finished ?? (() => NO_FINISHED),
    () => NO_FINISHED,
  );
  const workspaceId = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.workspaceId ?? nullSnapshot,
    nullSnapshot,
  );
  return { recorder, finished, workspaceId, openMeeting: store?.openMeeting ?? neverOpens };
}

/** Only the recorder's state word, for the rail: re-renders on state changes, not on every tick. */
export function useMeetingRecorderState(): MeetingRecorder["state"] | null {
  const store = useContext(MeetingRecorderContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.get()?.state ?? null,
    () => null,
  );
}

/**
 * The workspace the recorder's recording is in, which may not be the one
 * shown; null outside a recorder provider or before it records. Doesn't
 * load the capture code.
 */
export function useMeetingRecorderWorkspaceId(): string | null {
  const store = useContext(MeetingRecorderContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.workspaceId ?? nullSnapshot,
    nullSnapshot,
  );
}

/** A meeting this tab recorded, from when to when (null while it still records). */
type RecordedStretch = {
  recordingId: string;
  workspaceId: string;
  from: number;
  until: number | null;
};

/** How many recent meetings `useMeetingRecordingAt` remembers. */
const RECORDED_STRETCHES_KEPT = 4;

/**
 * Reads, when called, the meeting this tab was recording at a moment (epoch
 * milliseconds), even if it has stopped since; null when none was. For work
 * that started at one moment and finishes later, such as a screenshot whose
 * window text takes a while to read: it belongs to the meeting of the moment
 * the shortcut was pressed, never to one started afterwards.
 */
export function useMeetingRecordingAt(): (
  at: number,
) => { recordingId: string; workspaceId: string } | null {
  return useRecordingAtOf(useContext(MeetingRecorderContext));
}

function useRecordingAtOf(
  store: MeetingRecorderStore | null,
): (at: number) => { recordingId: string; workspaceId: string } | null {
  const stretches = useRef<RecordedStretch[]>([]);
  useEffect(() => {
    if (!store) return;
    const note = () => {
      const recorder = store.get();
      const workspaceId = store.workspaceId?.() ?? null;
      const live =
        recorder?.recordingId &&
        workspaceId &&
        (recorder.state === "recording" || recorder.state === "paused")
          ? recorder.recordingId
          : null;
      const list = stretches.current;
      const open = list.at(-1)?.until === null ? list.at(-1)! : null;
      if (open && open.recordingId === live) return;
      const now = Date.now();
      if (open) open.until = now;
      if (live) list.push({ recordingId: live, workspaceId: workspaceId!, from: now, until: null });
      stretches.current = list.slice(-RECORDED_STRETCHES_KEPT);
    };
    note();
    return store.subscribe(note);
  }, [store]);
  return useCallback((at: number) => {
    const list = stretches.current;
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const stretch = list[index]!;
      if (stretch.from <= at && (stretch.until === null || at <= stretch.until)) {
        return { recordingId: stretch.recordingId, workspaceId: stretch.workspaceId };
      }
    }
    return null;
  }, []);
}

/** A track whose source went away while recording: which, and whether it comes back by itself. */
export type MeetingRecorderLostTrack = {
  source: MeetingRecorder["tracks"][number]["source"];
  lost: NonNullable<MeetingRecorder["tracks"][number]["lost"]>;
  systemAudioKind: MeetingRecorder["systemAudioKind"];
};

/**
 * The first track that records nothing because its source went away, while
 * recording or paused; null otherwise, or before the capture code loads. For
 * a sign outside the recorder, such as the tab's title. Doesn't load the
 * capture code, and re-renders only when it changes.
 */
export function useMeetingRecorderLostTrack(): MeetingRecorderLostTrack | null {
  const store = useContext(MeetingRecorderContext);
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => {
      const recorder = store?.get();
      if (recorder?.state !== "recording" && recorder?.state !== "paused") return null;
      const track = recorder.tracks.find((item) => item.lost);
      return track?.lost ? `${track.source}|${track.lost}|${recorder.systemAudioKind ?? ""}` : null;
    },
    () => null,
  );
  return useMemo(() => {
    if (!key) return null;
    const [source, lost, kind] = key.split("|");
    return {
      source: source as MeetingRecorderLostTrack["source"],
      lost: lost as MeetingRecorderLostTrack["lost"],
      systemAudioKind: (kind || null) as MeetingRecorderLostTrack["systemAudioKind"],
    };
  }, [key]);
}

/**
 * The recorder's Start and Stop, for the app's actions (⌘K, keys, the desktop
 * menu bar). Null without a recorder provider. Re-renders on state changes,
 * not on every tick.
 */
export type MeetingRecorderControls = {
  /** The recorder's state; null until its capture code loads. */
  state: MeetingRecorder["state"] | null;
  /** Whether this browser can record; null until the capture code loads. */
  supported: boolean | null;
  /**
   * Start recording as the Meetings page's Start recording button does, once
   * that page's recorder is ready; the caller shows Meetings next. Does
   * nothing while a recording is going.
   */
  requestStart: () => void;
  /** Stop the recording and open it, as a desktop call notification's Stop does. */
  stop: () => Promise<StoppedMeeting | null>;
};

/** The meeting a Stop ended; `opened` is false when the host gave no way to open it. */
export type StoppedMeeting = { recordingId: string; workspaceId: string; opened: boolean };

export function useMeetingRecorderControls(): MeetingRecorderControls | null {
  const store = useContext(MeetingRecorderContext);
  const state = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.get()?.state ?? null,
    () => null,
  );
  const supported = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.get()?.supported ?? null,
    () => null,
  );
  return useMemo(() => {
    if (!store) return null;
    return {
      state,
      supported,
      requestStart: () => {
        if (canStartRecording(store.get()?.state)) store.requestStart({ title: "" });
      },
      stop: async () => {
        const recorder = store.get();
        if (!recorder || (recorder.state !== "recording" && recorder.state !== "paused")) {
          return null;
        }
        const recordingId = recorder.recordingId;
        const recordingWorkspaceId = store.workspaceId?.() ?? null;
        await recorder.stop();
        if (!recordingId || !recordingWorkspaceId) return null;
        const opened = store.openMeeting?.(recordingId, recordingWorkspaceId) ?? false;
        return { recordingId, workspaceId: recordingWorkspaceId, opened };
      },
    };
  }, [store, state, supported]);
}

function noopSubscribe(): () => void {
  return () => {};
}

function nullSnapshot(): null {
  return null;
}

function neverOpens(): boolean {
  return false;
}
