import { expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { ToolCallError } from "@openai/agents";
import {
  DatabaseTransactionError,
  SessionEventPersistenceError,
  KnowledgeLearningScopeChangedError,
} from "@opengeni/db";
import { RoutingMutationOutcomeUnknownError } from "@opengeni/runtime";
import { MandatoryHistoryPersistenceError } from "../src/activities/agent-turn/quiescence";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { postClaimDatabaseRecoveryFailure } from "../src/activities/agent-turn/errors/database";

test("unwrapped database failures retain SQLSTATE and identifiers without expanding nested content", () => {
  const driver = Object.assign(
    new Error("connection detail postgresql://fixture:synthetic@db.example.test/runtime"),
    {
      name: "PostgresError",
      code: "42501",
      severity: "ERROR",
      schema_name: "public",
      table_name: "session_turns",
      constraint_name: "accepted_authority",
      routine: "exec_stmt_raise",
      detail: "private nested query values",
      hint: "private nested hint",
      where: [
        "PL/pgSQL function accept_turn_authority(uuid) line 12 at RAISE",
        "SQL statement \"SELECT accept_turn_authority('private literal')\"",
        "PL/pgSQL function claim_turn_attempt() line 4 at PERFORM",
      ].join("\n"),
    },
  );
  const outer = Object.assign(
    new Error("Failed query containing fixture-value", { cause: driver }),
    {
      code: "E1234",
      query: "INSERT INTO runtime_records (payload) VALUES ($1)",
      params: ["private parameter"],
    },
  );
  expect(agentRunFailurePayload(outer)).toEqual({
    error: "A database error occurred.",
    code: "db_failure",
    sqlState: "42501",
    database: {
      severity: "ERROR",
      schema: "public",
      table: "session_turns",
      constraint: "accepted_authority",
      routine: "exec_stmt_raise",
      // The refusing check is identifiable after the fact, without its SQL.
      plpgsql: ["accept_turn_authority:12", "claim_turn_attempt:4"],
    },
  });
  expect(JSON.stringify(agentRunFailurePayload(outer))).not.toContain("private literal");
});

test("plain domain failures and provider retry classification stay unchanged", () => {
  expect(agentRunFailurePayload(new Error("Domain rejected this operation"))).toEqual({
    error: "Domain rejected this operation",
  });
  const rateLimit = Object.assign(new Error("Too Many Requests"), { status: 429 });
  expect(agentRunFailurePayload(rateLimit)).toMatchObject({
    code: "provider_rate_limited",
    retryable: true,
  });
  expect(agentRunFailurePayload(rateLimit)).not.toHaveProperty("database");
});

test("incompatible frozen learning is actionable, non-retryable and contains no database details", () => {
  const error = new KnowledgeLearningScopeChangedError(
    rawDatabaseFailure("42501", "Learning scope changed after acceptance"),
  );
  expect(agentRunFailurePayload(error)).toEqual({
    error:
      "This turn's Knowledge scope no longer matches this chat. Send a new message to continue with the current settings.",
    code: "knowledge_learning_scope_changed",
    retryable: false,
  });
});

test("database transport failures add no raw driver cause or automatic retry", () => {
  const failure = Object.assign(new Error("Original database operation failed"), {
    cause: Object.assign(new Error("postgresql://fixture:synthetic@db.example.test/runtime"), {
      code: "CONNECTION_CLOSED",
    }),
  });
  expect(agentRunFailurePayload(failure)).toEqual({ error: failure.message });
});

test("five-character application codes do not become database diagnostics", () => {
  const domain = Object.assign(new Error("External domain failure"), { code: "E1234" });
  expect(agentRunFailurePayload(domain)).toEqual({ error: domain.message });
  Object.assign(domain, { severity: "ERROR", cause: domain });
  expect(agentRunFailurePayload(domain)).toEqual({ error: domain.message });
  const driver = Object.assign(new Error("PostgreSQL custom condition"), {
    name: "PostgresError",
    code: "E1234",
    severity: "ERROR",
    routine: "exec_stmt_raise",
  });
  expect(agentRunFailurePayload(driver)).toEqual({
    error: "A database error occurred.",
    code: "db_failure",
    sqlState: "E1234",
    database: { severity: "ERROR", routine: "exec_stmt_raise" },
  });
});

function rawDatabaseFailure(sqlState: string, message = "transaction aborted") {
  const driver = Object.assign(new Error(message), {
    name: "PostgresError",
    code: sqlState,
    severity: "ERROR",
    routine: "DeadLockReport",
  });
  return new DrizzleQueryError(
    "INSERT INTO runtime_records (payload) VALUES ($1)",
    ["fixture-value"],
    driver,
  );
}

const identity = {
  turnId: "10000000-0000-4000-8000-000000000001",
  triggerEventId: "10000000-0000-4000-8000-000000000002",
  executionGeneration: 2,
};

test("running-turn outages use structured database causes through SDK and history wrappers", () => {
  for (const code of [
    "ECONNREFUSED",
    "ECONNRESET",
    "CONNECT_TIMEOUT",
    "53300",
    "57P01",
    "57P02",
    "57P03",
    "08006",
    "08001",
  ]) {
    const driver = Object.assign(new Error("private driver detail"), {
      code,
      ...(code.length === 5 ? { name: "PostgresError" } : {}),
    });
    const orm = new DrizzleQueryError("select account_id from workspaces", ["private"], driver);
    const persistence = new SessionEventPersistenceError(
      {
        code: "db_failure",
        sqlState: code.length === 5 ? code : null,
        stage: "session_events.append_for_turn_attempt",
        eventTypes: ["agent.reasoning.delta"],
        correlationId: "test-db-outage",
        attempts: 1,
        retryOutcome: "not_retryable",
        database: {},
      },
      orm,
    );
    for (const error of [
      orm,
      persistence,
      new ToolCallError("Failed to run function tools", orm),
      new ToolCallError("Failed to run function tools", persistence),
      new MandatoryHistoryPersistenceError("history_append", persistence),
    ]) {
      const failure = postClaimDatabaseRecoveryFailure({
        error,
        ...identity,
        requireDatabaseProvenance: true,
      });
      expect(failure).toMatchObject({
        type: "OpenGeniPostClaimDatabaseRecovery",
        nonRetryable: true,
        details: [{ ...identity, code: "db_failure" }],
      });
      expect(JSON.stringify(failure)).not.toContain("private");
      expect(JSON.stringify(failure)).not.toContain("select account_id");
    }
  }
});

test("running-turn recovery rejects permanent errors, provider sockets and message lookalikes", () => {
  const uncertain = new RoutingMutationOutcomeUnknownError("execCommand", "outcome unknown", {
    cause: rawDatabaseFailure("57P01"),
  });
  for (const error of [
    uncertain,
    new ToolCallError("Failed to run function tools", uncertain),
    new AggregateError([rawDatabaseFailure("57P01"), uncertain], "parallel tool failure"),
    ...["23505", "42501", "42601", "40003"].map(
      (code) => new ToolCallError("Failed to run function tools", rawDatabaseFailure(code)),
    ),
    new ToolCallError("Failed query select account_id from workspaces CONNECT_TIMEOUT", "57P01"),
    Object.assign(new Error("provider socket reset"), { code: "ECONNRESET" }),
    new Error("write CONNECT_TIMEOUT SQLSTATE 08006"),
    Object.assign(new Error("application rejection"), { code: "57P03" }),
    new SessionEventPersistenceError({
      code: "db_failure",
      sqlState: null,
      stage: "session_events.append_for_turn_attempt",
      eventTypes: ["agent.reasoning.delta"],
      correlationId: "unknown-db-cause",
      attempts: 1,
      retryOutcome: "not_retryable",
      database: {},
    }),
  ]) {
    expect(
      postClaimDatabaseRecoveryFailure({ error, ...identity, requireDatabaseProvenance: true }),
    ).toBeNull();
  }
});

function runningDatabaseRecovery(error: unknown) {
  return postClaimDatabaseRecoveryFailure({ error, ...identity, requireDatabaseProvenance: true });
}

test("a claimed turn's connection refused at login (28P01) enters exact-attempt recovery", () => {
  // Run-input preparation and other work between the claim and the first
  // model call open fresh pool connections; a password rotation refuses them
  // with 28P01 before any statement ran, so nothing was applied. That turn
  // recovers instead of failing the user's message.
  const persistence = new SessionEventPersistenceError(
    {
      code: "db_failure",
      sqlState: "28P01",
      stage: "session_events.append_for_turn_attempt",
      eventTypes: ["session.turn.started"],
      correlationId: "test-login-refused",
      attempts: 1,
      retryOutcome: "not_retryable",
      database: {},
    },
    rawDatabaseFailure("28P01", "password authentication failed"),
  );
  for (const error of [
    rawDatabaseFailure("28P01", "password authentication failed"),
    persistence,
    new ToolCallError("Failed to run function tools", rawDatabaseFailure("28P01")),
  ]) {
    expect(runningDatabaseRecovery(error)).toMatchObject({
      type: "OpenGeniPostClaimDatabaseRecovery",
      details: [{ ...identity, code: "db_failure" }],
    });
  }
  // A login-shaped code without own-client provenance, or a configuration
  // refusal (28000), is still not recovery authority.
  expect(
    runningDatabaseRecovery(Object.assign(new Error("provider login"), { code: "28P01" })),
  ).toBeNull();
  expect(runningDatabaseRecovery(rawDatabaseFailure("28000"))).toBeNull();
});

test("a running turn's own deadlock or serialization rollback enters exact-attempt recovery", () => {
  // The victim transaction certainly did not commit, so it is at least as safe
  // as an own-client outage. A tool wrapper does not grant or remove authority.
  for (const [sqlState, code] of [
    ["40P01", "db_deadlock"],
    ["40001", "db_serialization_failure"],
  ] as const) {
    for (const error of [
      rawDatabaseFailure(sqlState),
      new ToolCallError("Failed to run function tools", rawDatabaseFailure(sqlState)),
    ]) {
      expect(runningDatabaseRecovery(error)).toMatchObject({
        type: "OpenGeniPostClaimDatabaseRecovery",
        details: [{ ...identity, code }],
      });
    }
    // An uncertain or no-replay sibling still vetoes recovery.
    const uncertain = new RoutingMutationOutcomeUnknownError("execCommand", "outcome unknown");
    expect(
      runningDatabaseRecovery(new AggregateError([rawDatabaseFailure(sqlState), uncertain])),
    ).toBeNull();
    // A driver-shaped error outside our own ORM/persistence boundary is not provenance.
    expect(
      runningDatabaseRecovery(
        Object.assign(new Error("transaction aborted"), { name: "PostgresError", code: sqlState }),
      ),
    ).toBeNull();
  }
});

test("own transaction provenance includes only the driver branch; rollback retains no-replay vetoes", () => {
  const closed = Object.assign(new Error("own connection closed"), { code: "CONNECTION_CLOSED" });
  expect(runningDatabaseRecovery(new DatabaseTransactionError("admission", closed))).toMatchObject({
    type: "OpenGeniPostClaimDatabaseRecovery",
  });
  expect(runningDatabaseRecovery(new DatabaseTransactionError("settlement", closed))).toMatchObject(
    { type: "OpenGeniPostClaimDatabaseRecovery" },
  );
  expect(
    runningDatabaseRecovery(
      new DatabaseTransactionError(
        "settlement",
        new Error("unclassified driver failure"),
        Object.assign(new Error("provider connection reset"), { code: "ECONNRESET" }),
      ),
    ),
  ).toBeNull();
  const unknown = new RoutingMutationOutcomeUnknownError("execCommand", "unknown");
  expect(
    runningDatabaseRecovery(new DatabaseTransactionError("settlement", closed, unknown)),
  ).toBeNull();
  expect(
    runningDatabaseRecovery(
      new DatabaseTransactionError("settlement", closed, rawDatabaseFailure("42501")),
    ),
  ).toBeNull();
});

test("running-turn DB transport recovery has a closed allowlist without changing the legacy lane", () => {
  for (const code of [
    "EAI_AGAIN",
    "ECONNABORTED",
    "EHOSTDOWN",
    "EHOSTUNREACH",
    "ENETDOWN",
    "ENETRESET",
    "ENETUNREACH",
    "ENOTFOUND",
    "EPIPE",
    "ETIMEDOUT",
  ]) {
    const orm = new DrizzleQueryError(
      "select account_id from workspaces",
      [],
      Object.assign(new Error("own DB connection"), { code }),
    );
    const persistence = new SessionEventPersistenceError(
      {
        code: "db_failure",
        sqlState: null,
        stage: "session_events.append_for_turn_attempt",
        eventTypes: ["agent.reasoning.delta"],
        correlationId: "excluded-transport",
        attempts: 1,
        retryOutcome: "not_retryable",
        database: {},
      },
      orm,
    );
    for (const error of [orm, persistence, new ToolCallError("SDK wrapper", persistence)]) {
      expect(runningDatabaseRecovery(error)).toBeNull();
      expect(postClaimDatabaseRecoveryFailure({ error, ...identity })).toMatchObject({
        type: "OpenGeniPostClaimDatabaseRecovery",
      });
    }
  }
  for (const code of ["57P00", "0800", "08001extra", "08garbage", "0800!"])
    expect(runningDatabaseRecovery(rawDatabaseFailure(code))).toBeNull();
  for (const code of [
    "CONNECTION_CLOSED",
    "CONNECTION_DESTROYED",
    "CONNECTION_ENDED",
    "ECONNREFUSED",
    "ECONNRESET",
    "CONNECT_TIMEOUT",
  ])
    expect(
      runningDatabaseRecovery(
        new DrizzleQueryError("select 1", [], Object.assign(new Error("own DB"), { errno: code })),
      ),
    ).toMatchObject({ type: "OpenGeniPostClaimDatabaseRecovery" });
});

test("running-turn own-client provenance cannot be supplied by names or presentation wrappers", () => {
  for (const code of ["57P01", "57P02", "57P03", "08006"]) {
    const lookalike = rawDatabaseFailure(code).cause;
    for (const error of [
      lookalike,
      new ToolCallError("SDK error", lookalike),
      new MandatoryHistoryPersistenceError("history_append", lookalike),
      Object.assign(new Error("ORM name only", { cause: lookalike }), {
        name: "DrizzleQueryError",
      }),
      Object.assign(new Error("typed name only", { cause: lookalike }), {
        name: "SessionEventPersistenceError",
        details: { sqlState: code },
      }),
    ])
      expect(runningDatabaseRecovery(error)).toBeNull();
    expect(runningDatabaseRecovery(rawDatabaseFailure(code))).toMatchObject({
      type: "OpenGeniPostClaimDatabaseRecovery",
    });
  }
});

test("a DB wrapper cannot lend transport provenance to an unrelated provider sibling", () => {
  const ordinaryDbError = new DrizzleQueryError("select 1", [], new Error("ordinary"));
  const providerReset = Object.assign(new Error("provider"), { code: "ECONNRESET" });
  for (const errors of [
    [ordinaryDbError, providerReset],
    [providerReset, ordinaryDbError],
  ])
    expect(runningDatabaseRecovery(new AggregateError(errors))).toBeNull();
});

test("permanent and uncertain DB siblings veto independently of aggregate order", () => {
  for (const code of ["23505", "42501", "42601", "40003", "E1234"])
    for (const errors of [
      [rawDatabaseFailure("57P01"), rawDatabaseFailure(code)],
      [rawDatabaseFailure(code), rawDatabaseFailure("57P01")],
    ])
      expect(runningDatabaseRecovery(new AggregateError(errors))).toBeNull();
});

test("late no-replay veto in a large cause graph cannot be silently truncated", () => {
  const uncertain = new RoutingMutationOutcomeUnknownError("execCommand", "unknown");
  expect(
    runningDatabaseRecovery(
      new AggregateError([
        rawDatabaseFailure("57P01").cause,
        ...Array.from({ length: 62 }, () => new Error("ordinary")),
        uncertain,
      ]),
    ),
  ).toBeNull();
});

test("duplicate references never conceal a late no-replay veto", () => {
  const transient = rawDatabaseFailure("57P01").cause;
  const uncertain = new RoutingMutationOutcomeUnknownError("execCommand", "unknown");
  expect(
    runningDatabaseRecovery(new AggregateError([...Array(63).fill(transient), uncertain])),
  ).toBeNull();
});

test("duplicate references and cycles retain genuine own DB outage proof", () => {
  const transient = rawDatabaseFailure("57P01");
  const cycle = new Error("cycle") as Error & { cause: unknown };
  cycle.cause = cycle;
  for (const error of [
    new AggregateError([...Array(100).fill(transient), cycle]),
    new ToolCallError("SDK aggregate", new AggregateError([cycle, transient, transient])),
    new SessionEventPersistenceError(
      {
        code: "db_failure",
        sqlState: null,
        stage: "session_events.append_for_turn_attempt",
        eventTypes: ["agent.reasoning.delta"],
        correlationId: "stripped-outer-sqlstate",
        attempts: 1,
        retryOutcome: "not_retryable",
        database: {},
      },
      transient,
    ),
  ])
    expect(runningDatabaseRecovery(error)).toMatchObject({
      type: "OpenGeniPostClaimDatabaseRecovery",
    });
});

test("complete 64-node proof recovers but any unique-node or link overflow fails closed", () => {
  const chain = (wrappers: number) => {
    let error: Error = rawDatabaseFailure("57P01");
    for (let index = 0; index < wrappers; index += 1)
      error = new Error("wrapper", { cause: error });
    return error;
  };
  expect(runningDatabaseRecovery(chain(62))).toMatchObject({
    type: "OpenGeniPostClaimDatabaseRecovery",
  });
  expect(runningDatabaseRecovery(chain(63))).toBeNull();
  expect(
    runningDatabaseRecovery(new AggregateError(Array(4100).fill(rawDatabaseFailure("57P01")))),
  ).toBeNull();
});

test("unreadable graph edges or structured facts cannot manufacture recovery authority", () => {
  for (const field of ["cause", "code"]) {
    const hidden = Object.defineProperty(new Error("unreadable"), field, {
      get: () => {
        throw rawDatabaseFailure("57P01");
      },
    });
    expect(
      runningDatabaseRecovery(new AggregateError([rawDatabaseFailure("57P01"), hidden])),
    ).toBeNull();
  }
});

test("positive DB sibling classification is stable before and after the model starts", () => {
  // A rolled-back deadlock sibling is a definite non-commit, so it no longer
  // keeps a running turn terminal; the outage sibling still names the class.
  for (const errors of [
    [rawDatabaseFailure("57P01"), rawDatabaseFailure("40P01")],
    [rawDatabaseFailure("40P01"), rawDatabaseFailure("57P01")],
  ]) {
    expect(
      postClaimDatabaseRecoveryFailure({ error: new AggregateError(errors), ...identity }),
    ).toMatchObject({ details: [{ ...identity, code: "db_failure" }] });
    expect(runningDatabaseRecovery(new AggregateError(errors))).toMatchObject({
      details: [{ ...identity, code: "db_failure" }],
    });
  }
});

test("raw PostgreSQL rollback failures recover only the exact claimed attempt", () => {
  for (const [sqlState, code] of [
    ["40P01", "db_deadlock"],
    ["40001", "db_serialization_failure"],
  ] as const) {
    const error = rawDatabaseFailure(sqlState);
    const failure = postClaimDatabaseRecoveryFailure({ error, ...identity });
    expect(failure).toMatchObject({
      type: "OpenGeniPostClaimDatabaseRecovery",
      nonRetryable: true,
      details: [{ ...identity, code }],
    });
    expect(JSON.stringify(failure?.details)).not.toContain("fixture-value");
    expect(error.cause).toMatchObject({ name: "PostgresError", code: sqlState });
  }
});

test("raw permanent, uncertain and lookalike failures cannot enter database recovery", () => {
  for (const sqlState of ["23505", "42501", "40003", "E1234"]) {
    expect(
      postClaimDatabaseRecoveryFailure({ error: rawDatabaseFailure(sqlState), ...identity }),
    ).toBeNull();
  }
  expect(
    postClaimDatabaseRecoveryFailure({
      error: Object.assign(new Error("domain failure"), { code: "40P01" }),
      ...identity,
    }),
  ).toBeNull();
  expect(
    postClaimDatabaseRecoveryFailure({
      error: rawDatabaseFailure("40P01"),
      ...identity,
      executionGeneration: 0,
    }),
  ).toBeNull();
  const uncertain = Object.assign(new Error("statement completion unknown"), {
    name: "PostgresError",
    code: "40003",
    cause: rawDatabaseFailure("40P01"),
  });
  expect(postClaimDatabaseRecoveryFailure({ error: uncertain, ...identity })).toBeNull();
});

test("database history wrappers and ORM transport errors keep raw evidence out of payloads", () => {
  const error = rawDatabaseFailure("40P01");
  const history = new MandatoryHistoryPersistenceError("history_append", error);
  const payload = agentRunFailurePayload(history);
  expect(payload).toMatchObject({ code: "db_deadlock", historyPersistenceStage: "history_append" });
  expect(JSON.stringify(payload)).not.toContain("fixture-value");
  expect(history.cause).toBe(error);
  const transport = new DrizzleQueryError(
    "INSERT INTO runtime_records VALUES ($1)",
    ["fixture-value"],
    Object.assign(new Error("fixture-value"), { code: "CONNECTION_CLOSED" }),
  );
  expect(agentRunFailurePayload(transport)).toEqual({
    error: "A database error occurred.",
    code: "db_failure",
    sqlState: null,
  });
});

test("raw database payloads never expose SQL or acquire provider replay authority", () => {
  for (const sqlState of ["40P01", "40001", "40003", "42501"]) {
    const error = rawDatabaseFailure(sqlState, "rate limit 429 fixture-value");
    const payload = agentRunFailurePayload(error);
    expect(payload).toMatchObject({ error: "A database error occurred.", sqlState });
    expect(payload.retryable).not.toBe(true);
    expect(payload.code).not.toBe("provider_rate_limited");
    expect(JSON.stringify(payload)).not.toContain("fixture-value");
    expect(JSON.stringify(payload)).not.toContain("INSERT INTO");
  }
});
