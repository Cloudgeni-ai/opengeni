type ClaudeMessage = Record<string, unknown> & { content: unknown[] };

/** The stream events in which Claude sends one finished message. */
export function claudeMessageEvents(message: ClaudeMessage): Array<Record<string, unknown>> {
  return [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    ...message.content.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: message.usage },
    { type: "message_stop" },
  ];
}

export const claudeSseFrame = (event: Record<string, unknown>) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** One finished Claude message as a streamed response. */
export function claudeMessageStream(message: ClaudeMessage): Response {
  return new Response(claudeMessageEvents(message).map(claudeSseFrame).join(""), {
    headers: { "content-type": "text/event-stream", "request-id": "req_stream" },
  });
}
