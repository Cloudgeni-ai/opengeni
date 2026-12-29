import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { setRlsContext, type Database } from "../src/index";

// Pure (no docker): the RLS-context hardening fails LOUD on a missing account id
// instead of letting a blank GUC silently scope every read to zero rows — the
// phantom "no active subscription" failure mode this change set targets.

describe("setRlsContext input guard", () => {
  function dbThatMustNotExecute(): Database {
    return {
      execute: async () => {
        throw new Error("db.execute must not be reached for an invalid accountId");
      },
    } as unknown as Database;
  }

  test("rejects an empty accountId before issuing any query", async () => {
    await expect(setRlsContext(dbThatMustNotExecute(), { accountId: "" })).rejects.toThrow(
      /non-empty accountId/,
    );
  });

  test("rejects a blank/whitespace accountId", async () => {
    await expect(setRlsContext(dbThatMustNotExecute(), { accountId: "   " })).rejects.toThrow(
      /non-empty accountId/,
    );
  });

  test("rejects a non-string accountId", async () => {
    await expect(
      setRlsContext(dbThatMustNotExecute(), { accountId: undefined as unknown as string }),
    ).rejects.toThrow();
  });
});

describe("setRlsContext query budget", () => {
  test("applies the base tenant and protocol context in one database round trip", async () => {
    let executeCalls = 0;
    let executedQuery: SQL | undefined;
    const accountId = "00000000-0000-0000-0000-000000000001";
    const workspaceId = "00000000-0000-0000-0000-000000000002";
    const db = {
      execute: async (query: SQL) => {
        executeCalls += 1;
        executedQuery = query;
        // The same statement reads the applied tenant back.
        return [
          { resolved_account_id: accountId, account_id: accountId, workspace_id: workspaceId },
        ];
      },
    } as unknown as Database;

    await setRlsContext(db, { accountId, workspaceId });

    expect(executeCalls).toBe(1);
    // The statement is composed from nested SQL fragments; collect their text.
    const text = (chunks: readonly unknown[]): string =>
      chunks
        .map((chunk) => {
          if (typeof chunk !== "object" || chunk === null) return "";
          if ("queryChunks" in chunk) return text(chunk.queryChunks as readonly unknown[]);
          if ("value" in chunk && Array.isArray(chunk.value)) return chunk.value.join("");
          return "";
        })
        .join("");
    const queryText = text(executedQuery?.queryChunks ?? []);
    expect(queryText).toContain("set_config('opengeni.account_id'");
    expect(queryText).toContain("set_config('opengeni.workspace_id'");
    expect(queryText).toContain("set_config('opengeni.lossless_content_writer'");
    expect(queryText).toContain("set_config('opengeni.sandbox_recovery_protocol_v2'");
    expect(queryText).toContain("set_config('opengeni.pending_tool_event_output_v1'");
    expect(queryText).toContain("set_config('opengeni.session_variable_set_attachments_v1'");
    expect(queryText).toContain("set_config('opengeni.site_session_audience_v1'");
    expect(queryText).toContain("set_config('opengeni.file_read_through_session_v1'");
    expect(queryText).toContain("set_config('opengeni.agent_root_session_id'");
    expect(queryText).toContain("set_config('opengeni.site_id'");
    expect(queryText).toContain("set_config('opengeni.site_viewer_principal'");
    // Request transactions must not pay for JIT compilation (RLS inflates cost estimates).
    expect(queryText).toContain("set_config('jit', 'off', true)");
  });
});
