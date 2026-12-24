import { AnthropicProtocolError, AnthropicStreamInterruptedError } from "./errors";
import { type Json, object } from "./values";

function parsedEvent(data: string[]): Json {
  let value: unknown;
  try {
    value = JSON.parse(data.join("\n"));
  } catch {
    // The parser's own message can quote the provider's text.
    throw new AnthropicProtocolError("Claude sent a stream event that was not valid JSON");
  }
  return object(value);
}

/** UTF-8 and SSE boundaries are independent of network chunks. */
export async function* anthropicSse(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs = 600000,
  signal?: AbortSignal,
): AsyncGenerator<Json> {
  if (signal?.aborted) void body.cancel().catch(() => undefined);
  signal?.throwIfAborted();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    while (true) {
      signal?.throwIfAborted();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        if (signal) {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
      });
      const chunk = await Promise.race([
        reader.read(),
        aborted,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new AnthropicStreamInterruptedError("Claude stream timed out waiting for data", {
                  idleTimeoutMs,
                }),
              ),
            idleTimeoutMs,
          );
        }),
      ]).finally(() => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      });
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") {
          if (data.length) yield parsedEvent(data);
          data = [];
        } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (chunk.done) {
        // The connection can close right after the last event, without the
        // blank line that ends it. A whole event still counts; one cut off
        // midway is a dropped connection, which the caller reports.
        const line = buffer.replace(/\r$/, "");
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (data.length) {
          let last: Json | undefined;
          try {
            last = parsedEvent(data);
          } catch {
            /* Cut off midway. */
          }
          if (last) yield last;
        }
        break;
      }
    }
  } finally {
    // A terminal rejection must not wait on untrusted transport cleanup.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
