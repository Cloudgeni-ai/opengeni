import { useCallback, useEffect, useState } from "react";

export type ModuleLoader<M> = {
  load(): Promise<M>;
  /** The module once it has loaded, else null. */
  loaded(): M | null;
};

/**
 * A module imported on demand, cached once it loads. `load` must be stable
 * (declare it at module level) so each page asks for the module once.
 */
export function moduleLoader<M>(load: () => Promise<M>): ModuleLoader<M> {
  let pending: Promise<M> | null = null;
  let value: M | null = null;
  return {
    load() {
      pending ??= load().then(
        (module) => (value = module),
        (error: unknown) => {
          // A later call retries the download.
          pending = null;
          throw error;
        },
      );
      return pending;
    },
    loaded: () => value,
  };
}

/**
 * Starts loading a module once `when` holds and returns it when it is there.
 * Unlike `lazy`, nothing suspends: a page keeps whatever placeholder it shows
 * for its data until both the data and the code are in, so the swap to the
 * real content happens once, without a second loading state.
 */
export function useLoadedModule<M>(
  loader: ModuleLoader<M>,
  when: boolean,
): { module: M | null; error: unknown; retry: () => void } {
  const [module, setModule] = useState<M | null>(() => loader.loaded());
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!when || module) return;
    let live = true;
    loader.load().then(
      (loaded) => {
        if (live) setModule(() => loaded);
      },
      (cause: unknown) => {
        if (live) setError(cause);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt, loader, module, when]);
  const retry = useCallback(() => {
    setError(null);
    setAttempt((value) => value + 1);
  }, []);
  return { module, error, retry };
}
