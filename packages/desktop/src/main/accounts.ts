import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { normalizeServerUrl, type AppLinkAccount } from "@opengeni/sdk/app-links";

/**
 * The server address a server's install script left in the app's data folder
 * (`default-server`) for the first sign-in, or "" when there is none.
 */
export function readInstalledFrom(dataDir: string): string {
  try {
    return normalizeServerUrl(readFileSync(join(dataDir, "default-server"), "utf8")) ?? "";
  } catch {
    return "";
  }
}

/**
 * One signed-in identity on one server. The app keeps several (other servers,
 * other people) and shows one at a time. The credential is the app's own
 * revocable session from the server's native sign-in; it is stored encrypted
 * by the operating system and never leaves the main process.
 */
export interface StoredAccount extends AppLinkAccount {
  subjectId: string;
  email: string;
  signedOut?: boolean;
  /** The workspace or session page the window last showed, reopened at launch. */
  lastPath?: string;
}

export interface AccountsState {
  accounts: StoredAccount[];
  activeId: string | null;
}

/**
 * Where Cancel on the sign-in page goes: back to the account the person came
 * from while it is still signed in, else the first signed-in account.
 */
export function accountToReturnTo(
  state: AccountsState,
  cameFromId: string | null,
): StoredAccount | null {
  const signedIn = state.accounts.filter((account) => !account.signedOut);
  return signedIn.find((account) => account.id === cameFromId) ?? signedIn[0] ?? null;
}

/**
 * The account the sign-in page's Cancel returns to, after showing `target`
 * while `from` was active: leaving a signed-in account for a signed-out one
 * remembers it, a chain of signed-out ones keeps it, and reaching a signed-in
 * account forgets it.
 */
export function cameFromAfterShowing(
  from: StoredAccount | null,
  target: StoredAccount,
  cameFromId: string | null,
): string | null {
  if (!target.signedOut) return null;
  return from && from.id !== target.id && !from.signedOut ? from.id : cameFromId;
}

/**
 * The server the sign-in page signs in to: the signed-out account it stands in
 * for (it says "Sign in again to <server>"), else the app's own server. Adding
 * another account starts from the app's own server.
 */
export function welcomeServer(
  active: StoredAccount | null,
  addingAccount: boolean,
  appServer: string,
): string {
  return !addingAccount && active?.signedOut ? active.baseUrl : appServer;
}

/** The operating system's secret storage (Electron `safeStorage`). */
export interface SecretCipher {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(sealed: Buffer): string;
}

const INDEX_FILE = "accounts.json";
/** The accounts as last signed in or out, for when the list itself can't be read. */
const BACKUP_FILE = "accounts.backup.json";
const TOKENS_DIR = "credentials";
/** A damaged list that was set aside (see `save`), with the time it happened. */
const SET_ASIDE_FILE = /^accounts(?:\.backup)?\.damaged-(\d+)\.json$/u;
const KEEP_SET_ASIDE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `flush` waits until the data is on disk, so losing power can't leave an empty
 * file. With `keepOld`, the file it replaces stays as a copy with that name.
 */
export function writeAtomic(
  path: string,
  data: string | Buffer,
  flush: boolean,
  keepOld?: string,
): void {
  const temporary = `${path}.${process.pid}.tmp`;
  let kept = false;
  try {
    writeFileSync(temporary, data, { mode: 0o600, flush });
    kept = keepOld !== undefined && setAside(path, keepOld);
    renameSync(temporary, path);
  } catch (caught) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The next save writes over it.
    }
    if (kept && keepOld !== undefined) {
      // Nothing was replaced, so the old file goes back to having only its own name.
      try {
        if (existsSync(path)) rmSync(keepOld, { force: true });
        else renameSync(keepOld, path);
      } catch {
        // Another program holds it. The copy stays, and the next try uses the same name.
      }
    }
    throw caught;
  }
}

/** Keep the file under another name too; false when it is gone. Throws when it can't be kept. */
function setAside(path: string, copy: string): boolean {
  try {
    // A second name for the same file: a crash before it is replaced loses nothing.
    linkSync(path, copy);
    return true;
  } catch {
    // Not every disk has links.
  }
  try {
    renameSync(path, copy);
    return true;
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw caught;
  }
}

