export type SessionVisibility = "private" | "workspace";

export type SessionTenancyCreateCapabilities = {
  activated: boolean;
  canCreatePrivate: boolean;
  reason: "available" | "not_activated" | "managed_session_required" | "unavailable";
  /**
   * Who sees a new chat or schedule unless the person picks otherwise. Absent
   * from older servers, which means "workspace".
   */
  defaultVisibility?: SessionVisibility;
};

export type SessionTenancyPublicProjection = {
  visibility: SessionVisibility;
  authorityEpoch: number;
  ownedByCurrentUser: boolean;
  fork: {
    sourceVisibility: SessionVisibility;
    sourceAuthorityEpoch: number;
    forkedAt: string;
  } | null;
};

export type UpdateSessionVisibilityRequest = {
  visibility: SessionVisibility;
  expectedAuthorityEpoch: number;
  idempotencyKey: string;
  /**
   * "Make private anyway": stop the chat's work in progress (the running or
   * parked response, queued messages, an active goal) as part of the change.
   * Without it such work refuses the change with reason `active_work`.
   */
  stopActiveWork?: boolean;
};

/** What still refuses a visibility change after the chat's own work stops. */
export type SessionTenancyBlocker =
  | "nonterminal_turn"
  | "nonterminal_attempt"
  | "unsettled_interruption"
  | "pending_system_update"
  | "pending_human_input"
  | "pending_tool_receipt"
  | "run_state"
  | "active_goal"
  | "capacity_waiter"
  | "active_realtime"
  | "active_scheduled_task"
  | "workspace_mutation_admission"
  | "retained_process"
  | "active_sandbox_access"
  | "shared_sandbox_group";

/**
 * What a change to Only me stops or removes when `stopActiveWork` is sent:
 * the chat's visible work and anything that carries another person's access.
 */
export type SessionVisibilityWork = {
  runningTurnCount: number;
  queuedTurnCount: number;
  activeGoal: boolean;
  /** A voice session is live in the chat. */
  liveVoice: boolean;
  /** Pending updates that carry another person's access. */
  otherPeoplePendingUpdateCount: number;
  /** Account choices for the chat that only another person may use. */
  otherPeopleAccountChoiceCount: number;
};

export type SessionVisibilityChangePreview = {
  visibility: SessionVisibility;
  targetVisibility: SessionVisibility;
  authorityEpoch: number;
  /** Nothing else refuses the change; an empty value means it just happens. */
  work: SessionVisibilityWork;
  /** @deprecated Always `null`: nothing refuses a change to Only me any more. */
  blocker: SessionTenancyBlocker | null;
};

export type UpdateSessionVisibilityResponse = {
  operationId: string;
  eventId: string | null;
  eventSequence: number | null;
  visibility: SessionVisibility;
  authorityEpoch: number;
  changed: boolean;
  replay: boolean;
  revokedGrantCount: number;
};

/** One message a share link shows: the person's or the reply, as text. */
export type SharedSessionMessage = {
  role: "user" | "assistant";
  text: string;
  /**
   * The name the chat shows for the person who sent a message, never an
   * email address or id. Absent for replies, and when the chat has no such
   * name for them.
   */
  sender?: string;
};

/** A chat's live read-only share link, as its owner sees it. */
export type SessionShareLink = {
  shareId: string;
  /** The page anyone with the link opens. */
  url: string;
  workspaceId: string;
  sessionId: string;
  title: string;
  /** Messages the link shows. */
  messageCount: number;
  createdAt: string;
  /** When the snapshot behind the link was last taken. */
  updatedAt: string;
};

/** Whether the person can share a chat here, and their live link. */
export type SessionShareLinkState = {
  /** False when this deployment has turned share links off. */
  enabled: boolean;
  link: SessionShareLink | null;
};

export type SessionShareLinkList = {
  links: SessionShareLink[];
};

/** What anyone holding a share link reads, without signing in. */
export type SharedSession = {
  title: string;
  /** When the snapshot was taken. */
  sharedAt: string;
  messages: SharedSessionMessage[];
  /** Earlier messages left out to keep the snapshot within its size. */
  omittedMessageCount: number;
};

export type ForkSessionRequest = {
  idempotencyKey: string;
  visibility: SessionVisibility;
  workspaceSharedAcknowledged: boolean;
  rigId?: string | null | undefined;
};

export type ForkSessionResponse = {
  operationId: string;
  eventId: string;
  eventSequence: number;
  sessionId: string;
  workspaceId: string;
  visibility: SessionVisibility;
  authorityEpoch: 1;
  copiedHistoryItemCount: number;
  replay: boolean;
};
