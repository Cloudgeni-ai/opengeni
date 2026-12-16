import { installModalWorkspaceTarStreams } from "../src/sandbox/providers/modal-workspace-tar-stream";
import { workspaceTarStreamSession } from "../src/sandbox/workspace-tar-stream";

/** Run the actual Modal tar commands against an isolated test directory. */
export function localModalTarSession(
  root: string,
  options: {
    ephemeral?: string[];
    mounts?: string[];
    calls?: string[][];
    environment?: Record<string, string>;
    stdinFailure?: Error;
    children?: Array<{ kill(): void }>;
  } = {},
  transport?: (source: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>,
) {
  const sandbox = {
    async exec(
      argv: string[],
      params: { workdir?: string; stdout?: string; mode?: string; env?: Record<string, string> },
    ) {
      options.calls?.push(argv);
      const child = Bun.spawn(argv, {
        cwd: params.workdir,
        env: { ...process.env, ...params.env },
        stdin: "pipe",
        stdout: params.stdout === "ignore" ? "ignore" : "pipe",
        stderr: "pipe",
      });
      options.children?.push(child);
      const sink = child.stdin;
      const stdout = child.stdout
        ? (child.stdout as ReadableStream<Uint8Array>)
        : ReadableStream.from<Uint8Array>([]);
      return {
        stdin: new WritableStream<Uint8Array>({
          async write(chunk) {
            if (options.stdinFailure) throw options.stdinFailure;
            sink.write(chunk);
            await sink.flush();
          },
          async close() {
            await sink.end();
          },
          async abort() {
            await sink.end();
          },
        }),
        stdout: transport ? transport(stdout) : stdout,
        stderr: child.stderr as ReadableStream<Uint8Array>,
        async closeStdin() {
          try {
            await sink.end();
          } catch {
            /* already closed */
          }
        },
        wait: async () => await child.exited,
      };
    },
  };
  const session = {
    sandbox,
    state: {
      environment: options.environment ?? {},
      manifest: {
        root,
        ephemeralPersistencePaths: () => new Set(options.ephemeral ?? []),
        mountTargets: () => (options.mounts ?? []).map((mountPath) => ({ mountPath })),
      },
    },
  };
  installModalWorkspaceTarStreams(session);
  const stream = workspaceTarStreamSession(session);
  if (!stream) throw new Error("Modal session has no tar stream methods");
  return stream;
}
