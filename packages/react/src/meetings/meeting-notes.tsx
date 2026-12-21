/**
 * A meeting's notes: the written-up notes (summary, decisions, action items)
 * shown as Markdown with Edit, and the notepad people jot into while the
 * meeting is recorded, which saves as they type.
 *
 * The meeting page shows them as its Summary and Notepad tabs. While the
 * meeting is being recorded here they share one Notes section, notepad
 * first. Notes an agent wrote say so and link to its chat; mentions of
 * speakers and people show as chips (see ./meeting-mentions).
 */
import { useOpenGeniText } from "../messages/runtime";
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import { BotIcon, CheckIcon, CopyIcon, LoaderCircleIcon, PencilIcon } from "lucide-react";
import { toast } from "sonner";
import { userErrorText } from "../ui/api-error";
import type { RecordingNote, RecordingNotesSummary } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import { Markdown } from "../components/markdown";
import {
  useRecordingNotes,
  type RecordingsClientOverride,
  type UseRecordingNotesResult,
} from "../recordings";
import { copyTextToClipboard } from "../lib/clipboard";
import { Button } from "../ui/button";
import { DetailSection } from "../ui/detail-sheet";
import { TextArea } from "../ui/field";
import { Notice } from "../ui/notice";
import { formatAbsoluteTime } from "../ui/relative-time";
import { Skeleton } from "../ui/skeleton";
import { MeetingsOverlayScope } from "./overlay-scope";

import {
  meetingMentionLinkRenderer,
  meetingNotesForCopy,
  type MeetingMentionResolver,
} from "./meeting-mentions";

/** How long typing pauses before the notepad saves. */
export const NOTEPAD_SAVE_DELAY_MS = 800;

/**
 * How long after a transcript is ready its notes chat may take to appear.
 * The chat starts right after the transcript; until it shows, the notes read
 * as being written, and after this they read as not started.
 */
export const NOTES_CHAT_START_GRACE_MS = 90_000;
/** A notes chat still writing after this says it is taking longer than usual. */
export const NOTES_SLOW_AFTER_MS = 10 * 60_000;

/**
 * Where a meeting's notes are while it has none, for the Summary tab:
 * - `after_transcript`: they are written automatically once the transcript is ready.
 * - `writing`: the notes chat is writing them (its session, once it shows).
 * - `failed`: the notes chat stopped with an error.
 * - `nothing_written`: the notes chat finished without saving notes.
 * - `none`: nothing writes them; a person can.
 */
export type MeetingNotesProgress =
  | { kind: "after_transcript" }
  | { kind: "writing"; sessionId: string | null; slow: boolean }
  | { kind: "failed"; sessionId: string }
  | { kind: "nothing_written"; sessionId: string }
  | { kind: "none" };

/** Where the transcript the notes are written from is: see `meetingNotesProgress`. */
export type MeetingNotesTranscript = "pending" | "ready" | "none";

/**
 * The summary's notes chat for the shown transcript: null when none started,
 * or when the newest one started for an earlier transcript.
 */
function currentNotesChat(
  summary: RecordingNotesSummary | null,
  transcriptReadyAt: string | null,
): RecordingNotesSummary["chat"] {
  const chat = summary?.chat ?? null;
  if (!chat) return null;
  const readyAt = transcriptReadyAt ? Date.parse(transcriptReadyAt) : Number.NaN;
  return Number.isNaN(readyAt) || Date.parse(chat.startedAt) >= readyAt - 60_000 ? chat : null;
}

/** Notes are on their way: written once the transcript is ready, or being written now. */
export function meetingNotesComing(input: {
  transcript: MeetingNotesTranscript;
  transcriptReadyAt: string | null;
  summary: RecordingNotesSummary | null;
}): boolean {
  if (!input.summary) return false;
  if (input.transcript === "pending") return input.summary.automatic;
  return (
    input.transcript === "ready" &&
    currentNotesChat(input.summary, input.transcriptReadyAt)?.state === "writing"
  );
}

