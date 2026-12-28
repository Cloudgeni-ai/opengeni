import { tryParseJson } from "../../lib/format";
import type { ToolPreview } from "./types";

/** Prefix a collapsed preview with the host-supplied active compute label. */
export function withComputePreview(label: string | null | undefined, preview: string): string {
  if (!label) {
    return preview;
  }
  return `on ${label} · ${preview}`;
}

export function truncatePreview(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/**
 * The readable part of a tool error, for a one-line preview: the message inside
 * a JSON error envelope, without the runtime's "please try again" wrapper, an
 * HTTP status prefix or a trailing support reference. The full error stays in
 * the row body.
 */
export function readableToolError(text: string): string {
  const stripTransport = (value: string) =>
    value
      .trim()
      .replace(/^An error occurred while running the tool\. Please try again\.\s*(Error:\s*)?/, "")
      .replace(/^(?:[A-Za-z][\w.-]{0,40} )?API \d{3}:\s*/, "");
  let message = stripTransport(text);
  const parsed = tryParseJson(message);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const envelope = parsed as { error?: unknown; message?: unknown };
    const inner =
      typeof envelope.error === "string"
        ? envelope.error
        : envelope.error && typeof envelope.error === "object"
          ? (envelope.error as { message?: unknown }).message
          : envelope.message;
    if (typeof inner === "string" && inner.trim()) message = stripTransport(inner);
  }
  return message.replace(/\s*\(?Reference: [\w-]+\)?\.?$/, "").trim();
}

export function textPreview(text: string, running?: boolean): ToolPreview {
  return running ? { kind: "text", text, running: true } : { kind: "text", text };
}

/* ---- exec_command ---------------------------------------------------------- */

/**
 * The text of an `{ isError, content: [{ type: "text", text }] }` result. A
 * command's own output is always a string; this envelope is the receipt the
 * server writes when a call was interrupted or never started, so the row shows
 * its sentence rather than JSON.
 */
export function textContentOutput(out: unknown): string | null {
  if (!out || typeof out !== "object" || Array.isArray(out)) return null;
  const content = (out as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const texts: string[] = [];
  for (const part of content) {
    if (
      !part ||
      typeof part !== "object" ||
      (part as { type?: unknown }).type !== "text" ||
      typeof (part as { text?: unknown }).text !== "string"
    ) {
      return null;
    }
    texts.push((part as { text: string }).text);
  }
  return texts.join("\n");
}
