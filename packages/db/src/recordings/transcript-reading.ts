import {
  type RecordingSpeaker,
  type RecordingTranscriptPage,
  type RecordingTranscriptSegment,
  defaultRecordingSpeakerName,
} from "@opengeni/contracts";
import { and, asc, eq, gt, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { RecordingNotFoundError } from "./errors";
import { type RecordingActor, type VersionRow, recordingTranscriptVersionView } from "./rows";

export async function resolveVersion(
  tx: Database,
  workspaceId: string,
  recordingId: string,
  versionId: string | undefined,
): Promise<VersionRow> {
  const [recording] = await tx
    .select({ id: schema.recordings.id })
    .from(schema.recordings)
    .where(
      and(
        eq(schema.recordings.workspaceId, workspaceId),
        eq(schema.recordings.id, recordingId),
        ne(schema.recordings.state, "deleting"),
      ),
    );
  if (!recording) throw new RecordingNotFoundError();
  const conditions = [
    eq(schema.recordingTranscriptVersions.workspaceId, workspaceId),
    eq(schema.recordingTranscriptVersions.recordingId, recordingId),
  ];
  if (versionId) conditions.push(eq(schema.recordingTranscriptVersions.id, versionId));
  else conditions.push(eq(schema.recordingTranscriptVersions.isCurrent, true));
  const [version] = await tx
    .select()
    .from(schema.recordingTranscriptVersions)
    .where(and(...conditions));
  if (!version) throw new RecordingNotFoundError("Transcript not found");
  return version;
}

export async function speakersFor(tx: Database, version: VersionRow): Promise<RecordingSpeaker[]> {
  return (await speakersForVersions(tx, version.workspaceId, [version])).get(version.id) ?? [];
}

/** Each version's speakers with their resolved names, in label order. */
export async function speakersForVersions(
  tx: Database,
  workspaceId: string,
  versions: readonly VersionRow[],
): Promise<Map<string, RecordingSpeaker[]>> {
  const versionIds = versions.map((version) => version.id);
  const recordingIds = [...new Set(versions.map((version) => version.recordingId))];
  const [labelRows, overrideRows, assignments, tracks] = await Promise.all([
    tx
      .selectDistinct({
        versionId: schema.recordingTranscriptSegments.versionId,
        label: schema.recordingTranscriptSegments.speakerLabel,
      })
      .from(schema.recordingTranscriptSegments)
      .where(
        and(
          inArray(schema.recordingTranscriptSegments.versionId, versionIds),
          isNotNull(schema.recordingTranscriptSegments.speakerLabel),
        ),
      ),
    tx
      .selectDistinct({
        versionId: schema.recordingSegmentEdits.versionId,
        label: schema.recordingSegmentEdits.speakerLabel,
      })
      .from(schema.recordingSegmentEdits)
      .where(inArray(schema.recordingSegmentEdits.versionId, versionIds)),
    tx
      .select({
        versionId: schema.recordingSpeakerAssignments.versionId,
        label: schema.recordingSpeakerAssignments.speakerLabel,
        personId: schema.recordingSpeakerAssignments.personId,
        displayName: schema.recordingSpeakerAssignments.displayName,
        source: schema.recordingSpeakerAssignments.source,
        confidence: schema.recordingSpeakerAssignments.confidence,
        personName: schema.recordingPeople.displayName,
      })
      .from(schema.recordingSpeakerAssignments)
      .leftJoin(
        schema.recordingPeople,
        and(
          eq(schema.recordingPeople.workspaceId, schema.recordingSpeakerAssignments.workspaceId),
          eq(schema.recordingPeople.id, schema.recordingSpeakerAssignments.personId),
        ),
      )
      .where(inArray(schema.recordingSpeakerAssignments.versionId, versionIds)),
    tx
      .select({
        recordingId: schema.recordingTracks.recordingId,
        trackNumber: schema.recordingTracks.trackNumber,
        source: schema.recordingTracks.source,
      })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, workspaceId),
          inArray(schema.recordingTracks.recordingId, recordingIds),
        ),
      ),
  ]);
  const speakers = new Map<string, RecordingSpeaker[]>();
  for (const version of versions) {
    const labels = new Set<string>();
    for (const row of [...labelRows, ...overrideRows]) {
      if (row.versionId === version.id && row.label) labels.add(row.label);
    }
    const byLabel = new Map(
      assignments
        .filter((assignment) => assignment.versionId === version.id)
        .map((assignment) => [assignment.label, assignment]),
    );
    const versionTracks = tracks.filter((track) => track.recordingId === version.recordingId);
    speakers.set(
      version.id,
      [...labels].sort(compareSpeakerLabels).map((label) => {
        const assignment = byLabel.get(label);
        return {
          label,
          name:
            assignment?.personName ??
            assignment?.displayName ??
            defaultRecordingSpeakerName(label, versionTracks),
          personId: assignment?.personId ?? null,
          source: assignment?.source ?? null,
          confidence: assignment?.confidence ?? null,
        };
      }),
    );
  }
  return speakers;
}

