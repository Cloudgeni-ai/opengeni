import type { RetainedArtifactReference } from "@opengeni/sdk";
import { invokedToolCall } from "./invoked-tool";
import { retainedScreenshotMetadata, retainedToolResultImages } from "./parsers";
import { mcpToolLeaf } from "./tool-display-name";
import type { ToolCallItem } from "./types";
import { tryParseJson } from "../lib/format";

/** Tools whose result is a picture, so a receipt without one means it is gone. */
const PICTURE_TOOL = /^(computer|browser|cua)_|^view_image$/u;

export type ToolResultPictures = {
  /** The pictures the platform kept, in the order the tool returned them. */
  pictures: RetainedArtifactReference[];
  /** The tool returned a picture that is no longer kept. */
  gone: boolean;
  /** The call without its pictures, so the rest of its result reads as usual. */
  item: ToolCallItem;
};

/**
 * The pictures a tool call returned, for a renderer that draws them itself.
 * A result that was only pictures leaves no output.
 */
export function toolResultPictures(item: ToolCallItem): ToolResultPictures {
  if (item.status === "running") return { pictures: [], gone: false, item };
  const { images, output } = retainedToolResultImages(item.output);
  if (images.length > 0) {
    return { pictures: images, gone: false, item: { ...item, output: unlessEmpty(output) } };
  }
  const whole = retainedScreenshotMetadata(item.output);
  if (whole?.available) {
    return { pictures: [whole], gone: false, item: { ...item, output: undefined } };
  }
  if (PICTURE_TOOL.test(mcpToolLeaf(invokedToolCall(item).name))) {
    const rest = withoutGonePictures(item.output);
    if (rest)
      return { pictures: [], gone: true, item: { ...item, output: unlessEmpty(rest.output) } };
  }
  return { pictures: [], gone: false, item };
}

/** What is left without the pictures, or nothing when only the empty envelope is. */
function unlessEmpty(output: unknown): unknown {
  if (Array.isArray(output)) return output.length > 0 ? output : undefined;
  if (output === null || typeof output !== "object") return output;
  const { content, isError, ...more } = output as { content?: unknown; isError?: unknown };
  const empty = Array.isArray(content) && content.length === 0;
  return empty && !isError && Object.keys(more).length === 0 ? undefined : output;
}

const isGone = (entry: unknown): boolean =>
  entry !== null &&
  typeof entry === "object" &&
  !Array.isArray(entry) &&
  retainedScreenshotMetadata(entry)?.available === false;

function withoutGonePictures(output: unknown): { output: unknown } | null {
  const parsed =
    typeof output === "string" && /^[[{]/u.test(output) ? tryParseJson(output) : output;
  if (isGone(parsed)) return { output: undefined };
  if (Array.isArray(parsed)) {
    return parsed.some(isGone) ? { output: parsed.filter((entry) => !isGone(entry)) } : null;
  }
  if (parsed && typeof parsed === "object") {
    const { content } = parsed as { content?: unknown };
    if (Array.isArray(content) && content.some(isGone)) {
      return { output: { ...parsed, content: content.filter((entry) => !isGone(entry)) } };
    }
  }
  return null;
}
