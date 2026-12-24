import { afterEach, describe, expect, test } from "bun:test";
import { tokenizeSecretText } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import type {
  HumanInputNewSecretsVault,
  HumanInputQuestion,
  HumanInputSecretSpec,
  SessionEvent,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import {
  createOpenGeniText,
  OpenGeniMessagesProvider,
  type OpenGeniMessages,
} from "../src/messages/runtime";

const englishText = createOpenGeniText();
import { act, type ReactNode } from "react";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

// Radix picks its layout-effect implementation at import time: load after the DOM exists.
const { HumanInputForm, MessageTimeline, SecretsUiProvider } = await import("../src");
const { SessionConversation } = await import("../src/components/session-conversation");
const {
  humanizeSecretField,
  resolveSecretSaveTo,
  secretAnswerFromReading,
  secretAutocomplete,
  secretCanGenerate,
  secretFieldLabel,
  secretInputMode,
  secretLabelRepeatsTitle,
  secretPatternMismatch,
  secretSaveToChange,
  secretUsernameLabel,
  secretVaultForTarget,
  secretWebsiteHost,
} = await import("../src/human-input-model");

const SECRET = "hunter2-Correct-Horse";
const GENERATED = "Gen3rated-Strong-Pass!";

const fakeUi = {
  tokenize: tokenizeSecretText,
  generatePassword: () => GENERATED,
};

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

function secretQuestion(
  secret: HumanInputSecretSpec,
  overrides: Partial<HumanInputQuestion> = {},
): HumanInputQuestion {
  return {
    id: "github",
    kind: "secret",
    prompt: "Your GitHub password",
    options: [],
    required: true,
    allowOther: false,
    secret,
    ...overrides,
  };
}

function requestWith(questions: HumanInputQuestion[], allowSkip = false) {
  return { id: "request-secret", questions, allowSkip, expiresAt: null };
}

type FormOptions = {
  provider?: boolean;
  messages?: OpenGeniMessages;
  allowedSaveTo?: Array<"user" | "task" | "workspace">;
  newSecretsVault?: HumanInputNewSecretsVault;
  allowSkip?: boolean;
  onSubmit?: (response: SubmitHumanInputResponseRequest) => void | Promise<void>;
};

async function renderForm(questions: HumanInputQuestion[], options: FormOptions = {}) {
  const submissions: SubmitHumanInputResponseRequest[] = [];
  const form = (
    <HumanInputForm
      request={{
        ...requestWith(questions, options.allowSkip),
        ...(options.newSecretsVault ? { newSecretsVault: options.newSecretsVault } : {}),
      }}
      autoFocus={false}
      allowedSaveTo={options.allowedSaveTo}
      onSubmit={
        options.onSubmit ??
        ((response) => {
          submissions.push(response);
        })
      }
    />
  );
  const node: ReactNode = options.provider ? (
    <SecretsUiProvider value={fakeUi}>{form}</SecretsUiProvider>
  ) : (
    form
  );
  mounted = await renderComponent(
    <OpenGeniMessagesProvider messages={options.messages}>{node}</OpenGeniMessagesProvider>,
  );
  return { container: mounted.container, submissions };
}

function secretAnswersOf(response: SubmitHumanInputResponseRequest | undefined) {
  return response && "secretAnswers" in response ? response.secretAnswers : undefined;
}

function secretInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[name^="secret-"]');
  if (!input) throw new Error("secret input not rendered");
  return input;
}

function usernameInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[name^="ask-"][name$="-ident"]');
  if (!input) throw new Error("username input not rendered");
  return input;
}

