import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { describe, expect, test } from "bun:test";
import {
  MODEL_ATTACHMENT_CATALOG_MARKER,
  MODEL_ATTACHMENT_REFS_FIELD,
  MODEL_TIMELINE_ANNOTATIONS_FIELD,
} from "@opengeni/contracts";
import {
  computerCallNormalizingFetch,
  elideSupersededViewImagePairs,
  extractOpenSuffixMembers,
  normalizeComputerCallActions,
  repairHistoryProtocolItems,
  projectRejectedProviderArtifactsFromSerializedRunState,
  rewriteComputerCallsToActionsOnly,
  rewriteEmptyComputerCallOutputImageUrls,
  sanitizeHistoryItemsForModel,
  serializedRunStateHasOpaqueProviderArtifact,
} from "../src/history-sanitizer";

// The legible "screen capture failed" error card the wire-level backstop now
// substitutes for an EMPTY computer_call_output image_url (replacing the old 1×1
// transparent blank the model misread as a real empty desktop).
import { SCREENSHOT_FAILURE_CARD_IMAGE_URL as FAILURE_CARD } from "../src/screenshot-error-card";

// Item shapes mirror the SDK's canonical history representation
// (`type` discriminator, camelCase `callId`) that is persisted verbatim into
// session_history_items and replayed into the Responses API.
function reasoning(id: string) {
  return { type: "reasoning", id, content: [{ type: "input_text", text: "thinking" }] };
}
function userMessage(text: string) {
  return { type: "message", role: "user", content: text };
}
function assistantMessage(text: string) {
  return {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
}
function functionCall(callId: string, name = "tool") {
  return { type: "function_call", callId, name, arguments: "{}", status: "completed" };
}
function functionResult(callId: string) {
  return {
    type: "function_call_result",
    callId,
    status: "completed",
    output: { type: "text", text: "ok" },
  };
}

// tool_search items (progressive connector disclosure). The SDK holds the wire
// shape: snake_case call_id, arguments round-tripped as-is (an object).
function toolSearchCall(callId: string) {
  return {
    type: "tool_search_call",
    call_id: callId,
    status: "completed",
    execution: "client",
    arguments: { query: "send an email" },
  };
}
function toolSearchOutput(callId: string) {
  return {
    type: "tool_search_output",
    call_id: callId,
    status: "completed",
    execution: "client",
    tools: [{ type: "function", name: "codex_apps__gmail_send_email" }],
  };
}

describe("sanitizeHistoryItemsForModel", () => {
  test("strips structured timeline annotations only at the provider boundary", () => {
    const item = {
      ...userMessage("annotated model text"),
      [MODEL_TIMELINE_ANNOTATIONS_FIELD]: [{ id: "annotation-1" }],
    };
    const [sanitized] = sanitizeHistoryItemsForModel(
      [item],
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );
    expect(sanitized).toEqual(userMessage("annotated model text"));
    expect(item).toHaveProperty(MODEL_TIMELINE_ANNOTATIONS_FIELD);
  });

  test("strips compact attachment catalog metadata at the provider boundary", () => {
    const item = {
      ...userMessage("[Opengeni retained attachment references]"),
      [MODEL_ATTACHMENT_CATALOG_MARKER]: true,
      [MODEL_ATTACHMENT_REFS_FIELD]: [
        { kind: "file", fileId: "00000000-0000-4000-8000-000000000099" },
      ],
    };
    const [sanitized] = sanitizeHistoryItemsForModel(
      [item],
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );
    expect(sanitized).toEqual(userMessage("[Opengeni retained attachment references]"));
    expect(item).toHaveProperty(MODEL_ATTACHMENT_CATALOG_MARKER);
    expect(item).toHaveProperty(MODEL_ATTACHMENT_REFS_FIELD);
  });

  test("drops an orphaned function_call_result whose function_call is absent", () => {
    // This is the session-bricking corruption: a tool output replayed without
    // its tool call (observed live for journal / goal-pause tools near turn
    // boundaries). The API 400s on the whole request until it is removed.
    const items = [
      userMessage("do the thing"),
      functionResult("call_orphan"),
      assistantMessage("done"),
    ];
    const result = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(result).toEqual([items[0], items[2]]);
    expect(result.some((item) => (item as any).type === "function_call_result")).toBe(false);
  });

  test("drops a result whose call appears only AFTER it (still an orphan to the API)", () => {
    const call = functionCall("call_late");
    const result = functionResult("call_late");
    // Result before its call: the API still rejects it.
    const items = [userMessage("hi"), result, call];
    const sanitized = sanitizeHistoryItemsForModel(
      items,
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );
    // The result is dropped; the now-dangling call is dropped too (no result
    // after it), leaving just the user message.
    expect(sanitized).toEqual([items[0]]);
  });

  test("drops a dangling function_call that has no result", () => {
    const items = [userMessage("hi"), reasoning("rs_1"), functionCall("call_dangling")];
    const result = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    // The dangling call is dropped, and the reasoning item that produced it is
    // dropped with it (Responses API ties reasoning to its following call).
    expect(result).toEqual([items[0]]);
  });

  test("extracts a dangling call and its tied reasoning as the open suffix", () => {
    const items = [userMessage("hi"), reasoning("rs_1"), functionCall("call_dangling")];
    expect(extractOpenSuffixMembers(items)).toEqual([
      {
        callId: "call_dangling",
        callType: "function_call",
        callItem: items[2],
        reasoningItems: [items[1]],
      },
    ]);
    expect(
      sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS),
    ).toEqual([items[0]]);
  });

  test("paired history yields an empty open suffix", () => {
    const items = [
      userMessage("hi"),
      reasoning("rs_keep"),
      functionCall("call_ok"),
      functionResult("call_ok"),
    ];
    expect(extractOpenSuffixMembers(items)).toEqual([]);
    expect(
      sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS),
    ).toEqual(items);
  });

  test("keeps reasoning when its following call is well-formed", () => {
    const items = [
      userMessage("hi"),
      reasoning("rs_keep"),
      functionCall("call_ok"),
      functionResult("call_ok"),
      assistantMessage("done"),
    ];
    const result = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(result).toEqual(items);
  });

  test("leaves a well-formed history byte-identical (same references and order)", () => {
    const items = [
      userMessage("first"),
      functionCall("call_a"),
      functionResult("call_a"),
      assistantMessage("a done"),
      userMessage("second"),
      reasoning("rs_b"),
      functionCall("call_b"),
      functionResult("call_b"),
      assistantMessage("b done"),
    ];
    const result = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(result).toHaveLength(items.length);
    result.forEach((item, index) => {
      // Same reference, not a clone — the valid items pass through untouched.
      expect(item).toBe(items[index]);
    });
  });

  test("keeps valid pairs while dropping an orphan in a parallel tool-call batch", () => {
    // Parallel batch where one call/result pair is intact and a second result
    // was orphaned (its call lost to a write-path desync). Only the orphan goes.
    const items = [
      userMessage("go"),
      functionCall("call_a"),
      functionCall("call_b"),
      functionResult("call_a"),
      functionResult("call_b"),
      functionResult("call_ghost"),
      assistantMessage("done"),
    ];
    const result = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(result).toEqual([items[0], items[1], items[2], items[3], items[4], items[6]]);
  });

  test("accepts snake_case call_id correlation as well as camelCase callId", () => {
    const call = { type: "function_call", call_id: "call_snake", name: "t", arguments: "{}" };
    const orphan = {
      type: "function_call_result",
      call_id: "call_missing",
      output: { type: "text", text: "x" },
    };
    const result = {
      type: "function_call_result",
      call_id: "call_snake",
      output: { type: "text", text: "ok" },
    };
    const items = [userMessage("hi"), call, result, orphan];
    const sanitized = sanitizeHistoryItemsForModel(
      items,
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );
    expect(sanitized).toEqual([items[0], call, result]);
  });

  test("empty input returns empty", () => {
    expect(sanitizeHistoryItemsForModel([], DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS)).toEqual(
      [],
    );
  });

  test("does not mutate the input array or its items", () => {
    const orphan = functionResult("call_x");
    const items = [userMessage("hi"), orphan];
    const snapshot = JSON.stringify(items);
    sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items)).toBe(snapshot);
  });
});

