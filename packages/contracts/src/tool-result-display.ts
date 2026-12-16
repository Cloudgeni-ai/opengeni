/**
 * Tool result display blocks: a tool result may ask the host product to draw
 * one of its own components in the agent's answer.
 *
 * The block rides in the result's `_meta` under {@link TOOL_RESULT_DISPLAY_META_KEY}:
 *
 * ```json
 * { "content": [{ "type": "text", "text": "Showed the weather for Oslo." }],
 *   "_meta": { "opengeni/display": {
 *     "component": "weather-card",
 *     "props": { "city": "Oslo", "celsius": 4 },
 *     "fallback": { "label": "Weather in Oslo", "url": "https://example.com/oslo" } } } }
 * ```
 *
 * MCP `_meta` never reaches the model, so the block is never model input: the
 * model learns that something was shown only from the tool's own text, which
 * is the tool's (the host's) responsibility to write. The stored tool output
 * keeps the block as the tool returned it; the turn also records one
 * `agent.toolCall.display` event per call that carries it, which stays in the
 * conversation (it is not one of the turn's steps) so the component is drawn
 * again on reload and for every reader.
 *
 * Props are untrusted input for the host component: plain JSON written by a
 * tool, never HTML or code. A component must treat them like any other
 * request data.
 *
 * Dependency-free so browser and React Native packages can import it.
 */

/** The one `_meta` key a tool result carries its display block under. */
export const TOOL_RESULT_DISPLAY_META_KEY = "opengeni/display";

/**
 * Largest display block props, in UTF-8 bytes of their JSON. Kept well under
 * the 60 KiB a session event is previewed above, so every reader (live stream,
 * reload, other readers of a shared chat) receives the whole props without
 * asking for full payloads, and a card is never drawn from truncated data.
 */
export const TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES = 32 * 1024;

/** Longest component key. */
export const TOOL_RESULT_DISPLAY_COMPONENT_MAX_LENGTH = 128;
/** Longest fallback link label. */
export const TOOL_RESULT_DISPLAY_FALLBACK_LABEL_MAX_LENGTH = 200;
/** Longest fallback link URL. */
export const TOOL_RESULT_DISPLAY_FALLBACK_URL_MAX_LENGTH = 2048;

/** The session event type that records a display block for one tool call. */
export const TOOL_CALL_DISPLAY_EVENT_TYPE = "agent.toolCall.display";

/** An ordinary link drawn when the host registered no component for the key. */
export type ToolResultDisplayFallback = {
  label: string;
  /** `http:` or `https:` only. */
  url: string;
};

/** A valid display block. */
export type ToolResultDisplay = {
  /** The host's registry key, for example `weather-card`. */
  component: string;
  /** Untrusted plain JSON for the component; never HTML. */
  props: Record<string, unknown>;
  fallback?: ToolResultDisplayFallback;
};

/** Why a display block was not drawn as a component. */
export type ToolResultDisplayRefusalReason = "invalid" | "props_too_large";

/**
 * A display block that was present but not accepted. Its component (when the
 * key itself was valid) and fallback (when valid) are kept so a reader can
 * still draw the link and say what could not be shown.
 */
export type ToolResultDisplayRefusal = {
  reason: ToolResultDisplayRefusalReason;
  component?: string;
  fallback?: ToolResultDisplayFallback;
  /** UTF-8 bytes of the props JSON, for `props_too_large`. */
  propsBytes?: number;
};

export type ToolResultDisplayRead =
  | { kind: "display"; display: ToolResultDisplay }
  | { kind: "refused"; refusal: ToolResultDisplayRefusal };

/** Payload of an `agent.toolCall.display` event. */
export type ToolCallDisplayEventPayload =
  | { id: string; display: ToolResultDisplay }
  | { id: string; refused: ToolResultDisplayRefusal };

const COMPONENT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const HTTP_URL = /^https?:\/\/[^\s/?#]+[^\s]*$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** UTF-8 byte length without TextEncoder, which not every runtime has. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function componentKey(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= TOOL_RESULT_DISPLAY_COMPONENT_MAX_LENGTH &&
    COMPONENT_KEY.test(value)
    ? value
    : undefined;
}

function fallbackLink(value: unknown): ToolResultDisplayFallback | undefined {
  if (!isRecord(value)) return undefined;
  const { label, url } = value;
  if (
    typeof label !== "string" ||
    label.trim().length === 0 ||
    label.length > TOOL_RESULT_DISPLAY_FALLBACK_LABEL_MAX_LENGTH ||
    CONTROL_CHARACTERS.test(label)
  ) {
    return undefined;
  }
  if (
    typeof url !== "string" ||
    url.length > TOOL_RESULT_DISPLAY_FALLBACK_URL_MAX_LENGTH ||
    !HTTP_URL.test(url)
  ) {
    return undefined;
  }
  return { label, url };
}

/**
 * Read a display block itself (the value under {@link TOOL_RESULT_DISPLAY_META_KEY}).
 * `null` when there is no block.
 */
