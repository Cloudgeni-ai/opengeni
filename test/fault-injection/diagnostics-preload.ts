/**
 * Preloaded into every process the harness starts (`bun --preload`). On an
 * unhandled rejection or uncaught exception it writes the full reason (name,
 * code, message, stack and causes) to stderr as one JSON line before the
 * process's own fatal boundary runs, because production logging keeps only
 * an allowlisted summary. Test-only: nothing in the product imports it.
 */
function describe(reason: unknown, depth = 0): unknown {
  if (!(reason instanceof Error) || depth > 4)
    return typeof reason === "object" ? String(reason) : reason;
  const error = reason as Error & {
    code?: unknown;
    errno?: unknown;
    cause?: unknown;
    query?: unknown;
  };
  return {
    name: error.name,
    code: error.code,
    errno: error.errno,
    message: error.message,
    stack: error.stack?.split("\n").slice(0, 25).join("\n"),
    ...(error.cause !== undefined ? { cause: describe(error.cause, depth + 1) } : {}),
  };
}

for (const event of ["unhandledRejection", "uncaughtException"] as const) {
  process.on(event, (reason: unknown) => {
    process.stderr.write(
      `${JSON.stringify({ faultDiagnostics: event, at: new Date().toISOString(), reason: describe(reason) })}\n`,
    );
    // Keep the runtime's default (exit 1) for a process that installed no
    // handler of its own: registering this listener must not change behaviour.
    if (process.listenerCount(event) <= 1) process.exit(1);
  });
}
