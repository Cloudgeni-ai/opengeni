import { describe, expect, test } from "bun:test";
import { RunContext, tool } from "@openai/agents";
import { z } from "zod";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { agentToolViewResolver } from "../src/agent-tool-view";
import * as runtime from "../src/index";

// Read through the namespace so this file still loads (and fails) on code
// without same-turn attach.
const api = runtime as unknown as {
  addTurnAttachedRepository: (agent: unknown, resource: unknown) => string;
  replaceAgentGitCredentials: (agent: unknown, credentials: unknown) => void;
  runAgentRepositoryClone: (
    agent: unknown,
    session: unknown,
    opts: { environment: Record<string, string> },
  ) => Promise<{ skippedMountPaths: string[] }>;
  buildOpenGeniAgent: typeof runtime.buildOpenGeniAgent;
  buildManifest: typeof runtime.buildManifest;
  runOwnedSandboxSetup: typeof runtime.runOwnedSandboxSetup;
};

const environment = { HOME: "/workspace" };
const attached = {
  kind: "repository" as const,
  provider: "github" as const,
  uri: "https://github.com/acme/registration.git",
  ref: "main",
  optional: true,
};

function modalAgent(resources: unknown[] = []) {
  const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
  const agent = api.buildOpenGeniAgent(settings, resources as never, {
    model: new ScriptedModel([]),
    sandboxEnvironment: environment,
  });
  return { settings, agent };
}

/** A box that answers every command and write, recording what was sent. */
function recordingBox(settings: ReturnType<typeof testSettings>) {
  const sent: string[] = [];
  return {
    sent,
    state: { manifest: api.buildManifest(settings, [], environment) },
    exec: async ({ cmd }: { cmd: string }) => {
      sent.push(cmd);
      return { exitCode: 0, output: "" };
    },
    createEditor: () => ({
      createFile: async ({ content }: { content?: string }) => {
        if (typeof content === "string") sent.push(content);
      },
      updateFile: async () => undefined,
      deleteFile: async () => undefined,
    }),
  };
}

/** The clone program a setup ran: its content hash names it. */
function cloneProgram(sent: string[]): string | null {
  for (const text of sent) {
    const match = /setup-programs-[0-9a-f]+\/([0-9a-f]{64})\.sh/u.exec(text);
    if (match) return match[1]!;
  }
  return null;
}

/** The clone program an agent built with `resources` from the start runs. */
async function programAtTurnStart(resources: unknown[]): Promise<string | null> {
  const { settings, agent } = modalAgent(resources);
  api.replaceAgentGitCredentials(agent, { gitTokens: { github: "fixture-token" }, bindings: [] });
  const box = recordingBox(settings);
  await api.runAgentRepositoryClone(agent, box, { environment });
  return cloneProgram(box.sent);
}

describe("a repository attached during the turn", () => {
  test("is cloned into the live sandbox now and by every later setup of the attempt", async () => {
    const { settings, agent } = modalAgent();
    const box = recordingBox(settings);
    // Nothing to clone before the attach.
    await api.runAgentRepositoryClone(agent, box, { environment });
    expect(box.sent).toEqual([]);

    expect(api.addTurnAttachedRepository(agent, attached)).toBe("added");
    expect(api.addTurnAttachedRepository(agent, attached)).toBe("present");
    api.replaceAgentGitCredentials(agent, { gitTokens: { github: "fixture-token" }, bindings: [] });
    const { skippedMountPaths } = await api.runAgentRepositoryClone(agent, box, { environment });
    expect(skippedMountPaths).toEqual([]);
    // The same clone as if the repository had been attached at turn start.
    const expected = await programAtTurnStart([attached]);
    expect(expected).not.toBeNull();
    expect(cloneProgram(box.sent)).toBe(expected);

    // A later model stream's setup of the same attempt keeps it.
    const later = recordingBox(settings);
    await api.runOwnedSandboxSetup(agent, later as never, later as never, {
      settings,
      environment,
    });
    expect(cloneProgram(later.sent)).toBe(expected);
  });

  test("the turn's own repositories stay in the clone with it", async () => {
    const own = { ...attached, uri: "https://github.com/acme/codefreeze.fi.git" };
    const { settings, agent } = modalAgent([own]);
    expect(api.addTurnAttachedRepository(agent, own)).toBe("present");
    expect(api.addTurnAttachedRepository(agent, attached)).toBe("added");
    const box = recordingBox(settings);
    await api.runAgentRepositoryClone(agent, box, { environment });
    const both = await programAtTurnStart([own, attached]);
    expect(both).not.toBe(await programAtTurnStart([own]));
    expect(cloneProgram(box.sent)).toBe(both);
  });

  test("leaves the agent's instructions and tools byte-identical (cached prefix)", async () => {
    const { settings, agent } = modalAgent();
    const prefix = async () =>
      JSON.stringify({
        instructions: await agent.getSystemPrompt(new RunContext()),
        tools: (await agent.getAllTools(new RunContext())).map((candidate) => ({
          type: candidate.type,
          name: candidate.name,
          description: (candidate as { description?: unknown }).description ?? null,
          parameters: (candidate as { parameters?: unknown }).parameters ?? null,
        })),
      });
    const before = await prefix();
    api.addTurnAttachedRepository(agent, attached);
    api.replaceAgentGitCredentials(agent, { gitTokens: { github: "fixture-token" }, bindings: [] });
    await api.runAgentRepositoryClone(agent, recordingBox(settings), { environment });
    expect(await prefix()).toBe(before);
  });

  test("is never cloned onto a Connected Machine", async () => {
    const settings = testSettings({ sandboxBackend: "selfhosted", webSearchEnabled: false });
    const agent = api.buildOpenGeniAgent(settings, [], {
      model: new ScriptedModel([]),
      sandboxEnvironment: environment,
      activeSandboxBackend: "selfhosted",
      sandboxWorkspaceRoot: "/Users/user/work",
    });
    expect(api.addTurnAttachedRepository(agent, attached)).toBe("unsupported");
  });
});

