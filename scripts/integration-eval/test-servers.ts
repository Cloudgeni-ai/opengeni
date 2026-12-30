/**
 * Local stand-ins for the harness's tests: the services the fixtures talk to,
 * and the part of the Opengeni public API the runner uses. The chats are
 * scripted, so no model, account or network outside this machine is involved.
 */
import type { SessionEvent } from "./api";

export const CONNECTED = "11111111-1111-4111-8111-111111111111";
export const EMPTY = "22222222-2222-4222-8222-222222222222";
export const MODEL = "test/model";

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

type Annotation = {
  id: number;
  content: string;
  scope: string;
  deleted: boolean;
  date_marker: string;
};
type Issue = {
  id: string;
  shortId: string;
  title: string;
  status: string;
  metadata: { type: string };
  tag: string;
};

export const AIRTABLE = {
  base: "appHalcyonCRM0001",
  table: "tblAccounts000001",
  /** The table's fields by id. */
  fields: {
    fldName0000000001: "Name",
    fldPlan0000000001: "Plan",
    fldMrr00000000001: "MRR",
    fldStatus00000001: "Status",
    fldOwner000000001: "Owner",
  } as Record<string, string>,
};

type AirtableField = {
  id: string;
  name: string;
  type: string;
  options?: { choices?: { name: string }[] };
};

/** ClickUp, PostHog, Cloudflare, Supabase, Airtable and Sentry, as far as the fixtures use them. */
export class FakeServices {
  tasks: { id: string; name: string }[] = [];
  annotations: Annotation[] = [];
  namespaces: { id: string; title: string }[] = [];
  rows: { run: string; note: string }[] = [];
  records: { id: string; fields: Record<string, unknown> }[] = [];
  airtableTables = [
    {
      id: AIRTABLE.table,
      name: "Accounts",
      fields: Object.entries(AIRTABLE.fields).map(([id, name]): AirtableField => {
        const choices = { Plan: ["Starter", "Pro"], Status: ["Trial", "Active"] }[name];
        return {
          id,
          name,
          type: choices ? "singleSelect" : name === "MRR" ? "currency" : "singleLineText",
          ...(choices ? { options: { choices: choices.map((item) => ({ name: item })) } } : {}),
        };
      }),
    },
  ];
  issues: Issue[] = [];
  /** `METHOD /path` of every request, in order. */
  requests: string[] = [];
  /** Answer this request with an error instead. */
  fail: (method: string, path: string) => number | null = () => null;
  /** Carry this request out, then answer with an error anyway. */
  failAfter: (method: string, path: string) => number | null = () => null;
  annotationsNext: string | null = null;
  pageSize = 100;
  private next = 100;
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => this.answer(request),
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** The variables every fixture needs, pointing here. */
  get env(): Record<string, string> {
    return {
      VERIFY_POLL_MS: "1",
      VERIFY_CLICKUP_API_URL: `${this.url}/clickup`,
      VERIFY_CLICKUP_TOKEN: "clickup-token",
      VERIFY_CLICKUP_LIST_ID: "9001",
      VERIFY_POSTHOG_API_URL: `${this.url}/posthog`,
      VERIFY_POSTHOG_API_KEY: "posthog-key",
      VERIFY_POSTHOG_PROJECT_ID: "7",
      VERIFY_CLOUDFLARE_API_URL: `${this.url}/cloudflare`,
      VERIFY_CLOUDFLARE_API_TOKEN: "cloudflare-token",
      VERIFY_CLOUDFLARE_ACCOUNT_ID: "cftest",
      VERIFY_SUPABASE_API_URL: `${this.url}/supabase`,
      VERIFY_SUPABASE_PROJECT_REF: "halcyonref",
      VERIFY_SUPABASE_SERVICE_KEY: "sb_secret_test",
      VERIFY_AIRTABLE_API_URL: `${this.url}/airtable`,
      VERIFY_AIRTABLE_TOKEN: "airtable-token",
      VERIFY_AIRTABLE_BASE_ID: AIRTABLE.base,
      VERIFY_AIRTABLE_TABLE_ID: AIRTABLE.table,
      VERIFY_SENTRY_API_URL: `${this.url}/sentry`,
      VERIFY_SENTRY_DSN: `${this.url.replace("//", "//dsnkey@")}/42`,
      VERIFY_SENTRY_TOKEN: "sentry-token",
      VERIFY_SENTRY_ORG: "halcyon",
    };
  }

