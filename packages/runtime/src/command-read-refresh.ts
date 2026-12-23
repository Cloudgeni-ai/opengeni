import type { AttemptToolResult } from "@opengeni/contracts";
import { ProviderCommandObservationUnavailableError } from "./sandbox/provider-command-session";
import { SelfhostedControlError } from "./sandbox/selfhosted/control-rpc";
import { OpStreamUnavailableError } from "./sandbox/selfhosted/op-transport";

/** Default waits, matching the API's command_read and command_wait. */
const COMMAND_READ_DEFAULT_SECONDS = 30;
const COMMAND_WAIT_DEFAULT_SECONDS = 45;
const COMMAND_READ_MAX_WAIT_SECONDS = 50;
/** The least time one live refresh gets, so a read that asked for no wait
 * (or has under this left) still refreshes a machine that answers. */
const MIN_REFRESH_BUDGET_MS = 5_000;
/** How often the commands are refreshed while an API read is held. */
const REFRESH_INTERVAL_MS = 1_000;

/** A live refresh still going when its budget ran out. */
const REFRESH_TIMED_OUT = Symbol("refresh timed out");

/** `refresh(commandId)`, unless it is still going after `budgetMs` or `signal`
 * aborts first: a machine that does not answer (its host restarting, say) can
 * hold a refresh for minutes, longer than the caller's wait. Then the read
 * goes on without it; the refresh, a read only, settles by itself. */
async function refreshWithin(
  refresh: (commandId: string) => Promise<boolean>,
  commandId: string,
  budgetMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean | typeof REFRESH_TIMED_OUT> {
  const refreshing = refresh(commandId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      refreshing,
      new Promise<typeof REFRESH_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(REFRESH_TIMED_OUT), Math.max(0, budgetMs));
        onAbort = () => resolve(REFRESH_TIMED_OUT);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    // Settled unobserved once the budget ran out: never an unhandled rejection.
    refreshing.catch(() => undefined);
  }
}

type RefreshCommand = (commandId: string) => Promise<boolean>;

/** The live refreshes of one read: whose output is known not to be fresh, and
 * the one time bound they all share. */
class CommandRefreshes {
  private readonly failed = new Set<string>();
  private readonly answered = new Set<string>();
  /** The refresh under way: since when, and the commands it holds up. */
  private pending: { since: number; commandIds: readonly string[] } | undefined;

  constructor(
    private readonly refresh: RefreshCommand,
    /** The refreshes all end by the caller's deadline, or a few seconds in for
     * a shorter wait, however many commands there are, so several slow ones
     * cannot add up past it. */
    private readonly deadline: number,
    private readonly signal: AbortSignal | undefined,
    /** A refresh without an answer for this long is an unanswered one. */
    private readonly unansweredMs: number,
  ) {}

  /** Refreshes each command once. Returns those this turn owns, or `null`
   * once the time ran out or `signal` aborted. */
  async pass(
    commandIds: readonly string[],
    signal: AbortSignal | undefined = this.signal,
  ): Promise<string[] | null> {
    const owned: string[] = [];
    for (const [index, commandId] of commandIds.entries()) {
      this.pending = { since: Date.now(), commandIds: commandIds.slice(index) };
      try {
        const refreshed = await refreshWithin(
          this.refresh,
          commandId,
          this.deadline - Date.now(),
          signal,
        );
        if (refreshed === REFRESH_TIMED_OUT) {
          for (const stale of this.heldUp()) this.failed.add(stale);
          return null;
        }
        this.answered.add(commandId);
        this.failed.delete(commandId);
        if (refreshed) owned.push(commandId);
      } catch (error) {
        if (signal?.aborted || !isTransientRefreshFailure(error)) throw error;
        // A failed live refresh must not hide durable output, which the API
        // reauthorizes before it answers. Within the caller's own wait the next
        // pass refreshes the same retained command again exactly like a quiet
        // refresh; that is a read only, never a Start or stdin replay.
        this.failed.add(commandId);
        owned.push(commandId);
      } finally {
        this.pending = undefined;
      }
    }
    return owned;
  }

  /** Refreshes the commands once a second until `over`, no more of them owned,
   * or out of time: not again just before `until`, when the read ends anyway.
   * Rejects when a refresh fails closed. */
  async keepRefreshing(
    commandIds: readonly string[],
    until: number,
    over: AbortSignal,
  ): Promise<void> {
    let owned: string[] | null = [...commandIds];
    while (owned && owned.length > 0) {
      await sleepUnless(over, REFRESH_INTERVAL_MS);
      if (over.aborted || until - Date.now() < REFRESH_INTERVAL_MS / 2) return;
      owned = await this.pass(owned, over);
    }
  }

