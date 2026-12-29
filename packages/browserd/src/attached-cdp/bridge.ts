import {
  AttachedBrowserBridgeClient,
  AttachedBrowserBridgeError,
  type AttachedBrowserBridgeOptions,
} from "../attached-bridge";
import type { AttachedChromeCdpConnection } from "../attached-cdp";
import type { CdpEvent } from "../cdp";

export type AttachedTab = {
  id: string;
  title: string;
  url: string | null;
  active: boolean;
  controllable: boolean;
  /** Null when the extension does not say. */
  windowId: number | null;
  /** Whether Chrome unloaded the tab's page to save memory. */
  discarded: boolean;
};

export type BridgeDebuggerEvent = {
  sequence: number;
  tabId: string;
  sessionId: string | null;
  method: string;
  params: Record<string, unknown>;
};

export type EventListener = (event: CdpEvent) => void;

export type AttachedBrowserBridgeTransport = Pick<AttachedBrowserBridgeClient, "request" | "close">;

/** Opens one bridge connection to an attached browser profile. Tests
 * substitute a bridge to a fixture browser. */
export type AttachedBrowserBridgeConnector = (
  options: AttachedBrowserBridgeOptions,
) => Promise<AttachedBrowserBridgeTransport & { readonly closed?: boolean }>;

export const connectAttachedBrowserBridge: AttachedBrowserBridgeConnector = async (options) =>
  await AttachedBrowserBridgeClient.connect(options);

/**
 * Chrome keeps one debugger attachment per tab for the extension, whichever
 * session asked for it, and detaching it ends it for every session. Each
 * connection in this process records the tabs it holds here, so releasing a
 * tab detaches Chrome's debugger only once no other session still holds it.
 * Keyed by browser profile connection (device and connection generation).
 * Controllers of other workspaces run in processes of their own; the agent,
 * which relays every controller's requests, does the same across them.
 */
export const debuggerHolders = new Map<string, Set<AttachedChromeCdpConnection>>();

export function holderKey(scope: string, tabId: string): string {
  return `${scope}\u0000${tabId}`;
}

export function attachmentScope(deviceId: string, connectionGeneration: string): string {
  return `${deviceId}\u0000${connectionGeneration}`;
}

/** Whether a live session in this process holds Chrome's debugger on a tab. */
export function attachedDebuggerHeld(
  deviceId: string,
  connectionGeneration: string,
  tabId: string,
): boolean {
  const holders = debuggerHolders.get(
    holderKey(attachmentScope(deviceId, connectionGeneration), tabId),
  );
  return holders !== undefined && holders.size > 0;
}

/** One owner-local bridge connection that outlives a lost socket. A request
 * in flight when the socket closed still fails, since its effect is unknown;
 * the next request reconnects under the same profile fence. A profile that
 * reconnected under a new generation is refused by that fence. */
export class ReconnectingAttachedBridge implements AttachedBrowserBridgeTransport {
  private client: Promise<AttachedBrowserBridgeTransport & { readonly closed?: boolean }> | null;
  private stopped = false;

  private constructor(
    private readonly options: AttachedBrowserBridgeOptions,
    first: AttachedBrowserBridgeTransport & { readonly closed?: boolean },
    private readonly connector: AttachedBrowserBridgeConnector,
  ) {
    this.client = Promise.resolve(first);
  }

  static async connect(
    options: AttachedBrowserBridgeOptions,
    connector: AttachedBrowserBridgeConnector = connectAttachedBrowserBridge,
  ): Promise<ReconnectingAttachedBridge> {
    return new ReconnectingAttachedBridge(options, await connector(options), connector);
  }

  async request<T = unknown>(
    payload: Readonly<Record<string, unknown>>,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.stopped)
      throw new AttachedBrowserBridgeError(
        "transport_failed",
        "attached browser bridge closed by browserd",
        true,
      );
    const pending = (this.client ??= this.connector(this.options));
    let client: AttachedBrowserBridgeTransport & { readonly closed?: boolean };
    try {
      client = await pending;
    } catch (error) {
      if (this.client === pending) this.client = null;
      throw error;
    }
    // Closed while reconnecting: nothing may be dispatched after close.
    if (this.stopped) {
      client.close();
      throw new AttachedBrowserBridgeError(
        "transport_failed",
        "attached browser bridge closed by browserd",
        true,
      );
    }
    try {
      return await client.request<T>(payload, options);
    } catch (error) {
      if (client.closed && this.client === pending) this.client = null;
      throw error;
    }
  }

  close(): void {
    this.stopped = true;
    const pending = this.client;
    this.client = null;
    void pending?.then(
      (client) => client.close(),
      () => undefined,
    );
  }
}
