import type { RecordingSpeaker } from "@opengeni/contracts";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { type RecordingActor, transcriptSearchQuery } from "./rows";
import { speakersForVersions } from "./transcript-reading";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** An ILIKE pattern that finds `text` anywhere, with its wildcards taken literally. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`;
}

export type RecordingSearchMatch = {
  startMilliseconds: number;
  /** The speaker's resolved name, or null when the model gave no label. */
  speaker: string | null;
  text: string;
};

/**
 * For a page of listed recordings: each one's speakers in its current
 * transcript and, given `query`, its first transcript segments that contain
 * the words. Recordings without a current transcript have neither. Set-based,
 * so a page costs the same few queries however many recordings it holds.
 */
export async function getRecordingSearchDetails(
  db: Database,
  input: RecordingActor & {
    recordingIds: readonly string[];
    query?: string | undefined;
    matchesPerRecording?: number | undefined;
  },
): Promise<Map<string, { speakers: RecordingSpeaker[]; matches: RecordingSearchMatch[] }>> {
  const details = new Map<
    string,
    { speakers: RecordingSpeaker[]; matches: RecordingSearchMatch[] }
  >();
  if (input.recordingIds.length === 0) return details;
  const perRecording = Math.min(Math.max(input.matchesPerRecording ?? 3, 1), 10);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const versions = (
      await tx
        .select({ version: schema.recordingTranscriptVersions })
        .from(schema.recordingTranscriptVersions)
        .innerJoin(
          schema.recordings,
          and(
            eq(schema.recordings.workspaceId, schema.recordingTranscriptVersions.workspaceId),
            eq(schema.recordings.id, schema.recordingTranscriptVersions.recordingId),
          ),
        )
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            inArray(schema.recordingTranscriptVersions.recordingId, [...input.recordingIds]),
            eq(schema.recordingTranscriptVersions.isCurrent, true),
            ne(schema.recordings.state, "deleting"),
          ),
        )
    ).map((row) => row.version);
    if (versions.length === 0) return details;
    const speakersByVersion = await speakersForVersions(tx, input.workspaceId, versions);
    for (const version of versions) {
      details.set(version.recordingId, {
        speakers: speakersByVersion.get(version.id) ?? [],
        matches: [],
      });
    }
    const words = input.query ? transcriptSearchQuery(input.query) : null;
    if (words === null) return details;
    const versionIds = versions.map((version) => version.id);
    const rows = await rawRows<{
      recording_id: string;
      version_id: string;
      start_milliseconds: number;
      speaker_label: string | null;
      text: string;
    }>(
      tx,
      sql`SELECT recording_id, version_id, start_milliseconds, speaker_label, text FROM (
        SELECT segment.recording_id, segment.version_id, segment.start_milliseconds,
          coalesce(edit.speaker_label, segment.speaker_label) AS speaker_label,
          coalesce(edit.text, segment.text) AS text,
          row_number() OVER (
            PARTITION BY segment.version_id ORDER BY segment.segment_index
          ) AS position
        FROM recording_transcript_segments segment
        LEFT JOIN recording_segment_edits edit
          ON edit.version_id = segment.version_id AND edit.segment_index = segment.segment_index
        WHERE segment.workspace_id = ${input.workspaceId}
          AND segment.version_id IN (${sql.join(
            versionIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          AND (
            (edit.text IS NULL AND segment.search @@ to_tsquery('simple', ${words}))
            OR to_tsvector('simple', coalesce(edit.text, '')) @@ to_tsquery('simple', ${words})
          )
      ) ranked
      WHERE position <= ${perRecording}
      ORDER BY recording_id, start_milliseconds`,
    );
    for (const row of rows) {
      const entry = details.get(row.recording_id);
      if (!entry) continue;
      entry.matches.push({
        startMilliseconds: Number(row.start_milliseconds),
        speaker:
          row.speaker_label === null
            ? null
            : (entry.speakers.find((speaker) => speaker.label === row.speaker_label)?.name ??
              row.speaker_label),
        text: row.text,
      });
    }
    return details;
  });
}
