/**
 * Listen on the page's `window` or `document`; returns the unsubscribe.
 *
 * A native host installs its own `window` and `document` and may take them away
 * before the last screen unmounts, for example on sign-out. So the unsubscribe
 * uses the target and the method it subscribed with, never the globals of the
 * moment it runs.
 */
export function listenToPage(
  target: EventTarget,
  type: string,
  listener: (event: Event) => void,
  options?: AddEventListenerOptions,
): () => void {
  const remove = target.removeEventListener;
  target.addEventListener(type, listener, options);
  return () => remove.call(target, type, listener, options);
}
