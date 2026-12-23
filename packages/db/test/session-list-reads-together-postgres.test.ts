import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createSession,
  ensureManagedAccessForUser,
  listSessionEntriesForSubject,
  mutateSessionControlInTransaction,
  transitionSessionVisibility,
  updateSessionTitle,
  withSessionRlsActorContext,
  withWorkspaceSubjectRls,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type DbClient,
} from "../src/index";
import { rawRows } from "../src/database/raw-rows";
import { readsTogether } from "../src/database/reads-together";
import { nestedPostgresSqlState } from "../src/persistence-errors";
import {
  HIDDEN_ANCESTOR_DISPLAY_NAME,
  loadAncestryNodes,
  readOutsideViewerVisibility,
} from "../src/session-control/ancestry";
import { evaluateSessionControls } from "../src/session-control/effective-control";

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-list-reads-together");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // Traced from the start: a prepared statement's text is sent only once.
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await proxy?.close();
  await shared?.release();
}, 180_000);

async function organization() {
  const person = async (name: string) => {
    const userId = `list-reads-${name}-${crypto.randomUUID()}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name,
    });
    return { subject: `user:${userId}`, email: `${userId}@example.test`, access };
  };
  const owner = await person("owner");
  const member = await person("member");
  const { accountId, workspaceId } = owner.access.workspaceGrants.find(
    (grant) => grant.workspaceId === owner.access.defaultWorkspaceId,
  )!;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: owner.subject,
    operationId: crypto.randomUUID(),
    targetSubjectId: member.subject,
    targetEmail: member.email,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: member.subject,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${member.subject}, 'member',
      '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'list-reads-test')`;
  await shared.admin`
    insert into organization_private_session_settings (
      account_id, enabled, version, updated_by_membership_id
    ) values (${accountId}, true, 1, null)
    on conflict (account_id) do update set enabled = true`;
  return { accountId, workspaceId, owner: owner.subject, member: member.subject };
}

type Org = Awaited<ReturnType<typeof organization>>;

async function chat(org: Org, parentSessionId?: string) {
  return await createSession(client.db, {
    accountId: org.accountId,
    workspaceId: org.workspaceId,
    initialMessage: "Look at the build",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: org.owner },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(parentSessionId ? { parentSessionId } : {}),
  });
}

/** A paused Only-me chat of the owner with two sub-chats the workspace can see. */
async function hiddenParent(org: Org) {
  const parent = await chat(org);
  const children = [await chat(org, parent.id), await chat(org, parent.id)];
  await withSessionRlsActorContext({ subjectId: org.owner }, () =>
    updateSessionTitle(client.db, {
      workspaceId: org.workspaceId,
      sessionId: parent.id,
      title: "Secret parent title",
      source: "user",
    }),
  );
  await transitionSessionVisibility(client.db, {
    workspaceId: org.workspaceId,
    sessionId: parent.id,
    actorSubjectId: org.owner,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `visibility-${crypto.randomUUID()}`,
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, org.workspaceId, org.owner, (tx) =>
    mutateSessionControlInTransaction(tx, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      sessionId: parent.id,
      actor: { type: "human", subjectId: org.owner },
      operationKey: crypto.randomUUID(),
      action: "pause",
      reason: "reviewing my private plan",
    }),
  );
  return { parent, children };
}

/** Runs `read` until its statements are known to the server, then records it. */
async function recorded<T>(read: () => Promise<T>) {
  for (let warm = 0; warm < 3; warm += 1) await read();
  proxy.reset();
  const result = await read();
  return { result, waits: proxy.flights(), statements: proxy.statements() };
}

