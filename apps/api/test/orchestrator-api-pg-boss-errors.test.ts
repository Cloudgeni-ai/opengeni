import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { logApiPgBossErrors } from "../src/orchestrator/postgres-jobs";

// Found by the fault-injection harness (test/fault-injection, seed 501 with
// `--faults pg_outage`): every API in Postgres mode exited when PostgreSQL was
// unreachable for a few seconds, because the API's send-only pg-boss had no
// `error` listener and its failed queue cache refresh became an unhandled
// rejection (ERR_UNHANDLED_ERROR).
// pg-boss's PgBoss is an EventEmitter, so a plain one stands in for it here.
describe("the API's pg-boss errors", () => {
  test("an error event without a listener throws (the crash)", () => {
    const boss = new EventEmitter();
    expect(() => boss.emit("error", new Error("read ECONNRESET"))).toThrow();
  });

  test("a background pg-boss error is logged and does not throw", () => {
    const boss = new EventEmitter();
    const warned: unknown[][] = [];
    logApiPgBossErrors(boss, { warn: (...args: unknown[]) => void warned.push(args) });
    expect(() => boss.emit("error", new Error("read ECONNRESET"))).not.toThrow();
    // The error is in the message: plain and structured logs both keep it.
    expect(warned).toEqual([["Postgres orchestrator job queue error (error=read ECONNRESET)"]]);
  });

  test("without a logger the error is still absorbed", () => {
    const boss = new EventEmitter();
    logApiPgBossErrors(boss);
    expect(() => boss.emit("error", new Error("Connection terminated"))).not.toThrow();
  });
});
