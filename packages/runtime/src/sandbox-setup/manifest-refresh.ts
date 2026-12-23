import type { Agent } from "@openai/agents";
import {
  Manifest,
  type SandboxClient,
  type SandboxSessionLike,
  type SandboxSessionState,
} from "@openai/agents/sandbox";
import { mergePathGrants } from "./file-downloads";
import type { SandboxLifecycleHookContext } from "./lifecycle-hooks";
import { ensureManifest } from "./manifest";
import { stableJson } from "@opengeni/contracts/values";

export function withManifestRefreshOnResume(
  client: SandboxClient,
  targetManifest: Manifest | undefined,
  context: Pick<SandboxLifecycleHookContext, "onRuntimeEvent"> = {},
): SandboxClient {
  if (!targetManifest || !client.resume) {
    return client;
  }
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) => await (client.create as any)(...args),
        }
      : {}),
    resume: async (state: SandboxSessionState) => {
      const session = await client.resume!(state);
      await applyMissingManifestEntries(session, targetManifest, context);
      return session;
    },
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
}

// OWNED-RESUME manifest refresh. This path runs ONLY for SDK-owned sessions
// (withManifestRefreshOnResume wraps client.resume, which the SDK never calls
// when handed a live provided session — the ownedSandbox branch bypasses this
// entirely). Owned applyManifest MERGES env safely with no guard. Since W1
// (secrets delivery) the manifest env is deployment constants only, so the
// refresh only carries constant/pointer changes to a long-lived owned box (and
// drops any legacy user keys from its state). There is no drift reporting:
// user secrets are resolved per command and never ride the manifest.
export async function applyMissingManifestEntries(
  session: SandboxSessionLike,
  targetManifest: Manifest,
  context: Pick<SandboxLifecycleHookContext, "onRuntimeEvent"> = {},
): Promise<void> {
  const currentManifestValue = (
    session as {
      state?: {
        manifest?:
          | Manifest
          | {
              root?: string;
              entries?: Record<string, any>;
              environment?: Record<string, any>;
            };
      };
    }
  ).state?.manifest;
  const currentManifest = currentManifestValue ? ensureManifest(currentManifestValue) : undefined;
  const target = ensureManifest(targetManifest);
  if (!currentManifest) {
    if (Object.keys(target.entries).length === 0) {
      return;
    }
    throw new Error(
      "Resumed sandbox session cannot apply new manifest entries because current manifest state is unavailable",
    );
  }
  void context;
  if (!session.applyManifest && !session.materializeEntry) {
    if (Object.keys(target.entries).length === 0) {
      return;
    }
    throw new Error(
      "Resumed sandbox session cannot apply new manifest entries because it does not support applyManifest() or materializeEntry()",
    );
  }
  if (Object.keys(target.entries).length === 0) {
    return;
  }
  if (currentManifest.root !== target.root) {
    throw new Error("Cannot apply per-turn resources to a sandbox with a different manifest root");
  }
  const entries: Record<string, any> = {};
  for (const [path, entry] of Object.entries(target.entries)) {
    const existing = (currentManifest.entries as Record<string, unknown>)[path];
    if (existing === undefined) {
      entries[path] = entry;
      continue;
    }
    if (stableJson(existing) !== stableJson(entry)) {
      throw new Error(`Cannot replace existing sandbox manifest entry: ${path}`);
    }
  }
  const environmentChanged =
    stableJson(currentManifest.environment) !== stableJson(target.environment);
  if (environmentChanged && !session.applyManifest) {
    throw new Error(
      "Resumed sandbox session cannot refresh manifest environment because it does not support applyManifest()",
    );
  }
  if (Object.keys(entries).length === 0 && !environmentChanged) {
    return;
  }
  // Carry path grants through manifest rebuilds: since @openai/agents 0.11.0
  // they gate local source materialization, and run states saved before the
  // upgrade have manifests without grants.
  const extraPathGrants = mergePathGrants(currentManifest.extraPathGrants, target.extraPathGrants);
  const delta = new Manifest({
    root: currentManifest.root,
    entries,
    environment: target.environment,
    ...(extraPathGrants.length ? { extraPathGrants } : {}),
  });
  if (session.applyManifest) {
    await session.applyManifest(delta);
  } else {
    for (const [path, entry] of Object.entries(entries)) {
      await session.materializeEntry!({ path, entry });
    }
  }
  (session as { state?: { manifest?: Manifest } }).state!.manifest = new Manifest({
    root: currentManifest.root,
    environment: environmentChanged ? target.environment : currentManifest.environment,
    entries: {
      ...currentManifest.entries,
      ...entries,
    },
    ...(extraPathGrants.length ? { extraPathGrants } : {}),
  });
}

/**
 * ENV PIN for provided sessions (the ownership-inversion turn path): the turn's
 * manifest declares the live box's OWN env, so the agent's manifest describes
 * the box it runs on (lazy setup records materialized directories only when
 * the rest of the manifest matches). The pinned Agents SDK no longer refuses a
 * run over an env difference (a provided session keeps its own env; see
 * patches/@openai%2Fagents-core), so a route that moves after this pin cannot
 * fail a later run of the attempt. Since W1 the manifest env is deployment
 * constants only: fresh constants land at the next cold-create; user secrets
 * ride per command.
 */
export async function pinProvidedSessionManifestEnvironment(
  agent: Agent<any, any>,
  session: SandboxSessionLike,
  context: Pick<SandboxLifecycleHookContext, "onRuntimeEvent"> = {},
): Promise<void> {
  const holder = agent as { defaultManifest?: Manifest };
  const currentManifestValue = (
    session as {
      state?: {
        manifest?:
          | Manifest
          | {
              root?: string;
              entries?: Record<string, any>;
              environment?: Record<string, any>;
            };
      };
    }
  ).state?.manifest;
  if (!holder.defaultManifest || !currentManifestValue) {
    return;
  }
  void context;
  const current = ensureManifest(currentManifestValue);
  const target = ensureManifest(holder.defaultManifest);
  if (stableJson(current.environment ?? {}) === stableJson(target.environment ?? {})) {
    return;
  }
  holder.defaultManifest = new Manifest({
    ...(target.root ? { root: target.root } : {}),
    entries: target.entries,
    environment: current.environment,
    ...(target.extraPathGrants?.length ? { extraPathGrants: target.extraPathGrants } : {}),
  });
}
