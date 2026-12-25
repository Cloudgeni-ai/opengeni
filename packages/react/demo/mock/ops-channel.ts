import type { SessionEvent, SessionStatus } from "@opengeni/sdk";
import { WORKER_SESSION_ID, WORKSPACE_ID, sleep } from "./fixtures";

export class SessionBus {
  readonly events: SessionEvent[] = [];
  private listeners = new Set<(event: SessionEvent) => void>();
  private sequence = 0;
  status: SessionStatus = "idle";

  constructor(readonly sessionId: string) {}

  append(type: string, payload: unknown, turnId: string | null = null): SessionEvent {
    this.sequence += 1;
    const event: SessionEvent = {
      id: `evt-${this.sessionId.slice(0, 4)}-${this.sequence}`,
      workspaceId: WORKSPACE_ID,
      sessionId: this.sessionId,
      sequence: this.sequence,
      type,
      payload,
      occurredAt: new Date().toISOString(),
      turnId,
    };
    this.events.push(event);
    for (const listener of this.listeners) {
      listener(event);
    }
    return event;
  }

  setStatus(status: SessionStatus): void {
    this.status = status;
    this.append("session.status.changed", { status });
  }

  async *stream(after: number, signal?: AbortSignal): AsyncGenerator<SessionEvent, void, void> {
    const queue: SessionEvent[] = this.events.filter((event) => event.sequence > after);
    let wake: (() => void) | null = null;
    const listener = (event: SessionEvent) => {
      queue.push(event);
      wake?.();
    };
    this.listeners.add(listener);
    try {
      while (true) {
        if (signal?.aborted) break;
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        wake = null;
      }
    } finally {
      this.listeners.delete(listener);
    }
  }
}

export async function streamText(
  bus: SessionBus,
  turnId: string,
  text: string,
  delayMs = 14,
): Promise<void> {
  const words = text.split(/(?<=\s)/);
  for (const word of words) {
    bus.append("agent.message.delta", { text: word }, turnId);
    await sleep(delayMs);
  }
  bus.append("agent.message.completed", { text }, turnId);
}

/**
 * `?opening=hold` stops the narrative after its first reply, so a test can look at a chat
 * that no longer changes.
 */
function holdsOpening(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? "").get("opening") === "hold";
}

/** The hero narrative: a manager session orchestrating a worker. */
export async function runOpsChannelScript(bus: SessionBus): Promise<void> {
  bus.setStatus("idle");
  // Seed the Terminal surface up-front (an interactive PTY + a populated
  // transcript) so the tab is live the moment the dock opens, instead of an
  // empty read-only void until the narrative reaches the worker.
  bus.append("terminal.pty.started", {
    ptyId: "00000000-0000-4000-8000-0000000000bb",
  });
  bus.append("terminal.pty.output.delta", {
    ptyId: "00000000-0000-4000-8000-0000000000bb",
    stream: "stdout",
    chunk: TERMINAL_TRANSCRIPT,
  });
  bus.append("user.message", {
    text: "Set up a staging environment for the api service, then run a drift check on prod.",
  });
  await sleep(500);
  bus.setStatus("running");
  const turn = "turn-script-1";

  bus.append(
    "agent.reasoning.delta",
    {
      text: "Two asks: a staging environment (substantial — needs a worker with cloud access) and a prod drift check (the drift scheduled task can be triggered, or a read-only worker). Check what's already running first.",
    },
    turn,
  );
  await sleep(900);

  bus.append(
    "agent.toolCall.created",
    { id: "call-1", name: "sessions_list", arguments: { limit: 10 } },
    turn,
  );
  await sleep(700);
  bus.append(
    "agent.toolCall.output",
    {
      id: "call-1",
      output: {
        content: [
          {
            type: "text",
            text: JSON.stringify([{ id: WORKER_SESSION_ID, status: "idle" }]),
          },
        ],
      },
    },
    turn,
  );
  await sleep(400);

  await streamText(
    bus,
    turn,
    "Nothing conflicting is running. I'll spawn a worker to stand up staging for the api service — it gets the workspace environment with your cloud credentials; I'll keep narrating its progress here.",
  );
  if (holdsOpening()) await new Promise<never>(() => {});
  await sleep(500);

  bus.append(
    "agent.toolCall.created",
    {
      id: "call-2",
      name: "session_create",
      arguments: {
        initialMessage:
          "Stand up the staging environment for the api service: cluster namespace, managed Postgres, deploy pipeline wired to the repo.",
        sandboxBackend: "modal",
      },
    },
    turn,
  );
  await sleep(1300);
  bus.append(
    "agent.toolCall.output",
    {
      id: "call-2",
      output: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: WORKER_SESSION_ID,
              workspaceId: WORKSPACE_ID,
              status: "queued",
            }),
          },
        ],
      },
    },
    turn,
  );
  await sleep(400);

  bus.append(
    "sandbox.operation.started",
    { name: "prepare", command: "git clone github.com/acme/api" },
    turn,
  );
  await sleep(900);
  bus.append("sandbox.operation.completed", { name: "prepare" }, turn);

  bus.append(
    "sandbox.command.output.delta",
    {
      stream: "stdout",
      chunk: `kubectl rollout status deploy/api -n api-staging\r\ndeployment "api" successfully rolled out\r\n${DIM}operator@api-staging${RESET}:${CYAN}~/api${RESET}$ ${GREEN}Deploy reachable at https://api-staging.acme.dev${RESET}\r\n`,
    },
    turn,
  );

  await streamText(
    bus,
    turn,
    "Worker is up and cloning the repo. For the drift check I'm triggering the existing scheduled drift task against prod rather than spawning a second worker — it already has the read-only credentials.",
  );
  await sleep(400);

  bus.append(
    "goal.set",
    { goal: { text: "Staging live for api + prod drift report delivered" } },
    turn,
  );
  await sleep(700);

  await streamText(
    bus,
    turn,
    "I'll report back when the worker has staging reachable. If the drift check finds anything that needs a decision (destructive changes, spend), I'll ask you here first.",
  );
  await sleep(600);

  // A rich, formatted status report — exercises the full markdown surface
  // (headings, emphasis, lists incl. nested + task lists, inline + fenced
  // code, a blockquote, a table, a link, and a rule) so the timeline's
  // default renderer can be judged end-to-end.
  await streamText(bus, turn, MARKDOWN_REPORT, 6);

  bus.append("turn.completed", {}, turn);
  bus.setStatus("idle");
}