  /** The commands whose last refresh failed or is held up. */
  unavailable(): ReadonlySet<string> {
    return new Set([...this.failed, ...this.heldUp()]);
  }

  /** The commands the refresh under way leaves without fresh output: like after
   * a transient failure, the retained output stands, marked as not fresh. The
   * wait ending during a refresh says nothing about a machine that answered
   * before; only a refresh unanswered for long does. */
  private heldUp(): readonly string[] {
    if (!this.pending) return [];
    const { since, commandIds } = this.pending;
    return Date.now() - since >= this.unansweredMs
      ? commandIds
      : commandIds.filter((commandId) => !this.answered.has(commandId));
  }
}

/** First-party execution edge only. API reads authorize before provider access
 * and remain the sole terminal-observation authority. No background poller:
 * the refreshes live exactly as long as this read.
 *
 * One API call holds the caller's whole wait, and the live refreshes run beside
 * it. The API sees what a refresh recorded, reauthorizes on every recheck and
 * before the final read, and answers once the commands settle (all, or any for `waitFor: "any"`), at the
 * deadline, or on a yield; new output alone does not end it. Asking again every
 * second instead would set up and authorize a whole request each time. */
export async function executeCommandReadWithRefresh(input: {
  toolName: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  refresh: RefreshCommand;
  /** `signal` ends a held read whose refresh failed closed. */
  call: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<AttemptToolResult>;
  /** Whether a held read ended because its connection did. Such a read changed
   * nothing and is asked again. */
  connectionLost?: (error: unknown) => boolean;
  /** The least time the live refreshes get in all; tests shorten it. */
  minRefreshBudgetMs?: number;
}): Promise<AttemptToolResult> {
  const { args, signal } = input;
  const seconds =
    args.waitSeconds ??
    (input.toolName === "command_wait"
      ? COMMAND_WAIT_DEFAULT_SECONDS
      : COMMAND_READ_DEFAULT_SECONDS);
  const multi = Array.isArray(args.commandIds);
  if (
    (multi
      ? !(args.commandIds as unknown[]).every((id) => typeof id === "string")
      : typeof args.commandId !== "string") ||
    typeof seconds !== "number" ||
    !Number.isInteger(seconds) ||
    seconds < 0 ||
    seconds > COMMAND_READ_MAX_WAIT_SECONDS
  )
    return await input.call(args, signal);
  const waitFor = args.waitFor === "any" ? "any" : "all";
  const started = Date.now();
  const deadline = started + seconds * 1000;
  const secondsLeft = () => Math.max(0, Math.round((deadline - Date.now()) / 1000));
  const minRefreshBudgetMs = input.minRefreshBudgetMs ?? MIN_REFRESH_BUDGET_MS;
  const refreshes = new CommandRefreshes(
    input.refresh,
    Math.max(deadline, started + minRefreshBudgetMs),
    signal,
    minRefreshBudgetMs,
  );
  const readNow = async () => await input.call({ ...args, waitSeconds: 0 }, signal);
  const finish = (result: AttemptToolResult, deadlineReached = false) =>
    finishReceipt(result, started, seconds, waitFor, refreshes.unavailable(), deadlineReached);

  let result = await readNow();
  while (true) {
    const snapshot = commandSnapshot(result, waitFor);
    if (!snapshot) return result;
    if (snapshot.settled || snapshot.yielded || signal?.aborted) return finish(result);
    const owned = await refreshes.pass(snapshot.running);
    if (owned === null) {
      // The wait is spent: one last read without waiting, which reauthorizes
      // and picks up anything the command recorded meanwhile.
      return signal?.aborted ? finish(result) : finish(await readNow(), true);
    }
    if (secondsLeft() === 0) return finish(await readNow(), true);
    const heldAt = Date.now();
    try {
      result = await holdRead(input, secondsLeft(), deadline, refreshes, owned);
    } catch (error) {
      if (signal?.aborted || !input.connectionLost?.(error)) throw error;
      result = await readNow();
    }
    const held = commandSnapshot(result, waitFor);
    if (held && !held.settled && !held.yielded) {
      if (secondsLeft() === 0) return finish(result, true);
      // The wait ended early, as when the API process behind it is being
      // replaced: hold the rest of it on another one, never in a burst.
      await sleepUnless(signal, heldAt + REFRESH_INTERVAL_MS - Date.now());
    }
  }
}

/** One API read that waits `waitSeconds` while the owned commands are
 * refreshed. A refresh that fails closed ends it with that failure. */
