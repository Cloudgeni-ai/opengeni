import type { Model, ModelRequest, ModelResponse, ResponseStreamEvent } from "@openai/agents";

import { classifyProviderQuotaRefusal, type ProviderQuotaScope } from "./provider-quota";
import { isLifecycleStreamEvent } from "./stream-lifecycle";

/**
 * Route fallback for exhausted provider accounts.
 *
 * An organization can name, per API-key route, other routes that serve the
 * same model (`fallbackOrder` entries such as `organization-openai/*` →
 * `organization-azure-openai/*`). When the provider definitively refuses a
 * request because the route's account is exhausted, the same request goes to
 * the next route at once, inside the same model call: no failure, no wait.
 * The organization then skips the exhausted route until its cooldown ends,
 * when one request probes it again; the first success switches back.
 *
 * Only the transport changes. The request (instructions, tools, history,
 * settings) is the one the chosen route's model would have sent, and the
 * session's chosen model stays the same. Each route's model projects that
 * request for its own provider as usual (encrypted reasoning another provider
 * issued is replayed as text), so the provider's prompt cache starts again
 * once at a switch.
 */

/** One route that serves a model: its provider, product model id and upstream model id. */
export type ModelRoute = {
  providerId: string;
  productModelId: string;
  upstreamModelId: string;
};

/**
 * Durable, shared exhaustion state of an organization's routes. Every method
 * is best effort for the caller: a failure never fails a model call.
 */
export type ModelRouteExhaustionStore = {
  /** The routes among `routeIds` recorded as exhausted, with when each may be probed. */
  read(routeIds: readonly string[]): Promise<readonly { routeId: string; probeAfter: Date }[]>;
  /** Record a definitive exhaustion refusal; returns when the route may be probed. */
  markExhausted(routeId: string, scope: ProviderQuotaScope): Promise<Date>;
  /**
   * Claim the probe of a route whose cooldown has passed. Null when this
   * caller may send to the route: it claimed the probe, or the route is no
   * longer recorded as exhausted. Otherwise when the route may next be probed
   * (another worker claimed the probe or recorded a newer exhaustion).
   */
  claimProbe(routeId: string): Promise<Date | null>;
  /** The route served a request: it is no longer exhausted. */
  markRecovered(routeId: string): Promise<void>;
};

/**
 * How long an exhausted route is skipped before one request probes it again.
 * A refused request is not billed and returns in well under a second, so one
 * probe per organization and route every five minutes costs nothing that
 * matters, while it bounds how long work keeps running on the fallback after
 * the first route works again (a new prepaid grant is used within about five
 * minutes). Exhaustion rarely clears faster than that, so probing more often
 * would only add refused requests.
 */
export const MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS = 5 * 60_000;

type Attempt = { route: ModelRoute };

/** A probe this turn claimed and has not settled yet. */
type InFlightProbe = { settled: Promise<void>; settle: () => void };

/** The probes one call holds, by route. */
type ClaimedProbes = Map<string, InFlightProbe>;

/**
 * One turn's route fallback: the chosen route first, then the eligible
 * fallback routes in order. Shared by every model call of the turn (the
 * agent's requests, compaction and the session title), so one exhaustion is
 * paid once per cooldown, not once per call.
 */
export class ModelRouteFallback {
  readonly routes: readonly [ModelRoute, ...ModelRoute[]];
  private readonly store: ModelRouteExhaustionStore;
  private readonly now: () => number;
  private readonly onStoreError: ((error: unknown) => void) | undefined;
  /** Exhausted routes this turn knows of: when each may be probed (ms). */
  private readonly exhausted = new Map<string, number>();
  /**
   * Probes this turn claimed and has not settled: the route is being tried
   * again and is neither recovered nor refused yet. Another call of the turn
   * waits for the outcome instead of deciding on the state from before it.
   */
  private readonly probes = new Map<string, InFlightProbe>();
  private loaded: Promise<void> | null = null;

  constructor(input: {
    routes: readonly [ModelRoute, ...ModelRoute[]];
    store: ModelRouteExhaustionStore;
    now?: () => number;
    onStoreError?: (error: unknown) => void;
  }) {
    if (input.routes.length < 2) throw new Error("A route fallback needs at least two routes");
    const ids = new Set(input.routes.map((route) => route.providerId));
    if (ids.size !== input.routes.length) throw new Error("Route fallback routes must differ");
    this.routes = input.routes;
    this.store = input.store;
    this.now = input.now ?? Date.now;
    this.onStoreError = input.onStoreError;
  }

  /** The session's chosen route. */
  get primary(): ModelRoute {
    return this.routes[0];
  }

