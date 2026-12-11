/** Calls `onUnauthorized` when the server answers 401: the sign-in may have ended. */
export function watchUnauthorized<
  F extends (input: RequestInfo | URL, init?: RequestInit) => Promise<{ status: number }>,
>(fetchImpl: F, onUnauthorized: () => void): F {
  const watching = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetchImpl(input, init);
    if (response.status === 401) onUnauthorized();
    return response;
  };
  return watching as F;
}

const listeners = new Set<(baseUrl: string) => void>();

/** A signed-in request to `baseUrl` was answered 401. */
export function noteUnauthorized(baseUrl: string): void {
  for (const listener of listeners) listener(baseUrl);
}

/** Hear about 401 answers until the returned function is called. */
export function listenForUnauthorized(listener: (baseUrl: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
