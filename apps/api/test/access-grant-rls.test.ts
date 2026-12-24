import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import * as core from "@opengeni/core";
import * as db from "@opengeni/db";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HTTPException } from "hono/http-exception";
import {
  agentAttemptStaleHttpError,
  alongsideAuthorization,
  bedrockCallerForGrant,
  requireLiveAgentAttemptGrant,
  withAccessGrantSessionRlsContext,
} from "../src/access-grant-rls";
import { ApiHttpError } from "../src/http/api-error";
import { httpRejectionFactsFromEnvelope } from "../src/http/rejection-telemetry";

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const turnId = "44444444-4444-4444-8444-444444444444";

function grant(overrides: Partial<AccessGrant> = {}): AccessGrant {
  return {
    accountId,
    workspaceId,
    subjectId: "user:access-grant-rls-test",
    permissions: ["workspace:read"],
    principalKind: "human_session",
    ...overrides,
  };
}

/** What the liveness check answers while the person the turn works for has access. */
function live(actor: { initiatingHumanSubjectId: string | null }, personLeft = false) {
  return {
    accountId,
    workspaceId,
    actor,
    person: null,
    privateSubject: personLeft ? null : actor.initiatingHumanSubjectId,
    personLeft,
  } as never;
}

// Agent requests are billed like their chat; its frozen origin is read once.
let turnOrigin: ReturnType<typeof spyOn<typeof db, "readTurnBillingOrigin">>;
// Most attempts here belong to sessions no private Slack interaction owns.
let slackOwner: ReturnType<typeof spyOn<typeof db, "getSlackPrivateSessionOwnerSubjectId">>;
beforeEach(() => {
  turnOrigin = spyOn(db, "readTurnBillingOrigin").mockResolvedValue("app");
  slackOwner = spyOn(db, "getSlackPrivateSessionOwnerSubjectId").mockResolvedValue(null);
});
afterEach(() => {
  mock.restore();
});

