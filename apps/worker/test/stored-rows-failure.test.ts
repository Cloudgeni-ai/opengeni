import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { StoredFileMismatchError } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { WorkspaceArchiveStorageError } from "@opengeni/storage";
import { storedRowsFailureAttributes } from "../src/activities/stored-rows-failure";

const chat = {
  accountId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003",
};

/** What reaches the log of a self-hosted server. */
function logged(attributes: Record<string, unknown>, level: "warn" | "info" = "warn") {
  const lines: string[] = [];
  const sink = level === "info" ? "log" : "warn";
  const original = console[sink];
  console[sink] = (line?: unknown) => lines.push(String(line));
  try {
    const observability = createObservability(
      {
        serviceName: "test",
        environment: "test",
        observabilityStructuredLogs: true,
        observabilityOtlpEndpoint: undefined,
        observabilityOtlpHeaders: undefined,
      } as never,
      { component: "worker-control" },
    );
    observability[level]("a pass", attributes as never);
  } finally {
    console[sink] = original;
  }
  return { text: lines.join("\n"), line: JSON.parse(lines[0]!) as Record<string, unknown> };
}

describe("the log of a chat whose rows could not be stored", () => {
  test("says which chat failed and that storage refused it, without any message", () => {
    const refused = Object.assign(new Error("secret"), { name: "ServiceUnavailable" });
    const { text, line } = logged(
      storedRowsFailureAttributes(
        chat,
        new WorkspaceArchiveStorageError("archive_hydration_failed", "secret", true, {
          cause: refused,
        }),
      ),
    );
    expect(line).toMatchObject({
      // left(encode(sha256(id::text::bytea), 'hex'), 16) in PostgreSQL
      sessionKey: createHash("sha256").update(chat.sessionId).digest("hex").slice(0, 16),
      errorClass: "StoredRowsOperationError",
      errorCode: "stored_rows_storage_failed",
      causeClass: "ServiceUnavailable",
    });
    for (const id of [chat.accountId, chat.workspaceId, chat.sessionId, "secret"]) {
      expect(text).not.toContain(id);
    }
  });

  test("tells storage, the database and different rows apart", () => {
    const attributes = (error: unknown) => storedRowsFailureAttributes(chat, error);
    const storage = (code: WorkspaceArchiveStorageError["code"]) =>
      attributes(new WorkspaceArchiveStorageError(code, "x", false));
    expect(storage("archive_object_missing").errorCode).toBe("stored_rows_object_missing");
    expect(storage("archive_hash_mismatch").errorCode).toBe("stored_rows_hash_mismatch");
    expect(storage("archive_hydration_failed")).toMatchObject({
      errorCode: "stored_rows_storage_failed",
      causeClass: "WorkspaceArchiveStorageError",
    });
    expect(attributes(new StoredFileMismatchError(3)).errorCode).toBe("stored_rows_different");
    const database = new Error("Failed query (secret)", {
      cause: Object.assign(new Error("secret"), { code: "57014" }),
    });
    const { text, line } = logged(attributes(database));
    expect(line).toMatchObject({ errorCode: "stored_rows_failed", sqlState: "57014" });
    expect(text).not.toContain("secret");
    expect(attributes("secret")).toMatchObject({
      errorCode: "stored_rows_failed",
      causeClass: "unknown",
    });
  });

  test("raw ids and other values than a hash or a class name are dropped", () => {
    const { line } = logged({
      errorClass: "StoredRowsOperationError",
      errorCode: "stored_rows_failed",
      sessionId: chat.sessionId,
      workspaceId: chat.workspaceId,
      sessionKey: chat.sessionId,
      causeClass: "Failed query: insert",
      sqlState: "a row",
    });
    for (const key of ["sessionId", "workspaceId", "sessionKey", "causeClass", "sqlState"]) {
      expect(line).not.toHaveProperty(key);
    }
  });

  test("a finished pass logs its counts", () => {
    const counts = {
      chats: 4,
      comparedFiles: 1,
      comparedRows: 2,
      comparedAnswers: 3,
      comparedChars: 5,
      differentRows: 0,
      differentAnswers: 0,
      movedFiles: 6,
      movedRows: 7,
      movedAnswers: 8,
      expiredFiles: 9,
      unfinishedFiles: 10,
      failedChats: 1,
    };
    expect(logged({ storage: "move", ...counts }, "info").line).toMatchObject({
      storage: "move",
      ...counts,
    });
  });
});
