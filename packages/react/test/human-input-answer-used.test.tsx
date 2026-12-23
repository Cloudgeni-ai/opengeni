import { afterEach, describe, expect, test } from "bun:test";
import type {
  HumanInputQuestion,
  SessionEvent,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import {
  actRun,
  flush,
  registerDom,
  renderComponent,
  renderHook,
  type RenderedComponent,
} from "./render-hook";

registerDom();

/*
 * Two people can answer one question. The server keeps the first answer and
 * replies to the second with the first one's event, as a success. The second
 * person must learn that their answer was not used.
 */

const { SessionConversation, useHumanInputRequests } = await import("../src");
const { AnswerNotUsedError } = await import("../src/answer-not-used");
const { retainSharedQueries } = await import("../src/hooks/shared-query");
const { useAnswerNotUsedNotice } =
  await import("../src/app/components/session/answer-not-used-notice");

const ANSWERED = "This question was already answered. Your answer wasn't sent.";
const CLOSED = "This question is no longer open. Your answer wasn't sent.";

const color: HumanInputQuestion = {
  id: "color",
  kind: "text",
  prompt: "Which color?",
  options: [],
  required: true,
  allowOther: false,
};
const token = { ...color, id: "token", kind: "secret", prompt: "Token" } as HumanInputQuestion;

function pending(questions = [color]): SessionHumanInputRequest {
  return {
    id: "request-1",
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    turnId: "turn-1",
    turnGeneration: 1,
    creationAttemptId: "attempt-1",
    toolCallId: "call-1",
    status: "pending",
    questions,
    allowSkip: true,
    response: null,
    respondedBy: null,
    respondedAt: null,
    expiresAt: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  } as SessionHumanInputRequest;
}

const answer = (value: string): SubmitHumanInputResponseRequest => ({
  outcome: "answered",
  answers: [{ questionId: "color", values: [value] }],
});

/** The event the server keeps for the request. `response` undefined: an older server. */
function kept(clientEventId: string | null, response?: unknown): SessionEvent {
  return {
    id: "event-1",
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence: 7,
    type: "user.humanInputResponse",
    clientEventId,
    turnId: "turn-1",
    occurredAt: "2026-12-01T10:01:00.000Z",
    payload: { requestId: "request-1", ...(response ? { response } : {}) },
  } as SessionEvent;
}

type Submit = (
  response: SubmitHumanInputResponseRequest,
  clientEventId: string,
) => SessionEvent | Promise<SessionEvent>;

function clientWith(submit: Submit, questions = [color]) {
  const state = { open: true, reads: 0, ids: [] as string[] };
  const client = fakeClient({
    listHumanInputRequests: async () => {
      state.reads += 1;
      return state.open ? [pending(questions)] : [];
    },
    submitHumanInputResponse: async (
      _workspace: string,
      _session: string,
      _request: string,
      response: SubmitHumanInputResponseRequest,
      options?: { clientEventId?: string },
    ) => {
      state.ids.push(options!.clientEventId!);
      const event = await submit(response, options!.clientEventId!);
      state.open = false;
      return event;
    },
  } as never);
  return { client, state };
}

async function mountHook(submit: Submit, questions = [color]) {
  const { client, state } = clientWith(submit, questions);
  const hook = await renderHook(
    () => useHumanInputRequests(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
    undefined,
  );
  await flush(0);
  const respond = async (response: SubmitHumanInputResponseRequest) => {
    let event: SessionEvent | null = null;
    await actRun(async () => {
      event = await hook.result.current.respond("request-1", response);
    });
    return event as SessionEvent | null;
  };
  return { hook, state, respond };
}

describe("useHumanInputRequests", () => {
  test("someone else's earlier answer is not this person's success", async () => {
    const { hook, respond } = await mountHook(() => kept("ann", answer("red")));
    expect(hook.result.current.requests).toHaveLength(1);
    expect(await respond(answer("blue"))).toBeNull();
    expect(hook.result.current.mutationError?.message).toBe(ANSWERED);
    // The settled question leaves the list.
    expect(hook.result.current.requests).toHaveLength(0);
    await hook.unmount();
  });

  test("an answer after a skip, and a skip after an answer, are not used", async () => {
    for (const [first, second] of [
      [{ outcome: "skipped" }, answer("blue")],
      [answer("red"), { outcome: "skipped" }],
    ] as const) {
      const { hook, respond } = await mountHook(() => kept(null, first));
      expect(await respond(second)).toBeNull();
      expect(hook.result.current.mutationError?.message).toBe(ANSWERED);
      await hook.unmount();
    }
  });

  test("a question that expired or was withdrawn is no longer open", async () => {
    for (const outcome of ["expired", "cancelled"]) {
      const { hook, respond } = await mountHook(() => kept(null, { outcome }));
      expect(await respond(answer("blue"))).toBeNull();
      expect(hook.result.current.mutationError?.message).toBe(CLOSED);
      await hook.unmount();
    }
  });

  test("a retry after a lost reply keeps its id and succeeds", async () => {
    let first: string | null = null;
    const { hook, state, respond } = await mountHook((response, id) => {
      if (first === null) {
        first = id;
        throw new Error("connection lost");
      }
      return kept(first, response);
    });
    expect(await respond(answer("blue"))).toBeNull();
    expect(await respond(answer("blue"))).not.toBeNull();
    expect(state.ids[1]).toBe(state.ids[0]!);
    expect(hook.result.current.mutationError).toBeNull();
    await hook.unmount();
  });

  test("a changed answer after a failed send gets its own id", async () => {
    let sends = 0;
    const { hook, state, respond } = await mountHook((response, id) => {
      sends += 1;
      if (sends === 1) throw new Error("connection lost");
      return kept(id, response);
    });
    await respond(answer("blue"));
    expect(await respond(answer("green"))).not.toBeNull();
    expect(state.ids[1]).not.toBe(state.ids[0]!);
    await hook.unmount();
  });

  test("the same answer under another id, such as from another tab, is a success", async () => {
    const { hook, respond } = await mountHook(() =>
      kept("other-tab", {
        outcome: "answered",
        answers: [{ questionId: "color", values: ["blue"], other: null }],
      }),
    );
    expect(await respond(answer("blue"))).not.toBeNull();
    expect(hook.result.current.mutationError).toBeNull();
    await hook.unmount();
  });

  test("option order, spaces around text and unanswered questions don't make another answer", async () => {
    const answered = (...answers: unknown[]) =>
      ({ outcome: "answered", answers }) as unknown as SubmitHumanInputResponseRequest;
    const picked = (...values: string[]) => ({ questionId: "color", values });
    const optional = { questionId: "note", values: [], other: null };
    for (const [recorded, sent] of [
      [answered(picked("red", "blue")), answered(picked("blue", "red"))],
      [answered(picked("blue")), answered(picked("blue\n"))],
      [answered(picked("blue")), answered(picked("blue"), optional)],
      [answered(picked("blue"), optional), answered(picked("blue"))],
    ]) {
      const before = JSON.stringify(sent);
      const { hook, respond } = await mountHook(() => kept("other-tab", recorded));
      expect(await respond(sent!)).not.toBeNull();
      expect(hook.result.current.mutationError).toBeNull();
      expect(JSON.stringify(sent)).toBe(before);
      await hook.unmount();
    }
    // One option more is another answer.
    const more = await mountHook(() => kept("ann", answered(picked("red", "blue"))));
    expect(await more.respond(answered(picked("blue")))).toBeNull();
    await more.hook.unmount();
  });

  test("a server that says too little keeps today's success", async () => {
    const { hook, respond } = await mountHook(() => kept(null));
    expect(await respond(answer("blue"))).not.toBeNull();
    expect(hook.result.current.mutationError).toBeNull();
    await hook.unmount();
  });

  test("a late secret answer is not used, and the error never holds the secret", async () => {
    const secret = {
      outcome: "answered",
      answers: [{ questionId: "token", values: [] }],
      secretAnswers: [{ questionId: "token", value: "hunter2" }],
    } as unknown as SubmitHumanInputResponseRequest;
    const recorded = { outcome: "answered", answers: [{ questionId: "token", values: [] }] };
    const { hook, respond } = await mountHook(() => kept("ann", recorded), [token]);
    expect(await respond(secret)).toBeNull();
    const error = hook.result.current.mutationError!;
    expect(error.message).toBe(ANSWERED);
    expect(JSON.stringify({ ...error })).not.toContain("hunter2");
    await hook.unmount();
    // Without an id there is nothing to tell the two apart: as before.
    const unknown = await mountHook(() => kept(null, recorded), [token]);
    expect(await unknown.respond(secret)).not.toBeNull();
    await unknown.hook.unmount();
  });
});

describe("where the person sees it", () => {
  test("a question kept from the last visit still says what they typed", async () => {
    let release = () => {};
    let gate: Promise<void> | null = null;
    const client = fakeClient({
      listHumanInputRequests: async () => {
        await gate;
        return [pending()];
      },
      submitHumanInputResponse: async () => kept("ann", answer("red")),
    } as never);
    const stopRetaining = retainSharedQueries(client);
    const mount = () =>
      renderHook(
        () => useHumanInputRequests(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
        undefined,
      );
    const first = await mount();
    await flush(0);
    await first.unmount();

    // Back in the chat: the card draws from the kept list, before any read lands.
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const hook = await mount();
    expect(hook.result.current.requests).toHaveLength(1);
    await actRun(async () => {
      const sent = hook.result.current.respond("request-1", answer("blue"));
      await Promise.resolve();
      release();
      await sent;
    });
    const error = hook.result.current.mutationError;
    expect(error).toBeInstanceOf(AnswerNotUsedError);
    expect((error as InstanceType<typeof AnswerNotUsedError>).typed).toEqual(["blue"]);
    await hook.unmount();
    stopRetaining();
  });

  let view: RenderedComponent | null = null;
  afterEach(async () => {
    await view?.unmount();
    view = null;
  });

  const button = (label: string) =>
    [...view!.container.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === label || each.getAttribute("aria-label") === label,
    );

  /** Presses Copy and returns what reached the clipboard. */
  async function copyTyped() {
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    try {
      await actRun(() => button("Copy")!.focus());
      await actRun(() => button("Copy")!.click());
      await flush(0);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    return copied;
  }

  test("the app keeps a notice above the message box with what they typed", async () => {
    const { client } = clientWith(() => kept("ann", answer("red")));
    let human!: ReturnType<typeof useHumanInputRequests>;
    function Page() {
      human = useHumanInputRequests(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] });
      const { answerNotUsedNotice, humanInputError } = useAnswerNotUsedNotice(
        SESSION_ID,
        human,
        false,
      );
      return (
        <>
          {answerNotUsedNotice}
          <p data-card-error="">{humanInputError}</p>
        </>
      );
    }
    view = await renderComponent(<Page />);
    await flush(0);
    await actRun(async () => {
      await human.respond("request-1", answer("blue"));
    });
    const notice = view.container.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain(ANSWERED);
    expect(notice?.textContent).toContain("You wrote: blue");
    // The question's card is gone, so nothing is left for it to say.
    expect(view.container.querySelector("[data-card-error]")?.textContent).toBe("");

    // Copying takes only what they typed, and leaves the notice in place.
    expect(await copyTyped()).toEqual(["blue"]);
    expect(view.container.textContent).toContain(ANSWERED);
    await actRun(() => button("Dismiss")!.click());
    expect(view.container.textContent).not.toContain(ANSWERED);
    expect(human.mutationError).toBeNull();
  });

  test("each late answer stays until dismissed, whatever is answered next", async () => {
    let next: () => SessionEvent = () => kept("ann", answer("red"));
    const { client } = clientWith(() => next());
    let human!: ReturnType<typeof useHumanInputRequests>;
    function Page() {
      human = useHumanInputRequests(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] });
      const notices = useAnswerNotUsedNotice(SESSION_ID, human, false);
      return (
        <>
          {notices.answerNotUsedNotice}
          <p data-card-error="">{notices.humanInputError}</p>
        </>
      );
    }
    view = await renderComponent(<Page />);
    await flush(0);
    const respond = (value: string) =>
      actRun(async () => {
        await human.respond("request-1", answer(value));
      });
    const alerts = () =>
      [...view!.container.querySelectorAll('[role="alert"]')].map((each) => each.textContent);
    await respond("blue");
    // The next answer is used, and one after that fails.
    next = () => kept(null, answer("green"));
    await respond("green");
    expect(alerts()).toHaveLength(1);
    next = () => {
      throw new Error("Offline");
    };
    await respond("green");
    expect(alerts()).toHaveLength(1);
    expect(view.container.querySelector("[data-card-error]")?.textContent).toBe("Offline");
    // A second late answer joins the first.
    next = () => kept("ann", answer("red"));
    await respond("yellow");
    expect(alerts()).toHaveLength(2);
    await actRun(() => button("Dismiss")!.click());
    expect(alerts()).toHaveLength(1);
    await actRun(() => button("Dismiss")!.click());
    expect(alerts()).toHaveLength(0);
  });

  test("a sub-session's late answer shows only in the chat it was given in", async () => {
    let show!: (error: InstanceType<typeof AnswerNotUsedError>) => void;
    function Page({ sessionId }: { sessionId: string }) {
      const notices = useAnswerNotUsedNotice(
        sessionId,
        { mutationError: new Error("Offline"), clearMutationError: () => {} },
        true,
      );
      show = notices.showAnswerNotUsed;
      return (
        <>
          {notices.answerNotUsedNotice}
          <p data-card-error="">{notices.humanInputError}</p>
        </>
      );
    }
    view = await renderComponent(<Page sessionId="chat-a" />);
    await actRun(() => show(new AnswerNotUsedError("answered", [])));
    expect(view.container.textContent).toContain(ANSWERED);
    // Only options were picked: nothing to give back.
    expect(view.container.textContent).not.toContain("You wrote");
    expect(button("Copy")).toBeUndefined();
    // Any other failed send stays on the question's card.
    expect(view.container.querySelector("[data-card-error]")?.textContent).toBe("Offline");
    await view.rerender(<Page sessionId="chat-b" />);
    expect(view.container.textContent).not.toContain(ANSWERED);
  });

  test("the embedded chat keeps the notice after the question is gone", async () => {
    const { client } = clientWith(() => kept("ann", answer("red")));
    Object.assign(client, {
      getWorkspaceModelCatalog: async () => ({ models: [] }),
      streamEvents: async function* (
        _workspace: string,
        _session: string,
        options?: { signal?: AbortSignal },
      ) {
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield* [];
      },
    });
    view = await renderComponent(
      <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />,
    );
    const root = view.container;
    await flush(200);
    const field = root.querySelector<HTMLTextAreaElement>(
      '[data-human-input-question="color"] textarea',
    )!;
    const propsKey = Object.keys(field).find((key) => key.startsWith("__reactProps$"))!;
    await actRun(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "blue",
      );
      (field as unknown as Record<string, { onChange: (event: unknown) => void }>)[
        propsKey
      ]!.onChange({ target: field });
    });
    await actRun(() => button("Send answer")!.click());
    await flush(200);
    expect(root.querySelector('[data-human-input-question="color"]')).toBeNull();
    const notice = [...root.querySelectorAll('[role="alert"]')].find((each) =>
      each.textContent?.includes(ANSWERED),
    );
    expect(notice?.textContent).toContain("You wrote: blue");
    expect(await copyTyped()).toEqual(["blue"]);
    expect(root.textContent).toContain(ANSWERED);
    await actRun(() => button("Dismiss")!.click());
    expect(root.textContent).not.toContain(ANSWERED);
  });
});
