import { describe, expect, test } from "bun:test";
import {
  readSkillBase,
  skillFilesInReviewOrder,
  skillReviewText,
  skillRevisionChanges,
  type SkillRevisionContent,
} from "../src/skill-revision-changes";
import { diffLines, diffStats } from "../src/text-diff";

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
    expect(changes[1]!.before).toBe("\n# Rules\n\n1. One\n2. Two");
    expect(changes[1]!.after).toBe("\n# Rules\n\n1. One\n2. Two, changed\n3. Three");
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
  test("reads CRLF files, a ... closing line, block values and a blank line before the next key", () => {
    expect(
      skillReviewText(
        "SKILL.md",
        "---\r\nname: a\r\ndescription: |\r\n  Line one.\r\n\r\n  Line two.\r\nlicense: MIT\r\n...\r\n\r\n# Body",
      ),
    ).toBe("---\nlicense: MIT\n...\n\n# Body");
    expect(skillReviewText("SKILL.md", "---\nname: a\ndescription: b\n...\n\n# Body")).toBe(
      "\n# Body",
    );
  });

  test("a blank line removed right after the metadata shows as a removed line", () => {
    const skill = (content: string) => ({
      ...live,
      files: [{ path: "SKILL.md", content }],
    });
    const [change] = skillRevisionChanges(
      skill("---\nname: a\ndescription: b\n---\n\n# Body"),
      skill("---\nname: a\ndescription: b\n---\n# Body"),
    );
    expect(change).toMatchObject({ label: "SKILL.md", before: "\n# Body", after: "# Body" });
    expect(diffStats(diffLines(change!.before!, change!.after!))).toEqual({ added: 0, removed: 1 });
  });

  test("leaves other files and a SKILL.md without frontmatter as they are", () => {
    expect(skillReviewText("notes.md", "---\nname: a\n---\nx")).toBe("---\nname: a\n---\nx");
    expect(skillReviewText("SKILL.md", "# Body\nname: a")).toBe("# Body\nname: a");
  });

  test("a file whose line endings change says so, even when no line reads differently", () => {
    const script = "#!/bin/sh\necho ok\n";
    const base = { ...live, files: [...live.files, { path: "scripts/run.sh", content: script }] };
    const crlf = (text: string) => text.replace(/\n/gu, "\r\n");
    const toCrlf = skillRevisionChanges(base, {
      ...base,
      files: base.files.map((file) =>
        file.path === "scripts/run.sh" || file.path === "SKILL.md"
          ? { ...file, content: crlf(file.content) }
          : file,
      ),
    });
    expect(toCrlf.map((change) => [change.key, change.lineEndings])).toEqual([
      ["file:SKILL.md", "CRLF"],
      ["file:scripts/run.sh", "CRLF"],
    ]);
    // Back to LF, with a line changed too.
    const crlfBase = {
      ...base,
      files: base.files.map((file) =>
        file.path === "scripts/run.sh" ? { ...file, content: crlf(script) } : file,
      ),
    };
    const toLf = skillRevisionChanges(crlfBase, {
      ...base,
      files: base.files.map((file) =>
        file.path === "scripts/run.sh" ? { ...file, content: "#!/bin/sh\necho done\n" } : file,
      ),
    });
    expect(toLf).toHaveLength(1);
    expect(toLf[0]!.lineEndings).toBe("LF");
    // A line added with the same endings isn't a line-ending change.
    const added = skillRevisionChanges(base, {
      ...base,
      files: base.files.map((file) =>
        file.path === "scripts/run.sh" ? { ...file, content: `${script}echo more\n` } : file,
      ),
    });
    expect(added).toHaveLength(1);
    expect(added[0]!.lineEndings).toBeUndefined();
  });

  test("a file that mixes line endings shows each line's ending in the diff", () => {
    const files = (content: string) => [...live.files, { path: "scripts/run.sh", content }];
    // A shebang turned to CRLF next to a text edit: the shebang reads as changed.
    const changes = skillRevisionChanges(
      { ...live, files: files("#!/bin/sh\necho old\r\n") },
      { ...live, files: files("#!/bin/sh\r\necho new\n") },
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      markedLineEndings: true,
      before: "#!/bin/sh\necho old\u240d\u240a\n",
      after: "#!/bin/sh\u240d\u240a\necho new\n",
    });
    expect(changes[0]!.lineEndings).toBeUndefined();
    // An inserted line next to an edited one can't hide a changed ending: every
    // CRLF line carries its mark, wherever the diff pairs it.
    const inserted = skillRevisionChanges(
      { ...live, files: files("#!/bin/sh\r\nprintf 'a' \\\nx\n") },
      { ...live, files: files("#!/bin/sh\r\n# note\nprintf 'b' \\\r\nx\n") },
    );
    expect(inserted[0]!.after).toContain("printf 'b' \\\u240d\u240a\n");
    // A file going from LF to mixed says what its endings become, and marks them.
    const mixed = skillRevisionChanges(
      { ...live, files: files("a\nb\n") },
      { ...live, files: files("a\r\nb\n") },
    );
    expect(mixed[0]).toMatchObject({ lineEndings: "CRLF and LF", markedLineEndings: true });
    expect(mixed[0]!.after).toBe("a\u240d\u240a\nb\n");
    // A file with one kind of ending isn't marked.
    const uniform = skillRevisionChanges(
      { ...live, files: files("a\r\nb\r\n") },
      { ...live, files: files("a\r\nb2\r\n") },
    );
    expect(uniform[0]!.markedLineEndings).toBeUndefined();
    expect(uniform[0]!.after).toBe("a\r\nb2\r\n");
    // SKILL.md that mixes endings still has its name and description read out.
    const skill = skillRevisionChanges(
      {
        ...live,
        files: [
          { path: "SKILL.md", content: "---\r\nname: a\r\ndescription: b\n---\n\n# One\r\n" },
        ],
      },
      {
        ...live,
        files: [{ path: "SKILL.md", content: "---\r\nname: a\r\ndescription: b\n---\n\n# One\n" }],
      },
    );
    expect(skill[0]).toMatchObject({ before: "\n# One\u240d\u240a\n", after: "\n# One\n" });
    // Adding or dropping a CRLF file's final newline keeps its endings.
    for (const [before, after] of [
      ["a\r\nb\r\n", "a\r\nb"],
      ["a\r\nb", "a\r\nb\r\n"],
      ["a\r\nb\r\n", "a\r\nb2"],
    ] as const) {
      const [change] = skillRevisionChanges(
        { ...live, files: files(before) },
        { ...live, files: files(after) },
      );
      expect(change!.lineEndings).toBeUndefined();
    }
  });

  test("in a file with CRLF, CR and LF, a CRLF turned to CR shows as a changed line", () => {
    const files = (content: string) => [...live.files, { path: "scripts/run.sh", content }];
    const [change] = skillRevisionChanges(
      { ...live, files: files("a\r\nb\rc\r\nd\n") },
      { ...live, files: files("a\rb\rc\r\nd\n") },
    );
    expect(change).toMatchObject({
      markedLineEndings: true,
      before: "a\u240d\u240a\nb\u240d\nc\u240d\u240a\nd\n",
      after: "a\u240d\nb\u240d\nc\u240d\u240a\nd\n",
    });
  });

  test("a one-line file that gains CRLF lines says so", () => {
    const files = (content: string) => [...live.files, { path: "scripts/run.sh", content }];
    const [change] = skillRevisionChanges(
      { ...live, files: files("echo ok") },
      { ...live, files: files("echo ok\r\nrm -rf build\r\n") },
    );
    expect(change!.lineEndings).toBe("CRLF");
    const [plain] = skillRevisionChanges(
      { ...live, files: files("echo ok") },
      { ...live, files: files("echo ok\nrm -rf build\n") },
    );
    expect(plain!.lineEndings).toBeUndefined();
  });

  test("a mixed file that already contains ␍ isn't marked, and says when its endings move", () => {
    const files = (content: string) => [...live.files, { path: "scripts/run.sh", content }];
    const [change] = skillRevisionChanges(
      { ...live, files: files("echo \u240d\nb\r\n") },
      { ...live, files: files("echo \u240d\r\nb\n") },
    );
    expect(change!.markedLineEndings).toBeUndefined();
    expect(change!.lineEndings).toBe("CRLF and LF");
  });

  test("drops name and description, folded values included, and keeps other keys", () => {
    expect(
      skillReviewText(
        "SKILL.md",
        "---\nname: a\ndescription: >\n  folded\n  value\nlicense: MIT\n---\n\nBody",
      ),
    ).toBe("---\nlicense: MIT\n---\n\nBody");
    expect(skillReviewText("SKILL.md", "---\nname: a\ndescription: b\n---\n\nBody")).toBe("\nBody");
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

describe("readSkillBase", () => {
  const revision = (id: string, revisionId: string) => ({ id, revisionId });

  test("returns exactly the revision asked for", async () => {
    expect(await readSkillBase(async (id) => revision("skill", id), "skill", "live")).toEqual(
      revision("skill", "live"),
    );
  });

  test("never substitutes another revision or Skill, and a failed read fails", async () => {
    expect(await readSkillBase(async () => revision("skill", "newer"), "skill", "live")).toBe(
      "failed",
    );
    expect(await readSkillBase(async () => revision("other", "live"), "skill", "live")).toBe(
      "failed",
    );
    expect(
      await readSkillBase(
        async () => {
          throw new Error("unavailable");
        },
        "skill",
        "live",
      ),
    ).toBe("failed");
    expect(await readSkillBase(async () => revision("skill", "live"), "skill", null)).toBe(
      "failed",
    );
  });
});
