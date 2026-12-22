import type {
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";

/**
 * Observe each real SDK-owned sandbox exactly once, after all inner client
 * decorators have completed and before the SDK can issue its first operation.
 */
export function withSandboxSessionReady(
  client: SandboxClient,
  callback: (session: SandboxSessionLike) => Promise<void> | void,
): SandboxClient {
  const completed = new WeakSet<object>();
  const ready = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    if (typeof session === "object" && session !== null && !completed.has(session)) {
      await callback(session);
      completed.add(session);
    }
    return session;
  };
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) => await ready(await (client.create as any)(...args)),
        }
      : {}),
    ...(client.resume
      ? {
          resume: async (state: SandboxSessionState) => await ready(await client.resume!(state)),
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
}