  stop(): void {
    void this.server.stop(true);
  }

  id(): string {
    this.next += 1;
    return String(this.next);
  }

  addAnnotation(content: string, more: Partial<Annotation> = {}): Annotation {
    const annotation = {
      id: Number(this.id()),
      content,
      scope: "project",
      deleted: false,
      date_marker: new Date().toISOString(),
      ...more,
    };
    this.annotations.push(annotation);
    return annotation;
  }

  private async answer(request: Request): Promise<Response> {
    const answered = await this.route(request);
    const failure = this.failAfter(request.method, new URL(request.url).pathname);
    return failure ? reply({ error: "no" }, failure) : answered;
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const { pathname, searchParams } = url;
    this.requests.push(`${method} ${pathname}`);
    const failure = this.fail(method, pathname);
    if (failure) return reply({ error: "no" }, failure);
    const last = decodeURIComponent(pathname.replace(/\/$/, "").split("/").at(-1)!);
    const page = <T>(items: T[], index: number) =>
      items.slice(index * this.pageSize, (index + 1) * this.pageSize);
    const authorized = (token: string) => request.headers.get("authorization") === token;
    const denied = () => reply({ error: "bad credentials" }, 401);

    if (pathname.startsWith("/clickup/api/v2/")) {
      if (!authorized("clickup-token")) return denied();
      if (method === "DELETE" && pathname === `/clickup/api/v2/task/${last}`) {
        const before = this.tasks.length;
        this.tasks = this.tasks.filter((task) => task.id !== last);
        return this.tasks.length < before ? new Response(null, { status: 204 }) : reply({}, 404);
      }
      if (pathname !== "/clickup/api/v2/list/9001/task") return reply({}, 404);
      if (method === "POST") {
        const task = { id: this.id(), name: ((await request.json()) as { name: string }).name };
        this.tasks.push(task);
        return reply(task);
      }
      const index = Number(searchParams.get("page"));
      return reply({
        tasks: page(this.tasks, index),
        last_page: (index + 1) * this.pageSize >= this.tasks.length,
      });
    }

    if (pathname.startsWith("/posthog/api/projects/7/annotations/")) {
      if (!authorized("Bearer posthog-key")) return denied();
      if (method === "PATCH") {
        const found = this.annotations.find((item) => String(item.id) === last);
        if (!found) return reply({}, 404);
        Object.assign(found, await request.json());
        return reply(found);
      }
      const wanted = searchParams.get("search") ?? "";
      const index = Number(searchParams.get("page") ?? 0);
      const matching = this.annotations.filter(
        (item) => !item.deleted && item.content.includes(wanted),
      );
      const more = new URL(url);
      more.searchParams.set("page", String(index + 1));
      return reply({
        results: page(matching, index),
        next:
          this.annotationsNext ??
          ((index + 1) * this.pageSize < matching.length ? more.href : null),
      });
    }

    if (pathname.startsWith("/cloudflare/client/v4/accounts/cftest/storage/kv/namespaces")) {
      if (!authorized("Bearer cloudflare-token")) return denied();
      if (method === "DELETE") {
        this.namespaces = this.namespaces.filter((item) => item.id !== last);
        return reply({ success: true });
      }
      return reply({ result: page(this.namespaces, Number(searchParams.get("page")) - 1) });
    }

    if (pathname === "/supabase/rest/v1/halcyon_eval_notes") {
      if (request.headers.get("apikey") !== "sb_secret_test") return denied();
      if (method === "DELETE") {
        const run = /^eq\.(.+)$/.exec(searchParams.get("run") ?? "")?.[1];
        if (!run) return reply({ error: "DELETE needs a filter" }, 400);
        this.rows = this.rows.filter((item) => item.run !== run);
        return new Response(null, { status: 204 });
      }
      const filter = /^\(run\.eq\.(\w+),note\.ilike\.\*(\w+)\*\)$/.exec(
        searchParams.get("or") ?? "",
      );
      if (!filter) return reply({ error: "unexpected filter" }, 400);
      return reply(
        this.rows.filter((item) => item.run === filter[1] || item.note.includes(filter[2]!)),
      );
    }

    if (pathname.startsWith("/airtable/v0/")) {
      if (!authorized("Bearer airtable-token")) return denied();
      if (pathname === `/airtable/v0/meta/bases/${AIRTABLE.base}/tables`)
        return reply({ tables: this.airtableTables });
      const records = `/airtable/v0/${AIRTABLE.base}/${AIRTABLE.table}`;
      if (method === "DELETE" && pathname === `${records}/${last}`) {
        const before = this.records.length;
        this.records = this.records.filter((item) => item.id !== last);
        // A record that is gone looks like one the token may not touch.
        return this.records.length < before
          ? reply({ id: last, deleted: true })
          : reply({ error: { type: "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND" } }, 403);
      }
      if (method !== "GET" || pathname !== records) return reply({}, 404);
      const wanted = /^FIND\("(\w+)", \{Name\}\)$/.exec(
        searchParams.get("filterByFormula") ?? "",
      )?.[1];
      if (!wanted) return reply({ error: "unexpected formula" }, 422);
      const index = Number(searchParams.get("offset") ?? 0);
      const matching = this.records.filter((item) => String(item.fields.Name).includes(wanted));
      return reply({
        records: page(matching, index),
        ...((index + 1) * this.pageSize < matching.length ? { offset: String(index + 1) } : {}),
      });
    }

    if (pathname === "/api/42/envelope/") {
      if (!request.headers.get("x-sentry-auth")?.includes("sentry_key=dsnkey")) return denied();
      const event = JSON.parse((await request.text()).trim().split("\n")[2]!) as {
        tags: { halcyon_eval: string };
        exception: { values: { type: string }[] };
      };
      const type = event.exception.values[0]!.type;
      const id = this.id();
      this.issues.push({
        id,
        shortId: `HALCYON-WEB-${id}`,
        title: `${type}: synthetic`,
        status: "unresolved",
        metadata: { type },
        tag: event.tags.halcyon_eval,
      });
      return reply({});
    }
    if (pathname.startsWith("/sentry/api/0/")) {
      if (!authorized("Bearer sentry-token")) return denied();
      if (pathname === "/sentry/api/0/organizations/halcyon/issues/") {
        if (searchParams.get("project") !== "42") return reply([]);
        const tag = /^halcyon_eval:(.+)$/.exec(searchParams.get("query") ?? "")?.[1];
        return reply(this.issues.filter((issue) => issue.tag === tag));
      }
      const issue = this.issues.find((item) => item.id === last);
      if (!issue || pathname !== `/sentry/api/0/organizations/halcyon/issues/${last}/`)
        return reply({}, 404);
      if (method === "DELETE") {
        this.issues = this.issues.filter((item) => item !== issue);
        return new Response(null, { status: 202 });
      }
      return reply(issue);
    }
    return reply({ error: `no route ${method} ${pathname}` }, 404);
  }
}

