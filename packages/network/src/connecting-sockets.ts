/** The part of a socket this module needs. */
export type ConnectingSocket = { destroy(error?: Error): unknown };

type ConnectCallback = (error: Error | null, socket?: unknown) => void;
type Connector = (options: Record<string, unknown>, callback: ConnectCallback) => unknown;

/**
 * Wrap an undici connector so the sockets still connecting can be ended.
 * Destroying an undici dispatcher ends only connected sockets: a connect still
 * in progress (an unreachable host that drops packets) runs on until undici's
 * own connect timeout. `abandon` destroys those sockets, which fails their
 * connect with `error`; a socket leaves the set as soon as its connect settles.
 */
export function trackConnectingSockets(connector: Connector): {
  connect: Connector;
  abandon: (error: Error) => void;
} {
  const connecting = new Set<ConnectingSocket>();
  return {
    connect: (options, callback) => {
      let settled = false;
      let socket: ConnectingSocket | undefined;
      socket = connector(options, (error, connected) => {
        settled = true;
        if (socket) connecting.delete(socket);
        callback(error, connected);
      }) as ConnectingSocket | undefined;
      if (socket && !settled) connecting.add(socket);
      return socket;
    },
    abandon: (error) => {
      const sockets = [...connecting];
      connecting.clear();
      for (const socket of sockets) socket.destroy(error);
    },
  };
}
