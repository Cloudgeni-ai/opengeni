import type { Recording } from "@opengeni/contracts";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  formatDuration,
  meetingHereStatus,
  meetingPhase,
  meetingStatusLabel,
  meetingTitle,
  useRecordingModels,
  useRecordings,
} from "@opengeni/react/recordings";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  RefreshControl,
  ScrollView,
  Switch,
  Text,
  View,
} from "react-native";
import { Button, fontStyle, Icon, useNativeTimelineTheme, withAlpha } from "../timeline";
import * as DocumentPicker from "expo-document-picker";
import { importAudioFile, showAudioImportError } from "./audio-import";
import { liveCostHint, meetingDateLabel, phoneUploadLine } from "./phone-text";
import { isCapturing, useMeetingRecorder, type MeetingRecorder } from "./recorder";
import { MeetingImageRow } from "./meeting-view-images";
import { LabelText } from "../timeline/label-text";
import { LiveRecorderCard, RecorderErrorNote } from "./recorder-controls";

/** What {@link MeetingsListProps.renderEmpty} gets. */
export type MeetingsListEmptyState = {
  /** `recordingOff` replaces the recorder here, so the list can't suggest recording one. */
  recordingOff: boolean;
};

/** What {@link MeetingsListProps.renderError} gets. */
export type MeetingsListErrorState = {
  /** Why the list couldn't load. */
  error: Error;
  /** Load the list again, and call `onRefresh`, as pulling the list does. */
  retry: () => Promise<void>;
};

export type MeetingsListProps = {
  /** The SDK client. The `OpenGeniProvider`'s client otherwise. */
  client?: object;
  /** The workspace the meetings are in. The `OpenGeniProvider`'s workspace otherwise. */
  workspaceId?: string;
  /** Open one meeting, for example by pushing its screen. */
  onOpen: (recordingId: string) => void;
  /**
   * Only the meetings recorded with this id (a project, a customer), and new
   * ones start with it.
   */
  externalRef?: string | null;
  /** Offer the live transcript preview where the workspace has a live model. Default: true. */
  liveTranscript?: boolean;
  /**
   * Whether the live preview starts switched on. By default the workspace's
   * setting, from the server.
   */
  liveTranscriptDefault?: boolean;
  /**
   * Whether the recorder's errors may name transcription models and their
   * providers. Pass the same value to `useMeetingView`. Default: true.
   */
  showTranscriptionModels?: boolean;
  /**
   * Shown instead of the recorder, for a host where recording is turned off.
   * The list of meetings still shows.
   */
  recordingOff?: ReactNode;
  /** Above the recorder, scrolled with the list. */
  header?: ReactNode;
  /**
   * Shown instead of the list's own line when there are no meetings yet, for
   * example your app's empty state. Return null to show nothing.
   */
  renderEmpty?: (state: MeetingsListEmptyState) => ReactNode;
  /**
   * Shown instead of the list's own line when the meetings couldn't load and
   * none are shown, for example your app's error state with a retry button.
   * Return null to show nothing. Once some meetings have loaded, a later failed
   * refresh keeps showing them.
   */
  renderError?: (state: MeetingsListErrorState) => ReactNode;
  /**
   * The screen is in front. Pass your navigator's focus (`useIsFocused()`) so
   * the list refreshes when the person comes back to it.
   */
  focused?: boolean;
  /**
   * Refresh your own state shown here too, such as whether recording is on. Called
   * when the person pulls the list, comes back to the screen or returns to the app.
   */
  onRefresh?: () => unknown;
  /**
   * Extra space below the list, such as Android's bottom safe-area inset. On iOS the
   * list already keeps clear of the bars and the home indicator, including a
   * translucent header drawn over it.
   */
  bottomInset?: number;
};

/**
 * The meetings page at phone width: the recorder on top, then every meeting the
 * person can see, newest first. Reads the client and workspace from props or an
 * `OpenGeniProvider`, and needs a {@link MeetingRecorderProvider} above it to record.
 */
