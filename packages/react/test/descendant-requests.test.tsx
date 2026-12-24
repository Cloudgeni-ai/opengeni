import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  HumanInputQuestion,
  LineageNode,
  SessionEvent,
  SessionHumanInputRequest,
  SessionSummary,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { act, createElement, useCallback, useState, type ReactNode } from "react";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

const { HumanInputForm } = await import("../src");
const { configurePageAppHost } = await import("../src/app/lib/app-host");
// The app's router renders links as anchors; render the same href here.
configurePageAppHost({
  navigation: {
    Link: ({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      children?: ReactNode;
    }) => {
      const path = Object.entries(params ?? {}).reduce(
        (href, [key, value]) => href.replace(`$${key}`, value),
        to ?? "",
      );
      const query = new URLSearchParams(
        Object.entries(search ?? {}).map(([key, value]) => [key, String(value)]),
      ).toString();
      return createElement("a", { ...rest, href: query ? `${path}?${query}` : path }, children);
    },
  } as never,
});
const { resetHumanInputDraftMemoryForTests } = await import("../src/human-input-draft-store");
const {
  descendantRequestActivity,
  descendantsRunning,
  hintTouchesTree,
  isSubSessionResponseOutput,
  lineageSessionIds,
  subSessionResponseCallIds,
  subSessionsNeedYouLabel,
  waitingDescendants,
} = await import("../src/app/lib/descendant-requests");
const { DescendantRequests, resetDescendantRequestsStateForTests } =
  await import("../src/app/components/session/descendant-requests");
const { groupOpenInterventions, supportsInterventions, useSessionInterventions } =
  await import("../src/app/components/session/session-interventions");

type Intervention = Parameters<typeof groupOpenInterventions>[0][number];

function intervention(sessionId: string, overrides: Partial<Intervention> = {}): Intervention {
  return {
    id: "intervention-1",
    accountId: "00000000-0000-4000-8000-000000000001",
    workspaceId: WORKSPACE,
    resourceKind: "browser_session",
    resourceId: "00000000-0000-4000-8000-000000000002",
    targetId: "158214646",
    controllerGeneration: "1",
    targetGeneration: "1",
    documentGeneration: null,
    kind: "mfa",
    reason: "Approve the sign-in.",
    status: "open",
    authRunId: null,
    originatingSessionId: sessionId,
    originatingTurnId: null,
    originatingAttemptId: null,
    originatingToolOperationId: null,
    responseActorSubjectId: null,
    version: 1,
    operationId: "00000000-0000-4000-8000-000000000003",
    expiresAt: "2026-11-25T17:39:00.000Z",
    createdAt: "2026-11-25T15:39:00.000Z",
    updatedAt: "2026-11-25T15:39:00.000Z",
    settledAt: null,
    ...overrides,
  };
}

type DescendantRequestsProps = Parameters<typeof DescendantRequests>[0];

const WORKSPACE = "workspace-1";
const PARENT = "parent-session";

let mounted: RenderedComponent | null = null;

beforeEach(() => {
  resetHumanInputDraftMemoryForTests();
  resetDescendantRequestsStateForTests();
  window.sessionStorage.clear();
});

afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: WORKSPACE,
    status: "requires_action",
    title: `Session ${id}`,
    titleSource: "user",
    lastSequence: 10,
    createdAt: "2026-10-23T06:00:00.000Z",
    updatedAt: "2026-10-23T06:00:00.000Z",
    requiresActionSince: "2026-10-23T06:00:00.000Z",
    ...overrides,
  } as SessionSummary;
}

function node(session: SessionSummary, children: LineageNode[] = []): LineageNode {
  return { session, children } as unknown as LineageNode;
}

let sequence = 0;
function event(
  type: string,
  payload: unknown,
  options: { turnId?: string | null; sequence?: number } = {},
): SessionEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    workspaceId: WORKSPACE,
    sessionId: "child",
    sequence: options.sequence ?? sequence,
    type,
    payload,
    occurredAt: "2026-10-23T06:00:00.000Z",
    turnId: options.turnId === undefined ? "turn-1" : options.turnId,
  } as SessionEvent;
}

const question: HumanInputQuestion = {
  id: "summary",
  kind: "text",
  prompt: "Which branch should I review?",
  options: [],
  required: true,
  allowOther: false,
};

function request(sessionId: string, id = "request-1"): SessionHumanInputRequest {
  return {
    id,
    workspaceId: WORKSPACE,
    sessionId,
    turnId: "turn-1",
    turnGeneration: 1,
    creationAttemptId: "attempt-1",
    toolCallId: "call-1",
    status: "pending",
    questions: [question],
    allowSkip: false,
    response: null,
    respondedBy: null,
    respondedAt: null,
    expiresAt: null,
    createdAt: "2026-10-23T06:00:00.000Z",
    updatedAt: "2026-10-23T06:00:00.000Z",
  } as SessionHumanInputRequest;
}

