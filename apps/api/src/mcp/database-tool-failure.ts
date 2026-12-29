import {
  TASK_NOTE_ACTIVE_RECORD_CAP,
  TASK_NOTE_LIST_MAX_LIMIT,
  TASK_NOTE_MAX_LIFETIME_DAYS,
  TASK_NOTE_REASON_MAX_BYTES,
  TASK_NOTE_TEXT_MAX_BYTES,
} from "@opengeni/contracts";
import {
  isDatabaseConnectionLoss,
  nestedPostgresSqlState,
  type TaskNoteOperation,
  type TaskNoteRefusedError,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import {
  McpServer,
  type RegisteredTool,
  type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { Implementation, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { readOnlySessionRefusal } from "../routes/session-history-imports";
import { listToolsFromPublishedSchemas, sharedToolSchema } from "./published-tool-schemas";
import {
  isSdkToolArgumentRejectionMessage,
  isToolRefusal,
  markToolRefusal,
  type ToolRefusal,
  toolRefusalResult,
} from "./tool-refusal";
import { accountForUndeclaredArguments } from "./undeclared-arguments";

/** Where a server logs failed calls and, when the host has metrics, counts undeclared arguments. */
export type FirstPartyServerSink = Pick<Observability, "error"> &
  Partial<Pick<Observability, "incrementCounter">>;

type ToolFailure = { code: string; message: string; retryable: boolean; sqlState?: string };

function toolFailureResult(failure: ToolFailure) {
  const envelope = { error: failure };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  };
}

const NOTE_KINDS = "finding, decision, blocker, ownership, artifact or handoff";

const NOT_DONE: Record<TaskNoteOperation, string> = {
  save: "Not saved",
  archive: "Not archived",
  replace: "Not replaced",
  list: "Notes were not listed",
};

const INVALID_INPUT: Record<TaskNoteOperation, string> = {
  save: `kind must be one of ${NOTE_KINDS}; text must be 1-${TASK_NOTE_TEXT_MAX_BYTES} UTF-8 bytes without leading or trailing whitespace; expiresInDays must be a whole number from 1 to ${TASK_NOTE_MAX_LIFETIME_DAYS}.`,
  archive: `expectedVersion must be 1, and reason must be 1-${TASK_NOTE_REASON_MAX_BYTES} UTF-8 bytes without leading or trailing whitespace.`,
  replace: `expectedReplacedVersion must be 1; replacementKind must be one of ${NOTE_KINDS}; replacementText must be 1-${TASK_NOTE_TEXT_MAX_BYTES} and reason 1-${TASK_NOTE_REASON_MAX_BYTES} UTF-8 bytes, both without leading or trailing whitespace; replacementExpiresInDays must be a whole number from 1 to ${TASK_NOTE_MAX_LIFETIME_DAYS}.`,
  list: `limit must be a whole number from 1 to ${TASK_NOTE_LIST_MAX_LIMIT}.`,
};

/**
 * What a refused task-note call means, in words the agent can act on. Built
 * only from the refusal's classification, never from the driver error, so no
 * SQL, parameter or note text reaches the caller.
 */
export function taskNoteRefusalResult(refusal: TaskNoteRefusedError) {
  const { operation, reason } = refusal;
  const notDone = NOT_DONE[operation];
  switch (reason) {
    case "active_note_limit":
      return markToolRefusal(
        toolFailureResult({
          code: "task_note_active_limit_reached",
          message: `${notDone}: this task tree already has ${TASK_NOTE_ACTIVE_RECORD_CAP} active notes, the most it can hold. Archive notes that are done with task_note_archive (task_notes_list shows them), then save again. Expired notes stop counting on their own.`,
          retryable: false,
        }),
      );
    case "invalid_input":
      return markToolRefusal(
        toolFailureResult({
          code: "task_note_invalid_input",
          message: `${notDone}: the input was rejected. ${INVALID_INPUT[operation]}`,
          retryable: false,
        }),
      );
    case "operation_conflict":
      return markToolRefusal(
        toolFailureResult({
          code: "task_note_operation_id_conflict",
          message: `${notDone}: this operationId was already used for a different task-note change (other input, or another turn or attempt). Use a fresh operationId; reuse one only to retry exactly the same call.`,
          retryable: false,
        }),
      );
    case "note_not_found":
      return markToolRefusal(
        toolFailureResult({
          code: "task_note_not_found",
          message: `${notDone}: no note with that ID exists in this task tree. Use a note ID from task_notes_list.`,
          retryable: false,
        }),
      );
    case "note_not_active":
      return markToolRefusal(
        toolFailureResult({
          code: "task_note_not_active",
          message: `${notDone}: that note is no longer active; it was already archived or replaced, or it expired. task_notes_list with includeArchived: true shows its current state.`,
          retryable: false,
        }),
      );
    case "attempt_not_authorized":
      return toolFailureResult({
        code: "task_note_not_authorized",
        message: `${notDone}: task notes can only be used from this session's current turn and attempt within a task tree visible to it, and this call could not confirm that (the turn may have been superseded, or the session is no longer available). Repeating the call from this attempt will be refused the same way.`,
        retryable: false,
      });
    case "transient":
      return toolFailureResult({
        code: "task_note_temporarily_unavailable",
        message:
          operation === "list"
            ? "Notes were not listed: the task-note store was briefly unavailable. Retry shortly."
            : "The task-note store was briefly unavailable, so this change may not have completed. Retry the exact same call with the same operationId: if it already went through, the retry returns the original result instead of applying it twice.",
        retryable: true,
      });
  }
}

const DATABASE_ERROR_NAMES = new Set(["DrizzleQueryError", "PostgresError", "DatabaseError"]);
// Drizzle's wrapper message is `Failed query: <sql>\nparams: <values>`; this
// also finds it when another error copied it into its own message.
const QUERY_ECHO = /Failed query/u;

/**
 * Whether the message the MCP SDK would put in the error result is a raw
 * database error. The SDK returns a thrown error's message verbatim, and a
 * Drizzle failure's message is the query and, without this repository's patch,
 * every parameter, which can hold the caller's own content. Errors that wrap
 * a database failure under their own message keep that message.
 */
function echoesDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; message?: unknown; query?: unknown };
  if (typeof record.name === "string" && DATABASE_ERROR_NAMES.has(record.name)) return true;
  if (typeof record.query === "string") return true;
  return typeof record.message === "string" && QUERY_ECHO.test(record.message);
}

