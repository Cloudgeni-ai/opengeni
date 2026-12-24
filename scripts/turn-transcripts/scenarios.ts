/**
 * Scripted chats for `scripts/verify-turn-transcripts.ts`. A scenario says what
 * the provider answers, what the tools do and what the person does; it imports
 * nothing from the product, so the same script drives any source tree.
 */
import { crc32, deflateSync } from "node:zlib";

export type ScriptedCall = {
  id: string;
  name: string;
  /** A string is sent as it is, so a call can carry arguments that don't parse. */
  args?: unknown;
  /** A Responses `tool_search_call`, which the provider sends as its own item type. */
  toolSearch?: true;
  /** What the model writes after this call, in the formats that keep an order. */
  then?: string;
};

export type Reply = {
  /** The request gets no answer: this HTTP status instead, or the connection breaks. */
  refusedWith?: 429 | 529 | "no connection";
  reasoning?: string;
  /** Claude only: the reasoning is a note for the person, which its signature says. */
  progressUpdate?: true;
  /** Streamed in the given pieces. */
  text?: string[];
  calls?: ScriptedCall[];
  /** Input tokens the provider reports; large values bring on compaction. */
  inputTokens?: number;
  /** The provider says nothing about the tokens it used. */
  withoutUsage?: true;
  /**
   * How the response ends. `length`: the output limit. `failed`: the provider
   * reports a failure. `cut-off`: the stream ends without a final event. `broken`:
   * the connection drops at that point instead.
   * `hang`: nothing more is sent until the request is aborted. `reset`: the
   * connection breaks after the headers, before anything of the answer arrives.
   */
  end?: "completed" | "length" | "failed" | "cut-off" | "broken" | "hang" | "reset";
  /** Runs after the content is sent and before the response ends. */
  whileStreaming?: () => Promise<void>;
};

export type ToolRun = { callId: string; args: unknown };
export type ScriptedTool = {
  run: (call: ToolRun) => unknown;
  /** Only one such call runs at a time, in the order the model asked. */
  exclusive?: true;
  needsApproval?: true;
  /** The tool's error ends the turn instead of becoming a result. */
  fatal?: true;
  /** Runs when the agent collects its tools, just before each model request. */
  whenOffered?: () => Promise<void>;
};

export type Chat = {
  /** Runs one turn attempt to its end. */
  turn: (trigger?: { kind: "approval"; triggerEventId: string }) => Promise<void>;
  /** `add_or_send` adds the message to the running turn. */
  send: (text: string, delivery?: "send" | "steer" | "add_or_send") => Promise<void>;
  /** Answers a waiting approval and runs the turn that continues from it. */
  decide: (
    callId: string,
    decision: "approve" | "reject",
    /** `content` answers a question the call asked, in the round it asked it. */
    answered?: { message?: string; content?: Record<string, unknown>; elicitationRound?: number },
  ) => Promise<void>;
  /** Answers the question the agent asked, and runs the turn that continues from it. */
  answer: (response: unknown) => Promise<void>;
  /** The person presses Stop, and the session workflow cancels the running attempt. */
  stop: () => Promise<void>;
  /** The worker that runs the attempt is gone, and the session workflow takes the turn back. */
  loseWorker: () => Promise<void>;
  requestCompaction: () => Promise<void>;
  /** Waits until the chat has stored this many events of a kind. */
  stored: (type: string, count?: number) => Promise<void>;
};

export type Api = "responses" | "chat" | "anthropic-messages";
export type Scenario = {
  name: string;
  apis: readonly Api[];
  /** Tools a first-party server offers, which the agent has to search for. */
  searchable?: Record<string, (args: unknown) => string>;
  contextWindowTokens?: number;
  maxModelCalls?: number;
  script: (
    chat: Chat,
    api: Api,
  ) => {
    replies: Reply[];
    tools?: Record<string, ScriptedTool>;
    /** One turn when absent. */
    play?: () => Promise<void>;
  };
};