type ToolCall = {
  /** The connector's name as shown on the call. */
  label: string;
  name: string;
  args: Record<string, unknown>;
  /** Ask first; the call runs only when it is approved. */
  ask?: boolean;
  /** Once approved, the connector asks the person for more input, on the same approval id. */
  asksAgain?: boolean;
  run?: () => unknown;
};

/** One chat. Its script is the "agent": what it calls, says and costs. */
export class FakeChat {
  readonly events: SessionEvent[] = [];
  status = "running";
  activeTurnId: string | null;
  private turn = 1;
  readonly decisions = new Map<string, string>();
  private readonly waiting = new Map<string, (decision: string) => void>();
  /** The question open on each approval id: 0 is the approval itself. */
  private readonly rounds = new Map<string, number>();
  private readonly seen = new Set<string>();
  /** Calls without an output yet, and whether each was started. */
  private readonly pending = new Map<string, boolean>();
  cancelled = false;
  /** Called when the chat is stopped while it runs. */
  onStop: () => void = () => {};

  constructor(
    readonly id: string,
    readonly workspaceId: string,
    readonly caseId: string,
    readonly run: string,
    readonly prompt: string,
    readonly title: string,
    readonly parent: string | null = null,
  ) {
    this.activeTurnId = `turn-${id}-1`;
    this.emit("turn.started", {});
  }

