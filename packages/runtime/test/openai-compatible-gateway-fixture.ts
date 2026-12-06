// An OpenAI-compatible gateway stub for model-provider tests: Chat Completions
// and Responses, streamed. A model request asks for the `lookup_order` tool;
// one that carries the tool's result gets the final answer.

export type GatewayRequest = {
  path: string;
  authorization: string | null;
  team: string | null;
  body: any;
};

export type Gateway = {
  port: number;
  /** The stub's address on loopback. */
  baseUrl: string;
  requests: GatewayRequest[];
  stop: () => void;
};

export function sse(events: unknown[], done = false): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** One assistant turn of a streamed Chat Completions response. */
export function chatStream(body: any, first: boolean): Response {
  const chunk = (delta: object, finishReason: string | null = null) => ({
    id: first ? "chatcmpl-tool" : "chatcmpl-answer",
    object: "chat.completion.chunk",
    created: 0,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  return sse(
    first
      ? [
          chunk({
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_lookup_1",
                type: "function",
                function: { name: "lookup_order", arguments: "" },
              },
            ],
          }),
          chunk({
            tool_calls: [{ index: 0, function: { arguments: '{"orderId":' } }],
          }),
          chunk({
            tool_calls: [{ index: 0, function: { arguments: '"A-17"}' } }],
          }),
          chunk({}, "tool_calls"),
        ]
      : [
          chunk({ role: "assistant", content: "Order A-17 " }),
          chunk({ content: "has shipped." }),
          chunk({}, "stop"),
        ],
    true,
  );
}

/** One assistant turn of a streamed Responses response. */
export function responsesStream(body: any, first: boolean): Response {
  const response = (status: string, output: unknown[]) => ({
    id: first ? "resp_tool" : "resp_answer",
    object: "response",
    created_at: 0,
    status,
    model: body.model,
    output,
    ...(status === "completed"
      ? { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
      : {}),
  });
  const call = {
    type: "function_call",
    id: "fc_lookup_1",
    call_id: "call_lookup_1",
    name: "lookup_order",
    arguments: '{"orderId":"A-17"}',
    status: "completed",
  };
  const message = {
    type: "message",
    id: "msg_answer_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Order A-17 has shipped.", annotations: [] }],
  };
  const item = first ? call : message;
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: response("in_progress", []) },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: first
        ? { ...call, arguments: "", status: "in_progress" }
        : { ...message, content: [], status: "in_progress" },
    },
    ...(first
      ? [
          {
            type: "response.function_call_arguments.delta",
            item_id: call.id,
            output_index: 0,
            delta: call.arguments,
          },
          {
            type: "response.function_call_arguments.done",
            item_id: call.id,
            output_index: 0,
            arguments: call.arguments,
          },
        ]
      : [
          {
            type: "response.content_part.added",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            delta: "Order A-17 has shipped.",
          },
          {
            type: "response.output_text.done",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            text: "Order A-17 has shipped.",
          },
          {
            type: "response.content_part.done",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            part: message.content[0],
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: response("completed", [item]) },
  ];
  return sse(events.map((event, index) => ({ ...event, sequence_number: index })));
}

/** Whether a model request already carries the `lookup_order` result. */
function carriesToolResult(body: any): boolean {
  return (
    (Array.isArray(body?.messages) &&
      body.messages.some((message: any) => message?.role === "tool")) ||
    (Array.isArray(body?.input) &&
      body.input.some((item: any) => item?.type === "function_call_output"))
  );
}

/**
 * Start the stub, on loopback unless `hostname` says otherwise. `respond`
 * replaces the default behaviour for the requests it answers.
 */
export function startGateway(
  respond?: (request: GatewayRequest) => Response | undefined,
  hostname = "127.0.0.1",
): Gateway {
  const requests: GatewayRequest[] = [];
  const server = Bun.serve({
    hostname,
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const recorded: GatewayRequest = {
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        team: request.headers.get("x-gateway-team"),
        body: await request.json().catch(() => null),
      };
      requests.push(recorded);
      const custom = respond?.(recorded);
      if (custom) return custom;
      const first = !carriesToolResult(recorded.body);
      if (recorded.path === "/v1/chat/completions") return chatStream(recorded.body, first);
      if (recorded.path === "/v1/responses") return responsesStream(recorded.body, first);
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    },
  });
  return {
    port: server.port!,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  };
}
