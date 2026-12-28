/**
 * The controls of a meeting being recorded on this phone: the clock, a level
 * meter, the live preview, a camera button that adds a photo at this moment,
 * Pause or Resume and Stop, and one line saying where the audio is. The same
 * card shows on the meetings list and on the meeting itself.
 */
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  formatClock,
  formatDuration,
  groupLiveTurns,
  microphoneSilenceWatch,
  tidyLiveText,
  tidyPartialText,
} from "@opengeni/react/recordings";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { AccessibilityInfo, Alert, Animated, Linking, ScrollView, Text, View } from "react-native";
import { Button, fontStyle, useNativeTimelineTheme, withAlpha } from "../timeline";
import { phoneLiveStatus, phoneRecorderErrorText, phoneUploadLine } from "./phone-text";
import { useAppInForeground, type MeetingRecorder } from "./recorder";

/** How long "Photo added at 12:34" stays under the buttons. */
const PHOTO_NOTE_MILLISECONDS = 6_000;

/** A meeting recording on this phone, with everything to run it. */
export function LiveRecorderCard({
  recorder,
  showTranscriptionModels = true,
  children,
}: {
  recorder: MeetingRecorder;
  /** Whether errors may name transcription models and their providers. */
  showTranscriptionModels?: boolean;
  children?: ReactNode;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const live = recorder.state === "recording" || recorder.state === "paused";
  const silent = useSilentMicrophone(recorder, recorder.state === "recording");
  const line = phoneUploadLine(msg, recorder, showTranscriptionModels);
  const photo = usePhotoButton(recorder);
  const unsent = recorder.photos.filter(
    (candidate) => candidate.recordingId === recorder.recordingId,
  );
  // One that failed isn't on its way, so then none are said to be.
  const unsentLine =
    unsent.length === 0
      ? ""
      : msg(
          unsent.some((candidate) => candidate.failed)
            ? "native.meetings.photos.notUploaded"
            : "native.meetings.photos.waiting",
          { count: unsent.length },
        );
  const stateLabel =
    recorder.state === "paused"
      ? msg("meetings.recorderPanel.paused")
      : recorder.state === "stopping"
        ? msg("meetings.recorderPanel.saving")
        : recorder.state === "starting"
          ? msg("native.meetings.meetingsList.starting")
          : msg("meetings.recorderPanel.recording2");
  // The microphone warning and the photo line are separate facts, so both
  // show: a photo taken while the microphone is silent still says it was
  // added (or is waiting to upload). The general upload line gives way to
  // the warning.
  const progress =
    photo.note ?? ([silent ? "" : line, unsentLine].filter(Boolean).join(" ") || null);
  const note = recorder.error ? null : silent || progress ? (
    <View style={{ gap: 6 }}>
      {silent ? (
        <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c.danger }}>
          {msg("native.meetings.meetingsList.noSoundIsReachingTheMicrophone")}
        </Text>
      ) : null}
      {progress ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 13,
            lineHeight: 18,
            color: photo.note ? c.fg : c["fg-muted"],
          }}
        >
          {progress}
        </Text>
      ) : null}
    </View>
  ) : null;

  return (
    <View
      style={{
        padding: 16,
        gap: 14,
        borderRadius: theme.radius.lg,
        borderWidth: 1,
        borderColor: live ? withAlpha(c.danger, 0.35) : c.border,
        backgroundColor: c["surface-1"],
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <RecordingDot paused={recorder.state === "paused"} />
        <Text
          accessibilityRole="timer"
          accessibilityLabel={msg("native.meetings.meetingsList.recordedDuration", {
            duration: formatDuration(recorder.elapsedMilliseconds, msg),
          })}
          style={{
            ...fontStyle(theme, 600),
            fontSize: 34,
            lineHeight: 40,
            color: c.fg,
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatClock(recorder.elapsedMilliseconds)}
        </Text>
        <View style={{ flex: 1 }} />
        <Text style={{ ...fontStyle(theme, 500), fontSize: 13, color: c["fg-muted"] }}>
          {stateLabel}
        </Text>
      </View>
      <LevelMeter recorder={recorder} active={recorder.state === "recording"} />
      <LivePreview recorder={recorder} />
      <View style={{ flexDirection: "row", gap: 10 }}>
        {recorder.takePhoto ? (
          <Button
            icon="camera"
            size="form"
            accessibilityLabel={msg("native.meetings.photos.takePhoto")}
            disabled={!live}
            busy={photo.taking}
            onPress={photo.take}
            style={{ minWidth: 48 }}
          />
        ) : null}
        {recorder.state === "paused" ? (
          <Button
            label={msg("meetings.recorderPanel.resume")}
            icon="play"
            size="form"
            onPress={() => recorder.resume()}
            style={{ flex: 1 }}
          />
        ) : (
          <Button
            label={msg("meetings.recorderPanel.pause")}
            icon="pause"
            size="form"
            disabled={!live}
            onPress={() => recorder.pause()}
            style={{ flex: 1 }}
          />
        )}
        <StopButton recorder={recorder} style={{ flex: 1 }} />
      </View>
      <RecorderErrorNote recorder={recorder} showTranscriptionModels={showTranscriptionModels} />
      {note}
      {children}
    </View>
  );
}

/** What went wrong with the recorder, with the way to fix it when there is one. */
export function RecorderErrorNote({
  recorder,
  showTranscriptionModels = true,
}: {
  recorder: MeetingRecorder;
  showTranscriptionModels?: boolean;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const error = recorder.error
    ? phoneRecorderErrorText(
        msg,
        recorder.error,
        showTranscriptionModels,
        Boolean(recorder.recordingId),
      )
    : null;
  if (!error) return null;
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ ...fontStyle(theme, 600), fontSize: 14, color: c.danger }}>{error.title}</Text>
      <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c["fg-muted"] }}>
        {error.body}
      </Text>
      {recorder.error?.code === "microphone_denied" ? (
        <Button
          label={msg("native.meetings.meetingsList.openSettings")}
          variant="secondary"
          onPress={() => void Linking.openSettings()}
          style={{ alignSelf: "flex-start", marginTop: 6 }}
        />
      ) : null}
    </View>
  );
}