  emit(type: string, payload: unknown): void {
    this.events.push({
      sequence: this.events.length + 1,
      type,
      payload,
      turnId: `turn-${this.id}-${this.turn}`,
      createdAt: new Date().toISOString(),
    });
  }

  /** Starts another turn in a chat that had stopped. */
  wake(): void {
    if (this.activeTurnId) return;
    this.turn += 1;
    this.activeTurnId = `turn-${this.id}-${this.turn}`;
    this.status = "running";
    this.emit("turn.started", {});
  }

  /** A model response recorded after its turn had ended. */
  lateCharge(micros: number, sourceKey = "late-1"): void {
    this.emit("turn.event.rejected_late", {
      rejectedType: "agent.model.usage",
      rejectedPayload: {
        sourceKey,
        settlement: {
          version: 1,
          chargesOpenGeniCredits: true,
          charges: { creditCostMicros: micros },
        },
      },
    });
  }

  private async asked(id: string, round: number, approval: Record<string, unknown>) {
    const decided = new Promise<string>((resolve) => this.waiting.set(id, resolve));
    this.rounds.set(id, round);
    this.status = "requires_action";
    this.emit("session.requiresAction", {
      approvals: [{ id, ...approval, ...(round > 0 ? { elicitation: { round } } : {}) }],
    });
    const decision = await decided;
    this.status = "running";
    return decision;
  }

  /** Returns whether the call ran. */
  async call({ label, name, args, ask, asksAgain, run }: ToolCall): Promise<boolean> {
    const id = `${this.id}-call-${this.events.length}`;
    const display = { serverLabel: label };
    this.emit("agent.toolCall.created", { id, name, arguments: JSON.stringify(args), display });
    this.pending.set(id, !ask);
    if (ask) {
      for (let round = 0; round <= (asksAgain ? 1 : 0); round += 1) {
        if ((await this.asked(id, round, { name, arguments: args, display })) !== "approve") {
          this.pending.delete(id);
          this.emit("agent.toolCall.output", { id, output: "The person declined this call." });
          return false;
        }
        this.pending.set(id, true);
      }
    }
    const output = JSON.stringify(run?.() ?? { ok: true });
    // The turn may have ended while the call ran.
    if (!this.pending.delete(id)) return false;
    this.emit("agent.toolCall.output", { id, output });
    return true;
  }

  card(name: string): void {
    this.emit("tool.auth_needed", { capability: { name } });
  }

  /** As the product does when a turn ends early: every pending call gets an output. */
  private interrupt(reason: string): void {
    for (const [id, started] of this.pending) {
      const outcome = started ? "unknown" : "not_started";
      const text = started
        ? `Tool execution was interrupted by ${reason}; its side-effect outcome is unknown.`
        : `Tool execution was interrupted by ${reason} before it started.`;
      this.emit("agent.toolCall.output", {
        id,
        output: { isError: true, content: [{ type: "text", text }] },
        recovery: { interrupted: true, outcome, reason },
      });
    }
    this.pending.clear();
    this.waiting.clear();
  }