/** Every password-manager extension is told to leave the field alone. */
function expectAutofillOptOut(element: HTMLElement) {
  expect(element.getAttribute("data-1p-ignore")).toBe("true");
  expect(element.getAttribute("data-lpignore")).toBe("true");
  expect(element.getAttribute("data-bwignore")).toBe("true");
  expect(element.getAttribute("data-form-type")).toBe("other");
  expect(element.getAttribute("data-protonpass-ignore")).toBe("true");
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button ${text} not rendered`);
  return found;
}

async function typeSecret(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function blur(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

async function submit(container: HTMLElement): Promise<void> {
  // Several questions are asked one at a time: submitting moves on until the last step sends.
  for (let attempt = 0; attempt < 8; attempt++) {
    const form = container.querySelector("form");
    if (!form) return;
    const step = Number(form.dataset.humanInputStep ?? "0");
    const steps = form.querySelectorAll("[data-human-input-question]").length;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    if (step === 0 || step >= steps) return;
  }
}

function typeIntoTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  const key = Object.keys(textarea).find((candidate) => candidate.startsWith("__reactProps$"));
  const props = (textarea as unknown as Record<string, { onChange?: (event: unknown) => void }>)[
    key!
  ];
  props?.onChange?.({ target: textarea });
}

/**
 * Walk everything reachable from the React root (fibers, hook state, props,
 * refs) except DOM nodes, and report whether any string contains `needle`.
 */
function reactTreeContains(container: HTMLElement, needle: string): boolean {
  const rootKey = Object.keys(container).find((key) => key.startsWith("__reactContainer$"));
  if (!rootKey) throw new Error("React root not attached");
  const seen = new Set<object>();
  const stack: unknown[] = [(container as unknown as Record<string, unknown>)[rootKey]];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") {
      if (value.includes(needle)) return true;
      continue;
    }
    if (!value || typeof value !== "object") continue;
    if (value instanceof Node || value === globalThis || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Map || value instanceof Set) {
      for (const entry of value instanceof Map ? value.entries() : value.values()) {
        stack.push(entry);
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      stack.push((value as Record<string, unknown>)[key]);
    }
  }
  return false;
}

function storageContains(needle: string): boolean {
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index) ?? "";
      if (key.includes(needle) || (storage.getItem(key) ?? "").includes(needle)) return true;
    }
  }
  return false;
}

describe("secret ask card: the value stays out of React", () => {
  test("typed value never enters state, props or storage; submit reads the input", async () => {
    const note: HumanInputQuestion = {
      id: "note",
      kind: "text",
      prompt: "Anything else?",
      options: [],
      required: false,
      allowOther: false,
    };
    const { container, submissions } = await renderForm([secretQuestion({ item: "GitHub" }), note]);
    const input = secretInput(container);
    await typeSecret(input, SECRET);
    await act(async () => {
      typeIntoTextarea(container.querySelector("textarea")!, "visible-draft-marker");
    });

    // Positive control: the scanner does find an ordinary controlled draft.
    expect(reactTreeContains(container, "visible-draft-marker")).toBe(true);
    expect(reactTreeContains(container, SECRET)).toBe(false);
    expect(storageContains(SECRET)).toBe(false);

    await submit(container);
    expect(submissions).toEqual([
      {
        outcome: "answered",
        answers: [
          { questionId: "github", values: [] },
          { questionId: "note", values: ["visible-draft-marker"] },
        ],
        secretAnswers: [{ questionId: "github", value: SECRET, saveTo: "user" }],
      },
    ]);
    // Cleared after a successful submit, and still nowhere in React or storage.
    expect(input.value).toBe("");
    expect(reactTreeContains(container, SECRET)).toBe(false);
    expect(storageContains(SECRET)).toBe(false);
  });

  test("a failed submit keeps the value so the person can retry", async () => {
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })], {
      onSubmit: async () => {
        throw new Error("Network down");
      },
    });
    const input = secretInput(container);
    await typeSecret(input, SECRET);
    await submit(container);
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(input.value).toBe(SECRET);
    expect(reactTreeContains(container, SECRET)).toBe(false);
  });

  test("the input is cleared when the card unmounts", async () => {
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })]);
    const input = secretInput(container);
    await typeSecret(input, SECRET);
    expect(input.value).toBe(SECRET);
    const current = mounted!;
    mounted = null;
    await current.unmount();
    expect(input.value).toBe("");
  });

  test("a required empty secret blocks submit with an error; an optional one is omitted", async () => {
    const required = await renderForm([secretQuestion({ item: "GitHub" })]);
    await submit(required.container);
    expect(required.submissions).toEqual([]);
    expect(required.container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(secretInput(required.container).getAttribute("aria-invalid")).toBe("true");
    // Typing clears the stale error.
    await typeSecret(secretInput(required.container), "x");
    expect(secretInput(required.container).getAttribute("aria-invalid")).toBe("false");
    const first = mounted!;
    mounted = null;
    await first.unmount();

    const optional = await renderForm([secretQuestion({ item: "GitHub" }, { required: false })]);
    await submit(optional.container);
    expect(optional.submissions).toEqual([{ outcome: "answered", answers: [] }]);
  });
});

describe("secret ask card: browser and password-manager attributes", () => {
  const cases: Array<{
    name: string;
    spec: HumanInputSecretSpec;
    autocomplete: string;
    inputMode: string | null;
    type: string;
    label: string;
    generate: boolean;
  }> = [
    {
      name: "plain password: never offers a stored password (the card is the host's page)",
      spec: { item: "GitHub" },
      autocomplete: "new-password",
      inputMode: null,
      type: "password",
      label: "Password",
      generate: false,
    },
    {
      name: "generated password",
      spec: { item: "GitHub", allowGenerate: true },
      autocomplete: "new-password",
      inputMode: null,
      type: "password",
      label: "Password",
      generate: true,
    },
    {
      name: "generate spec without allowGenerate",
      spec: { item: "GitHub", generate: { length: 32 } },
      autocomplete: "new-password",
      inputMode: null,
      type: "password",
      label: "Password",
      generate: true,
    },
    {
      name: "explicit off wins",
      spec: { item: "GitHub", allowGenerate: true, autocomplete: "off" },
      autocomplete: "off",
      inputMode: null,
      type: "password",
      label: "Password",
      generate: true,
    },
    {
      name: "an explicit current-password is still never filled",
      spec: { item: "GitHub", autocomplete: "current-password" },
      autocomplete: "new-password",
      inputMode: null,
      type: "password",
      label: "Password",
      generate: false,
    },
    {
      name: "one-time code",
      spec: { item: "GitHub", fieldKind: "totp", allowGenerate: true },
      autocomplete: "one-time-code",
      inputMode: "numeric",
      type: "password",
      label: "One-time code",
      generate: false,
    },
    {
      name: "API key",
      spec: { item: "OpenAI", itemType: "api_key", looksLike: "sk-…" },
      autocomplete: "new-password",
      inputMode: null,
      type: "password",
      label: "API key",
      generate: false,
    },
    {
      name: "plain text field",
      spec: { item: "Server", field: "host_name", fieldKind: "text" },
      autocomplete: "off",
      inputMode: null,
      type: "text",
      // A field named like code reads as words.
      label: "Host name",
      generate: false,
    },
  ];

  for (const variant of cases) {
    test(variant.name, async () => {
      const { container } = await renderForm([secretQuestion(variant.spec)]);
      const input = secretInput(container);
      expect(input.getAttribute("autocomplete")).toBe(variant.autocomplete);
      expect(input.getAttribute("inputmode")).toBe(variant.inputMode);
      expect(input.type).toBe(variant.type);
      expect(input.name).toBe("secret-github");
      expect(input.hasAttribute("value")).toBe(false);
      expectAutofillOptOut(input);
      const label = container.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`);
      expect(label?.textContent).toBe(variant.label);
      const hasGenerate = [...container.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Generate",
      );
      expect(hasGenerate).toBe(variant.generate);
      // Concealed fields get the show/hide toggle; plain text does not.
      const toggle = container.querySelector("button[aria-pressed]");
      expect(Boolean(toggle)).toBe(variant.type === "password");
    });
  }

  test("the model agrees with the rendered attributes", () => {
    expect(secretAutocomplete({ item: "a" })).toBe("new-password");
    expect(
      secretAutocomplete({ item: "a", autocomplete: "current-password", allowGenerate: true }),
    ).toBe("new-password");
    expect(secretAutocomplete({ item: "a", itemType: "card" })).toBe("off");
    expect(secretAutocomplete({ item: "a", autocomplete: "one-time-code" })).toBe("one-time-code");
    expect(secretAutocomplete({ item: "a", fieldKind: "totp" })).toBe("one-time-code");
    expect(secretInputMode({ item: "a", fieldKind: "totp" })).toBe("numeric");
    expect(secretInputMode({ item: "a", autocomplete: "one-time-code" })).toBe("numeric");
    expect(secretCanGenerate({ item: "a", fieldKind: "totp", allowGenerate: true })).toBe(false);
    expect(secretFieldLabel(englishText, { item: "a", field: "client-secret" })).toBe(
      "Client secret",
    );
    expect(secretFieldLabel(englishText, { item: "a", itemType: "note" })).toBe("Note");
  });

  test("common field names use messages and custom names read as words", () => {
    const text = createOpenGeniText({
      messages: {
        "humanInputModel.username": "Brukernavn",
        "humanInputModel.apiKey": "API-nøkkel",
        "humanInputModel.oneTimeCode": "Engangskode",
        "humanInputModel.clientSecret": "Klienthemmelighet",
      },
    });
    for (const [field, label] of [
      ["username", "Brukernavn"],
      ["API_key", "API-nøkkel"],
      ["otp", "Engangskode"],
      ["one-time code", "Engangskode"],
      ["client-secret", "Klienthemmelighet"],
      ["regional_signing_key", "Regional signing key"],
      ["access_key_id", "Access key ID"],
      ["awsSessionToken", "AWS session token"],
      ["Signing key for EU", "Signing key for EU"],
    ] as const) {
      expect(secretFieldLabel(text, { item: "Example", field })).toBe(label);
    }
    expect(humanizeSecretField("ssh-key")).toBe("SSH key");
    expect(humanizeSecretField("pin")).toBe("pin");
    // Names of Object's prototype members are plain words, not lookups.
    expect(humanizeSecretField("constructor_id")).toBe("Constructor ID");
    expect(humanizeSecretField("api_constructor")).toBe("API constructor");
    expect(humanizeSecretField("toString_key")).toBe("To string key");
    expect(secretLabelRepeatsTitle("Access key ID", "AWS **access key ID**")).toBe(true);
    expect(secretLabelRepeatsTitle("Password", "Your GitHub password")).toBe(true);
    expect(secretLabelRepeatsTitle("One-time code", "The 6-digit code from your app")).toBe(false);
    expect(secretLabelRepeatsTitle("Key", "Your OpenAI API keyring")).toBe(false);
    expect(secretUsernameLabel(text, "Account name on this device")).toBe(
      "Account name on this device",
    );
  });

  test("renders translated labels and submits the same username and password values", async () => {
    const spec = {
      item: "GitHub",
      field: "password",
      username: { prompt: "Username", value: "octocat" },
    };
    const { container, submissions } = await renderForm([secretQuestion(spec)], {
      messages: {
        "humanInputModel.username": "Brukernavn",
        "humanInputModel.password": "Passord",
      },
    });
    const username = usernameInput(container);
    const password = secretInput(container);
    expect(container.querySelector(`label[for="${username.id}"]`)?.textContent).toBe("Brukernavn");
    expect(container.querySelector(`label[for="${password.id}"]`)?.textContent).toBe("Passord");
    await typeSecret(password, SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", username: "octocat", value: SECRET, saveTo: "user" },
    ]);
    expect(spec.field).toBe("password");
  });

  test("username comes first and prefilled, but never asks for the host's saved login", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({
        item: "GitHub",
        username: { prompt: "Username", value: "octocat" },
      }),
    ]);
    const username = usernameInput(container);
    const password = secretInput(container);
    expect(username.getAttribute("autocomplete")).toBe("off");
    expect(username.name).not.toMatch(/user|email|login/iu);
    expect(username.id).not.toMatch(/user|email|login/iu);
    expectAutofillOptOut(username);
    expect(username.value).toBe("octocat");
    expect(username.form).toBe(password.form);
    expect(username.form).not.toBeNull();
    expect(
      username.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(container.querySelector(`label[for="${username.id}"]`)?.textContent).toBe("Username");

    await typeSecret(password, SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: SECRET, username: "octocat", saveTo: "user" },
    ]);
  });

  test("show/hide toggles the input type and aria-pressed", async () => {
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })]);
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show");
    expect(toggle.className).toContain("w-9");
    expect(toggle.className).toContain("pointer-coarse:w-11");
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Hide");
    expect(secretInput(container).type).toBe("text");
  });
});

