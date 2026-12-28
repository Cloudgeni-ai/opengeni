import { describe, expect, spyOn, test } from "bun:test";
import {
  isSharedJson,
  jsonTextBytes,
  knownJsonText,
  sharedJson,
  sharedJsonFrom,
} from "../src/index";
import { jsonTextDigest, sharedJsonCount } from "../src/shared-json";

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { z: { type: "string" }, a: { type: "number" } } },
});

describe("sharedJson", () => {
  test("equal JSON is one frozen object, detached from every caller's own", () => {
    const own = tool("equal");
    const first = sharedJson(own);
    const second = sharedJson(tool("equal"));
    expect(second).toBe(first);
    expect(first).not.toBe(own);
    expect(Object.isFrozen(own)).toBe(false);
    own.inputSchema.properties.z.type = "changed";
    expect(first).toEqual(tool("equal"));
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.inputSchema.properties.z)).toBe(true);
    // Its own result, passed in again, costs nothing and changes nothing.
    expect(sharedJson(first)).toBe(first);
  });

  test("any difference keeps values apart, the order of keys included", () => {
    const first = sharedJson(tool("different"));
    expect(sharedJson(tool("different-2"))).not.toBe(first);
    const { name, ...rest } = tool("different");
    const reordered = sharedJson({ ...rest, name });
    expect(reordered).not.toBe(first as unknown);
    expect(JSON.stringify(reordered)).toBe(JSON.stringify({ ...rest, name }));
    expect(JSON.stringify(first)).toBe(JSON.stringify(tool("different")));
  });

  test("text JSON must escape comes back unchanged", () => {
    const value = { "\u2028": 'a"\\\ud800 é 漢 \u0000', __proto__x: [[], {}, null, -1.5e300] };
    expect(sharedJson(value)).toEqual(value);
    const named = JSON.parse('{"__proto__":{"a":1},"10":1,"2":2}') as object;
    expect(JSON.stringify(sharedJson(named))).toBe(JSON.stringify(named));
  });

  test("a value JSON would change is returned as it came", () => {
    const run = () => undefined;
    for (const value of [
      { a: undefined },
      { a: Number.NaN },
      { a: new Date(0) },
      { a: run },
      { a: new Map([["b", 1]]) },
      // eslint-disable-next-line no-sparse-arrays
      { a: [1, , 2] },
    ]) {
      expect(sharedJson(value)).toBe(value as never);
      expect(isSharedJson(value)).toBe(false);
      expect(Object.isFrozen(value)).toBe(false);
    }
    let deep: Record<string, unknown> = {};
    const outer = deep;
    for (let depth = 0; depth < 200_000; depth += 1) deep = deep.a = {};
    expect(sharedJson(outer)).toBe(outer);
    for (const value of ["text", 1, null, undefined])
      expect(sharedJson(value)).toBe(value as never);
  });
});

describe("sharedJsonFrom", () => {
  test("derives once per source and recipe, and freezes the result", () => {
    let made = 0;
    const source = sharedJson(tool("derived"));
    const derive = (recipe: string) =>
      sharedJsonFrom(source, recipe, () => {
        made += 1;
        return { ...source, name: `${recipe}__${source.name}` };
      });
    const first = derive("one");
    expect(derive("one")).toBe(first);
    expect(made).toBe(1);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.inputSchema).toBe(source.inputSchema);
    expect(derive("two").name).toBe("two__derived");
    expect(made).toBe(2);
    // Something derived is a source like any other.
    const again = sharedJsonFrom(first, "more", () => ({ ...first, title: "More" }));
    expect(sharedJsonFrom(first, "more", () => ({ ...first, title: "Never" }))).toBe(again);
  });

  test("a source that isn't shared is derived anew and stays the caller's own", () => {
    const source = tool("own");
    const make = () => ({ ...source });
    const first = sharedJsonFrom(source, "same", make);
    expect(sharedJsonFrom(source, "same", make)).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(false);
  });

  test("a derivation that changes nothing gives the shared object back", () => {
    const source = sharedJson(tool("unchanged"));
    expect(sharedJsonFrom(source, "nothing", () => source)).toBe(source);
    expect(sharedJson(tool("unchanged"))).toBe(source);
  });
});

