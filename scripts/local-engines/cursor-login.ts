import { randomUUID } from "node:crypto";

/** What Opengeni stores about the account. The service itself keeps nothing. */
export type CursorAccount = {
  apiKey: string;
  expiresAtMs: number;
  userId: string;
  email: string;
  models: string[];
};
type Login = (onUrl: (url: string) => void, signal: AbortSignal) => Promise<CursorAccount>;
export type LoginState =
  | { status: "pending" }
  | { status: "failed" }
  | { status: "connected"; account: CursorAccount };

/** The models offered through Cursor. Opengeni keeps the same list
 * (packages/config/src/models/cursor-subscription-ids.ts). */
export const OFFERED_CURSOR_MODEL =
  /^(?:composer-[a-z0-9._-]+|grok-5(?:\.\d+)?|gpt-6\.3-astra|claude-opus-5-6)$/u;

export const offeredCursorModels = (models: { id: string }[]) =>
  models.map((model) => model.id).filter((id) => OFFERED_CURSOR_MODEL.test(id));

export const LIST_TIMEOUT_MS = 10_000;
/** The SDK's list call has no deadline of its own. */
export async function within<T>(ms: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Cursor's models took too long")), ms);
  });
  return await Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** The offered models an account has now. */
export async function cursorModels(apiKey: string): Promise<string[]> {
  const { Cursor } = await import("@cursor/sdk");
  return offeredCursorModels(await within(LIST_TIMEOUT_MS, Cursor.models.list({ apiKey })));
}

/** Cursor's browser sign-in: it mints a personal key that the owner can revoke. */
export const cursorLogin: Login = async (onUrl, signal) => {
  const { Cursor } = await import("@cursor/sdk");
  const { apiKey, apiKeyExpiresAtMs } = await Cursor.auth.login({
    store: null,
    openBrowser: false,
    onLoginUrl: onUrl,
    signal,
    apiKeyName: "Opengeni",
  });
  const [me, models] = await Promise.all([Cursor.me({ apiKey }), Cursor.models.list({ apiKey })]);
  if (me.userId === undefined || !me.userEmail) throw new Error("Not a personal account");
  return {
    apiKey,
    expiresAtMs: apiKeyExpiresAtMs,
    userId: String(me.userId),
    email: me.userEmail,
    models: offeredCursorModels(models),
  };
};

/** Sign-ins in progress. Each is handed out once, then forgotten. */
export function cursorLogins(login: Login = cursorLogin, ttlMs = 10 * 60_000) {
  const open = new Map<string, { state: LoginState; stop: () => void }>();
  return {
    async start() {
      const id = randomUUID();
      const controller = new AbortController();
      const timer = setTimeout(() => stop(), ttlMs);
      const stop = () => {
        clearTimeout(timer);
        controller.abort();
        open.delete(id);
      };
      timer.unref();
      const entry: { state: LoginState; stop: () => void } = { state: { status: "pending" }, stop };
      open.set(id, entry);
      const url = await new Promise<string>((resolve, reject) => {
        login(resolve, controller.signal).then(
          (account) => {
            entry.state = { status: "connected", account };
          },
          () => {
            // Never repeat the library's message: it can quote the sign-in URL.
            entry.state = { status: "failed" };
            reject(new Error("Cursor sign-in could not start"));
          },
        );
      }).catch((error) => {
        stop();
        throw error;
      });
      return { id, url };
    },
    take(id: string): LoginState {
      const entry = open.get(id);
      if (!entry) return { status: "failed" };
      if (entry.state.status !== "pending") entry.stop();
      return entry.state;
    },
    close() {
      for (const entry of [...open.values()]) entry.stop();
    },
  };
}