describe("secret ask card: Generate", () => {
  test("with a client generator: fills the input, reveals it and submits the value", async () => {
    const { container, submissions } = await renderForm(
      [secretQuestion({ item: "GitHub", allowGenerate: true })],
      { provider: true },
    );
    await click(button(container, "Generate"));
    const input = secretInput(container);
    expect(input.value).toBe(GENERATED);
    expect(input.type).toBe("text");
    expect(container.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(reactTreeContains(container, GENERATED)).toBe(false);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: GENERATED, saveTo: "user" },
    ]);
    expect(input.value).toBe("");
  });

  test("without a client generator: the server generates, with Undo", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({ item: "GitHub", generate: { length: 32, symbols: false } }),
    ]);
    await click(button(container, "Generate"));
    expect(container.querySelector('input[name^="secret-"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "A strong password will be generated",
    );
    await click(button(container, "Undo"));
    expect(secretInput(container)).toBeTruthy();
    await click(button(container, "Generate"));
    await submit(container);
    expect(submissions).toEqual([
      {
        outcome: "answered",
        answers: [{ questionId: "github", values: [] }],
        secretAnswers: [
          { questionId: "github", generate: { length: 32, symbols: false }, saveTo: "user" },
        ],
      },
    ]);
  });

  test("server generation defaults to an empty spec", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({ item: "GitHub", allowGenerate: true }),
    ]);
    await click(button(container, "Generate"));
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", generate: {}, saveTo: "user" },
    ]);
  });
});