describe("elideSupersededViewImagePairs compatibility", () => {
  test("is an identity no-op that never deletes, reorders, clones, or mutates repeated pairs", () => {
    const items = [
      userMessage("inspect twice"),
      reasoning("rs_old"),
      { ...functionCall("view_old", "view_image"), arguments: '{"path":"/tmp/a.png"}' },
      functionResult("view_old"),
      assistantMessage("first observation"),
      reasoning("rs_new"),
      { ...functionCall("view_new", "view_image"), arguments: '{"path":"/tmp/a.png"}' },
      functionResult("view_new"),
    ];
    const serialized = JSON.stringify(items);

    const result = elideSupersededViewImagePairs(items);

    expect(result).toBe(items);
    expect(result).toHaveLength(items.length);
    result.forEach((item, index) => expect(item).toBe(items[index]));
    expect(JSON.stringify(result)).toBe(serialized);
    expect(JSON.stringify(items)).toBe(serialized);
  });
});

describe("normalizeComputerCallActions", () => {
  test("normalizes a computer_call carrying BOTH action and actions to exactly one (keeps actions)", () => {
    // The live Azure 400: a freshly-emitted screenshot computer_call carries
    // both the legacy singular `action` and the GA batched `actions`. The GA
    // computer tool (how gpt-5.6-sol serializes it) accepts ONLY the plural
    // `actions`; the `action`-only form is rejected too. So we keep `actions`.
    const conflicted = {
      type: "computer_call",
      callId: "cu_1",
      status: "completed",
      action: { type: "screenshot" },
      actions: [{ type: "screenshot" }],
    };
    const items = [userMessage("take a screenshot"), conflicted];
    const result = normalizeComputerCallActions(items);
    const normalized = result[1] as Record<string, unknown>;
    expect("actions" in normalized).toBe(true);
    expect("action" in normalized).toBe(false);
    expect(normalized.actions).toEqual([{ type: "screenshot" }]);
    // Other identifying fields survive untouched.
    expect(normalized.callId).toBe("cu_1");
    expect(normalized.status).toBe("completed");
    // The non-computer item passes through by reference (byte-identical).
    expect(result[0]).toBe(items[0]);
  });

  test("passes through items without the conflict byte-identical (same references)", () => {
    const actionOnly = {
      type: "computer_call",
      callId: "cu_a",
      status: "completed",
      action: { type: "screenshot" },
    };
    const actionsOnly = {
      type: "computer_call",
      callId: "cu_b",
      status: "completed",
      actions: [{ type: "click", x: 1, y: 2 }],
    };
    const items = [userMessage("hi"), actionOnly, functionCall("call_1"), actionsOnly];
    const result = normalizeComputerCallActions(items);
    // No conflict anywhere → every item is the same reference, order preserved.
    expect(result).toHaveLength(items.length);
    result.forEach((item, i) => expect(item).toBe(items[i]));
  });

  test("does not mutate the input array or its items", () => {
    const conflicted = {
      type: "computer_call",
      callId: "cu_1",
      status: "completed",
      action: { type: "screenshot" },
      actions: [{ type: "screenshot" }],
    };
    const items = [conflicted];
    const snapshot = JSON.stringify(items);
    normalizeComputerCallActions(items);
    expect(JSON.stringify(items)).toBe(snapshot);
    expect("actions" in conflicted).toBe(true);
  });

  test("empty input returns empty", () => {
    expect(normalizeComputerCallActions([])).toEqual([]);
  });
});

