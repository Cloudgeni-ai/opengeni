import { afterEach, expect, test } from "bun:test";
import type {
  HumanInputQuestion,
  SkillRecord,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { act, createElement } from "react";
import { HumanInputForm } from "../src/components/human-input-form";
import { ReviewChanges } from "../src/ui/review-changes";
import { SkillRevisionChanges } from "../src/ui/skill-revision-changes";
import { registerDom, renderComponent, type RenderedComponent } from "./render-hook";
registerDom();
let mounted: RenderedComponent | null = null;
afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
});
const reference = {
  sourceOperationId: "operation",
  skillId: "skill",
  revisionId: "revision",
  expectedRevisionId: null,
  expectedScopeVersion: 1,
};
const question: HumanInputQuestion = {
  id: "skill:revision",
  kind: "single_select",
  label: "Save this Skill?",
  prompt: "Save this exact revision?",
  options: [
    { id: "save", label: "Save" },
    { id: "skip", label: "Don't save" },
  ],
  required: true,
  allowOther: false,
  skillReview: reference,
};
const request = { id: "request", questions: [question], allowSkip: false, expiresAt: null };
const skill: SkillRecord = {
  id: "skill",
  stableKey: "test",
  scope: "workspace",
  scopeVersion: 1,
  status: "proposed",
  activeRevisionId: null,
  revisionId: "revision",
  title: "Test Skill",
  description: null,
  contentHash: "hash",
  source: null,
  activationMode: "workspace_managed",
  pendingRevisionIds: ["revision"],
  files: [
    { path: "SKILL.md", content: "# Skill\n" + "Full content. ".repeat(600) + "END_OF_SKILL" },
    { path: "scripts/helper.txt", content: "<script>window.bad=true</script>" },
  ],
};
async function chooseAndSubmit(value: string) {
  await act(async () => {
    const input =
      mounted!.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[
        value === "save" ? 0 : 1
      ]!;
    input.click();
  });
  await act(async () =>
    mounted!.container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
test("shows every full immutable file and submits one Save with no second approval UI", async () => {
  const responses: SubmitHumanInputResponseRequest[] = [];
  const reads: unknown[] = [];
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request,
      loadSkillReview: async (ref) => {
        reads.push(ref);
        return skill;
      },
      onSubmit: (response) => {
        responses.push(response);
      },
    }),
  );
  expect(reads).toEqual([reference]);
  expect(mounted.container.querySelectorAll('input[type="radio"]').length).toBe(2);
  expect(mounted.container.querySelector('input[type="text"]')).toBeNull();
  const files = mounted.container.querySelectorAll("pre");
  expect(files.length).toBe(2);
  expect(files[0]!.textContent).toBe(skill.files[0]!.content);
  expect(files[1]!.textContent).toBe(skill.files[1]!.content);
  expect(mounted.container.querySelector("script")).toBeNull();
  await chooseAndSubmit("save");
  expect(responses).toEqual([
    { outcome: "answered", answers: [{ questionId: question.id, values: ["save"] }] },
  ]);
});
test("cannot save without a preview-capable client, but can decline", async () => {
  const responses: SubmitHumanInputResponseRequest[] = [];
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request,
      onSubmit: (response) => {
        responses.push(response);
      },
    }),
  );
  expect(mounted.container.textContent).toContain("This client cannot preview Skill files");
  await chooseAndSubmit("save");
  expect(responses).toEqual([]);
  await chooseAndSubmit("skip");
  expect(responses.length).toBe(1);
});
test("wrong revision is refused and a retried exact preview enables Save", async () => {
  let reads = 0;
  const responses: SubmitHumanInputResponseRequest[] = [];
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request,
      loadSkillReview: async () => (++reads === 1 ? { ...skill, revisionId: "other" } : skill),
      onSubmit: (response) => {
        responses.push(response);
      },
    }),
  );
  await chooseAndSubmit("save");
  expect(responses).toEqual([]);
  expect(mounted.container.textContent).toContain("could not be verified");
  await act(async () => {
    [...mounted!.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Retry preview")!
      .click();
  });
  await chooseAndSubmit("save");
  expect(responses.length).toBe(1);
});
test("late preview from the previous account cannot authorize Save for a new loader", async () => {
  let settle!: (skill: SkillRecord) => void;
  const responses: SubmitHumanInputResponseRequest[] = [];
  const onSubmit = (response: SubmitHumanInputResponseRequest) => {
    responses.push(response);
  };
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request,
      loadSkillReview: () =>
        new Promise<SkillRecord>((resolve) => {
          settle = resolve;
        }),
      onSubmit,
    }),
  );
  await mounted.rerender(
    createElement(HumanInputForm, {
      request,
      loadSkillReview: async () => {
        throw new Error("Access revoked");
      },
      onSubmit,
    }),
  );
  await act(async () => settle(skill));
  expect(mounted.container.querySelector("pre")).toBeNull();
  expect(mounted.container.textContent).toContain("The request could not be completed.");
  expect(mounted.container.textContent).not.toContain("Access revoked");
  await chooseAndSubmit("save");
  expect(responses).toEqual([]);
});

