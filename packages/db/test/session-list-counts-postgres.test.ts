// opengeni:test-bounds-tolerate-load: the one bound counts answers
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SessionListCounts, SessionListEntryResponse } from "@opengeni/contracts";
import {
  SessionListCountState,
  siteGroupsWithCounts,
} from "@opengeni/contracts/session-list-counts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createSession,
  deleteSessionTreeIfQuiescent,
  ensureManagedAccessForUser,
  listSessionEntriesForSubject,
  listVisibleSessionInvalidationHints,
  mutateSessionControlInTransaction,
  setSessionAttention,
  setSessionPin,
  setSiteSidebarState,
  SessionArchivedPinError,
  SessionControlConflictError,
  SessionSpawnDeniedDbError,
  withSessionRlsActorContext,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src/index";
import { nestedPostgresSqlState } from "../src/persistence-errors";
import { ownPrivateSubject } from "../src/private-subject";
import { sessionListCountsApply } from "../src/sessions/list-counts";
import type { ListSessionsForSubjectOptions } from "../src/sessions/personal-state";

let shared: SharedTestDatabase;
let client: DbClient;
/** Hint payloads as the database sent them, in commit order. */
const sent: { sessionId: string | null; subjectId: string | null; all: boolean }[] = [];
const markers = new Map<string, () => void>();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-list-counts");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
  // Rows a test writes directly skip every trigger but the ones that hint.
  const hinting = await shared.admin<{ relation: string; name: string }[]>`
    select t.tgrelid::regclass::text as relation, t.tgname as name
    from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where not t.tgisinternal
      and p.proname in ('notify_session_list_change', 'mirror_session_activity_to_event_cursor')`;
  for (const { relation, name } of hinting)
    await shared.admin.unsafe(`alter table ${relation} enable always trigger ${name}`);
  await shared.admin.listen("opengeni_session_lists", (payload) => {
    const hint = JSON.parse(payload);
    if (hint.marker) markers.get(hint.marker)?.();
    else sent.push(hint);
  });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

/** A write as the product leaves it, without the guards around how it got there. */
async function directly(write: (tx: postgres.TransactionSql) => Promise<unknown>) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await write(tx);
  });
}

async function workspace() {
  const person = async (name: string) => {
    const userId = `list-counts-${name}-${crypto.randomUUID()}`;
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
  await directly(async (tx) => {
    await tx`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${member.subject}, 'member',
        '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;
    await tx`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (${accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'list-counts-test')`;
    await tx`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;
  });
  const channels = await shared.admin<{ id: string }[]>`
    insert into channels (account_id, workspace_id, name)
    values (${accountId}, ${workspaceId}, 'one'), (${accountId}, ${workspaceId}, 'two')
    returning id`;
  const sites = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of sites)
    await shared.admin`
      insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
        created_by_subject_id)
      values (${id}, ${accountId}, ${workspaceId}, ${`site-${id.slice(0, 8)}`}, 'Site',
        ${owner.subject})`;
  return {
    accountId,
    workspaceId,
    owner: owner.subject,
    member: member.subject,
    channels: [null, ...channels.map((channel) => channel.id)],
    sites,
    automation: crypto.randomUUID(),
  };
}

type Org = Awaited<ReturnType<typeof workspace>>;

async function chat(org: Org, parentSessionId?: string, siteId?: string) {
  const [parent] = parentSessionId
    ? await shared.admin`select visibility from sessions where id = ${parentSessionId}`
    : [];
  const insidePrivate = parent?.visibility === "user_private";
  const { id } = await withSessionRlsActorContext({ subjectId: org.owner }, () =>
    createSession(client.db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      initialMessage: "Look at the build",
      resources: [],
      // Trigger rules make this a conversation inside the Site.
      metadata: siteId ? { _opengeniSiteOrigin: { siteId, title: "Site" } } : {},
      ...(siteId ? { visibility: "user_private" as const, subjectId: org.owner } : {}),
      createdBy: { kind: "subject", subjectId: org.owner },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      ...(parentSessionId && !insidePrivate ? { parentSessionId } : {}),
    }),
  );
  // Only a running attempt of a private chat may start its sub-chats.
  if (insidePrivate)
    await directly(
      (tx) => tx`update sessions child set parent_session_id = parent.id,
          root_session_id = parent.root_session_id, channel_id = parent.channel_id,
          visibility = parent.visibility, owner_subject_id = parent.owner_subject_id,
          owner_organization_membership_id = parent.owner_organization_membership_id,
          site_id = parent.site_id, site_access_root_id = parent.site_access_root_id,
          site_viewer_principal = parent.site_viewer_principal,
          site_owner_subject_id = parent.site_owner_subject_id
        from sessions parent where parent.id = ${parentSessionId!} and child.id = ${id}`,
    );
  return id;
}

/** Runs of one automation are one row of the list. */
async function automationRun(org: Org) {
  const id = await chat(org);
  await directly(
    (tx) => tx`update sessions set scheduled_task_id = ${org.automation} where id = ${id}`,
  );
  return id;
}

