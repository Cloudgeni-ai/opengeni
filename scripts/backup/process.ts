import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

export type Command = {
  binary: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /**
   * Bytes written to the command's input, which is then closed (otherwise it
   * is closed at once). Scripts go this way rather than through files, so
   * what they hold never touches disk.
   */
  input?: Buffer;
  /**
   * Makes the command's own error message safe to report; without this, its
   * failure reports only the exit status.
   */
  redact?: (message: string) => string;
};
export class CommandError extends Error {
  constructor(
    readonly binary: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
    message = "",
  ) {
    super(`${binary} failed (${exitCode ?? signal})${message && `: ${message}`}`);
  }
}

// Tool diagnostics can include connection details, so stderr is dropped and
// failures report only the binary and status, unless the command can redact its
// own message. Operators can opt in to all of it.
function stderr(command: Command): "inherit" | "pipe" | "ignore" {
  if (process.env.OPENGENI_BACKUP_DIAGNOSTICS === "1") return "inherit";
  return command.redact ? "pipe" : "ignore";
}

function start(command: Command): ChildProcess {
  return spawn(command.binary, command.args, {
    env: command.env ?? process.env,
    stdio: ["pipe", "pipe", stderr(command)],
  });
}
/** Error output kept to redact, and how much of its end is reported. */
const MESSAGE_BUFFER = 64 * 1024;
const MESSAGE_LIMIT = 2000;
/** How long a failed command's last error output is waited for. */
const MESSAGE_WAIT = 1000;
/** Keep the end of a command's error output; resolves to a message that is safe to report. */
function diagnostics(child: ChildProcess, command: Command): () => Promise<string> {
  const output = child.stderr;
  const { redact } = command;
  if (!output || !redact) return async () => "";
  let kept: Buffer = Buffer.alloc(0);
  let cut = false;
  output.on("data", (chunk: Buffer) => {
    kept = Buffer.concat([kept, chunk]);
    if (kept.length > MESSAGE_BUFFER) {
      kept = kept.subarray(-MESSAGE_BUFFER);
      cut = true;
    }
  });
  const ended = finished(output).catch(() => undefined);
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      ended,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, MESSAGE_WAIT))),
    ]);
    clearTimeout(timer);
    let text = kept.toString("utf8");
    // A line cut in half could hold part of a secret, which would not be recognized.
    if (cut) text = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "";
    return redact(text)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("; ")
      .slice(-MESSAGE_LIMIT);
  };
}
/** Send a command its input and close it; a command that exits early fails on its status. */
function send(child: ChildProcess, command: Command): void {
  child.stdin!.on("error", () => undefined);
  child.stdin!.end(command.input);
}
function exited(child: ChildProcess, command: Command): Promise<void> {
  const message = diagnostics(child, command);
  return new Promise<void>((resolve, reject) => {
    child.on("error", () => reject(Error(`Unable to start ${command.binary}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        void message().then((text) => reject(new CommandError(command.binary, code, signal, text)));
    });
  });
}
/** Output kept in memory by default; larger output fails the command group. */
export const OUTPUT_LIMIT = 8 * 1024 * 1024;
/**
 * Collect output as bytes and decode it once at the end: a multi-byte
 * character may be split across chunks.
 */
function collector(limit = OUTPUT_LIMIT): { sink: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    sink: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) return callback(Error(`Output exceeds ${limit} bytes`));
        chunks.push(chunk);
        callback();
      },
    }),
    text: () => Buffer.concat(chunks, size).toString("utf8"),
  };
}
/**
 * Wait for a command group. The first failure stops every command and destroys
 * the in-process `streams`, which would otherwise wait for an end that never
 * comes; a failed writer's readers are not told its output ended (see
 * `distribute`), so the first failure is the cause and is what is thrown.
 */
async function settle(
  children: ChildProcess[],
  work: Promise<unknown>[],
  streams: (Readable | Writable)[] = [],
): Promise<void> {
  const terminate = () => {
    for (const child of children) child.kill("SIGTERM");
    for (const stream of streams) if (stream instanceof Readable) stream.destroy();
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  try {
    await Promise.all(work);
  } catch (error) {
    terminate();
    for (const stream of streams) stream.destroy();
    for (const child of children) child.stdout?.destroy();
    await Promise.allSettled(work);
    throw error;
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", terminate);
  }
}

/**
 * Copy one process's output into the inputs of others; backpressure follows
 * the slowest reader. A reader may exit as soon as it has parsed what it needs
 * (pg_restore stops once it has written its sections), so a closed input only
 * stops copying to that reader. The writer's output is always read to its end,
 * so it never fails because its readers left, and any failure of it counts.
 *
 * `written` settles with the writer's exit. The last bytes and the end of the
 * input reach the readers only once the writer has succeeded: a reader cannot
 * take a failed writer's output for a complete one.
 */
async function distribute(
  from: Readable,
  to: Writable[],
  written: Promise<unknown>,
  end = true,
): Promise<void> {
  for (const reader of to) reader.on("error", () => undefined);
  const open = () => to.filter((reader) => !reader.destroyed && !reader.writableEnded);
  const drained = (reader: Writable) =>
    new Promise<void>((resolve) => {
      const done = () => {
        for (const event of ["drain", "close", "error"]) reader.off(event, done);
        resolve();
      };
      for (const event of ["drain", "close", "error"]) reader.on(event, done);
    });
  const deliver = async (chunk: Buffer) => {
    await Promise.all(open().map((reader) => (reader.write(chunk) ? undefined : drained(reader))));
  };
  let held: Buffer | undefined;
  try {
    for await (const chunk of from) {
      if (held) await deliver(held);
      held = chunk as Buffer;
    }
  } catch (error) {
    // The writer's own failure explains a failed read.
    await written;
    throw error;
  }
  await written;
  if (held) await deliver(held);
  if (end) for (const reader of open()) reader.end();
}

/** Run a pipeline of commands; returns the last command's output when collecting. */
export async function run(
  commands: Command[],
  options: { output?: Writable; collect?: boolean; limit?: number } = {},
): Promise<string> {
  if (commands.length === 0) throw Error("Empty process pipeline");
  const children = commands.map(start);
  const exits = children.map((child, i) => exited(child, commands[i]!));
  const collected = collector(options.limit);
  const sink =
    options.output ??
    (options.collect
      ? collected.sink
      : new Writable({ write: (_chunk, _encoding, callback) => callback() }));
  const pumps: Promise<void>[] = [];
  send(children[0]!, commands[0]!);
  for (let i = 0; i < children.length - 1; i++)
    pumps.push(distribute(children[i]!.stdout!, [children[i + 1]!.stdin!], exits[i]!));
  pumps.push(finished(sink), distribute(children.at(-1)!.stdout!, [sink], exits.at(-1)!));
  await settle(children, [...exits, ...pumps], [sink]);
  return collected.text();
}

/**
 * Stream one command's output into several consumers at once (backpressure
 * follows the slowest), and return each consumer's output. Any failed process
 * fails the whole group; a consumer that finishes early stops receiving data.
 * In-process `checks` read the same bytes and fail the group by erroring.
 * The source may also be an in-process stream (see `ordered`), whose error
 * fails the group the same way.
 */
export async function fanout(
  source: Command | Readable,
  consumers: Command[],
  checks: Writable[] = [],
): Promise<string[]> {
  const producer = source instanceof Readable ? undefined : start(source);
  if (producer) send(producer, source as Command);
  const stream = producer ? producer.stdout! : (source as Readable);
  const children = consumers.map(start);
  const outputs = consumers.map(() => collector());
  const written = producer ? exited(producer, source as Command) : finished(stream);
  const work: Promise<unknown>[] = [
    written,
    ...children.map((child, i) => exited(child, consumers[i]!)),
    ...children.map((child, i) => pipeline(child.stdout!, outputs[i]!.sink)),
    ...checks.map((check) => finished(check)),
    distribute(stream, [...children.map((child) => child.stdin!), ...checks], written),
  ];
  await settle(producer ? [producer, ...children] : children, work, [
    ...(producer ? [] : [stream]),
    ...checks,
  ]);
  return outputs.map((output) => output.text());
}

/**
 * The outputs of `parts`, in order, as one stream; a Buffer part is literal
 * bytes. Up to `window` commands run at once: the first unfinished one streams
 * through, and each later one's output waits in memory until `limit` bytes,
 * when its output is paused (so memory stays near window × limit). The stream
 * errors when any command fails. Destroying it (a failed consumer, a signal)
 * terminates every running command at once, and the stream closes once they
 * have exited.
 */
export function ordered(parts: (Command | Buffer)[], window: number, limit: number): Readable {
  if (!Number.isSafeInteger(window) || window < 1) throw Error("Invalid window");
  type Running = {
    child: ChildProcess;
    exit: Promise<void>;
    chunks: Buffer[];
    size: number;
    ended: boolean;
    exited: boolean;
  };
  const queue: (Running | Buffer)[] = [];
  const running = new Set<Running>();
  let next = 0;
  let wanted = false;
  const launch = () => {
    while (
      !stream.destroyed &&
      next < parts.length &&
      queue.filter((entry) => !Buffer.isBuffer(entry)).length < window
    ) {
      const part = parts[next++]!;
      if (Buffer.isBuffer(part)) {
        queue.push(part);
        continue;
      }
      const child = start(part);
      send(child, part);
      const entry: Running = {
        child,
        exit: exited(child, part),
        chunks: [],
        size: 0,
        ended: false,
        exited: false,
      };
      running.add(entry);
      entry.exit.then(
        () => {
          entry.exited = true;
          running.delete(entry);
          pump();
        },
        (error: unknown) => {
          running.delete(entry);
          stream.destroy(error instanceof Error ? error : Error(String(error)));
        },
      );
      child.stdout!.on("data", (chunk: Buffer) => {
        entry.chunks.push(chunk);
        entry.size += chunk.length;
        if (entry.size >= limit) child.stdout!.pause();
        pump();
      });
      child.stdout!.on("end", () => {
        entry.ended = true;
        pump();
      });
      queue.push(entry);
    }
  };
  // Moves bytes from the head of the queue while the reader wants more.
  const pump = () => {
    while (wanted && !stream.destroyed) {
      const head = queue[0];
      if (head === undefined) {
        if (next >= parts.length) {
          wanted = false;
          stream.push(null);
          return;
        }
        launch();
        continue;
      }
      if (Buffer.isBuffer(head)) {
        queue.shift();
        wanted = stream.push(head);
        continue;
      }
      const chunk = head.chunks.shift();
      if (chunk) {
        head.size -= chunk.length;
        if (head.size < limit) head.child.stdout!.resume();
        wanted = stream.push(chunk);
        continue;
      }
      if (!head.ended || !head.exited) return;
      queue.shift();
      launch();
    }
  };
  const stream: Readable = new Readable({
    read() {
      wanted = true;
      pump();
    },
    destroy(error, callback) {
      const exits = [...running].map((entry) => entry.exit.catch(() => undefined));
      for (const entry of running) entry.child.kill("SIGTERM");
      void Promise.all(exits).then(() => callback(error));
    },
  });
  return stream;
}

/**
 * Feed the outputs of several pipelines, one after another, into one consumer's
 * input, then close it; a Buffer part is literal bytes. Any failed process fails
 * the whole group, and nothing after its output reaches the consumer.
 */
export async function concatenate(parts: (Command[] | Buffer)[], consumer: Command): Promise<void> {
  const sink = start(consumer);
  const all: ChildProcess[] = [sink];
  const consumed = exited(sink, consumer);
  const work: Promise<unknown>[] = [
    consumed,
    pipeline(sink.stdout!, new Writable({ write: (_chunk, _encoding, callback) => callback() })),
  ];
  sink.stdin!.on("error", () => undefined);
  const feed = (async () => {
    for (const part of parts) {
      if (Buffer.isBuffer(part)) sink.stdin!.write(part);
      else {
        if (part.length === 0) throw Error("Empty process pipeline");
        const children = part.map(start);
        all.push(...children);
        send(children[0]!, part[0]!);
        const exits = children.map((child, i) => exited(child, part[i]!));
        await Promise.all([
          ...exits,
          ...children.map((child, i) =>
            i < children.length - 1
              ? distribute(child.stdout!, [children[i + 1]!.stdin!], exits[i]!)
              : distribute(child.stdout!, [sink.stdin!], exits[i]!, false),
          ),
        ]);
      }
      if (sink.stdin!.destroyed) {
        await consumed;
        throw new CommandError(consumer.binary, null, "input closed");
      }
    }
    sink.stdin!.end();
  })();
  work.push(feed);
  await settle(all, work);
}

/**
 * Start a long-lived command, send it `input` without closing its input, and
 * wait for its first output line. `release` sends `closing`, closes the input
 * and waits for a clean exit. Used to hold a database transaction open.
 */
export async function hold(
  command: Command,
  input: string,
  closing: string,
): Promise<{ line: string; release: () => Promise<void> }> {
  const child = start(command);
  child.stdin!.on("error", () => undefined);
  const exit = exited(child, command);
  exit.catch(() => undefined);
  let buffered = "";
  const line = await new Promise<string>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString();
      const end = buffered.indexOf("\n");
      if (end >= 0) {
        child.stdout!.off("data", onData);
        child.stdout!.resume();
        resolve(buffered.slice(0, end).trim());
      } else if (buffered.length > 4096) reject(Error(`Unexpected ${command.binary} output`));
    };
    child.stdout!.on("data", onData);
    exit.then(
      () => reject(Error(`${command.binary} exited early`)),
      (error: unknown) => reject(error),
    );
    child.stdin!.write(input);
  }).catch(async (error: unknown) => {
    child.kill("SIGTERM");
    await exit.catch(() => undefined);
    throw error;
  });
  child.stdout!.on("data", () => undefined);
  let released: Promise<void> | undefined;
  return {
    line,
    release: () =>
      (released ??= (async () => {
        child.stdin!.end(closing);
        await exit;
      })()),
  };
}