describe("access-grant session RLS context", () => {
  test("uses the authenticated subject for an ordinary grant", async () => {
    const actors: unknown[] = [];
    const context = spyOn(db, "withSessionRlsActorContext").mockImplementation(
      async (actor, fn) => {
        actors.push(actor);
        return await fn();
      },
    );
    const liveAttempt = spyOn(core, "requireLiveAgentAttempt");

    const result = await withAccessGrantSessionRlsContext(
      { db: {} } as never,
      grant(),
      async () => {
        // An unverified person credential (no app sign-in proof) is API use.
        expect(db.currentCreditDebitAttribution()).toEqual({
          kind: "human",
          initiatingHumanSubjectId: "user:access-grant-rls-test",
          billingOrigin: "api",
        });
        return "ok";
      },
    );

    expect(result).toBe("ok");
    expect(actors).toEqual([{ subjectId: "user:access-grant-rls-test" }]);
    expect(context).toHaveBeenCalledTimes(1);
    expect(liveAttempt).not.toHaveBeenCalled();
  });

  test("revalidates an agent attempt and preserves its frozen human", async () => {
    const actors: unknown[] = [];
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (actor, fn) => {
      actors.push(actor);
      return await fn();
    });
    spyOn(db, "freezeAgentLearningPolicy").mockResolvedValue({
      defaultScope: "personal",
      subjectId: "user:owner",
    } as never);
    const liveAttempt = spyOn(core, "requireLiveAgentAttempt").mockResolvedValue(
      live({
        subjectId: "worker:first-party-mcp",
        turnId,
        initiatingHumanSubjectId: "user:owner",
      }),
    );
    const access = grant({
      subjectId: "worker:first-party-mcp",
      principalKind: "agent_attempt",
      metadata: { sessionId },
    });

    await expect(
      withAccessGrantSessionRlsContext({ db: {} } as never, access, async () => {
        expect(db.currentCreditDebitAttribution()).toEqual({
          kind: "turn",
          turnId,
          initiatingHumanSubjectId: "user:owner",
          billingOrigin: "app",
        });
        return "ok";
      }),
    ).resolves.toBe("ok");
    expect(liveAttempt).toHaveBeenCalledWith({}, access, sessionId);
    expect(turnOrigin).toHaveBeenCalledWith({}, { accountId, workspaceId, turnId });
    expect(actors).toEqual([
      {
        subjectId: "worker:first-party-mcp",
        initiatingHumanSubjectId: "user:owner",
        privateFileOwnerSubjectId: "user:owner",
      },
    ]);
  });

  test("an attempt in a private Slack session produces its owner's files, not workspace files", async () => {
    const actors: unknown[] = [];
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (actor, fn) => {
      actors.push(actor);
      return await fn();
    });
    // The Knowledge destination stays the workspace; only file ownership follows Slack.
    spyOn(db, "freezeAgentLearningPolicy").mockResolvedValue({
      defaultScope: "workspace",
      subjectId: null,
    } as never);
    slackOwner.mockResolvedValue("user:slack-owner");
    spyOn(core, "requireLiveAgentAttempt").mockResolvedValue(
      live({
        subjectId: "worker:first-party-mcp",
        callerSessionId: sessionId,
        turnId,
        initiatingHumanSubjectId: "user:slack-owner",
      }),
    );
    const access = grant({
      subjectId: "worker:first-party-mcp",
      principalKind: "agent_attempt",
      metadata: { sessionId },
    });

    await withAccessGrantSessionRlsContext({ db: {} } as never, access, async () => "ok");
    expect(slackOwner).toHaveBeenCalledWith({}, workspaceId, sessionId);
    expect(actors).toEqual([
      expect.objectContaining({ privateFileOwnerSubjectId: "user:slack-owner" }),
    ]);
  });

  test("a person who left stays the owner of new files, and none of theirs can be read", async () => {
    const actors: unknown[] = [];
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (actor, fn) => {
      actors.push(actor);
      return await fn();
    });
    spyOn(db, "freezeAgentLearningPolicy").mockResolvedValue({
      defaultScope: "personal",
      subjectId: "user:owner",
    } as never);
    const check = spyOn(core, "requireLiveAgentAttempt");
    const access = grant({
      subjectId: "worker:first-party-mcp",
      principalKind: "agent_attempt",
      metadata: {
        sessionId,
        turnId,
        attemptId: "99999999-9999-4999-8999-999999999999",
        executionGeneration: 1,
      },
    });
    const actor = {
      subjectId: "worker:first-party-mcp",
      callerSessionId: sessionId,
      turnId,
      attemptId: "99999999-9999-4999-8999-999999999999",
      executionGeneration: 1,
      initiatingHumanSubjectId: "user:owner",
    };
    const deps = { db: {} } as never;
    // The learning policy is remembered; whether the person left is not.
    for (const left of [false, true, false]) {
      check.mockResolvedValueOnce(live(actor, left));
      await withAccessGrantSessionRlsContext(deps, access, async () => "ok");
    }
    expect(actors).toEqual([
      expect.objectContaining({ privateFileOwnerSubjectId: "user:owner" }),
      expect.objectContaining({
        privateFileOwnerSubjectId: "user:owner",
        initiatingHumanSubjectId: "user:owner",
        privateFilesUnreadable: true,
      }),
      expect.not.objectContaining({ privateFilesUnreadable: true }),
    ]);
  });

  test("fails a malformed agent grant before entering an RLS context", async () => {
    const context = spyOn(db, "withSessionRlsActorContext");
    let caught: unknown;
    try {
      await withAccessGrantSessionRlsContext(
        { db: {} } as never,
        grant({ principalKind: "agent_attempt" }),
        async () => "unreachable",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HTTPException);
    expect((caught as HTTPException).status).toBe(403);
    expect((caught as ApiHttpError).details).toEqual({ code: "agent_attempt_malformed" });
    expect(context).not.toHaveBeenCalled();
  });

  test("names an ended attempt when its credential is reused after the turn", async () => {
    const context = spyOn(db, "withSessionRlsActorContext");
    spyOn(core, "requireLiveAgentAttempt").mockRejectedValue(
      new core.SessionAuthorizationDeniedError("caller_stale"),
    );
    let caught: unknown;
    try {
      await withAccessGrantSessionRlsContext(
        { db: {} } as never,
        grant({ principalKind: "agent_attempt", metadata: { sessionId } }),
        async () => "unreachable",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiHttpError);
    const error = caught as ApiHttpError;
    expect(error.status).toBe(403);
    expect(error.message).toContain("turn attempt that is no longer active");
    expect(error.message).toContain("Stop retrying this process");
    expect(error.message).toContain("start a fresh command from the current live turn");
    expect(error.message).toContain("check its existing receipt or actual state");
    expect(error.retryable).toBe(false);
    expect(error.outcomeUnknown).toBe(false);
    expect(error.details).toEqual({ code: "agent_attempt_caller_stale" });
    expect(
      httpRejectionFactsFromEnvelope(
        { error: { code: error.code, message: error.message, details: error.details } },
        "forbidden",
      ).reason,
    ).toBe("agent_attempt_caller_stale");
    expect(context).not.toHaveBeenCalled();
  });

  test.each(["caller_stale", "revoked", "forbidden", "not_found"] as const)(
    "the lightweight attempt gate preserves the typed %s refusal and only explains stale attempts",
    async (reason) => {
      spyOn(core, "requireLiveAgentAttempt").mockRejectedValue(
        new core.SessionAuthorizationDeniedError(reason),
      );
      const error = await requireLiveAgentAttemptGrant(
        { db: {} } as never,
        grant({ principalKind: "agent_attempt", metadata: { sessionId } }),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiHttpError);
      expect(error).toMatchObject({
        status: 403,
        code: "forbidden",
        retryable: false,
        outcomeUnknown: false,
        details: { code: `agent_attempt_${reason}` },
      });
      if (reason === "caller_stale") {
        expect((error as Error).message).toContain("turn attempt that is no longer active");
        expect((error as Error).message).toContain("start a fresh command");
      } else {
        expect((error as Error).message).toBe("agent attempt authority is invalid");
      }
    },
  );
  test("reads the claimed attempt's learning policy while the liveness check runs", async () => {
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (_actor, fn) => fn());
    const attemptId = "55555555-5555-4555-8555-555555555555";
    let settleLiveness!: (actor: unknown) => void;
    spyOn(core, "requireLiveAgentAttempt").mockReturnValue(
      new Promise((settle) => {
        settleLiveness = settle;
      }) as never,
    );
    const policyReads: unknown[] = [];
    spyOn(db, "freezeAgentLearningPolicy").mockImplementation(async (_db, context) => {
      policyReads.push(context.actor);
      return { defaultScope: "workspace", subjectId: null } as never;
    });
    const access = grant({
      subjectId: "worker:first-party-mcp",
      principalKind: "agent_attempt",
      metadata: { sessionId, turnId, attemptId, executionGeneration: 3 },
    });

    const result = withAccessGrantSessionRlsContext({ db: {} } as never, access, async () => "ok");
    await Bun.sleep(0);
    const claimed = { kind: "agent", sessionId, turnId, attemptId, executionGeneration: 3 };
    expect(policyReads).toEqual([claimed]);
    settleLiveness(
      live({
        subjectId: "worker:first-party-mcp",
        callerSessionId: sessionId,
        turnId,
        attemptId,
        executionGeneration: 3,
        initiatingHumanSubjectId: null,
      }),
    );
    await expect(result).resolves.toBe("ok");
    // The verified attempt is the claimed one, so the policy is not read again.
    expect(policyReads).toEqual([claimed]);
  });

  test("a refused liveness check is the answer even when the policy read also fails", async () => {
    const context = spyOn(db, "withSessionRlsActorContext");
    spyOn(core, "requireLiveAgentAttempt").mockRejectedValue(
      new core.SessionAuthorizationDeniedError("caller_stale"),
    );
    spyOn(db, "freezeAgentLearningPolicy").mockRejectedValue(new Error("policy unavailable"));
    let caught: unknown;
    try {
      await withAccessGrantSessionRlsContext(
        { db: {} } as never,
        grant({
          principalKind: "agent_attempt",
          metadata: { sessionId, turnId, attemptId: turnId, executionGeneration: 1 },
        }),
        async () => "unreachable",
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as ApiHttpError).details).toEqual({ code: "agent_attempt_caller_stale" });
    expect(context).not.toHaveBeenCalled();
  });

  test("an attempt that goes stale after its liveness check passed is refused as stale, not a fault", async () => {
    const context = spyOn(db, "withSessionRlsActorContext");
    const attemptId = "88888888-8888-4888-8888-888888888888";
    spyOn(core, "requireLiveAgentAttempt").mockResolvedValue(
      live({
        subjectId: "worker:first-party-mcp",
        callerSessionId: sessionId,
        turnId,
        attemptId,
        executionGeneration: 1,
        initiatingHumanSubjectId: null,
      }),
    );
    // The database's own attempt fence saw the turn after it moved on.
    const fenced = Object.assign(new Error("Failed query: SELECT knowledge_entry_read(...)"), {
      cause: { code: "42501", message: "Knowledge turn attempt is stale" },
    });
    spyOn(db, "freezeAgentLearningPolicy").mockRejectedValue(fenced);
    const caught = await withAccessGrantSessionRlsContext(
      { db: {} } as never,
      grant({
        principalKind: "agent_attempt",
        metadata: { sessionId, turnId, attemptId, executionGeneration: 1 },
      }),
      async () => "unreachable",
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ApiHttpError);
    expect(caught).toMatchObject({
      status: 403,
      code: "forbidden",
      retryable: false,
      outcomeUnknown: false,
      details: { code: "agent_attempt_caller_stale" },
      cause: fenced,
    });
    expect(context).not.toHaveBeenCalled();
  });

  test("a policy refusal that is not about the attempt's liveness is not relabelled", async () => {
    const attemptId = "99999999-9999-4999-8999-999999999999";
    spyOn(core, "requireLiveAgentAttempt").mockResolvedValue(
      live({
        subjectId: "worker:first-party-mcp",
        callerSessionId: sessionId,
        turnId,
        attemptId,
        executionGeneration: 1,
        initiatingHumanSubjectId: null,
      }),
    );
    const refused = Object.assign(new Error("Failed query"), {
      cause: { code: "42501", message: "Knowledge workspace unavailable" },
    });
    spyOn(db, "freezeAgentLearningPolicy").mockRejectedValue(refused);
    await expect(
      withAccessGrantSessionRlsContext(
        { db: {} } as never,
        grant({
          principalKind: "agent_attempt",
          metadata: { sessionId, turnId, attemptId, executionGeneration: 1 },
        }),
        async () => "unreachable",
      ),
    ).rejects.toBe(refused);
  });

  test("a stale attempt found after the request context is answered centrally as stale", () => {
    const request = new Request("http://127.0.0.1:8000/v1/workspaces/x/files/y");
    const agent = spyOn(core, "requestAuthenticatedAsAgentAttempt").mockReturnValue(true);
    const denied = new core.SessionAuthorizationDeniedError("caller_stale");
    expect(agentAttemptStaleHttpError(denied, request)).toMatchObject({
      status: 403,
      code: "forbidden",
      details: { code: "agent_attempt_caller_stale" },
      cause: denied,
    });
    expect(agent).toHaveBeenCalledWith(request);
    const fenced = Object.assign(new Error("Failed query"), {
      cause: { code: "42501", message: "Knowledge attempt is interrupted" },
    });
    expect(agentAttemptStaleHttpError(fenced, request)).toMatchObject({
      status: 403,
      details: { code: "agent_attempt_caller_stale" },
      cause: fenced,
    });
    // Other session refusals keep their route's own meaning.
    for (const reason of ["not_found", "forbidden", "revoked"] as const) {
      expect(
        agentAttemptStaleHttpError(new core.SessionAuthorizationDeniedError(reason), request),
      ).toBe(null);
    }
    expect(
      agentAttemptStaleHttpError(
        Object.assign(new Error("Failed query"), {
          cause: { code: "42501", message: "Knowledge workspace unavailable" },
        }),
        request,
      ),
    ).toBe(null);
    expect(agentAttemptStaleHttpError(new Error("boom"), request)).toBe(null);
    // A request that did not authenticate as an agent attempt is never relabelled.
    agent.mockReturnValue(false);
    expect(agentAttemptStaleHttpError(denied, request)).toBe(null);
    expect(agentAttemptStaleHttpError(fenced, request)).toBe(null);
  });

  test("work started alongside a gate is dropped when the gate refuses", async () => {
    const refused = new Error("refused");
    await expect(
      alongsideAuthorization(Promise.reject(refused), async () => {
        throw new Error("work failed");
      }),
    ).rejects.toBe(refused);
    await expect(
      alongsideAuthorization(Promise.resolve("allowed"), async () => "read"),
    ).resolves.toEqual(["allowed", "read"]);
    const failed = new Error("work failed");
    await expect(
      alongsideAuthorization(Promise.resolve("allowed"), async () => {
        throw failed;
      }),
    ).rejects.toBe(failed);
  });

  test("reuses an attempt's frozen learning policy while still checking liveness every time", async () => {
    const actors: unknown[] = [];
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (actor, fn) => {
      actors.push(actor);
      return await fn();
    });
    const policyReads: unknown[] = [];
    spyOn(db, "freezeAgentLearningPolicy").mockImplementation(async (_db, context) => {
      policyReads.push(context.actor);
      return { defaultScope: "personal", subjectId: "user:owner" } as never;
    });
    const attempt = (attemptId: string) => ({
      subjectId: "worker:first-party-mcp",
      callerSessionId: sessionId,
      turnId,
      attemptId,
      executionGeneration: 2,
      initiatingHumanSubjectId: "user:owner",
    });
    const liveness = spyOn(core, "requireLiveAgentAttempt");
    const first = "66666666-6666-4666-8666-666666666666";
    const second = "77777777-7777-4777-8777-777777777777";
    const access = (attemptId: string) =>
      grant({
        subjectId: "worker:first-party-mcp",
        principalKind: "agent_attempt",
        metadata: { sessionId, turnId, attemptId, executionGeneration: 2 },
      });
    const deps = { db: {} } as never;

    for (let request = 0; request < 3; request += 1) {
      liveness.mockResolvedValueOnce(live(attempt(first)));
      await expect(
        withAccessGrantSessionRlsContext(deps, access(first), async () => "ok"),
      ).resolves.toBe("ok");
    }
    expect(liveness).toHaveBeenCalledTimes(3);
    expect(policyReads).toHaveLength(1);
    expect(actors.at(-1)).toMatchObject({ privateFileOwnerSubjectId: "user:owner" });

    // A different attempt of the same turn reads its own policy.
    liveness.mockResolvedValueOnce(live(attempt(second)));
    await withAccessGrantSessionRlsContext(deps, access(second), async () => "ok");
    expect(policyReads).toHaveLength(2);

    // A remembered policy never bypasses a refused liveness check.
    liveness.mockRejectedValueOnce(new core.SessionAuthorizationDeniedError("caller_stale"));
    const contexts = actors.length;
    await expect(
      withAccessGrantSessionRlsContext(deps, access(first), async () => "unreachable"),
    ).rejects.toBeInstanceOf(ApiHttpError);
    expect(actors).toHaveLength(contexts);
    expect(policyReads).toHaveLength(2);

    // Another database (deployment) never shares remembered policies.
    liveness.mockResolvedValueOnce(live(attempt(first)));
    await withAccessGrantSessionRlsContext({ db: {} } as never, access(first), async () => "ok");
    expect(policyReads).toHaveLength(3);
  });

  test("API-key grants retain pure-service billing attribution, not a human subject", async () => {
    spyOn(db, "withSessionRlsActorContext").mockImplementation(async (_actor, fn) => fn());
    await withAccessGrantSessionRlsContext(
      { db: {} } as never,
      grant({ principalKind: "api_key", subjectId: "key:opaque" }),
      async () => {
        expect(db.currentCreditDebitAttribution()).toEqual({
          kind: "service",
          billingOrigin: "api",
        });
      },
    );
    expect(db.currentCreditDebitAttribution()).toEqual({ kind: "unknown" });
  });
});