  /**
   * Send one non-streamed call, on the first route that is not skipped. A
   * definitive exhaustion refusal moves the same call to the next route; any
   * other error ends it. When every route refuses, the last refusal is thrown.
   *
   * `onRoute` is told each route the call is sent on, right before it is
   * sent, so everything the request reports (usage, a failed response) is
   * attributed to the route that answered it: a refused attempt reports
   * nothing billable, and the next attempt names its own route.
   */
  async call<T>(
    send: (route: ModelRoute) => Promise<T>,
    onRoute?: (route: ModelRoute) => void,
  ): Promise<T> {
    let refusal: unknown;
    const claimed: ClaimedProbes = new Map();
    try {
      for (const { route } of await this.attempts(claimed)) {
        onRoute?.(route);
        let result: T;
        try {
          result = await send(route);
        } catch (error) {
          const exhausted = classifyProviderQuotaRefusal(error, this.now());
          if (!exhausted) throw error;
          refusal = error;
          await this.recordExhausted(route, exhausted.scope);
          this.settleProbe(route.providerId, claimed);
          continue;
        }
        await this.recordServed(route);
        this.settleProbes(claimed);
        return result;
      }
      throw refusal;
    } finally {
      this.settleProbes(claimed);
    }
  }

  /**
   * Stream one call like {@link call}. A route is left only while it has
   * produced nothing: once the provider sends output, a later failure is the
   * call's own and is never sent again elsewhere. Lifecycle events (the
   * `response_started` marker and the provider's opening events such as
   * `response.created`, see {@link isLifecycleStreamEvent}) are not output:
   * they are held and passed on unchanged and in order right before the first
   * output, when the stream ends, or right before a failure that does not
   * move the call, so the consumer sees exactly the events of the route that
   * served or failed the call, as it would without a fallback. Only a refused
   * attempt's held events are dropped: nothing of it reaches the consumer.
   */
  async *stream<E extends { type: string }>(
    open: (route: ModelRoute) => AsyncIterable<E>,
    onRoute?: (route: ModelRoute) => void,
  ): AsyncIterable<E> {
    let refusal: unknown;
    const claimed: ClaimedProbes = new Map();
    try {
      for (const { route } of await this.attempts(claimed)) {
        onRoute?.(route);
        const held: E[] = [];
        let started = false;
        try {
          for await (const event of open(route)) {
            if (!started) {
              if (isLifecycleStreamEvent(event)) {
                held.push(event);
                continue;
              }
              started = true;
              await this.recordServed(route);
              this.settleProbes(claimed);
              yield* held.splice(0);
            }
            yield event;
          }
        } catch (error) {
          const exhausted = started ? null : classifyProviderQuotaRefusal(error, this.now());
          if (!exhausted) {
            yield* held.splice(0);
            throw error;
          }
          refusal = error;
          await this.recordExhausted(route, exhausted.scope);
          this.settleProbe(route.providerId, claimed);
          continue;
        }
        if (!started) {
          await this.recordServed(route);
          this.settleProbes(claimed);
          yield* held;
        }
        return;
      }
      throw refusal;
    } finally {
      this.settleProbes(claimed);
    }
  }

  /**
   * The routes to try for the next call, in order: each route that is not
   * skipped (an exhausted route whose cooldown passed is probed once, by the
   * worker that claims it), then the skipped routes as a last resort, so the
   * call still fails with a real refusal when every route is exhausted.
   *
   * A route another call of this turn is probing right now is decided by
   * that probe: this call waits for its outcome, then uses the route if it
   * recovered and skips it if it was refused again. The probes this call
   * claims are added to `claimed`, and the caller settles each one as soon
   * as its outcome is known (or once the call no longer needs it).
   */
  async attempts(claimed: ClaimedProbes = new Map()): Promise<Attempt[]> {
    await this.load();
    const usable: Attempt[] = [];
    const skipped: Attempt[] = [];
    for (const route of this.routes) {
      await this.probes.get(route.providerId)?.settled;
      const probeAfter = this.exhausted.get(route.providerId);
      if (probeAfter === undefined) {
        usable.push({ route });
        continue;
      }
      if (probeAfter > this.now()) {
        skipped.push({ route });
        continue;
      }
      let next: Date | null;
      try {
        next = await this.store.claimProbe(route.providerId);
      } catch (error) {
        this.onStoreError?.(error);
        next = null;
      }
      if (next === null) {
        this.startProbe(route.providerId, claimed);
        usable.push({ route });
      } else {
        this.exhausted.set(route.providerId, next.getTime());
        skipped.push({ route });
      }
    }
    return [...usable, ...skipped];
  }