/** The ids a viewer's hint stream names for everything sent so far; null: read all. */
async function hintedIds(org: Org, subjectId: string): Promise<string[] | null> {
  const marker = crypto.randomUUID();
  const arrived = new Promise<void>((resolve) => markers.set(marker, resolve));
  await shared.admin`select pg_notify('opengeni_session_lists', ${JSON.stringify({ marker })})`;
  await arrived;
  markers.delete(marker);
  const mine = sent.filter((hint) => hint.subjectId === null || hint.subjectId === subjectId);
  if (mine.some((hint) => hint.all)) return null;
  const ids = [...new Set(mine.flatMap((hint) => (hint.sessionId ? [hint.sessionId] : [])))];
  const visible = await listVisibleSessionInvalidationHints(client.db, org.workspaceId, ids, {
    subjectId,
  });
  return [...visible.sessionIds, ...visible.siteSessionIds];
}

const page = (org: Org, subjectId: string, options: object = {}) =>
  listSessionEntriesForSubject(client.db, org.workspaceId, {
    subjectId,
    parentSessionId: null,
    includeTotals: true,
    siteConversations: "group",
    scheduledRuns: "group",
    limit: 100,
    ...options,
  });

/** One person's window: complete totals once, then only what hints name. */
class Viewer {
  state = new SessionListCountState();
  siteGroups: SessionListEntryResponse["siteGroups"];
  constructor(
    readonly org: Org,
    readonly subjectId: string,
  ) {}

  async read(request: Parameters<SessionListCountState["apply"]>[1]) {
    const answer = await page(this.org, this.subjectId, { counts: request, treeStats: "children" });
    expect(answer.totals).toBeUndefined();
    this.siteGroups = answer.siteGroups;
    for (const row of [...answer.pinned, ...answer.sessions])
      expect(row.treeStats === undefined).toBe(row.parentSessionId === null);
    return answer.counts!;
  }

  async complete() {
    this.state.apply(await this.read("all"), "all");
  }

  /** Returns the counts of the requests it needed, for tests about them. */
  async refresh(ids: string[] | null): Promise<SessionListCounts[]> {
    if (!ids || !this.state.after) {
      await this.complete();
      return [];
    }
    const answers: SessionListCounts[] = [];
    let changed: readonly string[] = ids;
    let trees: string[] = [];
    do {
      const request = { after: this.state.after, changed, trees };
      const counts = await this.read(request);
      answers.push(counts);
      const reread = this.state.apply(counts, request);
      if (reread === "all") {
        await this.complete();
        return answers;
      }
      changed = [];
      trees = [...reread];
      expect(answers.length).toBeLessThan(4);
    } while (trees.length);
    return answers;
  }

  /** Naming every chat says of each what the complete read says of it. */
  async expectNamedAlike(context: string) {
    const complete = await this.read("all");
    const all = await rows(this.org);
    const named = await this.read({
      after: complete.after,
      changed: all.map(({ id }) => id),
      trees: [],
    });
    expect({ context, sites: named.hiddenSites }).toEqual({ context, sites: complete.hiddenSites });
    const byId = new Map(named.changed.map((entry) => [entry.chat.id, entry]));
    let listed = 0;
    for (const { root, chats, recent, descendants, children, ...top } of complete.trees) {
      const tree = all.filter((row) => row.root === root.id && byId.has(row.id));
      listed += tree.length;
      expect({ context, id: root.id, descendants, children }).toEqual({
        context,
        id: root.id,
        descendants: tree.length - 1,
        children: tree.filter((row) => row.parent === root.id).length,
      });
      const told = new Map(chats.map((count) => [count.id, count]));
      for (const row of tree) {
        const count = row.parent ? told.get(row.id) : root;
        expect({ context, ...byId.get(row.id) }).toEqual({
          context,
          rootId: root.id,
          chat: { id: row.id, pauseRevision: root.pauseRevision ?? null, ...count },
          ...(row.parent ? {} : { top }),
          ...(row.parent === root.id ? { direct: true } : {}),
          // Another person's private sub-chat doesn't make it a parent for this one.
          ...(all.some(({ id, parent }) => parent === row.id && byId.has(id))
            ? { parent: true }
            : {}),
          ...(row.parent ? (recent.includes(row.id) ? { recent: true } : {}) : { recent: true }),
        });
      }
    }
    expect({ context, named: named.changed.length }).toEqual({ context, named: listed });
    expect(named.gone.length).toBe(all.length - listed);
  }

  /** Which numbers were anything but zero, so that equal zeros prove nothing. */
  readonly seen = new Set<string>();
  private note(expected: SessionListEntryResponse) {
    const numbers = (prefix: string, row: object) => {
      for (const [name, value] of Object.entries(row))
        if (typeof value === "number" && value > 0) this.seen.add(`${prefix}.${name}`);
    };
    for (const group of expected.totals!.groups) {
      numbers("project", group);
      if (group.foldedChats !== group.chats) this.seen.add("project.folded");
    }
    for (const group of expected.siteGroups ?? []) numbers("site", group);
    for (const row of expected.sessions) numbers("tree", row.treeStats ?? {});
    if (expected.pinned.length) this.seen.add("pinned chat");
  }

