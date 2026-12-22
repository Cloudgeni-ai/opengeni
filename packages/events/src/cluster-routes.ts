// Watches the NATS cluster around this process's connection and decides when
// the event bus must tell its subscribers to catch up from Postgres.
//
// Core NATS drops the messages that cross a broken route between two servers
// without disconnecting any client. A server tells its clients about route
// changes only through the server list it advertises (INFO connect_urls), so
// this compares each advertised list with the previous one itself: nats.js's
// own added/deleted never mention the client's current or configured server.

export type ClusterRecoveryCause = "reconnect" | "route_change" | "partition";

export type ClusterInfo = { cluster?: unknown; connect_urls?: unknown } | undefined;

export type ClusterRouteWatchOptions = {
  /** The connected server's latest INFO. */
  info: () => ClusterInfo;
  /** Tell subscribers to catch up; `counted` is false for a settled follow-up. */
  signal: (cause: ClusterRecoveryCause, counted: boolean) => void;
  warn: (message: string, attributes: Record<string, unknown>) => void;
  /** Servers the connected server advertises (1 when it is not clustered). */
  onClusterServers?: ((servers: number) => void) | undefined;
  /** First settle after a change; it doubles per flapping window, up to 16 times. */
  settleMs: number;
  /** Base interval of catch-ups while peers are missing; each waits 1-2 times it. */
  partitionRecoveryMs: number;
  /** Jitter source in [0, 1), so processes on one server don't read at once. */
  random: () => number;
};

const MAX_SETTLE_BACKOFF = 16;
// Partition catch-ups before the missing servers are taken as gone for good
// (a cluster scaled down without restarting the survivors): 40 at 15-30 s is
// 10 to 20 minutes, well past any drain or upgrade.
const MAX_PARTITION_CATCH_UPS = 40;

export function createClusterRouteWatch(options: ClusterRouteWatchOptions) {
  let closed = false;
  const advertisedNow = (): Set<string> => {
    const urls = options.info()?.connect_urls;
    return new Set(Array.isArray(urls) ? urls.filter((url) => typeof url === "string") : []);
  };
  const clustered = () => Boolean(options.info()?.cluster);

  let advertised = advertisedNow();
  // The most servers advertised since this connection (re)started; fewer
  // means routes to peers are missing.
  let peak = advertised.size;

  // Settled recoveries: changes inside one window share its signal, and a
  // change after the window opened earns one more signal a full settle later,
  // so the last change is always covered. A route that keeps flapping backs
  // off instead of catching up every second.
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let settledCause: ClusterRecoveryCause | undefined;
  // The cause of a change that arrived while a window was already pending;
  // it is counted on the window that follows.
  let nextWindowCause: ClusterRecoveryCause | undefined;
  let changedDuringSettle = false;
  let flappingWindows = 0;
  const armSettle = () => {
    const backoff = Math.min(2 ** flappingWindows, MAX_SETTLE_BACKOFF);
    settleTimer = setTimeout(
      () => {
        settleTimer = null;
        const cause = settledCause;
        settledCause = undefined;
        options.signal(cause ?? "route_change", cause !== undefined);
        if (changedDuringSettle && !closed) {
          changedDuringSettle = false;
          settledCause = nextWindowCause;
          nextWindowCause = undefined;
          flappingWindows += 1;
          armSettle();
        } else {
          flappingWindows = 0;
        }
      },
      options.settleMs * backoff * (1 + options.random()),
    );
    (settleTimer as { unref?: () => void }).unref?.();
  };
  const scheduleSettled = (cause?: ClusterRecoveryCause) => {
    if (closed) return;
    settledCause ??= cause;
    if (settleTimer) {
      changedDuringSettle = true;
      nextWindowCause ??= cause;
      return;
    }
    armSettle();
  };

  // While peers are missing, messages to and from them are dropped for as
  // long as that lasts, and no further change may come. Catch up periodically
  // until they return.
  let partitionTimer: ReturnType<typeof setTimeout> | null = null;
  let partitionCatchUps = 0;
  const armPartition = () => {
    partitionTimer = setTimeout(
      () => {
        partitionTimer = null;
        if (closed) return;
        options.signal("partition", true);
        partitionCatchUps += 1;
        if (partitionCatchUps >= MAX_PARTITION_CATCH_UPS) {
          options.warn("NATS servers missing this long are taken as removed from the cluster", {
            label: "event-bus",
            servers: advertised.size,
            expected: peak,
          });
          peak = advertised.size;
          return;
        }
        armPartition();
      },
      options.partitionRecoveryMs * (1 + options.random()),
    );
    (partitionTimer as { unref?: () => void }).unref?.();
  };
  let warnedHiddenPeers = false;
  const observe = () => {
    const isClustered = clustered();
    options.onClusterServers?.(isClustered ? advertised.size : 1);
    // A clustered server advertising nobody has no routes yet, or hides its
    // peers (cluster no_advertise); either way route loss is invisible.
    const hidden = isClustered && advertised.size === 0;
    if (hidden && !warnedHiddenPeers) {
      options.warn(
        "NATS server advertises no cluster servers; cross-server route loss is undetectable",
        {
          label: "event-bus",
          remedy:
            "check its routes to peers, and that cluster no_advertise is false (deploy/stacks/official-nats.ha.values.yaml)",
        },
      );
    }
    warnedHiddenPeers = hidden;
    const missing = isClustered && advertised.size < peak;
    if (missing && !partitionTimer && !closed) {
      partitionCatchUps = 0;
      options.warn(
        "NATS server is missing routes to peers; catching up periodically until they return",
        {
          label: "event-bus",
          servers: advertised.size,
          expected: peak,
        },
      );
      armPartition();
    } else if (!missing && partitionTimer) {
      clearTimeout(partitionTimer);
      partitionTimer = null;
    }
  };
  observe();

  return {
    /** The connected server sent a new INFO while this connection is up. */
    infoUpdated() {
      if (closed) return;
      const next = advertisedNow();
      let added = 0;
      let removed = 0;
      for (const url of next) if (!advertised.has(url)) added += 1;
      for (const url of advertised) if (!next.has(url)) removed += 1;
      advertised = next;
      peak = Math.max(peak, next.size);
      if (added + removed > 0) {
        options.warn("NATS cluster routes changed; catching up from durable state", {
          label: "event-bus",
          serversAdded: added,
          serversRemoved: removed,
        });
        scheduleSettled("route_change");
      }
      observe();
    },
    /** This connection came back, possibly on another server. */
    reconnected() {
      if (closed) return;
      // The immediate catch-up covers a settled recovery still pending; a
      // genuine route change in it keeps its count on the follow-up.
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      const pendingCause = settledCause ?? nextWindowCause;
      settledCause = undefined;
      nextWindowCause = undefined;
      changedDuringSettle = false;
      flappingWindows = 0;
      options.signal("reconnect", true);
      advertised = advertisedNow();
      peak = advertised.size;
      // In a cluster, catch up once more after the new server has passed this
      // client's subscriptions to its peers.
      if (clustered() || pendingCause) scheduleSettled(pendingCause);
      observe();
    },
    close() {
      closed = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (partitionTimer) clearTimeout(partitionTimer);
      settleTimer = null;
      partitionTimer = null;
    },
  };
}
