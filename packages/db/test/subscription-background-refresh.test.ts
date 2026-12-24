import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ConnectionRefreshNotAttemptedError } from "../src/refresh-lease";
import {
  refreshInBackground,
  settleSubscriptionRefreshes,
} from "../src/subscription-core/background-refresh";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
let warnings: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  warnings = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await settleSubscriptionRefreshes();
  await Bun.sleep(1);
  process.off("unhandledRejection", onUnhandled);
  warnings.mockRestore();
  expect(unhandled).toEqual([]);
});

describe("background subscription refreshes", () => {
  test("a shutdown waits for the refreshes under way, also ones that start meanwhile", async () => {
    const answer = Promise.withResolvers<void>();
    const stored: string[] = [];
    refreshInBackground("one", async () => {
      await answer.promise;
      refreshInBackground("two", async () => {
        await Bun.sleep(5);
        stored.push("two");
      });
      stored.push("one");
    });
    const settled = settleSubscriptionRefreshes(10_000).then(() => stored.push("closed"));
    await Bun.sleep(20);
    expect(stored).toEqual([]);
    answer.resolve();
    await settled;
    expect(stored).toEqual(["one", "two", "closed"]);
  });

  test("but no longer than its budget", async () => {
    const answer = Promise.withResolvers<void>();
    refreshInBackground("slow", () => answer.promise);
    const startedAt = performance.now();
    await settleSubscriptionRefreshes(30);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    answer.resolve();
  });

  test("a failure is logged without its message, and never unhandled", async () => {
    refreshInBackground("connection", () => {
      throw Object.assign(new Error("Failed query, params: secret"), { code: "57P01" });
    });
    refreshInBackground("connection", async () => {
      throw new ConnectionRefreshNotAttemptedError();
    });
    await settleSubscriptionRefreshes();
    expect(warnings.mock.calls).toEqual([
      [
        "[subscription-refresh] a background token refresh failed",
        { connectionId: "connection", error: "Error", code: "57P01" },
      ],
    ]);
  });
});