function isStoredAccount(value: unknown): value is StoredAccount {
  if (!value || typeof value !== "object") return false;
  const account = value as Record<string, unknown>;
  return (
    typeof account.id === "string" &&
    typeof account.baseUrl === "string" &&
    typeof account.subjectId === "string" &&
    typeof account.email === "string" &&
    (account.workspaceId === null || typeof account.workspaceId === "string")
  );
}

/**
 * The account list (a small JSON file read synchronously at launch, so the
 * first window knows what to show without waiting) and the encrypted
 * credentials next to it.
 */
export class AccountStore {
  private state: AccountsState;
  /** Files that exist but couldn't be read (in full): set aside, never overwritten. */
  private readonly unread = new Set<string>();
  /** The name each of them is set aside under, the same until that worked. */
  private readonly copies = new Map<string, string>();
  /** Whether `accounts.json` was read in full or saved since the app started. */
  private listed: boolean;
  /** Accounts that were removed while a file may still list them: it may not bring them back. */
  private readonly removed = new Set<string>();

  constructor(
    private readonly directory: string,
    private readonly cipher: SecretCipher,
  ) {
    mkdirSync(join(directory, TOKENS_DIR), { recursive: true, mode: 0o700 });
    this.deleteOldSetAside();
    const saved = this.read(INDEX_FILE);
    const backup = this.read(BACKUP_FILE);
    this.listed = saved !== null && !this.unread.has(INDEX_FILE);
    this.state = this.complete(saved, backup) ?? { accounts: [], activeId: null };
    // The first launch of a version that keeps the backup, or one after an older version ran.
    // Never from a list that was only partly understood: the backup may know more.
    if (this.listed && signIns(saved) !== signIns(backup)) this.backUp();
  }

  snapshot(): AccountsState {
    return {
      accounts: this.state.accounts.map((account) => ({ ...account })),
      activeId: this.state.activeId,
    };
  }

  get(id: string): StoredAccount | null {
    return this.state.accounts.find((account) => account.id === id) ?? null;
  }

  active(): StoredAccount | null {
    return this.state.activeId ? this.get(this.state.activeId) : null;
  }

  setActive(id: string | null): void {
    this.readAgain();
    if (id !== null && !this.get(id)) return;
    if (id === this.state.activeId) return;
    this.state.activeId = id;
    // The backup too, so the app reopens with this account when the list can't be read.
    this.quietly(() => this.writeSignIns());
  }

  /**
   * Add a freshly signed-in identity. The same person on the same server is
   * the same account signed in again: it keeps its id, so its window, its
   * browser storage and its links stay put.
   */
  upsert(input: Omit<StoredAccount, "id">, token: string): StoredAccount {
    this.readAgain();
    const baseUrl = normalizeServerUrl(input.baseUrl) ?? input.baseUrl;
    const existing = this.state.accounts.find(
      (account) => account.baseUrl === baseUrl && account.subjectId === input.subjectId,
    );
    const account: StoredAccount = {
      ...existing,
      ...input,
      baseUrl,
      id: existing?.id ?? randomUUID(),
      workspaceId: input.workspaceId ?? existing?.workspaceId ?? null,
    };
    delete account.signedOut;
    this.writeToken(account.id, token);
    const before = this.state;
    this.state = {
      accounts: existing
        ? before.accounts.map((candidate) => (candidate.id === account.id ? account : candidate))
        : [...before.accounts, account],
      activeId: account.id,
    };
    try {
      this.writeSignIns();
    } catch (caught) {
      // The person is told it failed, so nothing may look signed in.
      this.state = before;
      // An account that was still signed in keeps the new credential, which works as well.
      if (!existing || existing.signedOut) {
        try {
          rmSync(this.tokenPath(account.id), { force: true });
        } catch {
          // Nothing uses it: the account isn't listed as signed in.
        }
      }
      throw caught;
    }
    return account;
  }