describe("rewriteComputerCallsToActionsOnly", () => {
  test("collapses a both-fields computer_call to actions-only", () => {
    const body = {
      model: "gpt-5.6-sol",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "screenshot" }] },
        {
          type: "computer_call",
          call_id: "cu_1",
          status: "completed",
          action: { type: "screenshot" },
          actions: [{ type: "screenshot" }],
        },
      ],
    };
    const changed = rewriteComputerCallsToActionsOnly(body);
    expect(changed).toBe(true);
    const cc = body.input[1] as Record<string, unknown>;
    expect("action" in cc).toBe(false);
    expect(cc.actions).toEqual([{ type: "screenshot" }]);
    // Identifying fields and the non-computer item survive.
    expect(cc.call_id).toBe("cu_1");
    expect(body.input[0]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "screenshot" }],
    });
  });

  test("wraps an action-only computer_call into actions-only", () => {
    const body = {
      input: [{ type: "computer_call", call_id: "cu_x", action: { type: "click", x: 3, y: 4 } }],
    };
    const changed = rewriteComputerCallsToActionsOnly(body);
    expect(changed).toBe(true);
    const cc = body.input[0] as Record<string, unknown>;
    expect("action" in cc).toBe(false);
    expect(cc.actions).toEqual([{ type: "click", x: 3, y: 4 }]);
  });

  test("leaves an already actions-only computer_call unchanged (no-op)", () => {
    const body = {
      input: [{ type: "computer_call", call_id: "cu_y", actions: [{ type: "scroll" }] }],
    };
    const changed = rewriteComputerCallsToActionsOnly(body);
    expect(changed).toBe(false);
  });

  test("ignores bodies with no computer_call and non-array input", () => {
    expect(rewriteComputerCallsToActionsOnly({ input: [{ type: "message" }] })).toBe(false);
    expect(rewriteComputerCallsToActionsOnly({ input: "nope" })).toBe(false);
    expect(rewriteComputerCallsToActionsOnly(null)).toBe(false);
    expect(rewriteComputerCallsToActionsOnly("string")).toBe(false);
  });
});

