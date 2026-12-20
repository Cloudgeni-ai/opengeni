/**
 * The Responses wire shape of audio input. The Agents SDK carries a recording
 * excerpt as an `input_file` part with an audio data URL (see
 * mcp-result-custom-data.ts); the Responses API takes audio as `input_audio`
 * with the same data URL, in a message or inside a `function_call_output`.
 * This rewrite is deterministic and depends only on the part itself, so the
 * same history always produces the same request bytes.
 */
const AUDIO_DATA_URL_PREFIX = /^data:audio\/(?:mpeg|wav);base64,/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function audioFilePart(part: unknown): string | null {
  if (!isRecord(part) || part.type !== "input_file") return null;
  const data = part.file_data;
  return typeof data === "string" && AUDIO_DATA_URL_PREFIX.test(data) ? data : null;
}

function rewriteParts(parts: readonly unknown[]): unknown[] | null {
  let changed = false;
  const next = parts.map((part) => {
    const audioUrl = audioFilePart(part);
    if (audioUrl === null) return part;
    changed = true;
    return { type: "input_audio", audio_url: audioUrl };
  });
  return changed ? next : null;
}

/** The request body with audio `input_file` parts sent as `input_audio`, or null when it has none. */
export function responsesAudioInputBody(
  body: Readonly<Record<string, unknown>>,
): Record<string, unknown> | null {
  if (!Array.isArray(body.input)) return null;
  let changed = false;
  const input = body.input.map((item) => {
    if (!isRecord(item)) return item;
    if (item.type === "function_call_output" && Array.isArray(item.output)) {
      const output = rewriteParts(item.output);
      if (!output) return item;
      changed = true;
      return { ...item, output };
    }
    if (Array.isArray(item.content)) {
      const content = rewriteParts(item.content);
      if (!content) return item;
      changed = true;
      return { ...item, content };
    }
    return item;
  });
  return changed ? { ...body, input } : null;
}