describe("secret ask card: hints and soft pattern warning", () => {
  test("names the site the login is for, from the question's website", async () => {
    const { container } = await renderForm([
      secretQuestion({
        item: "Example",
        website: "https://www.example.com/en/login?next=/",
        username: { prompt: "Username" },
      }),
    ]);
    const site = container.querySelector<HTMLElement>("[data-secret-site]");
    expect(site?.textContent).toBe("Your login for example.com");
    // The site line precedes the fields and describes them.
    expect(site!.compareDocumentPosition(usernameInput(container)) & 4).toBeTruthy();
    expect(usernameInput(container).getAttribute("aria-describedby")).toBe(site!.id);
    expect(secretInput(container).getAttribute("aria-describedby")).toContain(site!.id);
  });

  test("a key for a site reads 'For <site>'; no usable website shows no line", async () => {
    const key = await renderForm([
      secretQuestion({ item: "Example API", itemType: "api_key", website: "api.example.com" }),
    ]);
    expect(key.container.querySelector("[data-secret-site]")?.textContent).toBe(
      "For api.example.com",
    );
    await mounted!.unmount();
    mounted = null;
    const none = await renderForm([secretQuestion({ item: "Example", website: "not a site" })]);
    expect(none.container.querySelector("[data-secret-site]")).toBeNull();
  });

  test("secretWebsiteHost", () => {
    expect(secretWebsiteHost({ website: "https://www.example.com/login" })).toBe("example.com");
    expect(secretWebsiteHost({ website: "my.example.co.uk" })).toBe("my.example.co.uk");
    expect(secretWebsiteHost({ website: "http://localhost:3000" })).toBe("localhost");
    expect(secretWebsiteHost({ website: "javascript:alert(1)" })).toBeNull();
    expect(secretWebsiteHost({ website: "ftp://files.example.com" })).toBeNull();
    expect(secretWebsiteHost({ website: "  " })).toBeNull();
    expect(secretWebsiteHost({})).toBeNull();
  });

  test("looksLike is a hint and a pattern mismatch never blocks submit", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({
        item: "OpenAI",
        itemType: "api_key",
        looksLike: "sk-…",
        pattern: "^sk-[A-Za-z0-9]+$",
      }),
    ]);
    // The hint is the placeholder, not a line of its own.
    expect(secretInput(container).placeholder).toBe("Looks like sk-…");
    expect(container.textContent).not.toContain("Looks like");
    const input = secretInput(container);
    await typeSecret(input, "not-a-key");
    // The warning waits for blur, so it never flickers while typing.
    expect(container.textContent).not.toContain("doesn't look like");
    await blur(input);
    expect(container.textContent).toContain("This doesn't look like sk-…. You can still send it.");
    expect(input.getAttribute("aria-invalid")).toBe("false");
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: "not-a-key", saveTo: "user" },
    ]);
  });

  test("a matching value shows no warning", async () => {
    const { container } = await renderForm([
      secretQuestion({ item: "OpenAI", pattern: "^sk-", looksLike: "sk-…" }),
    ]);
    const input = secretInput(container);
    await typeSecret(input, "sk-abc");
    await blur(input);
    expect(container.textContent).not.toContain("doesn't look like");
  });

  test("pattern check is unanchored and ignores invalid expressions", () => {
    expect(secretPatternMismatch("sk-", "xx sk-1")).toBe(false);
    expect(secretPatternMismatch("^sk-", "xx")).toBe(true);
    expect(secretPatternMismatch("([", "anything")).toBe(false);
    expect(secretPatternMismatch(undefined, "anything")).toBe(false);
    expect(secretPatternMismatch("^sk-", "")).toBe(false);
  });
});