describe("computerCallNormalizingFetch", () => {
  test("rewrites a both-fields computer_call request body to actions-only on the wire", async () => {
    let seenBody: string | undefined;
    const base = (async (_url: unknown, init?: { body?: unknown }) => {
      seenBody = init?.body as string;
      return new Response("{}");
    }) as unknown as typeof fetch;

    const wrapped = computerCallNormalizingFetch(base);
    const originalBody = JSON.stringify({
      input: [
        {
          type: "computer_call",
          call_id: "cu_1",
          action: { type: "screenshot" },
          actions: [{ type: "screenshot" }],
        },
      ],
    });
    await wrapped("https://aoai/openai/v1/responses", { method: "POST", body: originalBody });

    expect(seenBody).toBeDefined();
    const sent = JSON.parse(seenBody as string);
    const cc = sent.input[0];
    expect("action" in cc).toBe(false);
    expect(cc.actions).toEqual([{ type: "screenshot" }]);
  });

  test("forwards a non-computer_call request untouched (same init reference)", async () => {
    let seenInit: unknown;
    const base = (async (_url: unknown, init?: unknown) => {
      seenInit = init;
      return new Response("{}");
    }) as unknown as typeof fetch;

    const wrapped = computerCallNormalizingFetch(base);
    const init = { method: "POST", body: JSON.stringify({ input: [{ type: "message" }] }) };
    await wrapped("https://aoai/openai/v1/responses", init);
    // No computer_call → original init forwarded by reference (untouched).
    expect(seenInit).toBe(init);
  });

  test("forwards non-string / streaming bodies untouched", async () => {
    let seenInit: unknown;
    const base = (async (_url: unknown, init?: unknown) => {
      seenInit = init;
      return new Response("{}");
    }) as unknown as typeof fetch;

    const wrapped = computerCallNormalizingFetch(base);
    const init = { method: "GET" };
    await wrapped("https://aoai/openai/v1/responses", init);
    expect(seenInit).toBe(init);
  });
});