const every = ["responses", "chat", "anthropic-messages"] as const;
const gate = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
};
const delta = "agent.message.delta";
const stopMidway = (chat: Chat) => async () => {
  await chat.stored(delta);
  await chat.stop();
};
const done: Reply = { text: ["All ", "done."] };
/** Enough output for a summary to be shorter than what it replaces. */
const longStep: ScriptedTool = {
  run: ({ callId }) => `${callId}: ${"a long result. ".repeat(4_000)}`,
};
const step: ScriptedTool = { run: ({ callId }) => `${callId} done` };
const colour = {
  id: "colour",
  kind: "single_select",
  prompt: "Which colour?",
  options: ["blue", "red"].map((id) => ({ id, label: id })),
};

/** A plain grey PNG, large enough in either direction to be made smaller for a model. */
function greyPng(width: number, height: number): string {
  const chunk = (type: string, data: Uint8Array) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    const [length, checksum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(content));
    return Buffer.concat([length, content, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8); // bits per pixel, grey without alpha
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 128)]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export const SCENARIOS: readonly Scenario[] = [
  {
    name: "answer in several pieces",
    apis: every,
    script: () => ({
      replies: [{ reasoning: "Thinking it over.", text: ["Hello ", "there, ", "friend."] }],
    }),
  },
  {
    name: "several steps and a second message",
    apis: every,
    script: (chat) => ({
      replies: [
        { reasoning: "First.", text: ["Starting."], calls: [{ id: "c1", name: "step" }] },
        {
          reasoning: "Second.",
          calls: [{ id: "c2", name: "step", args: { deep: { x: [1, "é"] } } }],
        },
        done,
        { text: ["Second answer."] },
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.send("And then?");
        await chat.turn();
      },
    }),
  },
  {
    name: "a provider that doesn't report usage",
    apis: every,
    script: () => ({
      replies: [
        { calls: [{ id: "c1", name: "step" }], withoutUsage: true },
        { ...done, withoutUsage: true },
      ],
      tools: { step },
    }),
  },
  {
    name: "parallel calls that finish in reverse order",
    apis: every,
    script: () => {
      const first = gate();
      const second = gate();
      return {
        replies: [
          { calls: ["c1", "c2", "c3"].map((id) => ({ id, name: "step", args: { id } })) },
          done,
        ],
        tools: {
          step: {
            run: async ({ callId }) => {
              if (callId === "c1") await first.opened;
              if (callId === "c2") await second.opened;
              // Give the runner time to take the finished call before the next one ends.
              await Bun.sleep(100);
              if (callId === "c3") second.open();
              if (callId === "c2") first.open();
              return `${callId} done`;
            },
          },
        },
      };
    },
  },
  {
    name: "exclusive calls among parallel ones",
    apis: every,
    script: () => {
      let running = 0;
      const order: string[] = [];
      return {
        replies: [
          {
            calls: [
              { id: "c1", name: "step" },
              { id: "c2", name: "alone" },
              { id: "c3", name: "alone" },
            ],
          },
          done,
        ],
        tools: {
          step,
          alone: {
            exclusive: true,
            run: async ({ callId }) => {
              running += 1;
              order.push(callId);
              const together = running;
              await Bun.sleep(50);
              running -= 1;
              return `${callId}: ${together} running, order ${order.join(",")}`;
            },
          },
        },
      };
    },
  },
  {
    name: "tool results of every kind",
    apis: every,
    script: () => ({
      replies: [
        {
          calls: [
            { id: "text", name: "result" },
            { id: "object", name: "result" },
            { id: "empty", name: "result" },
            { id: "error", name: "result" },
            { id: "image", name: "result" },
          ],
        },
        done,
      ],
      tools: {
        result: {
          // One at a time, so the stored order is the asked order.
          exclusive: true,
          run: ({ callId }) => {
            if (callId === "empty") return "";
            if (callId === "text") return "plain — text";
            if (callId === "object") return { b: 1, a: [true, null, "x"] };
            if (callId === "error") throw new Error("the tool failed");
            if (callId === "image")
              return {
                type: "image",
                image: {
                  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
                  mediaType: "image/png",
                },
              };
            throw new Error(`unexpected call ${callId}`);
          },
        },
      },
    }),
  },
  {
    name: "a call to an unknown tool",
    apis: every,
    script: () => ({
      replies: [
        {
          calls: [
            { id: "c1", name: "step" },
            { id: "c2", name: "no_such_tool", args: { a: 1 } },
          ],
        },
        done,
      ],
      tools: { step },
    }),
  },
  {
    name: "arguments that don't parse",
    apis: every,
    script: (_chat, api) => ({
      replies: [
        { calls: [{ id: "c1", name: "step", args: '{"a": ' }] },
        // A Claude response is read as a whole, so its turn ends there.
        ...(api === "anthropic-messages" ? [] : [done]),
      ],
      tools: { step },
    }),
  },
  {
    name: "a call that ends the turn beside a finished one",
    apis: every,
    script: (chat) => {
      let failed = false;
      return {
        replies: [
          {
            calls: [
              { id: "c1", name: "step" },
              { id: "c2", name: "breaks" },
            ],
          },
          done,
        ],
        tools: {
          step,
          breaks: {
            exclusive: true,
            fatal: true,
            run: async () => {
              // The runner has taken the other call's result by now.
              await Bun.sleep(200);
              if (failed) return "worked this time";
              failed = true;
              throw new Error("the tool host went away");
            },
          },
        },
        play: async () => {
          await chat.turn();
          await chat.send("Go on.");
          await chat.turn();
        },
      };
    },
  },
  {
    name: "approval, approved",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          reasoning: "This needs a yes.",
          calls: [
            { id: "c1", name: "step" },
            { id: "c2", name: "asks", args: { what: "send" } },
          ],
        },
        done,
      ],
      tools: { step, asks: { needsApproval: true, run: ({ args }) => ({ sent: args }) } },
      play: async () => {
        await chat.turn();
        await chat.decide("c2", "approve");
      },
    }),
  },
  {
    name: "two approvals, one refused",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          calls: [
            { id: "c1", name: "asks" },
            { id: "c2", name: "asks" },
          ],
        },
        done,
      ],
      tools: { asks: { needsApproval: true, run: ({ callId }) => `${callId} sent` } },
      play: async () => {
        await chat.turn();
        await chat.decide("c1", "approve");
        await chat.decide("c2", "reject", { message: "Not this one." });
      },
    }),
  },
  {
    name: "a call that asks while it runs",
    apis: every,
    script: (chat) => {
      let asked = false;
      return {
        replies: [
          {
            calls: [
              { id: "c1", name: "step" },
              { id: "c2", name: "asks_midway" },
            ],
          },
          done,
        ],
        tools: {
          step,
          asks_midway: {
            run: () => {
              if (asked) return "answered";
              asked = true;
              return {
                [Symbol.for("opengeni.toolCall.awaitsApproval")]: {
                  server: "Files",
                  round: 1,
                  requests: [
                    {
                      id: "ok",
                      message: "Overwrite the file?",
                      requestedSchema: {
                        type: "object",
                        properties: { keepACopy: { type: "boolean" } },
                      },
                    },
                  ],
                  requestState: "state-1",
                },
              };
            },
          },
        },
        play: async () => {
          await chat.turn();
          await chat.decide("c2", "approve", {
            content: { ok: { keepACopy: true } },
            elicitationRound: 1,
          });
        },
      };
    },
  },
  {
    name: "a question to the person",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          reasoning: "I can't decide this.",
          calls: [
            { id: "c1", name: "step" },
            { id: "c2", name: "request_human_input", args: { questions: [colour] } },
          ],
        },
        { calls: [{ id: "c3", name: "step" }] },
        done,
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.answer({
          outcome: "answered",
          answers: [{ questionId: "colour", values: ["blue"] }],
        });
      },
    }),
  },
  {
    name: "stopped while the answer streams",
    apis: every,
    script: (chat) => ({
      replies: [
        { calls: [{ id: "c1", name: "step" }] },
        { text: ["Half an ans"], end: "hang", whileStreaming: stopMidway(chat) },
        { text: ["Picking up."] },
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.send("What is the status?");
        await chat.turn();
      },
    }),
  },
  {
    name: "stopped while two calls run",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          calls: [
            { id: "c1", name: "step" },
            { id: "c2", name: "stops" },
          ],
        },
        { text: ["Picking up."] },
      ],
      tools: {
        step,
        stops: {
          exclusive: true,
          run: async () => {
            await Bun.sleep(200);
            await chat.stop();
            return "too late";
          },
        },
      },
      play: async () => {
        await chat.turn();
        await chat.send("What is the status?");
        await chat.turn();
      },
    }),
  },
  ...(["stop", "loseWorker"] as const).flatMap((end): Scenario[] => {
    const cut = (chat: Chat): ScriptedTool => ({
      run: async () => {
        // The other call of the reply has finished by now.
        await Bun.sleep(200);
        await chat[end]();
        return "too late";
      },
    });
    const play = (chat: Chat) => async () => {
      await chat.turn();
      if (end === "stop") await chat.send("What is the status?");
      await chat.turn();
    };
    const after = end === "stop" ? "stopped" : "worker lost";
    return [
      {
        name: `${after} while the call of a written reply runs`,
        apis: every,
        script: (chat) => ({
          replies: [
            {
              reasoning: "The log says why.",
              text: ["The disk ", "is full."],
              calls: [{ id: "c1", name: "cut" }],
            },
            { text: ["Picking up."] },
          ],
          tools: { cut: cut(chat) },
          play: play(chat),
        }),
      },
      {
        name: `${after} while one of a written reply's calls runs`,
        apis: every,
        script: (chat) => ({
          replies: [
            { text: ["Looking."], calls: [{ id: "c0", name: "quick" }] },
            {
              reasoning: "Two places to look.",
              text: ["I look in both."],
              calls: [
                { id: "c1", name: "cut", then: "And in the other." },
                { id: "c2", name: "step", then: "That is all." },
              ],
            },
            { text: ["Picking up."] },
          ],
          tools: { step, quick: { run: () => "quick done" }, cut: cut(chat) },
          play: play(chat),
        }),
      },
      {
        // The search's result is read before the rest of the reply.
        name: `${after} while a call beside a tool search runs`,
        apis: every,
        searchable: { file_a_report: () => "report filed" },
        script: (chat, api) => ({
          replies: [
            {
              text: ["Is there a tool for it?"],
              calls: [
                {
                  id: "s1",
                  name: "tool_search",
                  args: { query: "file a report" },
                  ...(api === "responses" ? { toolSearch: true as const } : {}),
                },
                { id: "c1", name: "step", then: "One more look." },
                { id: "c2", name: "cut", then: "That is all." },
              ],
            },
            { text: ["Picking up."] },
          ],
          tools: { step, cut: cut(chat) },
          play: play(chat),
        }),
      },
    ];
  }),
  {
    name: "stopped while a written reply's call waits for approval",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          reasoning: "This needs a yes.",
          calls: [
            { id: "c1", name: "step" },
            { id: "c2", name: "guarded", then: "Then I can go on." },
          ],
        },
        { text: ["Picking up."] },
      ],
      tools: { step, guarded: { ...step, needsApproval: true } },
      play: async () => {
        await chat.turn();
        await chat.send("What is the status?", "steer");
        await chat.turn();
      },
    }),
  },
  {
    name: "a steer read at the next model step",
    apis: every,
    script: (chat) => {
      let steered = false;
      return {
        replies: [{ calls: [{ id: "c1", name: "steers" }] }, { text: ["Status: fine."] }],
        tools: {
          steers: {
            run: async () => {
              if (!steered) await chat.send("What is the status?", "steer");
              steered = true;
              return "step done";
            },
          },
        },
        play: async () => {
          await chat.turn();
          await chat.turn();
        },
      };
    },
  },
  {
    name: "a steer while the answer streams",
    apis: every,
    script: (chat) => ({
      replies: [
        { calls: [{ id: "c1", name: "step" }] },
        {
          reasoning: "Nearly there.",
          text: ["Half an ans"],
          end: "hang",
          whileStreaming: async () => {
            await chat.stored(delta);
            await chat.send("What is the status?", "steer");
          },
        },
        { text: ["Status: fine."] },
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.turn();
      },
    }),
  },
  {
    name: "a message added while the answer streams",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          text: ["Let me look."],
          calls: [{ id: "c1", name: "step" }],
          whileStreaming: async () => {
            await chat.stored(delta);
            await chat.send("Look at the second one too.", "add_or_send");
          },
        },
        done,
      ],
      tools: { step },
    }),
  },
  ...(["steer", "add_or_send"] as const).map((delivery): Scenario => ({
    name: `a message (${delivery}) between the last result and the next request`,
    apis: every,
    script: (chat) => {
      let state: "before" | "ran" | "sent" = "before";
      return {
        replies: [
          {
            calls: [
              { id: "c1", name: "step" },
              { id: "c2", name: "step" },
            ],
          },
          { text: ["Status: fine."] },
        ],
        tools: {
          step: {
            // One at a time, so the stored order is the asked order.
            exclusive: true,
            run: (call) => {
              state = "ran";
              return step.run(call);
            },
            whenOffered: async () => {
              if (state !== "ran") return;
              state = "sent";
              await chat.stored("agent.toolCall.output", 2);
              await chat.send("What is the status?", delivery);
            },
          },
        },
        play: async () => {
          await chat.turn();
          if (delivery === "steer") await chat.turn();
        },
      };
    },
  })),
  ...([429, 529, "no connection"] as const).map((refusedWith): Scenario => ({
    name: `a provider that refuses a request once (${refusedWith})`,
    apis: every,
    script: (chat) => ({
      replies: [
        { reasoning: "First.", calls: [{ id: "c1", name: "step" }] },
        { refusedWith },
        { calls: [{ id: "c2", name: "step" }] },
        done,
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.turn();
      },
    }),
  })),
  ...(
    [
      ["a connection that breaks before the first token", "reset"],
      ["a stream that ends before the first token", "cut-off"],
    ] as const
  ).map(([name, end]): Scenario => ({
    name,
    apis: every,
    script: (chat) => ({
      replies: [{ calls: [{ id: "c1", name: "step" }] }, { end }, done],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.turn();
      },
    }),
  })),
  {
    name: "a note for the person between two calls",
    apis: ["anthropic-messages"],
    script: () => ({
      replies: [
        { reasoning: "Planning.", calls: [{ id: "c1", name: "step" }] },
        {
          reasoning: "The first step is done.",
          progressUpdate: true,
          calls: [{ id: "c2", name: "step" }],
        },
        done,
      ],
      tools: { step },
    }),
  },
  {
    name: "a large image from a tool over several steps",
    apis: every,
    script: (chat) => ({
      replies: [
        { calls: [{ id: "c1", name: "look" }] },
        { calls: [{ id: "c2", name: "step" }] },
        { calls: [{ id: "c3", name: "look" }] },
        done,
        { text: ["It was grey."] },
      ],
      tools: {
        step,
        look: {
          run: ({ callId }) => ({
            type: "image",
            image: {
              data: greyPng(callId === "c1" ? 3_000 : 2_400, 1_200),
              mediaType: "image/png",
            },
          }),
        },
      },
      play: async () => {
        await chat.turn();
        await chat.send("What did it look like?");
        await chat.turn();
      },
    }),
  },
  {
    name: "a response that stops at the output limit",
    apis: every,
    script: (chat) => ({
      replies: [
        {
          text: ["This answer is too"],
          end: "length",
          whileStreaming: () => chat.stored(delta),
        },
        done,
      ],
      play: async () => {
        await chat.turn();
        await chat.send("Go on.");
        await chat.turn();
      },
    }),
  },
  {
    name: "a call cut short by the output limit",
    apis: every,
    script: (chat, api) => ({
      replies: [
        { calls: [{ id: "c1", name: "step", args: '{"text": "unfin' }], end: "length" },
        done,
        // The chat wire runs the cut call, so its turn goes on after the error.
        ...(api === "chat" ? [done] : []),
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.send("Go on.");
        await chat.turn();
      },
    }),
  },
  // A proxy often turns a dropped connection into a clean close, so both must
  // look the same to the person and to the model.
  ...(
    [
      ["a stream that ends without a final event", "cut-off"],
      ["a connection that breaks while the answer streams", "broken"],
    ] as const
  ).flatMap(([name, end]): Scenario[] => [
    {
      name,
      apis: every,
      script: (chat) => ({
        replies: [
          { calls: [{ id: "c1", name: "step" }] },
          { text: ["Half an ans"], end, whileStreaming: () => chat.stored(delta) },
          done,
          done,
        ],
        tools: { step },
        play: async () => {
          await chat.turn();
          await chat.turn();
          await chat.send("Go on.");
          await chat.turn();
        },
      }),
    },
    // The pause before the next try ends with the person: no request is made for the old one.
    ...(["stopped", "steered"] as const).map((person): Scenario => ({
      name: `${name}, ${person} before the next try`,
      apis: every,
      script: (chat) => ({
        replies: [
          { calls: [{ id: "c1", name: "step" }] },
          { text: ["Half an ans"], end, whileStreaming: () => chat.stored(delta) },
          { text: ["Status: fine."] },
        ],
        tools: { step },
        play: async () => {
          await chat.turn();
          if (person === "stopped") {
            await chat.stop();
            await chat.turn();
            await chat.send("What is the status?");
          } else await chat.send("What is the status?", "steer");
          await chat.turn();
        },
      }),
    })),
    {
      // The call was written in full, but its answer never finished: it must not run.
      name: `${name}, after a tool call`,
      apis: every,
      script: (chat) => ({
        replies: [{ calls: [{ id: "c1", name: "step" }], end }, done],
        tools: { step },
        play: async () => {
          await chat.turn();
          await chat.turn();
        },
      }),
    },
  ]),
  {
    name: "a response the provider fails",
    apis: ["responses"],
    script: (chat) => ({
      replies: [
        { text: ["Half an ans"], end: "failed", whileStreaming: () => chat.stored(delta) },
        done,
      ],
      play: async () => {
        await chat.turn();
        await chat.send("Go on.");
        await chat.turn();
      },
    }),
  },
  {
    name: "too many model calls",
    apis: every,
    maxModelCalls: 2,
    script: () => ({
      replies: ["c1", "c2"].map((id) => ({ calls: [{ id, name: "step" }] })),
      tools: { step },
    }),
  },
  {
    name: "compaction asked for between turns",
    apis: every,
    script: (chat) => ({
      replies: [
        { reasoning: "First.", calls: [{ id: "c1", name: "step" }] },
        done,
        { text: ["Summary: one step is done."] },
        { text: ["Going on from the summary."] },
      ],
      tools: { step: longStep },
      play: async () => {
        await chat.turn();
        await chat.requestCompaction();
        await chat.send("Continue.");
        await chat.turn();
      },
    }),
  },
  {
    name: "compaction asked for while a call runs",
    apis: every,
    script: (chat) => {
      let asked = false;
      return {
        replies: [
          { reasoning: "First.", calls: [{ id: "c1", name: "step" }] },
          { text: ["Summary: one step is done."] },
          { calls: [{ id: "c2", name: "step" }] },
          done,
        ],
        tools: {
          step: {
            run: async (call) => {
              if (!asked) await chat.requestCompaction();
              asked = true;
              return longStep.run(call);
            },
          },
        },
      };
    },
  },
  {
    name: "compaction at the token limit in the middle of a turn",
    apis: every,
    contextWindowTokens: 200_000,
    script: (chat) => ({
      replies: [
        {
          reasoning: "First.",
          calls: ["c1", "c2", "c3", "c4", "c5"].map((id) => ({ id, name: "step" })),
          inputTokens: 190_000,
        },
        { text: ["Summary: five steps are done."] },
        { calls: [{ id: "c6", name: "step" }] },
        done,
      ],
      tools: {
        step: {
          // One at a time, so the stored order is the asked order.
          exclusive: true,
          run: async (call) => {
            // The turn applies the reported usage right after it stored it.
            await chat.stored("agent.model.usage");
            await Bun.sleep(200);
            return longStep.run(call);
          },
        },
      },
    }),
  },
  {
    name: "tools found by search",
    apis: every,
    searchable: {
      file_a_report: () => "report filed",
      water_the_plants: () => "plants watered",
    },
    script: (chat, api) => {
      const found = "opengeni__file_a_report";
      const search =
        api === "responses"
          ? {
              id: "s1",
              name: "tool_search",
              args: { query: "file a report" },
              toolSearch: true as const,
            }
          : { id: "s1", name: "tool_search", args: { query: "file a report" } };
      const use = (id: string): ScriptedCall =>
        api === "responses"
          ? { id, name: found, args: { title: "Leak" } }
          : { id, name: "tool_invoke", args: { name: found, arguments: { title: "Leak" } } };
      return {
        replies: [
          { calls: [search] },
          { calls: [use("c1"), { id: "c2", name: "step" }] },
          done,
          { calls: [use("c3")] },
          done,
        ],
        tools: { step },
        play: async () => {
          await chat.turn();
          await chat.send("File it once more.");
          await chat.turn();
        },
      };
    },
  },
];