describe("what is known about a shared object's text", () => {
  const odd = {
    text: 'a"\\\n\u2028 é 漢 😀 \ud800',
    "é😀": [1, -0, 1.5e300, null, true, "ø"],
    empty: {},
    list: [],
    nested: { "\udc00": { deep: ["漢", { a: 1 }] } },
  };
  const describeText = (value: unknown) => {
    const text = JSON.stringify(value);
    return {
      length: text.length,
      nonAscii: [...Array(text.length).keys()].filter((at) => text.charCodeAt(at) > 0x7f).length,
      bytes: Buffer.byteLength(text, "utf8"),
    };
  };

  test("is what its JSON says, for a derived one and for its parts too", () => {
    const source = sharedJson(odd);
    const derived = sharedJsonFrom(source, "é", () => ({
      ...source,
      added: { "ny é": ["å"] },
      text: "ø",
    }));
    const none = sharedJson({});
    const list = sharedJson(["é", { a: 1 }]);
    expect(knownJsonText(derived)).toEqual(describeText(derived));
    for (const part of [
      source,
      none,
      list,
      source.nested,
      source["é😀"],
      source.empty,
      source.list,
      derived.added,
    ]) {
      expect(knownJsonText(part)).toEqual({
        ...describeText(part),
        digest: jsonTextDigest(JSON.stringify(part)),
      });
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(Object.isFrozen(derived.added["ny é"])).toBe(true);
  });

  test("is not known for the caller's own objects or for what isn't JSON", () => {
    expect(knownJsonText(odd)).toBeUndefined();
    expect(knownJsonText(odd.nested)).toBeUndefined();
    const source = sharedJson(tool("has more"));
    const since = new Date(0);
    const derived = sharedJsonFrom(source, "since", () => ({ ...source, since }));
    expect(knownJsonText(derived)).toBeUndefined();
    expect(jsonTextBytes(derived)).toBe(Buffer.byteLength(JSON.stringify(derived)));
  });

  test("gives the size of a value without writing the shared objects out", () => {
    const shared = [sharedJson(odd), sharedJson(tool("size"))];
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null");
    for (const value of [shared[0], shared, [...shared, odd], [], [undefined], odd, "é", undefined])
      expect(jsonTextBytes(value)).toBe(size(value));
    const written = spyOn(JSON, "stringify");
    try {
      jsonTextBytes(shared);
      expect(written).not.toHaveBeenCalled();
    } finally {
      written.mockRestore();
    }
  });
});

const collect = async (until: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!until() && Date.now() < deadline) {
    await Bun.sleep(5);
    Bun.gc(true);
  }
};

test("an object nobody holds is let go, and leaves nothing in the table", async () => {
  const count = 200;
  const kept = sharedJson(tool("kept"));
  const refs: WeakRef<object>[] = [];
  (() => {
    for (let index = 0; index < count; index += 1) {
      const source = sharedJson(tool(`released-${index}`));
      refs.push(new WeakRef(source));
      refs.push(new WeakRef(sharedJsonFrom(source, "copy", () => ({ ...source, copy: true }))));
    }
  })();
  const full = sharedJsonCount();
  const alive = () => refs.filter((ref) => ref.deref() !== undefined).length;
  await collect(() => alive() <= count && sharedJsonCount() <= full - 2 * count + alive());
  // A conservative collector may keep a few alive.
  expect(alive()).toBeLessThanOrEqual(count);
  expect(sharedJsonCount()).toBeLessThanOrEqual(full - 2 * count + alive());
  expect(sharedJson(tool("kept"))).toBe(kept);
});

test("an object made again before the old one is cleared stays the only one", async () => {
  const count = 200;
  const refs: WeakRef<object>[] = [];
  (() => {
    for (let index = 0; index < count; index += 1)
      refs.push(new WeakRef(sharedJson(tool(`again-${index}`))));
  })();
  let gone: number[] = [];
  await collect(() => {
    // No await from here: the old objects are gone, their clearing still waits.
    gone = refs.flatMap((ref, index) => (ref.deref() === undefined ? [index] : []));
    return gone.length > 0;
  });
  const again = refs.map((_, index) => sharedJson(tool(`again-${index}`)));
  expect(gone.length).toBeGreaterThan(0);
  for (let round = 0; round < 10; round += 1) {
    await Bun.sleep(5);
    Bun.gc(true);
  }
  for (const [index, value] of again.entries()) {
    expect(value).toEqual(tool(`again-${index}`));
    expect(sharedJson(tool(`again-${index}`))).toBe(value);
  }
});
