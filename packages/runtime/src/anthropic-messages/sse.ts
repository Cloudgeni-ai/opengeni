import { AnthropicStreamInterruptedError } from "./errors";
import { type Json, object } from "./values";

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
                new AnthropicStreamInterruptedError("Claude stream timed out waiting for data"),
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
          if (data.length) yield object(JSON.parse(data.join("\n")));
          data = [];
        } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (chunk.done) break;
    }
  } finally {
    // A terminal rejection must not wait on untrusted transport cleanup.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
