import { describe, expect, test } from "bun:test";
import {
  ToolGatewayCatalog,
  ToolGatewayCatalogEntry,
  type ToolGatewayCatalogEntry as Entry,
} from "@opengeni/contracts";
import {
  catalogJsonBytes,
  digestCanonicalJson,
  digestToolGatewayCatalog,
  digestToolGatewayDefinition,
  hasKnownCatalogEntries,
  isKnownCatalogEntry,
  parseToolGatewayCatalog,
  parseVerifiedToolGatewayCatalog,
  perCatalogEntry,
  prepareToolGatewayDefinitions,
  sharedJson,
  withKnownCatalogEntries,
} from "../src/index";
import { admitCatalogEntry, KNOWN_CATALOG_ENTRIES_MAX_BYTES } from "../src/known-entries";
import { jsonTextDigest } from "../src/shared-json";

function entry(toolName: string, overrides: Record<string, unknown> = {}) {
  return {
    identity: { serverId: "docs", toolName },
    modelName: `docs__${toolName}`,
    codemodePath: ["docs", toolName],
    description: `Read ${toolName} — « é😀\ud800»`,
    inputSchema: {
      type: "object",
      // Index-like keys are listed first by JavaScript, whatever order they came in.
      properties: { z: { const: -0 }, "10": { enum: [null, true, 1.5] }, "2": {}, a: {} },
      required: ["z", "a"],
    },
    annotations: { readOnlyHint: true, vendor: { b: 1, a: [2] } },
    source: "mcp",
    approval: "none",
    ...overrides,
  };
}

function catalog(entries: unknown[]) {
  return {
    version: 1 as const,
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    generation: 3,
    createdAt: "2026-08-09T12:00:00.000Z",
    entries: entries as Entry[],
  };
}

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { issues?: unknown }).issues ?? String(error);
  }
  throw new Error("expected a refusal");
};

