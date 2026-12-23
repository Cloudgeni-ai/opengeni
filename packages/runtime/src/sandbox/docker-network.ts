import type {
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";
import type { ExposedPortEndpoint } from "./stream-port";

export function withDockerNetwork(
  client: SandboxClient,
  network: string | undefined,
): SandboxClient {
  const trimmed = network?.trim();
  if (!trimmed) {
    return client;
  }
  const exactResume = (
    client as SandboxClient & {
      resumeExact?: (state: SandboxSessionState) => Promise<SandboxSessionLike>;
    }
  ).resumeExact;
  const wrapSession = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    const containerId = (session as { state?: { containerId?: unknown } }).state?.containerId;
    if (typeof containerId === "string" && containerId.length > 0) {
      await connectDockerNetwork(trimmed, containerId);
      const portResolver = (
        session as T & {
          resolveExposedPort?: (port: number) => Promise<ExposedPortEndpoint>;
        }
      ).resolveExposedPort;
      if (typeof portResolver === "function") {
        Object.defineProperty(session, "resolveExposedPort", {
          configurable: true,
          enumerable: true,
          writable: true,
          value: async (port: number) =>
            dockerNetworkExposedPortEndpoint(
              containerId,
              port,
              await portResolver.call(session, port),
            ),
        });
      }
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
    ...(exactResume
      ? {
          // Docker's ordinary SDK resume creates a replacement when the exact
          // container is absent. Preserve Opengeni's non-replacing attach path
          // through the network decorator; dropping it would turn an exact
          // recovery probe into a provider mutation.
          resumeExact: async (state: SandboxSessionState) =>
            await wrapSession(await exactResume.call(client, state)),
        }
      : {}),
    ...("attachWorkspaceForDrain" in client && typeof client.attachWorkspaceForDrain === "function"
      ? {
          // A drain handle has no networking or normal execution capability.
          attachWorkspaceForDrain: client.attachWorkspaceForDrain.bind(client),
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

/**
 * Once a Docker sandbox joins the API's network, server-side traffic must use
 * the container's network identity and original port. The SDK's published
 * 127.0.0.1 host port is meaningful only to the Docker host, not to an API
 * process running in another container. Calling the provider resolver first
 * preserves its exposed-port validation.
 */
export function dockerNetworkExposedPortEndpoint(
  containerId: string,
  containerPort: number,
  endpoint: ExposedPortEndpoint,
): ExposedPortEndpoint {
  const host = /^[a-f0-9]{64}$/i.test(containerId) ? containerId.slice(0, 12) : containerId;
  return {
    ...endpoint,
    host,
    port: containerPort,
  };
}

async function connectDockerNetwork(network: string, containerId: string): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("docker", ["network", "connect", network, containerId], {
    encoding: "utf8",
  });
  if (result.status === 0) {
    return;
  }
  const stderr = result.stderr ?? result.error?.message ?? "";
  if (stderr.includes("already exists")) {
    return;
  }
  throw new Error(
    `Failed to connect Docker sandbox container to network ${network}: ${stderr.trim()}`,
  );
}
