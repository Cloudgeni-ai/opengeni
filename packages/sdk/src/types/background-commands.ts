export type SessionBackgroundCommandActivity = {
  unavailableCount?: number | undefined;
  state: "running" | "stopping";
  count: number;
};

/** Stored reconciliation checkpoints, not a live provider probe or native ACK. */
export type SessionBackgroundCommandReconciliation = {
  lastOutcome: string | null;
  attempts: number;
  dueAt: string;
  claimedAt: string | null;
  terminalProof:
    | { outcome: "exited"; exitCode: number; observedAt: string }
    | { outcome: "lost"; exitCode: null; observedAt: string }
    | null;
};

export type SessionBackgroundCommand = {
  observationStatus?: "unavailable" | undefined;
  reconciliation?: SessionBackgroundCommandReconciliation | undefined;
  id: string;
  workspaceId: string;
  sessionId: string;
  provider: "managed" | "connected_machine";
  state: "running" | "stopping" | "exited" | "lost";
  commandPreview: string;
  commandText?: string | undefined;
  cancelRequestedAt: string | null;
  exitCode: number | null;
  settlementReason: string | null;
  startedAt: string;
  settledAt: string | null;
  updatedAt: string;
};

export type SessionBackgroundCommandListResponse = {
  commands: SessionBackgroundCommand[];
};

export type WorkspaceBackgroundCommand = SessionBackgroundCommand & {
  sessionTitle: string | null;
  machineName: string | null;
};

export type WorkspaceBackgroundCommandListResponse = {
  commands: WorkspaceBackgroundCommand[];
  nextCursor: string | null;
};

export type CancelSessionBackgroundCommandResult = {
  command: SessionBackgroundCommand;
  accepted: boolean;
};