describe("a session list sends reads that don't need each other together", () => {
  test("a sidebar page with totals, pins, folded runs and sub-chats", async () => {
    const org = await organization();
    const roots = [await chat(org), await chat(org), await chat(org)];
    await chat(org, roots[0]!.id);
    await shared.admin`
      insert into session_pins (account_id, workspace_id, session_id, subject_id, pinned, pinned_at)
      values (${org.accountId}, ${org.workspaceId}, ${roots[0]!.id}, ${org.member}, true, now())`;
    const { result, waits, statements } = await recorded(() =>
      listSessionEntriesForSubject(client.db, org.workspaceId, {
        subjectId: org.member,
        parentSessionId: null,
        includeTotals: true,
        siteConversations: "group",
        scheduledRuns: "group",
        limit: 20,
      }),
    );
    expect(result.pinned.map((entry) => entry.id)).toEqual([roots[0]!.id]);
    expect(new Set(result.sessions.map((entry) => entry.id))).toEqual(
      new Set([roots[1]!.id, roots[2]!.id]),
    );
    expect(result.pinned[0]!.treeStats?.totalDescendants).toBe(1);
    expect(statements.length).toBeGreaterThan(12);
    // Begin and scope, the person's access, the page, the facts about its rows,
    // the reads that need one of those facts, commit.
    expect(waits).toBeLessThanOrEqual(6);
  }, 60_000);

  test("no other read runs while a hidden parent's pause is read", async () => {
    const org = await organization();
    const { children } = await hiddenParent(org);
    const { result, statements } = await recorded(() =>
      listSessionEntriesForSubject(client.db, org.workspaceId, {
        subjectId: org.member,
        limit: 20,
      }),
    );
    expect(new Set(result.sessions.map((entry) => entry.id))).toEqual(
      new Set(children.map((child) => child.id)),
    );
    for (const entry of result.sessions) expect(entry.effectiveControl.state).toBe("paused");
    expect(JSON.stringify(result)).not.toContain("Secret parent title");
    expect(JSON.stringify(result)).not.toContain("private plan");

    const settings = statements.flatMap((statement, index) =>
      /^\s*select set_config\('opengeni\.subject_id', \$1, true\)\s*$/.test(statement)
        ? [index]
        : [],
    );
    // Lifted, exactly one statement, restored.
    expect(settings).toHaveLength(2);
    expect(settings[1]! - settings[0]!).toBe(2);
    expect(statements[settings[0]! + 1]).toContain("with recursive targets(id)");
  }, 60_000);

  test("reads in flight on the transaction never see what the lifted read sees", async () => {
    const org = await organization();
    const { parent } = await hiddenParent(org);
    const visible = async (db: Database) =>
      (await db.execute(sql`select id from sessions where id = ${parent.id}`)).length;
    const seen = await withWorkspaceSubjectRls(
      client.db,
      org.workspaceId,
      org.member,
      readsTogether(async (db, start) => {
        const ordinary = Array.from({ length: 40 }, (_, reader) =>
          start(
            (async () => {
              const found: number[] = [];
              for (let read = 0; read < 10; read += 1) {
                for (let step = 0; step < (reader * 7 + read) % 5; step += 1) await null;
                found.push(await visible(db));
              }
              return found;
            })(),
          ),
        );
        const lifted: number[] = [];
        for (let round = 0; round < 8; round += 1) {
          lifted.push((await readOutsideViewerVisibility(db, () => visible(db)))!);
        }
        return { ordinary: (await Promise.all(ordinary)).flat(), lifted, after: await visible(db) };
      }),
    );
    expect(new Set(seen.lifted)).toEqual(new Set([1]));
    expect(seen.ordinary).toHaveLength(400);
    expect(new Set(seen.ordinary)).toEqual(new Set([0]));
    expect(seen.after).toBe(0);
  }, 60_000);

  test("a read that starts just after the lifted one sees nothing of it either", async () => {
    const org = await organization();
    const { parent } = await hiddenParent(org);
    const visible = async (db: Database) =>
      (await db.execute(sql`select id from sessions where id = ${parent.id}`)).length;
    const seen = await withWorkspaceSubjectRls(
      client.db,
      org.workspaceId,
      org.member,
      readsTogether(async (db, start) => {
        const neighbours: Promise<number>[] = [];
        let statement = 0;
        const noticed = new Proxy(db, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (key !== "execute") return value;
            return (...input: Parameters<Database["execute"]>) => {
              statement += 1;
              // The viewer is known; this statement lifts the visibility.
              if (statement === 2)
                for (let steps = 0; steps <= 8; steps += 1)
                  neighbours.push(
                    start(
                      (async () => {
                        for (let step = 0; step < steps; step += 1) await null;
                        return await visible(target);
                      })(),
                    ),
                  );
              return target.execute(...input);
            };
          },
        });
        const lifted = await readOutsideViewerVisibility(noticed, () => visible(db));
        return { lifted, neighbours: await Promise.all(neighbours) };
      }),
    );
    expect(seen).toEqual({ lifted: 1, neighbours: Array.from({ length: 9 }, () => 0) });
  }, 60_000);

  test("a hidden parent of many chats tells its pause, not its title or reason", async () => {
    const org = await organization();
    const { parent, children } = await hiddenParent(org);
    const nodes = await withWorkspaceSubjectRls(client.db, org.workspaceId, org.member, (db) =>
      loadAncestryNodes(
        db,
        org.workspaceId,
        children.map((child) => child.id),
      ),
    );
    expect(nodes.size).toBe(3);
    expect(nodes.get(parent.id)).toMatchObject({
      title: HIDDEN_ANCESTOR_DISPLAY_NAME,
      directState: "paused",
      directControlReason: null,
      directControlChangedBy: null,
    });
  }, 60_000);

  test("a chat listed without its tree tells nothing of its sub-chats", async () => {
    const org = await organization();
    const [whole, alone] = [await chat(org), await chat(org)];
    for (const root of [whole, alone]) await chat(org, root.id);
    const listed = async (rootSessionIds: string[]) =>
      await recorded(async () => {
        const page = await listSessionEntriesForSubject(client.db, org.workspaceId, {
          subjectId: org.member,
          parentSessionId: null,
          limit: 20,
          authorizationScope: { kind: "scoped", rootSessionIds, sessionIds: [alone.id] },
        });
        return new Map(
          page.sessions.map((entry) => [entry.id, entry.treeStats?.totalDescendants ?? 0]),
        );
      });
    expect((await listed([whole.id])).result).toEqual(
      new Map([
        [whole.id, 1],
        [alone.id, 0],
      ]),
    );
    const { result, statements } = await listed([]);
    expect(result).toEqual(new Map([[alone.id, 0]]));
    // Its sub-chats are not even looked for.
    expect(statements.filter((text) => text.includes("as listed(id)"))).toEqual([]);
  }, 60_000);

  test("pauses read under a lock are read after the lock is held", async () => {
    const org = await organization();
    const [paused, other] = [await chat(org), await chat(org)];
    const pausing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const second = createDb(shared.appUrl, { max: 1 });
    try {
      const holder = withWorkspaceSubjectSessionActivityRls(
        second.db,
        org.workspaceId,
        org.owner,
        async (tx) => {
          await mutateSessionControlInTransaction(tx, {
            accountId: org.accountId,
            workspaceId: org.workspaceId,
            sessionId: paused.id,
            actor: { type: "human", subjectId: org.owner },
            operationKey: crypto.randomUUID(),
            action: "pause",
          });
          pausing.resolve();
          await release.promise;
        },
      );
      await Promise.race([pausing.promise, holder]);
      proxy.reset();
      const reading = withWorkspaceSubjectRls(client.db, org.workspaceId, org.owner, (db) =>
        evaluateSessionControls(db, org.workspaceId, [paused.id, other.id]),
      );
      for (let waiting = 0; waiting === 0;) {
        const [row] = await shared.admin`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())`;
        waiting = row!.waiting;
      }
      const sent = proxy.statements();
      expect(sent.some((text) => text.includes("pg_advisory_xact_lock_shared"))).toBe(true);
      expect(sent.some((text) => text.includes("with recursive targets"))).toBe(false);
      release.resolve();
      await holder;
      const controls = await reading;
      expect([paused, other].map(({ id }) => controls.get(id)!.state)).toEqual([
        "paused",
        "active",
      ]);
    } finally {
      release.resolve();
      await second.close();
    }
  }, 60_000);

  test("a lifted read that throws before it sends anything leaves no visibility lifted", async () => {
    const org = await organization();
    const { parent } = await hiddenParent(org);
    const seen = await withWorkspaceSubjectRls(
      client.db,
      org.workspaceId,
      org.member,
      async (db) => {
        const failure = await readOutsideViewerVisibility(db, () => {
          throw new Error("could not build the query");
        }).catch((error: Error) => error.message);
        const rows = await db.execute(sql`select id from sessions where id = ${parent.id}`);
        return { failure, rows: rows.length };
      },
    );
    expect(seen).toEqual({ failure: "could not build the query", rows: 0 });
  }, 60_000);

  test("a wait for the person's own lock that times out is reported as that", async () => {
    const org = await organization();
    await chat(org);
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const holder = shared.admin.begin(async (tx) => {
      await tx`
        select pg_advisory_xact_lock(
          hashtextextended(${`session-personal-state:${org.workspaceId}:${org.member}`}, 0))`;
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      const failure = await client.db
        .transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '50ms'`);
          return await listSessionEntriesForSubject(tx as unknown as Database, org.workspaceId, {
            subjectId: org.member,
            limit: 20,
          });
        })
        .catch((error: unknown) => error);
      expect(nestedPostgresSqlState(failure)).toBe("55P03");
    } finally {
      release.resolve();
      await holder;
    }
  }, 60_000);

  test("a person without access is refused before any chat is read", async () => {
    const org = await organization();
    await chat(org);
    const options = {
      subjectId: org.member,
      limit: 20,
      includeTotals: true,
      parentSessionId: null,
    };
    await recorded(() => listSessionEntriesForSubject(client.db, org.workspaceId, options));
    await shared.admin`
      delete from workspace_memberships
      where workspace_id = ${org.workspaceId} and subject_id = ${org.member}`;
    const { result, statements } = await recorded(() =>
      listSessionEntriesForSubject(client.db, org.workspaceId, options).then(
        () => "listed",
        (error: Error) => error.name,
      ),
    );
    expect(result).toBe("SessionListAccessError");
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((statement) => /\bsession(s|_pins)\b/.test(statement))).toEqual([]);
  }, 60_000);
});

describe("readsTogether", () => {
  const inTransaction = <T>(read: (db: Database) => Promise<T>) =>
    client.db.transaction((tx) => read(tx as unknown as Database));

  test("the first failure is reported, not what it caused in the others", async () => {
    let later: unknown;
    const failed = await inTransaction(
      readsTogether(async (db, start) => {
        const divides = start(rawRows(db, sql`select 1 / 0`));
        const next = start(rawRows(db, sql`select 1 as one`));
        next.catch((error: unknown) => (later = error));
        // Awaited in the other order.
        await next;
        await divides;
      }),
    ).catch((error: unknown) => error);
    expect(String((failed as Error & { cause?: unknown }).cause ?? failed)).toContain(
      "division by zero",
    );
    expect(String((later as Error & { cause?: unknown }).cause ?? later)).toContain("aborted");
  });

  test("the cause is reported also when its answer takes longer than the refusals it caused", async () => {
    for (const awaited of ["fast first", "slow first", "neither"]) {
      const failure = await inTransaction(
        readsTogether(async (db, start) => {
          const slow = start(
            (async () => {
              try {
                return await rawRows(db, sql`select 1 / 0`);
              } finally {
                // Its own work after the answer, as a read that maps its rows has.
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            })(),
          );
          const fast = [1, 2, 3].map(() => start(rawRows(db, sql`select 1 as one`)));
          if (awaited === "fast first") await fast[0];
          if (awaited === "slow first") await slow;
          if (awaited === "neither") await rawRows(db, sql`select 2 as two`);
        }),
      ).catch((error: unknown) => error);
      expect(nestedPostgresSqlState(failure)).toBe("22012");
    }
  });

  test("it returns only when every started read has finished, awaited or not", async () => {
    const finished: string[] = [];
    const result = await inTransaction(
      readsTogether(async (db, start) => {
        void start(
          (async () => {
            for (let read = 0; read < 5; read += 1) await rawRows(db, sql`select ${read}::int`);
            finished.push("several");
          })(),
        );
        return "done";
      }),
    );
    expect(result).toBe("done");
    expect(finished).toEqual(["several"]);
  });

  test("it throws only when every started read has finished", async () => {
    const finished: string[] = [];
    const failed = await inTransaction(
      readsTogether(async (db, start) => {
        void start(
          (async () => {
            for (let read = 0; read < 5; read += 1) await rawRows(db, sql`select ${read}::int`);
            finished.push("several");
          })(),
        );
        await rawRows(db, sql`select 1`);
        throw new Error("refused by the caller");
      }),
    ).catch((error: unknown) => error);
    expect((failed as Error).message).toBe("refused by the caller");
    expect(finished).toEqual(["several"]);
  });

  test("a failure nobody awaited still fails the whole, by its own name", async () => {
    const failed = await inTransaction(
      readsTogether(async (db, start) => {
        void start(rawRows(db, sql`select 1 / 0`));
        return "done";
      }),
    ).catch((error: unknown) => error);
    expect(String((failed as Error & { cause?: unknown }).cause ?? failed)).toContain(
      "division by zero",
    );
  });

  test("a query is sent once, however often its result is awaited", async () => {
    proxy.reset();
    await inTransaction(
      readsTogether(async (db, start) => {
        const read = start(db.execute(sql`select 41 + 1 as sent_once`));
        await read;
        await read;
      }),
    );
    expect(proxy.statements().filter((text) => text.includes("sent_once"))).toHaveLength(1);
  });
});