export function MeetingsList({
  client,
  workspaceId,
  onOpen,
  externalRef = null,
  liveTranscript = true,
  liveTranscriptDefault,
  showTranscriptionModels = true,
  recordingOff,
  header,
  renderEmpty,
  renderError,
  focused,
  onRefresh,
  bottomInset = 0,
}: MeetingsListProps) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const recorder = useMeetingRecorder();
  const scope = {
    ...(client ? { client } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
  const list = useRecordings({
    ...scope,
    ...(externalRef ? { externalRef } : {}),
  });
  // The live preview is offered only where the workspace has a live model.
  const models = useRecordingModels({
    ...scope,
    enabled: liveTranscript && !recordingOff,
  });
  const liveModel = models.liveModels.find((entry) => entry.available) ?? null;
  const refreshList = list.refresh;
  const [pulling, setPulling] = useState(false);
  const hostRefresh = useRef(onRefresh);
  hostRefresh.current = onRefresh;
  const refreshAll = useCallback(
    () => Promise.all([refreshList(), Promise.resolve(hostRefresh.current?.())]),
    [refreshList],
  );
  const retry = useCallback(async () => {
    await refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (focused) void refreshAll();
  }, [focused, refreshAll]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshAll();
    });
    return () => subscription.remove();
  }, [refreshAll]);
  // A recording that just finished uploading shows up (and starts transcribing) at once.
  const finishedCount = recorder?.finished.length ?? 0;
  useEffect(() => {
    if (finishedCount > 0) void refreshList();
  }, [finishedCount, refreshList]);
  // An imported recording shows up once the server has it, while its audio uploads.
  const createdCount = recorder
    ? Object.values(recorder.uploads).filter((upload) => upload.created).length
    : 0;
  useEffect(() => {
    if (createdCount > 0) void refreshList();
  }, [createdCount, refreshList]);
  const capturingId = isCapturing(recorder) ? recorder?.recordingId : null;
  // Refresh once the server has the new recording, so it shows in the list.
  const listedId = capturingId && recorder?.upload?.created ? capturingId : null;
  const capturingStarted = useRef<string | null>(null);
  useEffect(() => {
    if (listedId && capturingStarted.current !== listedId) {
      capturingStarted.current = listedId;
      void refreshList();
    }
  }, [listedId, refreshList]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.bg }}
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          refreshing={pulling}
          onRefresh={() => {
            setPulling(true);
            void refreshAll().finally(() => setPulling(false));
          }}
        />
      }
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingBottom: bottomInset + 32,
      }}
    >
      {header}
      {recordingOff ? (
        <View style={{ marginTop: 8 }}>{recordingOff}</View>
      ) : recorder ? (
        <RecorderCard
          recorder={recorder}
          externalRef={externalRef}
          showTranscriptionModels={showTranscriptionModels}
          liveTranscript={
            liveTranscript && liveModel
              ? {
                  defaultOn: liveTranscriptDefault ?? models.liveTranscript ?? false,
                  usdPerHour: liveModel.usdPerHour,
                }
              : null
          }
        />
      ) : null}
      {recorder ? (
        <UnsentPhotos
          recorder={recorder}
          unlisted={(photo) =>
            !list.loading &&
            !externalRef &&
            photo.workspaceId === (workspaceId ?? photo.workspaceId) &&
            // One recorded on this phone just now may not be in the list yet.
            photo.recordingId !== recorder.recordingId &&
            !recorder.uploads[photo.recordingId] &&
            !list.recordings.some((recording) => recording.id === photo.recordingId)
          }
        />
      ) : null}
      {/* The heading names a list, so it shows only over meetings: never over the
          loading spinner, an empty or failed list, or the host's own states. */}
      {list.recordings.length > 0 ? (
        <ListHeading>{msg("native.meetings.meetingsList.recent")}</ListHeading>
      ) : null}
      {list.loading && list.recordings.length === 0 ? (
        <ActivityIndicator style={{ marginTop: 24 }} color={c["fg-muted"]} />
      ) : list.error && list.recordings.length === 0 ? (
        renderError ? (
          renderError({ error: list.error, retry })
        ) : (
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 14,
              color: c.danger,
              padding: 4,
            }}
          >
            {msg("native.meetings.meetingsList.meetingsCouldntLoadPullDown")}
          </Text>
        )
      ) : list.recordings.length === 0 ? (
        renderEmpty ? (
          renderEmpty({ recordingOff: Boolean(recordingOff) })
        ) : (
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 14,
              lineHeight: 20,
              color: c["fg-muted"],
              padding: 4,
            }}
          >
            {recordingOff
              ? msg("meetings.listPage.noMeetingsYet")
              : msg("native.meetings.meetingsList.noMeetingsYetRecordOne")}
          </Text>
        )
      ) : (
        <View
          style={{
            borderRadius: theme.radius.md,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c["surface-1"],
            overflow: "hidden",
          }}
        >
          {list.recordings.map((recording, index) => {
            // Recording here until Stop; after it, Transcribing.
            const here =
              recording.state === "capturing" ? meetingHereStatus(recorder, recording.id) : null;
            return (
              <MeetingRow
                key={recording.id}
                recording={recording}
                live={here === "recording" || here === "paused"}
                paused={here === "paused"}
                transcribingHere={here === "transcribing"}
                first={index === 0}
                onPress={() => onOpen(recording.id)}
              />
            );
          })}
        </View>
      )}
      {list.hasMore ? (
        <Button
          label={
            list.loadingMore
              ? msg("meetings.listPage.loading")
              : msg("meetings.listPage.showOlderMeetings")
          }
          variant="ghost"
          busy={list.loadingMore}
          onPress={() => void list.loadMore()}
          style={{ marginTop: 12, alignSelf: "center" }}
        />
      ) : null}
    </ScrollView>
  );
}

