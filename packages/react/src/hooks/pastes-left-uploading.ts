// Pasted texts whose upload had not finished when their draft closed, by
// client, workspace and draft. Held in page memory only until that draft opens
// again, and only for the person signed in when they were kept. Two fences:
// the client that would upload them (the console makes a new one whenever the
// signed-in account changes, and the old one's pastes go with it), and a
// per-tab token in session storage that signing out removes along with every
// other Opengeni session-storage entry.
type KeptPaste = {
  file: File;
  lines: number;
  /** The scope it was uploading to, so a private paste stays private. */
  scope?: "workspace" | "personal" | undefined;
};

const TOKEN_KEY = "opengeni.pastesLeftUploading";
let kept = new WeakMap<object, Map<string, { token: string; pastes: KeptPaste[] }>>();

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
export function keepPastes(
  client: object,
  key: string,
  openedWith: string | null,
  pastes: KeptPaste[],
): void {
  const token = pastesToken(false);
  if (!token || token !== openedWith) {
    kept = new WeakMap();
    return;
  }
  if (pastes.length === 0) return;
  const forClient = kept.get(client) ?? new Map();
  forClient.set(key, { token, pastes });
  kept.set(client, forClient);
}

/** Take the pastes kept for `key` by the person signed in now, through `client`. */
export function takePastes(client: object, key: string): KeptPaste[] {
  const forClient = kept.get(client);
  if (!forClient) return [];
  const token = pastesToken(false);
  // Anything kept for someone signed in before goes now.
  for (const [other, entry] of forClient) if (entry.token !== token) forClient.delete(other);
  const entry = forClient.get(key);
  forClient.delete(key);
  return entry?.pastes ?? [];
}
