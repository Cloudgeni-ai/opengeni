/**
 * The app's one meeting recorder, held above the screens so a recording keeps
 * going while the person moves around the app (and, with the native module,
 * while the phone is locked or another app is in front).
 *
 * Audio is written to the phone's storage as it is captured and uploaded in the
 * background. Unsent audio is kept per `storeScope` (the signed-in account) and
 * only ever uploaded with that account's client; recordings the app could not
 * finish (killed, offline) finish the next time that account is active.
 *
 * The recorder runs in a host beside the screens, not around them: a new
 * `storeScope` or workspace starts a fresh recorder without remounting the
 * screens below, and the live snapshot, which changes several times a second
 * while recording, re-renders only the components that read it.
 *
 * A recording belongs to the workspace it started in: switching workspace
 * while one is being captured leaves it recording there, and the recorder
 * moves to the new workspace once it stops. A new account still ends it.
 *
 * While the app is in the background (the phone locked, another app in
 * front) the screens are told nothing: the clock, the level and the live
 * transcript change several times a second, and redrawing screens nobody
 * sees costs enough CPU that iOS ends the app, and the recording with it.
 * Capture and upload go on; the screens get the latest state when the app
 * is back.
 */
import {
  registerLiveRecordingCapture,
  useRecorder,
  useRecordingsClient,
  type UseRecorderResult,
} from "@opengeni/react/recordings";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState } from "react-native";
import { useNativeRecorderPlatform, type NativeRecorderPlatformOptions } from "../recordings";
import { AudioImportError } from "./audio-files";
import { keepSendingMeetingPhotos, type PendingMeetingPhoto } from "./meeting-photo-queue";
import {
  meetingPhotoQueue,
  meetingPhotoSender,
  takeMeetingPhoto,
  type MeetingPhotoResult,
} from "./meeting-photos";

export type MeetingRecorder = UseRecorderResult & {
  /** Recordings whose upload finished while the app was open, newest last. */
  finished: readonly string[];
  /** Photos taken during meetings that their meetings don't have yet, oldest first. */
  photos: readonly PendingMeetingPhoto[];
  /**
   * Take a photo for the meeting being recorded, pinned to this moment. Null
   * when nothing is recording or the server can't keep meeting images.
   */
  takePhoto: (() => Promise<MeetingPhotoResult>) | null;
  /** Send a failed photo again. Absent when the app built this object without it. */
  retryPhoto?: (imageId: string) => void;
  /**
   * Delete a photo that its meeting doesn't have yet from the phone. Absent
   * when the app built this object without it.
   */
  removePhoto?: (imageId: string) => void;
};

type PhotoActions = Required<Pick<MeetingRecorder, "retryPhoto" | "removePhoto">>;

type RecorderStore = {
  get: () => MeetingRecorder | null;
  subscribe: (listener: () => void) => () => void;
  set: (recorder: UseRecorderResult) => void;
  /** Stop showing this recorder, unless another has replaced it already. */
  release: (recorder: UseRecorderResult) => void;
  markFinished: (recordingId: string) => void;
  setPhotos: (photos: readonly PendingMeetingPhoto[]) => void;
  setPhotoActions: (actions: PhotoActions) => void;
  setTakePhoto: (takePhoto: MeetingRecorder["takePhoto"]) => void;
  /** In the background the screens hear nothing; back in front they get the latest. */
  setForeground: (foreground: boolean) => void;
};

function createRecorderStore(): RecorderStore {
  let recorder: UseRecorderResult | null = null;
  let finished: readonly string[] = [];
  let photos: readonly PendingMeetingPhoto[] = [];
  let takePhoto: MeetingRecorder["takePhoto"] = null;
  let photoActions: PhotoActions = { retryPhoto: () => {}, removePhoto: () => {} };
  let snapshot: MeetingRecorder | null = null;
  let foreground = true;
  let stale = false;
  const listeners = new Set<() => void>();
  const publish = () => {
    if (!foreground) {
      stale = true;
      return;
    }
    stale = false;
    snapshot = recorder ? { ...recorder, finished, photos, takePhoto, ...photoActions } : null;
    for (const listener of listeners) listener();
  };
  return {
    get: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      if (next === recorder) return;
      recorder = next;
      publish();
    },
    release: (previous) => {
      if (previous !== recorder) return;
      recorder = null;
      publish();
    },
    markFinished: (recordingId) => {
      finished = [...finished.filter((id) => id !== recordingId), recordingId];
      publish();
    },
    setPhotos: (next) => {
      if (next === photos) return;
      photos = next;
      publish();
    },
    setPhotoActions: (next) => {
      photoActions = next;
      publish();
    },
    setTakePhoto: (next) => {
      if (next === takePhoto) return;
      takePhoto = next;
      publish();
    },
    setForeground: (next) => {
      foreground = next;
      if (foreground && stale) publish();
    },
  };
}