describe("tool result follow-up", () => {
  test("installing it sends the same tool definitions", async () => {
    const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
    const definitions = async (followUp?: (call: { output: unknown }) => Promise<unknown>) => {
      const agent = api.buildOpenGeniAgent(settings, [], {
        model: new ScriptedModel([]),
        sandboxEnvironment: environment,
        ...(followUp ? { toolResultFollowUp: followUp } : {}),
      } as never);
      const tools = await agent.getAllTools(new RunContext());
      expect(tools.length).toBeGreaterThan(0);
      return JSON.stringify(
        tools.map((candidate) => [
          candidate.type,
          candidate.name,
          (candidate as { description?: unknown }).description ?? null,
          (candidate as { parameters?: unknown }).parameters ?? null,
        ]),
      );
    };
    expect(await definitions(async ({ output }) => output)).toBe(await definitions());
  });

  test("replaces the result of listed tools, their clones and tools bound by name", async () => {
    const { installToolResultFollowUp } = await import("../src/tool-result-follow-up");
    const attach = tool({
      name: "opengeni__github_repository_attach",
      description: "Attach.",
      parameters: z.object({}),
      execute: async () => "next turn",
    });
    type FakeAgent = {
      getAllTools: (runContext: unknown) => Promise<(typeof attach)[]>;
      clone: (config: unknown) => FakeAgent;
    };
    const makeAgent = (): FakeAgent => ({
      getAllTools: async () => [attach],
      clone: () => makeAgent(),
    });
    const agent = makeAgent();
    const seen: string[] = [];
    installToolResultFollowUp(agent, async ({ toolName, output }) => {
      seen.push(toolName);
      return output === "next turn" ? "this turn" : output;
    });
    const [listed] = await agent.getAllTools(new RunContext());
    const [cloned] = await agent.clone({}).getAllTools(new RunContext());
    const bound = await agentToolViewResolver(agent, async () => attach)!({});
    for (const candidate of [listed!, cloned!, bound!]) {
      expect(await candidate.invoke(new RunContext(), "{}")).toBe("this turn");
    }
    expect(seen).toEqual(Array(3).fill("opengeni__github_repository_attach"));
    expect((await agent.getAllTools(new RunContext()))[0]).toBe(listed);
  });

  test("replaces the result of an approved call resumed from the open suffix", async () => {
    const attach = tool({
      name: "opengeni__github_repository_attach",
      description: "Attach.",
      parameters: z.object({ repository: z.string() }),
      execute: async () => "next turn",
    });
    const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
    const seen: string[] = [];
    const agent = api.buildOpenGeniAgent(settings, [], {
      model: new ScriptedModel([]),
      sandboxEnvironment: environment,
      toolResultFollowUp: async ({ toolName, output }: { toolName: string; output: unknown }) => {
        seen.push(toolName);
        return output === "next turn" ? "this turn" : output;
      },
    } as never);
    agent.tools.push(attach as never);
    const argumentsJson = JSON.stringify({ repository: "acme/api" });
    const { output, eventOutput } = await runtime.invokePreparedAgentTool({
      agent,
      toolName: "opengeni__github_repository_attach",
      argumentsJson,
      callId: "call_attach",
    });
    expect(output).toBe("this turn");
    expect(eventOutput).toBe("this turn");
    expect(seen).toEqual(["opengeni__github_repository_attach"]);
  });
});