function ListHeading({ children }: { children: string }) {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      accessibilityRole="header"
      style={{
        ...fontStyle(theme, 600),
        fontSize: 12,
        color: theme.colors["fg-muted"],
        marginTop: 24,
        marginBottom: 4,
        paddingHorizontal: 4,
      }}
    >
      {children}
    </Text>
  );
}

/* The photos on this phone that need a look: ones that couldn't be uploaded,
   to send again or remove, and waiting ones no listed meeting shows. A meeting
   shows its own too, but it may have been deleted since, and a photo with
   damaged details belongs to none. */
function UnsentPhotos({
  recorder,
  unlisted,
}: {
  recorder: MeetingRecorder;
  /** Whether no meeting on this screen shows the photo. */
  unlisted: (photo: MeetingRecorder["photos"][number]) => boolean;
}) {
  const msg = useOpenGeniText();
  // One sent again from here stays until it is sent, instead of seeming gone.
  const [retried, setRetried] = useState<ReadonlySet<string>>(new Set());
  const photos = recorder.photos.filter(
    (photo) => photo.failed || retried.has(photo.imageId) || unlisted(photo),
  );
  if (photos.length === 0) return null;
  const { retryPhoto } = recorder;
  const retry = (imageId: string) => {
    setRetried((before) => new Set(before).add(imageId));
    retryPhoto?.call(recorder, imageId);
  };
  return (
    <View>
      <ListHeading>{msg("native.meetings.photos.notUploadedYet")}</ListHeading>
      <View style={{ paddingHorizontal: 4 }}>
        {photos.map((photo) => {
          const date = meetingDateLabel(msg, photo.capturedAt);
          return (
            <MeetingImageRow
              key={photo.imageId}
              entry={{ kind: "photo", photo, positionMilliseconds: photo.positionMilliseconds }}
              label={msg("native.meetings.photos.photoFrom", { date })}
              heading={date}
              onOpen={null}
              onRetry={retryPhoto ? retry : undefined}
              onRemove={recorder.removePhoto?.bind(recorder)}
            />
          );
        })}
      </View>
    </View>
  );
}

