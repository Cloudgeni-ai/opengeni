import { afterEach, describe, expect, test } from "bun:test";
import type {
  HumanInputQuestion,
  SessionEvent,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { act, createElement } from "react";
import {
  answersFromDrafts,
  HumanInputForm,
  HumanInputSurface,
  humanInputRequestFromEvent,
  projectPendingHumanInputRequests,
} from "../src";
import type { SessionHumanInputRequest } from "@opengeni/sdk";
import { registerDom, renderComponent, type RenderedComponent } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";
import {
  humanInputNothingToSend,
  humanInputSaysNone,
  secretAnswerLabel,
} from "../src/human-input-model";

const englishText = createOpenGeniText();

test("hosts can translate the built-in vault names without changing custom names or references", () => {
  const result = {
    reference: "unchanged-reference",
    username: null,
    vaultName: "Task",
    itemName: "Login",
  };
  const text = createOpenGeniText({
    messages: {
      "humanInputModel.taskVaultName": "Chat",
      "humanInputModel.sharedVaultName": "Team",
      "humanInputModel.privateVaultName": "Personal",
    },
  });
  expect(secretAnswerLabel(text, { ...result, saveTo: "task" })).toBe("Saved to Chat › Login");
  expect(secretAnswerLabel(text, { ...result, saveTo: "workspace" })).toBe("Saved to Task › Login");
  expect(secretAnswerLabel(text, { ...result, vaultName: "Shared", saveTo: "workspace" })).toBe(
    "Saved to Team › Login",
  );
  expect(secretAnswerLabel(text, { ...result, vaultName: "Private", saveTo: "user" })).toBe(
    "Saved to Personal › Login",
  );
  expect(
    secretAnswerLabel(text, { ...result, vaultName: "Finance Ops", saveTo: "workspace" }),
  ).toBe("Saved to Finance Ops › Login");
  expect(result.reference).toBe("unchanged-reference");
});

registerDom();

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

function event(
  sequence: number,
  type: string,
  payload: unknown,
  turnId: string | null = "turn-1",
): SessionEvent {
  return {
    id: `event-${sequence}`,
    workspaceId: "workspace-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(sequence * 1_000).toISOString(),
    turnId,
  };
}

function typeIntoInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  if (!reactPropsKey) throw new Error("React input props were not attached");
  const onChange = (
    input as unknown as Record<string, { onChange?: (event: { target: HTMLInputElement }) => void }>
  )[reactPropsKey]?.onChange;
  if (!onChange) throw new Error("React input change handler was not attached");
  onChange({ target: input });
}

function typeIntoTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  const reactPropsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"));
  if (!reactPropsKey) throw new Error("React textarea props were not attached");
  const onChange = (
    textarea as unknown as Record<
      string,
      { onChange?: (event: { target: HTMLTextAreaElement }) => void }
    >
  )[reactPropsKey]?.onChange;
  if (!onChange) throw new Error("React textarea change handler was not attached");
  onChange({ target: textarea });
}

const questions: HumanInputQuestion[] = [
  {
    id: "summary",
    kind: "text",
    prompt: "What should happen?",
    options: [],
    required: true,
    allowOther: false,
  },
  {
    id: "targets",
    kind: "multi_select",
    prompt: "Where?",
    options: [
      { id: "staging", label: "Staging" },
      { id: "production", label: "Production" },
    ],
    required: true,
    allowOther: true,
    validation: { minSelections: 1, maxSelections: 2 },
  },
];