/**
 * The notes' progress from the meeting's transcript and the server's summary
 * report. Every state ends: a chat that never shows reads as not started
 * after a grace period, and a chat reports finished or failed when it stops.
 */
export function meetingNotesProgress(input: {
  /** `pending` until a transcript is ready; `ready` once one is, with lines in it. */
  transcript: MeetingNotesTranscript;
  /** When the shown transcript was ready. */
  transcriptReadyAt: string | null;
  summary: RecordingNotesSummary | null;
  now: number;
}): MeetingNotesProgress {
  const { summary } = input;
  if (!summary) return { kind: "none" };
  if (input.transcript === "pending") {
    return summary.automatic ? { kind: "after_transcript" } : { kind: "none" };
  }
  if (input.transcript === "none") return { kind: "none" };
  const readyAt = input.transcriptReadyAt ? Date.parse(input.transcriptReadyAt) : Number.NaN;
  // A chat from before this transcript (one an earlier version started) isn't writing it.
  const current = currentNotesChat(summary, input.transcriptReadyAt);
  if (current?.state === "writing") {
    return {
      kind: "writing",
      sessionId: current.sessionId,
      slow: input.now - Date.parse(current.startedAt) > NOTES_SLOW_AFTER_MS,
    };
  }
  if (current?.state === "failed") return { kind: "failed", sessionId: current.sessionId };
  if (current?.state === "finished")
    return { kind: "nothing_written", sessionId: current.sessionId };
  if (
    summary.automatic &&
    !Number.isNaN(readyAt) &&
    input.now - readyAt < NOTES_CHAT_START_GRACE_MS
  ) {
    return { kind: "writing", sessionId: null, slow: false };
  }
  return { kind: "none" };
}

/** When `meetingNotesProgress` next changes on its own, as time passes; null when it won't. */
export function meetingNotesProgressChangesAt(
  progress: MeetingNotesProgress,
  input: { transcriptReadyAt: string | null; summary: RecordingNotesSummary | null },
): number | null {
  if (progress.kind !== "writing" || progress.slow) return null;
  if (progress.sessionId === null) {
    const readyAt = input.transcriptReadyAt ? Date.parse(input.transcriptReadyAt) : Number.NaN;
    return Number.isNaN(readyAt) ? null : readyAt + NOTES_CHAT_START_GRACE_MS;
  }
  const startedAt = input.summary?.chat ? Date.parse(input.summary.chat.startedAt) : Number.NaN;
  return Number.isNaN(startedAt) ? null : startedAt + NOTES_SLOW_AFTER_MS + 1;
}

function isNotesChanged(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 409 &&
    error.details?.code === "notes_changed"
  );
}

function errorText(error: unknown): string | undefined {
  return error instanceof Error ? userErrorText(error) : undefined;
}

function MeetingNotesContent({
  recordingId,
  recording: override,
  capturing,
  onOpenChat,
}: {
  recordingId: string;
  recording: RecordingsClientOverride;
  /** The meeting is being recorded now, so the notepad comes first. */
  capturing: boolean;
  /** Opens the chat whose agent wrote the notes. */
  onOpenChat?: ((sessionId: string) => void) | undefined;
}) {
  const notes = useRecordingNotes(recordingId, override);
  return <MeetingNotesSection notes={notes} capturing={capturing} onOpenChat={onOpenChat} />;
}

