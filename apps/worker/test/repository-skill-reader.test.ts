// Regression (December 2026): a chat's first repository arriving mid-chat
// added repository_skill_read to the request's tools, so that request lost
// the provider's prompt cache. A chat whose prompt epoch began without the
// reader now keeps it behind search (or out) until its next epoch.
import { describe, expect, test } from "bun:test";
import type { SessionPromptEpoch } from "@opengeni/db";
import {
  repositorySkillReaderMode,
  repositorySkillReaderState,
} from "../src/activities/agent-turn/repository-skill-reader";

function epoch(names: string[]) {
  return {
    generation: 1,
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

  test("listed when the epoch has it or this request starts one", () => {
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

  test("a compaction inside the turn lists it from the new epoch's first request", () => {
    const state = repositorySkillReaderState("searchable");
    expect(state.current()).toBe("searchable");
    state.epochRestarted();
    expect(state.current()).toBe("listed");
  });
});
