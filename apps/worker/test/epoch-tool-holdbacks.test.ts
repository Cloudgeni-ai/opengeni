// Regression (December 2026): a chat's first repository arriving mid-chat
// added tools to the request (repository_skill_read, and in a configured
// agent's chat the GitHub API tools with tool search), so that request lost
// the provider's prompt cache. Tools the chat's prompt epoch began without
// now stay out of the list or behind search until the next epoch.
import { describe, expect, test } from "bun:test";
import { noneAgentCapabilities, type ResolvedAgentConfig, type ToolRef } from "@opengeni/contracts";
import type { SessionPromptEpoch } from "@opengeni/db";
import {
  holdsBackGitHubRestTools,
  promptEpochToolNames,
  repositorySkillReaderMode,
} from "../src/activities/agent-turn/epoch-tool-holdbacks";
import { turnToolRouterExpected } from "../src/activities/agent-turn/tool-router-expectation";

function epoch(names: string[], extra: Array<{ type: string; name: string }> = []) {
  return {
    generation: 1,
    modelKey: "m",
    instructions: "system",
    tools: JSON.stringify([
      ...names.map((name) => ({ type: "function", name, description: name, parameters: {} })),
      ...extra,
    ]),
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
      expect(
        repositorySkillReaderMode({
          epochToolNames: promptEpochToolNames(epoch(names)),
          searchRouterPresent: true,
        }),
      ).toBe("searchable");
  });

  test("no search this turn: left out, the index says to read SKILL.md with file tools", () => {
    expect(
      repositorySkillReaderMode({
        epochToolNames: promptEpochToolNames(epoch(["exec_command"])),
        searchRouterPresent: false,
      }),
    ).toBe("files");
  });

  test("listed when the epoch has it or this request starts one", () => {
    expect(
      repositorySkillReaderMode({
        epochToolNames: promptEpochToolNames(epoch([...NEW_CHAT, "repository_skill_read"])),
        searchRouterPresent: true,
      }),
    ).toBe("listed");
    expect(repositorySkillReaderMode({ epochToolNames: null, searchRouterPresent: false })).toBe(
      "listed",
    );
    // An unreadable epoch is sent as rendered, so it starts fresh too.
    expect(promptEpochToolNames({ ...epoch([]), tools: "not json" })).toBeNull();
  });
});

describe("GitHub API tools in a configured agent's chat", () => {
  const config: ResolvedAgentConfig = {
    version: 1,
    from: "none",
    capabilities: noneAgentCapabilities(),
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  };
  const eagerProduct = { kind: "mcp", id: "customer-product", eager: true } as ToolRef;

  test("the chat's first repository would bring tool search mid-epoch", () => {
    const routerExpected = (toolRefs: ToolRef[], mcpServers: Array<{ id: string }>) =>
      turnToolRouterExpected({
        agentConfig: config,
        routerInHistory: false,
        toolRefs,
        mcpServers,
        remoteFirstPartyTools: [],
        functionToolNames: ["request_human_input"],
        preparationIndependentToolNames: ["request_human_input"],
        mediaTools: false,
      });
    expect(routerExpected([eagerProduct], [{ id: "customer-product" }])).toBe(false);
    expect(
      routerExpected(
        [eagerProduct, { kind: "mcp", id: "github_app" } as ToolRef],
        [{ id: "customer-product" }, { id: "github_app" }],
      ),
    ).toBe(true);
  });

  test("held back while the epoch has neither tool search nor GitHub API tools", () => {
    const without = promptEpochToolNames(
      epoch(["customer-product__lookup", "request_human_input"]),
    );
    expect(holdsBackGitHubRestTools({ configuredAgent: true, epochToolNames: without })).toBe(true);
  });

  test("kept when the epoch already has them, has tool search, starts now, or for plain chats", () => {
    const names = (list: string[], extra: Array<{ type: string; name: string }> = []) =>
      promptEpochToolNames(epoch(list, extra));
    expect(
      holdsBackGitHubRestTools({
        configuredAgent: true,
        epochToolNames: names(["github_app__get_pull_request"]),
      }),
    ).toBe(false);
    expect(
      holdsBackGitHubRestTools({ configuredAgent: true, epochToolNames: names(["tool_search"]) }),
    ).toBe(false);
    // A hosted search tool recorded by its type.
    expect(
      holdsBackGitHubRestTools({
        configuredAgent: true,
        epochToolNames: names([], [{ type: "tool_search", name: "search" }]),
      }),
    ).toBe(false);
    expect(holdsBackGitHubRestTools({ configuredAgent: true, epochToolNames: null })).toBe(false);
    expect(
      holdsBackGitHubRestTools({ configuredAgent: false, epochToolNames: names(["exec_command"]) }),
    ).toBe(false);
  });
});
