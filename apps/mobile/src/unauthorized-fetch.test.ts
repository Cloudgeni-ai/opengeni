import { expect, test } from "bun:test";
import {
  RECHECK_EVERY_MS,
  accountFetch,
  accountChecks,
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

const refused = { unauthorized: true, tokenInUse: true };

test("only the latest check applies; other failures are retried by it alone", () => {
  const checks = accountChecks(() => 0);
  const older = checks.begin("t");
  const newer = checks.begin("t");
  expect(checks.passed(older)).toBe(false);
  expect(checks.failed(older, { unauthorized: false, tokenInUse: true })).toBe("ignore");
  expect(checks.failed(newer, { unauthorized: false, tokenInUse: true })).toBe("retry");
  expect(checks.passed(checks.begin("t"))).toBe(true);
});

test("a check refused after newer checks began still signs out, on a slow network", () => {
  const checks = accountChecks(() => 0);
  const older = checks.begin("t");
  checks.begin("t");
  expect(checks.failed(older, refused)).toBe("signOut");
});

test("a refused check ends the checks still waiting, so none undoes the sign-out", () => {
  const checks = accountChecks(() => 0);
  const older = checks.begin("t");
  // A newer check, its access answered but still waiting for the rest.
  const newer = checks.begin("t");
  expect(checks.failed(older, refused)).toBe("signOut");
  expect(checks.passed(newer)).toBe(false);
  expect(checks.isLatest(newer)).toBe(false);
});

test("a refusal doesn't overrule a newer check of the same token that passed", () => {
  const checks = accountChecks(() => 0);
  const first = checks.begin("t");
  const second = checks.begin("t");
  checks.begin("t");
  // The second passes while the third still waits: it isn't the latest, yet it counts.
  expect(checks.passed(second)).toBe(false);
  expect(checks.failed(first, refused)).toBe("ignore");
  // A pass for another token doesn't count.
  const other = accountChecks(() => 0);
  const old = other.begin("t");
  other.passed(other.begin("u"));
  expect(other.failed(old, refused)).toBe("signOut");
});

test("a refusal of a token no longer in use changes nothing", () => {
  const checks = accountChecks(() => 0);
  const check = checks.begin("t");
  expect(checks.failed(check, { unauthorized: true, tokenInUse: false })).toBe("ignore");
  expect(checks.isLatest(check)).toBe(true);
});

test("a late pass for another account doesn't hide this account's newer pass", () => {
  const checks = accountChecks(() => 0);
  // A, then B, then back to A: A's second check passes, then B's late one.
  const firstA = checks.begin("a");
  const b = checks.begin("b");
  expect(checks.passed(checks.begin("a"))).toBe(true);
  expect(checks.passed(b)).toBe(false);
  expect(checks.failed(firstA, refused)).toBe("ignore");
});
