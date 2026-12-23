import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { describe, expect, test } from "bun:test";
import { projectRejectedProviderArtifacts } from "../src/activities/run-input";
import {
  historyRowsToAppend,
  selectRejectedProviderArtifactHistoryIds,
} from "../src/activities/agent-turn";
import { opaqueProviderArtifactFingerprint } from "@opengeni/codex";

const reasoning = (id = "rs_1") => ({
  type: "reasoning",
  id,
  content: [{ type: "input_text", text: "durable reasoning summary" }],
  providerData: { encrypted_content: `opaque-${id}` },
});

const message = (text: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});

const toolSearchPair = () => [
  {
    type: "tool_search_call",
    call_id: "search-1",
    status: "completed",
    execution: "client",
    arguments: { query: "mail" },
  },
  {
    type: "tool_search_output",
    call_id: "search-1",
    status: "completed",
    execution: "client",
    tools: [{ type: "function", name: "codex_apps__gmail_search" }],
  },
];

describe("projectRejectedProviderArtifacts", () => {
  test("ordinary replay keeps every canonical row by reference", () => {
    const items = [reasoning(), message("answer"), ...toolSearchPair()];
    const rows = items.map((item) => ({ item }));
    const projected = projectRejectedProviderArtifacts(rows);

    expect(projected).toEqual(items);
    projected.forEach((item, index) => expect(item).toBe(items[index]));
  });

  test("provider rejection preserves reasoning content while removing rejected identity", () => {
    const rejectedAt = new Date("2026-08-04T00:00:00.000Z");
    const keptMessage = message("durable answer");
    const [searchCall, searchOutput] = toolSearchPair();
    const projected = projectRejectedProviderArtifacts([
      { item: reasoning("rs_rejected"), providerArtifactInvalidatedAt: rejectedAt },
      {
        item: { type: "compaction", encrypted_content: "opaque-compaction" },
        providerArtifactInvalidatedAt: rejectedAt,
      },
      { item: keptMessage, providerArtifactInvalidatedAt: rejectedAt },
      { item: searchCall!, providerArtifactInvalidatedAt: rejectedAt },
      { item: searchOutput!, providerArtifactInvalidatedAt: rejectedAt },
    ]);

    expect(projected).toHaveLength(4);
    expect(projected[0]).toEqual({
      type: "reasoning",
      content: [{ type: "input_text", text: "durable reasoning summary" }],
    });
    expect(projected.slice(1)).toEqual([keptMessage, searchCall, searchOutput]);
    expect((projected[2] as { execution: string }).execution).toBe("client");
    expect((projected[3] as { execution: string }).execution).toBe("client");
  });
});

describe("history reconciliation", () => {
  test("historical tool_search is treated as an ordinary persisted fact", () => {
    const existing = [message("old"), ...toolSearchPair()];
    const fresh = message("new");
    const reconciled = historyRowsToAppend(
      [...existing, fresh],
      existing.length,
      40,
      DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
    );

    expect(reconciled.rows).toEqual([{ position: 40, item: fresh }]);
    expect((existing[1] as { execution: string }).execution).toBe("client");
    expect((existing[2] as { execution: string }).execution).toBe("client");
  });

  test("a pre-existing opaque row omitted from the model view cannot authorize recovery", () => {
    const omitted = reasoning("rs-omitted");
    const retained = reasoning("rs-retained");
    const selected = selectRejectedProviderArtifactHistoryIds(
      [
        { id: "row-omitted", item: omitted, providerArtifactInvalidatedAt: null },
        { id: "row-retained", item: retained, providerArtifactInvalidatedAt: null },
      ],
      {
        knownHistoryItemIds: ["row-omitted", "row-retained"],
        historyItemIds: ["row-retained"],
      },
      [opaqueProviderArtifactFingerprint(omitted)!, opaqueProviderArtifactFingerprint(retained)!],
    );

    expect(selected).toEqual(["row-retained"]);
  });
});
