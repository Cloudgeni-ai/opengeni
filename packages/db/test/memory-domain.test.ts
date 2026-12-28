import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  estimateMemoryTokens,
  hashMemoryText,
  isMemoryTextTooLong,
  MEMORY_TEXT_MAX_CHARS,
  normalizeMemoryText,
  memoryTextForStorage,
  selectWorkspaceMemoryBlockRecords,
  shortMemoryId,
  WORKSPACE_MEMORY_BLOCK_HEADER_POPULATED,
  WORKSPACE_MEMORY_BLOCK_TOKEN_BUDGET,
  type MemoryBlockRecord,
} from "../src/memory-domain";

describe("normalizeMemoryText", () => {
  test("collapses whitespace, trims, lowercases", () => {
    expect(normalizeMemoryText("  Deploy   from\tMAIN\nonly  ")).toBe("deploy from main only");
  });

  test("is idempotent", () => {
    const once = normalizeMemoryText("Foo\t Bar  BAZ");
    expect(normalizeMemoryText(once)).toBe(once);
  });

  test("matches the migration-0045 SQL normalization (collapse -> trim -> lower)", () => {
    // SQL: lower(btrim(regexp_replace(text, '\\s+', ' ', 'g'))). Replicated here as
    // the parity oracle; if the app and this diverge, exact-dedup silently misses.
    const sqlEquivalent = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
    for (const sample of [
      "  A  b\tC  ",
      "already normal",
      "MixedCase\nLines",
      "\n\ttrailing\t\n",
    ]) {
      expect(normalizeMemoryText(sample)).toBe(sqlEquivalent(sample));
    }
  });
});

describe("hashMemoryText", () => {
  test("hashes the normalized text with sha256 hex (migration parity)", () => {
    const text = "  Staging  deploys FROM main  ";
    const expected = createHash("sha256").update(normalizeMemoryText(text), "utf8").digest("hex");
    expect(hashMemoryText(text)).toBe(expected);
  });

  test("differently-formatted equivalents collide (dedup key)", () => {
    expect(hashMemoryText("Deploy from main only")).toBe(
      hashMemoryText("  deploy   from\tmain   only "),
    );
  });

  test("distinct facts do not collide", () => {
    expect(hashMemoryText("Deploy from main")).not.toBe(hashMemoryText("Deploy from staging"));
  });
});

describe("memoryTextForStorage", () => {
  test("preserves control characters, whitespace, and newlines exactly", () => {
    const input = "line one\u0000\u0007\nline two\ttabbed";
    expect(memoryTextForStorage(input)).toBe(input);
  });

  test("preserves token-shaped strings, headers, assignments, URLs, and PEM-looking text", () => {
    const token = ["sk", "live", "synthetic", "123456"].join("_");
    const header = ["Author", "ization: Bearer ", token].join("");
    const assignment = ["api", "_key=", token].join("");
    const url = `https://example.invalid/path?credential=${token}`;
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "synthetic-body-123456",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const input = [header, assignment, url, pem].join("\n");

    expect(memoryTextForStorage(input)).toBe(input);
  });

  test("leaves ordinary text unchanged", () => {
    const input = "Prefer Terraform over Pulumi for new infra.";
    expect(memoryTextForStorage(input)).toBe(input);
  });
});

describe("isMemoryTextTooLong / estimateMemoryTokens / shortMemoryId", () => {
  test("cap is exclusive at the max", () => {
    expect(isMemoryTextTooLong("x".repeat(MEMORY_TEXT_MAX_CHARS))).toBe(false);
    expect(isMemoryTextTooLong("x".repeat(MEMORY_TEXT_MAX_CHARS + 1))).toBe(true);
  });

  test("token estimate is UTF-8 bytes/4 rounded up", () => {
    expect(estimateMemoryTokens("")).toBe(0);
    expect(estimateMemoryTokens("abcd")).toBe(1);
    expect(estimateMemoryTokens("abcde")).toBe(2);
    expect(estimateMemoryTokens("🧠")).toBe(1);
    expect(estimateMemoryTokens("🧠a")).toBe(2);
  });

  test("short id is the first 8 chars of the uuid", () => {
    expect(shortMemoryId("3f9a1b2c-1234-4abc-8def-0123456789ab")).toBe("3f9a1b2c");
  });
});

describe("selectWorkspaceMemoryBlockRecords", () => {
  const record = (index: number, over: Partial<MemoryBlockRecord> = {}): MemoryBlockRecord => ({
    id: `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
    kind: "semantic",
    text: `Fact number ${index}`,
    pinned: false,
    ...over,
  });
  const oversized = "oversized ".repeat(WORKSPACE_MEMORY_BLOCK_TOKEN_BUDGET * 2);

  test("episodic records are never selected", () => {
    expect(selectWorkspaceMemoryBlockRecords([record(1, { kind: "episodic" })])).toEqual([]);
    const kept = [
      record(1, { kind: "preference" }),
      record(2),
      record(3, { kind: "procedural" }),
      record(4, { kind: "decision" }),
    ];
    expect(selectWorkspaceMemoryBlockRecords([...kept, record(5, { kind: "episodic" })])).toEqual(
      kept,
    );
  });

  test("drops whole records once the token budget is used up", () => {
    // Each record is about 50 tokens, so 400 of them overflow the budget.
    const many = Array.from({ length: 400 }, (_, index) =>
      record(index, { text: `Fact number ${index}: ${"detail ".repeat(30)}`.trim() }),
    );
    const selected = selectWorkspaceMemoryBlockRecords(many);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected).toEqual(many.slice(0, selected.length));
    const tokens = (records: readonly MemoryBlockRecord[]) =>
      estimateMemoryTokens(WORKSPACE_MEMORY_BLOCK_HEADER_POPULATED) +
      records.reduce((sum, { text }) => sum + estimateMemoryTokens(`- [00000000] ${text}`), 0);
    expect(tokens(selected)).toBeLessThanOrEqual(WORKSPACE_MEMORY_BLOCK_TOKEN_BUDGET);
    expect(tokens(selected)).toBeGreaterThan(WORKSPACE_MEMORY_BLOCK_TOKEN_BUDGET * 0.9);
  });

  test("a record over the whole budget is skipped, and later ones still fill it", () => {
    expect(selectWorkspaceMemoryBlockRecords([record(1, { text: oversized })])).toEqual([]);
    const before = record(1);
    const after = record(3);
    expect(
      selectWorkspaceMemoryBlockRecords([before, record(2, { text: oversized }), after]),
    ).toEqual([before, after]);
  });

  test("keeps the pinned-first order it is given", () => {
    const pinned = record(9, { kind: "preference", pinned: true });
    const unpinned = record(1, { kind: "preference" });
    expect(selectWorkspaceMemoryBlockRecords([pinned, unpinned])).toEqual([pinned, unpinned]);
  });
});