type Calls = {
  submitted: Array<{
    sessionId: string;
    requestId: string;
    response: SubmitHumanInputResponseRequest;
  }>;
  decisions: Array<{ sessionId: string; approvalId: string; decision: string }>;
  reviews: Array<{ sessionId: string; approvalId: string }>;
  messages: Array<{ sessionId: string; text?: string; modelContext?: string }>;
};

function fakeClient(state: {
  requests?: Record<string, SessionHumanInputRequest[]>;
  events?: Record<string, SessionEvent[]>;
  /** Hold every later read open, as a slow network would. */
  hold?: boolean;
}) {
  const pending = <T,>(value: () => T): Promise<T> =>
    state.hold ? new Promise<T>(() => {}) : Promise.resolve(value());
  const calls: Calls = { submitted: [], decisions: [], reviews: [], messages: [] };
  const client = {
    getSession: async () => {
      throw new Error("not used");
    },
    streamEvents: () => {
      throw new Error("the card must not open a stream per sub-session");
    },
    listHumanInputRequests: (_workspaceId: string, sessionId: string) =>
      pending(() => state.requests?.[sessionId] ?? []),
    submitHumanInputResponse: async (
      _workspaceId: string,
      sessionId: string,
      requestId: string,
      response: SubmitHumanInputResponseRequest,
    ) => {
      calls.submitted.push({ sessionId, requestId, response });
      const answered = (state.requests?.[sessionId] ?? []).find((item) => item.id === requestId)!;
      state.requests = { ...state.requests, [sessionId]: [] };
      return { ...answered, status: "answered" };
    },
    listEventPage: (_workspaceId: string, sessionId: string) =>
      pending(() => ({ events: state.events?.[sessionId] ?? [] })),
    sendMessage: async (
      _workspaceId: string,
      sessionId: string,
      message: { text?: string; modelContext?: string },
    ) => {
      calls.messages.push({ sessionId, ...message });
      return {};
    },
    sendApprovalDecision: async (
      _workspaceId: string,
      sessionId: string,
      body: { approvalId: string; decision: string },
    ) => {
      calls.decisions.push({ sessionId, ...body });
      state.events = { ...state.events, [sessionId]: [] };
      return {};
    },
    getToolActionReview: async (_workspaceId: string, sessionId: string, approvalId: string) => {
      calls.reviews.push({ sessionId, approvalId });
      return {
        version: 1,
        id: approvalId,
        actionDigest: "saved-action",
        revision: "revision-1",
        status: "pending",
        title: "Update project",
        effects: [],
        samples: [],
        fields: [],
        moreFields: 0,
        reason: "Review this change.",
        createdAt: "2026-10-23T06:00:00.000Z",
        updatedAt: "2026-10-23T06:00:00.000Z",
        approveLabel: "Approve action",
        availableActions: ["approve", "reject"],
        detailsAvailable: false,
      };
    },
    getToolReviewDetails: async () => {
      throw new Error("no details");
    },
  };
  return { client: client as unknown as DescendantRequestsProps["client"], calls };
}

async function render(
  props: Partial<DescendantRequestsProps> & Pick<DescendantRequestsProps, "client" | "waiting">,
) {
  mounted = await renderComponent(
    createElement(DescendantRequests, {
      workspaceId: WORKSPACE,
      parentSessionId: PARENT,
      ...props,
    }),
  );
  await flush(0);
  await flush(0);
}

function container(): HTMLElement {
  return mounted!.container;
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container().querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
  );
}

function setNativeValue(element: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    element,
    value,
  );
  const reactPropsKey = Object.keys(element).find((key) => key.startsWith("__reactProps$"));
  const props = (element as unknown as Record<string, Record<string, unknown>>)[reactPropsKey!]!;
  (props.onChange as (event: { target: typeof element }) => void)({ target: element });
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await flush(0);
}

function link(label: string): HTMLAnchorElement | undefined {
  return [...container().querySelectorAll("a")].find(
    (candidate) => candidate.getAttribute("aria-label") === label,
  );
}

function answerField(root: HTMLElement = container()): HTMLTextAreaElement | null {
  return root.querySelector<HTMLTextAreaElement>('[data-human-input-question="summary"] textarea');
}