describe("rewriteEmptyComputerCallOutputImageUrls", () => {
  // ROOT CAUSE: when an action (click/type/scroll/drag) times out at the 15 s
  // yield window, the retired desktop adapter threw; agents-core
  // toolExecution.mjs catch sets output='' and builds the wire item:
  //   {type:"computer_call_output",output:{type:"computer_screenshot",image_url:""}}
  // Azure rejects the whole request: "400 Invalid input[N].output.image_url".
  // This rewriter is the wire-level backstop that replaces empty/missing
  // image_urls with the 1×1 transparent PNG placeholder before Azure sees them.

  test("replaces an empty image_url on a computer_call_output with the placeholder", () => {
    // The exact wire shape the SDK produces on action-timeout: image_url is "".
    const body = {
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "click the button" }],
        },
        {
          type: "computer_call_output",
          call_id: "cu_1",
          output: { type: "computer_screenshot", image_url: "" },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(true);
    const out = (body.input[1] as Record<string, unknown>).output as Record<string, unknown>;
    expect(out.image_url).toBe(FAILURE_CARD);
    // Sibling fields and non-computer items are untouched.
    expect(out.type).toBe("computer_screenshot");
    expect((body.input[1] as Record<string, unknown>).call_id).toBe("cu_1");
    expect(body.input[0]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "click the button" }],
    });
  });

  test("replaces a missing image_url (undefined) with the placeholder", () => {
    const body = {
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_2",
          output: { type: "computer_screenshot" },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(true);
    const out = (body.input[0] as Record<string, unknown>).output as Record<string, unknown>;
    expect(out.image_url).toBe(FAILURE_CARD);
  });

  test("replaces a null image_url with the placeholder", () => {
    const body = {
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_3",
          output: { type: "computer_screenshot", image_url: null },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(true);
    const out = (body.input[0] as Record<string, unknown>).output as Record<string, unknown>;
    expect(out.image_url).toBe(FAILURE_CARD);
  });

  test("leaves a valid non-empty data-URI image_url untouched (no change)", () => {
    // A real screenshot — must never be overwritten by the backstop.
    const realDataUri = "data:image/png;base64,abc123def456";
    const body = {
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_4",
          output: { type: "computer_screenshot", image_url: realDataUri },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(false);
    const out = (body.input[0] as Record<string, unknown>).output as Record<string, unknown>;
    expect(out.image_url).toBe(realDataUri);
  });

  test("leaves the placeholder itself untouched when already present (idempotent)", () => {
    // If the item was already patched (e.g. replayed history from a prior turn)
    // it must not be double-replaced.
    const body = {
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_5",
          output: { type: "computer_screenshot", image_url: FAILURE_CARD },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(false);
    const out = (body.input[0] as Record<string, unknown>).output as Record<string, unknown>;
    expect(out.image_url).toBe(FAILURE_CARD);
  });

  test("handles multiple items: patches empty, leaves valid, skips non-computer items", () => {
    const realDataUri = "data:image/png;base64,validdata";
    const body = {
      input: [
        { type: "message", role: "user", content: "go" },
        {
          type: "computer_call_output",
          call_id: "cu_a",
          output: { type: "computer_screenshot", image_url: "" },
        },
        { type: "function_call_result", call_id: "fn_1", output: { type: "text", text: "ok" } },
        {
          type: "computer_call_output",
          call_id: "cu_b",
          output: { type: "computer_screenshot", image_url: realDataUri },
        },
        {
          type: "computer_call_output",
          call_id: "cu_c",
          output: { type: "computer_screenshot", image_url: null },
        },
      ],
    };
    const changed = rewriteEmptyComputerCallOutputImageUrls(body);
    expect(changed).toBe(true);
    // cu_a (empty "")  → replaced
    const outA = (body.input[1] as Record<string, unknown>).output as Record<string, unknown>;
    expect(outA.image_url).toBe(FAILURE_CARD);
    // function_call_result → untouched
    expect((body.input[2] as Record<string, unknown>).call_id).toBe("fn_1");
    // cu_b (valid) → untouched
    const outB = (body.input[3] as Record<string, unknown>).output as Record<string, unknown>;
    expect(outB.image_url).toBe(realDataUri);
    // cu_c (null) → replaced
    const outC = (body.input[4] as Record<string, unknown>).output as Record<string, unknown>;
    expect(outC.image_url).toBe(FAILURE_CARD);
  });

  test("returns false and is a no-op for non-array input, null, and non-object bodies", () => {
    expect(rewriteEmptyComputerCallOutputImageUrls({ input: [{ type: "message" }] })).toBe(false);
    expect(rewriteEmptyComputerCallOutputImageUrls({ input: "nope" })).toBe(false);
    expect(rewriteEmptyComputerCallOutputImageUrls(null)).toBe(false);
    expect(rewriteEmptyComputerCallOutputImageUrls("string")).toBe(false);
  });

  test("BLANK-MASQUERADE FIX: the substitute is a LEGIBLE PNG card, NOT the old 1×1 transparent blank", () => {
    // Regression guard for the 0.1.3 incident: a hard capture failure must reach the
    // model as a legible error image, never a tiny transparent blank it reads as a
    // real empty desktop.
    const OLD_BLANK_1x1 =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const body = {
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_x",
          output: { type: "computer_screenshot", image_url: "" },
        },
      ],
    };
    rewriteEmptyComputerCallOutputImageUrls(body);
    const out = (body.input[0] as Record<string, unknown>).output as Record<string, unknown>;
    const url = out.image_url as string;
    // A real PNG data URI...
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
    // ...that is NOT the old blank, and is substantial enough to carry rendered text.
    expect(url).not.toBe(OLD_BLANK_1x1);
    expect(url.length).toBeGreaterThan(2000);
    // The decoded bytes are a valid PNG (signature) — a malformed image would 400.
    const png = Buffer.from(url.slice("data:image/png;base64,".length), "base64");
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

describe("computerCallNormalizingFetch — empty image_url backstop (action-timeout 400)", () => {
  test("patches an empty image_url on a computer_call_output before sending to provider", async () => {
    // The exact scenario: action timed out → SDK set image_url:"" → Azure would 400.
    // The wrapping fetch must replace it with the placeholder so Azure accepts it.
    let seenBody: string | undefined;
    const base = (async (_url: unknown, init?: { body?: unknown }) => {
      seenBody = init?.body as string;
      return new Response("{}");
    }) as unknown as typeof fetch;

    const wrapped = computerCallNormalizingFetch(base);
    const originalBody = JSON.stringify({
      input: [
        {
          type: "computer_call_output",
          call_id: "cu_timeout",
          output: { type: "computer_screenshot", image_url: "" },
        },
      ],
    });
    await wrapped("https://aoai/openai/v1/responses", { method: "POST", body: originalBody });

    expect(seenBody).toBeDefined();
    const sent = JSON.parse(seenBody as string);
    const out = sent.input[0].output;
    expect(out.image_url).toBe(FAILURE_CARD);
    // The type field is preserved.
    expect(out.type).toBe("computer_screenshot");
  });

  test("applies both rewrites in one pass: actions-only + empty image_url fix", async () => {
    // A body that has both problems: a computer_call with both fields AND a
    // computer_call_output with an empty image_url. Both are fixed in one parse.
    let seenBody: string | undefined;
    const base = (async (_url: unknown, init?: { body?: unknown }) => {
      seenBody = init?.body as string;
      return new Response("{}");
    }) as unknown as typeof fetch;

    const wrapped = computerCallNormalizingFetch(base);
    const originalBody = JSON.stringify({
      input: [
        {
          type: "computer_call",
          call_id: "cu_act",
          action: { type: "click", x: 10, y: 20 },
          actions: [{ type: "click", x: 10, y: 20 }],
        },
        {
          type: "computer_call_output",
          call_id: "cu_act",
          output: { type: "computer_screenshot", image_url: "" },
        },
      ],
    });
    await wrapped("https://aoai/openai/v1/responses", { method: "POST", body: originalBody });

    expect(seenBody).toBeDefined();
    const sent = JSON.parse(seenBody as string);
    // computer_call → actions-only
    const cc = sent.input[0];
    expect("action" in cc).toBe(false);
    expect(cc.actions).toEqual([{ type: "click", x: 10, y: 20 }]);
    // computer_call_output → placeholder
    const out = sent.input[1].output;
    expect(out.image_url).toBe(FAILURE_CARD);
  });
});

describe("projectRejectedProviderArtifactsFromSerializedRunState", () => {
  // This projection is used only after an explicit provider rejection. It
  // creates one temporary view; the durable RunState is never modified.

  const fullBlob = () =>
    JSON.stringify({
      $schemaVersion: "1.12",
      originalInput: [
        {
          type: "reasoning",
          id: "rs_orig",
          content: [{ type: "input_text", text: "t" }],
          providerData: { encrypted_content: "enc-orig", keep: "yes" },
        },
        { type: "compaction", encrypted_content: "comp-blob", summary: "kept" },
        {
          type: "tool_search_call",
          call_id: "search-1",
          execution: "client",
          arguments: { query: "mail" },
        },
        {
          type: "tool_search_output",
          call_id: "search-1",
          execution: "client",
          tools: [],
        },
        { type: "message", role: "user", content: "the question" },
      ],
      modelResponses: [
        {
          output: [
            {
              type: "reasoning",
              id: "rs_resp",
              content: [],
              providerData: { encryptedContent: "enc-resp-camel" },
            },
            { type: "function_call", callId: "call_1", name: "t", arguments: "{}" },
          ],
        },
      ],
      lastModelResponse: {
        output: [
          {
            type: "reasoning",
            id: "rs_last",
            content: [],
            providerData: { encrypted_content: "enc-last" },
          },
        ],
      },
      generatedItems: [
        {
          type: "reasoning_item",
          rawItem: {
            type: "reasoning",
            id: "rs_gen",
            content: [],
            providerData: { encrypted_content: "enc-gen" },
          },
        },
        {
          type: "message_output_item",
          rawItem: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "the answer" }],
          },
        },
      ],
    });

  test("strips encrypted_content (snake+camel) and the rs_ id from reasoning in every location", () => {
    const durable = fullBlob();
    const out = projectRejectedProviderArtifactsFromSerializedRunState(durable);
    const parsed = JSON.parse(out);
    // No encrypted blob survives anywhere…
    for (const enc of ["enc-orig", "enc-resp-camel", "enc-last", "enc-gen"]) {
      expect(out).not.toContain(enc);
    }
    // …no foreign rs_ id survives anywhere…
    for (const id of ["rs_orig", "rs_resp", "rs_last", "rs_gen"]) {
      expect(out).not.toContain(id);
    }
    // …a non-blob providerData sibling on a reasoning item is preserved…
    expect(parsed.originalInput[0].providerData.keep).toBe("yes");
    // …and all message / tool content survives.
    expect(out).toContain("the question");
    expect(out).toContain("the answer");
    expect(out).toContain("call_1");
    expect(out).not.toContain("comp-blob");
    expect(out).not.toContain('"type":"compaction"');
    expect(out).toContain('"execution":"client"');
    expect(durable).toContain("enc-orig");
    expect(durable).toContain("comp-blob");
  });

  test("returns the SAME string reference when there is no reasoning to strip (no-op)", () => {
    const blob = JSON.stringify({
      $schemaVersion: "1.12",
      originalInput: [{ type: "message", role: "user", content: "hi" }],
      modelResponses: [],
      generatedItems: [
        {
          type: "message_output_item",
          rawItem: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok" }],
          },
        },
      ],
    });
    expect(projectRejectedProviderArtifactsFromSerializedRunState(blob)).toBe(blob);
  });

  test("omits opaque compaction items from the recovery view", () => {
    const blob = JSON.stringify({
      $schemaVersion: "1.12",
      originalInput: [{ type: "compaction", encrypted_content: "comp-blob", summary: "kept" }],
      modelResponses: [],
      generatedItems: [],
    });
    const out = projectRejectedProviderArtifactsFromSerializedRunState(blob);
    expect(out).not.toBe(blob);
    expect(out).not.toContain("comp-blob");
    expect(blob).toContain("comp-blob");
  });

  test("forwards a non-JSON string unchanged (same reference)", () => {
    const sentinel = "not-json-cleared-state-sentinel";
    expect(projectRejectedProviderArtifactsFromSerializedRunState(sentinel)).toBe(sentinel);
  });

  test("opaque detection reads only SDK history locations, not nested tool payload data", () => {
    const nestedData = JSON.stringify({
      originalInput: [
        {
          type: "function_call_result",
          callId: "call-1",
          output: {
            type: "reasoning",
            providerData: { encrypted_content: "user-data-not-provider-state" },
          },
        },
      ],
      generatedItems: [],
      modelResponses: [],
    });
    expect(serializedRunStateHasOpaqueProviderArtifact(nestedData)).toBe(false);
    expect(serializedRunStateHasOpaqueProviderArtifact(fullBlob())).toBe(true);
  });
});