/** The Notes section over notes the page already loads: notepad and written notes together. */
export function MeetingNotesSection({
  notes,
  capturing,
  onOpenChat,
  mentions,
}: {
  notes: UseRecordingNotesResult;
  /** The meeting is being recorded now, so the notepad comes first. */
  capturing: boolean;
  onOpenChat?: ((sessionId: string) => void) | undefined;
  /** Resolves speaker and person mentions in the written notes. */
  mentions?: MeetingMentionResolver | null | undefined;
}) {
  const msg = useOpenGeniText();
  const [editing, setEditing] = useState(false);

  if (notes.loading && !notes.notes && !notes.notepad) {
    return (
      <DetailSection title={msg("meetings.notes.title")}>
        <NotesSkeleton />
      </DetailSection>
    );
  }

  const written = (
    <WrittenNotes
      note={notes.notes}
      editing={editing}
      onEdit={() => setEditing(true)}
      onDone={() => setEditing(false)}
      save={(body) => notes.save("notes", body)}
      refresh={notes.refresh}
      onOpenChat={onOpenChat}
      mentions={mentions}
    />
  );
  const notepad = (
    <Notepad
      note={notes.notepad}
      rows={capturing ? 6 : 3}
      // Alone under the Notes heading while recording, it needs no second heading.
      labelHidden={capturing && !notes.notes}
      save={(body) => notes.save("notepad", body)}
    />
  );

  return (
    <DetailSection
      title={msg("meetings.notes.title")}
      action={
        notes.notes && !editing ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setEditing(true)}
            className="pointer-coarse:h-11"
          >
            <PencilIcon aria-hidden="true" />
            {msg("meetings.notes.edit")}
          </Button>
        ) : undefined
      }
    >
      <div className="grid gap-6">
        {capturing ? (
          <>
            {notepad}
            {notes.notes ? written : null}
          </>
        ) : (
          <>
            {written}
            {notepad}
          </>
        )}
      </div>
    </DetailSection>
  );
}