  update(
    id: string,
    patch: Partial<Pick<StoredAccount, "workspaceId" | "email" | "signedOut" | "lastPath">>,
  ): void {
    this.readAgain();
    const account = this.get(id);
    if (!account) return;
    const next = { ...account, ...patch };
    if (!next.signedOut) delete next.signedOut;
    if (JSON.stringify(next) === JSON.stringify(account)) return;
    this.state.accounts = this.state.accounts.map((candidate) =>
      candidate.id === id ? next : candidate,
    );
    this.quietly(() => {
      if (next.signedOut === account.signedOut) this.write();
      else this.writeSignIns();
    });
  }

  /** Remove an account and its credential. The active account moves to the next one. */
  remove(id: string): void {
    this.readAgain();
    rmSync(this.tokenPath(id), { force: true });
    this.removed.add(id);
    this.state.accounts = this.state.accounts.filter((account) => account.id !== id);
    if (this.state.activeId === id) this.state.activeId = this.state.accounts[0]?.id ?? null;
    // The credential is gone, so the person is signed out whether or not this can be saved.
    this.quietly(() => {
      try {
        this.writeSignIns();
      } catch (caught) {
        // The list still has the account, so a note next to its credential says it was removed.
        try {
          writeFileSync(this.removedPath(id), "", { mode: 0o600 });
        } catch {
          // Then it is listed again after a restart, without its credential.
        }
        throw caught;
      }
    });
  }

  token(id: string): string | null {
    try {
      const sealed = readFileSync(this.tokenPath(id));
      return sealed.length > 0 ? this.cipher.decrypt(sealed) : null;
    } catch {
      return null;
    }
  }

  private writeToken(id: string, token: string): void {
    if (!this.cipher.available()) {
      throw new Error("This computer has no secure storage for the sign-in.");
    }
    writeAtomic(this.tokenPath(id), this.cipher.encrypt(token), true);
  }

  private tokenPath(id: string): string {
    if (!/^[A-Za-z0-9-]{1,64}$/u.test(id)) throw new Error("Invalid account id");
    return join(this.directory, TOKENS_DIR, `${id}.bin`);
  }

  private removedPath(id: string): string {
    return this.tokenPath(id).replace(/\.bin$/u, ".removed");
  }

