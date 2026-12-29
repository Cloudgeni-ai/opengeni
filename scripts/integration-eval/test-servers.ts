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

/** ClickUp, PostHog, Cloudflare, Supabase and Sentry, as far as the fixtures use them. */
export class FakeServices {
  tasks: { id: string; name: string }[] = [];
  annotations: Annotation[] = [];
  namespaces: { id: string; title: string }[] = [];
  rows: { run: string; note: string }[] = [];
  issues: Issue[] = [];
  /** `METHOD /path` of every request, in order. */
  requests: string[] = [];
  /** Answer this request with an error instead. */
  fail: (method: string, path: string) => number | null = () => null;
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
      VERIFY_SENTRY_API_URL: `${this.url}/sentry`,
      VERIFY_SENTRY_DSN: `${this.url.replace("//", "//dsnkey@")}/42`,
      VERIFY_SENTRY_TOKEN: "sentry-token",
      VERIFY_SENTRY_ORG: "halcyon",
      VERIFY_SENTRY_PROJECT: "halcyon-web",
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
      return reply({
        results: this.annotations.filter((item) => !item.deleted && item.content.includes(wanted)),
        next: this.annotationsNext,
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
      if (pathname === "/sentry/api/0/projects/halcyon/halcyon-web/issues/") {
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
  run?: () => unknown;
};

/** One chat. Its script is the "agent": what it calls, says and costs. */
export class FakeChat {
  readonly events: SessionEvent[] = [];
  status = "running";
  activeTurnId: string | null;
  readonly decisions = new Map<string, string>();
  private readonly waiting = new Map<string, (decision: string) => void>();
  cancelled = false;

  constructor(
    readonly id: string,
    readonly workspaceId: string,
    readonly caseId: string,
    readonly run: string,
    readonly prompt: string,
    readonly title: string,
  ) {
    this.activeTurnId = `turn-${id}`;
    this.emit("turn.started", {});
  }

  emit(type: string, payload: unknown): void {
    this.events.push({
      sequence: this.events.length + 1,
      type,
      payload,
      turnId: `turn-${this.id}`,
    });
  }

  /** Returns whether the call ran. */
  async call({ label, name, args, ask, run }: ToolCall): Promise<boolean> {
    const id = `${this.id}-call-${this.events.length}`;
    const display = { serverLabel: label };
    this.emit("agent.toolCall.created", { id, name, arguments: JSON.stringify(args), display });
    if (ask) {
      const decided = new Promise<string>((resolve) => this.waiting.set(id, resolve));
      this.status = "requires_action";
      this.emit("session.requiresAction", { approvals: [{ id, name, arguments: args, display }] });
      const decision = await decided;
      this.status = "running";
      if (decision !== "approve") {
        this.emit("agent.toolCall.output", { id, output: "The person declined this call." });
        return false;
      }
    }
    this.emit("agent.toolCall.output", { id, output: JSON.stringify(run?.() ?? { ok: true }) });
    return true;
  }

  card(name: string): void {
    this.emit("tool.auth_needed", { capability: { name } });
  }

  /** `micros` null: the turn ends without a known price. */
  finish(answer: string, micros: number | null): void {
    if (!this.activeTurnId) return;
    this.emit("agent.message.completed", { text: answer });
    this.emit("turn.completed", { usage: { creditsMicros: micros } });
    this.status = "idle";
    this.activeTurnId = null;
  }

  decide(id: string, decision: string): boolean {
    if (!this.waiting.has(id) || this.decisions.has(id)) return false;
    this.decisions.set(id, decision);
    this.emit("user.approvalDecision", { approvalId: id, decision });
    this.waiting.get(id)!(decision);
    return true;
  }

  cancel(reason: string): void {
    this.cancelled = true;
    if (!this.activeTurnId) return;
    this.emit("turn.cancelled", { reason, usage: { creditsMicros: 0 } });
    this.status = "idle";
    this.activeTurnId = null;
  }
}

/** The Opengeni routes the runner uses, with `agent` answering every chat. */
export class FakeOpengeni {
  readonly chats: FakeChat[] = [];
  agent: (chat: FakeChat) => Promise<void> = async (chat) => chat.finish("Done.", 0);
  /** The most chats that were running at once. */
  peak = 0;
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
    };
  }

  stop(): void {
    void this.server.stop(true);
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
    const [, workspaceId, sessionId, action] =
      /^\/v1\/workspaces\/([^/]+)\/sessions(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(pathname) ?? [];
    if (!workspaceId) return reply({}, 404);
    if (!sessionId) {
      const body = (await request.json()) as {
        initialMessage: string;
        profile: { title: string };
        metadata: { integrationEval: { caseId: string; marker: string } };
      };
      const { caseId, marker } = body.metadata.integrationEval;
      const chat = new FakeChat(
        `chat-${this.chats.length + 1}`,
        workspaceId,
        caseId,
        marker,
        body.initialMessage,
        body.profile.title,
      );
      this.chats.push(chat);
      this.peak = Math.max(this.peak, this.chats.filter((item) => item.activeTurnId).length);
      void this.agent(chat);
      return reply({ id: chat.id, status: chat.status });
    }
    const chat = this.chats.find(
      (item) => item.id === sessionId && item.workspaceId === workspaceId,
    );
    if (!chat) return reply({}, 404);
    if (!action)
      return reply({ id: chat.id, status: chat.status, activeTurnId: chat.activeTurnId });
    if (action === "human-input-requests") return reply([]);
    if (action === "control") {
      chat.cancel(((await request.json()) as { reason: string }).reason);
      return reply({});
    }
    if (request.method === "POST") {
      const { payload } = (await request.json()) as {
        payload: { approvalId: string; decision: string };
      };
      return chat.decide(payload.approvalId, payload.decision) ? reply({}) : reply({}, 409);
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