test("identical refreshed questions retain the preview and an in-flight exact read", async () => {
  let settle!: (skill: SkillRecord) => void;
  let reads = 0;
  const responses: SubmitHumanInputResponseRequest[] = [];
  const loader = () => {
    reads++;
    return new Promise<SkillRecord>((resolve) => {
      settle = resolve;
    });
  };
  const onSubmit = (response: SubmitHumanInputResponseRequest) => {
    responses.push(response);
  };
  mounted = await renderComponent(
    createElement(HumanInputForm, { request, loadSkillReview: loader, onSubmit }),
  );
  const refreshed = () => ({
    ...request,
    questions: request.questions.map((item) => ({
      ...item,
      skillReview: { ...item.skillReview! },
      options: item.options.map((option) => ({ ...option })),
    })),
  });
  await mounted.rerender(
    createElement(HumanInputForm, { request: refreshed(), loadSkillReview: loader, onSubmit }),
  );
  expect(reads).toBe(1);
  await act(async () => settle(skill));
  await mounted.rerender(
    createElement(HumanInputForm, { request: refreshed(), loadSkillReview: loader, onSubmit }),
  );
  expect(reads).toBe(1);
  expect(mounted.container.querySelector("pre")?.textContent).toBe(skill.files[0]!.content);
  await chooseAndSubmit("save");
  expect(responses.length).toBe(1);
});

test("an update shows only what changes against the revision it replaces", async () => {
  const live: SkillRecord = {
    ...skill,
    revisionId: "live",
    activeRevisionId: "live",
    status: "active",
    description: "Old description.",
    files: [
      {
        path: "SKILL.md",
        content: `---\nname: test\ndescription: Old description.\n---\n\n# Skill\n\n${Array.from(
          { length: 12 },
          (_, index) => `Rule ${index + 1}.`,
        ).join("\n")}`,
      },
      { path: "references/old.md", content: "Gone" },
    ],
  };
  const proposal: SkillRecord = {
    ...live,
    revisionId: "revision",
    status: "proposed",
    description: "New description.",
    pendingRevisionIds: ["revision"],
    files: [
      {
        path: "SKILL.md",
        content: live.files[0]!.content.replace("Old description.", "New description.").replace(
          "Rule 12.",
          "Rule 12, reworded.",
        ),
      },
      { path: "references/new.md", content: "Added" },
    ],
  };
  const update = { ...reference, expectedRevisionId: "live" };
  const reads: string[] = [];
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request: { ...request, questions: [{ ...question, skillReview: update }] },
      loadSkillReview: async (ref) => {
        reads.push(ref.revisionId);
        return ref.revisionId === "live" ? live : proposal;
      },
      onSubmit: () => {},
    }),
  );
  expect(reads).toEqual(["revision", "live"]);
  const view = mounted.container;
  expect(view.querySelector("[data-skill-revision-changes]")).not.toBeNull();
  // The whole file is never dumped: unchanged rules fold away.
  expect(view.querySelector("pre")).toBeNull();
  expect(view.textContent).toContain("Old description.");
  expect(view.textContent).toContain("New description.");
  expect(view.textContent).toContain("Rule 12, reworded.");
  expect(view.textContent).not.toContain("Rule 3.");
  expect(view.textContent).toMatch(/Show\s\d+\sunchanged\slines/u);
  expect(view.textContent).toContain("references/new.md");
  expect(view.textContent).toContain("New file");
  expect(view.textContent).toContain("references/old.md");
  expect(view.textContent).toContain("Removed");
});

