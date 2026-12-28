const composerSendListeners = new Set<() => void>();

/**
 * Be told whenever unsent messages change anywhere in this app, for example
 * to read `listPendingComposerSendTargets` again. Returns the unsubscribe.
 */
export function subscribeComposerSends(listener: () => void): () => void {
  composerSendListeners.add(listener);
  return () => {
    composerSendListeners.delete(listener);
  };
}

let composerSendNotificationScheduled = false;

// After the current task, once per batch of changes, so a listener never
// runs inside the write that caused it.
export function notifyComposerSends(): void {
  if (composerSendNotificationScheduled || composerSendListeners.size === 0) return;
  composerSendNotificationScheduled = true;
  queueMicrotask(() => {
    composerSendNotificationScheduled = false;
    for (const listener of [...composerSendListeners]) {
      try {
        listener();
      } catch {
        // A listener's failure never changes delivery.
      }
    }
  });
}
