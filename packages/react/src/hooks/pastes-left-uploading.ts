// Pasted texts whose upload had not finished when their composer closed, by
// workspace and draft. Held in page memory only until that draft opens again,
// and only for the person signed in when they were kept: a per-tab token in
// session storage fences them, and signing out removes every Opengeni
// session-storage entry, the token with it.
type KeptPaste = { file: File; lines: number };

const TOKEN_KEY = "opengeni.pastesLeftUploading";
const kept = new Map<string, { token: string; pastes: KeptPaste[] }>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** This tab's token for the signed-in person, or null where none can be kept. */
export function pastesToken(create: boolean): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const current = store.getItem(TOKEN_KEY);
    if (current || !create) return current;
    const token = crypto.randomUUID();
    store.setItem(TOKEN_KEY, token);
    return token;
  } catch {
    return null;
  }
}

/** Keep `pastes` for `key`, unless the person who opened it has signed out since. */
export function keepPastes(key: string, openedWith: string | null, pastes: KeptPaste[]): void {
  const token = pastesToken(false);
  if (!token || token !== openedWith) {
    kept.clear();
    return;
  }
  if (pastes.length > 0) kept.set(key, { token, pastes });
}

/** Take the pastes kept for `key` by the person signed in now. */
export function takePastes(key: string): KeptPaste[] {
  const token = pastesToken(false);
  // Anything kept for someone signed in before goes now.
  for (const [other, entry] of kept) if (entry.token !== token) kept.delete(other);
  const entry = kept.get(key);
  kept.delete(key);
  return entry?.pastes ?? [];
}