test("an update whose current version can't be read shows its files and says so", async () => {
  const update = { ...reference, expectedRevisionId: "live" };
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request: { ...request, questions: [{ ...question, skillReview: update }] },
      loadSkillReview: async (ref) => {
        if (ref.revisionId === "live") throw new Error("unavailable");
        return { ...skill, activeRevisionId: "live" };
      },
      onSubmit: () => {},
    }),
  );
  expect(mounted.container.textContent).toContain("Couldn't load the current version to compare");
  expect(mounted.container.querySelectorAll("pre").length).toBe(2);
});

test("a base that isn't the expected revision is never compared with, and Retry reads it again", async () => {
  const update = { ...reference, expectedRevisionId: "live" };
  let substitute = true;
  const reads: string[] = [];
  const submitted: SubmitHumanInputResponseRequest[] = [];
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request: { ...request, questions: [{ ...question, skillReview: update }] },
      loadSkillReview: async (ref) => {
        reads.push(ref.revisionId);
        if (ref.revisionId !== "live") return { ...skill, activeRevisionId: "live" };
        // First a different revision than asked for, then the right one.
        return {
          ...skill,
          revisionId: substitute ? "newer" : "live",
          status: "active",
          files: [{ path: "SKILL.md", content: "# Before" }],
        };
      },
      onSubmit: (response) => {
        submitted.push(response);
      },
    }),
  );
  const view = mounted.container;
  expect(view.textContent).toContain("Couldn't load the current version to compare");
  // Without a comparison, the files are what saves.
  expect(view.textContent).toContain("Saving activates these exact files.");
  expect(view.querySelector("[data-skill-revision-changes]")).toBeNull();
  // Retry only reads again; inside the form it never submits the answer.
  expect(view.querySelector("form")?.querySelector("button[type='submit']")).not.toBeNull();
  substitute = false;
  const retry = [...view.querySelectorAll("button")].find((each) => each.textContent === "Retry");
  expect(retry).toBeDefined();
  expect(retry!.getAttribute("type")).toBe("button");
  await act(async () => retry!.click());
  await act(async () => {});
  expect(reads).toEqual(["revision", "live", "revision", "live"]);
  expect(view.querySelector("[data-skill-revision-changes]")).not.toBeNull();
  expect(view.textContent).toContain("Saving applies these changes.");
  expect(submitted).toEqual([]);
});

test("what a Skill saves scrolls inside the card, so Save stays in reach", async () => {
  const update = { ...reference, expectedRevisionId: "live" };
  const long = Array.from({ length: 150 }, (_, index) => `Line ${index + 1}`).join("\n");
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request: { ...request, questions: [{ ...question, skillReview: update }] },
      loadSkillReview: async (ref) =>
        ref.revisionId === "live"
          ? { ...skill, revisionId: "live", status: "active" }
          : {
              ...skill,
              activeRevisionId: "live",
              files: [...skill.files, { path: "references/long.md", content: long }],
            },
      onSubmit: () => {},
    }),
  );
  const body = mounted.container.querySelector("[data-skill-review-body]");
  expect(body?.className).toContain("overflow-y-auto");
  expect(body?.className).toContain("max-h-");
  expect(body?.textContent).toContain("Line 150");
});

test("a script whose line endings change says so instead of reading as unchanged", async () => {
  const script = "#!/bin/sh\necho ok\n";
  const files = (content: string) => [
    { path: "SKILL.md", content: "# Skill" },
    { path: "scripts/run.sh", content },
  ];
  mounted = await renderComponent(
    createElement(SkillRevisionChanges, {
      base: { title: "Test Skill", description: null, files: files(script) },
      proposal: {
        title: "Test Skill",
        description: null,
        files: files(script.replace(/\n/gu, "\r\n")),
      },
    }),
  );
  const text = mounted.container.textContent ?? "";
  expect(text).toContain("scripts/run.sh");
  expect(text).toContain("Line endings change to CRLF");
  expect(text).toContain("Only the line endings change.");
  expect(text).not.toContain("No changes");
});

