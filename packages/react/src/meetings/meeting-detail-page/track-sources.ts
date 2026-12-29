import type { Recording } from "@opengeni/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isKeepingRecordingAudio } from "../../hooks/use-recordings";
import type { MeetingPlayerSource } from "../meeting-player";

/**
 * Fresh playback links for every prepared track. Links expire, so a failed one refetches.
 * While the meeting is processed, the player waits until every recorded track can
 * play: the first track alone sounds as if the rest (the call's side) was never recorded.
 */
export function useTrackSources(
  recording: Recording | null,
  getAudio: (trackNumber: number) => Promise<{ url: string }>,
): { sources: MeetingPlayerSource[]; reload: () => void } {
  const [sources, setSources] = useState<MeetingPlayerSource[]>([]);
  const [generation, setGeneration] = useState(0);
  const state = recording?.state;
  const playable = useMemo(() => {
    const tracks = recording?.tracks ?? [];
    const partial =
      (state === "processing" && tracks.some((track) => track.chunkCount > 0 && !track.playable)) ||
      isKeepingRecordingAudio(recording);
    return partial
      ? []
      : tracks.filter((track) => track.playable).map((track) => track.trackNumber);
  }, [recording, state]);
  const key = playable.join(",");
  const getAudioRef = useRef(getAudio);
  getAudioRef.current = getAudio;
  useEffect(() => {
    if (!key) {
      setSources([]);
      return;
    }
    let cancelled = false;
    void Promise.all(
      key.split(",").map(async (value) => {
        const trackNumber = Number(value);
        try {
          const audio = await getAudioRef.current(trackNumber);
          return { trackNumber, url: audio.url };
        } catch {
          return null;
        }
      }),
    ).then((loaded) => {
      if (!cancelled) {
        setSources(loaded.filter((source): source is MeetingPlayerSource => source !== null));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [key, generation]);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  return { sources, reload };
}
