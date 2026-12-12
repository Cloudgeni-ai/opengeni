import { expect, test } from "bun:test";
import {
  RECHECK_EVERY_MS,
  accountFetch,
  afterFailedCheck,
  listenForUnauthorized,
  noteUnauthorized,
  unauthorizedRechecks,
  watchUnauthorized,
} from "./unauthorized-fetch";

test("only a 401 answer reports that the sign-in may have ended", async () => {
  let reported = 0;
  const answers = [200, 401, 403, 500];
  const fetch = watchUnauthorized(
    async () => ({ status: answers.shift()! }),
    () => {
      reported += 1;
    },
  );
  const statuses = [];
  for (let call = 0; call < 4; call += 1) statuses.push((await fetch("https://x")).status);
  expect(statuses).toEqual([200, 401, 403, 500]);
  expect(reported).toBe(1);
});

test("401 notices reach listeners until they stop listening", () => {
  const heard: string[] = [];
  const stop = listenForUnauthorized((baseUrl) => heard.push(baseUrl));
  noteUnauthorized("https://a");
  stop();
  noteUnauthorized("https://b");
  expect(heard).toEqual(["https://a"]);
});

function fakeTimers() {
  let clock = 0;
  const due: { at: number; run: () => void }[] = [];
  return {
    now: () => clock,
    setTimeout(run: () => void, ms: number) {
      const timer = { at: clock + ms, run };
      due.push(timer);
      return timer;
    },
    clearTimeout(timer: unknown) {
      due.splice(due.indexOf(timer as (typeof due)[number]), 1);
    },
    advance(ms: number) {
      clock += ms;
      for (const timer of due.filter((each) => each.at <= clock)) {
        due.splice(due.indexOf(timer), 1);
        timer.run();
      }
    },
  };
}

test("401s re-check their own server's account at most every 10 s, and none is dropped", () => {
  const timers = fakeTimers();
  let rechecks = 0;
  const watcher = unauthorizedRechecks("https://a", () => (rechecks += 1), timers);
  watcher.heard("https://a");
  watcher.heard("https://b");
  expect(rechecks).toBe(1);
  // A sign-in that ends while that check passes: the next screen's 401 still
  // re-checks, once the interval is over.
  timers.advance(2_000);
  watcher.heard("https://a");
  watcher.heard("https://a");
  timers.advance(RECHECK_EVERY_MS - 2_001);
  expect(rechecks).toBe(1);
  timers.advance(1);
  expect(rechecks).toBe(2);
  watcher.heard("https://a");
  watcher.stop();
  timers.advance(RECHECK_EVERY_MS);
  expect(rechecks).toBe(2);
});

test("an account check answered 401 after the throttle starts no new check", async () => {
  const timers = fakeTimers();
  let rechecks = 0;
  const watcher = unauthorizedRechecks("https://a", () => (rechecks += 1), timers);
  const stop = listenForUnauthorized((from) => watcher.heard(from));
  let answer: (value: { status: number }) => void = () => {};
  const answered = new Promise<{ status: number }>((resolve) => (answer = resolve));
  const check = accountFetch(() => answered, "https://a", "token", "check");
  const request = check("https://a/access");
  timers.advance(RECHECK_EVERY_MS * 3);
  answer({ status: 401 });
  expect((await request).status).toBe(401);
  expect(rechecks).toBe(0);
  // A screen's 401 on the same account does re-check it.
  const screens = accountFetch(async () => ({ status: 401 }), "https://a", "token", "screens");
  await screens("https://a/sessions");
  expect(rechecks).toBe(1);
  // Signed out (no token), nothing is reported.
  await accountFetch(async () => ({ status: 401 }), "https://a", null, "screens")("https://a/x");
  timers.advance(RECHECK_EVERY_MS * 3);
  expect(rechecks).toBe(1);
  stop();
});

test("a check answered 401 after a newer check began still signs out its token's account", () => {
  const failed = (
    unauthorized: boolean,
    latest: boolean,
    tokenInUse = true,
    newerCheckPassed = false,
  ) => afterFailedCheck({ unauthorized, latest, tokenInUse, newerCheckPassed });
  // Re-checks every 10 s on a slow network: each one supersedes the last
  // before it answers, so the superseded one's 401 has to count.
  expect(failed(true, false)).toBe("signOut");
  expect(failed(true, true)).toBe("signOut");
  // Signed in again (a new token) or switched away since: nothing to do.
  expect(failed(true, false, false)).toBe("ignore");
  // A check of the same token begun later already passed: that one decides.
  expect(failed(true, false, true, true)).toBe("ignore");
  // Other failures are retried by the latest check alone.
  expect(failed(false, true)).toBe("retry");
  expect(failed(false, false)).toBe("ignore");
});
