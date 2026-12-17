import { AsyncLocalStorage } from "node:async_hooks";

export type AntigravitySubscriptionTokenSnapshot = {
  accessToken: string;
  projectId: string;
};

export type AntigravityProviderRequestIdentity = { requestId: string; transportAttempt: number };
export type AntigravityProviderRequestSettlement = AntigravityProviderRequestIdentity & {
  outcome: "response_received" | "refused" | "unknown";
};

/** Only the owning attempt can authorize a physical request. Never close over a user in the client cache. */
export type AntigravitySubscriptionRequestContext = {
  sessionId: string;
  turnId: string;
  /** Title requests are their own CLI conversation; turns of a session share one. */
  conversation?: "main" | "title";
  getToken: () => Promise<AntigravitySubscriptionTokenSnapshot>;
  refresh: () => Promise<AntigravitySubscriptionTokenSnapshot>;
  nextRequestId?: () => string;
  beforeProviderDispatch: (request: AntigravityProviderRequestIdentity) => Promise<void> | void;
  onProviderRequestSettled: (request: AntigravityProviderRequestSettlement) => Promise<void> | void;
  /**
   * The account's quota summary, as the read the CLI makes before each turn
   * returned it (opaque JSON). Recording it must not fail the turn.
   */
  onQuotaSummary?: (summary: unknown) => Promise<void> | void;
  onFinalContextUsage?: (usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  }) => void;
};

export const antigravitySubscriptionRequestStorage =
  new AsyncLocalStorage<AntigravitySubscriptionRequestContext>();

export class AntigravitySubscriptionReloginRequired extends Error {
  override name = "AntigravitySubscriptionReloginRequired";
  constructor(message = "Reconnect your Google Antigravity subscription in Models.") {
    super(message);
  }
}