/** Whether the app is in front (not in the background), following it as it changes. */
export function useAppInForeground(): boolean {
  const [foreground, setForeground] = useState(() => AppState.currentState !== "background");
  useEffect(() => {
    setForeground(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (state) =>
      setForeground(state !== "background"),
    );
    return () => subscription.remove();
  }, []);
  return foreground;
}

const MeetingRecorderContext = createContext<RecorderStore | null>(null);

export type MeetingRecorderProviderProps = NativeRecorderPlatformOptions & {
  /** The SDK client recordings upload with. The provider's client otherwise. */
  client?: object;
  /**
   * The workspace recordings are made in. The provider's workspace when
   * omitted; null while the host is still finding it (no recorder until then).
   */
  workspaceId?: string | null;
  /**
   * Asked before a recording starts or an audio file is imported (both are
   * transcribed): false leaves nothing started, and the import fails with an
   * `AudioImportError` whose reason is `declined`. A rejection counts as false.
   */
  beforeCapture?: () => Promise<boolean>;
  children: ReactNode;
};

/**
 * Hold one recorder for everything below. When the account changes, pass its
 * client and a new `storeScope`: the recorder for the old account stops
 * capturing and finishes its uploads, and a fresh one starts for the new one.
 */
export function MeetingRecorderProvider({
  client,
  workspaceId,
  beforeCapture,
  children,
  ...platformOptions
}: MeetingRecorderProviderProps) {
  const store = useMemo(createRecorderStore, []);
  useEffect(() => {
    store.setForeground(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (state) =>
      store.setForeground(state !== "background"),
    );
    return () => subscription.remove();
  }, [store]);
  const scope = platformOptions.storeScope ?? "";
  const busy = useSyncExternalStore(
    store.subscribe,
    () => isCapturing(store.get()),
    () => false,
  );
  // The host stays in the workspace a capture started in until it stops; a
  // new account replaces it at once.
  const [pinned, setPinned] = useState({ scope, workspaceId });
  if (pinned.scope !== scope || (!busy && pinned.workspaceId !== workspaceId)) {
    setPinned({ scope, workspaceId });
  }
  const hostWorkspaceId = pinned.scope === scope ? pinned.workspaceId : workspaceId;
  return (
    <MeetingRecorderContext.Provider value={store}>
      {children}
      {hostWorkspaceId === null ? null : (
        <RecorderHost
          key={`${scope}\n${hostWorkspaceId ?? ""}`}
          store={store}
          {...(client ? { client } : {})}
          {...(hostWorkspaceId ? { workspaceId: hostWorkspaceId } : {})}
          {...(beforeCapture ? { beforeCapture } : {})}
          {...platformOptions}
        />
      )}
    </MeetingRecorderContext.Provider>
  );
}

