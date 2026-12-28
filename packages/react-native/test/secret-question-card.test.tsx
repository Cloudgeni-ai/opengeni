import { describe, expect, mock, test } from "bun:test";
import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ComponentType,
  type ReactNode,
} from "react";
import { OpenGeniApiError } from "@opengeni/sdk";
import type {
  HumanInputQuestion,
  HumanInputSecretSpec,
  SessionHumanInputRequest,
  SkillRecord,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements that record the props the card passes. The
 * card, the field and the submission code under test are the real ones.
 */
type Recorded = { props: Record<string, unknown>; clears: number };
const inputs = new Map<string, Recorded>();

function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
  }) {
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-testid": props.testID,
      },
      props.children,
    );
  };
}

mock.module("react-native", () => {
  const TextInput = forwardRef(function TextInput(props: Record<string, unknown>, ref) {
    const key = String(props.testID ?? props.accessibilityLabel);
    const entry = inputs.get(key) ?? { props, clears: 0 };
    entry.props = props;
    inputs.set(key, entry);
    useImperativeHandle(ref, () => ({
      clear: () => {
        entry.clears += 1;
      },
      focus: () => undefined,
    }));
    return createElement("input", { "data-key": key, "aria-label": props.accessibilityLabel });
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "true" : undefined,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView: host("div"),
    ActivityIndicator: () => null,
    Pressable,
    TextInput,
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    // Bun keeps one "react-native" module per test process: expose every
    // export a later test file's component graph links against.
    Modal: host("div"),
    KeyboardAvoidingView: host("div"),
    Animated: {
      View: host("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    Alert: { alert: () => {} },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    FlatList: host("div"),
    Image: host("img"),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    Circle: nothing,
    Defs: nothing,
    Line: nothing,
    LinearGradient: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
    Stop: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutDown: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: 0 } }),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { HumanInputCard } = (await import("../src/timeline/decisions")) as {
  HumanInputCard: ComponentType<{
    requests: SessionHumanInputRequest[];
    onSubmit: (
      requestId: string,
      response: SubmitHumanInputResponseRequest,
    ) => Promise<void | false>;
  }>;
};

function request(questions: HumanInputQuestion[]): SessionHumanInputRequest {
  return {
    id: "req-1",
    workspaceId: "ws",
    sessionId: "s",
    turnId: "t",
    turnGeneration: 1,
    creationAttemptId: "a",
    toolCallId: "tc",
    status: "pending",
    questions,
    allowSkip: true,
    response: null,
    respondedBy: null,
    respondedAt: null,
    expiresAt: null,
    createdAt: "2026-10-12T20:00:00.000Z",
    updatedAt: "2026-10-12T20:00:00.000Z",
  };
}

function secretQuestion(secret: HumanInputSecretSpec, id = "pw"): HumanInputQuestion {
  return {
    id,
    kind: "secret",
    prompt: "GitHub password",
    options: [],
    required: true,
    allowOther: false,
    secret,
  };
}

async function renderCard(
  questions: HumanInputQuestion[],
  secretSaveTargets?: SessionHumanInputRequest["secretSaveTargets"],
  options: {
    newSecretsVault?: SessionHumanInputRequest["newSecretsVault"];
    refuse?: () => Error | false | null;
  } = {},
) {
  inputs.clear();
  const submitted: SubmitHumanInputResponseRequest[] = [];
  const view = await renderComponent(
    <HumanInputCard
      requests={[
        {
          ...request(questions),
          ...(secretSaveTargets ? { secretSaveTargets } : {}),
          ...(options.newSecretsVault ? { newSecretsVault: options.newSecretsVault } : {}),
        },
      ]}
      onSubmit={async (_id, response) => {
        submitted.push(structuredClone(response));
        const refusal = options.refuse?.();
        if (refusal) throw refusal;
        return refusal ?? undefined;
      }}
    />,
  );
  const button = (label: string) => {
    const found = [...view.container.querySelectorAll("button")].find(
      (element) =>
        element.getAttribute("aria-label") === label || element.textContent?.trim() === label,
    );
    if (!found) throw new Error(`no button ${label}`);
    return found;
  };
  const press = async (label: string) => {
    await act(async () => {
      button(label).click();
    });
  };
  const type = async (key: string, text: string) => {
    const input = inputs.get(key);
    if (!input) throw new Error(`no input ${key}`);
    await act(async () => {
      (input.props.onChangeText as (value: string) => void)(text);
    });
  };
  return { view, submitted, button, press, type };
}

/** Every useState/useReducer value in the mounted tree (refs excluded). */
function changedNote(container: HTMLElement): Element | null {
  return container.querySelector('[data-testid="secret-save-to-changed"]');
}

function reactStateValues(container: HTMLElement): unknown[] {
  const rootKey = Object.keys(container).find((key) => key.startsWith("__reactContainer$"));
  const values: unknown[] = [];
  type Hook = { memoizedState: unknown; queue: unknown; next: Hook | null };
  type Fiber = {
    memoizedState: unknown;
    child: Fiber | null;
    sibling: Fiber | null;
    stateNode: { current?: Fiber } | null;
  };
  const visit = (fiber: Fiber | null) => {
    for (let node = fiber; node; node = node.sibling) {
      let hook =
        node.memoizedState &&
        typeof node.memoizedState === "object" &&
        "queue" in node.memoizedState
          ? (node.memoizedState as Hook)
          : null;
      for (; hook; hook = hook.next) if (hook.queue) values.push(hook.memoizedState);
      visit(node.child);
    }
  };
  // The container keeps the first host-root fiber; the committed tree is the
  // FiberRoot's current one.
  const hostRoot = (container as unknown as Record<string, Fiber>)[rootKey!];
  visit(hostRoot?.stateNode?.current ?? null);
  return values;
}

function containsString(value: unknown, needle: string, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((entry) => containsString(entry, needle, seen));
}

describe("native ask card: secret question", () => {
  test("renders a secure input that never offers the app's own login, with a 44pt toggle", async () => {
    const { view, press } = await renderCard([
      secretQuestion({
        item: "GitHub",
        website: "https://www.example.com/login",
        username: { prompt: "GitHub username", value: "octo" },
      }),
    ]);
    const password = inputs.get("secret-input-pw")!.props;
    expect(password).toMatchObject({
      secureTextEntry: true,
      textContentType: "none",
      autoComplete: "off",
      importantForAutofill: "no",
      autoCorrect: false,
      autoCapitalize: "none",
      keyboardType: "default",
      accessibilityLabel: "GitHub password",
    });
    // Uncontrolled: the value is never handed back to the input from state.
    expect("value" in password).toBe(false);
    expect("defaultValue" in password).toBe(false);

    const username = inputs.get("GitHub username")!.props;
    expect(username).toMatchObject({
      textContentType: "none",
      autoComplete: "off",
      importantForAutofill: "no",
      value: "octo",
    });
    // The site line names whose login this is; username comes before the password.
    expect(view.container.textContent).toContain("Your login for example.com");
    const order = [...view.container.querySelectorAll("input")].map((input) =>
      input.getAttribute("data-key"),
    );
    expect(order).toEqual(["GitHub username", "secret-input-pw"]);

    await press("Show secret");
    expect(inputs.get("secret-input-pw")!.props.secureTextEntry).toBe(false);
    await press("Hide secret");
    expect(inputs.get("secret-input-pw")!.props.secureTextEntry).toBe(true);
    await view.unmount();
  });

  test("one-time codes get the OTP content type and the number pad", async () => {
    const { view } = await renderCard([
      secretQuestion({ item: "Acme", field: "code", autocomplete: "one-time-code" }),
    ]);
    expect(inputs.get("secret-input-pw")!.props).toMatchObject({
      secureTextEntry: true,
      textContentType: "oneTimeCode",
      autoComplete: "sms-otp",
      keyboardType: "number-pad",
    });
    await view.unmount();
  });

  test("submits the value only in secretAnswers, keeps it out of React state and clears it", async () => {
    const { view, submitted, press, type } = await renderCard([
      secretQuestion({ item: "GitHub", username: { prompt: "GitHub username", value: "octo" } }),
    ]);
    await type("secret-input-pw", "hunter2-correct-horse");
    const state = reactStateValues(view.container);
    // The walk does see state (the username is ordinary state)...
    expect(state.some((value) => containsString(value, "octo"))).toBe(true);
    // ...and no state holds the secret.
    expect(state.some((value) => containsString(value, "hunter2-correct-horse"))).toBe(false);

    await press("Send answer");
    expect(submitted).toEqual([
      {
        outcome: "answered",
        answers: [{ questionId: "pw", values: [] }],
        secretAnswers: [
          { questionId: "pw", value: "hunter2-correct-horse", username: "octo", saveTo: "user" },
        ],
      },
    ]);
    const first = submitted[0]!;
    expect(first.outcome === "answered" ? JSON.stringify(first.answers) : "").not.toContain(
      "hunter2",
    );
    // Cleared after the submit: the field is emptied and the ref forgets it.
    expect(inputs.get("secret-input-pw")!.clears).toBe(1);
    await press("Send answer");
    expect(submitted).toHaveLength(1);
    expect(view.container.textContent).toContain("This question is required.");
    await view.unmount();
  });

  test("Generate asks the server for a password and can be undone", async () => {
    const { view, submitted, press, type } = await renderCard([
      secretQuestion({ item: "Acme", allowGenerate: true, generate: { length: 32 } }),
    ]);
    expect(inputs.get("secret-input-pw")!.props.textContentType).toBe("newPassword");
    await type("secret-input-pw", "typed-first");
    await press("Generate");
    expect(view.container.textContent).toContain("A strong password will be generated");
    expect(view.container.querySelector("input")).toBeNull();

    await press("Undo");
    expect(view.container.querySelector("input")).not.toBeNull();
    await press("Generate");
    await press("Send answer");
    expect(submitted).toEqual([
      {
        outcome: "answered",
        answers: [{ questionId: "pw", values: [] }],
        secretAnswers: [{ questionId: "pw", generate: { length: 32 }, saveTo: "user" }],
      },
    ]);
    expect(JSON.stringify(submitted)).not.toContain("typed-first");
    await view.unmount();
  });

  test("Save to defaults to the spec and can be changed", async () => {
    const { view, submitted, button, press, type } = await renderCard([
      secretQuestion({ item: "Deploy key", saveTo: "task", vault: "Deploys" }),
    ]);
    expect(button("This chat, Suggested").getAttribute("data-checked")).toBe("true");
    expect(button("Only me").getAttribute("data-checked")).toBeNull();
    expect(view.container.textContent).toContain("Saves to the Deploys vault");
    expect(view.container.textContent).toContain(
      "Only this chat and the agents it starts can use it.",
    );
    expect(changedNote(view.container)).toBeNull();
    await press("Workspace");
    expect(button("Workspace").getAttribute("data-checked")).toBe("true");
    expect(view.container.textContent).not.toContain("Saves to the Deploys vault");
    expect(changedNote(view.container)?.textContent).toBe(
      "The agent suggested this chat. This will be saved to this workspace instead.",
    );
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(submitted[0]).toMatchObject({
      secretAnswers: [{ questionId: "pw", value: "k", saveTo: "workspace" }],
    });
    await view.unmount();
  });

  test("Save to offers only the server's targets and keeps the request when allowed", async () => {
    const { view, submitted, button, type, press } = await renderCard(
      [secretQuestion({ item: "Example", saveTo: "task" })],
      ["task", "workspace"],
    );
    expect(() => button("Only me")).toThrow();
    expect(button("This chat, Suggested").getAttribute("data-checked")).toBe("true");
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(submitted[0]).toMatchObject({
      secretAnswers: [{ questionId: "pw", value: "k", saveTo: "task" }],
    });
    await view.unmount();
  });

  test("a request the person may not write falls back to the allowed target", async () => {
    const { view, submitted, type, press } = await renderCard(
      [secretQuestion({ item: "Example", saveTo: "user" })],
      ["task"],
    );
    expect(view.container.textContent).toContain("This chat · Only this chat");
    expect(changedNote(view.container)?.textContent).toBe(
      "You can't save to Only me, so it will be saved to this chat.",
    );
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(submitted[0]).toMatchObject({
      secretAnswers: [{ questionId: "pw", value: "k", saveTo: "task" }],
    });
    await view.unmount();
  });

  test("picking a wider target than the agent asked for is said on the card", async () => {
    const { view, submitted, button, type, press } = await renderCard(
      [secretQuestion({ item: "Example", saveTo: "user" })],
      ["user", "task", "workspace"],
    );
    expect(button("Only me, Suggested").getAttribute("data-checked")).toBe("true");
    expect(changedNote(view.container)).toBeNull();
    await press("Workspace");
    expect(changedNote(view.container)?.textContent).toBe(
      "The agent suggested Only me. This will be saved to this workspace instead.",
    );
    await press("Only me, Suggested");
    expect(changedNote(view.container)).toBeNull();
    await press("Workspace");
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(submitted[0]).toMatchObject({
      secretAnswers: [{ questionId: "pw", value: "k", saveTo: "workspace" }],
    });
    await view.unmount();
  });

  test("Only me names the vault chosen for new secrets, and why it can't be used", async () => {
    const vault = { name: "Bitwarden", questionIds: ["pw"], problem: null };
    const usable = await renderCard([secretQuestion({ item: "Example" })], undefined, {
      newSecretsVault: vault,
    });
    const problem = (container: HTMLElement) =>
      container.querySelector('[data-testid="secret-new-vault-problem"]');
    expect(usable.view.container.textContent).toContain(
      "Your Bitwarden vault. Your agents can reuse it in other chats.",
    );
    expect(problem(usable.view.container)).toBeNull();
    await usable.view.unmount();

    const { view, press } = await renderCard([secretQuestion({ item: "Example" })], undefined, {
      newSecretsVault: { ...vault, problem: "read_only" },
    });
    expect(problem(view.container)?.textContent).toBe(
      "You save new secrets in Bitwarden, but it is read-only. Choose another place here.",
    );
    await press("This chat");
    expect(problem(view.container)).toBeNull();
    await view.unmount();
  });

  test("a refused answer says why and keeps the typed value for a retry", async () => {
    const message = "Example was not saved. What you typed is still here.";
    let refusal: Error | null = new OpenGeniApiError(
      422,
      JSON.stringify({
        error: "secret_save_forbidden",
        message,
        details: { code: "secret_answer_not_saved" },
      }),
    );
    const { view, submitted, type, press } = await renderCard(
      [secretQuestion({ item: "Example" })],
      undefined,
      { refuse: () => refusal },
    );
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(view.container.textContent).toContain(message);
    expect(inputs.get("secret-input-pw")!.clears).toBe(0);
    refusal = null;
    await press("Send answer");
    expect(submitted[1]).toEqual(submitted[0]!);
    expect(submitted[1]).toMatchObject({ secretAnswers: [{ questionId: "pw", value: "k" }] });
    await view.unmount();
  });

  test("an answer the person chose not to send after all keeps the typed value", async () => {
    let sends: false | null = false;
    const { submitted, type, press, view } = await renderCard(
      [secretQuestion({ item: "Example" })],
      undefined,
      { refuse: () => sends },
    );
    await type("secret-input-pw", "k");
    await press("Send answer");
    expect(inputs.get("secret-input-pw")!.clears).toBe(0);
    sends = null;
    await press("Send answer");
    expect(submitted[1]).toMatchObject({ secretAnswers: [{ questionId: "pw", value: "k" }] });
    expect(inputs.get("secret-input-pw")!.clears).toBe(1);
    await view.unmount();
  });

  test("looksLike and pattern are hints only; a mismatch still sends", async () => {
    const { view, submitted, press, type } = await renderCard([
      secretQuestion({ item: "OpenAI", itemType: "api_key", looksLike: "sk-…", pattern: "sk-.+" }),
    ]);
    expect(view.container.textContent).toContain("Looks like sk-…");
    expect(inputs.get("secret-input-pw")!.props.importantForAutofill).toBe("no");
    await type("secret-input-pw", "not-a-key");
    expect(view.container.textContent).toContain("doesn't match the expected format");
    await press("Send answer");
    expect(submitted).toHaveLength(1);
    await view.unmount();
  });

  test("mixed forms step through the questions in order and send ordinary answers as before", async () => {
    const env: HumanInputQuestion = {
      id: "env",
      kind: "single_select",
      prompt: "Environment",
      options: [
        { id: "staging", label: "Staging" },
        { id: "prod", label: "Production" },
      ],
      required: true,
      allowOther: false,
    };
    const { view, submitted, press, type } = await renderCard([
      env,
      secretQuestion({ item: "GitHub" }),
    ]);
    await press("Staging");
    // Several questions are asked one at a time.
    await press("Next");
    await type("secret-input-pw", "pw");
    await press("Send answers");
    expect(submitted).toEqual([
      {
        outcome: "answered",
        answers: [
          { questionId: "env", values: ["staging"] },
          { questionId: "pw", values: [] },
        ],
        secretAnswers: [{ questionId: "pw", value: "pw", saveTo: "user" }],
      },
    ]);
    await view.unmount();
  });
});

describe('"Save this Skill?" on React Native', () => {
  const reference = {
    sourceOperationId: "operation",
    skillId: "skill",
    revisionId: "revision",
    expectedRevisionId: "live",
    expectedScopeVersion: 1,
  };
  const rules = (last: string) =>
    `# Skill\n\n${Array.from({ length: 11 }, (_, index) => `Rule ${index + 1}.`).join("\n")}\n${last}`;
  const skill = (revisionId: string, last: string, description: string): SkillRecord => ({
    id: "skill",
    stableKey: "ui-rules",
    scope: "workspace",
    scopeVersion: 1,
    status: revisionId === "live" ? "active" : "proposed",
    activeRevisionId: "live",
    revisionId,
    title: "ui-rules",
    description,
    contentHash: null,
    source: null,
    activationMode: "workspace_managed",
    pendingRevisionIds: revisionId === "live" ? [] : [revisionId],
    files: [
      {
        path: "SKILL.md",
        content: `---\nname: ui-rules\ndescription: ${description}\n---\n\n${rules(last)}`,
      },
    ],
  });
  const SkillCard = HumanInputCard as unknown as ComponentType<{
    requests: SessionHumanInputRequest[];
    onSubmit: (requestId: string, response: SubmitHumanInputResponseRequest) => Promise<void>;
    loadSkillReview: (ref: typeof reference) => Promise<SkillRecord>;
  }>;
  const question: HumanInputQuestion = {
    id: "skill:revision",
    kind: "single_select",
    label: "Save this Skill?",
    prompt: "Save the exact files below?",
    options: [
      { id: "save", label: "Save" },
      { id: "skip", label: "Don't save" },
    ],
    required: true,
    allowOther: false,
    skillReview: reference,
  };

  test("an update shows what changes against the revision it was proposed against", async () => {
    const reads: string[] = [];
    const view = await renderComponent(
      <SkillCard
        requests={[request([question])]}
        onSubmit={async () => {}}
        loadSkillReview={async (ref) => {
          reads.push(ref.revisionId);
          return ref.revisionId === "live"
            ? skill("live", "Rule 12.", "Old description.")
            : skill("revision", "Rule 12, reworded.", "New description.");
        }}
      />,
    );
    await act(async () => {});
    await act(async () => {});
    const text = view.container.textContent ?? "";
    expect(reads).toEqual(["revision", "live"]);
    expect(text).toContain("Old description.");
    expect(text).toContain("New description.");
    expect(text).toContain("Rule 12, reworded.");
    expect(text).not.toContain("Rule 3.");
    expect(text).toMatch(/Show\s\d+\sunchanged\slines/u);
    await view.unmount();
  });

  test("an update that only changes line endings says so", async () => {
    const view = await renderComponent(
      <SkillCard
        requests={[request([question])]}
        onSubmit={async () => {}}
        loadSkillReview={async (ref) => {
          const live = skill("live", "Rule 12.", "Same description.");
          if (ref.revisionId === "live") return live;
          const proposed = skill("revision", "Rule 12.", "Same description.");
          return {
            ...proposed,
            files: proposed.files.map((file) => ({
              ...file,
              content: file.content.replace(/\n/gu, "\r\n"),
            })),
          };
        }}
      />,
    );
    await act(async () => {});
    await act(async () => {});
    const text = view.container.textContent ?? "";
    expect(text).toContain("Line endings change to CRLF");
    expect(text).toContain("Only the line endings change.");
    await view.unmount();
  });

  test("a revision other than the one asked for is never shown, and Save fails closed", async () => {
    const submitted: SubmitHumanInputResponseRequest[] = [];
    const view = await renderComponent(
      <SkillCard
        requests={[request([question])]}
        onSubmit={async (_id, response) => {
          submitted.push(response);
        }}
        loadSkillReview={async () => skill("newer", "Rule 12.", "Old description.")}
      />,
    );
    await act(async () => {});
    await act(async () => {});
    const text = view.container.textContent ?? "";
    expect(text).toContain("The requested Skill revision could not be verified.");
    expect(text).not.toContain("Rule 12.");
    const press = async (label: string) => {
      const found = [...view.container.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === label,
      );
      if (!found) throw new Error(`no button ${label}`);
      await act(async () => found.click());
    };
    await press("Save");
    await press("Send answer");
    expect(submitted).toEqual([]);
    expect(view.container.textContent).toContain("Load the exact Skill files before saving.");
    // Declining never needs the preview.
    await press("Don't save");
    await press("Send answer");
    expect(submitted).toEqual([
      { outcome: "answered", answers: [{ questionId: "skill:revision", values: ["skip"] }] },
    ]);
    await view.unmount();
  });

  test("a new Skill shows its files as they are, and can be saved once checked", async () => {
    const submitted: SubmitHumanInputResponseRequest[] = [];
    const view = await renderComponent(
      <SkillCard
        requests={[
          request([{ ...question, skillReview: { ...reference, expectedRevisionId: null } }]),
        ]}
        onSubmit={async (_id, response) => {
          submitted.push(response);
        }}
        loadSkillReview={async () => ({
          ...skill("revision", "Rule 12.", "New description."),
          activeRevisionId: null,
        })}
      />,
    );
    await act(async () => {});
    await act(async () => {});
    const text = view.container.textContent ?? "";
    expect(text).toContain("SKILL.md");
    expect(text).toContain("Rule 3.");
    expect(text).not.toContain("+");
    const press = async (label: string) => {
      const found = [...view.container.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === label,
      );
      await act(async () => found!.click());
    };
    await press("Save");
    await press("Send answer");
    expect(submitted).toEqual([
      { outcome: "answered", answers: [{ questionId: "skill:revision", values: ["save"] }] },
    ]);
    await view.unmount();
  });
});
