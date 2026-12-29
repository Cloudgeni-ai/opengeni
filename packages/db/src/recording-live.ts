import type { RecordingLiveSegment } from "@opengeni/contracts";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { withWorkspaceSubjectRls, type Database } from "./database";
import {
  RecordingConflictError,
  RecordingForbiddenError,
  RecordingNotFoundError,
} from "./recordings/errors";
import { type RecordingActor, keepRecordingLimit } from "./recordings/rows";
import * as schema from "./schema";

/**
 * The live transcript preview. While a recording is captured, its recorder
 * streams each track to a live speech model and saves the finished stretches
 * of text here, so every device viewing the meeting can follow along. The
 * preview ends when the first transcript is ready, which removes the text.
 */

type RecordingRow = typeof schema.recordings.$inferSelect;

async function lockOwnRecording(
  tx: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingRow> {
  const [row] = await tx
    .select()
    .from(schema.recordings)
    .where(
      and(
        eq(schema.recordings.workspaceId, input.workspaceId),
        eq(schema.recordings.id, input.recordingId),
      ),
    )
    .for("update");
  if (!row || row.state === "deleting") throw new RecordingNotFoundError();
  if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
  return await keepRecordingLimit(tx, input, row);
}

function trackWhere(input: { workspaceId: string; recordingId: string; trackNumber: number }) {
  return and(
    eq(schema.recordingTracks.workspaceId, input.workspaceId),
    eq(schema.recordingTracks.recordingId, input.recordingId),
    eq(schema.recordingTracks.trackNumber, input.trackNumber),
  );
}

/**
 * How far a track's live sessions may run ahead of the audio its recorder
 * reports, when that audio is charged in credits. The audio goes from the
 * device straight to the provider, so the recorder's own total is the meter;
 * these bounds keep a recorder that doesn't report (or under-reports) from
 * getting more sessions, and never refuse one that reports honestly, however
 * it pauses or stays silent.
 *
 * Time is measured between the recorder's reports, so a pause never counts
 * against the audio. The recorder reports its total about every minute while
 * streaming, when it pauses and resumes, and before asking for another
 * session. Of the time up to a report of more audio, at most that audio plus
 * {@link LIVE_REPORT_GROWTH_SLACK_MILLISECONDS} (and at most
 * {@link LIVE_REPORT_GAP_MAX_MILLISECONDS}) counts as covered for the track;
 * the time up to a report of no more audio (a pause, or a session that never
 * connected) doesn't. A session the recorder never reported on before asking
 * for another counts all its time up to that request as covered, and as
 * unreported. The slack is for the track's own bound only: toward the
 * person's day (below), the reported audio is all that accounts for time, so
 * reporting a trickle of audio leaves the rest of the time counted.
 *
 * A session can stream at most {@link LIVE_SESSION_MAX_MILLISECONDS} (the
 * providers end it then), so time counts only within the latest session's
 * longest possible run: a long pause, even one the recorder never reported,
 * counts at most what is left of that hour, and the recorder asks for no new
 * session while paused.
 *
 * Time no reported audio accounts for (the rest of every gap between reports,
 * and an unreported session's time) is "unbacked": a provider session may
 * have been open, streaming audio nobody reported. It adds up per track, and
 * per person and workspace by the hour: the person may have at most
 * {@link LIVE_UNBACKED_DAILY_MAX_MILLISECONDS} of it in the last day, plus
 * {@link LIVE_UNBACKED_PER_CHARGED} times the audio charged in credits that
 * day, so new recordings don't reset the bound, and a session is granted only
 * if the day, with all it could run counted, stays within that. Starts are
 * serialized per bound (an advisory lock), so a burst of them can't all read
 * the same day, and so are saves on a track whose session has no
 * provisional time (one a previous release started); other saves and
 * releases never add to the day more than the provisional time they
 * replace, in the hour it was counted in. A session counts all it could run
 * up front, as the track's provisional time, which each report or new
 * request swaps for the time it actually left unaccounted plus what it could
 * still run: a session nobody reports on costs its whole hour, and a refusal (which rolls the request back) leaves it counted. A
 * session the provider never started gives it back. The person is the human
 * behind the request (a personal API key and a delegated session act as
 * them); the workspace's other API keys record no person, so they share one
 * bound ({@link liveBoundSubject}) and a new key doesn't reset it.
 *
 * A track gets no more sessions once:
 * - {@link LIVE_UNREPORTED_GRANTS_MAX} of its sessions went unreported;
 * - the person's unbacked time, with the new session's, would pass its daily
 *   limit;
 * - it had {@link LIVE_GRANTS_FREE} sessions, one more for each
 *   {@link LIVE_GRANT_EARNED_PER_MILLISECONDS} of audio it reported, and at
 *   most {@link LIVE_GRANTS_MAX};
 * - or the time its sessions covered is ahead of its reported audio by more
 *   than {@link LIVE_BEHIND_SLACK_MILLISECONDS} plus
 *   {@link LIVE_BEHIND_SLACK_FRACTION} of that time.
 */
export const LIVE_UNREPORTED_GRANTS_MAX = 4;
export const LIVE_GRANTS_FREE = 20;
export const LIVE_GRANT_EARNED_PER_MILLISECONDS = 5 * 60_000;
export const LIVE_GRANTS_MAX = 100;
export const LIVE_BEHIND_SLACK_MILLISECONDS = 10 * 60_000;
export const LIVE_BEHIND_SLACK_FRACTION = 0.25;
export const LIVE_REPORT_GAP_MAX_MILLISECONDS = 3 * 60_000;
export const LIVE_REPORT_GROWTH_SLACK_MILLISECONDS = 60_000;
export const LIVE_UNBACKED_DAILY_MAX_MILLISECONDS = 4 * 60 * 60_000;
/**
 * How much unbacked time each millisecond of live audio charged in credits
 * allows on top of {@link LIVE_UNBACKED_DAILY_MAX_MILLISECONDS}. A session
 * counts its hour up front and a meeting's last sessions keep what they could
 * still run, so a two-track meeting of m minutes leaves 2 × (60 − m) minutes
 * counted and charges 2 × m: at six, meetings of about nine minutes or longer
 * never use up the day, and free provider time stays at most the base plus
 * six times what was paid.
 */
export const LIVE_UNBACKED_PER_CHARGED = 6;
/** The longest a provider's realtime session runs (OpenAI and Azure: an hour). */
export const LIVE_SESSION_MAX_MILLISECONDS = 60 * 60_000;

/**
 * Whose daily bound a live session counts against: the person, or, for the
 * workspace's API keys (`api_key:<id>`, which record no person), all of them
 * together. Matches the row security of recording_live_unbacked_hours.
 */
export function liveBoundSubject(subjectId: string): string {
  return subjectId.startsWith("api_key:") ? "api_key" : subjectId;
}

/** Why a track gets no more live sessions, or null when it may have one. */
export function liveGrantRefusal(input: {
  /** Sessions granted for the track so far. */
  grants: number;
  /** Sessions of the track the recorder never reported on. */
  unreportedGrants: number;
  /** Audio the recorder reported streaming for the track. */
  streamedMilliseconds: number;
  /** Time counted against the reported audio (see above). */
  coveredMilliseconds: number;
  /**
   * The person's unbacked time in the last day once this session is granted:
   * the track's latest session closed, and the new one's longest possible
   * run counted.
   */
  unbackedMilliseconds: number;
  /** The person's live audio charged in credits in the last day. */
  chargedMilliseconds: number;
}): "live_grant_limit" | "live_streamed_behind" | null {
  if (input.unreportedGrants >= LIVE_UNREPORTED_GRANTS_MAX) return "live_grant_limit";
  if (
    input.unbackedMilliseconds >
    LIVE_UNBACKED_DAILY_MAX_MILLISECONDS + LIVE_UNBACKED_PER_CHARGED * input.chargedMilliseconds
  ) {
    return "live_grant_limit";
  }
  const allowed = Math.min(
    LIVE_GRANTS_MAX,
    LIVE_GRANTS_FREE + Math.floor(input.streamedMilliseconds / LIVE_GRANT_EARNED_PER_MILLISECONDS),
  );
  if (input.grants >= allowed) return "live_grant_limit";
  const covered = input.coveredMilliseconds;
  if (
    covered - input.streamedMilliseconds >
    LIVE_BEHIND_SLACK_MILLISECONDS + LIVE_BEHIND_SLACK_FRACTION * covered
  ) {
    return "live_streamed_behind";
  }
  return null;
}

/** The person's live time in this workspace in the last day. */
async function boundDay(
  tx: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<{ unbacked: number; charged: number }> {
  const table = schema.recordingLiveUnbackedHours;
  const [row] = await tx
    .select({
      unbacked: sql<string>`coalesce(sum(${table.unbackedMilliseconds}), 0)`,
      charged: sql<string>`coalesce(sum(${table.chargedMilliseconds}), 0)`,
    })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, input.workspaceId),
        eq(table.boundSubjectId, liveBoundSubject(input.subjectId)),
        sql`${table.hourStart} > clock_timestamp() - interval '24 hours'`,
      ),
    );
  return { unbacked: Number(row?.unbacked ?? 0), charged: Number(row?.charged ?? 0) };
}