function compareSpeakerLabels(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

/** One page of a transcript, with speaker names and segment overrides applied. */
export async function getRecordingTranscriptPage(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId?: string | undefined;
    /** Segment index to continue after; omitted starts at the beginning. */
    after?: number | undefined;
    /** Only segments still running at or after this point of the recording. */
    fromMilliseconds?: number | undefined;
    /** Only segments that start before this point of the recording. */
    toMilliseconds?: number | undefined;
    limit?: number | undefined;
  },
): Promise<RecordingTranscriptPage> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 2_000);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, input.versionId);
    const conditions = [eq(schema.recordingTranscriptSegments.versionId, version.id)];
    if (input.after !== undefined)
      conditions.push(gt(schema.recordingTranscriptSegments.segmentIndex, input.after));
    if (input.fromMilliseconds !== undefined)
      conditions.push(
        gt(schema.recordingTranscriptSegments.endMilliseconds, input.fromMilliseconds),
      );
    if (input.toMilliseconds !== undefined)
      conditions.push(
        lt(schema.recordingTranscriptSegments.startMilliseconds, input.toMilliseconds),
      );
    const rows = await tx
      .select({
        index: schema.recordingTranscriptSegments.segmentIndex,
        startMilliseconds: schema.recordingTranscriptSegments.startMilliseconds,
        endMilliseconds: schema.recordingTranscriptSegments.endMilliseconds,
        trackNumber: schema.recordingTranscriptSegments.trackNumber,
        speakerLabel: sql<
          string | null
        >`coalesce(${schema.recordingSegmentEdits.speakerLabel}, ${schema.recordingTranscriptSegments.speakerLabel})`,
        text: sql<string>`coalesce(${schema.recordingSegmentEdits.text}, ${schema.recordingTranscriptSegments.text})`,
        edited: sql<boolean>`${schema.recordingSegmentEdits.text} IS NOT NULL`,
      })
      .from(schema.recordingTranscriptSegments)
      .leftJoin(
        schema.recordingSegmentEdits,
        and(
          eq(schema.recordingSegmentEdits.versionId, schema.recordingTranscriptSegments.versionId),
          eq(
            schema.recordingSegmentEdits.segmentIndex,
            schema.recordingTranscriptSegments.segmentIndex,
          ),
        ),
      )
      .where(and(...conditions))
      .orderBy(asc(schema.recordingTranscriptSegments.segmentIndex))
      .limit(limit + 1);
    const segments: RecordingTranscriptSegment[] = rows.slice(0, limit);
    return {
      version: recordingTranscriptVersionView(version),
      speakers: await speakersFor(tx, version),
      segments,
      nextAfter: rows.length > limit ? (segments.at(-1)?.index ?? null) : null,
    };
  });
}