const TRANSIENT_SQLSTATES = new Set(["40001", "40P01", "55P03"]);

/**
 * Why the database refused a call, by SQLSTATE, in words the caller can act on.
 * Only the class of refusal is named: never which table, column or value.
 */
function refusalReason(sqlState: string | null): string {
  switch (sqlState) {
    case "23505":
      return " because it conflicts with something that already exists";
    case "23503":
      return " because it refers to something that does not exist or is still in use";
    case "23502":
    case "23514":
    case "23P01":
      return " because the change breaks a rule the stored data must follow";
    case "22001":
      return " because a value is too long";
    case "42501":
      return " because this caller is not allowed to make it";
    default:
      return "";
  }
}

/**
 * The tool result for a first-party tool that failed with a raw database
 * error, or null when the error's own message is safe to show. It says what
 * kind of failure happened (read-only session, brief outage, refusal with its
 * SQLSTATE) and never repeats the query, its parameters or the driver message.
 */
export function databaseToolFailureResult(toolName: string, error: unknown) {
  if (!echoesDatabaseError(error)) return null;
  const readOnly = readOnlySessionRefusal(error);
  if (readOnly) {
    return markToolRefusal(
      toolFailureResult({
        code: `${toolName}_session_read_only`,
        message: readOnly.message,
        retryable: false,
      }),
    );
  }
  const sqlState = nestedPostgresSqlState(error);
  if (isDatabaseConnectionLoss(error) || (sqlState !== null && TRANSIENT_SQLSTATES.has(sqlState))) {
    return toolFailureResult({
      code: `${toolName}_temporarily_unavailable`,
      message:
        "The workspace database was briefly unavailable, so this call may not have completed. Retry it; if the tool takes an operationId or idempotency key, reuse the same one so a change that already went through is not applied twice.",
      retryable: true,
      ...(sqlState ? { sqlState } : {}),
    });
  }
  return toolFailureResult({
    code: `${toolName}_failed`,
    message: `The workspace database refused this call${refusalReason(sqlState)}${sqlState ? ` (SQLSTATE ${sqlState})` : ""}, so the tool failed. Retrying the identical call is unlikely to help.`,
    retryable: false,
    ...(sqlState ? { sqlState } : {}),
  });
}