/**
 * A realistic interactive-PTY transcript for the Terminal tab: a couple of
 * prompts, colorized output, and a trailing prompt with a block cursor so the
 * surface reads as a live shell (not a dead black void) the instant it mounts.
 * `[…m` are ANSI SGR codes; xterm renders them.
 */
const GREEN = "[32m";

const CYAN = "[36m";

const BOLD = "[1m";

const DIM = "[2m";

const RESET = "[0m";

const TERMINAL_TRANSCRIPT = [
  `${DIM}operator@api-staging${RESET}:${CYAN}~/api${RESET}$ kubectl get pods -n api-staging`,
  "NAME                   READY   STATUS    RESTARTS   AGE",
  `api-7c9d4f8b6-2xk4q    1/1     ${GREEN}Running${RESET}   0          42s`,
  `api-7c9d4f8b6-9mlz7    1/1     ${GREEN}Running${RESET}   0          42s`,
  "",
  `${DIM}operator@api-staging${RESET}:${CYAN}~/api${RESET}$ curl -s https://api-staging.acme.dev/healthz`,
  `${GREEN}{"status":"ok","db":"reachable","version":"a049964"}${RESET}`,
  "",
  `${DIM}operator@api-staging${RESET}:${CYAN}~/api${RESET}$ ${BOLD}git status -sb${RESET}`,
  `${CYAN}## feat/sandbox-dock...origin/feat/sandbox-dock [ahead 2, behind 1]${RESET}`,
  ` ${GREEN}M${RESET} src/server.ts`,
  ` ${GREEN}M${RESET} infra/main.tf`,
  `${GREEN}A${RESET}  src/config.ts`,
  "",
  `${DIM}operator@api-staging${RESET}:${CYAN}~/api${RESET}$ `,
].join("\r\n");

/** A formatted "staging is live" report covering every common markdown element. */
const MARKDOWN_REPORT = `## Staging is live

Staging for the **api** service is reachable and the prod drift check finished. Here's the rundown.

### What landed

- Namespace \`api-staging\` created on the cluster
  - Ingress wired with a *temporary* TLS cert (auto-renews)
  - HPA set to **2–6** replicas
- Managed Postgres provisioned and migrated
- Deploy pipeline connected to [the api repo](https://example.com/acme/api)

### Drift check

Prod is mostly clean. Outstanding items:

1. One untracked security group rule (port 6379, Redis)
2. A manually-bumped instance size on \`api-prod-2\`
3. Two stale DNS records

> **Heads up:** the Redis rule looks like a hotfix from last week — I'd confirm before reverting, since removing it could drop cache connectivity.

### Cost delta

| Resource | Before | After | Δ |
| --- | ---: | ---: | ---: |
| Compute | $420 | $510 | +$90 |
| Postgres | $0 | $85 | +$85 |
| Egress | $30 | $34 | +$4 |

### Next steps

- [x] Stand up staging namespace
- [x] Run prod drift check
- [ ] Decide on the Redis rule (needs you)
- [ ] Schedule the DNS cleanup

You can reach staging with:

\`\`\`ts
const res = await fetch("https://api-staging.acme.dev/healthz", {
  headers: { authorization: \`Bearer \${process.env.STAGING_TOKEN}\` },
});
console.log(res.status); // 200
\`\`\`

Run \`og sessions tail\` to follow the worker, or reply here and I'll fold it into the plan.

---

Everything above is staged behind the \`staging\` flag — nothing prod-facing changed.`;
