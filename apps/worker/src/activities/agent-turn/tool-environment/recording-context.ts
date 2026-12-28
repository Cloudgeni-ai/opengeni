import {
  RECORDING_AUDIO_TOOL_NAME,
  type RecordingMediaToolName,
  callRecordingReferenceLine,
  dictationReferenceLine,
  recordingMediaNotice,
  recordingMediaNoticeNeeded,
} from "@opengeni/contracts";
import { attachTakenDictationsToTurn, getCallRecordingSummary } from "@opengeni/db";

/**
 * The text added to a turn whose message has media behind it: the reference
 * lines for the call recording or dictations, led by the once-per-chat notice
 * when history before this turn does not already name every offered tool.
 * Everything is read as of the message, so a retry adds the same text.
 */
export async function recordingMediaContextForTurn(input: {
  db: Parameters<typeof getCallRecordingSummary>[0];
  workspaceId: string;
  sessionId: string;
  subjectId: string;
  turnId: string;
  realtimeId: string | null;
  callClockMs: number | null;
  /** The dictations the message named in its payload; only these are referenced. */
  dictationRecordingIds: readonly string[];
  sentAt: Date;
  tools: readonly RecordingMediaToolName[];
  earlierTexts: readonly string[];
}): Promise<string | undefined> {
  const actor = { workspaceId: input.workspaceId, subjectId: input.subjectId };
  const lines: string[] = [];
  // The tools that can use this turn's media: a call without frames gives
  // the frames tool nothing, and a dictation is audio only. With none, the
  // turn gets no reference and no notice.
  let usable: RecordingMediaToolName[] = [];
  if (input.realtimeId) {
    const call = await getCallRecordingSummary(input.db, {
      ...actor,
      sessionId: input.sessionId,
      realtimeId: input.realtimeId,
      asOf: input.sentAt,
      callClockMs: input.callClockMs,
    });
    if (call) {
      usable = input.tools.filter(
        (tool) => tool === RECORDING_AUDIO_TOOL_NAME || call.framesRecorded,
      );
      if (usable.length > 0) lines.push(callRecordingReferenceLine({ ...call, tools: usable }));
    }
  } else if (
    input.tools.includes(RECORDING_AUDIO_TOOL_NAME) &&
    input.dictationRecordingIds.length > 0
  ) {
    // A dictation is audio only: without the audio tool it is plain text.
    const dictations = await attachTakenDictationsToTurn(input.db, {
      ...actor,
      sessionId: input.sessionId,
      turnId: input.turnId,
      recordingIds: input.dictationRecordingIds,
    });
    usable = [RECORDING_AUDIO_TOOL_NAME];
    if (dictations.length > 0) lines.push(dictationReferenceLine(dictations, usable));
  }
  if (lines.length === 0) return undefined;
  if (recordingMediaNoticeNeeded(usable, input.earlierTexts)) {
    lines.unshift(recordingMediaNotice(usable));
  }
  return lines.join("\n");
}
