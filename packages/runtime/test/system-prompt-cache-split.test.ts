import { describe, expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import {
  allAgentCapabilities,
  skillCatalogContextItem,
  type ResolvedAgentConfig,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { inspectPersistentAgentInstructions } from "../src";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import { withModelCallLifecycle } from "../src/model-call-lifecycle";
import { applyPromptEpoch } from "../src/model-request-capture";
import { applyClaudeCodeIdentity } from "../src/claude-code-identity";
import { applyPromptEpochPrefix, promptEpochPrefix } from "../src/prompt-epoch";
import { anthropicCompactionRequest } from "../src/anthropic-compaction";
import {
  prepareAnthropicSystemSplit,
  splitStableSystemPromptPrefix,
} from "../src/system-prompt-cache-prefix";

const agentConfig: ResolvedAgentConfig = {
  version: 1,
  from: "all",
  capabilities: allAgentCapabilities(),
  unavailable: [],
  identity: null,
  renderer: "opengeni",
  source: "request",
};
const provider = { anthropic: { cacheTtl: "5m" as const } } as never;
const cache = { type: "ephemeral", ttl: "5m" };

type Render = ReturnType<typeof inspectPersistentAgentInstructions>;

function instructions(governance: string, extra: Record<string, unknown> = {}): Render {
  return inspectPersistentAgentInstructions(testSettings({ sandboxBackend: "docker" }), {
    agentConfig,
    workspaceGovernance: `# Accepted Agent learning settings\n\nKnowledge: Review first.\n\n${governance}`,
    codemodeAvailable: true,
    ...extra,
  });
}

function prepared(render: Render | string, input: ModelRequest["input"]) {
  return prepareAnthropicSystemSplit(
    {
      input,
      systemInstructions: typeof render === "string" ? render : render.composed,
      modelSettings: {},
      tools: [
        {
          type: "function",
          name: "lookup",
          description: "Lookup",
          parameters: { type: "object", properties: {} },
          strict: false,
        },
      ],
      handoffs: [],
      outputType: "text",
      tracing: false,
    } as ModelRequest,
    typeof render === "string" ? undefined : render.stablePrefix,
  );
}

function split(render: Render) {
  return splitStableSystemPromptPrefix(prepared(render, firstTurn));
}

function body(render: Render | string, input: ModelRequest["input"]) {
  return buildAnthropicRequest(prepared(render, input), "claude-sonnet-5-5", provider, true) as any;
}

const firstTurn: ModelRequest["input"] = [
  { type: "message", role: "user", content: "What is our database port?" },
];
const laterTurn: ModelRequest["input"] = [
  { type: "message", role: "user", content: "What is our database port?" },
  {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Checking." }],
  },
  { type: "message", role: "user", content: "Thanks, and the host?" },
];

function breakpoints(request: any): any[] {
  return [
    ...(request.tools ?? []),
    ...(request.system ?? []),
    ...request.messages.flatMap((message: any) => message.content),
  ].filter((block) => block.cache_control);
}

describe("system prompt cache split", () => {
  test("a prompt without a recorded prefix: one system block with one breakpoint", () => {
    const prompt = "Unrecorded system prompt.";
    const request = body(prompt, firstTurn);
    expect(request.system).toEqual([{ type: "text", text: prompt, cache_control: cache }]);
    expect(request.tools[0].cache_control).toEqual(cache);
    expect(breakpoints(request)).toHaveLength(3);
  });

  test("workspaces share a byte-identical stable block that ends with a breakpoint", () => {
    const a = instructions("Workspace global policy: Answer in Norwegian.");
    const b = instructions("Workspace global policy: Use metric units.");
    const requestA = body(a, firstTurn);
    const requestB = body(b, firstTurn);
    expect(requestA.system).toHaveLength(2);
    expect(requestA.system[0].text).toBe(requestB.system[0].text);
    expect(requestA.system[0].text.length).toBeGreaterThan(20_000);
    expect(requestA.system[0].text).not.toContain("Norwegian");
    expect(requestA.system[0].text).not.toContain("Accepted Agent learning settings");
    expect(requestA.system[1].text).toContain("Norwegian");
    expect(requestA.system.map((block: any) => block.text).join("")).toBe(a.composed);
    expect(requestA.system[0].cache_control).toEqual(cache);
    expect(requestA.system[1].cache_control).toEqual(cache);
    // First request: tools, stable prefix, system end, current history.
    expect(requestA.tools[0].cache_control).toEqual(cache);
    expect(breakpoints(requestA)).toHaveLength(4);
  });

  test("a later request stays within four breakpoints by dropping the tools one", () => {
    const prompt = instructions("Workspace global policy: Answer in Norwegian.");
    const request = body(prompt, laterTurn);
    expect(request.system[0].cache_control).toEqual(cache);
    expect(request.system[1].cache_control).toEqual(cache);
    expect(request.tools[0].cache_control).toBeUndefined();
    expect(breakpoints(request)).toHaveLength(4);
  });

  test("leading context channels and the title directive stay in the tail", () => {
    const prompt = instructions("Workspace global policy: Answer in Norwegian.");
    const request = body(
      { ...prompt, composed: `${prompt.composed} Title directive for the first call.` },
      [
        skillCatalogContextItem("Skill index for this workspace.") as never,
        ...(firstTurn as never[]),
      ],
    );
    expect(request.system).toHaveLength(3);
    expect(request.system[0].cache_control).toEqual(cache);
    expect(request.system[1].cache_control).toBeUndefined();
    expect(request.system[2].cache_control).toEqual(cache);
    expect(request.system[1].text).toEndWith("Title directive for the first call.");
    expect(breakpoints(request)).toHaveLength(4);
  });

  test("the sandbox environment and turn attachments move after the stable prefix", () => {
    const plain = instructions("Policy.");
    const withEnvironment = instructions("Policy.", {
      rig: { name: "prod-env-42", version: 3 },
      fileResourceDownloads: [{}],
    });
    const stable = split(withEnvironment)![0];
    expect(stable).not.toContain("prod-env-42");
    expect(withEnvironment.composed.indexOf("prod-env-42")).toBeGreaterThan(stable.length);
    // The environment-free prefix of the same configuration is a superset.
    expect(split(plain)![0].startsWith(stable)).toBe(true);
  });

  test("a sandbox-wrapped prompt splits after the deterministic SDK preamble", () => {
    const prompt = instructions("Policy.");
    const wrapped = `Sandbox base.\n\n# Agent instructions\n\n${prompt.composed}\n\n# Filesystem\n/workspace`;
    const [stable, tail] = split({ ...prompt, composed: wrapped })!;
    expect(stable.startsWith("Sandbox base.\n\n# Agent instructions\n\n")).toBe(true);
    expect(tail).toContain("Policy.");
    expect(tail).toEndWith("/workspace");
  });

  test("legacy (no agent configuration) prompts split after the shared persona", () => {
    const settings = testSettings({
      sandboxBackend: "none",
    });
    const legacy = (governance: string) =>
      inspectPersistentAgentInstructions(settings, { workspaceGovernance: governance });
    const a = split(legacy("Policy A."))!;
    const b = split(legacy("Policy B."))!;
    expect(a[0]).toBe(b[0]);
    expect(a[1]).toContain("Policy A.");
  });

  test("every chat of one agent shares a stable prefix through its instructions", () => {
    const agent = "Answer every question as a pirate.";
    const a = instructions("Workspace global policy: Answer in Norwegian.", {
      agentInstructions: agent,
      sessionInstructions: "Session A",
    });
    const b = instructions("Workspace global policy: Use metric units.", {
      agentInstructions: agent,
      sessionInstructions: "Session B",
    });
    const [stableA, tailA] = split(a)!;
    const [stableB] = split(b)!;
    expect(stableA).toBe(stableB);
    expect(stableA).toEndWith(agent);
    expect(tailA).toContain("Norwegian");
    expect(tailA).not.toContain(agent);
    // Another agent's chats share the platform prefix, not this agent's block.
    const other = instructions("Policy.", { agentInstructions: "Be terse." });
    const [stableOther] = split(other)!;
    expect(stableOther).toEndWith("Be terse.");
    expect(
      stableOther.startsWith(stableA.slice(0, stableA.indexOf("# Instructions for this agent"))),
    ).toBe(true);
  });

  test("a legacy agent chat with the shared persona extends the prefix through its instructions", () => {
    const settings = testSettings({
      sandboxBackend: "none",
    });
    const legacy = (session: string) =>
      inspectPersistentAgentInstructions(settings, {
        agentInstructions: "Answer as a pirate.",
        workspaceMemory: "MEMORY",
        sessionInstructions: session,
      });
    const [stableA, tailA] = split(legacy("Session A"))!;
    const [stableB] = split(legacy("Session B"))!;
    expect(stableA).toBe(stableB);
    expect(stableA).toEndWith("Answer as a pirate.");
    expect(tailA).toContain("Session A");
  });

  test("the Claude subscription billing block adds no breakpoint", () => {
    const prompt = instructions("Policy.");
    const request = body(prompt, laterTurn);
    applyClaudeCodeIdentity(
      request,
      new Headers(),
      new URL("https://api.anthropic.com/v1/messages"),
      { input: laterTurn } as ModelRequest,
      { accountUuid: "00000000-0000-4000-8000-000000000000", deviceId: "device" } as never,
      { sessionId: "00000000-0000-4000-8000-000000000001", promptId: "prompt" },
    );
    expect(request.system).toHaveLength(3);
    expect(request.system[0].cache_control).toBeUndefined();
    expect(breakpoints(request)).toHaveLength(4);
  });

  test("caching off or a whitespace-only tail sends one block", async () => {
    const prompt = instructions("Policy.");
    const off = new AnthropicMessagesModel(
      { anthropic: { cacheTtl: "off" } } as never,
      "claude-sonnet-5-5",
    );
    const request = await withModelCallLifecycle({ stableSystemPrefix: prompt.stablePrefix }, () =>
      applyPromptEpoch(prepared(prompt, firstTurn), off),
    );
    expect(promptEpochPrefix(request).anthropicSystemSplit).toBe(0);
    const uncached = buildAnthropicRequest(request, off.model, off.provider, true);
    expect(uncached.system).toEqual([{ type: "text", text: prompt.composed }]);
    const stable = split(prompt)![0];
    expect(split({ ...prompt, composed: `${stable}\n\n  ` })).toBeUndefined();
  });

  test("other agents cannot supply, extend or evict a request's shared prefix", () => {
    const prompt = instructions("Policy.");
    const stable = split(prompt)![0];
    const longer = `${stable} extended`;
    const composed = `${longer} tail`;
    for (let index = 0; index < 300; index += 1) {
      const other = `${longer}${index}`;
      expect(split({ ...prompt, composed: `${other} tail`, stablePrefix: other })![0]).toBe(other);
    }
    expect(split({ ...prompt, composed, stablePrefix: longer })![0]).toBe(longer);
    expect(split({ ...prompt, composed })![0]).toBe(stable);
    expect(body(composed, firstTurn).system).toHaveLength(1);
  });

  test("an explicitly unsplit epoch stays unsplit even if a later agent can split the identical text", () => {
    const prompt = instructions("Policy.");
    const oneBlock = promptEpochPrefix(prepared(prompt.composed, firstTurn));
    expect(oneBlock.anthropicSystemSplit).toBe(0);
    const fresh = prepared(prompt, laterTurn);
    expect(splitStableSystemPromptPrefix(fresh)).toBeDefined();
    const applied = applyPromptEpochPrefix(fresh, oneBlock);
    const checkpoint = anthropicCompactionRequest([{ role: "user", content: "Summary" }], {
      maxOutputTokens: 100,
      preparedRequest: applied,
      forbidToolCalls: true,
    });
    for (const request of [applied, checkpoint]) {
      const wire = buildAnthropicRequest(request, "claude-sonnet-5-5", provider, true);
      expect(wire.system).toEqual([{ type: "text", text: prompt.composed, cache_control: cache }]);
    }
  });

  test("an invalid offset cannot cut a character, and a fresh offset cannot be applied to old text", () => {
    const request = prepared(instructions("Policy."), laterTurn);
    for (const anthropicSystemSplit of [undefined, -1, 2, 100]) {
      const epoch = {
        instructions: "a🧭b",
        tools: [],
        ...(anthropicSystemSplit !== undefined ? { anthropicSystemSplit } : {}),
      };
      const applied = applyPromptEpochPrefix(request, epoch);
      expect(splitStableSystemPromptPrefix(applied)).toBeUndefined();
    }
  });
});