test("in a script that mixes line endings, a CRLF line carries its mark", async () => {
  const files = (content: string) => [
    { path: "SKILL.md", content: "# Skill" },
    { path: "scripts/run.sh", content },
  ];
  mounted = await renderComponent(
    createElement(SkillRevisionChanges, {
      base: { title: "Test Skill", description: null, files: files("#!/bin/sh\necho old\r\n") },
      proposal: { title: "Test Skill", description: null, files: files("#!/bin/sh\r\necho new\n") },
    }),
  );
  const text = mounted.container.textContent ?? "";
  expect(text).toContain("␍␊ marks a line that ends in CRLF, ␍ one that ends in CR");
  expect(text).toContain("#!/bin/sh␍␊");
});

test("a Skill update with many large files draws one page of rows, the rest a click away", async () => {
  const csv = (file: number) =>
    Array.from({ length: 400 }, (_, row) => `${file},${row},value-${row}`).join("\n");
  const references = Array.from({ length: 64 }, (_, file) => ({
    path: `references/data-${file}.csv`,
    content: csv(file),
  }));
  mounted = await renderComponent(
    createElement(SkillRevisionChanges, {
      base: {
        title: "Test Skill",
        description: null,
        files: [{ path: "SKILL.md", content: "# Skill" }],
      },
      proposal: {
        title: "Test Skill",
        description: null,
        files: [{ path: "SKILL.md", content: "# Skill" }, ...references],
      },
    }),
  );
  const container = mounted.container;
  // Every file is listed with its counts, but only one page of rows is drawn.
  expect(container.textContent).toContain("references/data-63.csv");
  expect((container.textContent ?? "").match(/Added: /gu)?.length).toBe(400);
  const showChanges = [...container.querySelectorAll("button")].filter(
    (button) => button.textContent === "Show changes",
  );
  expect(showChanges.length).toBe(63);
  await act(async () => showChanges[0]!.click());
  expect(container.textContent).toContain("1,399,value-399");
});

test("opening unchanged lines keeps the change in view, and they can be hidden again", async () => {
  const same = Array.from({ length: 2_000 }, (_, row) => `row ${row}`);
  const file = (last: string) => [
    { path: "SKILL.md", content: "# Skill" },
    { path: "data.txt", content: [...same, last].join("\n") },
  ];
  mounted = await renderComponent(
    createElement(SkillRevisionChanges, {
      base: { title: "Test Skill", description: null, files: file("last") },
      proposal: { title: "Test Skill", description: null, files: file("last, edited") },
    }),
  );
  const container = mounted.container;
  const buttons = () => [...container.querySelectorAll("button")];
  const fold = buttons().find((button) => /unchanged lines$/u.test(button.textContent ?? ""));
  await act(async () => fold!.click());
  const text = container.textContent ?? "";
  expect(text).toContain("row 399");
  expect(text).not.toContain("row 400");
  expect(text).toContain("last, edited");
  expect(
    buttons().some((button) => button.textContent === "Show 400\u00a0of 1598\u00a0unchanged lines"),
  ).toBe(true);
  const hide = buttons().find((button) => button.textContent === "Hide unchanged lines");
  await act(async () => hide!.click());
  expect(container.textContent).not.toContain("row 399");
  expect(container.textContent).toContain("last, edited");
});

test("new content with the same number of lines starts over at its first page, with folds closed", async () => {
  const rows = (prefix: string) =>
    Array.from({ length: 450 }, (_, row) => `${prefix} ${row + 1}`).join("\n");
  const changes = (after: string) => [
    { key: "notes", label: "Notes", format: "text" as const, before: "", after },
  ];
  mounted = await renderComponent(
    createElement(ReviewChanges, { changes: changes(rows("first")) }),
  );
  const container = mounted.container;
  const more = () =>
    [...container.querySelectorAll("button")].find((button) =>
      /^Show more/u.test(button.textContent ?? ""),
    );
  await act(async () => more()!.click());
  expect(container.textContent).toContain("first 450");
  await mounted.rerender(createElement(ReviewChanges, { changes: changes(rows("second")) }));
  expect(container.textContent).toContain("second 400");
  expect(container.textContent).not.toContain("second 401");
  expect(more()).toBeDefined();
});