describe("structured human-input projection", () => {
  test("parses a request and removes it after a durable response", () => {
    const requested = event(1, "session.humanInput.requested", {
      request: { id: "request-1", questions, allowSkip: true, expiresAt: null },
    });
    expect(humanInputRequestFromEvent(requested)).toMatchObject({
      id: "request-1",
      turnId: "turn-1",
      allowSkip: true,
    });
    expect(projectPendingHumanInputRequests([requested])).toHaveLength(1);
    expect(
      projectPendingHumanInputRequests([
        requested,
        event(2, "user.humanInputResponse", {
          requestId: "request-1",
          response: { outcome: "answered", answers: [] },
        }),
      ]),
    ).toEqual([]);
  });

  test("terminal events clear only requests owned by that turn", () => {
    const first = event(1, "session.humanInput.requested", {
      request: { id: "request-1", questions, allowSkip: false, expiresAt: null },
    });
    const second = event(
      2,
      "session.humanInput.requested",
      { request: { id: "request-2", questions, allowSkip: false, expiresAt: null } },
      "turn-2",
    );
    expect(
      projectPendingHumanInputRequests([
        first,
        second,
        event(3, "turn.cancelled", {}, "turn-1"),
      ]).map((request) => request.id),
    ).toEqual(["request-2"]);
  });

  test("Opengeni's secret approval card outlives its turn until it is answered", () => {
    const card = event(1, "session.humanInput.requested", {
      request: {
        id: "request-approval",
        questions,
        allowSkip: false,
        expiresAt: null,
        origin: "secret_use_approval",
      },
    });
    expect(humanInputRequestFromEvent(card)).toMatchObject({ origin: "secret_use_approval" });
    const afterTurn = [card, event(2, "turn.completed", {}, "turn-1")];
    expect(projectPendingHumanInputRequests(afterTurn).map((request) => request.id)).toEqual([
      "request-approval",
    ]);
    expect(
      projectPendingHumanInputRequests([
        ...afterTurn,
        event(3, "user.humanInputResponse", {
          requestId: "request-approval",
          response: { outcome: "answered", answers: [] },
        }),
      ]),
    ).toEqual([]);
  });
});

test("there is nothing to send until something is picked or written", () => {
  const ask = (id: string, kind: "text" | "single_select" | "secret", required: boolean) =>
    ({ id, kind, required, prompt: id, options: [] }) as unknown as HumanInputQuestion;
  const draft = (over: object) => ({ values: [], other: "", otherSelected: false, ...over });
  const one = [ask("a", "single_select", false)];
  expect(humanInputNothingToSend(one, {}, 0)).toBe(true);
  expect(humanInputNothingToSend(one, { a: draft({ values: ["x"] }) }, 0)).toBe(false);
  expect(humanInputNothingToSend(one, { a: draft({ otherSelected: true, other: " " }) }, 0)).toBe(
    true,
  );
  expect(humanInputNothingToSend(one, { a: draft({ otherSelected: true, other: "z" }) }, 0)).toBe(
    false,
  );
  // One that may be left out doesn't stop the way to the next.
  const two = [ask("a", "text", false), ask("b", "text", true)];
  expect(humanInputNothingToSend(two, {}, 0)).toBe(false);
  expect(humanInputNothingToSend(two, { a: draft({ values: ["x"] }) }, 1)).toBe(true);
  expect(humanInputNothingToSend(two, { b: draft({ values: ["x"] }) }, 1)).toBe(false);
  // What a secret holds is never drafted; its field says what is missing.
  expect(humanInputNothingToSend([ask("a", "secret", true)], {}, 0)).toBe(false);
});

test("none of several is an answer where none has to be picked", () => {
  const several = (over: object = {}) =>
    ({
      id: "a",
      kind: "multi_select",
      required: false,
      prompt: "a",
      options: [],
      ...over,
    }) as unknown as HumanInputQuestion;
  const draft = (over: object) => ({ values: [], other: "", otherSelected: false, ...over });
  const says = (question: HumanInputQuestion, drafts = {}) => [
    humanInputSaysNone([question], drafts),
    humanInputNothingToSend([question], drafts, 0),
  ];
  expect(says(several())).toEqual([true, false]);
  expect(says(several(), { a: draft({ values: ["x"] }) })).toEqual([false, false]);
  // "Something else" is ticked, and what else isn't written yet.
  expect(says(several(), { a: draft({ otherSelected: true }) })).toEqual([false, true]);
  // One is needed after all, or only one can be picked.
  expect(says(several({ required: true }))).toEqual([false, true]);
  expect(says(several({ validation: { minSelections: 1 } }))).toEqual([false, true]);
  expect(says(several({ kind: "single_select" }))).toEqual([false, true]);
  // Among several questions the button keeps its words, and can be pressed.
  const two = [several({ id: "b", kind: "text" }), several()];
  expect(humanInputSaysNone(two, {})).toBe(false);
  expect(humanInputNothingToSend(two, {}, 1)).toBe(false);
});

