import { useCallback, useInsertionEffect, useRef } from "react";

/** Stable event identity that dispatches only to the latest committed body. */
export function useLatestCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const callbackRef = useRef(callback);
  // Insertion effects run at commit before descendant layout effects can invoke
  // an event. A suspended/abandoned render therefore cannot leak its body.
  useInsertionEffect(() => {
    callbackRef.current = callback;
  }, [callback]);
  return useCallback((...args: Args) => callbackRef.current(...args), []);
}