const here = dirname(fileURLToPath(import.meta.url));

function routeHandler(source: string, route: string): string {
  const start = source.indexOf(`app.all("${route}"`);
  expect(start, `route not found: ${route}`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error(`unbalanced handler braces: ${route}`);
}

describe("MCP route RLS discipline", () => {
  for (const [filename, route] of [
    ["documents.ts", "/v1/workspaces/:workspaceId/mcp/docs"],
    ["files.ts", "/v1/workspaces/:workspaceId/mcp/files"],
  ] as const) {
    test(`${route} enters the grant RLS context for OAuth and ordinary grants`, () => {
      const source = readFileSync(resolve(here, "..", "src", "routes", filename), "utf8");
      const handler = routeHandler(source, route);
      expect(handler).toContain("withAccessGrantSessionRlsContext(deps, oauthAccess.grant");
      expect(handler).toContain("withAgentToolSurfaceContext(deps, grant");
      expect(
        handler.match(/with(?:AccessGrantSessionRls|AgentToolSurface)Context\(/g),
      ).toHaveLength(2);
      // The list is built first, then the turn's person limits the calls.
      expect(handler.indexOf("limitToTurnPerson();")).toBeGreaterThan(
        handler.indexOf("const server = build"),
      );
      expect(handler.indexOf("limitToTurnPerson();")).toBeLessThan(
        handler.lastIndexOf("server.connect("),
      );
    });
  }
});

describe("Amazon Bedrock caller", () => {
  test("is the person who started the work, never a service", async () => {
    expect(bedrockCallerForGrant(grant())).toBe("user:access-grant-rls-test");
    expect(bedrockCallerForGrant(grant({ principalKind: "api_key" }))).toBeNull();
    const agent = grant({ principalKind: "agent_attempt", subjectId: "agent:attempt" });
    expect(bedrockCallerForGrant(agent)).toBeNull();
    for (const initiatingHumanSubjectId of ["user:turn-starter", null])
      expect(
        await db.withCreditDebitAttribution(
          { kind: "turn", turnId, initiatingHumanSubjectId },
          async () => bedrockCallerForGrant(agent),
        ),
      ).toBe(initiatingHumanSubjectId);
  });
});