/**
 * The camera button: the photo is pinned to the moment it was pressed, and
 * a line says where it went. Recording goes on while the camera is open.
 */
function usePhotoButton(recorder: MeetingRecorder): {
  take: () => void;
  taking: boolean;
  note: string | null;
} {
  const msg = useOpenGeniText();
  const [taking, setTaking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), PHOTO_NOTE_MILLISECONDS);
    return () => clearTimeout(timer);
  }, [note]);
  const take = () => {
    const takePhoto = recorder.takePhoto;
    if (!takePhoto || taking) return;
    setTaking(true);
    void takePhoto()
      .then((result) => {
        if (result.kind === "added") {
          const added = msg("native.meetings.photos.addedAt", {
            time: formatClock(result.photo.positionMilliseconds),
          });
          setNote(added);
          AccessibilityInfo.announceForAccessibility(added);
        } else if (result.kind === "camera_denied") {
          Alert.alert(
            msg("native.meetings.photos.cameraIsOff"),
            msg("native.meetings.photos.turnOnCameraAccess"),
            result.settings
              ? [
                  { text: msg("native.meetings.photos.notNow"), style: "cancel" },
                  {
                    text: msg("native.meetings.meetingsList.openSettings"),
                    onPress: () => void Linking.openSettings(),
                  },
                ]
              : undefined,
          );
        } else if (result.kind === "too_large") {
          Alert.alert(
            msg("native.meetings.photos.couldntAddThePhoto"),
            msg("native.meetings.photos.thePhotoIsTooLarge"),
          );
        } else if (result.kind === "failed") {
          Alert.alert(
            msg("native.meetings.photos.couldntAddThePhoto"),
            msg("meetings.images.tryAgain"),
          );
        }
      })
      .finally(() => setTaking(false));
  };
  return { take, taking, note };
}

function StopButton({ recorder, style }: { recorder: MeetingRecorder; style?: object }) {
  const msg = useOpenGeniText();
  const live = recorder.state === "recording" || recorder.state === "paused";
  const stop = () => {
    Alert.alert(
      msg("native.meetings.meetingsList.stopRecording"),
      msg("native.meetings.meetingsList.theMeetingIsUploadedAndTranscribed"),
      [
        {
          text: msg("native.meetings.meetingsList.keepRecording"),
          style: "cancel",
        },
        {
          text: msg("meetings.recorderPanel.stop"),
          style: "destructive",
          onPress: () => void recorder.stop(),
        },
      ],
    );
  };
  return (
    <Button
      label={msg("meetings.recorderPanel.stop")}
      icon="square"
      size="form"
      variant="destructive"
      disabled={!live}
      busy={recorder.state === "stopping"}
      onPress={stop}
      style={style}
    />
  );
}

function RecordingDot({ paused }: { paused: boolean }) {
  const theme = useNativeTimelineTheme();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (paused) {
      opacity.setValue(0.35);
      return;
    }
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.35,
          duration: 700,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 700,
          useNativeDriver: true,
        }),
      ]),
    );
    pulse.start();
    return () => pulse.stop();
  }, [paused, opacity]);
  return (
    <Animated.View
      accessibilityElementsHidden
      style={{
        width: 12,
        height: 12,
        borderRadius: 6,
        backgroundColor: theme.colors.danger,
        opacity,
      }}
    />
  );
}

/* What's being said while recording, newest at the bottom. A preview: the
   meeting's transcript, with speakers told apart, comes after Stop. */
