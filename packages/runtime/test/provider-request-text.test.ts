import { describe, expect, spyOn, test } from "bun:test";
import {
  buildProviderRequestCapture,
  createProviderRequestItemMemo,
} from "../src/model-context-inspector";
import { compactJsonMembers } from "../src/provider-request-text";

const ITEMS = new Set(["messages"]);

describe("compactJsonMembers", () => {
  test("finds every member and item of a compact object", () => {
    const value = {
      model: "m",
      'quoted " \\ key': 'a \\ and " and } ] , 日本語 \ud800',
      nested: { messages: [1, [2, { a: "]" }]], empty: {} },
      number: -1.5e-9,
      none: null,
      other: [1, 2],
      messages: ["a,b", 1, null, { text: '"},{"' }, [[], [","]], {}],
      last: true,
    };
    const text = JSON.stringify(value);
    const members = compactJsonMembers(text, ITEMS)!;
    expect(
      Object.fromEntries(
        members.map(({ key, start, end }) => [key, JSON.parse(text.slice(start, end))]),
      ),
    ).toEqual(JSON.parse(text));
    expect(members.map((member) => member.key)).toEqual(Object.keys(value));
    const items = members.find((member) => member.key === "messages")!.items!;
    expect(items.map(([start, end]) => JSON.parse(text.slice(start, end)) as unknown)).toEqual(
      value.messages,
    );
    // Items are listed only for the members asked for, and only for arrays.
    expect(members.filter((member) => member.items).length).toBe(1);
    expect(compactJsonMembers('{"messages":"text"}', ITEMS)).toEqual([
      { key: "messages", start: 12, end: 18 },
    ]);
    expect(compactJsonMembers('{"messages":[]}', ITEMS)![0]!.items).toEqual([]);
    expect(compactJsonMembers("{}", ITEMS)).toEqual([]);
  });

  test("gives no members for anything but a compact object", () => {
    for (const text of [
      "",
      "null",
      "[1]",
      '"{}"',
      "{",
      "{}x",
      '{"a":1',
      '{"a":}',
      '{"a"}',
      '{"a":1,}',
      '{"a":"open}',
      '{"a":{"b":1}',
      '{"messages":[1}}',
      '{"a":1}{"b":2}',
      '{"a":1,"a":2}',
      '{"__proto__":{}}',
      '{"a": 1}',
      '{\n"a":1}',
      '{"a":[1, 2]}',
    ])
      expect([text, compactJsonMembers(text, ITEMS)]).toEqual([text, null]);
  });
});

describe("a conversation's next request", () => {
  const long = "日本語 ".repeat(2_000);
  const turn = (index: number) => [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: `call_${index}`, name: "run", input: { index } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `call_${index}`, content: `${index} ${long}` }],
    },
  ];
  const request = (messages: unknown[]) =>
    JSON.stringify({
      model: "m",
      system: [{ type: "text", text: "Rules" }],
      messages,
      stream: true,
    });
  const capture = (body: string, itemMemo?: ReturnType<typeof createProviderRequestItemMemo>) => {
    const { snapshot, contextParts } = buildProviderRequestCapture({
      provider: "anthropic",
      body,
      requestIndex: 1,
      ...(itemMemo ? { itemMemo } : {}),
    });
    return { ...snapshot, capturedAt: "", contextParts };
  };

  test("is measured as without a memo, and only its new items are parsed", () => {
    const itemMemo = createProviderRequestItemMemo();
    const messages: unknown[] = [{ role: "user", content: "Question" }];
    for (let index = 0; index < 5; index += 1) {
      messages.push(...turn(index));
      // An earlier item can change too: a cache breakpoint moves, an image is dropped.
      if (index === 3) messages[2] = { role: "user", content: [{ type: "image", source: {} }] };
      const body = request(messages);
      const expected = capture(body);
      const parse = spyOn(JSON, "parse");
      const measured = capture(body, itemMemo);
      const parsedCharacters = parse.mock.calls.reduce((sum, [text]) => sum + text.length, 0);
      parse.mockRestore();
      expect(measured).toEqual(expected);
      expect(measured.contextParts!.map((part) => part.id)).toContain("tool_results");
      expect(parsedCharacters).toBeLessThan(long.length * 1.2);
    }
  });

  test("keeps no text, and only the items of the last request", () => {
    const itemMemo = createProviderRequestItemMemo();
    capture(request([...turn(1), ...turn(2)]), itemMemo);
    expect(itemMemo.items.size).toBe(4);
    expect(JSON.stringify([...itemMemo.items]).length).toBeLessThan(2_000);
    capture(request(turn(3)), itemMemo);
    expect(itemMemo.items.size).toBe(2);
  });

  test("a body that is not compact JSON is measured by its values, and a broken one is unavailable", () => {
    const itemMemo = createProviderRequestItemMemo();
    const messages = [...turn(1), ...turn(2)];
    const compact = capture(request(messages), itemMemo);
    const spaced = JSON.stringify(JSON.parse(request(messages)), null, 2);
    expect(capture(spaced, itemMemo)).toEqual({
      ...compact,
      providerRequest: { ...compact.providerRequest!, body: spaced },
    });
    const broken = request(messages).replace('"tool_use_id"', "tool_use_id");
    const { providerRequest, contextParts } = capture(broken, itemMemo);
    expect(providerRequest!.body).toBeNull();
    expect(providerRequest!.unavailableReason).toBe("The provider body is not a JSON object.");
    expect(contextParts).toBeNull();
  });
});