describe("answersFromDrafts", () => {
  test("normalizes text, selections, and Other into the SDK response shape", () => {
    expect(
      answersFromDrafts(englishText, questions, {
        summary: { values: ["Ship it"], other: "", otherSelected: false },
        targets: { values: ["staging"], other: "canary", otherSelected: true },
      }),
    ).toEqual({
      answers: [
        { questionId: "summary", values: ["Ship it"] },
        { questionId: "targets", values: ["staging"], other: "canary" },
      ],
      errors: {},
    });
  });

  test("rejects missing required answers locally; text has no char min", () => {
    const missing = answersFromDrafts(englishText, questions, {});
    expect(Object.keys(missing.errors)).toEqual(["summary", "targets"]);
    expect(
      answersFromDrafts(englishText, questions.slice(0, 1), {
        summary: { values: ["no"], other: "", otherSelected: false },
      }).errors,
    ).toEqual({});
  });

  test("uses host validation copy without replacing the native validator", () => {
    expect(
      answersFromDrafts(
        englishText,
        questions.slice(0, 1),
        {},
        { required: "Dette feltet er påkrevd." },
      ).errors.summary,
    ).toBe("Dette feltet er påkrevd.");
  });

  test("Other selected with empty text prefers otherRequired over required", () => {
    expect(
      answersFromDrafts(englishText, questions.slice(1), {
        targets: { values: [], other: "", otherSelected: true },
      }).errors.targets,
    ).toBe("Enter a value for Other.");
  });

  test("keeps exact Other text for a legacy choice that did not advertise it", () => {
    expect(
      answersFromDrafts(
        englishText,
        [
          {
            id: "environment",
            kind: "single_select",
            prompt: "Where should this run?",
            options: [{ id: "staging", label: "Staging" }],
            required: true,
            allowOther: false,
          },
        ],
        {
          environment: {
            values: [],
            other: "  Customer sandbox eu-42  ",
            otherSelected: true,
          },
        },
      ),
    ).toEqual({
      answers: [
        {
          questionId: "environment",
          values: [],
          other: "  Customer sandbox eu-42  ",
        },
      ],
      errors: {},
    });
  });
});