export function parseToolResultDisplay(value: unknown): ToolResultDisplayRead | null {
  if (value === undefined) return null;
  const block = isRecord(value) ? value : null;
  const component = componentKey(block?.component);
  const fallback = block && block.fallback !== undefined ? fallbackLink(block.fallback) : undefined;
  const fallbackValid = block?.fallback === undefined || fallback !== undefined;
  const refused = (
    reason: ToolResultDisplayRefusalReason,
    propsBytes?: number,
  ): ToolResultDisplayRead => ({
    kind: "refused",
    refusal: {
      reason,
      ...(component ? { component } : {}),
      ...(fallback ? { fallback } : {}),
      ...(propsBytes !== undefined ? { propsBytes } : {}),
    },
  });
  if (!block || !component || !fallbackValid || !isPlainObject(block.props)) {
    return refused("invalid");
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(block.props);
  } catch {
    return refused("invalid");
  }
  if (typeof json !== "string") return refused("invalid");
  const propsBytes = utf8ByteLength(json);
  if (propsBytes > TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES) {
    return refused("props_too_large", propsBytes);
  }
  return {
    kind: "display",
    display: {
      component,
      // A JSON copy: plain data only, detached from the tool's own object.
      props: JSON.parse(json) as Record<string, unknown>,
      ...(fallback ? { fallback } : {}),
    },
  };
}

/** Read the display block a tool result carries in its `_meta`, if any. */
export function readToolResultDisplay(output: unknown): ToolResultDisplayRead | null {
  if (!isRecord(output) || !isRecord(output._meta)) return null;
  if (!Object.hasOwn(output._meta, TOOL_RESULT_DISPLAY_META_KEY)) return null;
  return parseToolResultDisplay(output._meta[TOOL_RESULT_DISPLAY_META_KEY]);
}

/**
 * The tool result without its display block. Returns the same value when
 * there is none, so results without the block are untouched; an `_meta` left
 * empty by the removal is dropped.
 */
export function withoutToolResultDisplay<T>(value: T): T {
  if (!isRecord(value) || !isRecord(value._meta)) return value;
  if (!Object.hasOwn(value._meta, TOOL_RESULT_DISPLAY_META_KEY)) return value;
  const { [TOOL_RESULT_DISPLAY_META_KEY]: _display, ...meta } = value._meta;
  const { _meta: _previous, ...rest } = value;
  return (Object.keys(meta).length > 0 ? { ...rest, _meta: meta } : rest) as T;
}

/**
 * The `agent.toolCall.display` payload for one tool call's output, or `null`
 * when the output carries no display block. A block that fails validation
 * (malformed, or props over {@link TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES}) still
 * yields a payload, with the refusal, so readers say what could not be shown.
 */
export function toolCallDisplayEventPayload(
  callId: unknown,
  output: unknown,
): ToolCallDisplayEventPayload | null {
  if (typeof callId !== "string" || callId.length === 0) return null;
  const read = readToolResultDisplay(output);
  if (!read) return null;
  return read.kind === "display"
    ? { id: callId, display: read.display }
    : { id: callId, refused: read.refusal };
}

/** Validate a stored `agent.toolCall.display` payload on the reading side. */
export function parseToolCallDisplayEventPayload(
  payload: unknown,
): ToolCallDisplayEventPayload | null {
  if (!isRecord(payload) || typeof payload.id !== "string" || payload.id.length === 0) {
    return null;
  }
  if (Object.hasOwn(payload, "display")) {
    const read = parseToolResultDisplay(payload.display);
    if (!read) return null;
    return read.kind === "display"
      ? { id: payload.id, display: read.display }
      : { id: payload.id, refused: read.refusal };
  }
  if (isRecord(payload.refused)) {
    const reason = payload.refused.reason;
    const component = componentKey(payload.refused.component);
    const fallback = fallbackLink(payload.refused.fallback);
    const propsBytes = payload.refused.propsBytes;
    return {
      id: payload.id,
      refused: {
        reason: reason === "props_too_large" ? "props_too_large" : "invalid",
        ...(component ? { component } : {}),
        ...(fallback ? { fallback } : {}),
        ...(typeof propsBytes === "number" && Number.isFinite(propsBytes) ? { propsBytes } : {}),
      },
    };
  }
  return null;
}

/**
 * A session event as an agent reads it (another session's history, the
 * Codemode SDK's event reads): tool outputs lose their display block and a
 * display event keeps only its call id. Display data is for people reading
 * the chat, never for a model. Events without display data are returned
 * unchanged (same reference).
 */
export function sessionEventWithoutToolResultDisplay<T extends { type: string; payload: unknown }>(
  event: T,
): T {
  if (event.type === TOOL_CALL_DISPLAY_EVENT_TYPE) {
    const id = isRecord(event.payload) ? event.payload.id : undefined;
    return { ...event, payload: typeof id === "string" ? { id } : {} };
  }
  if (event.type !== "agent.toolCall.output" || !isRecord(event.payload)) return event;
  if (!Object.hasOwn(event.payload, "output")) return event;
  const output = withoutToolResultDisplay(event.payload.output);
  return output === event.payload.output
    ? event
    : { ...event, payload: { ...event.payload, output } };
}