  /** The turn fails, with whatever it was doing. */
  fail(micros: number | null): void {
    if (!this.activeTurnId) return;
    this.interrupt("turn_failed");
    this.emit("turn.failed", { usage: { creditsMicros: micros } });
    this.status = "idle";
    this.activeTurnId = null;
  }

  /** `micros` null: the turn ends without a known price. */
  finish(answer: string, micros: number | null): void {
    if (!this.activeTurnId) return;
    this.emit("agent.message.completed", { text: answer });
    this.emit("turn.completed", { usage: { creditsMicros: micros } });
    this.status = "idle";
    this.activeTurnId = null;
  }

  /** As the product does: a repeated `clientEventId` is a replay and changes nothing. */
  decide(id: string, decision: string, clientEventId: string): boolean {
    if (this.seen.has(clientEventId)) return true;
    const answer = this.waiting.get(id);
    if (!answer) return false;
    this.seen.add(clientEventId);
    this.waiting.delete(id);
    const round = this.rounds.get(id)!;
    this.decisions.set(round === 0 ? id : `${id}#${round}`, decision);
    this.emit("user.approvalDecision", {
      approvalId: id,
      decision,
      ...(round > 0 ? { elicitationRound: round } : {}),
    });
    answer(decision);
    return true;
  }

  cancel(reason: string): void {
    this.cancelled = true;
    if (!this.activeTurnId) return;
    this.interrupt("turn_cancelled");
    this.emit("turn.cancelled", { reason, usage: { creditsMicros: 0 } });
    this.status = "idle";
    this.activeTurnId = null;
    this.onStop();
  }
}

/** The Opengeni routes the runner uses, with `agent` answering every chat. */
export class FakeOpengeni {
  readonly chats: FakeChat[] = [];
  /** The connected workspace's apps: Stripe connected and working, PayPal only offered. */
  capabilities = [
    {
      kind: "mcp",
      mcpUrl: "https://mcp.stripe.com",
      enabled: true,
      lifecycle: { status: "ready", readiness: "ready" },
      runtime: { available: true },
    },
    {
      kind: "mcp",
      mcpUrl: "https://mcp.paypal.com/mcp",
      enabled: false,
      lifecycle: { status: "available", readiness: "setup_required" },
      runtime: { available: false },
    },
  ];
  /** Its connected accounts. */
  connections: Record<string, unknown>[] = [
    {
      providerDomain: "mcp.stripe.com",
      status: "active",
      metadata: { mcpUrl: "https://mcp.stripe.com" },
    },
  ];
  agent: (chat: FakeChat) => Promise<void> = async (chat) => chat.finish("Done.", 0);
  /** The most chats that were running at once. */
  peak = 0;
  /** Answers the nth create (from 1) with this status; `made`: the chat exists all the same. */
  createFault: (attempt: number) => { status: number; made?: boolean } | null = () => null;
  creates = 0;
  /** Answer the listing of an agent's own chats with this status. */
  childrenFault: number | null = null;
  childrenPage = 100;
  /** Answer a look at a chat's status with this error instead. */
  statusFault: (chat: FakeChat) => number | null = () => null;
  private readonly byKey = new Map<string, FakeChat>();
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => this.answer(request),
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  get env(): Record<string, string> {
    return {
      OPENGENI_EVAL_API_URL: this.url,
      OPENGENI_EVAL_API_KEY: "local-test-key",
      OPENGENI_EVAL_CONNECTED_WORKSPACE_ID: CONNECTED,
      OPENGENI_EVAL_EMPTY_WORKSPACE_ID: EMPTY,
      OPENGENI_EVAL_POLL_MS: "10",
      OPENGENI_EVAL_SETTLE_MS: "500",
      OPENGENI_EVAL_RUN_TIMEOUT_MS: "15000",
      // No waiting for late charges or objects, except in the tests about that.
      OPENGENI_EVAL_GRACE_MS: "0",
    };
  }

  stop(): void {
    void this.server.stop(true);
  }

