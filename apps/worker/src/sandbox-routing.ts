// apps/worker/src/sandbox-routing.ts — wire the agent-loop-free routing proxy
// (`@opengeni/runtime` RoutingSandboxSession + makeActiveBackendResolver) to the
// real DB pointer + the live NATS control plane for the WORKER TURN path (M7).
//
// The turn resumes its group box by id (resumeBoxForTurn) and injects it
// NON-OWNED into the run. With hot-swap, the injected `session` must be the
// STABLE routing proxy: the SDK binds to it ONCE and calls its
// methods per tool call; the proxy re-reads `(active_sandbox_id, active_epoch)`
// per op and dispatches to the currently-active backend (the group Modal box by
// default, or a swap target — a sibling Modal box or a selfhosted machine).
//
// The glue here is the DB-coupled half the leaf cannot own (the leaf must stay
// agent-loop-free + db-free): readActiveSandbox (the pointer), getSandbox (the
// target lookup), and the selfhosted ControlRpc built over the events bus's NATS
// request/reply connection.


export { agentBackgroundCommandDeps, captureConnectedCommandOutput } from "@opengeni/core";
export * from "./sandbox-routing/enablement";
export { providerIdentityFromResumeState } from "./sandbox-routing/home-route";
export {
  relayConfigFromSettings,
  selfhostedTimeoutsFromSettings,
  type SelfhostedTurnSessionArgs,
  connectionBindingFor,
  machineAuthorityFailureLog,
  establishSelfhostedTurnSession,
} from "./sandbox-routing/selfhosted-session";
export type { RoutingWiringServices, RoutingWiringIds } from "./sandbox-routing/wiring";
export * from "./sandbox-routing/wrap-lazy-turn-box";
export * from "./sandbox-routing/wrap-turn-box";
