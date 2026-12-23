type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Shorter texts are not worth a stream. */
const LARGE_TEXT_UNITS = 64 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * `base`, without holding a large text body while the response is read.
 *
 * Bun's fetch keeps a text body in native memory until the response ends. A
 * model request is as large as the chat and its answer streams for minutes, so
 * that is one more copy of the chat per running turn. A stream is let go as it
 * is sent. With its length set, the request is the same bytes on the wire.
 *
 * Fetch refuses to follow a redirect with a streamed body. The text is still
 * here then, so a redirected request is sent again as text.
 */
export function withoutHeldText(base: Fetch): Fetch {
  if (!process.versions.bun) return base;
  return async (input, init) => {
    const text = init?.body;
    if (typeof text !== "string" || text.length < LARGE_TEXT_UNITS) return await base(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set("content-length", String(Buffer.byteLength(text)));
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
    const streamed: RequestInit & { duplex: "half" } = {
      ...init,
      headers,
      body: textStream(text),
      redirect: redirect === "follow" ? "manual" : redirect,
      duplex: "half",
    };
    const response = await base(input, streamed);
    if (redirect !== "follow" || !REDIRECTS.has(response.status)) return response;
    if (!response.headers.has("location")) return response;
    await response.body?.cancel().catch(() => undefined);
    return await base(input, init);
  };
}

function textStream(source: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let text = source;
  let start = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        let end = Math.min(text.length, start + LARGE_TEXT_UNITS);
        // Keep a surrogate pair whole: its halves can't be encoded apart.
        if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
        controller.enqueue(encoder.encode(text.slice(start, end)));
        start = end;
        if (start < text.length) return;
        controller.close();
        text = "";
      },
      cancel() {
        text = "";
      },
    },
    { highWaterMark: 0 },
  );
}