  /** Whether the route is currently skipped (exhausted and in its cooldown). */
  isSkipped(route: ModelRoute): boolean {
    const probeAfter = this.exhausted.get(route.providerId);
    return probeAfter !== undefined && probeAfter > this.now();
  }

  /**
   * The route for a call that is admitted now and sent later, outside this
   * controller (a title generated by its own workflow): the first route not
   * known to be exhausted, or the chosen route when all are. It never claims
   * a probe, so such a call never stands in for one.
   *
   * A route this turn is probing right now is decided by that probe first,
   * so a call admitted right after the turn's own request follows where that
   * request ends up: the recovered route, or the fallback when the route was
   * refused again. When `signal` aborts, the answer is given from what is
   * known at that moment.
   */
  async preferredRoute(options: { signal?: AbortSignal } = {}): Promise<ModelRoute> {
    await this.load();
    const probes = [...this.probes.values()].map((probe) => probe.settled);
    if (probes.length > 0) await untilSettledOrAborted(Promise.all(probes), options.signal);
    return this.routes.find((route) => !this.exhausted.has(route.providerId)) ?? this.primary;
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const rows = await this.store.read(this.routes.map((route) => route.providerId));
        for (const row of rows) this.exhausted.set(row.routeId, row.probeAfter.getTime());
      } catch (error) {
        this.onStoreError?.(error);
      }
    })();
    return this.loaded;
  }

  private async recordExhausted(route: ModelRoute, scope: ProviderQuotaScope): Promise<void> {
    let probeAfter = this.now() + MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS;
    try {
      probeAfter = (await this.store.markExhausted(route.providerId, scope)).getTime();
    } catch (error) {
      this.onStoreError?.(error);
    }
    this.exhausted.set(route.providerId, probeAfter);
  }

  private async recordServed(route: ModelRoute): Promise<void> {
    if (!this.exhausted.has(route.providerId)) return;
    this.exhausted.delete(route.providerId);
    try {
      await this.store.markRecovered(route.providerId);
    } catch (error) {
      this.onStoreError?.(error);
    }
  }

  private startProbe(routeId: string, claimed: ClaimedProbes): void {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const probe = { settled, settle };
    this.probes.set(routeId, probe);
    claimed.set(routeId, probe);
  }

  /** The probe of `routeId` the call claimed has its outcome (or will not be sent). */
  private settleProbe(routeId: string, claimed: ClaimedProbes): void {
    const probe = claimed.get(routeId);
    if (!probe) return;
    claimed.delete(routeId);
    // Two calls can claim the same route when their claims overlap; each
    // settles its own probe, and never removes the other's.
    if (this.probes.get(routeId) === probe) this.probes.delete(routeId);
    probe.settle();
  }

  /** Every probe the call still holds: it was served, or it ended. */
  private settleProbes(claimed: ClaimedProbes): void {
    for (const routeId of [...claimed.keys()]) this.settleProbe(routeId, claimed);
  }
}

async function untilSettledOrAborted(settled: Promise<unknown>, signal?: AbortSignal) {
  if (!signal) {
    await settled;
    return;
  }
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The chosen route's model, with the turn's route fallback around it. The
 * request is prepared once for the chosen route (see
 * {@link requestPreparationModel}); each route's own model sends it.
 */
export class RouteFallbackModel implements Model {
  constructor(
    private readonly fallback: ModelRouteFallback,
    /** The chosen route's model, which also prepares every request. */
    readonly primaryModel: Model,
    private readonly modelFor: (route: ModelRoute) => Promise<Model>,
    private readonly routeReporter: () => ((route: ModelRoute) => void) | undefined = () =>
      undefined,
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return await this.fallback.call(
      async (route) => await (await this.routeModel(route)).getResponse(request),
      this.routeReporter(),
    );
  }

  getStreamedResponse(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    const onRoute = this.routeReporter();
    const fallback = this.fallback;
    const routeModel = (route: ModelRoute) => this.routeModel(route);
    return fallback.stream(async function* (route) {
      yield* (await routeModel(route)).getStreamedResponse(request);
    }, onRoute);
  }

  getRetryAdvice(args: Parameters<NonNullable<Model["getRetryAdvice"]>>[0]) {
    return this.primaryModel.getRetryAdvice?.(args);
  }

  private async routeModel(route: ModelRoute): Promise<Model> {
    return route === this.fallback.primary ? this.primaryModel : await this.modelFor(route);
  }
}

/** The model that prepares requests: the chosen route's model under a route fallback. */
export function requestPreparationModel(model: Model): Model {
  return model instanceof RouteFallbackModel ? model.primaryModel : model;
}
