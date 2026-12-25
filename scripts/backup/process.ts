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
   * In a pipeline: the next command may stop reading once it has what it needs,
   * so this command failing after its output was closed is not a failure. The
   * next command's own exit status still decides the result.
   */
  outputMayClose?: boolean;
};
export class CommandError extends Error {
  constructor(
    readonly binary: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
  ) {
    super(`${binary} failed (${exitCode ?? signal})`);
  }
}

// Tool diagnostics can include connection details, so stderr is dropped and
// failures report only the binary and status. Operators can opt in.
const stderr = () => (process.env.OPENGENI_BACKUP_DIAGNOSTICS === "1" ? "inherit" : "ignore");

function start(command: Command): ChildProcess {
  return spawn(command.binary, command.args, {
    env: command.env ?? process.env,
    stdio: ["pipe", "pipe", stderr()],
  });
}
/** Send a command its input and close it; a command that exits early fails on its status. */
function send(child: ChildProcess, command: Command): void {
  child.stdin!.on("error", () => undefined);
  child.stdin!.end(command.input);
}
function exited(child: ChildProcess, command: Command): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    child.on("error", () => reject(Error(`Unable to start ${command.binary}`)));
    child.on("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new CommandError(command.binary, code, signal)),
    );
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
async function settle(
  children: ChildProcess[],
  work: Promise<unknown>[],
  cleanup: () => void = () => undefined,
): Promise<void> {
  const terminate = () => {
    for (const child of children) child.kill("SIGTERM");
    cleanup();
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  try {
    await Promise.all(work);
  } catch (error) {
    terminate();
    await Promise.allSettled(work);
    throw error;
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", terminate);
  }
}

/**
 * Copy one process's output into the inputs of others; backpressure follows
 * the slowest reader. Exit codes decide success: a reader may exit as soon as
 * it has parsed what it needs (pg_restore stops after the last archive block),
 * so a closed input only stops copying to that reader. When every reader has
 * left while the writer still has data, the writer's output is closed, so it
 * fails on its next write instead of blocking; `closing` runs just before that.
 */
async function distribute(
  from: Readable,
  to: Writable[],
  end = true,
  closing: () => void = () => undefined,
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
  try {
    for await (const chunk of from) {
      const readers = open();
      if (readers.length === 0) {
        closing();
        from.destroy();
        return;
      }
      await Promise.all(
        readers.map((reader) => (reader.write(chunk) ? undefined : drained(reader))),
      );
    }
  } catch {
    // The writer's exit status reports a failed read.
  }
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
    pumps.push(distribute(children[i]!.stdout!, [children[i + 1]!.stdin!]));
  pumps.push(pipeline(children.at(-1)!.stdout!, sink));
  await settle(children, [...exits, ...pumps]);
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
  const work: Promise<unknown>[] = [
    producer ? exited(producer, source as Command) : finished(stream),
    ...children.map((child, i) => exited(child, consumers[i]!)),
    ...children.map((child, i) => pipeline(child.stdout!, outputs[i]!.sink)),
    ...checks.map((check) => finished(check)),
    distribute(stream, [...children.map((child) => child.stdin!), ...checks]),
  ];
  await settle(producer ? [producer, ...children] : children, work, () => {
    if (!producer) stream.destroy();
  });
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
 * input, then close it. Any failed process fails the whole group.
 */
export async function concatenate(parts: Command[][], consumer: Command): Promise<void> {
  const sink = start(consumer);
  const all: ChildProcess[] = [sink];
  const work: Promise<unknown>[] = [
    exited(sink, consumer),
    pipeline(sink.stdout!, new Writable({ write: (_chunk, _encoding, callback) => callback() })),
  ];
  const feed = (async () => {
    for (const part of parts) {
      if (part.length === 0) throw Error("Empty process pipeline");
      const children = part.map(start);
      all.push(...children);
      send(children[0]!, part[0]!);
      // Writers whose output was closed because the next command stopped reading.
      // How such a writer ends depends on timing: SIGPIPE, or its own error exit
      // when a blocked write is reset instead.
      const closed = new Set<number>();
      const steps: Promise<unknown>[] = children.map((child, i) =>
        exited(child, part[i]!).catch((error: unknown) => {
          if (part[i]!.outputMayClose && closed.has(i)) return;
          throw error;
        }),
      );
      for (let i = 0; i < children.length - 1; i++)
        steps.push(
          distribute(children[i]!.stdout!, [children[i + 1]!.stdin!], true, () => closed.add(i)),
        );
      steps.push(distribute(children.at(-1)!.stdout!, [sink.stdin!], false));
      await Promise.all(steps);
      if (sink.stdin!.destroyed) throw new CommandError(consumer.binary, null, "input closed");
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
