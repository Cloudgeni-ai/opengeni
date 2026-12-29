// A2 Terminal exec + PTY.
export type TerminalExecRequest = {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  emitStream?: boolean;
};

export type TerminalExecResponse = {
  stdout: string;
  stderr: string;
  exitCode: number;
  running: false;
  wallTimeSeconds: number;
};

export type PtyOpenRequest = {
  cols?: number;
  rows?: number;
  cwd?: string;
  shell?: string;
};

export type PtyOpenResponse = {
  ptyId: string;
  streamVia: "sse-events";
  supportsInput: boolean;
};

export type PtyWriteRequest = { ptyId: string; data: string };

export type PtyResizeRequest = { ptyId: string; cols: number; rows: number };

export type PtyCloseRequest = { ptyId: string };

export type SessionStructuredCapabilities = {
  FileSystem: { available: boolean; readOnly: boolean; root: string };
  Terminal: { events: boolean; exec: boolean; pty: { available: boolean } };
  Git: { available: boolean; repos: string[] };
};
