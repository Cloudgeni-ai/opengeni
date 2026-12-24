/**
 * Scripted chats for `scripts/verify-turn-transcripts.ts`. A scenario says what
 * the provider answers, what the tools do and what the person does; it imports
 * nothing from the product, so the same script drives any source tree.
 */

export type ScriptedCall = {
  id: string;
  name: string;
  /** A string is sent as it is, so a call can carry arguments that don't parse. */
  args?: unknown;
  /** A Responses `tool_search_call`, which the provider sends as its own item type. */
  toolSearch?: true;
};

export type Reply = {
  reasoning?: string;
  /** Streamed in the given pieces. */
  text?: string[];
  calls?: ScriptedCall[];
  /** Input tokens the provider reports; large values bring on compaction. */
  inputTokens?: number;
  /** The provider says nothing about the tokens it used. */
  withoutUsage?: true;
  /**
   * How the response ends. `length`: the output limit. `failed`: the provider
   * reports a failure. `cut-off`: the stream ends without a final event.
   * `hang`: nothing more is sent until the request is aborted.
   */
  end?: "completed" | "length" | "failed" | "cut-off" | "hang";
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
};

export type Chat = {
  /** Runs one turn attempt to its end. */
  turn: (trigger?: { kind: "approval"; triggerEventId: string }) => Promise<void>;
  send: (text: string, delivery?: "send" | "steer") => Promise<void>;
  /** Answers a waiting approval and runs the turn that continues from it. */
  decide: (callId: string, decision: "approve" | "reject", message?: string) => Promise<void>;
  /** The person presses Stop, and the session workflow cancels the running attempt. */
  stop: () => Promise<void>;
  requestCompaction: () => Promise<void>;
  /** Waits until the chat has stored this many events of a kind. */
  stored: (type: string, count?: number) => Promise<void>;
};

export type Api = "responses" | "chat";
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

const both = ["responses", "chat"] as const;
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

export const SCENARIOS: readonly Scenario[] = [
  {
    name: "answer in several pieces",
    apis: both,
    script: () => ({
      replies: [{ reasoning: "Thinking it over.", text: ["Hello ", "there, ", "friend."] }],
    }),
  },
  {
    name: "several steps and a second message",
    apis: both,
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
    apis: both,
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
    apis: both,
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
    apis: both,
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
    apis: both,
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
    apis: both,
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
    apis: both,
    script: () => ({
      replies: [{ calls: [{ id: "c1", name: "step", args: '{"a": ' }] }, done],
      tools: { step },
    }),
  },
  {
    name: "a call that ends the turn beside a finished one",
    apis: both,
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
    apis: both,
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
    apis: both,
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
        await chat.decide("c2", "reject", "Not this one.");
      },
    }),
  },
  {
    name: "a call that asks while it runs",
    apis: both,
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
                      key: "ok",
                      message: "Overwrite the file?",
                      requestedSchema: { type: "object", properties: {} },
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
          await chat.decide("c2", "approve");
        },
      };
    },
  },
  {
    name: "stopped while the answer streams",
    apis: both,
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
    apis: both,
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
  {
    name: "a steer read at the next model step",
    apis: both,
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
    name: "a response that stops at the output limit",
    apis: both,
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
    apis: both,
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
  {
    name: "a stream that ends without a final event",
    apis: both,
    script: (chat) => ({
      replies: [
        { calls: [{ id: "c1", name: "step" }] },
        { text: ["Half an ans"], end: "cut-off", whileStreaming: () => chat.stored(delta) },
        done,
      ],
      tools: { step },
      play: async () => {
        await chat.turn();
        await chat.send("Go on.");
        await chat.turn();
      },
    }),
  },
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
    apis: both,
    maxModelCalls: 2,
    script: () => ({
      replies: ["c1", "c2"].map((id) => ({ calls: [{ id, name: "step" }] })),
      tools: { step },
    }),
  },
  {
    name: "compaction asked for between turns",
    apis: both,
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
    apis: both,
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
    apis: both,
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
    apis: both,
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