describe("descendant request model", () => {
  test("lists every waiting descendant, the longest-waiting first", () => {
    const nodes = [
      node(summary("a", { requiresActionSince: "2026-10-23T06:05:00.000Z" }), [
        node(summary("a1", { requiresActionSince: "2026-10-23T06:01:00.000Z" })),
        node(summary("a2", { status: "running" })),
      ]),
      node(summary("b", { archived: true })),
      node(summary("c", { admissionBlock: { code: "machine_offline" } as never })),
      node(summary("d", { status: "idle" }), [
        node(summary("d1", { requiresActionSince: "2026-10-23T06:03:00.000Z" })),
      ]),
    ];
    expect(waitingDescendants(nodes).map((session) => session.id)).toEqual(["a1", "d1", "a"]);
    expect([...lineageSessionIds(nodes)].sort()).toEqual(
      ["a", "a1", "a2", "b", "c", "d", "d1"].sort(),
    );
  });

  test("lists an idle sub-session whose agent waits on a connection card", () => {
    const nodes = [
      node(summary("a", { requiresActionSince: "2026-10-23T06:05:00.000Z" })),
      node(
        summary("b", {
          status: "idle",
          requiresActionSince: null,
          awaitingConnectionSince: "2026-10-23T06:02:00.000Z",
        }),
      ),
      node(
        summary("c", {
          status: "running",
          requiresActionSince: null,
          awaitingConnectionSince: "2026-10-23T06:01:00.000Z",
        }),
      ),
    ];
    expect(waitingDescendants(nodes).map((session) => session.id)).toEqual(["b", "a"]);
  });

  test("keeps a sub-session resuming from a decision made here, until its turn ends", () => {
    const nodes = [
      node(summary("resuming", { status: "running" })),
      node(summary("ended", { status: "idle" })),
      node(summary("other", { status: "running" })),
    ];
    const resuming = new Set(["resuming", "ended"]);
    expect(waitingDescendants(nodes, resuming).map((session) => session.id)).toEqual(["resuming"]);
  });

  test("a list hint matters only when it names this tree or asks for a full reconcile", () => {
    const ids = new Set(["parent", "child"]);
    expect(hintTouchesTree({ available: true, sessionIds: ["other", "child"] }, ids)).toBe(true);
    expect(hintTouchesTree({ available: true, sessionIds: ["other"] }, ids)).toBe(false);
    expect(hintTouchesTree({ available: true, sessionIds: null }, ids)).toBe(true);
    expect(hintTouchesTree({ available: false, sessionIds: null }, ids)).toBe(false);
    expect(hintTouchesTree(null, ids)).toBe(false);
  });

  test("rebuilds open approvals and where each request was raised", () => {
    sequence = 0;
    const asked = event("session.humanInput.requested", {
      request: { id: "request-1", questions: [question] },
    });
    const raised = event("session.requiresAction", {
      approvals: [{ id: "approval-1", name: "github.merge" }],
    });
    const open = descendantRequestActivity([raised, asked]);
    expect(open.approvals.map((approval) => approval.id)).toEqual(["approval-1"]);
    expect(open.approvalSequence).toBe(raised.sequence);
    expect(open.requestSequences.get("request-1")).toBe(asked.sequence);

    const decided = event("user.approvalDecision", { approvalId: "approval-1" }, { turnId: null });
    const closed = descendantRequestActivity([asked, raised, decided]);
    expect(closed.approvals).toEqual([]);
    expect(closed.approvalSequence).toBeNull();
  });

  test("notices the parent agent's answer or steer once its call has run", () => {
    // The runtime's shapes: the created event names the tool, its output
    // carries only the call id (packages/runtime/src/run-events.ts).
    const created = (id: string, name: string, args: unknown = {}) =>
      event("agent.toolCall.created", { id, name, arguments: args, raw: {} });
    const output = (id: string) => event("agent.toolCall.output", { id, output: "ok" });
    const feed = [
      created("call-answer", "opengeni__session_human_input_respond"),
      created("call-steer", "session_steer"),
      created(
        "call-invoke",
        "tool_invoke",
        JSON.stringify({ name: "opengeni__session_human_input_respond", arguments: {} }),
      ),
      created("call-spawn", "opengeni__session_create"),
      created("call-other-invoke", "tool_invoke", { name: "read_file" }),
    ];
    const ids = subSessionResponseCallIds(feed);
    expect([...ids].sort()).toEqual(["call-answer", "call-invoke", "call-steer"]);
    expect(isSubSessionResponseOutput(output("call-answer"), ids)).toBe(true);
    expect(isSubSessionResponseOutput(output("call-steer"), ids)).toBe(true);
    expect(isSubSessionResponseOutput(output("call-invoke"), ids)).toBe(true);
    expect(isSubSessionResponseOutput(output("call-spawn"), ids)).toBe(false);
    expect(isSubSessionResponseOutput(output("call-other-invoke"), ids)).toBe(false);
    // The call itself has not run yet.
    expect(isSubSessionResponseOutput(feed[0]!, ids)).toBe(false);
  });

  test("knows whether a descendant runs", () => {
    expect(descendantsRunning([node(summary("a", { status: "idle" }))])).toBe(false);
    expect(
      descendantsRunning([
        node(summary("a", { status: "idle" }), [node(summary("a1", { status: "running" }))]),
      ]),
    ).toBe(true);
  });

  test("counts sub-sessions in the collapsed line", () => {
    expect(subSessionsNeedYouLabel(1)).toBe("1 sub-session needs you");
    expect(subSessionsNeedYouLabel(3)).toBe("3 sub-sessions need you");
  });
});

