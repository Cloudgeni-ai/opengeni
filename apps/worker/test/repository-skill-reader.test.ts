// Regression (December 2026): a chat's first repository arriving mid-chat
// added repository_skill_read to the request's tools, so that request lost
// the provider's prompt cache. A chat whose prompt epoch began without the
// reader now keeps it behind search (or out), across compactions too.
import { describe, expect, test } from "bun:test";
import type { SessionPromptEpoch } from "@opengeni/db";
import { repositorySkillReaderMode } from "../src/activities/agent-turn/repository-skill-reader";

function epoch(names: string[], generation = 1) {
  return {
    generation,
    modelKey: "m",
    instructions: "system",
    tools: JSON.stringify(
      names.map((name) => ({ type: "function", name, description: name, parameters: {} })),
    ),
    sessionInstructions: "",
    historyProjectionRevision: 1,
    skillVersions: "{}",
  } satisfies SessionPromptEpoch;
}

// Tools of a revision 0–2 chat and of a new chat before their first repository.
const OLDER_CHAT = ["exec_command", "apply_patch", "list_models", "tool_search", "tool_invoke"];
const NEW_CHAT = ["exec_command", "apply_patch", "tool_result_read", "tool_search", "tool_invoke"];

describe("repository_skill_read in a chat whose epoch began without it", () => {
  test("an older chat and a new chat getting their first repository mid-chat: searchable", () => {
    for (const names of [OLDER_CHAT, NEW_CHAT])
      expect(repositorySkillReaderMode({ epoch: epoch(names), searchRouterPresent: true })).toBe(
        "searchable",
      );
  });

  test("no search this turn: left out, the index says to read SKILL.md with file tools", () => {
    expect(
      repositorySkillReaderMode({ epoch: epoch(["exec_command"]), searchRouterPresent: false }),
    ).toBe("files");
  });

  test("listed when the epoch has it, or the chat has none on this model (new chat, model switch)", () => {
    expect(
      repositorySkillReaderMode({
        epoch: epoch([...NEW_CHAT, "repository_skill_read"]),
        searchRouterPresent: true,
      }),
    ).toBe("listed");
    expect(repositorySkillReaderMode({ epoch: null, searchRouterPresent: false })).toBe("listed");
    // An unreadable epoch is sent as rendered, so the request starts fresh too.
    expect(
      repositorySkillReaderMode({
        epoch: { ...epoch([]), tools: "not json" },
        searchRouterPresent: true,
      }),
    ).toBe("listed");
  });

  test("after a compaction the previous history's epoch decides: the tool list stays the same", () => {
    // The worker reads the newest epoch on the model (readLatestSessionPromptEpoch):
    // the previous history's until the new history's first request settles.
    // Listing the reader there would change the tools of a prefix that is
    // otherwise byte-identical across the compaction.
    for (const searchRouterPresent of [true, false])
      expect(repositorySkillReaderMode({ epoch: epoch(NEW_CHAT, 0), searchRouterPresent })).toBe(
        searchRouterPresent ? "searchable" : "files",
      );
    expect(
      repositorySkillReaderMode({
        epoch: epoch([...NEW_CHAT, "repository_skill_read"], 0),
        searchRouterPresent: true,
      }),
    ).toBe("listed");
  });
});