  /** The accounts in one of the store's files; null when it is missing or can't be read. */
  private read(file: string): AccountsState | null {
    this.unread.delete(file);
    try {
      const parsed = JSON.parse(readFileSync(join(this.directory, file), "utf8")) as {
        accounts?: unknown;
        activeId?: unknown;
      };
      if (!Array.isArray(parsed.accounts)) throw new Error("no accounts");
      const accounts = parsed.accounts.filter(isStoredAccount);
      if (accounts.length < parsed.accounts.length) this.unread.add(file);
      return {
        accounts,
        activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
      };
    } catch (caught) {
      const code = (caught as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      this.unread.add(file);
      // Not the error itself: a parse error quotes the file.
      console.warn(`${file} couldn't be read (${code ?? "damaged"})`);
      return null;
    }
  }

  /**
   * The list, or the backup when it can't be read. A list that was only partly
   * understood gets the accounts it lacks from the backup. An account whose
   * credential is gone signed out after the backup was made and stays out.
   */
  private complete(
    saved: AccountsState | null,
    backup: AccountsState | null,
  ): AccountsState | null {
    const known = saved ?? backup;
    if (!known) return null;
    for (const { id } of [...(saved?.accounts ?? []), ...(backup?.accounts ?? [])]) {
      if (this.wasRemoved(id)) this.removed.add(id);
    }
    const accounts = (saved?.accounts ?? []).filter(({ id }) => !this.removed.has(id));
    if (backup && (!saved || this.unread.has(INDEX_FILE))) {
      for (const account of backup.accounts) {
        if (accounts.some(({ id }) => id === account.id) || this.removed.has(account.id)) continue;
        if (this.hasToken(account.id)) accounts.push(account);
      }
    }
    const activeId = accounts.some(({ id }) => id === known.activeId)
      ? known.activeId
      : (accounts[0]?.id ?? null);
    return { accounts, activeId };
  }

  /** False only when the credential is certainly gone, not when it can't be read right now. */
  private hasToken(id: string): boolean {
    try {
      statSync(this.tokenPath(id));
      return true;
    } catch (caught) {
      const { code } = caught as NodeJS.ErrnoException;
      return code !== undefined && code !== "ENOENT";
    }
  }

  /**
   * Removed while the list couldn't be saved (see `remove`). A credential next
   * to the note is a later sign-in, made in an older version that doesn't know
   * the note: the account is back.
   */
  private wasRemoved(id: string): boolean {
    try {
      if (!existsSync(this.removedPath(id))) return false;
    } catch {
      return false;
    }
    try {
      if (statSync(this.tokenPath(id)).size === 0) return true;
    } catch {
      return true;
    }
    try {
      rmSync(this.removedPath(id), { force: true });
    } catch {
      // Ignored as long as the credential is there.
    }
    return false;
  }

  /**
   * Before a change: files that were only locked while the app started can be
   * read by now. The account on screen stays the active one.
   */
  private readAgain(): void {
    if (this.listed) return;
    const backupUnread = this.unread.has(BACKUP_FILE);
    const saved = this.read(INDEX_FILE);
    if (!saved && !backupUnread) return;
    const found = this.complete(saved, this.read(BACKUP_FILE));
    if (!found) return;
    const shown = found.accounts.find(({ id }) => id === this.state.activeId);
    this.state = shown ? { ...found, activeId: shown.id } : found;
  }

  /**
   * A full disk must not break navigation or signing out: the change then lasts
   * until the app quits, and the next save that works includes it.
   */
  private quietly(save: () => void): void {
    try {
      save();
    } catch (caught) {
      const { code } = caught as NodeJS.ErrnoException;
      console.warn(`${INDEX_FILE} couldn't be saved (${code ?? "unknown"})`);
    }
  }

  /**
   * Written on every page change, which shouldn't wait for the disk, except the
   * first time after the list couldn't be read or an account's removal couldn't be saved.
   */
  private write(): void {
    if (this.listed && this.removed.size === 0) this.save(INDEX_FILE, false);
    else this.writeSignIns();
  }

  /**
   * After signing in or out. The list goes first: until it is on disk, the
   * previous backup may be the only copy that can be read.
   */
  private writeSignIns(): void {
    this.save(INDEX_FILE, true);
    this.listed = true;
    this.backUp();
    for (const id of this.removed) {
      try {
        rmSync(this.removedPath(id), { force: true });
      } catch {
        // The note is left behind; nothing lists the account any more.
      }
    }
    this.removed.clear();
  }

  /** Damaged lists are kept for a while in case someone needs them, but they name people. */
  private deleteOldSetAside(): void {
    try {
      for (const name of readdirSync(this.directory)) {
        const time = SET_ASIDE_FILE.exec(name)?.[1];
        if (!time || Date.now() - Number(time) < KEEP_SET_ASIDE_MS) continue;
        try {
          rmSync(join(this.directory, name));
        } catch {
          // The next launch tries again.
        }
      }
    } catch {
      // The next launch tries again.
    }
  }

  private backUp(): void {
    try {
      this.save(BACKUP_FILE, true);
    } catch {
      // An older copy could bring back an account that signed out.
      try {
        if (!this.unread.has(BACKUP_FILE)) {
          rmSync(join(this.directory, BACKUP_FILE), { force: true });
        }
      } catch {
        // The list itself is still saved.
      }
    }
  }

  private save(file: string, flush: boolean): void {
    const path = join(this.directory, file);
    if (this.unread.has(file) && !this.copies.has(file)) {
      this.copies.set(file, path.replace(/\.json$/u, `.damaged-${Date.now()}.json`));
    }
    const keepOld = this.unread.has(file) ? this.copies.get(file) : undefined;
    writeAtomic(path, `${JSON.stringify(this.state, null, 2)}\n`, flush, keepOld);
    this.unread.delete(file);
    this.copies.delete(file);
  }
}

/** Who is in the list and whether they are signed in: what the backup must agree on. */
function signIns(state: AccountsState | null): string | null {
  return (
    state &&
    state.accounts
      .map((account) => `${account.id}${account.signedOut ? " signed out" : ""}`)
      .sort()
      .join()
  );
}
