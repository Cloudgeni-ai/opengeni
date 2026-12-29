import {
  BrowserControlRequestError,
  BrowserControlTransportError,
  exposedPortAllowsHostFetch,
  exposedPortEndpointFromUrl,
} from "@opengeni/runtime/sandbox";
import type { InteractionPlacement } from "@opengeni/contracts";
import type { ChannelAOperation } from "./sandbox/channel-a/types";

/** Modal/Daytona/Blaxel tunnels serve browserd at `/`, so a cached
 * controller-only session can host-fetch JSON. A prefixed proxy may rewrite
 * Authorization, so JSON must stay on an exec-capable in-box curl session. */
export function controllerCacheAllowsHostFetch(url: string): boolean {
  try {
    return exposedPortAllowsHostFetch(exposedPortEndpointFromUrl(url));
  } catch {
    return false;
  }
}

/** Whether a lease-cached controller URL can serve a controller-only
 * session: only a native `/` tunnel can. */
export function controllerCachedUrlIsUsable(url: string): boolean {
  return controllerCacheAllowsHostFetch(url);
}

/** Whether a home sandbox's controller is reached through an exposed port that
 * can be cached on the lease. An agent-native controller (a compute sandbox's
 * agent, like a Connected Machine's) is reached only through the agent session:
 * resolving its "port" would open an agent stream, not an HTTP endpoint. */
export function controllerHasCacheableDataPlane<
  S extends { resolveExposedPort?: unknown; ensureBrowserControl?: unknown },
>(session: S): session is S & { resolveExposedPort: NonNullable<S["resolveExposedPort"]> } {
  return Boolean(session.resolveExposedPort) && !session.ensureBrowserControl;
}

/** Prefer a lease-fenced controller endpoint for the idempotent create path.
 * Only a transport-class failure invalidates the cache and provisions once;
 * semantic failures belong to the caller and must never be replayed. */
export async function withCachedController<C, T>(options: {
  cachedUrl: string | null;
  createCachedClient: (url: string) => C;
  prepareCachedClient?: (client: C) => Promise<void>;
  invalidateCachedUrl: () => Promise<unknown>;
  provisionClient: () => Promise<C>;
  use: (client: C) => Promise<T>;
}): Promise<T> {
  if (options.cachedUrl) {
    try {
      const client = options.createCachedClient(options.cachedUrl);
      await options.prepareCachedClient?.(client);
      return await options.use(client);
    } catch (error) {
      if (!isRetryableControllerTransport(error)) throw error;
      await options.invalidateCachedUrl().catch(() => undefined);
    }
  }
  return await options.use(await options.provisionClient());
}

export function isRetryableControllerTransport(error: unknown): boolean {
  return (
    error instanceof BrowserControlTransportError ||
    (error instanceof BrowserControlRequestError && error.retryable)
  );
}

/** A stopped sidecar needs provisioning on its original, fenced placement.
 * Only reads and journaled actions may recover, once across provider retries.
 * Revalidate controller authority before starting the sidecar. */
export async function withControllerTransportRecovery<T>(options: {
  channelOperation: ChannelAOperation;
  placementKind: InteractionPlacement["kind"];
  recoveryState: { attempted: boolean };
  transportAlreadyFailed: boolean;
  use: () => Promise<T>;
  admitRecovery: () => Promise<void>;
  recover: () => Promise<T>;
}): Promise<T> {
  if (
    (options.channelOperation !== "browser.read" &&
      options.channelOperation !== "browser.action") ||
    options.placementKind !== "sandbox_group" ||
    options.recoveryState.attempted
  ) {
    return await options.use();
  }
  if (!options.transportAlreadyFailed) {
    try {
      return await options.use();
    } catch (error) {
      if (!isRetryableControllerTransport(error)) throw error;
    }
  }
  options.recoveryState.attempted = true;
  await options.admitRecovery();
  return await options.recover();
}
