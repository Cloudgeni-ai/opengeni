import type { SandboxSessionLike } from "@openai/agents/sandbox";
import { errorMessage } from "@opengeni/contracts/values";
import { azureCliLoginCommand } from "../sandbox/azure-cli-config";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";

export function hasAzureServicePrincipal(environment: Record<string, string>): boolean {
  const clientId = environment.AZURE_CLIENT_ID || environment.ARM_CLIENT_ID;
  const clientSecret = environment.AZURE_CLIENT_SECRET || environment.ARM_CLIENT_SECRET;
  const tenantId = environment.AZURE_TENANT_ID || environment.ARM_TENANT_ID;
  return Boolean(clientId && clientSecret && tenantId);
}

export async function runAzureCliLoginHook(
  session: SandboxSessionLike,
  context: SandboxLifecycleHookContext = { environment: {} },
): Promise<void> {
  const payload = {
    name: "azure-cli-login",
    command: "az login --service-principal",
  };
  await context.onRuntimeEvent?.({
    type: "sandbox.operation.started",
    payload,
  });
  try {
    const result = await runSandboxLifecycleCommand(
      session,
      {
        cmd: azureCliLoginCommand(),
        workdir: "/workspace",
        ...(context.runAs ? { runAs: context.runAs } : {}),
        yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
        maxOutputTokens: 20_000,
      },
      context.commandRunner,
    );
    assertSandboxCommandSucceeded(result, "Azure CLI login hook");
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.completed",
      payload,
    });
  } catch (error) {
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.failed",
      payload: {
        ...payload,
        error: errorMessage(error),
      },
    });
    throw error;
  }
}
