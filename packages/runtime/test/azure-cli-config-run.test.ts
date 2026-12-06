import { describe, expect, test } from "bun:test";
import { SandboxAgent } from "@openai/agents/sandbox";
import { functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";

import { azureCliLoginCommand, buildOpenGeniAgent, runAgentStream } from "../src/index";
import { azureCliConfigEnvironmentLine } from "../src/sandbox/azure-cli-config";

// A run against a provided (owned) sandbox whose session only records the
// commands it is asked to run. Nothing executes: no shell, no Azure CLI.

const SERVICE_PRINCIPAL = {
  ARM_CLIENT_ID: "00000000-0000-4000-8000-000000000001",
  ARM_CLIENT_SECRET: "fake-secret-for-tests",
  ARM_TENANT_ID: "00000000-0000-4000-8000-000000000002",
};

async function commandsOfRun(input: {
  profiles: string;
  environment: Record<string, string>;
}): Promise<string[]> {
  const settings = testSettings({
    sandboxBackend: "local",
    webSearchEnabled: false,
    sandboxPreparationProfiles: input.profiles,
  });
  const model = new ScriptedModel([
    { output: [functionCall("exec_command", { cmd: "az group list" })] },
    { outputText: "Done." },
  ]);
  const agent = buildOpenGeniAgent(settings, [], { model, hostedWebSearch: false });
  const commands: string[] = [];
  const record = async (args: { cmd: string }) => {
    commands.push(args.cmd);
    return { exitCode: 0, stdout: "", stderr: "", output: "" };
  };
  const stream = await runAgentStream(agent, "List the resource groups", settings, {
    sandboxEnvironment: input.environment,
    ownedSandbox: {
      client: { backendId: "unix_local", serializeSessionState: async () => ({}) },
      session: {
        state: { manifest: (agent as SandboxAgent).defaultManifest },
        exec: record,
        execCommand: record,
        createEditor: () => ({}),
        listDir: async () => [],
        readFile: async () => "",
        pathExists: async () => false,
        materializeEntry: async () => undefined,
      },
    } as never,
  });
  for await (const event of stream) void event;
  await stream.completed;
  return commands;
}

describe("a run with the azure preparation profile", () => {
  test("signs in outside the workspace and the agent's commands select that sign-in", async () => {
    const commands = await commandsOfRun({ profiles: "azure", environment: SERVICE_PRINCIPAL });
    expect(commands).toContain(azureCliLoginCommand());
    const agentCommand = commands.find((command) => command.includes("az group list"));
    expect(agentCommand?.split("\n")).toContain(azureCliConfigEnvironmentLine());
    // The secret is read from the box's environment by the hook, never
    // written into a command.
    expect(commands.join("\n")).not.toContain(SERVICE_PRINCIPAL.ARM_CLIENT_SECRET);
  });

  test("without a configured service principal nothing changes", async () => {
    const commands = await commandsOfRun({ profiles: "azure", environment: {} });
    expect(commands).not.toContain(azureCliLoginCommand());
    expect(commands.join("\n")).not.toContain("AZURE_CONFIG_DIR");
  });

  test("without the profile nothing changes", async () => {
    const commands = await commandsOfRun({ profiles: "none", environment: SERVICE_PRINCIPAL });
    expect(commands).not.toContain(azureCliLoginCommand());
    expect(commands.join("\n")).not.toContain("AZURE_CONFIG_DIR");
  });
});
