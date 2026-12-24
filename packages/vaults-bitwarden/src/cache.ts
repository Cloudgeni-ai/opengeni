/**
 * What Bitwarden's server answered lately, held in this process's memory.
 *
 * Every use of a secret makes its own provider, so without this each command
 * asked for the item again and each linked vault's refresh downloaded the
 * whole account. The answers are kept exactly as the server sent them, still
 * encrypted: neither a decrypted value nor a key is stored here, and nothing
 * is written anywhere.
 *
 * An entry belongs to one connection (its server, API key and user key), one
 * workspace and one person, so nothing is shared across them. Whether the
 * caller may use the vault at all is decided before the provider is asked,
 * on every use.
 */
import { createHash } from "node:crypto";
import type { Json } from "./mapping";

/**
 * How long an item's answer is reused before the item is asked for again:
 * the longest a password changed, moved or withdrawn in Bitwarden itself can
 * still be used. A write through Opengeni or a refreshed vault takes effect
 * at once (`cacheEpoch`).
 */
export const BITWARDEN_ITEM_REUSE_MS = 30_000;

/**
 * How long the downloaded vault and the account's keys are reused. The vault
 * is used again only when the account's change time still stands; this limit
 * covers a change a server does not count.
 */
export const BITWARDEN_SNAPSHOT_REUSE_MS = 5 * 60_000;

/** Connections remembered at once; the one unused longest goes first. */
const MAX_ACCOUNTS = 256;
const SWEEP_MS = 60_000;

export interface CachedItem {
  startedAt: number;
  /** The mirror check this answer was read under. */
  epoch: string | null;
  cipher: Promise<Json>;
  /** Attachments by id: the wrapped key and the encrypted body. */
  files: Map<string, Promise<{ key: string | null; body: Uint8Array }>>;
}

export interface CachedVault {
  startedAt: number;
  answer: Promise<{ revision: number | null; sync: Json }>;
}

export interface AccountResponses {
  profile: { startedAt: number; json: Promise<Json> } | null;
  vault: CachedVault | null;
  items: Map<string, CachedItem>;
}

const accounts = new Map<string, AccountResponses>();
let sweeper: ReturnType<typeof setTimeout> | null = null;

/** Forgets every answer (tests). */
export function clearAccountResponses(): void {
  accounts.clear();
  if (sweeper) clearTimeout(sweeper);
  sweeper = null;
}

/** The answers for one identity, given as every part that tells it from another. */
export function accountResponses(
  identity: readonly (string | null)[],
  now: number,
): AccountResponses {
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const found = accounts.get(key);
  const entry = found ?? { profile: null, vault: null, items: new Map() };
  accounts.delete(key);
  accounts.set(key, entry);
  if (accounts.size > MAX_ACCOUNTS) accounts.delete(accounts.keys().next().value!);
  dropExpiredItems(entry, now);
  scheduleSweep();
  return entry;
}

function dropExpiredItems(entry: AccountResponses, now: number): void {
  for (const [key, item] of entry.items) {
    if (now - item.startedAt >= BITWARDEN_ITEM_REUSE_MS) entry.items.delete(key);
  }
}

/** Frees answers nobody asks for any more. */
function scheduleSweep(): void {
  if (sweeper) return;
  sweeper = setTimeout(() => {
    sweeper = null;
    const now = Date.now();
    for (const [key, entry] of accounts) {
      dropExpiredItems(entry, now);
      if (entry.vault && now - entry.vault.startedAt >= BITWARDEN_SNAPSHOT_REUSE_MS)
        entry.vault = null;
      if (entry.profile && now - entry.profile.startedAt >= BITWARDEN_SNAPSHOT_REUSE_MS)
        entry.profile = null;
      if (!entry.vault && !entry.profile && entry.items.size === 0) accounts.delete(key);
    }
    if (accounts.size > 0) scheduleSweep();
  }, SWEEP_MS);
  sweeper.unref?.();
}

/** Waits for shared work, but only as long as this caller wants to. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
