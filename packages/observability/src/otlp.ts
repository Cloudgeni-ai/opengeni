import type { SpanKind } from "./trace-context";
import { type Attributes, cleanAttributes } from "./values";

/** Spans buffered before one OTLP request; bounded well under the collector's request body cap. */
export const SPAN_BATCH_MAX_SPANS = 256;

/** OTLP SpanKind numbers (opentelemetry-proto trace.proto). */
export const OTLP_SPAN_KIND: Record<SpanKind, number> = { internal: 1, server: 2, client: 3 };

/** Longest a span waits in the batch before export. */
export const SPAN_BATCH_WINDOW_MS = 250;

export function otlpAttributes(
  attributes: Attributes,
): Array<{ key: string; value: Record<string, string | number | boolean> }> {
  return Object.entries(cleanAttributes(attributes)).map(([key, value]) => ({
    key,
    value: otlpValue(value),
  }));
}

function otlpValue(
  value: string | number | boolean | null,
): Record<string, string | number | boolean> {
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  return { stringValue: value === null ? "" : boundedOtlpString(value) };
}

export function boundedOtlpString(value: string): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= 512) return value;
  return `${new TextDecoder().decode(bytes.slice(0, 509))}…`;
}

export function millisToNanos(ms: number): string {
  return String(BigInt(Math.round(ms)) * 1_000_000n);
}

export function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function parseHeaders(value: string): Record<string, string> {
  if (!value.trim()) {
    return {};
  }
  const entries: Array<[string, string]> = value
    .split(",")
    .map((pair): [string, string] => {
      const separator = pair.indexOf("=");
      if (separator === -1) {
        return [pair.trim(), ""];
      }
      return [pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()];
    })
    .filter(([key]) => key.length > 0);
  return Object.fromEntries(entries);
}