describe("HumanInputForm async host boundary", () => {
  const request = {
    id: "request-form",
    questions: [
      {
        id: "optional-note",
        kind: "text" as const,
        prompt: "Anything else?",
        options: [],
        required: false,
        allowOther: false,
      },
    ],
    allowSkip: false,
    expiresAt: null,
  };

  test("captures a rejecting host callback as an accessible form error", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request,
        onSubmit: async () => {
          throw new Error("Host submission failed");
        },
      }),
    );
    const form = mounted.container.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
      "The request could not be completed.",
    );
  });

  test("submits an unanswered optional text question as an empty answered response", async () => {
    const submissions: SubmitHumanInputResponseRequest[] = [];
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request,
        onSubmit: (response) => {
          submissions.push(response);
        },
        autoFocus: false,
      }),
    );
    await act(async () => {
      mounted!.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(submissions).toEqual([{ outcome: "answered", answers: [] }]);
  });

  test("several questions are asked one at a time; Next checks the current one", async () => {
    const multi = {
      id: "request-multi",
      questions: [
        {
          id: "q1",
          kind: "text" as const,
          prompt: "First?",
          options: [],
          required: true,
          allowOther: false,
        },
        {
          id: "q2",
          kind: "single_select" as const,
          prompt: "Second?",
          options: [{ id: "yes", label: "Yes" }],
          required: true,
          allowOther: false,
        },
      ],
      allowSkip: false,
      expiresAt: null,
    };
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: multi,
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const form = mounted.container.querySelector("form");
    expect(form).not.toBeNull();
    const submitButton = () => mounted!.container.querySelector('button[type="submit"]');
    const heading = () => form!.querySelector("h2")?.textContent;
    const step = (id: string) =>
      mounted!.container.querySelector<HTMLElement>(`[data-human-input-question="${id}"]`)!;
    expect(mounted.container.textContent).toContain("Question 1\u00a0of 2");
    expect(heading()).toBe("First?");
    expect(submitButton()?.textContent).toBe("Next");
    // Every step stays mounted so drafts and secrets survive; only the current one shows.
    expect(mounted.container.querySelectorAll("[data-human-input-question]")).toHaveLength(2);
    expect(step("q1").hidden).toBe(false);
    expect(step("q2").hidden).toBe(true);

    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(mounted.container.textContent).toContain("This question is required.");
    expect(step("q2").hidden).toBe(true);
    const firstField = mounted.container.querySelector(
      '[data-human-input-question="q1"] textarea, [data-human-input-question="q1"] input',
    );
    expect(document.activeElement).toBe(firstField);

    await act(async () => {
      typeIntoTextarea(firstField as HTMLTextAreaElement, "An answer");
    });
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(mounted.container.textContent).toContain("Question 2\u00a0of 2");
    expect(heading()).toBe("Second?");
    expect(step("q1").hidden).toBe(true);
    expect(step("q2").hidden).toBe(false);
    expect(submitButton()?.textContent).toBe("Send answers");
    const secondGroup = step("q2").querySelector('[role="radiogroup"]');
    expect(
      document.getElementById(secondGroup!.getAttribute("aria-labelledby")!)?.textContent,
    ).toBe("Second?");
    expect(
      Array.from(mounted.container.querySelectorAll("button")).some(
        (button) => button.textContent === "Back",
      ),
    ).toBe(true);
  });

  test("always renders an accessible inline Other field for a choice question", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-other",
          questions: [
            {
              id: "environment",
              kind: "single_select" as const,
              prompt: "Where should this run?",
              options: [{ id: "staging", label: "Staging" }],
              required: true,
              allowOther: false,
            },
          ],
          allowSkip: false,
          expiresAt: null,
        },
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const group = mounted.container.querySelector('[data-human-input-question="environment"]');
    expect(group?.textContent).toContain("Other");
    const choiceGroup = group?.querySelector('[role="radiogroup"]');
    const choiceGroupLabelId = choiceGroup?.getAttribute("aria-labelledby");
    expect(choiceGroupLabelId).toBeTruthy();
    expect(document.getElementById(choiceGroupLabelId!)?.textContent).toContain(
      "Where should this run?",
    );
    const otherInput = group?.querySelector<HTMLInputElement>('input[type="text"]');
    expect(otherInput).not.toBeNull();
    expect(otherInput?.disabled).toBe(false);
    expect(otherInput?.labels).toHaveLength(1);
    expect(otherInput?.labels?.[0]?.textContent).toContain(
      "Other answer for Where should this run?",
    );
  });

  test("a secret approval card offers only its own choices, with no Other field", async () => {
    const questionId = "secret-approval:0f8fad5b-d9cb-469f-a165-70867728950e";
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-approval",
          questions: [
            {
              id: questionId,
              kind: "single_select" as const,
              prompt: "Allow the agent to use GitHub › password in the browser on github.com?",
              options: [
                { id: "once", label: "Allow once" },
                { id: "session", label: "Allow in this chat" },
                { id: "window", label: "Allow for 1 hour" },
                { id: "deny", label: "Deny" },
              ],
              required: true,
              allowOther: false,
            },
          ],
          allowSkip: false,
          expiresAt: null,
        },
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const group = mounted.container.querySelector(`[data-human-input-question="${questionId}"]`);
    expect(group?.querySelectorAll('[role="radio"], input[type="radio"]').length).toBe(4);
    expect(group?.textContent).toContain("Allow in this chat");
    expect(group?.textContent).not.toContain("Other");
    expect(group?.querySelector('input[type="text"]')).toBeNull();
  });

  test("clicking or typing Other selects it and submits its exact text", async () => {
    const submissions: SubmitHumanInputResponseRequest[] = [];
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-other-focus",
          questions: [
            {
              id: "environment",
              kind: "single_select" as const,
              prompt: "Where should this run?",
              options: [{ id: "staging", label: "Staging" }],
              required: true,
              allowOther: true,
            },
          ],
          allowSkip: false,
          expiresAt: null,
        },
        onSubmit: (response) => {
          submissions.push(response);
        },
        autoFocus: false,
      }),
    );

    const staging = mounted.container.querySelector<HTMLInputElement>(
      'input[type="radio"]:not([aria-labelledby])',
    );
    const otherChoice = mounted.container.querySelector<HTMLInputElement>(
      'input[type="radio"][aria-labelledby]',
    );
    const otherInput = mounted.container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(staging).not.toBeNull();
    expect(otherChoice).not.toBeNull();
    expect(otherInput).not.toBeNull();

    await act(async () => {
      staging!.click();
    });
    expect(staging?.checked).toBe(true);
    expect(otherChoice?.checked).toBe(false);

    await act(async () => {
      otherInput!.click();
    });
    expect(staging?.checked).toBe(false);
    expect(otherChoice?.checked).toBe(true);

    await act(async () => {
      staging!.click();
    });
    expect(staging?.checked).toBe(true);
    expect(otherChoice?.checked).toBe(false);

    await act(async () => {
      typeIntoInput(otherInput!, "  Customer sandbox eu-42  ");
    });
    expect(otherInput?.value).toBe("  Customer sandbox eu-42  ");
    expect(staging?.checked).toBe(false);
    expect(otherChoice?.checked).toBe(true);

    await act(async () => {
      mounted!.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(submissions).toEqual([
      {
        outcome: "answered",
        answers: [
          {
            questionId: "environment",
            values: [],
            other: "  Customer sandbox eu-42  ",
          },
        ],
      },
    ]);
  });

  test("focusing Other preserves multi-select choices and normal choices still toggle", async () => {
    const submissions: SubmitHumanInputResponseRequest[] = [];
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-other-multi",
          questions: [questions[1]!],
          allowSkip: false,
          expiresAt: null,
        },
        onSubmit: (response) => {
          submissions.push(response);
        },
        autoFocus: false,
      }),
    );

    const staging = mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const otherChoice =
      mounted.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[2];
    const otherInput = mounted.container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(staging).not.toBeNull();
    expect(otherChoice).not.toBeNull();
    expect(otherInput).not.toBeNull();

    await act(async () => {
      staging!.click();
      otherInput!.focus();
      typeIntoInput(otherInput!, "canary");
    });
    expect(document.activeElement).toBe(otherInput);
    expect(staging?.checked).toBe(true);
    expect(otherChoice?.checked).toBe(true);

    await act(async () => {
      mounted!.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(submissions).toEqual([
      {
        outcome: "answered",
        answers: [{ questionId: "targets", values: ["staging"], other: "canary" }],
      },
    ]);
  });

  test("supports complete host copy and autofocus", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request,
        onSubmit: () => undefined,
        // Explicit title/description win; single-question mode otherwise leads
        // with the question prompt instead of the generic messages.title.
        title: "Vi trenger svaret ditt",
        description: "Agenten venter på deg.",
        messages: {
          submit: "Fortsett",
          other: "Annet",
        },
      }),
    );
    expect(mounted.container.textContent).toContain("Vi trenger svaret ditt");
    expect(mounted.container.textContent).toContain("Agenten venter på deg.");
    expect(mounted.container.textContent).toContain("Fortsett");
    expect(document.activeElement).toBe(mounted.container.querySelector("textarea"));
  });

  test("preserves an in-progress answer when the same request is refreshed", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request,
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const textarea = mounted.container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Keep this answer while the session updates.");
      const reactPropsKey = Object.keys(textarea!).find((key) => key.startsWith("__reactProps$"));
      expect(reactPropsKey).toBeDefined();
      const onChange = (
        textarea as unknown as Record<
          string,
          { onChange?: (event: { target: HTMLTextAreaElement }) => void }
        >
      )[reactPropsKey!]!.onChange;
      expect(typeof onChange).toBe("function");
      onChange!({ target: textarea! });
    });
    expect(textarea?.value).toBe("Keep this answer while the session updates.");

    await mounted.rerender(
      createElement(HumanInputForm, {
        request: {
          ...request,
          questions: request.questions.map((question) => ({
            ...question,
            options: [...question.options],
          })),
        },
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );

    const refreshedTextarea = mounted.container.querySelector<HTMLTextAreaElement>("textarea");
    expect(refreshedTextarea).toBe(textarea);
    expect(refreshedTextarea?.value).toBe("Keep this answer while the session updates.");

    await mounted.rerender(
      createElement(HumanInputForm, {
        request: {
          ...request,
          id: "request-form-next",
          questions: request.questions.map((question) => ({
            ...question,
            prompt: "A different durable request",
          })),
        },
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    expect(mounted.container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
    expect(mounted.container.textContent).toContain("A different durable request");
  });

  test("HumanInputSurface shows one pending request at a time with progress", async () => {
    const base = {
      workspaceId: "workspace-1",
      sessionId: "session-1",
      turnId: "turn-1",
      turnGeneration: 1,
      creationAttemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "pending" as const,
      response: null,
      respondedBy: null,
      respondedAt: null,
      expiresAt: null,
      updatedAt: "2026-08-03T10:00:00.000Z",
      questions: request.questions,
      allowSkip: false,
    };
    const requests: SessionHumanInputRequest[] = [
      {
        ...base,
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        toolCallId: "call-b",
        createdAt: "2026-08-03T10:00:02.000Z",
        questions: [
          {
            id: "later",
            kind: "text",
            prompt: "Second request prompt",
            options: [],
            required: true,
            allowOther: false,
          },
        ],
      },
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        toolCallId: "call-a",
        createdAt: "2026-08-03T10:00:01.000Z",
        questions: [
          {
            id: "earlier",
            kind: "text",
            prompt: "First request prompt",
            options: [],
            required: true,
            allowOther: false,
          },
        ],
      },
    ];
    mounted = await renderComponent(
      createElement(HumanInputSurface, {
        requests,
        onSubmit: () => undefined,
      }),
    );
    expect(mounted.container.textContent).toContain("First request prompt");
    expect(mounted.container.textContent).toContain("1 of 2");
    expect(mounted.container.textContent).not.toContain("Second request prompt");
    expect(mounted.container.querySelectorAll("[data-human-input-request]")).toHaveLength(1);
  });

  test("HumanInputSurface hides an elapsed pending request instead of exposing dead controls", async () => {
    const expired: SessionHumanInputRequest = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      turnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      turnGeneration: 1,
      creationAttemptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      toolCallId: "expired-call",
      status: "pending",
      questions: request.questions,
      allowSkip: true,
      response: null,
      respondedBy: null,
      respondedAt: null,
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 1_000).toISOString(),
    };
    mounted = await renderComponent(
      createElement(HumanInputSurface, {
        requests: [expired],
        onSubmit: () => undefined,
      }),
    );
    expect(mounted.container.querySelector("[data-human-input-surface]")).toBeNull();
    expect(mounted.container.querySelector("button")).toBeNull();
  });

  test("collapse hides the form body; expand brings the form back", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-collapse",
          questions: [
            {
              id: "color",
              kind: "text",
              prompt: "Favorite color?",
              options: [],
              required: true,
              allowOther: false,
            },
          ],
          allowSkip: true,
          expiresAt: null,
        },
        onSubmit: () => undefined,
      }),
    );
    expect(mounted.container.querySelector("form")).not.toBeNull();
    const collapse = mounted.container.querySelector('button[aria-label="Collapse"]');
    expect(collapse).not.toBeNull();
    await act(async () => {
      (collapse as HTMLButtonElement).click();
    });
    expect(mounted.container.querySelector("[data-human-input-collapsed]")).not.toBeNull();
    expect(mounted.container.querySelector("form")).toBeNull();
    expect(mounted.container.textContent).toContain("Expand");
    await act(async () => {
      const expand = [...mounted!.container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Expand"),
      );
      expand?.click();
    });
    expect(mounted.container.querySelector("form")).not.toBeNull();
    expect(mounted.container.querySelector("[data-human-input-collapsed]")).toBeNull();
  });

  test("admits only one callback while the first submission is unresolved", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request,
        onSubmit: async () => {
          calls += 1;
          await pending;
        },
      }),
    );
    const form = mounted.container.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(calls).toBe(1);
    expect(mounted.container.querySelector('button[type="submit"]')?.textContent).toContain(
      "Submitting",
    );
    release();
    await act(async () => {
      await pending;
    });
  });
});

