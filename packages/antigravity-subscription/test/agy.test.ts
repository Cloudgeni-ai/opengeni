import { expect, test } from "bun:test";
import {
  antigravityConversationIds,
  antigravityHeaders,
  antigravityLabels,
  antigravityRequestId,
  antigravityStepFacts,
  antigravityThinkingLevel,
  antigravityUserAgent,
  isAntigravityClientIdentity,
} from "../src/agy";
import { geminiSchema } from "../src/schema";

const identity = { version: "1.2.3", build: "1000000001" };
const user = (text: string) => ({ role: "user" as const, parts: [{ text }] });
const model = (text: string) => ({ role: "model" as const, parts: [{ text }] });
const call = {
  role: "model" as const,
  parts: [{ functionCall: { id: "c", name: "t", args: {} } }],
};
const reply = {
  role: "model" as const,
  parts: [{ functionResponse: { id: "c", name: "t", response: { output: "o" } } }],
};

test("the User-Agent and headers have the CLI's format and order", () => {
  expect(antigravityUserAgent(identity)).toMatch(
    /^antigravity\/cli\/1\.2\.3 \(aidev_client; os_type=[a-z]+; arch=[a-z0-9]+; cl=1000000001; auth_method=consumer\)$/u,
  );
  expect(antigravityUserAgent(identity, false)).not.toContain("auth_method");
  expect(Object.keys(antigravityHeaders(identity, "t", { json: true, gzip: true }))).toEqual([
    "User-Agent",
    "Authorization",
    "Content-Encoding",
    "Content-Type",
    "X-Aicode-Account-Track",
  ]);
  expect(isAntigravityClientIdentity(identity)).toBe(true);
  expect(isAntigravityClientIdentity({ version: "latest", build: "1" })).toBe(false);
});

test("conversation ids are stable per seed, distinct between seeds and shaped like the CLI's", () => {
  const a = antigravityConversationIds("session-a");
  expect(antigravityConversationIds("session-a")).toEqual(a);
  expect(antigravityConversationIds("session-b").cascadeId).not.toBe(a.cascadeId);
  expect(a.cascadeId).not.toBe(a.trajectoryId);
  expect(a.cascadeId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(a.sessionId).toMatch(/^-?[1-9]\d{0,18}$/u);
  expect(BigInt.asIntN(64, BigInt(a.sessionId))).toBe(BigInt(a.sessionId));
});

test("the request id numbers the step after the last one", () => {
  const ids = antigravityConversationIds("s");
  expect(antigravityRequestId(ids, [user("a")], 1_700_000_000_000)).toBe(
    `agent/${ids.cascadeId}/1700000000000/${ids.trajectoryId}/1`,
  );
  expect(antigravityRequestId(ids, [user("a"), call, reply], 5).endsWith("/3")).toBe(true);
});

test("labels follow the step graph: edges from the second user turn, sorted keys", () => {
  const ids = antigravityConversationIds("s");
  const first = antigravityLabels(ids, [user("a")], "MODEL_PLACEHOLDER_M1");
  expect(Object.keys(first)).toEqual([
    "cascade_id",
    "last_step_index",
    "model_enum",
    "request_id",
    "root_cascade_id",
    "trajectory_id",
    "trajectory_source",
    "used_claude",
    "used_claude_conservative",
    "used_non_gemini_model",
  ]);
  expect(first).toMatchObject({
    last_step_index: "0",
    request_id: `${ids.trajectoryId}-0`,
    root_cascade_id: ids.cascadeId,
  });
  // A tool reply is not a generated step; a plain model text is.
  const loop = antigravityLabels(ids, [user("a"), call, reply], "M");
  expect(loop.request_id).toBe(`${ids.trajectoryId}-1`);
  expect(loop.last_step_index).toBe("2");
  expect(loop).not.toHaveProperty("inbound_edges");
  const second = antigravityLabels(ids, [user("a"), model("b"), user("c")], "M");
  expect(second.inbound_edges).toBe("2=");
  expect(second).toHaveProperty("last_execution_id");
  const third = antigravityLabels(
    ids,
    [user("a"), model("b"), user("c"), model("d"), user("e")],
    "M",
  );
  expect(third.inbound_edges).toBe("2=,4=");
  expect(Object.keys(second)).toEqual([...Object.keys(second)].sort());
  expect(antigravityStepFacts([user("a"), call, reply, model("x")]).generated).toBe(2);
});

test("the thinking level is the model slug's own suffix", () => {
  expect(antigravityThinkingLevel("gemini-x-neon-high")).toBe("HIGH");
  expect(antigravityThinkingLevel("gemini-x-xhigh")).toBe(100);
  expect(antigravityThinkingLevel("gemini-x-medium")).toBe("MEDIUM");
  expect(antigravityThinkingLevel("gemini-3-flash")).toBeUndefined();
});

test("tool schemas become Gemini Schema objects", () => {
  expect(
    geminiSchema({
      type: "object",
      additionalProperties: false,
      $schema: "http://json-schema.org/draft-07/schema#",
      required: ["b", "missing"],
      properties: {
        b: { type: "string", description: "B", enum: ["x", "y"] },
        a: { type: ["integer", "null"], minimum: 1, maximum: 9 },
        list: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
      },
    }),
  ).toEqual({
    type: "OBJECT",
    properties: {
      a: { type: "INTEGER", nullable: true, minimum: 1, maximum: 9 },
      b: { type: "STRING", description: "B", enum: ["x", "y"] },
      list: { type: "ARRAY", items: { type: "STRING" }, minItems: "1", maxItems: "3" },
    },
    required: ["b"],
  });
  expect(geminiSchema({ oneOf: [{ type: "string" }, { type: "number" }] })).toEqual({
    anyOf: [{ type: "STRING" }, { type: "NUMBER" }],
  });
});
