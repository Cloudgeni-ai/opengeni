import type { SessionEvent } from "@opengeni/contracts";
import {
  COMMAND_OUTPUT_DEFAULT_BYTES,
  COMMAND_OUTPUT_MAX_BYTES,
} from "@opengeni/db/session-background-commands";
import { ToolArgumentError } from "./tool-refusal";

export const COMMAND_READ_MAX_WAIT_SECONDS = 50;
export const COMMAND_WAIT_DEFAULT_SECONDS = 45;
/** command_read also waits by default while the command runs. */
export const COMMAND_READ_DEFAULT_SECONDS = 30;
/** Most commands one command_wait call can wait on together. */
export const COMMAND_WAIT_MAX_COMMANDS = 8;
/** Events after which a Steer may be waiting; they recheck `yieldTo` at once.
 * The last covers an automation's next run that takes over its running turn. */
const YIELD_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.control.steer_requested",
  "session.queue.changed",
  "system.update.pending",
]);
/** Durable rechecks without live events, and the first one of every wait: a
 * subscription can reach the broker just after an event passed it. */
const DURABLE_RECHECK_MS = 1_000;
const YIELD_RECHECK_MS = 5_000;
/** Durable rechecks while live events arrive. Every settlement and every Steer
 * publishes its event once committed, and the bus reports each gap in its
 * delivery, so these cover only a publisher that died in between. */
const LIVE_RECHECK_MS = 10_000;

type CommandReadShape = { terminal: boolean; chunks: unknown[]; hasMore?: boolean };

type WaitControls = {
  waitSeconds?: number;
  maxOutputBytes?: number | undefined;
  signal?: AbortSignal;
  /** `onTerminated` is called when live events stop before the unsubscribe. */
  subscribe: (
    onEvents: (events: SessionEvent[]) => void,
    onTerminated: () => void,
  ) => Promise<() => void>;
  /** Live events may have been missed (a reconnect or a broker route change):
   * the wait reads durable state again. Returns the function that stops it.
   * Without it, a wait cannot tell and rechecks every second. */
  subscribeRecovery?: ((onRecovery: () => void) => () => void) | undefined;
  /**
   * Ends the wait early with the ordinary current read when true, for example
   * once a Steer waits for the caller's turn. Checked at the start, on each
   * Steer notice or recovery and every few seconds; the command keeps running.
   */
  yieldTo?: (() => Promise<boolean>) | undefined;
  /**
   * Ends the wait early with the ordinary current read: this process is
   * shutting down and would otherwise cut the caller off mid-wait. The caller
   * asks again and reaches another replica.
   */
  drain?: AbortSignal | undefined;
};

function validateWaitControls(input: {
  waitSeconds?: number;
  maxOutputBytes?: number | undefined;
}) {
  const seconds = input.waitSeconds ?? 0;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > COMMAND_READ_MAX_WAIT_SECONDS) {
    throw new ToolArgumentError("waitSeconds must be between 0 and 50");
  }
  if (
    input.maxOutputBytes !== undefined &&
    (!Number.isInteger(input.maxOutputBytes) ||
      input.maxOutputBytes < 4 ||
      input.maxOutputBytes > COMMAND_OUTPUT_MAX_BYTES)
  ) {
    throw new ToolArgumentError("maxOutputBytes must be between 4 and 65536");
  }
  return seconds;
}

/**
 * Waits until the listed commands settle (all of them, or any one), the
 * deadline passes, the caller must yield, or the request aborts. New output
 * alone does not end the wait: the read that follows returns the start and end
 * of everything produced meanwhile. Notifications are only wake hints; settled
 * state always comes from `isTerminal`, which reads durable state. Subscribing
 * before the first check closes the finish/subscription race; a recovery
 * signal and the periodic recheck cover lost hints.
 */