function NotesSkeleton() {
  return (
    <div aria-busy="true" className="grid gap-2">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
}

/** The Summary tab while the meeting has no notes but something is, or was, writing them. */
function NotesProgressState({
  progress,
  onOpenChat,
  onWrite,
}: {
  progress: Exclude<MeetingNotesProgress, { kind: "none" }>;
  onOpenChat?: ((sessionId: string) => void) | undefined;
  /** Null when only the owner may write them. */
  onWrite: (() => void) | null;
}) {
  const msg = useOpenGeniText();
  if (progress.kind === "after_transcript") {
    return (
      <p className="text-sm leading-5 text-og-fg-muted">{msg("meetings.notes.afterTranscript")}</p>
    );
  }
  const sessionId = progress.sessionId;
  if (progress.kind === "writing") {
    return (
      <div className="grid gap-4">
        {/* Where "Written by an agent · Open the chat" shows once they are saved. */}
        <div className="flex min-h-8 items-start gap-2 py-1.5 text-sm leading-5 text-og-fg-muted">
          <LoaderCircleIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 animate-og-tw-spin motion-reduce:animate-none"
          />
          {/* A wrapped "Open the chat" lines up under the text, not under the spinner. */}
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <span role="status">
              {progress.slow ? msg("meetings.notes.writingSlow") : msg("meetings.notes.writing")}
            </span>
            {sessionId && onOpenChat ? (
              <button
                type="button"
                onClick={() => onOpenChat(sessionId)}
                className="font-medium text-og-fg-label underline-offset-2 hover:underline pointer-coarse:-my-3 pointer-coarse:py-3"
              >
                {msg("meetings.notes.openChat")}
              </button>
            ) : null}
          </p>
        </div>
        <div aria-hidden="true" className="grid gap-2.5">
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
      </div>
    );
  }
  const openChat =
    sessionId && onOpenChat ? (
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => onOpenChat(sessionId)}
        className="pointer-coarse:h-11"
      >
        {msg("meetings.notes.openChat")}
      </Button>
    ) : null;
  return (
    <div className="grid justify-items-start gap-3">
      <div className="grid gap-1">
        <p className="text-sm leading-5 font-medium text-og-fg">
          {progress.kind === "failed"
            ? msg("meetings.notes.couldNotWrite")
            : msg("meetings.notes.nothingWritten")}
        </p>
        <p className="text-sm leading-5 text-og-fg-muted">
          {progress.kind === "failed"
            ? msg("meetings.notes.couldNotWriteDetail")
            : msg("meetings.notes.nothingWrittenDetail")}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {openChat}
        {onWrite ? (
          <Button
            type="button"
            size="sm"
            variant={openChat ? "ghost" : "outline"}
            onClick={onWrite}
            className="pointer-coarse:h-11"
          >
            <PencilIcon aria-hidden="true" />
            {msg("meetings.notes.write")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The Summary tab: the written notes as Markdown, who wrote them, Copy and
 * Edit. Mentions of speakers and people show as chips with current names.
 */
export function MeetingSummary({
  notes,
  onOpenChat,
  mentions,
  readOnly = false,
  transcript = "none",
  transcriptReadyAt = null,
}: {
  notes: UseRecordingNotesResult;
  onOpenChat?: ((sessionId: string) => void) | undefined;
  mentions: MeetingMentionResolver | null;
  /** Shared from someone's Personal workspace: only its owner changes it. */
  readOnly?: boolean;
  /** The transcript the notes are written from, to say where they are while there are none. */
  transcript?: MeetingNotesTranscript | undefined;
  /** When that transcript was ready. */
  transcriptReadyAt?: string | null | undefined;
}) {
  const msg = useOpenGeniText();
  const [editing, setEditing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const progress = meetingNotesProgress({
    transcript,
    transcriptReadyAt,
    summary: notes.summary,
    now,
  });
  const changesAt = meetingNotesProgressChangesAt(progress, {
    transcriptReadyAt,
    summary: notes.summary,
  });
  useEffect(() => {
    if (changesAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, changesAt - Date.now()));
    return () => clearTimeout(timer);
  }, [changesAt]);
  // The notes chat starts right after the transcript: look for it soon, not at the next check.
  const refresh = notes.refresh;
  const seenTranscript = useRef(transcript);
  useEffect(() => {
    const before = seenTranscript.current;
    seenTranscript.current = transcript;
    if (before === "ready" || transcript !== "ready") return;
    setNow(Date.now());
    const timers = [2_000, 6_000].map((delay) => setTimeout(() => void refresh(), delay));
    return () => timers.forEach(clearTimeout);
  }, [transcript, refresh]);
  // A reload (such as after the window was hidden) never replaces an edit.
  if (notes.loading && !notes.notes && !editing) return <NotesSkeleton />;
  const note = notes.notes;
  const hasBody = Boolean(note?.body.trim());
  if (!hasBody && !editing && progress.kind !== "none") {
    return (
      <NotesProgressState
        progress={progress}
        onOpenChat={onOpenChat}
        onWrite={readOnly ? null : () => setEditing(true)}
      />
    );
  }
  return (
    <div className="grid gap-4">
      {note && hasBody && !editing ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <NotesAttribution note={note} onOpenChat={onOpenChat} />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <CopyNotesButton
              text={() => (mentions ? meetingNotesForCopy(note.body, mentions) : note.body)}
            />
            {readOnly ? null : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setEditing(true)}
                className="pointer-coarse:h-11"
              >
                <PencilIcon aria-hidden="true" />
                {msg("meetings.notes.edit")}
              </Button>
            )}
          </div>
        </div>
      ) : null}
      <WrittenNotes
        note={note}
        editing={editing && !readOnly}
        onEdit={readOnly ? null : () => setEditing(true)}
        onDone={() => setEditing(false)}
        save={(body) => notes.save("notes", body)}
        refresh={notes.refresh}
        onOpenChat={onOpenChat}
        mentions={mentions}
        attribution={false}
      />
    </div>
  );
}

/** The Notepad tab: what people jot down, saved as they type. */
export function MeetingNotepad({
  notes,
  readOnly = false,
}: {
  notes: UseRecordingNotesResult;
  /** Shared from someone's Personal workspace: only its owner changes it. */
  readOnly?: boolean;
}) {
  const msg = useOpenGeniText();
  if (notes.loading && !notes.notepad) return <NotesSkeleton />;
  if (readOnly) {
    const body = notes.notepad?.body.trim() ?? "";
    return body ? (
      <p className="text-sm leading-6 whitespace-pre-wrap text-og-fg">{body}</p>
    ) : (
      <p className="text-sm leading-5 text-og-fg-muted">{msg("meetings.notes.notepadEmpty")}</p>
    );
  }
  return (
    <Notepad
      note={notes.notepad}
      rows={10}
      labelHidden
      save={(body) => notes.save("notepad", body)}
    />
  );
}

const COPIED_MS = 1600;

/** Copies the notes, then says Copied for a moment. */
function CopyNotesButton({ text }: { text: () => string }) {
  const msg = useOpenGeniText();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() =>
        void copyTextToClipboard(text()).then((ok) => {
          if (!ok) {
            toast.error(msg("meetings.notes.couldNotCopy"));
            return;
          }
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), COPIED_MS);
        })
      }
      className="pointer-coarse:h-11"
    >
      {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      <span aria-live="polite">
        {copied ? msg("meetings.notes.copied") : msg("meetings.notes.copy")}
      </span>
    </Button>
  );
}

