import { describe, expect, test } from "bun:test";
import {
  applySkillCatalogUpdate,
  effectiveSkillCatalog,
  latestSkillCatalogContext,
  parseSkillContentVersions,
  promptEpochModelKey,
  readSessionInstructionsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  sameSkillCatalog,
  sessionInstructionsContextItem,
  sessionInstructionsContextText,
  sessionInstructionsUnchangedContextText,
  skillContentUpdate,
  skillContentVersionMap,
  skillContentVersionsText,
  readSkillUpdatesContext,
  skillUpdatesContextItem,
  skillCatalogContextItem,
  skillCatalogUpdate,
  skillCatalogUpdateContextItem,
} from "../src";

const HEAD = "## Skills\nUse skill_read to read a relevant Skill.";
const entry = (name: string, description: string, id?: string) =>
  `- ${JSON.stringify({ ...(id ? { id } : {}), name, description })}`;
const index = (...entries: string[]) => [HEAD, ...entries].join("\n");

const many = Array.from({ length: 40 }, (_, i) => entry(`skill-${i}`, `Use for area ${i}.`));

describe("Skill index updates", () => {
  test("an update carries only the changed and removed entries", () => {
    const before = index(...many);
    const after = index(
      ...many
        .slice(1)
        .map((line, i) => (i === 4 ? entry("skill-5", "Use for the new area.") : line)),
      entry("skill-new", "Use for something new."),
    );
    const update = skillCatalogUpdate(before, after)!;
    expect(update).toBe(
      [
        "Added or changed:",
        entry("skill-5", "Use for the new area."),
        entry("skill-new", "Use for something new."),
        "Removed:",
        `- ${JSON.stringify({ name: "skill-0" })}`,
      ].join("\n"),
    );
    const applied = applySkillCatalogUpdate(before, update)!;
    expect(sameSkillCatalog(applied, after)).toBe(true);
    // Changed entries keep their place and new ones follow: here that is
    // exactly the order a fresh render uses.
    expect(applied).toBe(after);
    // In another order it is still the same index to the model.
    expect(sameSkillCatalog(index(...[...many].reverse()), index(...many))).toBe(true);
  });

  test("ids identify Skills that share a name", () => {
    const before = index(entry("deploy", "Old.", "a"), entry("deploy", "Other.", "b"));
    const after = index(entry("deploy", "New.", "a"), entry("deploy", "Other.", "b"));
    expect(skillCatalogUpdate(before, after)).toBe(
      ["Added or changed:", entry("deploy", "New.", "a")].join("\n"),
    );
  });

  test("a changed header, no change or an update as large as the index needs a full index", () => {
    expect(skillCatalogUpdate(index(...many), index(...many))).toBeNull();
    expect(skillCatalogUpdate(index(...many), `## Other\n${many.join("\n")}`)).toBeNull();
    // Every Skill replaced: the update would be larger than the new index.
    const replaced = many.map((_, i) => entry(`other-${i}`, `Use for other area ${i}.`));
    expect(skillCatalogUpdate(index(...many), index(...replaced))).toBeNull();
    expect(skillCatalogUpdate("not an index\n- {broken", index(...many))).toBeNull();
  });

  test("the effective index folds updates after the newest full index", () => {
    const before = index(...many);
    const after = index(...many.slice(0, 39), entry("skill-39", "Changed."));
    const update = skillCatalogUpdate(before, after)!;
    const items = [
      skillCatalogUpdateContextItem(update), // before any full index: ignored
      skillCatalogContextItem(before),
      { type: "message", role: "user", content: "Hi" },
      skillCatalogUpdateContextItem(update),
    ];
    expect(readSkillCatalogUpdateContext(items[3]!)).toBe(update);
    expect(readSkillCatalogContext(items[3]!)).toBeNull();
    expect(effectiveSkillCatalog(items)).toBe(after);
    // Compaction re-adds one full index with the updates folded in.
    expect(readSkillCatalogContext(latestSkillCatalogContext(items)!)).toBe(after);
  });

  test("an update item that is not well formed is not an update", () => {
    const item = skillCatalogUpdateContextItem("Added or changed:\nnot an entry");
    expect(readSkillCatalogUpdateContext(item)).toBeNull();
  });
});

const RULES = Array.from({ length: 60 }, (_, i) => `- Rule ${i}: keep the ${i}th thing tidy.`);