describe("sanitizeHistoryItemsForModel: tool_search pairing (progressive connector disclosure)", () => {
  test("keeps a well-formed tool_search_call -> tool_search_output pair byte-identical", () => {
    const items = [
      userMessage("check mail"),
      toolSearchCall("ts1"),
      toolSearchOutput("ts1"),
      assistantMessage("ok"),
    ];
    const out = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(out).toEqual(items);
    expect(out[1]).toBe(items[1]); // same references
  });

  test("drops an orphaned tool_search_output whose call is absent (live 400: 'No tool call found for tool search output')", () => {
    const items = [userMessage("check mail"), toolSearchOutput("ts1"), assistantMessage("ok")];
    const out = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(out.map((i) => i.type)).toEqual(["message", "message"]);
  });

  test("drops a dangling tool_search_call with no output (live 400: 'No tool output found for tool search call')", () => {
    const items = [userMessage("check mail"), toolSearchCall("ts1"), assistantMessage("ok")];
    const out = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(out.map((i) => i.type)).toEqual(["message", "message"]);
  });

  test("drops a reasoning item stranded by a dropped dangling tool_search_call", () => {
    const items = [
      userMessage("q"),
      reasoning("rs1"),
      toolSearchCall("ts1"),
      assistantMessage("a"),
    ];
    const out = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(out.map((i) => i.type)).toEqual(["message", "message"]);
  });

  test("correlates a tool_search pair whose call id rides ONLY providerData (SDK getToolSearchProviderCallId shape)", () => {
    const call = {
      type: "tool_search_call",
      status: "completed",
      execution: "client",
      arguments: { query: "x" },
      providerData: { call_id: "tsP" },
    };
    const output = {
      type: "tool_search_output",
      status: "completed",
      execution: "client",
      tools: [],
      providerData: { call_id: "tsP" },
    };
    const items = [userMessage("q"), call, output];
    expect(
      sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS),
    ).toEqual(items);
  });

  test("keeps the original native tool-search pair and drops a later recovery duplicate", () => {
    const call = {
      type: "tool_search_call",
      id: "tsc-provider-item",
      arguments: { query: "matching tools" },
      providerData: { call_id: "ts-duplicate", execution: "client" },
    };
    const output = {
      type: "tool_search_output",
      tools: [{ name: "matching_tool" }],
      providerData: { call_id: "ts-duplicate", execution: "client" },
    };
    const recoveryCall = { ...call };
    const recoveryOutput = {
      type: "tool_search_output",
      callId: "ts-duplicate",
      tools: [],
      status: "incomplete",
    };
    const items = [userMessage("q"), call, output, recoveryCall, recoveryOutput];

    const repaired = sanitizeHistoryItemsForModel(
      items,
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );

    expect(repaired).toEqual([items[0], call, output]);
    expect(repaired[1]).toBe(call);
    expect(repaired[2]).toBe(output);
  });

  test("does not expose a repeated call identity as an approval open suffix", () => {
    const items = [
      toolSearchCall("ts1"),
      toolSearchOutput("ts1"),
      toolSearchCall("ts1"),
      toolSearchOutput("ts1"),
    ];

    expect(extractOpenSuffixMembers(items)).toEqual([]);
  });

  test("tool_search pairing never disturbs function_call pairing in the same history", () => {
    const items = [
      userMessage("q"),
      toolSearchCall("ts1"),
      toolSearchOutput("ts1"),
      functionCall("fc1", "codex_apps__gmail_send_email"),
      functionResult("fc1"),
      toolSearchOutput("ts-orphan"), // orphan output — only this drops
      assistantMessage("done"),
    ];
    const out = sanitizeHistoryItemsForModel(items, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS);
    expect(out.map((i) => (i as { type: string }).type)).toEqual([
      "message",
      "tool_search_call",
      "tool_search_output",
      "function_call",
      "function_call_result",
      "message",
    ]);
  });
});