describe("secret ask card: Save to", () => {
  const TARGETS: Record<string, string> = {
    "Only me": "user",
    "This chat": "task",
    Workspace: "workspace",
  };
  /** Save to is one segmented control: a group of radio buttons, not form inputs. */
  function options(container: HTMLElement): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>("[data-secret-save-to] [role=radio]")];
  }
  function targets(container: HTMLElement): string[] {
    return options(container).map((option) => TARGETS[option.textContent?.trim() ?? ""] ?? "?");
  }
  function checkedTarget(container: HTMLElement): string | undefined {
    const checked = options(container).find(
      (option) => option.getAttribute("aria-checked") === "true",
    );
    return checked ? TARGETS[checked.textContent?.trim() ?? ""] : undefined;
  }
  function description(container: HTMLElement): string {
    return container.querySelector("[data-secret-save-to-description]")?.textContent?.trim() ?? "";
  }
  async function choose(container: HTMLElement, target: string) {
    const option = options(container).find(
      (candidate) => TARGETS[candidate.textContent?.trim() ?? ""] === target,
    )!;
    await act(async () => {
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      option.click();
    });
  }

  test("defaults to Only me with all three choices; the chosen one says who can use it", async () => {
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })]);
    expect(container.querySelector("select")).toBeNull();
    // No extra form inputs a password manager could mistake for login fields.
    expect(container.querySelectorAll("input")).toHaveLength(1);
    expect(checkedTarget(container)).toBe("user");
    expect(targets(container)).toEqual(["user", "task", "workspace"]);
    const group = container.querySelector<HTMLElement>("[data-secret-save-to]")!;
    expect(group.getAttribute("role")).toBe("radiogroup");
    const name = container.querySelector(`#${CSS.escape(group.getAttribute("aria-labelledby")!)}`);
    expect(name?.textContent).toBe("Save to");
    expect(description(container)).toBe(
      "Suggested · Your private vault. Your agents can reuse it in other chats.",
    );
    const describedBy = group.getAttribute("aria-describedby")!;
    expect(container.querySelector(`#${CSS.escape(describedBy)}`)?.textContent).toBe(
      description(container),
    );
    await choose(container, "task");
    expect(checkedTarget(container)).toBe("task");
    expect(description(container)).toBe("Only this chat and the agents it starts can use it.");
    await choose(container, "workspace");
    expect(description(container)).toBe("Everyone in this workspace and their agents can use it.");
  });

  test("preselects the agent's target, marks it, and keeps the named vault to that target", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({ item: "Deploy key", saveTo: "task", vault: "Release" }),
    ]);
    expect(checkedTarget(container)).toBe("task");
    expect(container.querySelectorAll("[data-secret-save-to-requested]")).toHaveLength(1);
    // One quiet line: suggested, who can use it, and the named vault.
    expect(description(container)).toBe(
      "Suggested · Only this chat and the agents it starts can use it. Saves to the Release vault.",
    );
    expect(container.querySelector("[data-secret-save-to-changed]")).toBeNull();
    await choose(container, "workspace");
    expect(checkedTarget(container)).toBe("workspace");
    expect(container.textContent).not.toContain("Saves to the Release vault");
    expect(container.querySelector("[data-secret-save-to-requested]")).toBeNull();
    const note = container.querySelector('[data-secret-save-to-changed="chosen"]');
    expect(note?.textContent).toBe(
      "The agent suggested this chat. This will be saved to this workspace instead.",
    );
    expect(
      container.querySelector("[data-secret-save-to]")?.getAttribute("aria-describedby"),
    ).toContain(note!.id);
    await choose(container, "task");
    expect(container.querySelector("[data-secret-save-to-changed]")).toBeNull();
    await choose(container, "workspace");
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: SECRET, saveTo: "workspace" },
    ]);
  });

  test("the answer saves exactly where the agent asked unless the person picks another", async () => {
    const { container, submissions } = await renderForm([
      secretQuestion({
        item: "Example",
        saveTo: "task",
        username: { prompt: "Username" },
        website: "https://www.example.com/login",
      }),
    ]);
    // Typing, revealing and filling the username leave Save to alone.
    await act(async () => {
      usernameInput(container).value = "someone";
      usernameInput(container).dispatchEvent(new Event("input", { bubbles: true }));
    });
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: SECRET, username: "someone", saveTo: "task" },
    ]);
  });

  test("a disallowed target downgrades to the most private allowed one, with a note", async () => {
    const { container, submissions } = await renderForm(
      [secretQuestion({ item: "Shared token", saveTo: "workspace" })],
      { allowedSaveTo: ["user", "task"] },
    );
    expect(checkedTarget(container)).toBe("user");
    expect(targets(container)).toEqual(["user", "task"]);
    expect(container.querySelector("[data-secret-save-to-requested]")).toBeNull();
    expect(
      container.querySelector('[data-secret-save-to-changed="unavailable"]')?.textContent,
    ).toBe("You can't save to this workspace, so it will be saved to Only me.");
    // The note follows the person's pick, not only the first fallback.
    await choose(container, "task");
    expect(container.textContent).toContain(
      "You can't save to this workspace, so it will be saved to this chat.",
    );
    await choose(container, "user");
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])?.[0]?.saveTo).toBe("user");
  });

  test("a single allowed target is a plain line, and says when it isn't the agent's", async () => {
    const { container, submissions } = await renderForm(
      [secretQuestion({ item: "Example", saveTo: "user" })],
      { allowedSaveTo: ["workspace"] },
    );
    expect(options(container)).toHaveLength(0);
    expect(description(container)).toBe(
      "Save to: Workspace · Everyone in this workspace and their agents can use it.",
    );
    expect(
      container.querySelector('[data-secret-save-to-changed="unavailable"]')?.textContent,
    ).toBe("You can't save to Only me, so it will be saved to this workspace.");
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])?.[0]?.saveTo).toBe("workspace");
  });

  test("Only me names the connected vault the person chose for new secrets", async () => {
    const { container, submissions } = await renderForm(
      [secretQuestion({ item: "GitHub", vault: "Agent's idea" })],
      { newSecretsVault: { name: "Bitwarden", questionIds: ["github"], problem: null } },
    );
    expect(description(container)).toBe(
      "Suggested · Your Bitwarden vault. Your agents can reuse it in other chats.",
    );
    expect(container.querySelector("[data-secret-new-vault-problem]")).toBeNull();
    await choose(container, "task");
    expect(description(container)).toBe("Only this chat and the agents it starts can use it.");
    await choose(container, "user");
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "github", value: SECRET, saveTo: "user" },
    ]);
  });

  test("an item Private already has is still said to go there", async () => {
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })], {
      newSecretsVault: { name: "Bitwarden", questionIds: [], problem: "read_only" },
    });
    expect(description(container)).toContain("Your private vault.");
    expect(container.querySelector("[data-secret-new-vault-problem]")).toBeNull();
  });

  test.each([
    [
      "needs_sign_in",
      "You save new secrets in Bitwarden, but it needs to be connected again. Reconnect it, or choose another place here.",
    ],
    [
      "not_available_here",
      "You save new secrets in Bitwarden, but it isn't available in this workspace. Add this workspace on the vault's page, or choose another place here.",
    ],
    [
      "not_in_chat_list",
      "You save new secrets in Bitwarden, but this chat's own list of vaults leaves it out. Choose another place here.",
    ],
    [
      "read_only",
      "You save new secrets in Bitwarden, but it is read-only. Choose another place here.",
    ],
  ] as const)(
    "says before typing why the chosen vault can't be used: %s",
    async (problem, text) => {
      const { container } = await renderForm([secretQuestion({ item: "GitHub" })], {
        newSecretsVault: { name: "Bitwarden", questionIds: ["github"], problem },
      });
      const note = container.querySelector<HTMLElement>("[data-secret-new-vault-problem]")!;
      expect(note.textContent).toBe(text);
      expect(secretInput(container).getAttribute("aria-describedby")?.split(" ")).toContain(
        note.id,
      );
      await choose(container, "task");
      expect(container.querySelector("[data-secret-new-vault-problem]")).toBeNull();
    },
  );

  test("a refused answer shows the server's reason and keeps what was typed", async () => {
    const message = "GitHub was not saved. What you typed is still here.";
    const { container } = await renderForm([secretQuestion({ item: "GitHub" })], {
      onSubmit: async () => {
        throw new OpenGeniApiError(
          422,
          JSON.stringify({
            error: "secret_save_forbidden",
            message,
            details: { code: "secret_answer_not_saved" },
          }),
        );
      },
    });
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(secretInput(container).value).toBe(SECRET);
  });

  test("Save to is disabled while the answer is sending", async () => {
    let release: () => void = () => {};
    const { container } = await renderForm([secretQuestion({ item: "GitHub", saveTo: "task" })], {
      onSubmit: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    await typeSecret(secretInput(container), SECRET);
    await submit(container);
    // Inside the disabled fieldset, the buttons can't change the target mid-send.
    expect(container.querySelector("fieldset")?.disabled).toBe(true);
    expect(options(container).every((option) => option.disabled)).toBe(true);
    await choose(container, "workspace");
    expect(checkedTarget(container)).toBe("task");
    await act(async () => {
      release();
    });
  });

  test("resolveSecretSaveTo and secretVaultForTarget", () => {
    expect(resolveSecretSaveTo({ item: "a" })).toEqual({
      requested: "user",
      initial: "user",
      downgraded: false,
      options: ["user", "task", "workspace"],
    });
    expect(resolveSecretSaveTo({ item: "a", saveTo: "workspace" }, ["task"])).toEqual({
      requested: "workspace",
      initial: "task",
      downgraded: true,
      options: ["task"],
    });
    expect(resolveSecretSaveTo({ item: "a", saveTo: "task" }, [])).toMatchObject({
      initial: "task",
      downgraded: false,
    });
    const asked = resolveSecretSaveTo({ item: "a", saveTo: "user" });
    expect(secretSaveToChange(asked, "user")).toBeNull();
    expect(secretSaveToChange(asked, "workspace")).toEqual({
      requested: "user",
      actual: "workspace",
      reason: "chosen",
    });
    const unavailable = resolveSecretSaveTo({ item: "a", saveTo: "user" }, ["task", "workspace"]);
    expect(secretSaveToChange(unavailable, "task")).toMatchObject({ reason: "unavailable" });
    expect(secretVaultForTarget({ item: "a", vault: "Ops" }, "user")).toBe("Ops");
    expect(secretVaultForTarget({ item: "a", vault: "Ops" }, "task")).toBeNull();
  });

  test("secretAnswerFromReading builds the write-only answer", () => {
    const question = secretQuestion({ item: "GitHub" });
    expect(
      secretAnswerFromReading(englishText, question, {
        value: SECRET,
        generate: null,
        username: "  octo  ",
        saveTo: "task",
      }),
    ).toEqual({
      answer: { questionId: "github", values: [] },
      secretAnswer: { questionId: "github", value: SECRET, username: "octo", saveTo: "task" },
    });
    expect(
      secretAnswerFromReading(englishText, question, {
        value: null,
        generate: null,
        username: null,
        saveTo: "user",
      }),
    ).toEqual({ error: "This question is required." });
  });
});