describe("DescendantRequests", () => {
  test("renders nothing when no sub-session waits", async () => {
    const { client } = fakeClient({});
    await render({ client, waiting: [] });
    expect(container().querySelector("[data-descendant-requests]")).toBeNull();
  });

  test("answers a sub-session's question in place, on the sub-session", async () => {
    const child = summary("child", { title: "Review PR #4418" });
    const { client, calls } = fakeClient({ requests: { child: [request("child")] } });
    let resolved = 0;
    await render({ client, waiting: [child], onResolved: () => (resolved += 1) });

    expect(container().textContent).toContain("Review PR #4418 is asking");
    expect(container().textContent).toContain("Which branch should I review?");
    // One waiting sub-session shows its request directly, without a stack line.
    expect(container().querySelector("[data-descendant-requests-toggle]")).toBeNull();

    await act(async () => setNativeValue(answerField()!, "feature/login"));
    await click(button("Send answer")!);

    expect(calls.submitted).toHaveLength(1);
    expect(calls.submitted[0]!.sessionId).toBe("child");
    expect(calls.submitted[0]!.requestId).toBe("request-1");
    expect(JSON.stringify(calls.submitted[0]!.response)).toContain("feature/login");
    expect(resolved).toBe(1);
    // Answered: the card says nothing while the tree catches up.
    expect(container().querySelector("[data-descendant-request]")).toBeNull();

    // The sub-session's log moves on before its status does: still nothing,
    // not a "needs you" line for the wait just answered.
    await mounted!.rerender(
      createElement(DescendantRequests, {
        client,
        workspaceId: WORKSPACE,
        parentSessionId: PARENT,
        waiting: [{ ...child, lastSequence: child.lastSequence + 1 }],
      }),
    );
    await flush(0);
    await flush(0);
    expect(container().querySelector("[data-descendant-request]")).toBeNull();
  });

  test("an answer that came too late is handed to the page, since the card leaves", async () => {
    const { client } = fakeClient({ requests: { child: [request("child")] } });
    // Someone else answered first: the server returns that person's event.
    const submit = client.submitHumanInputResponse!;
    client.submitHumanInputResponse = (async (...args: Parameters<typeof submit>) => {
      await submit(...args);
      return {
        ...event("user.humanInputResponse", {
          requestId: "request-1",
          response: { outcome: "answered", answers: [{ questionId: "summary", values: ["main"] }] },
        }),
        clientEventId: "someone-else",
      };
    }) as typeof submit;
    const late: { reason: string; typed: readonly string[] }[] = [];
    await render({
      client,
      waiting: [summary("child")],
      onAnswerNotUsed: ({ reason, typed }) => late.push({ reason, typed }),
    });
    await act(async () => setNativeValue(answerField()!, "feature/login"));
    await click(button("Send answer")!);
    expect(late).toEqual([{ reason: "answered", typed: ["feature/login"] }]);
    expect(container().querySelector("[data-descendant-request]")).toBeNull();
  });

  test("Let the agent decide hands the question to this chat's agent, not the sub-session", async () => {
    const child = summary("child", { title: "Build portable Git merge batcher core" });
    const { client, calls } = fakeClient({ requests: { child: [request("child")] } });
    await render({ client, waiting: [child] });

    await click(button("Let the agent decide")!);

    // Nothing went to the sub-session: this chat's agent answers it.
    expect(calls.submitted).toEqual([]);
    expect(calls.messages).toHaveLength(1);
    const message = calls.messages[0]!;
    expect(message.sessionId).toBe(PARENT);
    expect(message.text).toBe("Let the agent decide: Which branch should I review?");
    expect(message.modelContext).toContain("sessionId child, requestId request-1");
    expect(message.modelContext).toContain("session_human_input_respond");
    expect(message.modelContext).toContain("Build portable Git merge batcher core");
    // The card stays answerable and says the agent is on it.
    expect(container().textContent).toContain("Your agent is deciding");
    expect(button("Let the agent decide")).toBeUndefined();
    expect(answerField()).not.toBeNull();
  });

  test("a hand-off already in this chat marks the card as being decided", async () => {
    const childId = "6f0e3b52-6a51-4d7e-9a0c-1d2e3f4a5b6c";
    const requestId = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    const child = summary(childId);
    const { client } = fakeClient({ requests: { [childId]: [request(childId, requestId)] } });
    const handOff = event("user.message", {
      text: "Let the agent decide: Which branch should I review?",
      modelContext: `opengeni:human-input-delegation ${JSON.stringify({ sessionId: childId, requestId })}\nAnswer it.`,
    });
    await render({ client, waiting: [child], events: [handOff] });
    expect(container().textContent).toContain("Your agent is deciding");
    expect(button("Let the agent decide")).toBeUndefined();
  });

  test("a hand-off that cannot be sent shows the API's own message", async () => {
    const { OpenGeniApiError } = await import("@opengeni/sdk");
    const child = summary("child");
    const { client } = fakeClient({ requests: { child: [request("child")] } });
    (client as unknown as { sendMessage: () => Promise<never> }).sendMessage = async () => {
      throw new OpenGeniApiError(503, "", { code: "maintenance" });
    };
    await render({ client, waiting: [child] });
    await click(button("Let the agent decide")!);
    expect(container().textContent).toContain("The service is updating. Try again in a moment.");
    // The card stays answerable.
    expect(button("Let the agent decide")).toBeDefined();
  });

  test("shares an unsent answer with the sub-session's own page", async () => {
    const child = summary("child");
    const { client } = fakeClient({ requests: { child: [request("child")] } });
    await render({ client, waiting: [child] });
    await act(async () => setNativeValue(answerField()!, "half-typed answer"));
    await mounted!.unmount();
    mounted = null;

    // The sub-session's page renders the same request with its own form.
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: request("child"),
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    expect(answerField()!.value).toBe("half-typed answer");
  });

  test("decides a sub-session's approval on the sub-session", async () => {
    sequence = 0;
    const child = summary("child", { title: "Deploy worker" });
    const { client, calls } = fakeClient({
      events: {
        child: [
          event("session.requiresAction", {
            approvals: [{ id: "approval-1", name: "projects.update", arguments: {} }],
          }),
        ],
      },
    });
    let resolved = 0;
    await render({ client, waiting: [child], onResolved: () => (resolved += 1) });

    expect(container().textContent).toContain("Deploy worker needs approval");
    // The saved review is read from the sub-session, as its own page reads it.
    expect(container().textContent).toContain("Update project");
    expect(calls.reviews).toEqual([{ sessionId: "child", approvalId: "approval-1" }]);
    await click(button("Approve action")!);
    expect(calls.decisions).toEqual([
      { sessionId: "child", approvalId: "approval-1", decision: "approve" },
    ]);
    expect(resolved).toBe(1);
  });

  test("Approve all sends each of a sub-session's approvals to the sub-session, one decision each", async () => {
    sequence = 0;
    const child = summary("child", { title: "Bundle tools" });
    const approvals = ["push-a", "push-b", "push-c"].map((id) => ({
      id,
      name: "projects.update",
      arguments: { projectId: id },
    }));
    const state: { events: Record<string, SessionEvent[]> } = {
      events: { child: [event("session.requiresAction", { approvals })] },
    };
    const { client, calls } = fakeClient(state);
    // Each decision is recorded on the sub-session, which keeps the rest waiting.
    (client as unknown as Record<string, unknown>).sendApprovalDecision = async (
      _workspaceId: string,
      sessionId: string,
      body: { approvalId: string; decision: string },
    ) => {
      calls.decisions.push({ sessionId, ...body });
      state.events = {
        child: [...(state.events.child ?? []), event("user.approvalDecision", body)],
      };
      return {};
    };
    await render({ client, waiting: [child] });
    await click(button("Approve all 3")!);
    await flush(0);
    await flush(0);
    expect(calls.decisions).toEqual(
      approvals.map((approval) => ({
        sessionId: "child",
        approvalId: approval.id,
        decision: "approve",
      })),
    );
  });

  test("opens the sub-session where it asked", async () => {
    sequence = 0;
    const child = summary("child", { title: "Review PR #4418" });
    const asked = event(
      "session.humanInput.requested",
      { request: { id: "request-1", questions: [question] } },
      { sequence: 42 },
    );
    const { client } = fakeClient({
      requests: { child: [request("child")] },
      events: { child: [asked] },
    });
    await render({ client, waiting: [child] });
    expect(link("Open sub-session: Review PR #4418")?.getAttribute("href")).toBe(
      `/workspaces/${WORKSPACE}/sessions/child?at=42`,
    );
  });

  test("points to the sub-session when it waits on something only its page can take", async () => {
    const child = summary("child", { title: "Sign-in worker" });
    const { client } = fakeClient({});
    await render({ client, waiting: [child] });
    expect(container().textContent).toContain("Sign-in worker needs you");
    expect(link("Open sub-session: Sign-in worker")?.getAttribute("href")).toBe(
      `/workspaces/${WORKSPACE}/sessions/child`,
    );
  });

  test("says an idle sub-session waiting on a connection card needs you", async () => {
    const child = summary("child", {
      title: "Gmail worker",
      status: "idle",
      requiresActionSince: null,
      awaitingConnectionSince: "2026-10-23T06:02:00.000Z",
    });
    const { client } = fakeClient({});
    await render({ client, waiting: [child] });
    expect(container().textContent).toContain("Gmail worker needs you");
    expect(link("Open sub-session: Gmail worker")?.getAttribute("href")).toBe(
      `/workspaces/${WORKSPACE}/sessions/child`,
    );
  });

  test("a card-only wait can be dismissed until the sub-session waits again", async () => {
    const waiting = (overrides: Record<string, unknown> = {}) =>
      summary("child", {
        title: "Agents worker",
        status: "idle",
        requiresActionSince: null,
        awaitingConnectionSince: "2026-11-24T21:49:15.000Z",
        ...overrides,
      });
    const { client } = fakeClient({});
    await render({ client, waiting: [waiting()] });
    expect(container().textContent).toContain("Agents worker needs you");
    const dismiss = container().querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss: Agents worker"]',
    );
    expect(dismiss).not.toBeNull();
    await click(dismiss!);
    expect(container().querySelector("[data-descendant-requests]")).toBeNull();

    // Coming back to the parent keeps it dismissed.
    await mounted!.unmount();
    mounted = null;
    await render({ client, waiting: [waiting()] });
    expect(container().querySelector("[data-descendant-requests]")).toBeNull();

    // A new wait shows again.
    await mounted!.unmount();
    mounted = null;
    await render({
      client,
      waiting: [waiting({ awaitingConnectionSince: "2026-11-25T08:00:00.000Z" })],
    });
    expect(container().textContent).toContain("Agents worker needs you");
  });

  test("a dismissed card wait never hides the sub-session once it needs action", async () => {
    const child = (status: "idle" | "requires_action") =>
      summary("child", {
        title: "Agents worker",
        status,
        requiresActionSince: null,
        awaitingConnectionSince: "2026-11-24T21:49:15.000Z",
      });
    const { client } = fakeClient({});
    await render({ client, waiting: [child("idle")] });
    await click(
      container().querySelector<HTMLButtonElement>('button[aria-label="Dismiss: Agents worker"]')!,
    );
    expect(container().querySelector("[data-descendant-requests]")).toBeNull();
    await mounted!.unmount();
    mounted = null;
    // Same wait key, but now it needs action: it shows, with no dismiss.
    await render({ client, waiting: [child("requires_action")] });
    expect(container().textContent).toContain("Agents worker needs you");
    expect(container().querySelector('button[aria-label^="Dismiss:"]')).toBeNull();
  });

  test("a question or an approval offers no dismiss", async () => {
    const child = summary("child", { title: "Asking worker" });
    const { client } = fakeClient({ requests: { child: [request("child")] } });
    await render({ client, waiting: [child] });
    expect(container().querySelector('button[aria-label^="Dismiss:"]')).toBeNull();
  });

  test("a wait only the sub-session's page can take offers no dismiss", async () => {
    const child = summary("child", { title: "Sign-in worker" });
    const { client } = fakeClient({});
    await render({ client, waiting: [child] });
    expect(container().textContent).toContain("Sign-in worker needs you");
    expect(container().querySelector('button[aria-label^="Dismiss:"]')).toBeNull();
  });

  test("a browser hand-off shows its reason and is answered in place", async () => {
    // The a4ff9ccc case: paused on a passkey in the person's own Chrome, which
    // the sub-session's page didn't show either.
    const child = summary("child", { title: "Eval worker" });
    const { client } = fakeClient({});
    const resolved: Array<[string, string]> = [];
    const passkey = intervention("child", {
      reason: 'GitHub needs your passkey. Press "Use passkey" and approve it.',
    });
    await render({
      client,
      waiting: [child],
      interventions: {
        bySession: new Map([["child", [passkey]]]),
        mutating: false,
        resolve: async (item, outcome) => {
          resolved.push([item.id, outcome]);
        },
      },
    });
    const item = container().querySelector('[data-descendant-request-kind="handoff"]');
    expect(item?.textContent).toContain("Eval worker needs you");
    expect(item?.textContent).toContain("Verification needed");
    expect(item?.textContent).toContain("GitHub needs your passkey");
    expect(link("Open sub-session: Eval worker")).not.toBeNull();
    await click(button("Done")!);
    await click(button("Cancel request")!);
    expect(resolved).toEqual([
      [passkey.id, "completed"],
      [passkey.id, "dismissed"],
    ]);
  });

  test("groups only open hand-offs by the session that asked, oldest first", () => {
    const later = intervention("child", { id: "later", createdAt: "2026-11-25T15:40:00.000Z" });
    const earlier = intervention("child", { id: "earlier", createdAt: "2026-11-25T15:30:00.000Z" });
    const settled = intervention("child", { id: "settled", status: "completed" });
    const other = intervention("someone-else", { id: "other" });
    const grouped = groupOpenInterventions([later, settled, other, earlier], ["child"]);
    expect([...grouped.keys()]).toEqual(["child"]);
    expect(grouped.get("child")!.map((item) => item.id)).toEqual(["earlier", "later"]);
  });

  test("a client without hand-off methods shows none instead of breaking the chat", async () => {
    expect(supportsInterventions({})).toBe(false);
    let seen = -1 as number;
    function Probe() {
      const result = useSessionInterventions({
        client: {} as never,
        workspaceId: "workspace",
        sessionIds: ["child"],
      });
      seen = result.bySession.size;
      return null;
    }
    const rendered = await renderComponent(createElement(Probe));
    expect(seen).toBe(0);
    await rendered.unmount();
  });

  test("stacks several waiting sub-sessions under one line that collapses", async () => {
    const first = summary("first", { title: "First worker" });
    const second = summary("second", { title: "Second worker" });
    const { client } = fakeClient({
      requests: { first: [request("first")], second: [request("second")] },
    });
    await render({ client, waiting: [first, second] });

    const toggle = () =>
      container().querySelector<HTMLButtonElement>("[data-descendant-requests-toggle]")!;
    expect(toggle().textContent).toContain("2 sub-sessions need you");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(container().querySelectorAll("[data-descendant-request]")).toHaveLength(2);
    // The first request is open; later ones start as compact bars.
    expect(
      answerField(container().querySelector<HTMLElement>('[data-descendant-request="first"]')!),
    ).not.toBeNull();
    expect(
      answerField(container().querySelector<HTMLElement>('[data-descendant-request="second"]')!),
    ).toBeNull();

    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(container().querySelectorAll("[data-descendant-request]")).toHaveLength(0);

    // Coming back to the parent keeps the stack collapsed.
    await mounted!.unmount();
    mounted = null;
    await render({ client, waiting: [first, second] });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  test("clears once the request is resolved elsewhere", async () => {
    const child = summary("child");
    const state = { requests: { child: [request("child")] } };
    const { client } = fakeClient(state);
    const props = {
      client,
      workspaceId: WORKSPACE,
      parentSessionId: PARENT,
    };
    await render({ ...props, waiting: [child] });
    expect(container().querySelector("[data-descendant-request]")).not.toBeNull();

    // The parent agent answered through session_human_input_respond: the tree
    // re-read shows the sub-session no longer waits.
    await mounted!.rerender(
      createElement(DescendantRequests, { ...props, waiting: [], refreshSignal: 1 }),
    );
    await flush(0);
    expect(container().querySelector("[data-descendant-requests]")).toBeNull();
  });

  test("re-reads a sub-session's requests when the parent signals a change", async () => {
    const child = summary("child");
    const state: { requests: Record<string, SessionHumanInputRequest[]> } = {
      requests: { child: [request("child")] },
    };
    const { client } = fakeClient(state);
    const props = {
      client,
      workspaceId: WORKSPACE,
      parentSessionId: PARENT,
      waiting: [child],
    };
    await render(props);
    expect(answerField()).not.toBeNull();

    state.requests = { child: [] };
    await mounted!.rerender(createElement(DescendantRequests, { ...props, refreshSignal: 1 }));
    await flush(0);
    await flush(0);
    expect(answerField()).toBeNull();
    // Settled elsewhere: the wait it showed is over, not "needs you" until
    // the tree catches up.
    expect(container().textContent).not.toContain("needs you");
    expect(container().querySelector("[data-descendant-request]")).toBeNull();
  });

  test("an approval settled elsewhere leaves no needs-you line either", async () => {
    sequence = 0;
    const child = summary("child", { title: "Deploy worker" });
    const state: { events: Record<string, SessionEvent[]> } = {
      events: {
        child: [
          event("session.requiresAction", {
            approvals: [{ id: "approval-1", name: "projects.update", arguments: {} }],
          }),
        ],
      },
    };
    const { client } = fakeClient(state);
    const props = { client, workspaceId: WORKSPACE, parentSessionId: PARENT, waiting: [child] };
    await render(props);
    expect(container().textContent).toContain("Deploy worker needs approval");

    state.events = { child: [] };
    await mounted!.rerender(
      createElement(DescendantRequests, {
        ...props,
        waiting: [{ ...child, lastSequence: child.lastSequence + 2 }],
      }),
    );
    await flush(0);
    await flush(0);
    expect(container().textContent).not.toContain("needs you");
    expect(container().querySelector("[data-descendant-request]")).toBeNull();
  });

  test("shows a sub-session's question and its approval together", async () => {
    sequence = 0;
    const child = summary("child", { title: "Release worker" });
    const { client } = fakeClient({
      requests: { child: [request("child")] },
      events: {
        child: [
          event("session.requiresAction", {
            approvals: [{ id: "approval-1", name: "projects.update", arguments: {} }],
          }),
        ],
      },
    });
    await render({ client, waiting: [child] });
    expect(container().textContent).toContain("Release worker is asking");
    expect(container().textContent).toContain("Release worker needs approval");
    expect(answerField()).not.toBeNull();
    expect(button("Approve action")).toBeDefined();
  });

  test("an item moving up the stack keeps what it shows, without reading again", async () => {
    sequence = 0;
    const first = summary("first", { title: "First worker" });
    const second = summary("second", { title: "Deploy worker" });
    const state: Parameters<typeof fakeClient>[0] = {
      requests: { first: [request("first")] },
      events: {
        second: [
          event("session.requiresAction", {
            approvals: [{ id: "approval-1", name: "projects.update", arguments: {} }],
          }),
        ],
      },
    };
    const { client } = fakeClient(state);
    const props = { client, workspaceId: WORKSPACE, parentSessionId: PARENT };
    await render({ ...props, waiting: [first, second] });
    expect(container().textContent).toContain("Deploy worker needs approval");

    // The first settles; the second becomes the lone item while reads hang.
    state.hold = true;
    await mounted!.rerender(createElement(DescendantRequests, { ...props, waiting: [second] }));
    await flush(0);
    await flush(0);
    expect(container().textContent).toContain("Deploy worker needs approval");
    expect(button("Approve action")).toBeDefined();
  });

  test("a lone sub-session left in the stack shows its request directly", async () => {
    const first = summary("first", { title: "First worker" });
    const second = summary("second", { title: "Second worker" });
    const { client } = fakeClient({
      requests: { first: [request("first")], second: [request("second")] },
    });
    const props = { client, workspaceId: WORKSPACE, parentSessionId: PARENT };
    await render({ ...props, waiting: [first, second] });
    const item = (id: string) =>
      container().querySelector<HTMLElement>(`[data-descendant-request="${id}"]`)!;
    expect(answerField(item("second"))).toBeNull();

    await mounted!.rerender(createElement(DescendantRequests, { ...props, waiting: [second] }));
    await flush(0);
    await flush(0);
    expect(container().querySelector("[data-descendant-requests-toggle]")).toBeNull();
    expect(answerField(item("second"))).not.toBeNull();
  });

  test("uses the sub-session page's form, with the same actions", async () => {
    const child = summary("child");
    const { client } = fakeClient({ requests: { child: [request("child")] } });
    await render({ client, waiting: [child] });
    const surface = container().querySelector<HTMLElement>("[data-descendant-request]")!;
    const parentButtons = [...surface.querySelectorAll("button")]
      .map((candidate) => candidate.textContent?.trim())
      .filter(Boolean);
    await mounted!.unmount();
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: request("child"),
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const childButtons = [...container().querySelectorAll("button")]
      .map((candidate) => candidate.textContent?.trim())
      .filter(Boolean);
    expect(parentButtons).toEqual(childButtons);
  });

  test("rapid approvals of one sub-session's parallel calls each land once, with no card asked again", async () => {
    sequence = 0;
    const approvals = [
      { id: "delete-a", name: "deleteConnection", arguments: { connection: "a" } },
      { id: "delete-b", name: "deleteConnection", arguments: { connection: "b" } },
    ];
    const state: { events: Record<string, SessionEvent[]> } = {
      events: { child: [event("session.requiresAction", { approvals })] },
    };
    const { client, calls } = fakeClient(state);
    // The decision is recorded; the sub-session resumes and keeps the rest.
    (client as unknown as Record<string, unknown>).sendApprovalDecision = async (
      _workspaceId: string,
      sessionId: string,
      body: { approvalId: string; decision: string },
    ) => {
      calls.decisions.push({ sessionId, ...body });
      state.events = {
        child: [...(state.events.child ?? []), event("user.approvalDecision", body)],
      };
      return {};
    };
    // The parent page's own rule: a sub-session resuming from a decision made
    // on its card stays listed while its other approvals wait.
    function Host({ nodes }: { nodes: LineageNode[] }) {
      const [resuming, setResuming] = useState<ReadonlySet<string>>(() => new Set());
      const onResumingChange = useCallback((sessionId: string, value: boolean) => {
        setResuming((current) => {
          if (current.has(sessionId) === value) return current;
          const next = new Set(current);
          if (value) next.add(sessionId);
          else next.delete(sessionId);
          return next;
        });
      }, []);
      return createElement(DescendantRequests, {
        client,
        workspaceId: WORKSPACE,
        parentSessionId: PARENT,
        waiting: waitingDescendants(nodes, resuming),
        onResumingChange,
      });
    }
    const waitingChild = summary("child", { title: "Cleanup worker" });
    mounted = await renderComponent(createElement(Host, { nodes: [node(waitingChild)] }));
    await flush(0);
    await flush(0);

    // Two quick clicks on the first card: one decision.
    const approveA = button("Approve action")!;
    await act(async () => {
      approveA.click();
      approveA.click();
      await Promise.resolve();
    });
    await flush(0);
    await flush(0);
    expect(calls.decisions).toEqual([
      { sessionId: "child", approvalId: "delete-a", decision: "approve" },
    ]);

    // The tree re-read shows the sub-session running from that decision.
    await mounted.rerender(
      createElement(Host, {
        nodes: [
          node({ ...waitingChild, status: "running", lastSequence: waitingChild.lastSequence + 2 }),
        ],
      }),
    );
    await flush(0);
    await flush(0);
    const card = container().querySelector<HTMLElement>('[data-descendant-request="child"]');
    expect(card).not.toBeNull();
    // Only the undecided call is shown, and it can be decided right away.
    expect(card!.querySelector('[data-approval-id="delete-a"]')).toBeNull();
    expect(card!.querySelector('[data-approval-id="delete-b"]')).not.toBeNull();
    const approveB = button("Approve action")!;
    expect(approveB.disabled).toBe(false);
    await click(approveB);
    expect(calls.decisions).toEqual([
      { sessionId: "child", approvalId: "delete-a", decision: "approve" },
      { sessionId: "child", approvalId: "delete-b", decision: "approve" },
    ]);
  });
});

describe("HumanInputForm collapsed bar", () => {
  test("renders a deadline as text, not as an object", async () => {
    const pending = {
      ...request("child"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: pending,
        onSubmit: () => undefined,
        autoFocus: false,
        defaultCollapsed: true,
      }),
    );
    expect(container().textContent).not.toContain("[object Object]");
  });
});