describe("catalog entries validated once", () => {
  test("the same JSON gives the same frozen entry, equal to what the contract returns", () => {
    const first = admitCatalogEntry(entry("same"));
    expect(admitCatalogEntry(structuredClone(entry("same")))).toBe(first);
    expect(admitCatalogEntry(first)).toBe(first);
    expect(JSON.stringify(first)).toBe(
      JSON.stringify(ToolGatewayCatalogEntry.parse(entry("same"))),
    );
    const frozen = (value: unknown): boolean =>
      typeof value !== "object" ||
      value === null ||
      (Object.isFrozen(value) && Object.values(value).every(frozen));
    expect(frozen(first)).toBe(true);
    // One character apart is another entry.
    expect(admitCatalogEntry(entry("same", { description: "Read same" }))).not.toBe(first);
  });

  test("a definition with shared schemas is the same entry as one with its own", () => {
    const { inputSchema, ...rest } = entry("shares");
    const outputSchema = { type: "object", properties: { b: {}, a: {} } };
    const own = { ...rest, inputSchema, outputSchema };
    const { i, o } = sharedJson({ i: inputSchema, o: outputSchema });
    const first = admitCatalogEntry({ ...rest, inputSchema: i, outputSchema: o });
    expect(admitCatalogEntry(structuredClone(own))).toBe(first);
    const plain = JSON.parse(JSON.stringify(own));
    expect(JSON.stringify(first)).toBe(JSON.stringify(ToolGatewayCatalogEntry.parse(plain)));
    // Neither a schema's text nor its digest, nor the other schema, stands in for it.
    const digest = jsonTextDigest(JSON.stringify(i));
    expect(() => admitCatalogEntry({ ...rest, inputSchema: digest, outputSchema: o })).toThrow();
    expect(admitCatalogEntry({ ...rest, outputSchema: i, inputSchema: o })).not.toBe(first);
    const reordered = sharedJson({ type: "object", properties: { a: {}, b: {} } });
    const other = admitCatalogEntry({ ...rest, inputSchema: i, outputSchema: reordered });
    expect(JSON.stringify(other.outputSchema)).toBe(JSON.stringify(reordered));
  });

  test("a caller that changes its definition afterwards changes nothing admitted", () => {
    const input = entry("detached");
    const admitted = admitCatalogEntry(input);
    const before = JSON.stringify(admitted);
    (input.inputSchema.properties.a as Record<string, unknown>).type = "number";
    expect(JSON.stringify(admitted)).toBe(before);
    expect(admitCatalogEntry(input)).not.toBe(admitted);
    expect(JSON.stringify(admitCatalogEntry(input).inputSchema)).toBe(
      JSON.stringify(input.inputSchema),
    );
  });

  test("values JSON would drop or change are refused as before, also after their JSON twin", () => {
    const twin = admitCatalogEntry(entry("strict", { inputSchema: {} }));
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const input of [
      entry("strict", { inputSchema: { a: undefined } }),
      entry("strict", { inputSchema: { a: () => 1 } }),
      entry("strict", { inputSchema: { a: NaN } }),
      entry("strict", { inputSchema: { a: new Date(0) } }),
      entry("strict", { inputSchema: { a: 1n } }),
      entry("strict", { inputSchema: { a: new Array(2) } }),
      entry("strict", { inputSchema: {}, execute: () => 1 }),
      entry("strict", { inputSchema: {}, extra: undefined }),
      entry("strict", { inputSchema: {}, modelName: "" }),
      null,
      "entry",
      [],
    ]) {
      expect(refusal(() => admitCatalogEntry(input))).toEqual(
        refusal(() => ToolGatewayCatalogEntry.parse(input)),
      );
    }
    expect(() => admitCatalogEntry(entry("strict", { inputSchema: cycle }))).toThrow();
    // An absent optional field may be spelled out.
    expect(admitCatalogEntry(entry("strict", { inputSchema: {}, title: undefined }))).toBe(twin);
  });

  test("an entry the contract accepts although it isn't JSON stays the caller's own", () => {
    const annotations = { observedAt: new Date(0), readOnlyHint: undefined };
    const own = admitCatalogEntry(entry("own", { annotations }));
    expect(isKnownCatalogEntry(own)).toBe(false);
    expect(Object.isFrozen(own)).toBe(false);
    const mixed = catalog([entry("other"), own]);
    expect(withKnownCatalogEntries(mixed)).toBe(mixed);
    const [prepared] = prepareToolGatewayDefinitions([
      { ...entry("own", { annotations }), execute: async () => ({ content: [] }) } as never,
    ]).entries;
    expect(prepared!.annotations!.observedAt).toBe(annotations.observedAt);
  });

  test("catalog digests and sizes are those of the whole text", () => {
    for (const entries of [
      [],
      [entry("one")],
      [entry("one"), entry("two", { title: undefined }), entry("three", { outputSchema: {} })],
    ]) {
      const unsigned = catalog(entries);
      const { createdAt: _createdAt, ...authoritative } = unsigned;
      const digest = digestCanonicalJson(authoritative);
      const known = withKnownCatalogEntries(unsigned) as typeof unsigned;
      expect(digestToolGatewayCatalog(unsigned)).toBe(digest);
      expect(digestToolGatewayCatalog(known)).toBe(digest);
      const text = JSON.stringify({ ...unsigned, digest });
      expect(catalogJsonBytes({ ...known, digest })).toBe(Buffer.byteLength(text));
      const plain = JSON.stringify(ToolGatewayCatalog.parse(JSON.parse(text)));
      const parsed = parseVerifiedToolGatewayCatalog(withKnownCatalogEntries(JSON.parse(text)));
      expect(JSON.stringify(parsed)).toBe(plain);
      expect(hasKnownCatalogEntries(parsed)).toBe(true);
      // A reader that didn't ask for shared entries gets its own, to change as it likes.
      const own = parseVerifiedToolGatewayCatalog(JSON.parse(text));
      expect(JSON.stringify(own)).toBe(plain);
      for (const one of own.entries) one.description = "changed";
    }
    const scope = { accountId: "a", workspaceId: "w" };
    const one = ToolGatewayCatalogEntry.parse(entry("one"));
    expect(digestToolGatewayDefinition(scope, admitCatalogEntry(entry("one")))).toBe(
      digestCanonicalJson({ domain: "opengeni.tool-definition", version: 1, ...scope, entry: one }),
    );
  });

  test("a catalog the contract refuses is refused with the same issues", () => {
    const digest = "0".repeat(64);
    for (const input of [
      null,
      {},
      { ...catalog([entry("a"), entry("a")]), digest },
      { ...catalog([entry("a"), entry("b", { modelName: "docs__a" })]), digest },
      { ...catalog([entry("a"), entry("b", { inputSchema: { a: undefined } })]), digest },
      { ...catalog([entry("a")]), digest, extra: 1 },
      { ...catalog([entry("a")]), digest, generation: 0 },
      { ...catalog(Array.from({ length: 4_097 }, (_, index) => entry(`t${index}`))), digest },
    ]) {
      expect(refusal(() => parseToolGatewayCatalog(withKnownCatalogEntries(input)))).toEqual(
        refusal(() => ToolGatewayCatalog.parse(input)),
      );
    }
  });

  test("the lookup stays within its size and forgets the least recently used first", () => {
    const text = "x".repeat(30_000);
    const large = (index: number) => entry(`large_${index}`, { description: text });
    const kept = admitCatalogEntry(large(0));
    const forgotten = admitCatalogEntry(large(1));
    const count = Math.ceil(KNOWN_CATALOG_ENTRIES_MAX_BYTES / 30_000) + 2;
    for (let index = 2; index < count; index += 1) {
      admitCatalogEntry(large(index));
      admitCatalogEntry(large(0));
    }
    expect(admitCatalogEntry(large(0))).toBe(kept);
    const again = admitCatalogEntry(large(1));
    expect(again).not.toBe(forgotten);
    expect(again).toEqual(forgotten);
    // What was remembered about a forgotten entry stays with the entry.
    expect(isKnownCatalogEntry(forgotten)).toBe(true);
  });

  test("a derived value is computed once per known entry, every time for any other object", () => {
    let computed = 0;
    const names = perCatalogEntry((one) => `${one.modelName}:${(computed += 1)}`);
    const known = admitCatalogEntry(entry("derived"));
    expect([names(known), names(known)]).toEqual(["docs__derived:1", "docs__derived:1"]);
    const other = structuredClone(known);
    expect([names(other), names(other)]).toEqual(["docs__derived:2", "docs__derived:3"]);
  });
});