  /** What the window shows equals what the server's own totals say now. */
  async expectCurrent(context: string) {
    const expected = await page(this.org, this.subjectId);
    const sorted = (totals: SessionListEntryResponse["totals"]) => ({
      ...totals,
      groups: [...totals!.groups].sort((a, b) =>
        String(a.channelId).localeCompare(String(b.channelId)),
      ),
    });
    expect({ context, ...sorted(this.state.totals({ foldedChats: true })) }).toEqual({
      context,
      ...sorted(expected.totals),
    } as never);
    expect({
      context,
      siteGroups: siteGroupsWithCounts(this.siteGroups ?? [], this.state),
    }).toEqual({ context, siteGroups: expected.siteGroups ?? [] });
    this.note(expected);
    if (!this.seen.has("pinned sub-chat")) {
      const pins = await page(this.org, this.subjectId, {
        pinsOnly: true,
        parentSessionId: undefined,
        includeTotals: false,
        siteConversations: "include",
        scheduledRuns: undefined,
      });
      if (pins.pinned.some((row) => row.parentSessionId !== null)) this.seen.add("pinned sub-chat");
    }
    for (const row of [...expected.pinned, ...expected.sessions]) {
      if (row.parentSessionId !== null) continue;
      expect({ context, id: row.id, stats: this.state.treeStats(row.id) }).toEqual({
        context,
        id: row.id,
        stats: row.treeStats ?? null,
      });
    }
  }
}

function randomFrom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

const STATUSES = [
  "queued",
  "running",
  "idle",
  "idle",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "failed",
  "failed",
  "cancelled",
] as const;

type Row = { id: string; parent: string | null; root: string; site: boolean };

async function rows(org: Org): Promise<Row[]> {
  return await shared.admin<Row[]>`
    select id, parent_session_id as parent, root_session_id as root,
      site_access_root_id is not null as site from sessions
    where workspace_id = ${org.workspaceId} order by created_at, id`;
}

const finishTurns = (tx: postgres.TransactionSql, sessionId: string) =>
  tx`update session_turns set status = 'completed', finished_at = clock_timestamp()
    where session_id = ${sessionId} and finished_at is null`;

async function insertTurn(
  tx: postgres.TransactionSql,
  org: Org,
  sessionId: string,
  status: string,
  finished = false,
) {
  const id = crypto.randomUUID();
  await finishTurns(tx, sessionId);
  await tx`
    insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
      temporal_workflow_id, status, position, prompt, model, reasoning_effort, sandbox_backend,
      source, initiator_kind, initiator_subject_id, subscription_authority, finished_at)
    values (${id}, ${org.accountId}, ${org.workspaceId}, ${sessionId}, ${crypto.randomUUID()},
      'workflow', ${status}, (select coalesce(max(position), 0) + 1 from session_turns
        where session_id = ${sessionId}), 'prompt', 'test-model', 'medium', 'none',
      'user', 'subject', ${org.owner}, '{"version": 2, "personal": []}'::jsonb,
      ${finished ? tx`clock_timestamp()` : null})`;
  return id;
}

const clearWaits = (tx: postgres.TransactionSql) =>
  tx`input_wait_turn_id = null, input_wait_until = null, input_wait_reason = null,
    input_wait_set_at = null, awaiting_connection_since = null`;

async function control(org: Org, sessionId: string, action: "pause" | "resume") {
  await withWorkspaceSubjectSessionActivityRls(client.db, org.workspaceId, org.owner, (tx) =>
    mutateSessionControlInTransaction(tx, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      sessionId,
      actor: { type: "human", subjectId: org.owner },
      operationKey: crypto.randomUUID(),
      action,
    }),
  );
}

async function pauseWorkspace(org: Org, paused: boolean) {
  await directly(
    (tx) => tx`update workspace_inference_controls set revision = revision + 1,
      workspace_state = ${paused ? "paused" : "active"},
      workspace_pause_revision = ${paused ? tx`revision + 1` : null}
      where workspace_id = ${org.workspaceId}`,
  );
}

/** An admission block holds the chat's prompt, or lets it go again. */
async function holdPrompt(sessionId: string) {
  await directly(
    (tx) => tx`update sessions set admission_block = case when admission_block is null
      then jsonb_build_object('reason', 'personal_resource_grant_required', 'sqlState', null,
        'retryPolicy', 'explicit_recheck', 'blockedAt', '2026-01-01T00:00:00.000Z', 'attemptId', gen_random_uuid(),
        'fence', jsonb_build_object('lastSequence', 1, 'controlVersion', 1),
        'previousStatus', status)
      end where id = ${sessionId} and status not in ('failed', 'cancelled')`,
  );
}

/** A sub-chat fails, and its parent has yet to hear of it. */
async function fail(org: Org, failing: { id: string; parent: string | null }) {
  await directly(async (tx) => {
    const turn = await insertTurn(tx, org, failing.id, "failed", true);
    const key = `child-completion:${failing.id}:turn:${turn}`;
    await tx`
      insert into session_system_update_outbox (account_id, workspace_id, source_session_id,
        target_session_id, dedupe_key, kind, classification, source_id, summary, payload,
        created_at)
      values (${org.accountId}, ${org.workspaceId}, ${failing.id}, ${failing.parent}, ${key},
        'child_terminal_result', 'failure', ${failing.id}, 'failed',
        '{"type":"child_terminal_result"}'::jsonb, clock_timestamp())`;
    await tx`update sessions set status = 'failed', active_turn_id = null, ${clearWaits(tx)}
      where id = ${failing.id}`;
    await tx`update session_event_cursors set last_sequence = last_sequence + 1,
      last_meaningful_sequence = last_sequence + 1, activity_at = clock_timestamp()
      where session_id = ${failing.id}`;
  });
}

