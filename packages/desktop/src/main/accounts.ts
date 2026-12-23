import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * `flush` waits until the data is on disk, so losing power can't leave an empty
 * file. `beforeReplace` runs once the new data is safely written.
 */
function writeAtomic(
  path: string,
  data: string | Buffer,
  flush: boolean,
  beforeReplace?: () => void,
): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600, flush });
  beforeReplace?.();
  renameSync(temporary, path);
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

  constructor(
    private readonly directory: string,
    private readonly cipher: SecretCipher,
  ) {
    mkdirSync(join(directory, TOKENS_DIR), { recursive: true, mode: 0o700 });
    const saved = this.read(INDEX_FILE);
    const backup = this.read(BACKUP_FILE);
    this.state = this.complete(saved, backup) ?? { accounts: [], activeId: null };
    // The first launch of a version that keeps the backup, or one after an older version ran.
    // Never from a list that was only partly understood: the backup may know more.
    if (saved && !this.unread.has(INDEX_FILE) && signIns(saved) !== signIns(backup)) this.backUp();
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
    this.write();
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
    this.state.accounts = existing
      ? this.state.accounts.map((candidate) => (candidate.id === account.id ? account : candidate))
      : [...this.state.accounts, account];
    this.state.activeId = account.id;
    this.writeSignIns();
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
    if (next.signedOut === account.signedOut) this.write();
    else this.writeSignIns();
  }

  /** Remove an account and its credential. The active account moves to the next one. */
  remove(id: string): void {
    this.readAgain();
    rmSync(this.tokenPath(id), { force: true });
    this.state.accounts = this.state.accounts.filter((account) => account.id !== id);
    if (this.state.activeId === id) this.state.activeId = this.state.accounts[0]?.id ?? null;
    this.writeSignIns();
  }

  token(id: string): string | null {
    try {
      return this.cipher.decrypt(readFileSync(this.tokenPath(id)));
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
   * understood gets the accounts it lacks from the backup, except those that
   * signed out since: their credential is gone.
   */
  private complete(
    saved: AccountsState | null,
    backup: AccountsState | null,
  ): AccountsState | null {
    const known = saved ?? backup;
    if (!known) return null;
    const accounts = [...known.accounts];
    if (saved && backup && this.unread.has(INDEX_FILE)) {
      for (const account of backup.accounts) {
        if (!accounts.some(({ id }) => id === account.id) && this.hasToken(account.id)) {
          accounts.push(account);
        }
      }
    }
    const activeId = accounts.some(({ id }) => id === known.activeId)
      ? known.activeId
      : (accounts[0]?.id ?? null);
    return { accounts, activeId };
  }

  private hasToken(id: string): boolean {
    try {
      return existsSync(this.tokenPath(id));
    } catch {
      return false;
    }
  }

  /** Before a change: files that were only locked while the app started can be read by now. */
  private readAgain(): void {
    if (!this.unread.has(INDEX_FILE)) return;
    const backupUnread = this.unread.has(BACKUP_FILE);
    const saved = this.read(INDEX_FILE);
    if (!saved && !backupUnread) return;
    this.state = this.complete(saved, this.read(BACKUP_FILE)) ?? this.state;
  }

  /** Written on every page change, which shouldn't wait for the disk. */
  private write(): void {
    this.save(INDEX_FILE, false);
  }

  /**
   * After signing in or out. The list goes first: until it is on disk, the
   * previous backup may be the only copy that can be read.
   */
  private writeSignIns(): void {
    this.save(INDEX_FILE, true);
    this.backUp();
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
    writeAtomic(path, `${JSON.stringify(this.state, null, 2)}\n`, flush, () => {
      if (!this.unread.has(file)) return;
      try {
        renameSync(path, path.replace(/\.json$/u, `.damaged-${Date.now()}.json`));
      } catch (caught) {
        // Removed since it was read: there is nothing to keep.
        if ((caught as NodeJS.ErrnoException).code !== "ENOENT") throw caught;
      }
      this.unread.delete(file);
    });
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