/** "Written by an agent · time · Open the chat", or "Edited · time". */
function NotesAttribution({
  note,
  onOpenChat,
}: {
  note: RecordingNote;
  onOpenChat?: ((sessionId: string) => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const sessionId = note.updatedBy.sessionId;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-og-fg-muted">
      {sessionId ? (
        <>
          <BotIcon aria-hidden="true" className="size-3.5" />
          <span>
            {msg("meetings.notes.writtenByAgent", {
              time: formatAbsoluteTime(note.updatedAt, { text: msg }),
            })}
          </span>
          {onOpenChat ? (
            <button
              type="button"
              onClick={() => onOpenChat(sessionId)}
              className="font-medium text-og-fg-label underline-offset-2 hover:underline pointer-coarse:min-h-11"
            >
              {msg("meetings.notes.openChat")}
            </button>
          ) : null}
        </>
      ) : (
        <span>
          {msg("meetings.notes.edited", {
            time: formatAbsoluteTime(note.updatedAt, { text: msg }),
          })}
        </span>
      )}
    </p>
  );
}

function WrittenNotes({
  note,
  editing,
  onEdit,
  onDone,
  save,
  refresh,
  onOpenChat,
  mentions,
  attribution = true,
}: {
  note: RecordingNote | null;
  editing: boolean;
  /** Null when only the owner may write them. */
  onEdit: (() => void) | null;
  onDone: () => void;
  save: (body: string) => Promise<RecordingNote>;
  refresh: () => Promise<void>;
  onOpenChat?: ((sessionId: string) => void) | undefined;
  mentions?: MeetingMentionResolver | null | undefined;
  /** Say who wrote them under the notes; the Summary tab says it in its header. */
  attribution?: boolean;
}) {
  const msg = useOpenGeniText();
  const [draft, setDraft] = useState(note?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [changedMeanwhile, setChangedMeanwhile] = useState(false);
  const editorId = useId();
  const renderLink = useMemo(
    // Without a resolver, mentions read as their link text, never a dead link.
    () => meetingMentionLinkRenderer(mentions ?? (() => null)),
    [mentions],
  );

  useEffect(() => {
    // Start each edit from the notes as they are now.
    if (editing) {
      setDraft(note?.body ?? "");
      setChangedMeanwhile(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  if (editing) {
    const submit = async () => {
      setSaving(true);
      try {
        await save(draft);
        onDone();
        toast.success(msg("meetings.notes.saved"));
      } catch (error) {
        if (isNotesChanged(error)) {
          // Load theirs so a second Save replaces it knowingly.
          await refresh();
          setChangedMeanwhile(true);
        } else {
          toast.error(msg("meetings.notes.couldNotSave"), { description: errorText(error) });
        }
      } finally {
        setSaving(false);
      }
    };
    return (
      <div className="grid gap-3">
        <label htmlFor={editorId} className="sr-only">
          {msg("meetings.notes.editorLabel")}
        </label>
        <TextArea
          id={editorId}
          rows={10}
          mono
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={msg("meetings.notes.editorPlaceholder")}
          className="max-h-[60vh]"
        />
        {changedMeanwhile ? (
          <Notice tone="info">{msg("meetings.notes.changedMeanwhile")}</Notice>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() => void submit()}
            className="pointer-coarse:h-11"
          >
            {saving ? <LoaderCircleIcon aria-hidden="true" className="animate-og-tw-spin" /> : null}
            {changedMeanwhile ? msg("meetings.notes.saveAnyway") : msg("meetings.notes.save")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={onDone}
            className="pointer-coarse:h-11"
          >
            {msg("meetings.notes.cancel")}
          </Button>
          <span className="text-xs leading-4 text-og-fg-muted">
            {msg("meetings.notes.markdownHint")}
          </span>
        </div>
      </div>
    );
  }

  if (!note || !note.body.trim()) {
    return (
      <div className="grid justify-items-start gap-3">
        <p className="text-sm leading-5 text-og-fg-muted">{msg("meetings.notes.empty")}</p>
        {onEdit ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onEdit}
            className="pointer-coarse:h-11"
          >
            <PencilIcon aria-hidden="true" />
            {msg("meetings.notes.write")}
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <Markdown className="text-sm" renderLink={renderLink}>
        {note.body}
      </Markdown>
      {attribution ? <NotesAttribution note={note} onOpenChat={onOpenChat} /> : null}
    </div>
  );
}

type NotepadStatus = "idle" | "saving" | "saved" | "failed";

function Notepad({
  note,
  rows,
  labelHidden = false,
  save,
}: {
  note: RecordingNote | null;
  rows: number;
  /** A heading or tab above already names it. */
  labelHidden?: boolean;
  save: (body: string) => Promise<RecordingNote>;
}) {
  const msg = useOpenGeniText();
  const id = useId();
  const [draft, setDraft] = useState(note?.body ?? "");
  const [status, setStatus] = useState<NotepadStatus>("idle");
  // What the server last confirmed, and whether the reader has typed since.
  const saved = useRef(note?.body ?? "");
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;

  // Text saved elsewhere arrives while nobody is typing here.
  useEffect(() => {
    const body = note?.body ?? "";
    if (!dirty.current && body !== saved.current) {
      saved.current = body;
      setDraft(body);
    }
  }, [note?.body]);

  const flush = (body: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (body === saved.current) {
      dirty.current = false;
      return;
    }
    setStatus("saving");
    void saveRef.current(body).then(
      () => {
        saved.current = body;
        dirty.current = false;
        setStatus("saved");
      },
      () => setStatus("failed"),
    );
  };

  // Leaving the page saves what was typed last.
  const latest = useRef(draft);
  latest.current = draft;
  useEffect(
    () => () => {
      if (timer.current) flush(latest.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const statusText = (
    <span role="status" aria-live="polite" className="text-xs leading-4 text-og-fg-muted">
      {status === "saving"
        ? msg("meetings.notes.notepadSaving")
        : status === "saved"
          ? msg("meetings.notes.notepadSaved")
          : status === "failed"
            ? msg("meetings.notes.notepadFailed")
            : null}
    </span>
  );

  return (
    <div className="grid gap-2">
      {labelHidden ? (
        <label htmlFor={id} className="sr-only">
          {msg("meetings.notes.notepad")}
        </label>
      ) : (
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={id} className="text-sm leading-5 font-medium text-og-fg">
            {msg("meetings.notes.notepad")}
          </label>
          {statusText}
        </div>
      )}
      <TextArea
        id={id}
        rows={rows}
        value={draft}
        placeholder={msg("meetings.notes.notepadPlaceholder")}
        onChange={(event) => {
          const body = event.target.value;
          setDraft(body);
          dirty.current = true;
          setStatus("idle");
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => flush(body), NOTEPAD_SAVE_DELAY_MS);
        }}
        onBlur={() => flush(draft)}
      />
      {labelHidden ? <div className="flex min-h-4 justify-end">{statusText}</div> : null}
      {status === "failed" ? (
        <button
          type="button"
          onClick={() => flush(draft)}
          className="w-fit text-xs leading-4 font-medium text-og-fg-label underline-offset-2 hover:underline pointer-coarse:min-h-11"
        >
          {msg("meetings.notes.notepadRetry")}
        </button>
      ) : null}
    </div>
  );
}

export function MeetingNotes(props: ComponentProps<typeof MeetingNotesContent>) {
  return (
    <MeetingsOverlayScope>
      <MeetingNotesContent {...props} />
    </MeetingsOverlayScope>
  );
}