/** The parent takes over the chat's newest failure, in a new turn or in the one that runs. */
async function takeOver(chatId: string) {
  await directly(async (tx) => {
    const [taken] = await tx`
      insert into session_system_updates (account_id, workspace_id, session_id, kind,
        classification, source_id, dedupe_key, summary, payload, state,
        delivered_history_item_id)
      select account_id, workspace_id, target_session_id, kind, classification, source_id,
        dedupe_key, summary, payload, 'delivered', gen_random_uuid()
      from session_system_update_outbox
      where source_session_id = ${chatId} and kind = 'child_terminal_result'
      order by created_at desc limit 1
      returning session_id`;
    // A delivery always counts as activity, also in the middle of a turn.
    await tx`update sessions set updated_at = clock_timestamp() where id = ${taken!.session_id}`;
  });
}

/** Every kind of change the numbers depend on, as the product stores it. */
const changes: Record<
  string,
  (
    org: Org,
    random: ReturnType<typeof randomFrom>,
    all: Row[],
    any: Row,
  ) => Promise<unknown | "read all">
> = {
  async status(org, random, _all, any) {
    const status = random.pick(STATUSES);
    await directly(async (tx) => {
      await finishTurns(tx, any.id);
      await tx`update session_human_input_requests set status = 'answered'
        where session_id = ${any.id} and status = 'pending'`;
      const turn =
        status === "requires_action" || status === "running"
          ? await insertTurn(tx, org, any.id, status)
          : null;
      await tx`update sessions set status = ${status}, active_turn_id = ${turn},
        ${clearWaits(tx)} where id = ${any.id}`;
    });
  },
  /** A question the agent's parent may answer first, and later no longer. */
  async heldQuestion(org, random, all) {
    const asking = random.pick(all.filter((row) => row.parent));
    const parentRuns = random.next() < 0.7;
    await directly(async (tx) => {
      const turn = await insertTurn(tx, org, asking.id, "requires_action");
      const attempt = crypto.randomUUID();
      await tx`
        insert into session_human_input_requests (account_id, workspace_id, session_id, turn_id,
          turn_generation, creation_attempt_id, tool_call_id, questions, held_for_agent)
        values (${org.accountId}, ${org.workspaceId}, ${asking.id}, ${turn}, 1, ${attempt},
          'call', '[]'::jsonb, true)`;
      const key = `child-requires-action:${asking.id}:${turn}:1`;
      await tx`
        insert into session_system_update_outbox (account_id, workspace_id, source_session_id,
          target_session_id, dedupe_key, kind, classification, source_id, summary, payload, status)
        values (${org.accountId}, ${org.workspaceId}, ${asking.id}, ${asking.parent}, ${key},
          'child_requires_action', 'action_required', ${asking.id}, 'asks',
          '{"type":"child_requires_action"}'::jsonb, 'delivered')`;
      const answering = parentRuns ? await insertTurn(tx, org, asking.parent!, "running") : null;
      await tx`
        insert into session_system_updates (account_id, workspace_id, session_id, kind,
          classification, source_id, dedupe_key, summary, payload, state, delivered_turn_id,
          delivered_history_item_id)
        values (${org.accountId}, ${org.workspaceId}, ${asking.parent}, 'child_requires_action',
          'action_required', ${asking.id}, ${key}, 'asks', '{"type":"child_requires_action"}'::jsonb,
          ${answering ? "delivered" : "pending"}, ${answering},
          ${answering ? crypto.randomUUID() : null})`;
      await tx`update sessions set status = 'requires_action', active_turn_id = ${turn},
        ${clearWaits(tx)} where id = ${asking.id}`;
      await tx`update sessions set status = ${answering ? "running" : "queued"},
        active_turn_id = ${answering} where id = ${asking.parent}`;
    });
  },
  /** The parent takes over a failure: at once, a few steps later, or never. */
  async handledFailure(org, random, all) {
    const [waiting] = await shared.admin<{ chat: string }[]>`
      select failure.source_session_id as chat from session_system_update_outbox failure
      where failure.workspace_id = ${org.workspaceId} and failure.kind = 'child_terminal_result'
        and not exists (select from session_system_updates taken
          where taken.session_id = failure.target_session_id
            and taken.dedupe_key = failure.dedupe_key)
      order by failure.created_at limit 1`;
    if (waiting && random.next() < 0.7) return await takeOver(waiting.chat);
    const failing = random.pick(all.filter((row) => row.parent));
    await fail(org, failing);
    if (random.next() < 0.3) await takeOver(failing.id);
  },
  async inputWait(org, _random, _all, any) {
    await directly(async (tx) => {
      const turn = await insertTurn(tx, org, any.id, "completed", true);
      await tx`update sessions set status = 'idle', active_turn_id = null, ${clearWaits(tx)}
        where id = ${any.id}`;
      await tx`update sessions set input_wait_turn_id = ${turn}, input_wait_reason = 'waiting',
        input_wait_until = now() + interval '1 hour', input_wait_set_at = now()
        where id = ${any.id}`;
    });
  },
  async connectionWait(_org, _random, _all, any) {
    await directly(
      (tx) => tx`update sessions set status = 'idle', active_turn_id = null,
        awaiting_connection_since = clock_timestamp() where id = ${any.id}`,
    );
  },
  async admissionBlock(_org, _random, _all, any) {
    await holdPrompt(any.id);
  },
  async message(_org, _random, _all, any) {
    await directly(
      (tx) => tx`update session_event_cursors set last_sequence = last_sequence + 1,
        last_meaningful_sequence = last_sequence + 1, activity_at = clock_timestamp()
        where session_id = ${any.id}`,
    );
  },
  async attention(org, random, _all, any) {
    const [cursor] = await shared.admin`
      select last_sequence from session_event_cursors where session_id = ${any.id}`;
    await setSessionAttention(client.db, {
      workspaceId: org.workspaceId,
      subjectId: random.pick([org.owner, org.member]),
      sessionId: any.id,
      ...random.pick([
        { unread: false, acknowledgedThroughSequence: Number(cursor!.last_sequence) },
        { unread: true },
        { unread: false },
        { activelyWorking: true },
        { activelyWorking: false },
      ]),
    });
  },
  async pin(org, random, _all, any) {
    await setSessionPin(client.db, {
      workspaceId: org.workspaceId,
      subjectId: random.pick([org.owner, org.member]),
      sessionId: any.id,
      pinned: random.next() < 0.5,
    });
  },
  async control(org, random, _all, any) {
    await control(org, any.id, random.pick(["pause", "pause", "resume"] as const));
  },
  async workspaceControl(org, random) {
    await pauseWorkspace(org, random.next() < 0.5);
    // Its own event makes every window read everything again.
    return "read all";
  },
  async archive(_org, random, _all, any) {
    const archive = random.next() < 0.4;
    await directly(
      (tx) => tx`update sessions set
        archived_at = case when archived_at is null and ${archive} then clock_timestamp() end
        where id = ${any.root}`,
    );
  },
  async project(org, random, _all, any) {
    await directly(
      (tx) => tx`update sessions set channel_id = ${random.pick(org.channels)}
        where root_session_id = ${any.root}`,
    );
  },
  /** No product path does this; the numbers must survive it all the same. */
  async otherParent(_org, random, all, any) {
    if (!any.parent || all.some((row) => row.parent === any.id)) return;
    const parent = random.pick(all.filter((row) => row.id !== any.id && row.site === any.site));
    if (!parent) return;
    // A question stays with the agent it was sent to, also after such a move.
    const [asked] = await shared.admin`select 1 from session_human_input_requests
      where session_id = ${any.id} and status = 'pending'`;
    if (asked) return;
    await directly(
      (tx) => tx`update sessions set parent_session_id = ${parent.id},
        root_session_id = ${parent.root} where id = ${any.id}`,
    );
  },
  async newChat(org, random, _all, any) {
    const parent = random.next() < 0.75 ? any.id : undefined;
    const site = !parent && random.next() < 0.5 ? random.pick(org.sites) : undefined;
    if (!parent && !site && random.next() < 0.6) await automationRun(org);
    else await chat(org, parent, site);
  },
  /** Said by no hint: every answer tells which Sites are hidden. */
  async siteState(org, random) {
    const subjectId = random.pick([org.owner, org.member]);
    await setSiteSidebarState(client.db, {
      workspaceId: org.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: random.pick(org.sites),
      ...random.pick([{ archived: true }, { archived: false }, { pinned: true }]),
    });
  },
  async audience(org, random, all) {
    const private_ = random.next() < 0.3;
    const root = random.pick(all.filter((row) => !row.parent));
    if (root.site) return;
    await directly(
      (tx) => tx`update sessions set
        visibility = ${private_ ? "user_private" : "workspace_shared"},
        owner_subject_id = ${org.owner}, owner_organization_membership_id = (
          select id from organization_memberships
          where account_id = ${org.accountId} and subject_id = ${org.owner})
        where root_session_id = ${root.id}`,
    );
  },
  async remove(org, random, all, any) {
    if (all.length < 12) return;
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: org.workspaceId,
      subjectId: org.owner,
      sessionId: random.next() < 0.7 ? any.id : any.root,
    }).catch(() => undefined);
  },
};