describe("history repair reasoning runs", () => {
  test("preserves reasoning boundaries, references and the exact recoverable suffix", () => {
    const beforeOrphan = [reasoning("orphan-1"), reasoning("orphan-2")];
    const beforeKept = [reasoning("kept-1"), reasoning("kept-2")];
    const beforeDangling = [reasoning("dangling-1"), reasoning("dangling-2")];
    const trailing = [reasoning("trailing-1"), reasoning("trailing-2")];
    const kept = [userMessage("keep"), functionCall("paired"), functionResult("paired")];
    const dangling = functionCall("pending");
    const items = Object.freeze(
      [
        ...beforeOrphan,
        functionResult("missing"),
        ...beforeKept,
        ...kept,
        ...beforeDangling,
        dangling,
        ...trailing,
      ].map((item) => Object.freeze(item)),
    );
    const serialized = JSON.stringify(items);
    const expected = [...beforeKept, ...kept, ...trailing];
    const repaired = repairHistoryProtocolItems(items);
    expect(repaired).toEqual(expected);
    repaired.forEach((item, index) => expect(item).toBe(expected[index]));
    const suffix = extractOpenSuffixMembers(items);
    expect(suffix).toHaveLength(1);
    expect(suffix[0]!.callItem).toBe(dangling);
    expect(suffix[0]!.reasoningItems).toEqual(beforeDangling);
    suffix[0]!.reasoningItems.forEach((item, index) => expect(item).toBe(beforeDangling[index]));
    expect(JSON.stringify(items)).toBe(serialized);
  });

  test("repairs long stranded reasoning runs with linear input reads", () => {
    const kept = userMessage("keep exact text");
    const items = [
      kept,
      ...Array.from({ length: 1024 }, (_, i) => reasoning(`rs_${i}`)),
      functionCall("pending"),
    ];
    let reads = 0;
    // Count input visits instead of asserting a machine-dependent time budget.
    const observed = new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    const repaired = repairHistoryProtocolItems(observed);
    expect(repaired).toEqual([kept]);
    expect(repaired[0]).toBe(kept);
    expect(reads).toBeLessThanOrEqual(items.length * 8);
  });
});