function LivePreview({ recorder }: { recorder: MeetingRecorder }) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const live = recorder.live;
  const turns = useMemo(
    () => groupLiveTurns((live ?? []).flatMap((track) => track.segments)),
    [live],
  );
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // Follow the newest words unless the person scrolled up to reread.
  const following = useRef(true);
  const onContentSizeChange = useCallback(() => {
    if (following.current) scroll.current?.scrollToEnd({ animated: false });
  }, []);
  if (!live || live.length === 0) return null;
  const partial = live
    .map((track) => tidyPartialText(track.partial))
    .filter(Boolean)
    .join(" ");
  const textStyle = { ...fontStyle(theme), fontSize: 15, lineHeight: 21 };
  if (turns.length === 0 && live.every((track) => track.state === "unavailable")) {
    return (
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: 13,
          lineHeight: 18,
          color: c["fg-muted"],
        }}
      >
        {msg("meetings.recorderPanel.liveTextIsnTAvailable", { value: "" })}
      </Text>
    );
  }
  const status = phoneLiveStatus(msg, live, recorder.state === "paused");
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
        <Text
          style={{
            ...fontStyle(theme, 600),
            fontSize: 12,
            color: c["fg-muted"],
            flex: 1,
          }}
        >
          {`${msg("meetings.liveTranscript.liveTranscript")} ${msg("meetings.liveTranscript.preview")}`}
        </Text>
        {status ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{ ...fontStyle(theme), fontSize: 12, color: c["fg-muted"] }}
          >
            {status}
          </Text>
        ) : null}
      </View>
      <ScrollView
        ref={scroll}
        nestedScrollEnabled
        accessibilityLabel={msg("meetings.liveTranscript.liveTranscriptText")}
        style={{
          maxHeight: 220,
          borderRadius: theme.radius.md,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c["surface-2"],
        }}
        contentContainerStyle={{
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 10,
        }}
        scrollEventThrottle={100}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          following.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 24;
        }}
        onContentSizeChange={onContentSizeChange}
      >
        {turns.length === 0 && !partial ? (
          <Text style={{ ...textStyle, color: c["fg-muted"] }}>
            {recorder.state === "paused"
              ? msg("meetings.recorderPanel.pausedNothingIsHeardUntil")
              : msg("meetings.recorderPanel.listeningWhatSSaidShows")}
          </Text>
        ) : (
          turns.map((turn, index) => (
            <View key={turn.key} style={{ gap: 2 }}>
              <Text
                style={{
                  ...fontStyle(theme),
                  fontSize: 12,
                  color: c["fg-subtle"],
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatClock(turn.startMilliseconds)}
              </Text>
              <Text selectable style={{ ...textStyle, color: c.fg }}>
                {tidyLiveText(turn.texts)}
                {partial && index === turns.length - 1 ? (
                  <Text style={{ color: c["fg-muted"] }}> {partial}</Text>
                ) : null}
              </Text>
            </View>
          ))
        )}
        {partial && turns.length === 0 ? (
          <Text style={{ ...textStyle, color: c["fg-muted"] }}>{partial}</Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

/**
 * True once a running recording has heard nothing at all since it started or
 * resumed. A microphone that has delivered sound is working, so a pause in
 * the conversation, however long, never counts.
 *
 * It checks only while the app is in front; nobody sees the warning otherwise.
 */
function useSilentMicrophone(recorder: MeetingRecorder, active: boolean): boolean {
  const [silent, setSilent] = useState(false);
  const levels = recorder.levels;
  const checking = useAppInForeground() && active;
  useEffect(() => {
    if (!checking) {
      setSilent(false);
      return;
    }
    // The same rule as the web recorder's: digital silence from the start,
    // held for a few seconds.
    const watch = microphoneSilenceWatch(Date.now());
    const timer = setInterval(() => {
      const silence = watch(levels()[0], Date.now());
      setSilent(silence === "silent");
      if (silence === "heard") clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [checking, levels]);
  return silent;
}

/**
 * The bar is scaled on the native side, so moving it never lays out or
 * redraws the screen, and it stops while the app is in the background.
 */
function LevelMeter({ recorder, active }: { recorder: MeetingRecorder; active: boolean }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const level = useRef(new Animated.Value(0)).current;
  const levels = recorder.levels;
  const moving = useAppInForeground() && active;
  useEffect(() => {
    if (!moving) {
      level.stopAnimation();
      level.setValue(0);
      return;
    }
    const timer = setInterval(() => {
      Animated.timing(level, {
        toValue: Math.min(1, Math.max(0, levels()[0] ?? 0)),
        duration: 90,
        useNativeDriver: true,
      }).start();
    }, 100);
    return () => clearInterval(timer);
  }, [moving, levels, level]);
  return (
    <View
      accessibilityElementsHidden
      style={{
        height: 6,
        borderRadius: 3,
        backgroundColor: c["surface-3"],
        overflow: "hidden",
      }}
    >
      <Animated.View
        style={{
          height: 6,
          borderRadius: 3,
          backgroundColor: c.danger,
          width: "100%",
          transformOrigin: "left",
          transform: [{ scaleX: level }],
        }}
      />
    </View>
  );
}