/** What the product refuses here: too deep a tree, or a chat in a state that forbids it. */
function refused(error: unknown) {
  if (
    error instanceof SessionSpawnDeniedDbError ||
    error instanceof SessionControlConflictError ||
    error instanceof SessionArchivedPinError ||
    nestedPostgresSqlState(error) === "42501"
  )
    return;
  throw error;
}

/** Every number, and the two places a pin moves one to. */
const EXPECTED = [
  ...["project", "site"].flatMap((row) =>
    ["total", "attention", "failed", "active", "queued", "waiting", "unread", "activeWork"].map(
      (name) => `${row}.${name}`,
    ),
  ),
  ...["running", "queued", "waiting", "attention", "paused", "pausedWork", "failed", "unread"].map(
    (name) => `tree.${name}Descendants`,
  ),
  "tree.unreadFailedDescendants",
  "tree.activelyWorkingDescendants",
  "project.folded",
  "pinned chat",
  "pinned sub-chat",
];

describe("a chat list's totals from the chats that changed", () => {
  const seeds = (process.env.SESSION_LIST_COUNTS_SEEDS ?? "3,4,11").split(",").map(Number);
  const seen = new Set<string>();
  test.each(seeds)(
    "equal the server's own totals after every change (seed %i)",
    async (seed) => {
      const org = await workspace();
      const random = randomFrom(seed);
      await chat(org);
      await chat(org, await chat(org, undefined, org.sites[0]));
      await automationRun(org);
      await automationRun(org);
      for (let count = 0; count < 14; count += 1)
        await changes.newChat!(org, random, [], random.pick(await rows(org))).catch(refused);
      const viewers = [new Viewer(org, org.owner), new Viewer(org, org.member)];
      sent.length = 0;
      for (const viewer of viewers) await viewer.complete();
      const steps = Number(process.env.SESSION_LIST_COUNTS_STEPS ?? 90);
      const names = [
        ...Object.keys(changes),
        "attention",
        "attention",
        "pin",
        "control",
        "control",
      ];
      for (let step = 0; step < steps; step += 1) {
        const made: string[] = [];
        let readAll = false;
        for (let count = Math.floor(random.next() * 3); count >= 0; count -= 1) {
          const all = await rows(org);
          const name = random.pick(names);
          made.push(name);
          const done = await changes[name]!(org, random, all, random.pick(all)).catch(refused);
          if (done === "read all") readAll = true;
        }
        const context = `step ${step}: ${made.join(", ")}`;
        for (const viewer of viewers) {
          const ids = await hintedIds(org, viewer.subjectId);
          await viewer.refresh(readAll ? null : ids);
          await viewer.expectCurrent(context);
        }
        await viewers[step % 2]!.expectNamedAlike(context);
        sent.length = 0;
      }
      for (const viewer of viewers) for (const name of viewer.seen) seen.add(name);
    },
    600_000,
  );

  test("each number was above zero at some point", () => {
    expect(EXPECTED.filter((name) => !seen.has(name))).toEqual([]);
  });

  test("count a chat once, whether the complete read saw it or not", async () => {
    const org = await workspace();
    const root = await chat(org);
    const early = await chat(org, root);
    const viewer = new Viewer(org, org.owner);
    const named = async (id: string) => {
      await viewer.refresh([id]);
      await viewer.expectCurrent(id);
    };

    // Created before the complete read, committed after it.
    const late = crypto.randomUUID();
    let commit!: () => void;
    const held = new Promise<void>((resolve) => (commit = resolve));
    let written!: () => void;
    const creating = new Promise<void>((resolve) => (written = resolve));
    const created = directly(async (tx) => {
      for (const table of ["sessions", "session_event_cursors"]) {
        const key = table === "sessions" ? "id" : "session_id";
        await tx.unsafe(
          `insert into ${table} select (jsonb_populate_record(null::${table}, to_jsonb(old)
             || jsonb_build_object($1::text, $2::text${table === "sessions" ? ", 'created_at', now()" : ""}))).*
           from ${table} old where ${key} = $3`,
          [key, late, early],
        );
      }
      written();
      await held;
    });
    await creating;
    await viewer.complete();
    expect(viewer.state.treeStats(root)).toMatchObject({ totalDescendants: 1 });
    await hintedIds(org, org.owner);
    sent.length = 0;
    commit();
    await created;
    expect(await hintedIds(org, org.owner)).toContain(late);
    await named(late);
    expect(viewer.state.treeStats(root)).toMatchObject({ totalDescendants: 2 });
    for (const id of [late, early, root]) await named(id);

    await directly(
      (tx) => tx`update sessions set created_at = created_at - interval '1 hour'
        where workspace_id = ${org.workspaceId}`,
    );
    // An old chat the complete read counted without naming it.
    await viewer.complete();
    for (const id of [early, late, early]) await named(id);
    expect(viewer.state.treeStats(root)).toMatchObject({ totalDescendants: 2 });

    // A window that slept: its limit is far behind chats it knows and new ones.
    const counts = await viewer.read("all");
    const after = new Date(Date.parse(counts.after) - 3_600_000).toISOString();
    viewer.state.apply({ ...counts, after, trees: counts.trees.map(sawRecent) }, "all");
    function sawRecent(tree: SessionListCounts["trees"][number]) {
      return { ...tree, recent: [early, late] };
    }
    const added = await chat(org, root);
    for (const id of [added, early, added, late]) await named(id);
    expect(viewer.state.treeStats(root)).toMatchObject({ totalDescendants: 3 });
  });

  test("say which named chats the list doesn't hold", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const viewer = new Viewer(org, org.owner);
    await viewer.complete();
    const elsewhere = crypto.randomUUID();
    await directly((tx) => tx`update sessions set archived_at = now() where id = ${root}`);
    const { after } = viewer.state;
    expect(
      await viewer.read({ after: after!, changed: [child, root, elsewhere], trees: [root] }),
    ).toMatchObject({
      trees: [],
      changed: [],
      gone: [
        { id: child, rootId: root },
        { id: root, rootId: root },
        { id: elsewhere, rootId: null },
      ],
    });
  });

  test("are left out under a host's own access rules, and rows keep their sub-chats", async () => {
    const org = await workspace();
    const root = await chat(org);
    await chat(org, root);
    const read = (options: object) =>
      page(org, org.owner, { authorizationScope: { kind: "all" }, ...options });
    const before = await read({});
    expect(before.totals).toBeDefined();
    expect(before.sessions[0]!.treeStats).toMatchObject({ totalDescendants: 1 });
    expect(await read({ counts: "all", treeStats: "children" })).toEqual(before);
  });

  test("are given for the plain list of active top-level chats alone", () => {
    const plain = { subjectId: "person", parentSessionId: null } as const;
    expect(sessionListCountsApply(plain)).toBe(true);
    expect(sessionListCountsApply({ ...plain, archiveStatus: "active", search: "  " })).toBe(true);
    const at = new Date(0);
    const id = crypto.randomUUID();
    const narrower: ListSessionsForSubjectOptions[] = [
      { subjectId: "person" },
      { ...plain, parentSessionId: id },
      { ...plain, archiveStatus: "archived" },
      { ...plain, archivedOnly: true },
      { ...plain, pinsOnly: true },
      { ...plain, cursor: { createdAt: at, id } as never },
      { ...plain, search: "build" },
      { ...plain, needsYouOnly: true },
      { ...plain, mineOnly: true },
      { ...plain, contentArchivedOnly: true },
      { ...plain, originSiteId: id },
      { ...plain, siteAccessId: id },
      { ...plain, createdBy: { subjectId: "person" } },
      { ...plain, updatedFrom: at },
      { ...plain, updatedBefore: at },
      { ...plain, createdFrom: at },
      { ...plain, createdBefore: at },
      { ...plain, scopeSubjectId: "person" },
      { ...plain, sessionIds: [] },
      { ...plain, authorizationScope: { kind: "all" } },
      { ...plain, channelId: null },
      { ...plain, scheduledTaskId: id },
    ];
    expect(narrower.filter(sessionListCountsApply)).toEqual([]);
  });

  test("leave the summary of its sub-chats on a sub-chat's own row", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    await chat(org, child);
    for (const sessionId of [root, child])
      await setSessionPin(client.db, {
        workspaceId: org.workspaceId,
        subjectId: org.owner,
        sessionId,
        pinned: true,
      });
    const { pinned } = await page(org, org.owner, {
      pinsOnly: true,
      parentSessionId: undefined,
      includeTotals: false,
      siteConversations: "include",
      scheduledRuns: undefined,
      treeStats: "children",
    });
    const byId = new Map(pinned.map((row) => [row.id, row.treeStats]));
    expect([...byId.keys()].sort()).toEqual([root, child].sort());
    expect(byId.get(root)).toBeUndefined();
    expect(byId.get(child)).toMatchObject({ totalDescendants: 1 });
  });

  test("count every status as the server's own totals do", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const viewer = new Viewer(org, org.owner);
    await viewer.complete();
    const running = new Set<string>();
    for (const status of new Set(STATUSES)) {
      await directly(
        (tx) => tx`update sessions set status = ${status} where id = any(${[root, child]}::uuid[])`,
      );
      await viewer.refresh([root, child]);
      await viewer.expectCurrent(status);
      await viewer.expectNamedAlike(status);
      if (viewer.state.treeStats(root)!.runningDescendants) running.add(status);
    }
    expect([...running].sort()).toEqual(["recovering", "running"]);
  });

  test("hold a chat resumed at the very revision of the workspace's pause", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const viewer = new Viewer(org, org.owner);
    await pauseWorkspace(org, true);
    for (const [offset, paused] of [
      [-1, 1],
      [0, 1],
      [1, 0],
    ] as const) {
      await directly(
        (tx) => tx`update sessions
          set subtree_run_override_revision = control.workspace_pause_revision + ${offset},
            control_version = control.workspace_pause_revision + 1
          from workspace_inference_controls control
          where control.workspace_id = ${org.workspaceId} and sessions.id = ${child}`,
      );
      await viewer.complete();
      expect(viewer.state.treeStats(root)!.pausedDescendants).toBe(paused);
      await viewer.expectCurrent(`${offset}`);
      await viewer.expectNamedAlike(`${offset}`);
    }
  });

  test("say with every answer which Sites this person hides", async () => {
    const org = await workspace();
    const [siteId] = org.sites;
    await chat(org, undefined, siteId);
    const viewers = [new Viewer(org, org.owner), new Viewer(org, org.member)];
    for (const viewer of viewers) await viewer.complete();
    const hidden = async () => {
      const answers = [];
      for (const viewer of viewers) {
        const { after } = viewer.state;
        answers.push((await viewer.read({ after: after!, changed: [], trees: [] })).hiddenSites);
      }
      return answers;
    };
    const [before, others] = await hidden();
    const setHidden = (archived: boolean) =>
      setSiteSidebarState(client.db, {
        workspaceId: org.workspaceId,
        subjectId: org.owner,
        viewer: { privateSubject: ownPrivateSubject(org.owner) },
        siteId: siteId!,
        archived,
      });
    await setHidden(true);
    const [after, stillOthers] = await hidden();
    expect(after).not.toBe(before);
    expect(stillOthers).toBe(others);
    // No hint names a chat for this, and the numbers follow all the same.
    for (const viewer of viewers) {
      await viewer.refresh([]);
      await viewer.expectCurrent(viewer.subjectId);
    }
    await setHidden(false);
    expect((await hidden())[0]).toBe(before);
  });

  test("say what holds a chat, however many levels lie in between", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const grandchild = await chat(org, child);
    const viewer = new Viewer(org, org.owner);
    await viewer.complete();
    const steps = [
      ["pause", root, 2],
      ["resume", grandchild, 1],
      ["pause", child, 2],
      ["resume", child, 0],
      ["pause", "workspace", 2],
      ["resume", child, 0],
      ["resume", "workspace", 0],
      ["pause", grandchild, 1],
    ] as const;
    for (const [index, [action, target, paused]] of steps.entries()) {
      const context = `${index}: ${action}`;
      await hintedIds(org, org.owner);
      sent.length = 0;
      if (target === "workspace") {
        await pauseWorkspace(org, action === "pause");
        await viewer.complete();
      } else {
        await control(org, target, action);
        await viewer.refresh(await hintedIds(org, org.owner));
      }
      const { pausedDescendants } = viewer.state.treeStats(root)!;
      expect({ context, pausedDescendants }).toEqual({ context, pausedDescendants: paused });
      await viewer.expectCurrent(context);
      await viewer.expectNamedAlike(context);
    }
  });

  test("say which pins count for a chat: its own and any but the top one's above it", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const grandchild = await chat(org, child);
    const viewer = new Viewer(org, org.owner);
    const pin = (sessionId: string, pinned: boolean) =>
      setSessionPin(client.db, {
        workspaceId: org.workspaceId,
        subjectId: org.owner,
        sessionId,
        pinned,
      });
    const pinnedBelow = async () => {
      await viewer.complete();
      const { after } = viewer.state;
      const { changed } = await viewer.read({
        after: after!,
        changed: [child, grandchild],
        trees: [],
      });
      return changed.flatMap((row) => (row.chat.pinned ? [row.chat.id] : []));
    };
    await pin(root, true);
    expect(await pinnedBelow()).toEqual([]);
    await viewer.expectNamedAlike("top");
    await pin(child, true);
    expect((await pinnedBelow()).sort()).toEqual([child, grandchild].sort());
    await viewer.expectNamedAlike("both");
    await pin(root, false);
    await viewer.complete();
    await viewer.expectCurrent("sub-chat");
    await viewer.expectNamedAlike("sub-chat");
  });

  test("count a chat that asks as needing you, unless its prompt is held", async () => {
    const org = await workspace();
    const root = await chat(org);
    const viewer = new Viewer(org, org.owner);
    await viewer.complete();
    const asks = async () => {
      await viewer.refresh([root]);
      await viewer.expectCurrent("asks");
      return viewer.state.totals().needsYouCount;
    };
    await directly(async (tx) => {
      const turn = await insertTurn(tx, org, root, "requires_action");
      await tx`update sessions set status = 'requires_action', active_turn_id = ${turn}
        where id = ${root}`;
    });
    expect(await asks()).toBe(1);
    await holdPrompt(root);
    expect(await asks()).toBe(0);
    await holdPrompt(root);
    expect(await asks()).toBe(1);
  });

  test("follow a failure its parent takes over later", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    const viewer = new Viewer(org, org.owner);
    await hintedIds(org, org.owner);
    await fail(org, { id: child, parent: root });
    await viewer.complete();
    expect(viewer.state.treeStats(root)!.unreadFailedDescendants).toBe(1);
    await hintedIds(org, org.owner);
    sent.length = 0;
    await takeOver(child);
    // Only the parent changed, and it brings the failed chats below it.
    expect(await hintedIds(org, org.owner)).toEqual([root]);
    await viewer.refresh([root]);
    expect(viewer.state.treeStats(root)!.unreadFailedDescendants).toBe(0);
    await viewer.expectCurrent("taken over");
  });

  test("hint what one person read to that person's windows alone", async () => {
    const org = await workspace();
    const root = await chat(org);
    const child = await chat(org, root);
    await directly(
      (tx) => tx`update session_event_cursors set last_sequence = last_sequence + 1,
        last_meaningful_sequence = last_sequence + 1 where session_id = ${child}`,
    );
    const viewers = [new Viewer(org, org.owner), new Viewer(org, org.member)];
    for (const viewer of viewers) await viewer.complete();
    const [cursor] = await shared.admin`
      select last_sequence from session_event_cursors where session_id = ${child}`;
    await hintedIds(org, org.owner);
    sent.length = 0;
    await setSessionAttention(client.db, {
      workspaceId: org.workspaceId,
      subjectId: org.member,
      sessionId: child,
      unread: false,
      acknowledgedThroughSequence: Number(cursor!.last_sequence),
    });
    expect(await hintedIds(org, org.owner)).toEqual([]);
    expect(await hintedIds(org, org.member)).toEqual([child]);
    const unread = () => viewers.map((viewer) => viewer.state.treeStats(root)!.unreadDescendants);
    expect(unread()).toEqual([1, 1]);
    for (const viewer of viewers) await viewer.refresh([child]);
    expect(unread()).toEqual([1, 0]);
    for (const viewer of viewers) await viewer.expectCurrent(viewer.subjectId);

    // Marked unread again after it was read to the end.
    await setSessionAttention(client.db, {
      workspaceId: org.workspaceId,
      subjectId: org.member,
      sessionId: child,
      unread: true,
    });
    for (const viewer of viewers) await viewer.refresh([child]);
    expect(unread()).toEqual([1, 1]);
    for (const viewer of viewers) await viewer.expectCurrent(viewer.subjectId);
  });
});