function MeetingRow(props: {
  recording: Recording;
  live: boolean;
  paused: boolean;
  /** Stopped on this phone with its last audio on its way: Transcribing, not In progress. */
  transcribingHere: boolean;
  first: boolean;
  onPress: () => void;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { recording } = props;
  const status = props.live
    ? null
    : meetingStatusLabel(
        props.transcribingHere ? { kind: "transcribing", version: null } : meetingPhase(recording),
        msg,
      );
  const facts = [
    meetingDateLabel(msg, recording.startedAt),
    recording.durationMilliseconds ? formatDuration(recording.durationMilliseconds, msg) : null,
  ].filter(Boolean);
  const liveLabel = props.paused
    ? msg("meetings.recorderPanel.paused")
    : msg("meetings.recorderPanel.recording2");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        meetingTitle(recording, msg),
        ...facts,
        props.live ? liveLabel : status?.label,
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 60,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderTopWidth: props.first ? 0 : 1,
        borderTopColor: c.border,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <LabelText
          lines={2}
          style={{
            ...fontStyle(theme, 500),
            fontSize: 15,
            lineHeight: 20,
            color: c.fg,
          }}
        >
          {meetingTitle(recording, msg)}
        </LabelText>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {recording.visibility === "private" ? (
            <Icon scaleWithText name="lock" size={11} color={c["fg-subtle"]} />
          ) : null}
          <LabelText
            lines={2}
            style={{
              ...fontStyle(theme),
              fontSize: 13,
              color: c["fg-muted"],
              flexShrink: 1,
            }}
          >
            {facts.join(" · ")}
          </LabelText>
        </View>
      </View>
      {props.live ? (
        <StatusText label={liveLabel} color={props.paused ? c["fg-muted"] : c.danger} />
      ) : status ? (
        <StatusText
          label={status.label}
          color={status.tone === "danger" ? c.danger : c["fg-muted"]}
          spinning={status.tone === "progress"}
        />
      ) : null}
      <Icon scaleWithText name="chevron-right" size={14} color={c["fg-subtle"]} />
    </Pressable>
  );
}

function StatusText(props: { label: string; color: string; spinning?: boolean }) {
  const theme = useNativeTimelineTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      {props.spinning ? <ActivityIndicator size="small" color={props.color} /> : null}
      <Text style={{ ...fontStyle(theme, 500), fontSize: 12, color: props.color }}>
        {props.label}
      </Text>
    </View>
  );
}

/* Idle, one large Record button. Live, the clock, a level meter, Pause or
   Resume and Stop, and one line saying where the audio is. */
function RecorderCard({
  recorder,
  externalRef,
  showTranscriptionModels,
  liveTranscript,
}: {
  recorder: MeetingRecorder;
  externalRef: string | null;
  showTranscriptionModels: boolean;
  /** Offer the live preview, switched on or off to start with. */
  liveTranscript: { defaultOn: boolean; usdPerHour: number | null } | null;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const live = recorder.state === "recording" || recorder.state === "paused";
  const busy = recorder.state === "starting" || recorder.state === "stopping";
  const line = phoneUploadLine(msg, recorder, showTranscriptionModels);
  const [liveChoice, setLiveChoice] = useState<boolean | null>(null);
  const liveOn = liveTranscript ? (liveChoice ?? liveTranscript.defaultOn) : false;

  const start = () => {
    // Unnamed: Opengeni names it after the calendar event at the time, or
    // from the conversation once its notes are written.
    void recorder.start({
      ...(externalRef ? { externalRef } : {}),
      ...(liveOn ? { liveTranscript: true } : {}),
    });
  };
  // Recording here: the clock, the camera, Pause and Stop.
  if (recorder.supported && (live || busy)) {
    return (
      <View style={{ marginTop: 8 }}>
        <LiveRecorderCard recorder={recorder} showTranscriptionModels={showTranscriptionModels}>
          <ImportedUploads recorder={recorder} />
        </LiveRecorderCard>
      </View>
    );
  }

  return (
    <View
      style={{
        marginTop: 8,
        padding: 16,
        gap: 14,
        borderRadius: theme.radius.lg,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c["surface-1"],
      }}
    >
      {!recorder.supported ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 14,
            lineHeight: 20,
            color: c["fg-muted"],
          }}
        >
          {msg("native.meetings.meetingsList.thisVersionOfTheAppCantRecord")}
        </Text>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={msg("native.meetings.meetingsList.startRecordingAMeeting")}
            onPress={start}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              minHeight: 56,
              paddingHorizontal: 16,
              paddingVertical: 12,
              borderRadius: theme.radius.lg,
              backgroundColor: pressed ? withAlpha(c["danger-fill"], 0.85) : c["danger-fill"],
            })}
          >
            <Icon scaleWithText name="mic" size={20} color={c["danger-fg"]} />
            <Text
              style={{
                ...fontStyle(theme, 600),
                fontSize: 17,
                color: c["danger-fg"],
                flexShrink: 1,
                textAlign: "center",
              }}
            >
              {msg("native.meetings.meetingsList.recordAMeeting")}
            </Text>
          </Pressable>
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 13,
              lineHeight: 18,
              color: c["fg-muted"],
            }}
          >
            {msg("native.meetings.meetingsList.recordsWithThisPhoneSMicrophone")}
          </Text>
          {liveTranscript ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 44,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  style={{
                    ...fontStyle(theme, 500),
                    fontSize: 15,
                    color: c.fg,
                  }}
                >
                  {msg("meetings.recorderPanel.liveTranscript")}
                </Text>
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: 13,
                    lineHeight: 18,
                    color: c["fg-muted"],
                  }}
                >
                  {[
                    msg("native.meetings.meetingsList.showsWhatSSaid"),
                    liveOn ? liveCostHint(msg, liveTranscript.usdPerHour) : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                </Text>
              </View>
              <Switch
                accessibilityLabel={msg("meetings.recorderPanel.liveTranscript")}
                value={liveOn}
                onValueChange={setLiveChoice}
              />
            </View>
          ) : null}
          <ImportAudio recorder={recorder} externalRef={externalRef} />
        </>
      )}
      <RecorderErrorNote recorder={recorder} showTranscriptionModels={showTranscriptionModels} />
      {!recorder.error && line && recorder.upload ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 13,
            lineHeight: 18,
            color: c["fg-muted"],
          }}
        >
          {line}
        </Text>
      ) : null}
      {recorder.recovered.length > 0 && !recorder.upload ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 13,
            lineHeight: 18,
            color: c["fg-muted"],
          }}
        >
          {msg("native.meetings.meetingsList.finishingTheUploadOfMeetingsRecordedEarlier", {
            count: recorder.recovered.length,
          })}
        </Text>
      ) : null}
      <ImportedUploads recorder={recorder} />
    </View>
  );
}

