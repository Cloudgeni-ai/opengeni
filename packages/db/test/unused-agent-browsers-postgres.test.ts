/** Agents' unused browsers (migration 2174): each reason to keep one, the
 * recheck when one ends, and what someone asking for a removed one is told. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  activateBrowserSession,
  activateComputerSession,
  bootstrapWorkspace,
  BrowserSessionStateError,
  completeBrowserSessionEnd,
  createDb,
  createInteractionIntervention,
  createSession,
  dispatchBrowserSessionOperation,
  dispatchComputerSessionOperation,
  endUnusedAgentBrowser,
  getBrowserSession,
  getUnusedBrowserRemovalMessage,
  listBrowserSessions,
  listUnusedAgentBrowsers,
  prepareBrowserSessionCreate,
  prepareBrowserSessionEnd,
  prepareBrowserSessionResume,
  prepareBrowserSessionSuspend,
  prepareComputerSessionCreate,
  recordBrowserSignIn,
  resolveInteractionIntervention,
  touchBrowserSessionController,
  touchComputerSessionController,
} from "../src";
import { linkUsingChat, lockChatToLink, usedBrowser } from "../src/browser-sessions/use";
import { withRlsContext } from "../src/database";

const DAY = 24 * 60 * 60;
const idleSeconds = 30 * DAY;
const AGENT = "worker:first-party-mcp";
const ROUTINE = "opengeni_private.unused_agent_browsers_v1(bigint, integer, uuid)";

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("unused-agent-browsers");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

type Scope = Awaited<ReturnType<typeof fixture>>;

/** One workspace with an archived chat. */
async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `unused-browser-account-${suffix}`,
    accountName: "Unused browsers",
    workspaceExternalSource: "test",
    workspaceExternalId: `unused-browser-workspace-${suffix}`,
    workspaceName: "Unused browsers",
    subjectId: `user:unused-browser-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const sessionId = await chat(scope);
  await archive(sessionId);
  return { ...scope, subjectId: grant.subjectId, sessionId };
}

async function chat(scope: { accountId: string; workspaceId: string }): Promise<string> {
  const session = await createSession(client.db, {
    ...scope,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return session.id;
}

async function archive(sessionId: string) {
  await shared!.admin`update sessions set archived_at = now() where id = ${sessionId}`;
}

async function age(browserSessionId: string, days = 40) {
  await shared!.admin`
    update browser_sessions set last_used_at = now() - make_interval(days => ${days})
    where id = ${browserSessionId}`;
}

/** An agent's running browser on a Connected Machine, unused for 40 days. */
async function browser(
  scope: Scope,
  input: {
    actorSubjectId?: string;
    sessionId?: string;
    /** Its window is linked to this desktop. */
    computer?: Awaited<ReturnType<typeof computer>>;
    /** It runs on this machine, linked to no desktop. */
    on?: { sandboxId: string; headless?: boolean; display?: "window" | "offscreen" };
  } = {},
) {
  const operationId = crypto.randomUUID();
  const prepared = await prepareBrowserSessionCreate(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    associatedSessionId: input.sessionId ?? scope.sessionId,
    actorSubjectId: input.actorSubjectId ?? AGENT,
    name: "Research browser",
    initialUrl: "https://example.com/",
    placement: {
      kind: "connected_machine",
      sandboxId: input.computer?.sandboxId ?? input.on?.sandboxId ?? crypto.randomUUID(),
    },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    headless: !input.computer && (input.on?.headless ?? !input.on),
    linkedComputerSessionId: input.computer?.computerSessionId ?? null,
    identityId: null,
    baseRevisionId: null,
  });
  const browserSessionId = prepared.session.id;
  const controllerGeneration = crypto.randomUUID();
  await dispatchBrowserSessionOperation(client.db, {
    ...scope,
    operationId,
    browserSessionId,
    controllerGeneration,
  });
  await activateBrowserSession(client.db, {
    ...scope,
    operationId,
    browserSessionId,
    controller: { controllerId: "browserd:test", controllerGeneration, placementInstanceId: "m" },
    engineVersion: "151.0.7922.108",
    ...(input.on?.display ? { display: input.on.display } : {}),
  });
  await age(browserSessionId);
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    browserSessionId,
    controllerGeneration,
  };
}

/** The desktop of a machine, that a browser's window can be on. */
async function computer(scope: Scope, sandboxId: string = crypto.randomUUID()) {
  const operationId = crypto.randomUUID();
  const { session } = await prepareComputerSessionCreate(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    associatedSessionId: scope.sessionId,
    actorSubjectId: AGENT,
    name: "Desktop",
    placement: { kind: "connected_machine", sandboxId },
  });
  const controller = {
    controllerId: "desktop:test",
    controllerGeneration: crypto.randomUUID(),
    placementInstanceId: "m",
  };
  const fields = { ...scope, operationId, computerSessionId: session.id, controller };
  await dispatchComputerSessionOperation(client.db, {
    ...fields,
    controllerGeneration: controller.controllerGeneration,
  });
  await activateComputerSession(client.db, {
    ...fields,
    platform: "linux",
    adapter: "opengeni.atspi-x11.v1",
    seatId: "seat:test",
    displayId: ":97",
    capabilities: {
      semanticObservation: true,
      appDiscovery: true,
      appLaunch: true,
      windowCapture: true,
      screenCapture: true,
      semanticActions: true,
      pointerInput: true,
      keyboardInput: true,
      clipboard: true,
      backgroundActions: true,
      parallelApps: true,
    },
  });
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    computerSessionId: session.id,
    controllerGeneration: controller.controllerGeneration,
    sandboxId,
  };
}

async function listed(browserSessionId: string): Promise<boolean> {
  const rows = await shared!.admin`
    select 1 from opengeni_private.unused_agent_browsers_v1(${idleSeconds}, 1, ${browserSessionId})`;
  return rows.length === 1;
}

const lifecycle = async (target: Awaited<ReturnType<typeof browser>>) =>
  (await getBrowserSession(client.db, target)).lifecycle;

describe("agents' unused browsers", () => {
  test("the grant keeps every browser that existed before it", async () => {
    if (!shared) return;
    const scope = await fixture();
    // Looks agent-only: made while 2174 rolled out, or by agents since.
    const unrecorded = await browser(scope);
    const persons = await browser(scope);
    await shared.admin`update browser_sessions set person_last_used_at = '2026-01-02T03:04:05Z'
      where id = ${persons.browserSessionId}`;
    expect(await listed(unrecorded.browserSessionId)).toBe(true);
    const source = await Bun.file(
      new URL("../drizzle/2188_unused_agent_browsers_runtime_grant.sql", import.meta.url),
    ).text();
    // As the real migration owner: no superuser and bound by row security.
    const [owner] = await shared.admin<{ name: string; bypass: boolean }[]>`
      select r.rolname as name, r.rolsuper or r.rolbypassrls as bypass
      from pg_class c join pg_roles r on r.oid = c.relowner
      where c.oid = 'browser_sessions'::regclass`;
    const role = owner!.bypass ? "browser_grant_owner" : owner!.name;
    const undo = new Error("undo");
    await shared.admin
      .begin(async (tx) => {
        await tx.unsafe(`revoke execute on function ${ROUTINE} from opengeni_app`);
        if (owner!.bypass) {
          await tx.unsafe(`create role ${role} nosuperuser nobypassrls`);
          await tx.unsafe(`grant usage, create on schema public, opengeni_private to ${role}`);
          // The table's trigger asks its owner to hold the function owner's rights.
          await tx.unsafe(`grant "${owner!.name}" to ${role}`);
          await tx.unsafe(`alter table browser_sessions owner to ${role}`);
          await tx.unsafe(`alter function ${ROUTINE} owner to ${role}`);
        }
        await tx.unsafe(`set local role ${role}`);
        await tx.unsafe(source);
        await tx`reset role`;
        const rows = await tx<{ id: string; at: Date | null }[]>`
          select id, person_last_used_at as at from browser_sessions`;
        expect(rows.filter((row) => row.at === null)).toEqual([]);
        const at = (id: string) => rows.find((row) => row.id === id)!.at!.toISOString();
        expect(at(persons.browserSessionId)).toBe("2026-01-02T03:04:05.000Z");
        expect(
          await tx`select relforcerowsecurity as forced,
              has_function_privilege('opengeni_app', ${ROUTINE}, 'execute') as granted
            from pg_class where oid = 'browser_sessions'::regclass`,
        ).toMatchObject([{ forced: true, granted: true }]);
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
    // One created afterwards can be removed.
    expect(await listed((await browser(scope)).browserSessionId)).toBe(true);
  }, 60_000);

  test("the migration marks every earlier browser as a person's without rewriting the table", async () => {
    if (!shared) return;
    const target = await browser(await fixture());
    const source = await Bun.file(
      new URL("../drizzle/2174_unused_agent_browsers.sql", import.meta.url),
    ).text();
    const undo = new Error("undo");
    await shared.admin
      .begin(async (tx) => {
        await tx.unsafe(`drop function ${ROUTINE}`);
        await tx`alter table browser_sessions drop column person_last_used_at`;
        const file = async () =>
          (await tx`select pg_relation_filenode('browser_sessions')::text as node`)[0]!.node;
        const before = await file();
        await tx.unsafe(source);
        expect(await file()).toBe(before);
        expect(
          await tx`select count(*) filter (where person_last_used_at is null)::int as unmarked
            from browser_sessions`,
        ).toMatchObject([{ unmarked: 0 }]);
        expect(
          await tx`select column_default from information_schema.columns
            where table_name = 'browser_sessions' and column_name = 'person_last_used_at'
              and table_schema = current_schema()`,
        ).toMatchObject([{ column_default: null }]);
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
    expect(await listed(target.browserSessionId)).toBe(true);
  }, 60_000);

  test("end once, keep their last use, and say what happened", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    expect(await listUnusedAgentBrowsers(client.db, { idleSeconds, limit: 100 })).toContainEqual({
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      browserSessionId: target.browserSessionId,
    });
    expect(await getUnusedBrowserRemovalMessage(client.db, target)).toBeNull();
    const [before] = await shared.admin<{ day: string }[]>`
      select to_char(last_used_at at time zone 'UTC', 'YYYY-MM-DD') as day
      from browser_sessions where id = ${target.browserSessionId}`;

    // Two passes at once end it once.
    const ended = await Promise.all([
      endUnusedAgentBrowser(client.db, target, { idleSeconds }),
      endUnusedAgentBrowser(client.db, target, { idleSeconds }),
    ]);
    expect(ended.filter(Boolean)).toHaveLength(1);
    expect(await getBrowserSession(client.db, target)).toMatchObject({
      lifecycle: "ended",
      controller: null,
    });

    const today = new Date().toISOString().slice(0, 10);
    const message = `BrowserSession is not active: it was last used on ${before!.day} and was removed on ${today}, with its tabs and sign-ins, because it had gone unused. Open a new browser instead.`;
    expect(await getUnusedBrowserRemovalMessage(client.db, target)).toBe(message);
    const resumed = prepareBrowserSessionResume(client.db, {
      ...target,
      operationId: crypto.randomUUID(),
      actorSubjectId: AGENT,
    });
    await expect(resumed).rejects.toBeInstanceOf(BrowserSessionStateError);
    await expect(resumed).rejects.toThrow(message);
    // The agent whose call was on its way finds it gone.
    expect(await touchBrowserSessionController(client.db, target)).toBe(false);
  }, 120_000);

  test("one that anyone else ended says nothing about being unused", async () => {
    if (!shared) return;
    const target = await browser(await fixture());
    const operationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, { ...target, operationId, actorSubjectId: AGENT });
    await completeBrowserSessionEnd(client.db, {
      ...target,
      operationId,
      expectedControllerGeneration: target.controllerGeneration,
    });
    expect(await getUnusedBrowserRemovalMessage(client.db, target)).toBeNull();
    await expect(
      prepareBrowserSessionResume(client.db, {
        ...target,
        operationId: crypto.randomUUID(),
        actorSubjectId: AGENT,
      }),
    ).rejects.toThrow("Only a suspended BrowserSession can be resumed");
  }, 120_000);

  test("a suspended one goes too, also after the server made room by suspending it", async () => {
    if (!shared) return;
    const target = await browser(await fixture());
    await shared.admin`
      update browser_sessions set lifecycle = 'suspended', controller_id = null,
        controller_generation = null, placement_instance_id = null, controller_heartbeat_at = null
      where id = ${target.browserSessionId}`;
    await shared.admin`
      insert into interaction_operations (operation_id, account_id, workspace_id, resource_kind,
        resource_id, kind, request_digest, state, actor_subject_id, dispatched_at, settled_at)
      values (${crypto.randomUUID()}, ${target.accountId}, ${target.workspaceId},
        'browser_session', ${target.browserSessionId}, 'suspend', ${"0".repeat(64)}, 'completed',
        'system:browser-capacity', now(), now())`;
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(true);
    expect(await lifecycle(target)).toBe("ended");
  }, 120_000);

  test("an agent's use never counts as a person's; a person's always does, also only watching", async () => {
    if (!shared) return;
    const scope = await fixture();
    const [byAgent, watched] = [await browser(scope), await browser(scope)];
    expect(await touchBrowserSessionController(client.db, byAgent)).toBe(true);
    expect(await listed(byAgent.browserSessionId)).toBe(false);
    await age(byAgent.browserSessionId);
    expect(await listed(byAgent.browserSessionId)).toBe(true);

    expect(await touchBrowserSessionController(client.db, { ...watched, usedByPerson: true })).toBe(
      true,
    );
    // A later use by an agent does not take the person's away.
    expect(await touchBrowserSessionController(client.db, watched)).toBe(true);
    await age(watched.browserSessionId);
    expect(await listed(watched.browserSessionId)).toBe(false);
    expect(await endUnusedAgentBrowser(client.db, watched, { idleSeconds })).toBe(false);
    expect(await lifecycle(watched)).toBe("active");
  }, 120_000);

  test("using the desktop its window is on uses it, for an agent and for a person", async () => {
    if (!shared) return;
    const scope = await fixture();
    const desktop = await computer(scope);
    const target = await browser(scope, { computer: desktop });
    const elsewhere = await browser(scope, { computer: await computer(scope) });
    const other = await chat(scope);

    // An agent's use counts as use, and links its chat.
    const usingChat = { sessionId: other, actorSubjectId: AGENT };
    expect(await touchComputerSessionController(client.db, { ...desktop, usingChat })).toBe(true);
    expect(await listed(target.browserSessionId)).toBe(false);
    await age(target.browserSessionId);
    expect(await listed(target.browserSessionId)).toBe(false);
    await archive(other);
    expect(await listed(target.browserSessionId)).toBe(true);

    // A person's use keeps it for good.
    expect(
      await touchComputerSessionController(client.db, { ...desktop, usedByPerson: true }),
    ).toBe(true);
    expect(await touchComputerSessionController(client.db, desktop)).toBe(true);
    await age(target.browserSessionId);
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(false);
    // Only the browsers on that desktop.
    expect(await listed(elsewhere.browserSessionId)).toBe(true);
  }, 120_000);

  test("using a machine's desktop uses every browser there that can have a window", async () => {
    if (!shared) return;
    const scope = await fixture();
    const desktop = await computer(scope);
    const { sandboxId } = desktop;
    // A person may type into any of these windows.
    const windows = [
      await browser(scope, { on: { sandboxId, display: "window" } }),
      await browser(scope, { on: { sandboxId } }),
      await browser(scope, { computer: await computer(scope, sandboxId) }),
    ];
    const without = [
      await browser(scope, { on: { sandboxId, display: "offscreen" } }),
      await browser(scope, { on: { sandboxId, headless: true } }),
      await browser(scope, { on: { sandboxId: crypto.randomUUID(), display: "window" } }),
    ];
    const kept = async (targets: typeof windows) =>
      await Promise.all(targets.map(async (target) => !(await listed(target.browserSessionId))));

    await touchComputerSessionController(client.db, desktop);
    expect(await kept(windows)).toEqual([true, true, true]);
    for (const target of windows) await age(target.browserSessionId);
    expect(await kept(windows)).toEqual([false, false, false]);

    await touchComputerSessionController(client.db, { ...desktop, usedByPerson: true });
    for (const target of windows) await age(target.browserSessionId);
    expect(await kept(windows)).toEqual([true, true, true]);
    expect(await kept(without)).toEqual([false, false, false]);
  }, 120_000);

  test("two uses of a desktop lock its browsers in one order", async () => {
    if (!shared) return;
    const scope = await fixture();
    const desktop = await computer(scope);
    const [low, high] = [
      await browser(scope, { computer: desktop }),
      await browser(scope, { computer: desktop }),
    ]
      .map((each) => each.browserSessionId)
      .sort() as [string, string];
    const uses = [
      () => touchComputerSessionController(client.db, { ...desktop, usedByPerson: true }),
      () =>
        recordBrowserSignIn(client.db, {
          accountId: desktop.accountId,
          workspaceId: desktop.workspaceId,
          computerSessionId: desktop.computerSessionId,
        }),
    ];
    for (const use of uses) {
      // Without an order the use would reach the higher one first.
      await age(high, 50);
      await age(low, 40);
      let using!: Promise<unknown>;
      await shared.admin.begin(async (tx) => {
        await tx`select id from browser_sessions where id = ${low} for update`;
        using = use();
        using.catch(() => undefined);
        await Bun.sleep(500);
        await tx`select id from browser_sessions where id = ${high} for update`;
      });
      await using;
    }
  }, 60_000);

  test("a saved login used in it, or on its desktop, keeps it", async () => {
    if (!shared) return;
    const scope = await fixture();
    const desktop = await computer(scope);
    const [typed, onDesktop, untouched] = [
      await browser(scope),
      await browser(scope, { computer: desktop }),
      await browser(scope),
    ];
    await recordBrowserSignIn(client.db, typed);
    await recordBrowserSignIn(client.db, {
      accountId: desktop.accountId,
      workspaceId: desktop.workspaceId,
      computerSessionId: desktop.computerSessionId,
    });
    expect(await listed(typed.browserSessionId)).toBe(false);
    expect(await listed(onDesktop.browserSessionId)).toBe(false);
    expect(await listed(untouched.browserSessionId)).toBe(true);
  }, 120_000);

  test("another chat that uses it keeps it while that chat is open", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    const other = await chat(scope);
    const use = { ...target, usingChat: { sessionId: other, actorSubjectId: AGENT } };
    const shown = (await getBrowserSession(client.db, target)).associations;
    expect(
      await Promise.all([
        touchBrowserSessionController(client.db, use),
        touchBrowserSessionController(client.db, use),
      ]),
    ).toEqual([true, true]);
    // The chat that opened it is not linked twice, and one of another
    // workspace only counts as use.
    for (const sessionId of [scope.sessionId, await chat(await fixture())]) {
      expect(
        await touchBrowserSessionController(client.db, {
          ...target,
          usingChat: { sessionId, actorSubjectId: AGENT },
        }),
      ).toBe(true);
    }
    expect(
      await shared.admin`select session_id, relationship from browser_session_associations
        where browser_session_id = ${target.browserSessionId} order by relationship`,
    ).toMatchObject([
      { session_id: scope.sessionId, relationship: "created" },
      { session_id: other, relationship: "using" },
    ]);
    // It isn't among the browsers of the chat that only used it.
    const browsersOf = async (associatedSessionId: string) =>
      (await listBrowserSessions(client.db, { ...target, associatedSessionId })).sessions.map(
        (session) => session.id,
      );
    expect(await browsersOf(other)).toEqual([]);
    expect(await browsersOf(scope.sessionId)).toEqual([target.browserSessionId]);
    // What a caller sees of the browser stays as it was.
    expect((await getBrowserSession(client.db, target)).associations).toEqual(shown);

    await age(target.browserSessionId);
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(false);
    await archive(other);
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(true);
  }, 120_000);

  test("a chat is linked only to a browser on a machine", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    await shared.admin`update browser_sessions
      set placement_kind = 'external_provider', connected_sandbox_id = null,
        external_provider_id = 'provider', external_placement_id = 'placement',
        controller_host_sandbox_group_id = gen_random_uuid()
      where id = ${target.browserSessionId}`;
    const usingChat = { sessionId: await chat(scope), actorSubjectId: AGENT };
    const used = usedBrowser(target.workspaceId, target.browserSessionId);
    await withRlsContext(client.db, target, async (db) => {
      expect(await lockChatToLink(db, used, { usingChat })).toBe(false);
      await linkUsingChat(db, used, usingChat);
    });
    expect(
      await shared.admin`select relationship from browser_session_associations
        where browser_session_id = ${target.browserSessionId}`,
    ).toMatchObject([{ relationship: "created" }]);
  }, 60_000);

  test("linking a chat never deadlocks with work that holds the chat and then its browser", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    const other = await chat(scope);
    let use!: Promise<boolean>;
    await shared.admin.begin(async (tx) => {
      await tx`select id from sessions where id = ${other} for update`;
      use = touchBrowserSessionController(client.db, {
        ...target,
        usingChat: { sessionId: other, actorSubjectId: AGENT },
      });
      await Bun.sleep(300);
      await tx`select id from browser_sessions where id = ${target.browserSessionId} for update`;
    });
    expect(await use).toBe(true);
  }, 60_000);

  test("one is never removed before it has been unused for a day", async () => {
    if (!shared) return;
    const target = await browser(await fixture());
    await shared.admin`
      update browser_sessions set last_used_at = now() - interval '23 hours'
      where id = ${target.browserSessionId}`;
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds: 0 })).toBe(false);
    await age(target.browserSessionId, 2);
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds: 0 })).toBe(true);
  }, 120_000);

  test("a deleted schedule and one that names another browser do not keep it", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    await schedule(scope, { prompt: `Use ${target.browserSessionId}`, deleted: true });
    await schedule(scope, { reusable: scope.sessionId, deleted: true });
    await schedule(scope, { prompt: `Use ${crypto.randomUUID()}` });
    expect(await listed(target.browserSessionId)).toBe(true);
  }, 120_000);

  test("a person answering for one keeps it; an agent, or an answer that is too late, does not", async () => {
    if (!shared) return;
    const scope = await fixture();
    for (const [actorSubjectId, late, kept] of [
      [scope.subjectId, false, true],
      [scope.subjectId, true, false],
      [AGENT, false, false],
    ] as const) {
      const target = await browser(scope);
      const { intervention } = await createInteractionIntervention(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        actorSubjectId: AGENT,
        operationId: crypto.randomUUID(),
        resourceKind: "browser_session",
        resourceId: target.browserSessionId,
        targetId: "target-1",
        expectedControllerGeneration: target.controllerGeneration,
        expectedTargetGeneration: "target-generation-1",
        expectedDocumentGeneration: "document-generation-1",
        kind: "manual_login",
        reason: "Please finish signing in.",
        expiresInSeconds: 900,
        originatingSessionId: scope.sessionId,
      });
      if (late) {
        await shared.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update interaction_interventions
            set created_at = now() - interval '2 hours', updated_at = now() - interval '2 hours',
              expires_at = now() - interval '1 hour'
            where id = ${intervention.id}`;
        });
      }
      await resolveInteractionIntervention(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        actorSubjectId,
        interventionId: intervention.id,
        operationId: crypto.randomUUID(),
        expectedVersion: intervention.version,
        outcome: "completed",
      });
      expect({ actorSubjectId, late, listed: await listed(target.browserSessionId) }).toEqual({
        actorSubjectId,
        late,
        listed: !kept,
      });
    }
  }, 120_000);

  const keepers: Array<
    [string, (target: Awaited<ReturnType<typeof browser>>, scope: Scope) => Promise<unknown>]
  > = [
    ["used within the time", (target) => age(target.browserSessionId, 29)],
    [
      "from before the migration",
      (target) => shared!.admin`
        update browser_sessions set person_last_used_at = now() where id = ${target.browserSessionId}`,
    ],
    [
      "opened by a person",
      (target, scope) => shared!.admin`
        update browser_sessions set created_by_subject_id = ${scope.subjectId}
        where id = ${target.browserSessionId}`,
    ],
    [
      "stopped by a person",
      async (target, scope) => {
        await prepareBrowserSessionSuspend(client.db, {
          ...target,
          operationId: crypto.randomUUID(),
          actorSubjectId: scope.subjectId,
        });
        await shared!.admin`
          update interaction_operations set state = 'completed', dispatched_at = now(), settled_at = now()
          where resource_id = ${target.browserSessionId} and kind = 'suspend'`;
        await shared!.admin`
          update browser_sessions set lifecycle = 'active' where id = ${target.browserSessionId}`;
      },
    ],
    [
      "working from a saved identity",
      (target) =>
        shared!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update browser_sessions set identity_id = gen_random_uuid(),
          base_revision_id = gen_random_uuid() where id = ${target.browserSessionId}`;
        }),
    ],
    [
      "that is being stopped right now",
      async (target) => {
        await prepareBrowserSessionSuspend(client.db, {
          ...target,
          operationId: crypto.randomUUID(),
          actorSubjectId: AGENT,
        });
        await shared!.admin`
          update browser_sessions set lifecycle = 'active' where id = ${target.browserSessionId}`;
      },
    ],
    [
      "in a private chat that is not archived",
      async (_target, scope) =>
        shared!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update sessions set archived_at = null, visibility = 'user_private',
          owner_organization_membership_id = gen_random_uuid(), owner_subject_id = 'user:someone'
          where id = ${scope.sessionId}`;
        }),
    ],
    [
      "in a chat a schedule reuses",
      (_target, scope) => schedule(scope, { reusable: scope.sessionId }),
    ],
    [
      "named in a schedule",
      (target, scope) => schedule(scope, { prompt: `Use ${target.browserSessionId}` }),
    ],
    [
      "named in a schedule in capitals",
      (target, scope) =>
        schedule(scope, { prompt: `Use ${target.browserSessionId.toUpperCase()}.` }),
    ],
    [
      "named in a schedule's action",
      (target, scope) => schedule(scope, { action: { browser: target.browserSessionId } }),
    ],
    [
      "named in a schedule's metadata",
      (target, scope) => schedule(scope, { metadata: { browser: target.browserSessionId } }),
    ],
    [
      "in a chat a schedule names",
      (_target, scope) => schedule(scope, { prompt: `Continue in ${scope.sessionId}` }),
    ],
    [
      "on a cloud sandbox",
      (target) => shared!.admin`
        update browser_sessions set placement_kind = 'sandbox_group',
          sandbox_group_id = gen_random_uuid(), connected_sandbox_id = null
        where id = ${target.browserSessionId}`,
    ],
    [
      "with a sign-in made in it",
      (target) =>
        shared!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`insert into auth_runs (account_id, workspace_id, site_auth_connection_id,
            browser_session_id, target_id, controller_generation, target_generation, operation_id,
            created_by_subject_id)
          values (${target.accountId}, ${target.workspaceId}, gen_random_uuid(),
            ${target.browserSessionId}, 'target-1', ${target.controllerGeneration}, '1',
            gen_random_uuid(), ${AGENT})`;
        }),
    ],
  ];

  test.each(keepers)(
    "keeps one %s",
    async (_reason, make) => {
      if (!shared) return;
      const scope = await fixture();
      const target = await browser(scope);
      // Found while the rule did not hold yet: the check when it ends decides.
      expect(await listed(target.browserSessionId)).toBe(true);
      await make(target, scope);
      expect(await listed(target.browserSessionId)).toBe(false);
      expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(false);
      expect(await lifecycle(target)).toBe("active");
    },
    120_000,
  );

  test("a private archived chat's browser goes like any other", async () => {
    if (!shared) return;
    const scope = await fixture();
    const target = await browser(scope);
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private',
        owner_organization_membership_id = gen_random_uuid(), owner_subject_id = 'user:someone'
        where id = ${scope.sessionId}`;
    });
    expect(await endUnusedAgentBrowser(client.db, target, { idleSeconds })).toBe(true);
    expect(
      await shared.admin`select lifecycle from browser_sessions where id = ${target.browserSessionId}`,
    ).toMatchObject([{ lifecycle: "ended" }]);
  }, 120_000);

  test("a use that starts first keeps the browser the pass was about to end", async () => {
    if (!shared) return;
    const target = await browser(await fixture());
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const used = new Promise<void>((resolve) => (locked = resolve));
    const use = shared.admin.begin(async (tx) => {
      await tx`update browser_sessions set last_used_at = now() where id = ${target.browserSessionId}`;
      locked();
      await released;
    });
    await used;
    expect(await listed(target.browserSessionId)).toBe(true);
    const ending = endUnusedAgentBrowser(client.db, target, { idleSeconds });
    await Bun.sleep(300);
    release();
    await use;
    expect(await ending).toBe(false);
    expect(await lifecycle(target)).toBe("active");
  }, 120_000);
});

async function schedule(
  scope: Scope,
  input: {
    reusable?: string;
    prompt?: string;
    action?: Record<string, string>;
    metadata?: Record<string, string>;
    deleted?: boolean;
  },
) {
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into scheduled_tasks (account_id, workspace_id, name, schedule,
        temporal_schedule_id, agent_config, execution_digest, reusable_session_id, action,
        metadata, status, deleted_at)
      values (${scope.accountId}, ${scope.workspaceId}, 'Check', ${tx.json({})},
        ${`t-${crypto.randomUUID()}`}, ${tx.json({ prompt: input.prompt ?? "Check" })},
        ${"d".repeat(64)}, ${input.reusable ?? null},
        ${input.action ? tx.json(input.action) : tx`default`}, ${tx.json(input.metadata ?? {})},
        ${input.deleted ? "paused" : "active"}, ${input.deleted ? new Date() : null})`;
  });
}