/**
 * The MCP server every first-party tool surface is built on. The SDK returns a
 * thrown error's message verbatim, and a database error's message is its query
 * and every parameter, so a tool that fails with one returns
 * {@link databaseToolFailureResult} instead; the error itself goes only to the
 * server log. Any other thrown error behaves exactly as with the SDK.
 *
 * It is also the one place where a refusal is told apart from a failure: an
 * error result for a refused call (see {@link isToolRefusal}, and the SDK's
 * own input-schema refusals) carries the refusal mark in `_meta`, so the
 * worker records the call as `rejected`. The result's content and `isError`
 * are exactly what the SDK would return.
 *
 * Arguments a tool does not have never disappear unseen: see
 * {@link accountForUndeclaredArguments}.
 */
export class FirstPartyMcpServer extends McpServer {
  private listsPublishedSchemas = false;

  constructor(
    serverInfo: Implementation,
    private readonly failureLog: FirstPartyServerSink | undefined,
    /** The workspace every tool here acts in. */
    workspaceId: string,
    /** Asked at every call, before the tool runs: why it may not, or null. */
    private readonly callRefusal: ((toolName: string) => ToolRefusal | null) | null = null,
  ) {
    super(serverInfo);
    accountForUndeclaredArguments(this, workspaceId, failureLog);
    const sdk = this as unknown as {
      createToolError(message: string): { _meta?: Record<string, unknown> };
      executeToolHandler(tool: unknown, args: unknown, extra: unknown): Promise<unknown>;
    };
    // The SDK refuses arguments that do not match a tool's schema before the
    // tool runs, and builds that error result from the message alone. Mark it
    // as a refusal like the ones tools throw themselves.
    const createToolError = sdk.createToolError.bind(this);
    sdk.createToolError = (message) => {
      const result = createToolError(message);
      return isSdkToolArgumentRejectionMessage(message) ? markToolRefusal(result) : result;
    };
    // A tool that refuses a call throws; return the same error result the SDK
    // would make from it, marked so it is not counted as a tool failure. Tool
    // handlers themselves keep throwing.
    const executeToolHandler = sdk.executeToolHandler.bind(this);
    sdk.executeToolHandler = async (tool, args, extra) => {
      try {
        return await executeToolHandler(tool, args, extra);
      } catch (error) {
        if (error instanceof Error && isToolRefusal(error)) return toolRefusalResult(error);
        throw error;
      }
    };
  }

  override registerTool<
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const handler = cb as (...args: unknown[]) => unknown;
    const shared = {
      ...config,
      ...(config.inputSchema ? { inputSchema: sharedToolSchema(config.inputSchema) } : {}),
      ...(config.outputSchema ? { outputSchema: sharedToolSchema(config.outputSchema) } : {}),
    };
    const registered = super.registerTool(name, shared, (async (...args: unknown[]) => {
      const refusal = this.callRefusal?.(name);
      if (refusal) throw refusal;
      try {
        return await handler(...args);
      } catch (error) {
        const databaseFailure = databaseToolFailureResult(name, error);
        if (!databaseFailure) throw error;
        try {
          this.failureLog?.error(`First-party tool ${name} failed with a database error`, {
            error,
          });
        } catch {
          // The log is an observer; it never changes the tool result.
        }
        return databaseFailure;
      }
    }) as ToolCallback<InputArgs>);
    // The SDK sets its own list handler with the first tool.
    if (!this.listsPublishedSchemas) {
      this.listsPublishedSchemas = true;
      listToolsFromPublishedSchemas(this);
    }
    return registered;
  }
}