/** Runs the recorder and publishes it to the provider's store; renders nothing. */
function RecorderHost({
  store,
  client,
  workspaceId,
  beforeCapture,
  ...platformOptions
}: NativeRecorderPlatformOptions & {
  store: RecorderStore;
  client?: object;
  workspaceId?: string;
  beforeCapture?: () => Promise<boolean>;
}) {
  const platform = useNativeRecorderPlatform(platformOptions);
  const ownerId = platformOptions.storeScope;
  const ungated = useRecorder({
    ...(client ? { client } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(ownerId ? { ownerId } : {}),
    platform,
    onFinished: (recordingId) => store.markFinished(recordingId),
  });
  const ask = useRef(beforeCapture);
  ask.current = beforeCapture;
  const gated = Boolean(beforeCapture);
  const recorder = useMemo<UseRecorderResult>(() => {
    if (!gated) return ungated;
    const allowed = async () => {
      try {
        return (await ask.current?.()) ?? true;
      } catch {
        return false;
      }
    };
    return {
      ...ungated,
      start: async (...args) => {
        if (await allowed()) await ungated.start(...args);
      },
      importAudio: async (input) => {
        if (await allowed()) return ungated.importAudio(input);
        throw new AudioImportError("declined", "The audio wasn't imported.");
      },
    };
  }, [gated, ungated]);
  // Signing this account out while it records discards the capture when the
  // person chooses to, so no audio is written after its files are gone.
  const capturing = recorder.state === "recording" || recorder.state === "paused";
  const discardCapture = useRef(recorder.discard);
  discardCapture.current = recorder.discard;
  useEffect(() => {
    if (!capturing) return;
    return registerLiveRecordingCapture({
      ownerId: ownerId ?? null,
      discard: () => discardCapture.current(),
    });
  }, [capturing, ownerId]);
  const published = useRef(recorder);
  useLayoutEffect(() => {
    published.current = recorder;
    store.set(recorder);
  });
  // A host for another account may already have published its own recorder.
  useEffect(() => () => store.release(published.current), [store]);
  useMeetingPhotos({ store, scope: ownerId, client, workspaceId, recorder, platform });
  return null;
}

/**
 * The account's waiting photos for the screens, sent with its client: at
 * once, whenever one is taken, when the app is back in front, when a
 * recording starts or stops, and again a while after a failure. While a
 * meeting records, `takePhoto` adds one to it.
 */
function useMeetingPhotos({
  store,
  scope,
  client,
  workspaceId,
  recorder,
  platform,
}: {
  store: RecorderStore;
  scope: string | undefined;
  client: object | undefined;
  workspaceId: string | undefined;
  recorder: UseRecorderResult;
  platform: ReturnType<typeof useNativeRecorderPlatform>;
}): void {
  const recordings = useRecordingsClient({
    ...(client ? { client } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  });
  const queue = useMemo(() => meetingPhotoQueue(scope), [scope]);
  const send = useMemo(
    () => meetingPhotoSender(recordings.client, () => platform.createStore()),
    [recordings.client, platform],
  );
  const foreground = useAppInForeground();
  const live = recorder.state === "recording" || recorder.state === "paused";

  useEffect(() => {
    const publish = () => store.setPhotos(queue.photos());
    publish();
    store.setPhotoActions({ retryPhoto: queue.retry, removePhoto: queue.remove });
    return queue.subscribe(publish);
  }, [queue, store]);

  useEffect(() => {
    if (!send || !foreground) return;
    return keepSendingMeetingPhotos(queue, send);
  }, [queue, send, foreground, live]);

  const latest = useRef(recorder);
  latest.current = recorder;
  const recordingId = live ? recorder.recordingId : null;
  const takePhoto = useCallback(
    async () =>
      await takeMeetingPhoto({
        ...(scope ? { scope } : {}),
        workspaceId: recordings.workspaceId,
        recordingId: recordingId!,
        // The moment the button was pressed, not when the camera closes.
        positionMilliseconds: latest.current.elapsedMilliseconds,
      }),
    [scope, recordings.workspaceId, recordingId],
  );
  const offered = recordingId && send ? takePhoto : null;
  useLayoutEffect(() => store.setTakePhoto(offered), [store, offered]);
  useEffect(() => () => store.setTakePhoto(null), [store]);
}

/** The live recorder, or null outside a {@link MeetingRecorderProvider} or before it is ready. */
export function useMeetingRecorder(): MeetingRecorder | null {
  const store = useContext(MeetingRecorderContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.get ?? nullSnapshot,
    nullSnapshot,
  );
}

/** True while capture holds the microphone. */
export function isCapturing(recorder: MeetingRecorder | null): boolean {
  const state = recorder?.state;
  return (
    state === "starting" || state === "recording" || state === "paused" || state === "stopping"
  );
}

/** Whether a meeting is still recorded or sent from this phone, so the list may not have it yet. */
export function isOnItsWay(recorder: MeetingRecorder, recordingId: string): boolean {
  if (isCapturing(recorder) && recorder.recordingId === recordingId) return true;
  const upload = recorder.uploads[recordingId];
  return Boolean(upload && !upload.finalized && !upload.discarded && !upload.failed);
}

function noopSubscribe(): () => void {
  return () => {};
}

function nullSnapshot(): null {
  return null;
}