/** A track's provisional time: what its open session could still stream, counted up front. */
type Provisional = { milliseconds: number; hour: Date } | null;

/**
 * Serialize what may add to the person's day, so concurrent requests can't
 * all read the same day: a session start, and a save on a track whose
 * session has no provisional time to replace. Locks go recording, track,
 * this, then the hours.
 */
async function lockBoundDay(
  tx: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`recording-live-day:${input.workspaceId}:${liveBoundSubject(input.subjectId)}`}, 0))`,
  );
}

/**
 * Change the person's hours. A track's earlier provisional time gives way,
 * in the hour it was counted in, to `replace` (what its session actually
 * left unaccounted, plus what it could still run); without one, `replace`
 * adds to `hour`, the current one, as do `added` (a new session's time) and
 * audio charged in credits.
 *
 * Hour rows are locked oldest first (hours older than two days, skipped if
 * another request holds them; the provisional hour; the current hour), so
 * concurrent requests of a person can't deadlock on them.
 */
async function changeBoundDay(
  tx: Database,
  recording: RecordingRow,
  input: { subjectId: string },
  change: {
    refund: Provisional;
    replace: number;
    hour: Date;
    added: number;
    charged: number;
  },
): Promise<void> {
  const table = schema.recordingLiveUnbackedHours;
  const bound = liveBoundSubject(input.subjectId);
  const refund = Math.round(change.refund?.milliseconds ?? 0);
  const replace = Math.max(0, Math.round(change.replace));
  const added = Math.max(0, Math.round(change.added)) + (change.refund ? 0 : replace);
  const charged = Math.max(0, Math.round(change.charged));
  if (refund === 0 && added === 0 && charged === 0) return;
  await tx.execute(sql`
    delete from ${table} where (workspace_id, bound_subject_id, hour_start) in (
      select workspace_id, bound_subject_id, hour_start from ${table}
      where workspace_id = ${recording.workspaceId} and bound_subject_id = ${bound}
        and hour_start < clock_timestamp() - interval '2 days'
      for update skip locked)`);
  if (change.refund) {
    await tx
      .update(table)
      .set({
        unbackedMilliseconds: sql`greatest(${table.unbackedMilliseconds} - ${refund} + ${replace}, 0)`,
      })
      .where(
        and(
          eq(table.workspaceId, recording.workspaceId),
          eq(table.boundSubjectId, bound),
          eq(table.hourStart, change.refund.hour),
        ),
      );
  }
  if (added === 0 && charged === 0) return;
  await tx
    .insert(table)
    .values({
      accountId: recording.accountId,
      workspaceId: recording.workspaceId,
      boundSubjectId: bound,
      hourStart: change.hour,
      unbackedMilliseconds: added,
      chargedMilliseconds: charged,
    })
    .onConflictDoUpdate({
      target: [table.workspaceId, table.boundSubjectId, table.hourStart],
      set: {
        unbackedMilliseconds: sql`${table.unbackedMilliseconds} + excluded.unbacked_milliseconds`,
        chargedMilliseconds: sql`${table.chargedMilliseconds} + excluded.charged_milliseconds`,
      },
    });
}

/** The current hour, as the person's hours are kept. */
const currentHour = sql<Date>`date_trunc('hour', clock_timestamp(), 'UTC')`.mapWith(
  schema.recordingLiveUnbackedHours.hourStart,
);

/** A track's provisional time, as stored. */
function storedProvisional(row: {
  provisional: number | null;
  provisionalHour: Date | null;
}): Provisional {
  return row.provisional && row.provisionalHour
    ? { milliseconds: Number(row.provisional), hour: row.provisionalHour }
    : null;
}

/**
 * The time since the track's last grant or report, within its latest
 * session's longest possible run; null when no session is open.
 */
const sinceCountedInSession = sql<
  number | null
>`case when ${schema.recordingTracks.liveGrantedAt} is not null then greatest(0, extract(epoch from least(clock_timestamp(), ${schema.recordingTracks.liveGrantedAt} + ${sql.raw(`interval '${LIVE_SESSION_MAX_MILLISECONDS} milliseconds'`)}) - ${schema.recordingTracks.liveCountedAt}) * 1000)::float8 end`;

/** The one message for a track refused more live sessions. */
export const LIVE_GRANT_REFUSED_MESSAGE =
  "The live transcript stopped for this track. The recording continues and is transcribed when it ends.";

/**
 * Note that a track streams to a live model, counting the session granted.
 * Only the person recording may, and only while the recording is being
 * captured. When the track's audio is charged in credits (`bounded`), a
 * track whose sessions run far ahead of the audio it reports gets no more
 * (see {@link liveGrantRefusal}).
 */
export async function startRecordingLiveTrack(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber: number;
    providerId: string;
    model: string;
    /** The track's audio is charged in credits, so its sessions are bounded. */
    bounded?: boolean;
  },
): Promise<{ language: string | null }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockOwnRecording(tx, input);
    if (recording.purpose !== "meeting") {
      throw new RecordingConflictError("Only a meeting has a live transcript", "not_a_meeting");
    }
    if (recording.state !== "capturing") {
      throw new RecordingConflictError(
        "A live transcript can only start while recording",
        "not_capturing",
      );
    }
    const [current] = await tx
      .select({
        streamed: schema.recordingTracks.liveStreamedMilliseconds,
        grants: schema.recordingTracks.liveGrants,
        covered: schema.recordingTracks.liveCoveredMilliseconds,
        unbacked: schema.recordingTracks.liveUnbackedMilliseconds,
        unreported: schema.recordingTracks.liveUnreportedGrants,
        // The latest session, which this request ends: whether the recorder
        // reported on it, and the time since the last grant or report within
        // its longest possible run (null when no session is open).
        latestReported: sql<
          boolean | null
        >`${schema.recordingTracks.liveReportedAt} >= ${schema.recordingTracks.liveGrantedAt}`,
        sinceCounted: sinceCountedInSession,
        provisional: schema.recordingTracks.liveProvisionalMilliseconds,
        provisionalHour: schema.recordingTracks.liveProvisionalHour,
        // Whether that hour still counts toward the day (see boundDay).
        provisionalInDay: sql<
          boolean | null
        >`${schema.recordingTracks.liveProvisionalHour} > clock_timestamp() - interval '24 hours'`,
        hour: currentHour,
      })
      .from(schema.recordingTracks)
      .where(trackWhere(input))
      .for("update");
    if (!current) throw new RecordingNotFoundError("Track not found");
    const provisional = storedProvisional(current);
    // A session never reported on counts all its time, covered and
    // unbacked, and as unreported; a reported one counts the time since its
    // last report as a report of no more audio would, but for the slack,
    // which is the track's alone: the person's day counts all that time.
    const open = current.sinceCounted !== null;
    const reported = current.latestReported === true;
    const tail = open ? Math.max(0, Number(current.sinceCounted)) : 0;
    const counted = reported ? Math.min(tail, LIVE_REPORT_GROWTH_SLACK_MILLISECONDS) : tail;
    const covered = Number(current.covered ?? 0) + counted;
    const unbackedAdded = reported ? tail - counted : tail;
    const unbacked = Number(current.unbacked ?? 0) + unbackedAdded;
    const unreported = (current.unreported ?? 0) + (open && !reported ? 1 : 0);
    if (input.bounded) {
      // One start at a time per bound, so a burst of starts can't all read
      // the same day.
      await lockBoundDay(tx, input);
      // The person's day once the latest session is closed (its provisional
      // time, all it could still run, gives way in its own hour to what it
      // actually left unaccounted, which is never more) and the new one
      // counts its hour. A refusal rolls this back and leaves the
      // provisional time counted.
      const day = await boundDay(tx, input);
      const closed = provisional
        ? current.provisionalInDay
          ? tail - provisional.milliseconds
          : 0
        : tail;
      const refusal = liveGrantRefusal({
        grants: current.grants ?? 0,
        unreportedGrants: unreported,
        streamedMilliseconds: Number(current.streamed),
        coveredMilliseconds: covered,
        unbackedMilliseconds: day.unbacked + closed + LIVE_SESSION_MAX_MILLISECONDS,
        chargedMilliseconds: day.charged,
      });
      if (refusal) throw new RecordingConflictError(LIVE_GRANT_REFUSED_MESSAGE, refusal);
    }
    // Only tracks charged in credits count toward the person's day: the new
    // session counts all it could run, up front, as provisional time.
    if (input.bounded || provisional) {
      await changeBoundDay(tx, recording, input, {
        refund: provisional,
        replace: tail,
        hour: current.hour,
        added: input.bounded ? LIVE_SESSION_MAX_MILLISECONDS : 0,
        charged: 0,
      });
    }
    const [track] = await tx
      .update(schema.recordingTracks)
      .set({
        liveProviderId: input.providerId,
        liveModel: input.model,
        liveGrants: sql`coalesce(${schema.recordingTracks.liveGrants}, 0) + 1`,
        liveGrantedAt: sql`clock_timestamp()`,
        liveCountedAt: sql`clock_timestamp()`,
        liveCoveredMilliseconds: Math.round(covered),
        liveUnbackedMilliseconds: Math.round(unbacked),
        liveUnreportedGrants: unreported,
        liveProvisionalMilliseconds: input.bounded ? LIVE_SESSION_MAX_MILLISECONDS : null,
        liveProvisionalHour: input.bounded ? current.hour : null,
      })
      .where(trackWhere(input))
      .returning({ trackNumber: schema.recordingTracks.trackNumber });
    if (!track) throw new RecordingNotFoundError("Track not found");
    const language = (recording.transcription as { language?: unknown }).language;
    return { language: typeof language === "string" ? language : null };
  });
}

/**
 * Take back a session counted by {@link startRecordingLiveTrack} that the
 * provider never started, so a provider outage doesn't use up the track's
 * sessions, and no time is counted for it (its provisional time is given
 * back).
 */
export async function releaseRecordingLiveGrant(
  db: Database,
  input: RecordingActor & { recordingId: string; trackNumber: number },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockOwnRecording(tx, input);
    const [current] = await tx
      .select({
        provisional: schema.recordingTracks.liveProvisionalMilliseconds,
        provisionalHour: schema.recordingTracks.liveProvisionalHour,
        hour: currentHour,
      })
      .from(schema.recordingTracks)
      .where(trackWhere(input))
      .for("update");
    if (!current) return;
    const provisional = storedProvisional(current);
    if (provisional) {
      await changeBoundDay(tx, recording, input, {
        refund: provisional,
        replace: 0,
        hour: current.hour,
        added: 0,
        charged: 0,
      });
    }
    await tx
      .update(schema.recordingTracks)
      .set({
        liveGrants: sql`greatest(coalesce(${schema.recordingTracks.liveGrants}, 0) - 1, 0)`,
        // No session is open, so nothing more is counted until the next grant.
        liveGrantedAt: null,
        liveCountedAt: sql`clock_timestamp()`,
        liveProvisionalMilliseconds: null,
        liveProvisionalHour: null,
      })
      .where(trackWhere(input));
  });
}

/** A stretch of a track's streamed audio, in milliseconds from its start. */
export type RecordingLiveRange = { fromMilliseconds: number; toMilliseconds: number };

export type AppendRecordingLiveSegmentsInput = RecordingActor & {
  recordingId: string;
  trackNumber: number;
  /** All audio streamed for this track so far; the stored total never shrinks. */
  streamedMilliseconds: number;
  /**
   * How the track's live model is paid, asked under the recording lock with
   * the model the track streams to.
   *
   * `listPriceMicros` prices audio at the model's list price; the track
   * stores the list price of everything streamed, which a usage allowance
   * that prices unbilled use counts, less the list price of audio charged in
   * credits, so charged audio never counts twice.
   *
   * `charge`, when the audio is charged in credits, records the charge for
   * the range from the track's charged mark to its new stored total inside
   * this transaction (its usage receipt), and the mark moves with it: the
   * range is charged once however saves overlap or retry, and a failed
   * charge fails the save (nothing of it commits) for the client to retry.
   */
  pricing: (live: RecordingLiveModel) => {
    listPriceMicros: ((milliseconds: number) => number) | null;
    charge: ((tx: Database, range: RecordingLiveRange) => Promise<void>) | null;
  };
  segments: ReadonlyArray<{
    segmentNumber: number;
    startMilliseconds: number;
    endMilliseconds: number;
    text: string;
  }>;
};

export type RecordingLiveModel = { providerId: string; model: string };

export type AppendRecordingLiveSegmentsResult = {
  saved: number;
  ended: boolean;
  /** The model the track streams to, read under the lock; null once the preview ended. */
  live: RecordingLiveModel | null;
  /** How far this call moved the track's stored streamed total. */
  addedMilliseconds: number;
  /**
   * The range this call charged (its receipt committed with the save); its
   * credit debit follows the commit, and a debit that fails is applied from
   * the receipt later.
   */
  charged: RecordingLiveRange | null;
};

/**
 * Save finished live text. A segment number already saved keeps its first
 * copy. Once a transcript is ready the preview is over and nothing is saved.
 * The recording row lock orders a recording's appends, so the stored total
 * only grows, and `addedMilliseconds` counts and `charge` charges each
 * millisecond once however often or concurrently a client retries.
 */
export async function appendRecordingLiveSegments(
  db: Database,
  input: AppendRecordingLiveSegmentsInput,
): Promise<AppendRecordingLiveSegmentsResult> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockOwnRecording(tx, input);
    if (recording.state !== "capturing" && recording.state !== "processing") {
      return {
        saved: 0,
        ended: recording.state === "ready",
        live: null,
        addedMilliseconds: 0,
        charged: null,
      };
    }
    const [before] = await tx
      .select({
        providerId: schema.recordingTracks.liveProviderId,
        model: schema.recordingTracks.liveModel,
        streamed: schema.recordingTracks.liveStreamedMilliseconds,
        charged: schema.recordingTracks.liveChargedMilliseconds,
        chargedCost: schema.recordingTracks.liveChargedCostUsdMicros,
        covered: schema.recordingTracks.liveCoveredMilliseconds,
        unbacked: schema.recordingTracks.liveUnbackedMilliseconds,
        // The time since the last grant or report within the latest
        // session's longest possible run (null when no session was granted,
        // or the last one was taken back).
        sinceCounted: sinceCountedInSession,
        // What the latest session could still run, once this report counts.
        sessionLeft: sql<
          number | null
        >`case when ${schema.recordingTracks.liveGrantedAt} is not null then greatest(0, ${LIVE_SESSION_MAX_MILLISECONDS} - extract(epoch from clock_timestamp() - ${schema.recordingTracks.liveGrantedAt}) * 1000)::float8 end`,
        provisional: schema.recordingTracks.liveProvisionalMilliseconds,
        provisionalHour: schema.recordingTracks.liveProvisionalHour,
        hour: currentHour,
      })
      .from(schema.recordingTracks)
      .where(trackWhere(input))
      .for("update");
    if (!before?.providerId || !before.model) {
      throw new RecordingConflictError(
        "This track has no live transcript; start a live session first",
        "no_live_session",
      );
    }
    const live = { providerId: before.providerId, model: before.model };
    const { listPriceMicros, charge } = input.pricing(live);
    const streamedBefore = Number(before.streamed);
    const streamed = Math.max(streamedBefore, input.streamedMilliseconds);
    // The time since the last grant or report: what the new audio (plus
    // slack) accounts for is covered, the rest unbacked; any report ends
    // what is counted (see liveGrantRefusal).
    const gap = before.sinceCounted !== null ? Math.max(0, Number(before.sinceCounted)) : null;
    const grew = streamed - streamedBefore;
    const gapCovered =
      gap !== null && grew > 0
        ? Math.min(
            gap,
            grew + LIVE_REPORT_GROWTH_SLACK_MILLISECONDS,
            LIVE_REPORT_GAP_MAX_MILLISECONDS,
          )
        : 0;
    // Nothing charged yet: charging starts at what had streamed before it
    // (an older release's or a time credits weren't billed).
    const chargedUpTo = before.charged ?? streamedBefore;
    const charged =
      charge && streamed > chargedUpTo
        ? { fromMilliseconds: chargedUpTo, toMilliseconds: streamed }
        : null;
    // Only audio charged in credits counts toward the person's day: the
    // session's provisional time gives way, in the hour it was counted in,
    // to what this gap left unaccounted plus what the session could still
    // run, and the charged audio adds to the day's allowance. Toward the day
    // only the reported audio accounts for the gap (no slack), so a trickle
    // of audio doesn't. A session with no provisional time (started by a
    // previous release, or before credits were billed) adds that to the
    // current hour instead, so it waits its turn as a start does.
    const provisional = storedProvisional(before);
    if (charge && !provisional) await lockBoundDay(tx, input);
    if (charge && charged) await charge(tx, charged);
    const left =
      charge && gap !== null ? Math.round(Math.max(0, Number(before.sessionLeft ?? 0))) : 0;
    if (charge || provisional) {
      await changeBoundDay(tx, recording, input, {
        refund: provisional,
        replace: (charge && gap !== null ? gap - Math.min(gap, Math.max(0, grew)) : 0) + left,
        hour: before.hour,
        added: 0,
        charged: charged ? charged.toMilliseconds - charged.fromMilliseconds : 0,
      });
    }
    const chargedCost =
      charged && listPriceMicros
        ? Number(before.chargedCost ?? 0) +
          Math.max(0, listPriceMicros(charged.toMilliseconds) - listPriceMicros(chargedUpTo))
        : null;
    await tx
      .update(schema.recordingTracks)
      .set({
        liveStreamedMilliseconds: streamed,
        liveReportedAt: sql`clock_timestamp()`,
        liveCountedAt: sql`clock_timestamp()`,
        ...(charge || provisional
          ? {
              liveProvisionalMilliseconds: left > 0 ? left : null,
              liveProvisionalHour: left > 0 ? (provisional?.hour ?? before.hour) : null,
            }
          : {}),
        ...(gap !== null
          ? {
              liveCoveredMilliseconds: Math.round(Number(before.covered ?? 0) + gapCovered),
              liveUnbackedMilliseconds: Math.round(Number(before.unbacked ?? 0) + gap - gapCovered),
            }
          : {}),
        // Audio streamed to a model not charged in credits counts at list
        // price instead, so once charging began the mark moves past it too.
        ...(charge
          ? { liveChargedMilliseconds: charged?.toMilliseconds ?? chargedUpTo }
          : before.charged !== null
            ? { liveChargedMilliseconds: Math.max(before.charged, streamed) }
            : {}),
        // The charged list price moves in the same statement as the total's,
        // so the allowance trigger sees only what isn't charged.
        ...(chargedCost !== null ? { liveChargedCostUsdMicros: chargedCost } : {}),
        ...(listPriceMicros && input.streamedMilliseconds >= streamedBefore
          ? { liveCostUsdMicros: listPriceMicros(streamed) }
          : {}),
      })
      .where(trackWhere(input));
    const result = { live, addedMilliseconds: streamed - streamedBefore, charged };
    if (input.segments.length === 0) return { saved: 0, ended: false, ...result };
    const saved = await tx
      .insert(schema.recordingLiveSegments)
      .values(
        input.segments.map((segment) => ({
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: input.trackNumber,
          segmentNumber: segment.segmentNumber,
          startMilliseconds: segment.startMilliseconds,
          endMilliseconds: segment.endMilliseconds,
          text: segment.text,
        })),
      )
      .onConflictDoNothing()
      .returning({ segmentNumber: schema.recordingLiveSegments.segmentNumber });
    return { saved: saved.length, ended: false, ...result };
  });
}

/** Live text saved after `after`, oldest first, for anyone who can see the recording. */
export async function listRecordingLiveSegments(
  db: Database,
  input: RecordingActor & { recordingId: string; after?: number | undefined; limit?: number },
): Promise<{ segments: RecordingLiveSegment[]; after: number; ended: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 1_000);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.state === "deleting") throw new RecordingNotFoundError();
    const after = Math.max(0, input.after ?? 0);
    const rows = await tx
      .select()
      .from(schema.recordingLiveSegments)
      .where(
        and(
          eq(schema.recordingLiveSegments.workspaceId, input.workspaceId),
          eq(schema.recordingLiveSegments.recordingId, input.recordingId),
          gt(schema.recordingLiveSegments.sequence, after),
        ),
      )
      .orderBy(asc(schema.recordingLiveSegments.sequence))
      .limit(limit);
    return {
      segments: rows.map((row) => ({
        trackNumber: row.trackNumber,
        segmentNumber: row.segmentNumber,
        startMilliseconds: row.startMilliseconds,
        endMilliseconds: row.endMilliseconds,
        text: row.text,
        sequence: row.sequence,
      })),
      after: rows.at(-1)?.sequence ?? after,
      ended: recording.state === "ready",
    };
  });
}
