// A Stop ends the turn at once, while the request that opens its browser runs
// on and still activates it. That request then ends the browser again: the
// stopped turn's own credential is refused, so nothing else could.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  activateBrowserSession,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  dispatchBrowserSessionOperation,
  getBrowserSession,
  mutateSessionControlInTransaction,
  prepareBrowserSessionCreate,
  sessionAttemptWasStopped,
  settleSessionAttemptInterruptions,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { BrowserControlRequestError } from "@opengeni/runtime/sandbox";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { endBrowserOpenedForStoppedTurn } from "../src/routes/browser-sessions/stopped-opening";

setDefaultTimeout(30_000);

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("browser-opened-for-stopped-turn");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** A running turn whose browser_open has just activated its browser. */
async function openedBrowser() {
  const db = client.db;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Stopped opening",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Stopped opening",
    subjectId: `subject-${suffix}`,
  });
  const person = access.workspaceGrants[0]!;
  const scope = { accountId: person.accountId, workspaceId: person.workspaceId! };
  const session = await createSession(db, {
    ...scope,
    initialMessage: "Open a browser",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(db, scope.workspaceId, person.subjectId, (scoped) =>
    scoped.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
        ...scope,
        sessionId: session.id,
        subjectId: person.subjectId,
        actor: { type: "human", subjectId: person.subjectId },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "Open it",
        resources: [],
        reasoningEffortFallback: "low",
        source: "user",
      }),
    ),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("The turn did not start");
  const operationId = crypto.randomUUID();
  const created = await prepareBrowserSessionCreate(db, {
    ...scope,
    operationId,
    associatedSessionId: session.id,
    actorSubjectId: "worker:first-party-mcp",
    name: "Browser",
    initialUrl: null,
    placement: { kind: "sandbox_group", sandboxGroupId: session.sandboxGroupId },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    headless: true,
    identityId: null,
    baseRevisionId: null,
  });
  const browserSessionId = created.session.id;
  const controllerGeneration = crypto.randomUUID();
  await dispatchBrowserSessionOperation(db, {
    ...scope,
    operationId,
    browserSessionId,
    controllerGeneration,
  });
  const activate = async () =>
    await activateBrowserSession(db, {
      ...scope,
      operationId,
      browserSessionId,
      controller: {
        controllerId: "opengeni-browserd",
        controllerGeneration,
        placementInstanceId: "placement:test",
      },
      engineVersion: null,
    });
  const grant = {
    ...scope,
    subjectId: "worker:first-party-mcp",
    permissions: ["sessions:control"],
    principalKind: "agent_attempt",
    metadata: { delegated: true, sessionId: session.id, attemptId },
  } as AccessGrant;
  return { scope, person, sessionId: session.id, attemptId, operationId, activate, grant };
}

type Fixture = Awaited<ReturnType<typeof openedBrowser>>;

async function stop(f: Fixture) {
  await withWorkspaceSubjectSessionActivityRls(
    client.db,
    f.scope.workspaceId,
    f.person.subjectId,
    (db) =>
      db.transaction((tx) =>
        stopSessionWorkstreamInTransaction(tx as unknown as typeof db, {
          ...f.scope,
          sessionId: f.sessionId,
          actor: { type: "human", subjectId: f.person.subjectId },
          operationKey: crypto.randomUUID(),
        }),
      ),
  );
}

async function pause(f: Fixture) {
  await withWorkspaceSessionActivityRls(client.db, f.scope.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        ...f.scope,
        sessionId: f.sessionId,
        actor: { type: "human", subjectId: f.person.subjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    ),
  );
}

async function finishOpening(
  f: Fixture,
  options: { grant?: AccessGrant; end?: () => Promise<void>; connect?: () => Promise<never> } = {},
) {
  const ended: unknown[] = [];
  const opened = await f.activate();
  const result = await endBrowserOpenedForStoppedTurn(
    {
      db: client.db,
      settings: { sandboxInteractionHolderTtlMs: 30_000 },
    } as unknown as ApiRouteDeps,
    {
      grant: options.grant ?? f.grant,
      workspaceId: f.scope.workspaceId,
      operationId: f.operationId,
      opened,
      controllerHostSandboxGroupId: null,
      connect:
        options.connect ??
        (async () => ({
          endSession: async (reference: unknown, removal: unknown) => {
            ended.push([reference, removal]);
            await options.end?.();
          },
        })),
    },
  );
  const stored = await getBrowserSession(client.db, {
    ...f.scope,
    browserSessionId: opened.session.id,
  });
  return { opened, result, stored, ended };
}

test("a browser that finishes opening after Stop is ended, with its profile", async () => {
  const f = await openedBrowser();
  await stop(f);
  const { opened, result, stored, ended } = await finishOpening(f);
  expect(ended).toEqual([
    [
      {
        browserSessionId: opened.session.id,
        controllerGeneration: opened.session.controller!.controllerGeneration,
      },
      { removeState: true },
    ],
  ]);
  expect(result.session.lifecycle).toBe("ended");
  expect(stored.lifecycle).toBe("ended");
});

test("the same holds once the worker has settled the stopped turn", async () => {
  const f = await openedBrowser();
  await stop(f);
  await settleSessionAttemptInterruptions(client.db, f.scope.workspaceId, f.sessionId, f.attemptId);
  expect((await finishOpening(f)).stored.lifecycle).toBe("ended");
});

test("a running or paused turn, and a person's own opening, keep the browser", async () => {
  const running = await openedBrowser();
  expect(await finishOpening(running)).toMatchObject({
    ended: [],
    stored: { lifecycle: "active" },
  });

  const paused = await openedBrowser();
  await pause(paused);
  expect(
    await sessionAttemptWasStopped(client.db, { ...paused.scope, attemptId: paused.attemptId }),
  ).toBe(false);
  expect(await finishOpening(paused)).toMatchObject({ ended: [], stored: { lifecycle: "active" } });

  const persons = await openedBrowser();
  await stop(persons);
  const grant = { ...persons.grant, principalKind: "human_session" } as AccessGrant;
  expect(await finishOpening(persons, { grant })).toMatchObject({
    ended: [],
    stored: { lifecycle: "active" },
  });
});

test("a browser the controller no longer has counts as ended", async () => {
  const f = await openedBrowser();
  await stop(f);
  const { stored } = await finishOpening(f, {
    end: async () => {
      throw new BrowserControlRequestError(404, {
        code: "not_found",
        message: "gone",
        retryable: false,
      });
    },
  });
  expect(stored.lifecycle).toBe("ended");
});

test("an unreachable controller leaves the browser open, so it can still be ended", async () => {
  const f = await openedBrowser();
  await stop(f);
  const { result, stored } = await finishOpening(f, {
    connect: async () => {
      throw new Error("machine offline");
    },
  });
  expect(result.session.lifecycle).toBe("active");
  expect(stored.lifecycle).toBe("active");
});
