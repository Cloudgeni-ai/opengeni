import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dockerFailureReason } from "../test-image";

const execFileAsync = promisify(execFile);

// Keep the fixed cross-process listener outside Linux's default ephemeral client
// range (32768-60999). A long-lived outbound HTTPS connection can otherwise own
// the same source port and make Docker fail before PostgreSQL ever starts.
const DEFAULT_PORT = 61440;

/**
 * The listener port. `OPENGENI_TEST_PG_PORT` selects a second, separate server:
 * container, lock and state all carry the port. CI's unit shards use it for
 * files that change server-wide roles (scripts/ci/run-unit-shard.ts).
 */
export function sharedTestPostgresPort(configured: string | undefined): number {
  if (!configured?.trim()) return DEFAULT_PORT;
  const port = Number(configured);
  if (!Number.isInteger(port) || port < 61000 || port > 65535) {
    throw new Error("shared-pg: OPENGENI_TEST_PG_PORT must be a port from 61000 to 65535");
  }
  return port;
}

export const PORT = sharedTestPostgresPort(process.env.OPENGENI_TEST_PG_PORT);

// The container and lock identities include the listener contract. Otherwise a
// long-lived container created by an older worktree on another port can be
// mistaken for this harness merely because its old name still exists.
export const CONTAINER = `opengeni-shared-test-pg-${PORT}`;

export const PASSWORD = "x";

export const APP_PASSWORD = "apppw";

// Pinned by digest: the floating tag moves on every PostgreSQL minor and
// pgvector release, and planner-sensitive tests must not change under CI.
// Move it on purpose, together with any test that the new version affects.
export const IMAGE =
  "pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f";

export const NATIVE_PG_URL = process.env.OPENGENI_TEST_PG_URL?.trim() || undefined;

export const ADMIN_URL =
  NATIVE_PG_URL ?? `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;

export const adminConnection = new URL(ADMIN_URL);
if (!["postgres:", "postgresql:"].includes(adminConnection.protocol)) {
  throw new Error("shared-pg: OPENGENI_TEST_PG_URL must be a PostgreSQL connection URL");
}

/** Replace only the database/role, preserving native TLS and connection options. */
export function databaseUrl(database: string, role?: string, password?: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  if (role !== undefined) url.username = role;
  if (password !== undefined) url.password = password;
  return url.toString();
}

export function docker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("docker", args, { encoding: "utf8" });
}

/** What Docker said when a call failed; a missing client has no output of its own. */
export function dockerCallFailure(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return dockerFailureReason(typeof stderr === "string" && stderr.trim() ? stderr : String(error));
}

export async function dockerOk(args: string[]): Promise<boolean> {
  try {
    await docker(args);
    return true;
  } catch {
    return false;
  }
}

// Re-export so callers don't need to import the constant from elsewhere.
export const SHARED_TEST_PG_IMAGE = IMAGE;