describe("secret ask card: compact layout", () => {
  const AWS: HumanInputSecretSpec = {
    item: "AWS",
    itemType: "api_key",
    website: "https://console.aws.amazon.com",
    looksLike: "AKIA…",
    saveTo: "workspace",
    vault: "cloud-auth",
  };
  const LONG_PROMPT =
    "The pilot test needs a working AWS access key. The saved one is rejected as invalid. Add a key for a test account with rights to EC2, VPC, IAM, S3 and Secrets Manager. Enter the access key ID here.";
  const questions = [
    secretQuestion(
      { ...AWS, field: "access_key_id" },
      {
        id: "access_key_id",
        label: "AWS access key ID",
        prompt: LONG_PROMPT,
        helpText: "Saved to the workspace vault.",
      },
    ),
    secretQuestion(
      { ...AWS, field: "secret_access_key", looksLike: null },
      { id: "secret_access_key", label: "AWS secret access key", prompt: "The matching secret." },
    ),
  ];

  test("the prompt and help text are one clamped paragraph under the title, with the site and step beside", async () => {
    const { container } = await renderForm(questions, { allowSkip: true });
    const header = container.querySelector("header")!;
    expect(header.querySelector("h2")?.textContent).toBe("AWS access key ID");
    const clamped = header.querySelector<HTMLElement>("[data-og-clamped]")!;
    expect(clamped.textContent).toBe(`${LONG_PROMPT} Saved to the workspace vault.`);
    expect(clamped.getAttribute("data-og-clamped")).toBe("2");
    // Each part keeps its own element, so the prompt can be found on its own.
    expect(clamped.querySelector('[data-human-input-description-part="prompt"]')?.textContent).toBe(
      LONG_PROMPT,
    );
    // The help text is said once, not again in the body.
    expect(container.textContent?.split("Saved to the workspace vault.").length).toBe(2);
    const site = header.querySelector<HTMLElement>("[data-secret-site]")!;
    expect(site.parentElement?.textContent?.replace(/\s/gu, " ")).toBe(
      "For console.aws.amazon.com · Question 1 of 2",
    );
    // The input is described by the site in the heading.
    expect(secretInput(container).getAttribute("aria-describedby")).toContain(site.id);
    // The label only repeats the title: kept for assistive tech, hidden on screen.
    const label = container.querySelector<HTMLLabelElement>(
      `label[for="${secretInput(container).id}"]`,
    )!;
    expect(label.textContent).toBe("Access key ID");
    expect(label.className).toBe("sr-only");
    expect(secretInput(container).placeholder).toBe("Looks like AKIA…");
  });

  test("more opens the whole prompt and less closes it", async () => {
    // Clamped text reports more content than it shows.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-og-clamped") ? 120 : 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 40,
    });
    try {
      const { container } = await renderForm(questions);
      const header = container.querySelector("header")!;
      const more = header.querySelector<HTMLButtonElement>("[data-og-clamp-toggle]")!;
      expect(more.textContent).toBe("more");
      expect(more.getAttribute("aria-expanded")).toBe("false");
      // Over the end of the last line, not on a line of its own.
      expect(more.closest("[data-og-clamped]")).toBeNull();
      await click(more);
      expect(header.querySelector("[data-og-clamped]")).toBeNull();
      const less = header.querySelector<HTMLButtonElement>("[data-og-clamp-toggle]")!;
      expect(less.textContent).toBe("less");
      expect(less.getAttribute("aria-expanded")).toBe("true");
      // The toggle moves to the end of the text; focus moves with it.
      expect(document.activeElement).toBe(less);
      await click(less);
      expect(header.querySelector("[data-og-clamped]")).not.toBeNull();
      expect(document.activeElement).toBe(header.querySelector("[data-og-clamp-toggle]"));
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  test("two keys step through with Next and Back, keep both values and save both to the agent's target", async () => {
    const { container, submissions } = await renderForm(questions, { allowSkip: true });
    const [first, second] = [
      ...container.querySelectorAll<HTMLInputElement>('input[name^="secret-"]'),
    ];
    expect(container.querySelector("form")?.dataset.humanInputStep).toBe("1");
    await typeSecret(first!, "AKIAEXAMPLE");
    await click(button(container, "Next"));
    expect(container.querySelector("form")?.dataset.humanInputStep).toBe("2");
    // Back returns to the first key with its value kept.
    expect(container.querySelector("header h2")?.textContent).toBe("AWS secret access key");
    expect(container.querySelector("header")?.textContent?.replace(/\s/gu, " ")).toContain(
      "Question 2 of 2",
    );
    await click(button(container, "Back"));
    expect(container.querySelector("form")?.dataset.humanInputStep).toBe("1");
    expect(first!.value).toBe("AKIAEXAMPLE");
    await click(button(container, "Next"));
    await typeSecret(second!, SECRET);
    await submit(container);
    expect(secretAnswersOf(submissions[0])).toEqual([
      { questionId: "access_key_id", value: "AKIAEXAMPLE", saveTo: "workspace" },
      { questionId: "secret_access_key", value: SECRET, saveTo: "workspace" },
    ]);
  });

  test("Skip settles the request without any secret", async () => {
    const { container, submissions } = await renderForm(questions, { allowSkip: true });
    await typeSecret(secretInput(container), "AKIAEXAMPLE");
    await click(button(container, "Skip"));
    expect(submissions).toEqual([{ outcome: "skipped" }]);
  });

  test("a username beside the value keeps the value's label visible", async () => {
    const { container } = await renderForm([
      secretQuestion(
        { item: "GitHub", username: { prompt: "Username" } },
        { label: "GitHub password" },
      ),
    ]);
    const label = container.querySelector<HTMLLabelElement>(
      `label[for="${secretInput(container).id}"]`,
    )!;
    expect(label.textContent).toBe("Password");
    expect(label.className).not.toContain("sr-only");
  });

  test("a host-provided description keeps the question's help text in the body", async () => {
    mounted = await renderComponent(
      <HumanInputForm
        request={requestWith([questions[0]!])}
        description="Your admin asked for this key."
        autoFocus={false}
        onSubmit={() => {}}
      />,
    );
    const header = mounted.container.querySelector("header")!;
    expect(header.textContent).toContain("Your admin asked for this key.");
    expect(header.textContent).not.toContain("Saved to the workspace vault.");
    const help = [...mounted.container.querySelectorAll("p")].find(
      (node) => node.textContent === "Saved to the workspace vault.",
    )!;
    expect(help).toBeDefined();
    expect(secretInput(mounted.container).getAttribute("aria-describedby")).toContain(help.id);
  });

  test("tabbing to a link past the cut opens the prompt instead of scrolling it", async () => {
    const linked = secretQuestion(
      { ...AWS, field: "access_key_id" },
      {
        id: "access_key_id",
        label: "AWS access key ID",
        prompt: `${LONG_PROMPT} Create one at https://console.aws.amazon.com/iam.`,
      },
    );
    const { container } = await renderForm([linked]);
    const clamped = container.querySelector<HTMLElement>("header [data-og-clamped]")!;
    const link = clamped.querySelector("a")!;
    // The link sits below the clamped box.
    clamped.getBoundingClientRect = () => ({ bottom: 40 }) as DOMRect;
    link.getBoundingClientRect = () => ({ bottom: 120 }) as DOMRect;
    await act(async () => {
      link.focus();
    });
    expect(container.querySelector("header [data-og-clamped]")).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  test("tabbing to a link under the inline more opens the prompt", async () => {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-og-clamped") ? 120 : 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 40,
    });
    try {
      const linked = secretQuestion(
        { ...AWS, field: "access_key_id" },
        {
          id: "access_key_id",
          label: "AWS access key ID",
          prompt: `${LONG_PROMPT} Create one at https://console.aws.amazon.com/iam.`,
        },
      );
      const { container } = await renderForm([linked]);
      const clamped = container.querySelector<HTMLElement>("header [data-og-clamped]")!;
      const link = clamped.querySelector("a")!;
      const cover = container.querySelector("header [data-og-clamp-toggle]")!.parentElement!;
      // On the last visible line, under the "more" overlay.
      const rect = (left: number, right: number, top: number, bottom: number) =>
        ({ left, right, top, bottom }) as DOMRect;
      clamped.getBoundingClientRect = () => rect(0, 400, 0, 40);
      cover.getBoundingClientRect = () => rect(340, 400, 20, 40);
      link.getBoundingClientRect = () => rect(300, 380, 20, 40);
      await act(async () => {
        link.focus();
      });
      expect(container.querySelector("header [data-og-clamped]")).toBeNull();
      expect(document.activeElement).toBe(link);
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });
});

describe("secret ask card: answered history", () => {
  let sequence = 0;
  function event(type: string, payload: unknown): SessionEvent {
    sequence += 1;
    return {
      id: `secret-evt-${sequence}`,
      workspaceId: "ws-1",
      sessionId: "session-1",
      sequence,
      type,
      payload,
      occurredAt: new Date(1718000000000 + sequence * 1000).toISOString(),
      turnId: "turn-1",
    };
  }

  test("an answered secret shows the localized vault but preserves the original reference", async () => {
    sequence = 0;
    mounted = await renderComponent(
      <OpenGeniMessagesProvider messages={{ "humanInputModel.privateVaultName": "Privat" }}>
        <MessageTimeline
          events={[
            event("session.humanInput.requested", {
              request: {
                id: "request-1",
                questions: [
                  {
                    id: "github",
                    kind: "secret",
                    label: "GitHub password",
                    prompt: "Your GitHub password",
                    options: [],
                    required: true,
                    secret: { item: "GitHub", username: { prompt: "Username" } },
                  },
                ],
              },
            }),
            event("user.humanInputResponse", {
              requestId: "request-1",
              response: {
                outcome: "answered",
                answers: [
                  {
                    questionId: "github",
                    values: [],
                    secret: {
                      reference: "{{secret:Private/GitHub/password}}",
                      username: "octocat",
                      vaultName: "Private",
                      itemName: "GitHub",
                      saveTo: "user",
                    },
                  },
                ],
              },
            }),
            event("turn.completed", {}),
          ]}
        />
      </OpenGeniMessagesProvider>,
    );
    await flush();
    const chip = mounted.container.querySelector<HTMLElement>("[data-og-secret-answer]");
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain("Saved to Privat › GitHub");
    expect(chip!.textContent).toContain("octocat");
    expect(chip!.getAttribute("title")).toBe("{{secret:Private/GitHub/password}}");
    expect(chip!.tagName).toBe("SPAN");
  });

  test("a malformed secret result falls back to the ordinary answer", async () => {
    sequence = 0;
    mounted = await renderComponent(
      <MessageTimeline
        events={[
          event("user.humanInputResponse", {
            requestId: "request-2",
            response: {
              outcome: "answered",
              answers: [{ questionId: "github", values: [], secret: { reference: 42 } }],
            },
          }),
          event("turn.completed", {}),
        ]}
      />,
    );
    await flush();
    expect(mounted.container.querySelector("[data-og-secret-answer]")).toBeNull();
  });
});

describe("secret ask card in SessionConversation", () => {
  test("uses the server's task-only choices and keeps the answer on a failed send", async () => {
    const sent: SubmitHumanInputResponseRequest[] = [];
    let failNext = true;
    const client = fakeClient({
      getSession: async () => ({ id: SESSION_ID, status: "running" }) as never,
      getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
      listEvents: async () => [],
      streamEvents: async function* () {},
      listHumanInputRequests: async () => [
        {
          id: "request-live",
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          turnId: "turn-1",
          turnGeneration: 1,
          creationAttemptId: "attempt-1",
          toolCallId: "call-1",
          status: "pending",
          questions: [secretQuestion({ item: "GitHub", saveTo: "workspace" })],
          secretSaveTargets: ["task"],
          allowSkip: false,
          response: null,
          respondedBy: null,
          respondedAt: null,
          expiresAt: null,
          createdAt: "2026-10-12T10:00:00.000Z",
          updatedAt: "2026-10-12T10:00:00.000Z",
        },
      ],
      submitHumanInputResponse: async (_workspace, _session, _request, response) => {
        sent.push(response);
        if (failNext) {
          failNext = false;
          throw new Error("Network down");
        }
        return {
          id: "response-event",
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          sequence: 9,
          type: "user.humanInputResponse",
          payload: {},
          occurredAt: "2026-10-12T10:00:01.000Z",
          turnId: "turn-1",
        } as SessionEvent;
      },
    });
    mounted = await renderComponent(
      <SessionConversation
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        modelPicker={false}
        humanInputProps={{ allowedSaveTo: ["user", "task", "workspace"] }}
      />,
    );
    const deadline = Date.now() + 3_000;
    while (!mounted.container.querySelector('input[name^="secret-"]')) {
      if (Date.now() > deadline) throw new Error("secret card did not render");
      await flush(10);
    }
    const input = secretInput(mounted.container);
    expect(input.form!.querySelector("select")).toBeNull();
    expect(input.form!.textContent).toContain("Save to: This chat");
    await typeSecret(input, SECRET);
    const form = input.form!;
    const send = async () => {
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await flush(20);
    };

    await send();
    expect(sent).toHaveLength(1);
    // The failed send kept the typed value for a retry.
    expect(input.value).toBe(SECRET);

    await send();
    expect(sent).toEqual([
      {
        outcome: "answered",
        answers: [{ questionId: "github", values: [] }],
        secretAnswers: [{ questionId: "github", value: SECRET, saveTo: "task" }],
      },
      {
        outcome: "answered",
        answers: [{ questionId: "github", values: [] }],
        secretAnswers: [{ questionId: "github", value: SECRET, saveTo: "task" }],
      },
    ]);
    expect(input.value).toBe("");
  });
});
