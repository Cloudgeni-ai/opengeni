import type { PendingSlackLink } from "../app-context";

export type SlackLinkPrepareController<Request> = ReturnType<
  typeof createSlackLinkPrepareController<Request>
>;

export type SlackLinkPreparePhase = "none" | "raw" | "in_flight" | "prepared" | "failed";

/**
 * A signed-out Slack deep link has already been scrubbed from browser history,
 * so its raw in-memory bearer may cross exactly the sign-in that authenticates
 * its exchange. Every other principal transition clears it.
 */
export function preserveSlackLinkForManagedAuth(
  mode: "signin" | "signup",
  phase: SlackLinkPreparePhase,
): boolean {
  return mode === "signin" && phase === "raw";
}

export function createSlackLinkPrepareController<Request>(value: PendingSlackLink | null) {
  let workspaceId = value?.workspaceId ?? null;
  let bearer = value?.token ?? null;
  let inFlight: Promise<Request> | null = null;
  let prepared: Request | null = null;
  let failure: unknown;
  let hasFailure = false;
  let generation = 0;

  return {
    workspaceId: () => workspaceId,
    phase: (): SlackLinkPreparePhase => {
      if (!workspaceId) return "none";
      if (bearer !== null) return "raw";
      if (inFlight) return "in_flight";
      if (prepared !== null) return "prepared";
      return hasFailure ? "failed" : "none";
    },
    prepare: (
      requestedWorkspaceId: string,
      exchange: (token: string) => Promise<Request>,
    ): Promise<Request | null> => {
      if (!workspaceId || requestedWorkspaceId !== workspaceId) return Promise.resolve(null);
      if (prepared !== null) return Promise.resolve(prepared);
      if (hasFailure) return Promise.reject(failure);
      if (inFlight) return inFlight;
      if (bearer === null) return Promise.resolve(null);

      const token = bearer;
      const claimedGeneration = generation;
      let exchangePromise: Promise<Request>;
      try {
        exchangePromise = exchange(token);
      } catch (error) {
        exchangePromise = Promise.reject(error);
      }
      // The exchange request now owns the only live bearer reference. Module,
      // React, URL, history, and storage state retain only token-free facts.
      bearer = null;
      let flight: Promise<Request>;
      flight = exchangePromise
        .then(
          (request) => {
            if (generation === claimedGeneration) prepared = request;
            return request;
          },
          (error: unknown) => {
            if (generation === claimedGeneration) {
              failure = error;
              hasFailure = true;
            }
            throw error;
          },
        )
        .finally(() => {
          if (generation === claimedGeneration && inFlight === flight) inFlight = null;
        });
      inFlight = flight;
      return flight;
    },
    clear: () => {
      generation += 1;
      workspaceId = null;
      bearer = null;
      inFlight = null;
      prepared = null;
      failure = undefined;
      hasFailure = false;
    },
  };
}
