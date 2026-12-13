import { describe, expect, test } from "bun:test";
import {
  skillFilesInReviewOrder,
  skillReviewText,
  skillRevisionChanges,
  type SkillRevisionContent,
} from "../src/skill-revision-changes";

const skillMd = (description: string, body: string) =>
  `---\nname: ui-principles\ndescription: ${description}\n---\n\n${body}`;

const live: SkillRevisionContent = {
  title: "ui-principles",
  description: "Use when designing UI.",
  files: [
    { path: "references/old.md", content: "Old checklist" },
    { path: "SKILL.md", content: skillMd("Use when designing UI.", "# Rules\n\n1. One\n2. Two") },
    { path: "scripts/check.sh", content: "echo ok" },
  ],
};

describe("skillRevisionChanges", () => {
  test("lists the description, then added, removed and changed files, SKILL.md first", () => {
    const proposal: SkillRevisionContent = {
      title: "ui-principles",
      description: "Use when designing or reviewing UI.",
      files: [
        {
          path: "SKILL.md",
          content: skillMd(
            "Use when designing or reviewing UI.",
            "# Rules\n\n1. One\n2. Two, changed\n3. Three",
          ),
        },
        { path: "references/new.md", content: "New checklist" },
        { path: "scripts/check.sh", content: "echo ok" },
      ],
    };
    const changes = skillRevisionChanges(live, proposal);
    expect(changes.map((change) => [change.label, change.format, change.file ?? null])).toEqual([
      ["Description", "value", null],
      ["SKILL.md", "text", "changed"],
      ["references/new.md", "text", "added"],
      ["references/old.md", "text", "removed"],
    ]);
    expect(changes[0]).toMatchObject({
      before: "Use when designing UI.",
      after: "Use when designing or reviewing UI.",
    });
    // The description reads once, on its own row, not again in the frontmatter.
    expect(changes[1]!.before).toBe("# Rules\n\n1. One\n2. Two");
    expect(changes[1]!.after).toBe("# Rules\n\n1. One\n2. Two, changed\n3. Three");
    expect(changes[2]).toMatchObject({ before: null, after: "New checklist", code: false });
    expect(changes[3]).toMatchObject({ before: "Old checklist", after: null });
  });

  test("leaves out unchanged files and a SKILL.md whose only change is its description", () => {
    const proposal: SkillRevisionContent = {
      ...live,
      description: "Different.",
      files: live.files.map((file) =>
        file.path === "SKILL.md"
          ? { ...file, content: skillMd("Different.", "# Rules\n\n1. One\n2. Two") }
          : file,
      ),
    };
    expect(skillRevisionChanges(live, proposal).map((change) => change.key)).toEqual([
      "description",
    ]);
    expect(skillRevisionChanges(live, live)).toEqual([]);
  });

  test("reads a long description as text and a file that isn't markdown as code", () => {
    const long = "x".repeat(130);
    const changes = skillRevisionChanges(live, {
      ...live,
      description: long,
      files: [
        ...live.files.filter((file) => file.path !== "scripts/check.sh"),
        {
          path: "scripts/check.sh",
          content: "echo changed",
        },
      ],
    });
    expect(changes.find((change) => change.key === "description")?.format).toBe("text");
    expect(changes.find((change) => change.key === "file:scripts/check.sh")).toMatchObject({
      code: true,
      file: "changed",
    });
  });
});

describe("skillReviewText", () => {
  test("drops name and description, folded values included, and keeps other keys", () => {
    expect(
      skillReviewText(
        "SKILL.md",
        "---\nname: a\ndescription: >\n  folded\n  value\nlicense: MIT\n---\n\nBody",
      ),
    ).toBe("---\nlicense: MIT\n---\nBody");
    expect(skillReviewText("SKILL.md", "---\nname: a\ndescription: b\n---\n\nBody")).toBe("Body");
    expect(skillReviewText("SKILL.md", "No frontmatter")).toBe("No frontmatter");
    expect(skillReviewText("notes.md", "---\nname: a\n---\nBody")).toBe("---\nname: a\n---\nBody");
  });

  test("orders SKILL.md first, then by path", () => {
    expect(
      skillFilesInReviewOrder([{ path: "b.md" }, { path: "SKILL.md" }, { path: "a.md" }]).map(
        (file) => file.path,
      ),
    ).toEqual(["SKILL.md", "a.md", "b.md"]);
  });
});
