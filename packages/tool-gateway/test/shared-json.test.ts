import { describe, expect, test } from "bun:test";
import { isSharedJson, sharedJson, sharedJsonFrom } from "../src/index";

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

test("an object nobody holds is let go, and its JSON gets a new one", async () => {
  const count = 200;
  const refs: WeakRef<object>[] = [];
  (() => {
    for (let index = 0; index < count; index += 1)
      refs.push(new WeakRef(sharedJson(tool(`released-${index}`))));
  })();
  const kept = sharedJson(tool("kept"));
  const deadline = Date.now() + 5_000;
  const released = () => refs.filter((ref) => ref.deref() === undefined).length;
  while (released() < count / 2 && Date.now() < deadline) {
    await Bun.sleep(5);
    Bun.gc(true);
  }
  // A conservative collector may keep a few alive.
  expect(released()).toBeGreaterThanOrEqual(count / 2);
  expect(sharedJson(tool("kept"))).toBe(kept);
  for (let index = 0; index < count; index += 1)
    expect(sharedJson(tool(`released-${index}`))).toEqual(tool(`released-${index}`));
});
