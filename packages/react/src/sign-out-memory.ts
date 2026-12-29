// What a person wrote that is only in memory, for the web's sign-out. Its keepers load
// with the pages that need them, so each says itself how to forget.
const keepers = new Set<() => void>();

export function forgetOnSignOut(forget: () => void): void {
  keepers.add(forget);
}

export function forgetSignedOutMemory(): void {
  for (const forget of keepers) forget();
}
