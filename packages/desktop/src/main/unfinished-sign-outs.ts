import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeAtomic, type SecretCipher } from "./accounts";

/** A session nobody signs in to anymore lasts seven days on the server at most. */
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 15 * 60_000;
const DIRECTORY = "sign-outs";
/** Named by when the person signed out, so an old one goes without being opened. */
const FILE = /^(\d+)-[\da-f-]{36}\.bin$/u;

/**
 * Sign-outs the server hasn't heard of yet. The app has already forgotten these
 * accounts; their credentials wait here, encrypted and apart from the accounts,
 * only to end their sessions on the server. Nothing signs in with them.
 */
export class UnfinishedSignOuts {
  private readonly directory: string;
  /** Files the keyring wouldn't open: asked again at the next launch, not every time. */
  private readonly unopened = new Set<string>();
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = FIRST_RETRY_MS;

  constructor(
    dataDir: string,
    private readonly options: {
      /** Available only when the system really encrypts; otherwise nothing is kept. */
      cipher: SecretCipher;
      /** Resolves once the server says the session is over; rejects when that isn't known. */
      endSession(baseUrl: string, token: string): Promise<unknown>;
      online(): boolean;
    },
  ) {
    this.directory = join(dataDir, DIRECTORY);
  }

  /** Remember a sign-out the server didn't confirm. Never stands in the way of signing out. */
  keep(baseUrl: string, token: string): void {
    try {
      if (!this.options.cipher.available()) return;
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeAtomic(
        join(this.directory, `${Date.now()}-${randomUUID()}.bin`),
        this.options.cipher.encrypt(JSON.stringify({ baseUrl, token })),
        true,
      );
    } catch (caught) {
      const { code } = caught as NodeJS.ErrnoException;
      console.warn(`An unfinished sign-out couldn't be kept (${code ?? "unknown"})`);
      return;
    }
    this.retryMs = FIRST_RETRY_MS;
    this.schedule();
  }

  /** Tell the servers now, and keep trying while the app runs and any are left. */
  finish(): Promise<void> {
    this.retryMs = FIRST_RETRY_MS;
    return this.run();
  }

  private run(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = null;
      if (this.waiting().length > 0) this.schedule();
    });
    return this.running;
  }

  private async round(): Promise<void> {
    const files = this.waiting();
    if (files.length === 0 || !this.options.online()) return;
    const ended = await Promise.all(files.map((file) => this.end(file)));
    if (ended.includes(false)) this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
  }

  /** Whether this one needs no further try. */
  private async end(file: string): Promise<boolean> {
    let saved: { baseUrl: string; token: string };
    try {
      const sealed = readFileSync(join(this.directory, file));
      saved = JSON.parse(this.options.cipher.decrypt(sealed)) as typeof saved;
    } catch {
      this.unopened.add(file);
      return true;
    }
    try {
      await this.options.endSession(saved.baseUrl, saved.token);
      rmSync(join(this.directory, file), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    // Offline costs nothing to check, so coming back online is noticed soon.
    const delay = this.options.online() ? this.retryMs : FIRST_RETRY_MS;
    this.timer = setTimeout(() => void this.run(), delay);
    this.timer.unref?.();
  }

  /** The files still to do. Expired and half-written ones are deleted on the way. */
  private waiting(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return [];
    }
    return names.filter((name) => {
      const savedAt = FILE.exec(name)?.[1];
      // Either way round, so a clock that was wrong can't keep one for good.
      if (savedAt && Math.abs(Date.now() - Number(savedAt)) < SESSION_LIFETIME_MS) {
        return !this.unopened.has(name);
      }
      try {
        rmSync(join(this.directory, name), { force: true });
      } catch {
        // The next round tries again.
      }
      return false;
    });
  }
}
