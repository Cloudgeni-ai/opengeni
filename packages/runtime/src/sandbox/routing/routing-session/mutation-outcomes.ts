import {
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandObservationUnavailableError,
  ProviderCommandStartOutcomeUnknownError,
} from "../../provider-command-session";
import { hasModalCommandStartOutcomeUnknownBoundary } from "../../providers/modal-command-start-errors";
import {
  RoutingMutationOutcomeUnknownError,
  type RoutingMutationOutputRejectedError,
  mutationOutputRejection,
} from "./errors";

/** SDK fallbacks may render caught failures. Retain the actual typed rejection
 * per invocation, stop its later dispatches, and rethrow it after rendering.
 * Nested invocations share the fence; unrelated invocations never inherit it. */
export async function withRoutingMutationOutputRejectionFence<T>(
  invoke: () => Promise<T>,
): Promise<T> {
  if (mutationOutputRejection.getStore()) return await invoke();
  const scope = {
    error: null as RoutingMutationOutputRejectedError | null,
    unknown: null as Error | null,
  };
  return await mutationOutputRejection.run(scope, async () => {
    let result: T;
    try {
      result = await invoke();
    } catch (error) {
      const rejection = scope.unknown ? mutationOutputRejectionFailure(scope, { error }) : null;
      if (rejection) throw rejection;
      throw error;
    }
    const rejection = mutationOutputRejectionFailure(scope);
    if (rejection) throw rejection;
    return result;
  });
}

function mutationOutputRejectionFailure(
  scope: { error: RoutingMutationOutputRejectedError | null; unknown: Error | null } | undefined,
  caught?: { error: unknown },
): Error | null {
  if (!scope?.error) return null;
  // A settled item never proves that a different item or a partial provider
  // batch completed. Keep both original typed errors when the SDK rendered them.
  return scope.unknown
    ? new AggregateError(
        [
          scope.unknown,
          scope.error,
          ...(caught && caught.error !== scope.unknown && caught.error !== scope.error
            ? [caught.error]
            : []),
        ],
        "Sandbox mutation uncertainty remains alongside rejected settled output; no operation was replayed",
        caught ? { cause: caught.error } : undefined,
      )
    : scope.error;
}

export function retainTypedMutationUncertainty(error: unknown): void {
  const scope = mutationOutputRejection.getStore();
  if (!scope || scope.unknown) return;
  try {
    if (
      error instanceof RoutingMutationOutcomeUnknownError ||
      error instanceof ProviderCommandStartOutcomeUnknownError ||
      error instanceof ProviderCommandInputOutcomeUnknownError ||
      error instanceof ProviderCommandObservationUnavailableError ||
      hasModalCommandStartOutcomeUnknownBoundary(error)
    ) {
      if (error instanceof Error) scope.unknown = error;
    }
  } catch {
    // A hostile provider graph cannot manufacture a typed boundary.
  }
}

export function assertNoCaughtMutationOutputRejection(): void {
  const error = mutationOutputRejectionFailure(mutationOutputRejection.getStore());
  if (error) throw error;
}