async function waitForCommands(
  input: WaitControls & {
    commandIds: string[];
    waitFor: "all" | "any";
    seconds: number;
    isTerminal: (commandId: string) => Promise<boolean>;
  },
): Promise<{ liveFanout: boolean; yielded: boolean }> {
  const deadline = Date.now() + input.seconds * 1000;
  const watched = new Set(input.commandIds);
  const pending = new Set(input.commandIds);
  let unsubscribe: (() => void) | undefined;
  let unsubscribeRecovery: (() => void) | undefined;
  let wake: (() => void) | undefined;
  let changed = false;
  let liveFanout = true;
  let yieldDue = input.yieldTo !== undefined;
  let yieldCheckedAt = 0;
  let recheckedOnce = false;
  const notify = () => {
    changed = true;
    wake?.();
  };
  const ended = () => input.signal?.aborted === true || input.drain?.aborted === true;
  input.signal?.addEventListener("abort", notify);
  input.drain?.addEventListener("abort", notify);
  const recheckAll = () => {
    yieldDue = input.yieldTo !== undefined;
    notify();
  };
  try {
    try {
      unsubscribeRecovery = input.subscribeRecovery?.(recheckAll);
      unsubscribe = await input.subscribe(
        (events) => {
          if (
            events.some(
              (event) =>
                event.type === "session.command.finished" &&
                event.payload !== null &&
                typeof event.payload === "object" &&
                watched.has(String((event.payload as Record<string, unknown>).commandId)),
            )
          )
            notify();
          if (input.yieldTo && events.some((event) => YIELD_EVENT_TYPES.has(event.type))) {
            yieldDue = true;
            notify();
          }
        },
        () => {
          liveFanout = false;
          recheckAll();
        },
      );
    } catch {
      liveFanout = false;
    }
    while (true) {
      changed = false;
      for (const commandId of [...pending]) {
        if (await input.isTerminal(commandId)) pending.delete(commandId);
      }
      const settled =
        input.waitFor === "all" ? pending.size === 0 : pending.size < input.commandIds.length;
      const live = liveFanout && unsubscribeRecovery !== undefined;
      let yielded = false;
      if (
        input.yieldTo &&
        (yieldDue || Date.now() - yieldCheckedAt >= (live ? LIVE_RECHECK_MS : YIELD_RECHECK_MS))
      ) {
        yieldDue = false;
        yieldCheckedAt = Date.now();
        yielded = await input.yieldTo();
      }
      if (settled || yielded || Date.now() >= deadline || ended()) {
        return { liveFanout, yielded };
      }
      if (changed) continue;
      const recheckMs = live && recheckedOnce ? LIVE_RECHECK_MS : DURABLE_RECHECK_MS;
      recheckedOnce = true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            wake = undefined;
            resolve();
          },
          Math.max(0, Math.min(recheckMs, deadline - Date.now())),
        );
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
        if (changed || ended()) wake();
      });
    }
  } finally {
    input.signal?.removeEventListener("abort", notify);
    input.drain?.removeEventListener("abort", notify);
    unsubscribeRecovery?.();
    unsubscribe?.();
  }
}

/** Shared provider-neutral command_read/command_wait operation for one
 * command. With a wait, it returns once the command settles (or on deadline,
 * yield or abort), then reads its output once; without one it reads at once.
 * Every result, including timeout, comes from durable DB state. */
export async function readCommandWithWait<T extends CommandReadShape>(
  input: WaitControls & {
    commandId: string;
    read: () => Promise<T>;
    /** Cheap durable state check used while waiting; defaults to `read`. */
    isTerminal?: (() => Promise<boolean>) | undefined;
  },
) {
  const seconds = validateWaitControls(input);
  const started = Date.now();
  let liveFanout = true;
  let yielded = false;
  if (seconds > 0) {
    const isTerminal = input.isTerminal ?? (async () => (await input.read()).terminal);
    ({ liveFanout, yielded } = await waitForCommands({
      ...input,
      commandIds: [input.commandId],
      waitFor: "all",
      seconds,
      isTerminal: async () => await isTerminal(),
    }));
  }
  const result = await input.read();
  const waitedMs = Date.now() - started;
  return {
    ...result,
    waitedMs,
    timedOut: seconds > 0 && !result.terminal && !yielded && waitedMs >= seconds * 1000,
    aborted: input.signal?.aborted ?? false,
    liveFanout,
    ...(yielded ? { yielded: true as const } : {}),
  };
}

/** The same operation for several commands at once: waits until all (or any)
 * of them settle, then reads each one, splitting the output budget evenly. */
export async function readCommandsWithWait<T extends CommandReadShape>(
  input: WaitControls & {
    commandIds: string[];
    waitFor?: "all" | "any" | undefined;
    read: (commandId: string, maxOutputBytes: number | undefined) => Promise<T>;
    isTerminal: (commandId: string) => Promise<boolean>;
  },
) {
  const seconds = validateWaitControls(input);
  const commandIds = [...new Set(input.commandIds)];
  if (commandIds.length === 0) throw new ToolArgumentError("Pass at least one command ID");
  if (commandIds.length > COMMAND_WAIT_MAX_COMMANDS)
    throw new ToolArgumentError(
      `command_wait accepts at most ${COMMAND_WAIT_MAX_COMMANDS} commands`,
    );
  const waitFor = input.waitFor ?? "all";
  const started = Date.now();
  let liveFanout = true;
  let yielded = false;
  if (seconds > 0) {
    ({ liveFanout, yielded } = await waitForCommands({
      ...input,
      commandIds,
      waitFor,
      seconds,
    }));
  }
  const budget = input.maxOutputBytes ?? COMMAND_OUTPUT_DEFAULT_BYTES;
  const share = Math.max(4, Math.floor(budget / commandIds.length));
  const commands: T[] = [];
  for (const commandId of commandIds) commands.push(await input.read(commandId, share));
  const settled =
    waitFor === "all"
      ? commands.every((command) => command.terminal)
      : commands.some((command) => command.terminal);
  const waitedMs = Date.now() - started;
  return {
    commands,
    waitFor,
    waitedMs,
    timedOut: seconds > 0 && !settled && !yielded && waitedMs >= seconds * 1000,
    aborted: input.signal?.aborted ?? false,
    liveFanout,
    ...(yielded ? { yielded: true as const } : {}),
  };
}