/* A quiet second way in: a phone call recorded with the Phone app's own
   button, a voice memo or any audio file becomes a meeting. Sharing a file
   to the app does the same without opening this screen. */
function ImportAudio({
  recorder,
  externalRef,
}: {
  recorder: MeetingRecorder;
  externalRef: string | null;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const [importing, setImporting] = useState(false);
  const pick = async () => {
    setImporting(true);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "audio/*",
        copyToCacheDirectory: true,
        multiple: true,
      });
      if (result.canceled) return;
      for (const asset of result.assets) {
        try {
          await importAudioFile(recorder.importAudio, {
            uri: asset.uri,
            name: asset.name,
            mimeType: asset.mimeType ?? null,
            externalRef,
            // The picker's copy; the recording keeps its own.
            deleteAfter: true,
          });
        } catch (error) {
          showAudioImportError(msg, error);
        }
      }
    } finally {
      setImporting(false);
    }
  };
  return (
    <View
      style={{
        gap: 6,
        borderTopWidth: 1,
        borderTopColor: c.border,
        paddingTop: 12,
      }}
    >
      <Button
        label={
          importing
            ? msg("native.meetings.audioImport.importing")
            : msg("native.meetings.audioImport.importARecording")
        }
        icon="audio-lines"
        variant="secondary"
        busy={importing}
        disabled={importing}
        onPress={() => void pick()}
        style={{ alignSelf: "flex-start" }}
      />
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: 13,
          lineHeight: 18,
          color: c["fg-muted"],
        }}
      >
        {msg("native.meetings.audioImport.importHint")}
      </Text>
    </View>
  );
}

/** While imported files upload: they show in the list once the server has them. */
function ImportedUploads({ recorder }: { recorder: MeetingRecorder }) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const count = Object.values(recorder.uploads).filter(
    (upload) =>
      upload.recordingId !== recorder.recordingId &&
      !recorder.recovered.includes(upload.recordingId) &&
      !upload.created &&
      !upload.finalized &&
      !upload.discarded &&
      !upload.failed,
  ).length;
  if (count === 0) return null;
  return (
    <Text
      style={{
        ...fontStyle(theme),
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors["fg-muted"],
      }}
    >
      {msg("native.meetings.audioImport.uploading", { count })}
    </Text>
  );
}
