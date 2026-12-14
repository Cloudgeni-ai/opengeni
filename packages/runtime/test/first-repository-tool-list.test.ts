// Regression (December 2026): a chat's first repository (picked, named in a
// message, or attached by the agent) added `repository_skill_read` to the
// request's tools, so that request missed the provider's prompt cache. From
// first-request tools revision 3 a sandbox chat lists the reader from its
// first request, so the tool list is the same before and after.
import { describe, expect, test } from "bun:test";
import { Manifest } from "@openai/agents/sandbox";
import {
  allAgentCapabilities,
  type ResolvedAgentConfig,
  type ResourceRef,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent } from "../src/index";

const REPOSITORY: ResourceRef = { kind: "repository", uri: "https://github.com/acme/app" };
const agentConfig: ResolvedAgentConfig = {
  version: 1,
  from: "all",
  capabilities: allAgentCapabilities(),
  unavailable: [],
  identity: null,
  renderer: "opengeni",
  source: "request",
};
const settings = testSettings({ sandboxBackend: "docker" });

type ToolLike = { type: string; name: string; description?: string; parameters?: unknown };
type CapabilityLike = {
  bind: (session: unknown) => CapabilityLike;
  tools?: () => ToolLike[];
  instructions?: () => Promise<string | null>;
};

function capabilities(resources: ResourceRef[], firstRequestToolsRevision: number) {
  const agent = buildOpenGeniAgent(settings, resources, {
    agentConfig,
    ...(firstRequestToolsRevision > 0 ? { firstRequestToolsRevision } : {}),
  }) as unknown as { capabilities: CapabilityLike[] };
  // Bound as a run binds them, to a box that fails anything it is asked.
  const refuse = () => {
    throw new Error("touched the sandbox");
  };
  const session = {
    state: { manifest: new Manifest({ root: "/workspace" }) },
    createEditor: () => ({ createFile: refuse, updateFile: refuse, deleteFile: refuse }),
    exec: refuse,
    execCommand: refuse,
    listDir: refuse,
    readFile: refuse,
  };
  return agent.capabilities.map((capability) => capability.bind(session));
}

/** Every capability tool's definition, in request order. */
function definitions(resources: ResourceRef[], revision: number): string[] {
  return capabilities(resources, revision)
    .flatMap((capability) => capability.tools?.() ?? [])
    .map((tool) =>
      JSON.stringify({
        type: tool.type,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }),
    );
}

function reader(resources: ResourceRef[], revision: number) {
  for (const capability of capabilities(resources, revision)) {
    const tool = capability.tools?.().find((entry) => entry.name === "repository_skill_read");
    if (tool) return { capability, tool };
  }
  return null;
}

describe("the chat's first repository and the tool list", () => {
  test("revision 3 lists the reader before a repository, with the same definition and place", () => {
    const before = definitions([], 3);
    const after = definitions([REPOSITORY], 3);
    expect(before.some((entry) => entry.includes('"repository_skill_read"'))).toBe(true);
    expect(after).toEqual(before);
  });

  test("earlier sessions keep their tool list: the reader comes with the first repository", () => {
    expect(reader([], 2)).toBeNull();
    expect(reader([REPOSITORY], 2)).not.toBeNull();
  });

  test("without a repository the reader adds no notice and reads nothing", async () => {
    const found = reader([], 3)!;
    expect(await found.capability.instructions?.()).toBeNull();
    // The bound box fails anything it is asked, so a read that touched the
    // workspace would report that instead.
    const invoke = (found.tool as unknown as { invoke: (c: unknown, i: string) => unknown }).invoke;
    expect(
      String(
        await invoke(
          undefined,
          JSON.stringify({ skill: "repository:.agents/skills/example/SKILL.md" }),
        ),
      ),
    ).toContain("This chat has no repository attached, so it has no repository skills.");
  });
});