async function holdRead(
  input: Pick<Parameters<typeof executeCommandReadWithRefresh>[0], "args" | "signal" | "call">,
  waitSeconds: number,
  /** When the caller's wait ends. The API waits whole seconds, so its read may
   * end a little later; the refreshes do not. */
  deadline: number,
  refreshes: CommandRefreshes,
  owned: readonly string[],
): Promise<AttemptToolResult> {
  const refused = new AbortController();
  const over = new AbortController();
  const holding = input.call(
    { ...input.args, waitSeconds },
    input.signal ? AbortSignal.any([input.signal, refused.signal]) : refused.signal,
  );
  const refreshing = refreshes.keepRefreshing(
    owned,
    Math.min(deadline, Date.now() + waitSeconds * 1000),
    over.signal,
  );
  // Whichever is given up settles unobserved: never an unhandled rejection.
  holding.catch(() => undefined);
  refreshing.catch(() => undefined);
  try {
    return await Promise.race([holding, refreshing.then(() => holding)]);
  } catch (error) {
    refused.abort(error);
    throw error;
  } finally {
    over.abort();
  }
}

async function sleepUnless(signal: AbortSignal | undefined, ms: number): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Fail closed for unknown faults, fencing, consent, and integrity errors.
 * Neither exception text nor a generic retryable flag is sufficient evidence.
 * A provider observation that missed its bounded read window is transient only
 * when the provider itself marked another read of the same invocation safe. */
function isTransientRefreshFailure(error: unknown): boolean {
  if (error instanceof ProviderCommandObservationUnavailableError) return error.readRetryAllowed;
  if (error instanceof SelfhostedControlError) {
    return (
      !error.fenced &&
      !error.payloadTooLarge &&
      (error.agentOffline || error.reason === "agent_reconnecting" || error.draining)
    );
  }
  if (error instanceof OpStreamUnavailableError) return error.unavailableKind === "transport";
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return (
    typeof code === "string" &&
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EAI_AGAIN",
    ].includes(code)
  );
}

type CommandReceipt = { terminal: boolean; chunks: unknown[] } & Record<string, unknown>;

function isCommandReceipt(value: unknown): value is CommandReceipt {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).terminal === "boolean" &&
    Array.isArray((value as Record<string, unknown>).chunks)
  );
}

/** One read (`commandId`) or several (`commandIds`, under `commands`). */
function commandSnapshot(
  result: AttemptToolResult,
  waitFor: "all" | "any",
): {
  value: Record<string, unknown>;
  settled: boolean;
  yielded: boolean;
  running: string[];
} | null {
  if (result.isError || result.content[0]?.type !== "text") return null;
  let value: unknown;
  try {
    value = JSON.parse(result.content[0].text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const commands = Array.isArray(record.commands) ? record.commands : [record];
  if (commands.length === 0 || !commands.every(isCommandReceipt)) return null;
  const running = commands.filter((command) => !command.terminal);
  return {
    value: record,
    settled: waitFor === "all" ? running.length === 0 : running.length < commands.length,
    yielded: record.yielded === true,
    running: running.flatMap((command) =>
      typeof command.commandId === "string" ? [command.commandId] : [],
    ),
  };
}

function finishReceipt(
  result: AttemptToolResult,
  started: number,
  seconds: number,
  waitFor: "all" | "any",
  unavailable: ReadonlySet<string>,
  deadlineReached = false,
): AttemptToolResult {
  const snapshot = commandSnapshot(result, waitFor);
  if (!snapshot) return result;
  const waitedMs = Date.now() - started;
  const freshness = { status: "refresh_unavailable", retryable: true } as const;
  const stale = (command: CommandReceipt) =>
    !command.terminal && typeof command.commandId === "string" && unavailable.has(command.commandId)
      ? { ...command, freshness }
      : command;
  const value = Array.isArray(snapshot.value.commands)
    ? { ...snapshot.value, commands: (snapshot.value.commands as CommandReceipt[]).map(stale) }
    : stale(snapshot.value as CommandReceipt);
  const fields = {
    waitedMs,
    timedOut:
      seconds > 0 &&
      (deadlineReached || waitedMs >= seconds * 1000) &&
      !snapshot.settled &&
      !snapshot.yielded,
  };
  const patched = { ...value, ...fields };
  return {
    ...result,
    ...(result.structuredContent
      ? { structuredContent: patched as NonNullable<AttemptToolResult["structuredContent"]> }
      : {}),
    content: result.content.map((part, index) =>
      index === 0 && part.type === "text" ? { ...part, text: JSON.stringify(patched) } : part,
    ),
  };
}