  /** A chat that `parent`'s agent starts. */
  child(parent: FakeChat): FakeChat {
    const chat = new FakeChat(
      `chat-${this.chats.length + 1}`,
      parent.workspaceId,
      parent.caseId,
      parent.run,
      "",
      "child",
      parent.id,
    );
    this.chats.push(chat);
    return chat;
  }

  private async answer(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/v1/config/client")
      return reply({
        apiContractRevision: "test",
        allowedModels: [MODEL],
        models: [{ id: MODEL, cost: "credit" }],
      });
    if (request.headers.get("authorization") !== "Bearer local-test-key") return reply({}, 401);
    if (pathname === `/v1/workspaces/${CONNECTED}/capabilities`)
      return reply({ items: this.capabilities });
    if (pathname === `/v1/workspaces/${CONNECTED}/connections`)
      return reply({ connections: this.connections });
    if (/^\/v1\/workspaces\/[^/]+\/agent-topology$/.test(pathname)) {
      if (this.childrenFault) return reply({ error: "no" }, this.childrenFault);
      const parent = searchParams.get("parentSessionId");
      const from = Number(searchParams.get("cursor") ?? 0);
      const children = this.chats.filter((item) => item.parent === parent);
      const next = from + this.childrenPage;
      const hasMore = next < children.length;
      return reply({
        sessions: children.slice(from, next).map((item) => ({ id: item.id })),
        hasMore,
        nextCursor: hasMore ? String(next) : null,
      });
    }
    const [, workspaceId, sessionId, action] =
      /^\/v1\/workspaces\/([^/]+)\/sessions(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(pathname) ?? [];
    if (!workspaceId) return reply({}, 404);
    if (!sessionId) {
      const body = (await request.json()) as {
        initialMessage: string;
        idempotencyKey: string;
        profile: { title: string };
        metadata: { integrationEval: { caseId: string; marker: string } };
      };
      const { caseId, marker } = body.metadata.integrationEval;
      this.creates += 1;
      const fault = this.createFault(this.creates);
      if (fault && !fault.made) return reply({ error: "no" }, fault.status);
      const existing = this.byKey.get(body.idempotencyKey);
      if (existing)
        return fault
          ? reply({ error: "no" }, fault.status)
          : reply({ id: existing.id, status: existing.status });
      const chat = new FakeChat(
        `chat-${this.chats.length + 1}`,
        workspaceId,
        caseId,
        marker,
        body.initialMessage,
        body.profile.title,
      );
      this.chats.push(chat);
      this.byKey.set(body.idempotencyKey, chat);
      this.peak = Math.max(this.peak, this.chats.filter((item) => item.activeTurnId).length);
      void this.agent(chat);
      return fault
        ? reply({ error: "no" }, fault.status)
        : reply({ id: chat.id, status: chat.status });
    }
    const chat = this.chats.find(
      (item) => item.id === sessionId && item.workspaceId === workspaceId,
    );
    if (!chat) return reply({}, 404);
    if (!action) {
      const fault = this.statusFault(chat);
      return fault
        ? reply({ error: "no" }, fault)
        : reply({ id: chat.id, status: chat.status, activeTurnId: chat.activeTurnId });
    }
    if (action === "human-input-requests") return reply([]);
    if (action === "control") {
      chat.cancel(((await request.json()) as { reason: string }).reason);
      return reply({});
    }
    if (request.method === "POST") {
      const { payload, clientEventId } = (await request.json()) as {
        clientEventId: string;
        payload: { approvalId: string; decision: string };
      };
      return chat.decide(payload.approvalId, payload.decision, clientEventId)
        ? reply({})
        : reply({}, 409);
    }
    const after = Number(searchParams.get("after"));
    const fresh = chat.events.filter((event) => event.sequence > after);
    return reply(fresh, 200, {
      "x-opengeni-next-after": String(fresh.at(-1)?.sequence ?? after),
      "x-opengeni-has-more": "false",
      "x-opengeni-forensic-exact": "true",
    });
  }
}
