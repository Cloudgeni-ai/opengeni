export type ApiWebSocketConnection = Readonly<{
  attach(socket: ApiWebSocketLike): void;
  receive(message: string | Uint8Array | ArrayBuffer): void;
  transportClosed(): void;
  /** A ping or pong arrived (connections that watch their peer's liveness). */
  heard?(): void;
  /** The socket can take more after it held more than it could send
   * (connections that queue their own sends). */
  drain?(): void;
}>;

export type ApiWebSocketLike = Readonly<{
  data: ApiWebSocketConnection;
  send(data: Uint8Array, compress?: boolean): number;
  close(code?: number, reason?: string): void;
  ping?(): number;
  readonly bufferedAmount?: number;
  getBufferedAmount?(): number;
}>;

export type ApiWebSocketUpgradeServer = Readonly<{
  upgrade(
    request: Request,
    options: Readonly<{
      data: ApiWebSocketConnection;
      headers: HeadersInit;
    }>,
  ): boolean;
}>;
