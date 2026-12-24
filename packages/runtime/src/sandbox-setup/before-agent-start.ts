import type { Agent } from "@openai/agents";
import type {
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";
import { type Settings, sandboxLifecycleHookIds } from "@opengeni/config";
import { agentActiveSandboxBackend } from "../agent/agent-state";
import {
  sandboxHookOperationPurpose,
  withSandboxOperationPurpose,
} from "../sandbox/operation-purpose";
import { rigCredentialHooksForAgent, unionCredentialHooks } from "./agent-hooks";
import { hasAzureServicePrincipal, runAzureCliLoginHook } from "./azure-login";
import type { SandboxLifecycleHook, SandboxLifecycleHookContext } from "./lifecycle-hooks";

const builtInSandboxLifecycleHooks: Record<string, SandboxLifecycleHook> = {
  "azure-cli-login": {
    id: "azure-cli-login",
    phase: "beforeAgentStart",
    shouldRun: ({ environment }) => hasAzureServicePrincipal(environment),
    run: runAzureCliLoginHook,
  },
};

export function sandboxLifecycleHooksForIds(ids: string[]): SandboxLifecycleHook[] {
  const resolved = ids.map((id) => {
    const hook = builtInSandboxLifecycleHooks[id];
    if (!hook) {
      throw new Error(`Unknown sandbox lifecycle hook ${id}`);
    }
    return hook;
  });
  const seen = new Set<string>();
  return resolved.filter((hook) => {
    if (seen.has(hook.id)) return false;
    seen.add(hook.id);
    return true;
  });
}

function applicableBeforeAgentStartHooks(
  hooks: SandboxLifecycleHook[],
  context: SandboxLifecycleHookContext,
): SandboxLifecycleHook[] {
  return hooks.filter(
    (hook) => hook.phase === "beforeAgentStart" && (hook.shouldRun?.(context) ?? true),
  );
}

/**
 * Run the beforeAgentStart lifecycle hooks directly against an already-live box.
 *
 * The create/resume decoration (withSandboxLifecycleHooks) is structurally blind to
 * the PROVIDED-session path: when runStream hands the SDK a live `session`
 * (runOptions.sandbox.session — the lease-owned box resolved by the turn activity),
 * SandboxRuntimeManager uses it as-is and never calls client.create/resume, so a
 * wrapper around those methods never fires. Callers on that path invoke this
 * before starting the run so the box still gets its beforeAgentStart preparation
 * (repository clone + B1 askpass/token-file seed, azure-cli-login).
 */
export async function runBeforeAgentStartHooks(
  session: SandboxSessionLike,
  hooks: SandboxLifecycleHook[],
  context: SandboxLifecycleHookContext,
): Promise<void> {
  await runApplicableBeforeAgentStartHooks(
    session,
    applicableBeforeAgentStartHooks(hooks, context),
    context,
  );
}

/**
 * Each hook costs at least one provider round trip, so independent hooks start
 * at once and overlap the ordered ones; ordered hooks still run one after
 * another and stop at the first failure. Setup waits for every started hook,
 * then reports the failure of the earliest hook in declaration order, so the
 * error does not depend on which round trip happened to finish first.
 */
async function runApplicableBeforeAgentStartHooks(
  session: SandboxSessionLike,
  hooks: SandboxLifecycleHook[],
  context: SandboxLifecycleHookContext,
): Promise<void> {
  const runHook = (hook: SandboxLifecycleHook): Promise<void> => {
    const run = () =>
      withSandboxOperationPurpose(sandboxHookOperationPurpose(hook.id), () =>
        hook.run(session, context),
      );
    const phase =
      hook.id === "codemode-client"
        ? "client_readiness"
        : hook.id === "codemode-token"
          ? "credential_seed"
          : hook.id === "azure-cli-login"
            ? "credential_hooks"
            : hook.id === "artifact-runtime-doctor"
              ? "artifact_runtime"
              : null;
    return phase && context.measureSetup ? context.measureSetup(phase, run) : run();
  };
  if (!hooks.some((hook) => hook.independent)) {
    for (const hook of hooks) await runHook(hook);
    return;
  }
  const failures = new Map<SandboxLifecycleHook, unknown>();
  const record = (hook: SandboxLifecycleHook) => (error: unknown) => {
    failures.set(hook, error);
  };
  const independent = hooks
    .filter((hook) => hook.independent)
    .map((hook) => runHook(hook).catch(record(hook)));
  const ordered = (async () => {
    for (const hook of hooks) {
      if (hook.independent) continue;
      try {
        await runHook(hook);
      } catch (error) {
        record(hook)(error);
        return;
      }
    }
  })();
  await Promise.all([...independent, ordered]);
  for (const hook of hooks) {
    if (failures.has(hook)) throw failures.get(hook);
  }
}

export function withSandboxLifecycleHooks(
  client: SandboxClient,
  hooks: SandboxLifecycleHook[],
  context: SandboxLifecycleHookContext,
): SandboxClient {
  const beforeAgentStartHooks = applicableBeforeAgentStartHooks(hooks, context);
  if (beforeAgentStartHooks.length === 0) {
    return client;
  }
  const seen = new WeakSet<object>();
  const wrapSession = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    if (typeof session === "object" && session !== null && !seen.has(session)) {
      await runApplicableBeforeAgentStartHooks(session, beforeAgentStartHooks, context);
      seen.add(session);
    }
    return session;
  };
  const wrapped: SandboxClient = {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) =>
            await wrapSession(await (client.create as any)(...args)),
        }
      : {}),
    ...(client.resume
      ? {
          resume: async (state: SandboxSessionState) =>
            await wrapSession(await client.resume!(state)),
        }
      : {}),
    ...(client.delete
      ? {
          delete: async (state: SandboxSessionState) => await client.delete!(state),
        }
      : {}),
    ...(client.serializeSessionState
      ? {
          serializeSessionState: async (state: SandboxSessionState, options) =>
            await client.serializeSessionState!(state, options),
        }
      : {}),
    ...(client.canPersistOwnedSessionState
      ? {
          canPersistOwnedSessionState: async (state: SandboxSessionState) =>
            await client.canPersistOwnedSessionState!(state),
        }
      : {}),
    ...(client.canReusePreservedOwnedSession
      ? {
          canReusePreservedOwnedSession: async (state: SandboxSessionState) =>
            await client.canReusePreservedOwnedSession!(state),
        }
      : {}),
    ...(client.deserializeSessionState
      ? {
          deserializeSessionState: async (state: Record<string, unknown>) =>
            await client.deserializeSessionState!(state),
        }
      : {}),
  };
  return wrapped;
}

/**
 * Whether the `azure-cli-login` hook signs in on this run's sandbox: named by
 * the deployment's preparation profiles or the Sandbox Environment, with a
 * service principal configured, and never on a Connected Machine. The agent's
 * commands then select the hook's sign-in directory, which is outside the
 * workspace (sandbox/azure-cli-config.ts).
 */
export function azureCliLoginAppliesToRun(
  agent: Agent<any, any>,
  settings: Settings,
  environment: Record<string, string>,
): boolean {
  if (agentActiveSandboxBackend.get(agent) === "selfhosted") return false;
  return azureCliLoginConfiguredForRun(agent, settings, environment);
}

/** Whether the `azure-cli-login` hook is configured for this run's managed boxes. */
export function azureCliLoginConfiguredForRun(
  agent: Agent<any, any>,
  settings: Settings,
  environment: Record<string, string>,
): boolean {
  return unionCredentialHooks(
    sandboxLifecycleHooksForIds(sandboxLifecycleHookIds(settings)),
    rigCredentialHooksForAgent(agent),
  ).some((hook) => hook.id === "azure-cli-login" && (hook.shouldRun?.({ environment }) ?? true));
}