test("a small edit in a later file isn't shown as a rewrite once the shared alignment is spent", async () => {
  const before = Array.from({ length: 1_500 }, (_, row) => `row ${row}`);
  const after = [
    "row 0, edited",
    ...before.slice(1, 750),
    ...before.slice(751, -1),
    "row 1499, edited",
  ];
  const changes = [1, 2, 3, 4].map((file) => ({
    key: `file-${file}`,
    label: `file-${file}.txt`,
    format: "text" as const,
    before: before.join("\n"),
    after: after.join("\n"),
  }));
  mounted = await renderComponent(createElement(ReviewChanges, { changes }));
  const container = mounted.container;
  const figures = () => [...container.querySelectorAll("figure")];
  for (const figure of figures().slice(0, 3))
    expect(figure.textContent).toContain("+2 added−3 removed");
  // The fourth waits to be compared: its title and "Show changes", no guessed counts.
  const last = () => figures()[3]!;
  expect(last().textContent).toContain("file-4.txt");
  expect(last().textContent).not.toContain("added");
  const show = [...last().querySelectorAll("button")].find(
    (button) => button.textContent === "Show changes",
  );
  await act(async () => show!.click());
  expect(last().textContent).toContain("+2 added−3 removed");
  expect(last().textContent).toContain("row 1499, edited");
  expect(last().textContent).not.toContain("Too large");
});

test("a file too large to compare line by line says so by its counts", async () => {
  const many = (tag: string) =>
    Array.from({ length: 2_001 }, (_, row) => `${tag} ${row}`).join("\n");
  mounted = await renderComponent(
    createElement(ReviewChanges, {
      changes: [
        { key: "data", label: "data.txt", format: "text", before: many("old"), after: many("new") },
      ],
    }),
  );
  const figure = mounted.container.querySelector("figure")!;
  expect(figure.textContent).toContain("Too large to compare line by line");
  expect(figure.textContent).toContain("+2001 added−2001 removed");
  // Its lines are built only when it's opened.
  expect(figure.textContent).not.toContain("old 0");
  const show = [...figure.querySelectorAll("button")].find(
    (button) => button.textContent === "Show changes",
  );
  await act(async () => show!.click());
  expect(figure.textContent).toContain("old 0");
  expect(figure.textContent).toContain("+2001 added−2001 removed");
  expect(figure.textContent).toContain("Too large to compare line by line");
});

test("a large deleted file shows its counts and builds its lines only when opened", async () => {
  const rows = Array.from({ length: 100_001 }, (_, row) => `row ${row}`).join("\n");
  mounted = await renderComponent(
    createElement(ReviewChanges, {
      changes: [{ key: "data", label: "data.csv", format: "text", before: rows, after: "" }],
    }),
  );
  const figure = mounted.container.querySelector("figure")!;
  expect(figure.textContent).toContain("−100001 removed");
  expect(figure.textContent).not.toContain("Too large");
  expect(figure.textContent).not.toContain("row 0");
  const show = [...figure.querySelectorAll("button")].find(
    (button) => button.textContent === "Show changes",
  );
  await act(async () => show!.click());
  expect(figure.textContent).toContain("row 0");
  expect(figure.textContent).toContain("−100001 removed");
});
test("one press each: Save waits until the exact files were read, and no doesn't", async () => {
  const responses: SubmitHumanInputResponseRequest[] = [];
  let read!: (record: SkillRecord) => void;
  const files = new Promise<SkillRecord>((resolve) => (read = resolve));
  mounted = await renderComponent(
    createElement(HumanInputForm, {
      request: { ...request, questions: [{ ...question, confirm: true }] },
      loadSkillReview: async () => await files,
      onSubmit: (response) => {
        responses.push(response);
      },
    }),
  );
  const choice = (id: string) =>
    mounted!.container.querySelector<HTMLButtonElement>(`[data-human-input-choice="${id}"]`)!;
  expect(mounted.container.querySelectorAll('input[type="radio"]').length).toBe(0);
  expect(choice("save").disabled).toBe(true);
  expect(choice("skip").disabled).toBe(false);
  await act(async () => read(skill));
  expect(choice("save").disabled).toBe(false);
  expect(mounted.container.querySelector("pre")!.textContent).toBe(skill.files[0]!.content);
  await act(async () => choice("save").click());
  expect(responses).toEqual([
    { outcome: "answered", answers: [{ questionId: question.id, values: ["save"] }] },
  ]);
});