describe("HumanInputForm yes/no decisions", () => {
  const decision = (labels: [string, string]) => ({
    id: "request-decision",
    questions: [
      {
        id: "decision",
        kind: "single_select" as const,
        label: "Approval",
        prompt: "Change your display name to Sam Taylor QA?",
        options: [
          { id: "a", label: labels[0], description: "first" },
          { id: "b", label: labels[1], description: "second" },
        ],
        required: true,
        allowOther: false,
      },
    ],
    allowSkip: false,
    expiresAt: null,
  });

  test("an approval asked as a question answers with Approve/Cancel buttons and no Other", async () => {
    const submissions: SubmitHumanInputResponseRequest[] = [];
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: decision(["Cancel", "Approve"]),
        decisionButtons: true,
        onSubmit: (response) => {
          submissions.push(response);
        },
        autoFocus: false,
      }),
    );
    const text = mounted.container.textContent ?? "";
    expect(text).not.toContain("Other");
    // Option descriptions stay visible, not hover-only.
    expect(text).toContain("first");
    expect(text).toContain("second");
    expect(mounted.container.querySelector('input[type="radio"]')).toBeNull();
    const buttons = [...mounted.container.querySelectorAll("[data-human-input-choice]")];
    // Decline first, the primary accept last.
    expect(buttons.map((button) => button.textContent)).toEqual(["Cancel", "Approve"]);
    await act(async () => {
      (buttons[1] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(submissions).toEqual([
      { outcome: "answered", answers: [{ questionId: "decision", values: ["b"] }] },
    ]);
  });

  test("other two-option choices keep the full form with Other", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: decision(["Blue", "Green"]),
        decisionButtons: true,
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    expect(mounted.container.querySelector("[data-human-input-choice]")).toBeNull();
    expect(mounted.container.textContent).toContain("Other");
  });

  test("a labelled decision shows its help text once, in the header paragraph", async () => {
    const request = decision(["Cancel", "Approve"]);
    const withHelp = {
      ...request,
      questions: [{ ...request.questions[0]!, helpText: "Only your profile changes." }],
    };
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: withHelp,
        decisionButtons: true,
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const text = mounted.container.textContent ?? "";
    expect(text.split("Only your profile changes.")).toHaveLength(2);
    expect(mounted.container.querySelector("header")?.textContent).toContain(
      "Only your profile changes.",
    );
    // Option descriptions still show in the body.
    expect(text).toContain("first");
  });

  test("the console keeps the full form unless decision buttons are requested", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: decision(["Cancel", "Approve"]),
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    expect(mounted.container.querySelector("[data-human-input-choice]")).toBeNull();
    expect(mounted.container.textContent).toContain("Other");
  });

  test("an agent-marked confirm answers with its own labels everywhere, action last", async () => {
    const submissions: SubmitHumanInputResponseRequest[] = [];
    const request = decision(["Send the email", "Keep it as a draft"]);
    const confirm = { ...request, questions: [{ ...request.questions[0]!, confirm: true }] };
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: confirm,
        onSubmit: (response) => {
          submissions.push(response);
        },
        autoFocus: false,
      }),
    );
    expect(mounted.container.textContent).not.toContain("Other");
    const buttons = [...mounted.container.querySelectorAll("[data-human-input-choice]")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Keep it as a draft",
      "Send the email",
    ]);
    await act(async () => {
      (buttons[1] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(submissions).toEqual([
      { outcome: "answered", answers: [{ questionId: "decision", values: ["a"] }] },
    ]);
  });
});

