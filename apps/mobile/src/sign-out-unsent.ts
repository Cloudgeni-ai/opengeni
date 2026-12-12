// Messages an account wrote without a connection wait in its own on-device
// storage (`opengeni:native:<account>:`) until they are sent. Signing out
// deletes them with the rest of what the account left in flight, so nothing
// of theirs is sent, or shown, after they leave.

/** The storage this needs: the app's AsyncStorage. */
export interface UnsentStorage {
  getAllKeys(): Promise<readonly string[]>;
  multiRemove(keys: readonly string[]): Promise<void>;
}

/** Keys the composer keeps in flight: unsent messages and unconfirmed sends. */
const IN_FLIGHT_PREFIXES = ["opengeni.optimistic-sends.v1:", "opengeni.pending-composer.v1:"];

/** Delete the account's unsent messages from the device. Never throws. */
export async function forgetAccountUnsentMessages(
  storage: UnsentStorage,
  accountId: string,
): Promise<void> {
  const namespace = `opengeni:native:${accountId}:`;
  try {
    const keys = (await storage.getAllKeys()).filter(
      (key) =>
        key.startsWith(namespace) &&
        IN_FLIGHT_PREFIXES.some((prefix) => key.startsWith(prefix, namespace.length)),
    );
    if (keys.length > 0) await storage.multiRemove(keys);
  } catch {
    // Storage that cannot be read holds nothing this can delete.
  }
}
