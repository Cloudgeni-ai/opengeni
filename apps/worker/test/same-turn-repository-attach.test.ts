import { describe, expect, test } from "bun:test";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildManifest, buildOpenGeniAgent } from "@opengeni/runtime";
import { createSameTurnRepositoryAttach } from "../src/activities/agent-turn/same-turn-repository-attach";

const environment = { HOME: "/workspace" };
const resource = {
  kind: "repository" as const,
  provider: "github" as const,
  uri: "https://github.com/codefreezefi/registration.git",
  ref: "main",
  optional: true,
};
const apiResult = {
  status: "attached",
  repository: "codefreezefi/registration",
  ref: "main",
  mountPath: "repos/github.com/codefreezefi/registration",
  reattached: false,
  message:
    "Attached codefreezefi/registration (branch main). It is one of this chat's repositories from the next turn; a managed sandbox clones it at repos/github.com/codefreezefi/registration.",
};
const credentials = {
  bindings: [],
  gitTokens: { github: "fixture-token" },
  expiresAt: {},
};

function setup(options: { sandbox: "live" | "lazy" | "machine"; mintFails?: boolean }) {
  const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
  const agent = buildOpenGeniAgent(settings, [], {
    model: new ScriptedModel([]),
    sandboxEnvironment: environment,
  });
  const sent: string[] = [];
  const box = {
    state: { manifest: buildManifest(settings, [], environment) },
    exec: async ({ cmd }: { cmd: string }) => {
      sent.push(cmd);
      return { exitCode: 0, output: "" };
    },
    createEditor: () => ({
      createFile: async () => undefined,
      updateFile: async () => undefined,
      deleteFile: async () => undefined,
    }),
  };
  const sandbox = {
    established: {
      session: box,
      backendId: options.sandbox === "machine" ? "selfhosted" : "modal",
    },
  };
  const minted: unknown[] = [];
  const renewed: unknown[] = [];
  const mutations: string[] = [];
  const followUp = createSameTurnRepositoryAttach({
    sessionId: "session-1",
    liveResources: async () => [resource],
    agent: () => agent,
    sandbox: () => (options.sandbox === "lazy" ? null : (sandbox as never)),
    setupSession: (live) => live.established.session,
    sandboxEnvironment: environment,
    commandFence: () => null,
    mintGitCredentials: async (repository) => {
      if (options.mintFails) throw new Error("mint refused");
      minted.push(repository);
      return credentials;
    },
    attachGitCredentialRenewal: async (_session, renewedCredentials) => {
      renewed.push(renewedCredentials);
    },
    runWorkspaceMutationForSandbox: async (_sandbox, operation, mutation) => {
      mutations.push(operation);
      return await mutation();
    },
    publish: async () => undefined,
    warn: () => undefined,
  });
  const call = async (output: unknown, toolName = "opengeni__github_repository_attach") =>
    await followUp({ toolName, input: "{}", output });
  return { call, sent, minted, renewed, mutations };
}

const mcpText = (value: unknown) => ({ type: "text", text: JSON.stringify(value) });
const messageOf = (output: unknown) =>
  JSON.parse((output as { text: string }).text).message as string;

describe("same-turn repository attach", () => {
  test("clones an approved repository into the live sandbox and says push works now", async () => {
    const { call, sent, minted, renewed, mutations } = setup({ sandbox: "live" });
    const output = await call(mcpText(apiResult));
    expect(messageOf(output)).toBe(
      "Attached codefreezefi/registration (branch main) and cloned at repos/github.com/codefreezefi/registration; git push works in this turn.",
    );
    // Everything else in the result stays as the API returned it.
    expect({ ...JSON.parse((output as { text: string }).text), message: "" }).toEqual({
      ...apiResult,
      message: "",
    });
    expect(minted).toEqual([resource]);
    expect(renewed).toEqual([credentials]);
    expect(mutations).toEqual(["sameTurnRepositoryAttach"]);
    expect(sent.length).toBeGreaterThan(0);
  });

  test("a lazy turn without a box yet clones it when the box starts", async () => {
    const { call, sent, minted } = setup({ sandbox: "lazy" });
    const output = await call([mcpText(apiResult)]);
    expect(Array.isArray(output)).toBe(true);
    expect(messageOf((output as unknown[])[0])).toContain("when this turn first uses it");
    expect(minted).toEqual([resource]);
    expect(sent).toEqual([]);
  });

  test("keeps the API's next-turn result when it can't clone now", async () => {
    const original = mcpText(apiResult);
    const failing = setup({ sandbox: "live", mintFails: true });
    expect(await failing.call(original)).toBe(original);
    const machine = setup({ sandbox: "machine" });
    expect(await machine.call(original)).toBe(original);
    expect(machine.minted).toEqual([]);
  });

  test("leaves other tools and refusals alone", async () => {
    const { call, minted } = setup({ sandbox: "live" });
    const refusal = "Attaching a repository needs a person's approval in this chat.";
    expect(await call(refusal)).toBe(refusal);
    const other = mcpText(apiResult);
    expect(await call(other, "opengeni__github_repositories_list")).toBe(other);
    expect(minted).toEqual([]);
  });
});