describe("HumanInputForm option hints", () => {
  test("marks the recommended option without choosing it, and shows option previews", async () => {
    mounted = await renderComponent(
      createElement(HumanInputForm, {
        request: {
          id: "request-hints",
          questions: [
            {
              id: "format",
              kind: "single_select" as const,
              prompt: "How should dates look in the export?",
              options: [
                { id: "iso", label: "ISO", recommended: true, preview: "2026-10-27" },
                { id: "long", label: "Written out", preview: "27 October 2026" },
              ],
              required: true,
              allowOther: true,
            },
          ],
          allowSkip: false,
          expiresAt: null,
        },
        onSubmit: () => undefined,
        autoFocus: false,
      }),
    );
    const badges = mounted.container.querySelectorAll("[data-human-input-recommended]");
    expect(badges.length).toBe(1);
    expect(badges[0]!.textContent).toBe("Recommended");
    expect(badges[0]!.closest("label")?.textContent).toContain("ISO");
    const previews = [...mounted.container.querySelectorAll("[data-human-input-preview]")];
    expect(previews.map((preview) => preview.textContent)).toEqual([
      "2026-10-27",
      "27 October 2026",
    ]);
    const radios = [...mounted.container.querySelectorAll('input[type="radio"]')];
    expect(radios.some((radio) => (radio as HTMLInputElement).checked)).toBe(false);
  });
});