describe("session instructions items", () => {
  test("an edit shows the changed lines with one line of context", () => {
    const after = [...RULES];
    after[20] = "- Rule 20: keep the twentieth thing tidy and dated.";
    after.splice(41, 0, "- Rule 40b: a new rule.");
    const text = sessionInstructionsContextText(RULES.join("\n"), after.join("\n"));
    expect(text).toStartWith("This session's instructions were updated.");
    expect(text).toContain("grant no additional authority");
    expect(text.split("\n\n").at(-1)).toBe(
      [
        "  - Rule 19: keep the 19th thing tidy.",
        "- - Rule 20: keep the 20th thing tidy.",
        "+ - Rule 20: keep the twentieth thing tidy and dated.",
        "  - Rule 21: keep the 21th thing tidy.",
        "…",
        "  - Rule 40: keep the 40th thing tidy.",
        "+ - Rule 40b: a new rule.",
        "  - Rule 41: keep the 41th thing tidy.",
      ].join("\n"),
    );
  });

  test("a rewrite, new instructions or a removal say it in full", () => {
    const rewritten = RULES.map((rule) => rule.replace("tidy", "clean"));
    const text = sessionInstructionsContextText(RULES.join("\n"), rewritten.join("\n"));
    expect(text).toContain("The updated instructions in full:\n\n" + rewritten.join("\n"));
    expect(sessionInstructionsContextText(null, "Track the migration.")).toContain(
      "The updated instructions in full:\n\nTrack the migration.",
    );
    expect(sessionInstructionsContextText("Track the migration.", "  ")).toStartWith(
      "This session's instructions were removed",
    );
  });

  test("a change in one of two identical blocks shows enough context to say which", () => {
    const block = (name: string, retries: number) => [
      `## ${name}`,
      "timeout: 30",
      `retries: ${retries}`,
      "backoff: 2",
    ];
    const text = (staging: number, production: number) =>
      [
        ...RULES.slice(0, 30),
        ...block("Staging", staging),
        ...RULES.slice(30),
        ...block("Production", production),
      ].join("\n");
    const epoch = text(3, 3);
    const staging = sessionInstructionsContextText(epoch, text(5, 3));
    const production = sessionInstructionsContextText(epoch, text(3, 5));
    // Different instructions never give the same item, which would read as nothing new.
    expect(staging).not.toBe(production);
    expect(staging.split("\n\n").at(-1)).toBe(
      [
        "  ## Staging",
        "  timeout: 30",
        "- retries: 3",
        "+ retries: 5",
        "  backoff: 2",
        "  - Rule 30: keep the 30th thing tidy.",
      ].join("\n"),
    );
    expect(production).toContain("  ## Production\n  timeout: 30\n- retries: 3\n+ retries: 5");
    // Where no amount of context says it, the full text does.
    const twins = Array.from({ length: 40 }, () => "Same line.").join("\n");
    expect(
      sessionInstructionsContextText(twins, twins.replace("Same line.", "Other line.")),
    ).toContain("The updated instructions in full:");
  });

  test("the same pair always gives the same text, and no change gives the unchanged text", () => {
    const after = [...RULES.slice(0, 10), "- New.", ...RULES.slice(10)].join("\n");
    expect(sessionInstructionsContextText(RULES.join("\n"), after)).toBe(
      sessionInstructionsContextText(` ${RULES.join("\r\n")} `, `${after}\n`),
    );
    expect(sessionInstructionsContextText("A.", " A. ")).toBe(
      sessionInstructionsUnchangedContextText(),
    );
  });

  test("items read back from every projection", () => {
    const text = sessionInstructionsContextText("A.", "B.");
    const item = sessionInstructionsContextItem(text);
    expect(readSessionInstructionsContext(item)).toBe(text);
    expect(
      readSessionInstructionsContext({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: String(item.content) }],
      }),
    ).toBe(text);
    expect(
      readSessionInstructionsContext({ type: "message", role: "user", content: item.content }),
    ).toBeNull();
  });
});

describe("Skill update notices", () => {
  const skills = [
    { id: "a", name: "deploy", version: "1" },
    { id: "b", name: "deploy", version: "1" },
    { id: "c", name: "review", version: "1" },
  ];

  test("name only known Skills whose version changed, and learn the rest", () => {
    const known = skillContentVersionMap(skills.slice(0, 2));
    const current = [
      { id: "a", name: "deploy", version: "2" },
      { id: "b", name: "deploy", version: "1" },
      { id: "c", name: "review", version: "1" },
    ];
    const update = skillContentUpdate(known, current);
    expect(update.text).toContain("read it again with skill_read");
    expect(update.text!.split("\n\n").at(-1)).toBe(
      `- ${JSON.stringify({ id: "a", name: "deploy" })}`,
    );
    expect(update.known).toEqual({ a: "2", b: "1", c: "1" });
    // Told once: the same versions again say nothing.
    expect(skillContentUpdate(update.known, current).text).toBeNull();
    const item = skillUpdatesContextItem(update.text!);
    expect(readSkillUpdatesContext(item)).toBe(update.text);
  });

  test("versions survive a round trip in a stable order", () => {
    const text = skillContentVersionsText({ z: "1", a: "2" });
    expect(text).toBe('{"a":"2","z":"1"}');
    expect(parseSkillContentVersions(text)).toEqual({ a: "2", z: "1" });
    expect(parseSkillContentVersions("not json")).toEqual({});
  });
});

test("a prompt epoch's model is its provider, upstream model and wire", () => {
  expect(promptEpochModelKey({ providerId: "p", upstreamModelId: "m", wireApi: "responses" })).toBe(
    '["p","m","responses"]',
  );
});
