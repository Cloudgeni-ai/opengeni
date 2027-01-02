import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createDb,
  claimGitHubWebhookReconciliation,
  saveGitHubWebhookScanPage,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  GitHubWebhookReconcileError,
  githubWebhookReconcileFailureAttributes,
  reconcileGitHubWebhookDeliveries,
  GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
  type GitHubWebhookAttempt,
  type GitHubWebhookDeliveryToCheck,
  type GitHubWebhookRedeliveryPort,
} from "../src/domain/event-triggers/github-redelivery";

// Real-PostgreSQL proof of the GitHub webhook reconciler against a fake
// GitHub that pages like the real one (newest first, 100 per page, cursors
// that name a position). Production's App records tens of thousands of
// attempts a day; a pass that had to read all of them at once timed out on
// some page every time and never redelivered anything.

const RECEIVER = "https://opengeni.example/v1/webhooks/github";
const settings = {
  publicBaseUrl: "https://opengeni.example",
  webhookBaseUrl: undefined,
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** What the fake's delivery list says every delivery was. */
const DETAILS = { event: "pull_request", installationId: 4_242, repositoryId: 424_242 };

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("github-redelivery");
  if (!shared) throw new Error("the GitHub webhook reconciler tests require PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

class FakeGitHubError extends Error {
  constructor(readonly status: number) {
    super(`GitHub answered ${status}`);
    this.name = "GitHubAppApiError";
  }
}

/** An attempt as the fake records it: `id` is its exact id in decimal. */
type FakeAttempt = {
  id: string;
  guid: string;
  deliveredAt: Date;
  statusCode: number;
  redelivery: boolean;
};

/**
 * A fake GitHub App delivery record with a controllable clock. A `legacy`
 * port is shaped like one written before exact ids: it redelivers by number
 * only and (unless `listsExact`) gives no `attemptId`.
 */
function fakeGitHub({
  legacy = false,
  listsExact = !legacy,
  firstId,
}: { legacy?: boolean; listsExact?: boolean; firstId?: bigint } = {}) {
  let nowMs = Date.now();
  // GitHub's attempt ids are past 2^53, where a JavaScript number rounds them.
  let nextId = firstId ?? 3_859_604_931_728_113_737n;
  const attempts: FakeAttempt[] = [];
  const listCalls: Array<string | null> = [];
  const redeliverCalls: string[] = [];
  const numberRedeliverCalls: number[] = [];
  const hooks = {
    /** Milliseconds the clock moves per page read. */
    pageMs: 1_000,
    /** Throw instead of answering this page. */
    failList: (_call: number, _cursor: string | null): unknown | Promise<unknown> => null,
    /** Throw instead of redelivering; otherwise the delivery's new attempt gets this status. */
    redeliver: (_attempt: FakeAttempt): unknown | Promise<unknown> => null,
    redeliveryStatus: (_attempt: FakeAttempt): number => 200,
  };
  const add = (guid: string, ageMs: number, statusCode: number, redelivery = false) => {
    const attempt: FakeAttempt = {
      id: String(nextId++),
      guid,
      deliveredAt: new Date(nowMs - ageMs),
      statusCode,
      redelivery,
    };
    attempts.push(attempt);
    return attempt;
  };
  const redeliver = async (attemptId: string) => {
    redeliverCalls.push(attemptId);
    // GitHub has no attempt by a rounded id.
    const attempt = attempts.find((candidate) => candidate.id === attemptId);
    if (!attempt) throw new FakeGitHubError(404);
    const failure = await hooks.redeliver(attempt);
    if (failure) throw failure;
    add(attempt.guid, 0, hooks.redeliveryStatus(attempt), true);
  };
  const port: GitHubWebhookRedeliveryPort = {
    appId: `app-${crypto.randomUUID().slice(0, 8)}`,
    getWebhookUrl: async () => RECEIVER,
    listAttempts: async (cursor) => {
      listCalls.push(cursor);
      nowMs += hooks.pageMs;
      const failure = await hooks.failList(listCalls.length, cursor);
      if (failure) throw failure;
      // Newest first by id, like GitHub; a cursor names the first id of its page.
      const ordered = [...attempts].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
      const from = cursor === null ? 0 : ordered.findIndex((a) => BigInt(a.id) <= BigInt(cursor));
      const page = from < 0 ? [] : ordered.slice(from, from + 100);
      const next = from < 0 ? undefined : ordered[from + 100];
      return {
        attempts: page.map(({ id, ...attempt }): GitHubWebhookAttempt => ({
          ...attempt,
          ...DETAILS,
          // Parsed as `response.json()` does: rounded past 2^53.
          id: Number(id),
          ...(listsExact ? { attemptId: id } : {}),
        })),
        nextCursor: next ? next.id : null,
      };
    },
    redeliver: async (attemptId) => {
      numberRedeliverCalls.push(attemptId);
      await redeliver(BigInt(attemptId).toString());
    },
    ...(legacy ? {} : { redeliverExact: async (attemptId: string) => await redeliver(attemptId) }),
  };
  return {
    port,
    attempts,
    listCalls,
    redeliverCalls,
    numberRedeliverCalls,
    hooks,
    add,
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

type Fake = ReturnType<typeof fakeGitHub>;

/** What a pass logged and counted. */
function recorder() {
  const log = {
    warns: [] as Array<{ message: string; attributes: Record<string, unknown> }>,
    infos: [] as Array<{ message: string; attributes: Record<string, unknown> }>,
    counters: [] as Array<{ name: string; labels: Record<string, string>; amount: number }>,
    registered: [] as string[],
    givenUp: (reason?: string) =>
      log.counters
        .filter(
          (counter) =>
            counter.name === GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER &&
            (reason === undefined || counter.labels.reason === reason),
        )
        .reduce((total, counter) => total + counter.amount, 0),
  };
  return log;
}

type Log = ReturnType<typeof recorder>;

/** Run one pass now, whatever its due time. */
async function pass(
  github: Fake,
  warnings: string[] = [],
  options: {
    log?: Log;
    deliveryRecorded?: (delivery: GitHubWebhookDeliveryToCheck) => Promise<boolean>;
  } = {},
) {
  await shared!.admin`update github_webhook_reconciliations
    set next_run_at = now() - interval '1 second' where app_id = ${github.port.appId}`;
  const log = options.log;
  return await reconcileGitHubWebhookDeliveries({
    db: client.db,
    settings,
    github: github.port,
    now: github.now,
    deliveryRecorded: options.deliveryRecorded,
    observability: {
      info: (message: string, attributes: Record<string, unknown> = {}) => {
        log?.infos.push({ message, attributes });
      },
      warn: (message: string, attributes: Record<string, unknown> = {}) => {
        warnings.push(message);
        log?.warns.push({ message, attributes });
      },
      error: () => {},
      incrementCounter: (counter: {
        name: string;
        labels?: Record<string, string>;
        amount?: number;
      }) => {
        // Each reason is registered at zero on the first pass.
        if (counter.amount === 0) {
          log?.registered.push(`${counter.name}{reason=${counter.labels?.reason}}`);
          return;
        }
        log?.counters.push({
          name: counter.name,
          labels: counter.labels ?? {},
          amount: counter.amount ?? 1,
        });
      },
    } as never,
  });
}

async function reconciliation(github: Fake) {
  const [row] = await shared!.admin<
    {
      next_run_at: Date;
      scan_cursor: string | null;
      scanned_through_at: Date | null;
      last_error: string | null;
      lease_until: Date | null;
    }[]
  >`select next_run_at, redelivery_scan_cursor as scan_cursor,
      redelivery_scanned_through_at as scanned_through_at, last_error, lease_until
    from github_webhook_reconciliations where app_id = ${github.port.appId}`;
  return row!;
}

/** A busy App: `pages` pages of successful deliveries over the last two days. */
function busyApp(pages: number) {
  const github = fakeGitHub();
  const total = pages * 100;
  const span = 2 * 24 * 60 * MINUTE;
  for (let index = 0; index < total; index += 1) {
    // Oldest first, so ids grow with time like GitHub's.
    github.add(crypto.randomUUID(), span - (index * span) / total, 200);
  }
  return github;
}

describe("GitHub webhook reconciler", () => {
  test("a busy App's record is read across passes, so a failed delivery deep in it is redelivered although pages time out", async () => {
    const github = busyApp(30);
    // A delivery that got no answer two days ago, about 25 pages deep.
    const lost = github.attempts[500]!;
    lost.statusCode = 0;
    // GitHub's deliveries API is slow deep into a busy record: every eighth
    // request times out, the way production's passes failed.
    github.hooks.failList = (call) =>
      call % 8 === 0 ? new DOMException("The operation timed out.", "TimeoutError") : null;

    const failures: unknown[] = [];
    for (let round = 0; round < 12 && github.redeliverCalls.length === 0; round += 1) {
      try {
        await pass(github);
      } catch (error) {
        failures.push(error);
      }
    }

    expect(github.redeliverCalls).toEqual([lost.id]);
    // Pages read before a timeout are not read again: the whole record once,
    // plus the requests that timed out.
    expect(github.listCalls.length).toBeLessThanOrEqual(30 + failures.length);
    expect(failures.length).toBeGreaterThan(0);
    const failure = failures[0];
    expect(failure).toBeInstanceOf(GitHubWebhookReconcileError);
    expect((failure as Error).message).toBe("list_deliveries: The operation timed out.");
    expect(githubWebhookReconcileFailureAttributes(failure)).toMatchObject({
      op: "github_webhook_reconcile",
      dependency: "list_deliveries",
      "error.type": "TimeoutError",
      examined: 700,
    });
  });

  test("a failed pass stores which step failed, and the next pass resumes where it stopped", async () => {
    const github = busyApp(5);
    github.hooks.failList = (call) =>
      call === 3 ? new DOMException("The operation timed out.", "TimeoutError") : null;
    await expect(pass(github)).rejects.toThrow("list_deliveries: The operation timed out.");
    const failed = await reconciliation(github);
    expect(failed.last_error).toBe("list_deliveries: The operation timed out.");
    expect(failed.lease_until).toBeNull();
    expect(failed.scan_cursor).toBe(github.listCalls[2]!);

    github.hooks.failList = () => null;
    expect(await pass(github)).toEqual({
      ran: true,
      redelivered: 0,
      unsettled: 0,
      caughtUp: true,
      examined: 300,
    });
    // The failed page again, then the rest; never the first two again.
    expect(github.listCalls.slice(3)).toEqual([github.listCalls[2]!, ...github.listCalls.slice(4)]);
    expect(github.listCalls.length).toBe(6);
    const finished = await reconciliation(github);
    expect(finished.last_error).toBeNull();
    expect(finished.scan_cursor).toBeNull();
  });

  test("a pass reads for a bounded time and the next one continues at once; later passes read only what is new; nothing is asked for twice mid-scan", async () => {
    const github = busyApp(30);
    // The newest delivery got no answer.
    github.attempts.at(-1)!.statusCode = 0;
    // GitHub takes 10 seconds a page: a pass gets through 12 of them.
    github.hooks.pageMs = 10_000;
    const first = await pass(github);
    expect(first).toEqual({
      ran: true,
      redelivered: 1,
      unsettled: 1,
      caughtUp: false,
      examined: 1200,
    });
    expect(github.listCalls.length).toBe(12);
    const paused = await reconciliation(github);
    expect(paused.scan_cursor).not.toBeNull();
    // Due at once, so the pump's next tick continues.
    expect(paused.next_run_at.getTime()).toBe(github.now().getTime());

    const second = await pass(github);
    // The redelivery worked, but only a finished scan can tell: not asked again meanwhile.
    expect(second).toMatchObject({ ran: true, caughtUp: false, redelivered: 0 });
    expect(github.listCalls[12]).toBe(paused.scan_cursor);
    expect(await pass(github)).toMatchObject({ ran: true, caughtUp: true, redelivered: 0 });
    expect(github.listCalls.length).toBe(30);
    expect(new Set(github.listCalls).size).toBe(30);
    const done = await reconciliation(github);
    expect(done.scan_cursor).toBeNull();
    expect(done.next_run_at.getTime()).toBe(github.now().getTime() + 5 * MINUTE);

    // Five minutes on, 50 new deliveries: one page covers them and the overlap.
    github.advance(5 * MINUTE);
    for (let index = 0; index < 50; index += 1) github.add(crypto.randomUUID(), MINUTE, 200);
    github.hooks.pageMs = 1_000;
    const callsBefore = github.listCalls.length;
    expect(await pass(github)).toMatchObject({
      ran: true,
      caughtUp: true,
      redelivered: 0,
      unsettled: 0,
    });
    expect(github.listCalls.slice(callsBefore)).toEqual([null]);
    expect(github.redeliverCalls.length).toBe(1);
  });

  test("a saved cursor GitHub refuses is kept, and dropped for a scan from the newest page only when passes keep failing on it", async () => {
    const github = busyApp(5);
    github.hooks.pageMs = 60_000;
    expect(await pass(github)).toMatchObject({ caughtUp: false });
    const stale = (await reconciliation(github)).scan_cursor;
    expect(stale).not.toBeNull();
    github.hooks.pageMs = 1_000;
    // Passes failing for other reasons don't count toward dropping the cursor.
    const getWebhookUrl = github.port.getWebhookUrl;
    github.port.getWebhookUrl = async () => {
      throw new FakeGitHubError(502);
    };
    for (let round = 0; round < 2; round += 1) {
      await expect(pass(github)).rejects.toThrow("webhook_config: GitHub answered 502");
    }
    github.port.getWebhookUrl = getWebhookUrl;
    // GitHub refuses the saved cursor, with a server error between; the
    // cursors it hands out after a fresh start work.
    const answers = [422, 502, 422, 422];
    let restarted = false;
    github.hooks.failList = (_call, cursor) => {
      if (cursor === null) restarted = true;
      if (restarted || cursor !== stale) return null;
      return new FakeGitHubError(answers.shift() ?? 422);
    };
    // Refusals may be GitHub throttling: the pass fails and the cursor stays,
    // and a pass failing otherwise ends the run of refusals.
    for (const status of [...answers]) {
      await expect(pass(github)).rejects.toThrow(`list_deliveries: GitHub answered ${status}`);
      const failed = await reconciliation(github);
      expect(failed.scan_cursor).toBe(stale);
      expect(failed.last_error).toBe(`list_deliveries: GitHub answered ${status}`);
    }
    expect(github.listCalls.slice(2)).toEqual([stale, stale, stale, stale]);
    // The third refusal in a row starts over from the newest page and finishes.
    expect(await pass(github)).toMatchObject({ ran: true, caughtUp: true });
    const calls = github.listCalls.slice(6);
    expect(calls[0]).toBe(stale);
    expect(calls[1]).toBeNull();
    expect((await reconciliation(github)).last_error).toBeNull();
  });

  test("on the first scan, a failed redelivery isn't asked for again before the scan reads its first attempt", async () => {
    const github = busyApp(2);
    // Someone asked GitHub to deliver an event again that had arrived: the
    // redelivery failed, but its first attempt, a page further, succeeded.
    const original = github.attempts[50]!;
    github.add(original.guid, 10 * MINUTE, 502, true);
    github.hooks.failList = (call) =>
      call === 2 ? new DOMException("The operation timed out.", "TimeoutError") : null;
    await expect(pass(github)).rejects.toThrow("list_deliveries: The operation timed out.");
    expect(github.redeliverCalls).toEqual([]);
    expect(await pass(github)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 0 });
    expect(github.redeliverCalls).toEqual([]);
  });

  test("a failed delivery and its failed redelivery on different pages: the newest attempt decides", async () => {
    const github = fakeGitHub();
    github.add("earlier", 30 * MINUTE, 200);
    expect(await pass(github)).toMatchObject({ caughtUp: true });
    github.advance(10 * MINUTE);
    // After that scan: a delivery fails, many succeed, then someone's
    // redelivery of it fails too, a page newer than its first attempt.
    const first = github.add("failing", 4 * MINUTE, 502);
    for (let index = 0; index < 120; index += 1) {
      github.add(crypto.randomUUID(), 3 * MINUTE, 200);
    }
    const redelivery = github.add("failing", 30_000, 502, true);
    expect(await pass(github)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 1 });
    expect(github.listCalls.length).toBe(3);
    const [state] = await shared!.admin<{ latest: string }[]>`
      select latest_attempt_id::text as latest from github_webhook_redelivery_states
      where app_id = ${github.port.appId} and guid = 'failing'`;
    expect(state!.latest).toBe(redelivery.id);
    expect(BigInt(first.id)).toBeLessThan(BigInt(redelivery.id));
    // Its wait counts from the newest attempt.
    github.advance(2 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 1 });
    expect(github.redeliverCalls).toEqual([redelivery.id]);
  });

  test("a saved cursor dropped for a fresh scan stays dropped when that scan's newest page fails", async () => {
    const github = busyApp(5);
    github.hooks.pageMs = 60_000;
    expect(await pass(github)).toMatchObject({ caughtUp: false });
    const stale = (await reconciliation(github)).scan_cursor;
    expect(stale).not.toBeNull();
    github.hooks.pageMs = 1_000;
    // GitHub refuses the saved cursor until a fresh start, whose first
    // request times out; the cursors it hands out after that work.
    let fresh = 0;
    github.hooks.failList = (_call, cursor) => {
      if (cursor === null) {
        fresh += 1;
        return fresh === 1 ? new DOMException("The operation timed out.", "TimeoutError") : null;
      }
      return fresh === 0 && cursor === stale ? new FakeGitHubError(410) : null;
    };
    for (let round = 0; round < 2; round += 1) {
      await expect(pass(github)).rejects.toThrow("list_deliveries: GitHub answered 410");
    }
    // The third refusal drops the cursor; the newest page then times out.
    await expect(pass(github)).rejects.toThrow("list_deliveries: The operation timed out.");
    expect((await reconciliation(github)).scan_cursor).toBeNull();
    const calls = github.listCalls.length;
    expect(await pass(github)).toMatchObject({ ran: true, caughtUp: true });
    expect(github.listCalls[calls]).toBeNull();
  });

  test("a pass that lost its lease to another replica saves nothing more", async () => {
    const github = busyApp(5);
    github.hooks.failList = async (call) => {
      if (call !== 2) return null;
      // Another replica claims the App (this pass's lease ran out) mid-scan.
      await shared!.admin`update github_webhook_reconciliations
        set claim_generation = claim_generation + 1 where app_id = ${github.port.appId}`;
      return null;
    };
    const error = await pass(github).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubWebhookReconcileError);
    expect((error as GitHubWebhookReconcileError).step).toBe("lease");
  });

  test("failed deliveries are redelivered until one succeeds, asked again only once a scan read past the request; receiver refusals and deliveries GitHub lost near the end of its three days are not repeated", async () => {
    const github = fakeGitHub();
    // GitHub stops keeping it within the hour.
    const goneOnGitHub = github.add("gone", 71.5 * HOUR, 502);
    const healed = github.add("healed", 12 * MINUTE, 0);
    const flaky = github.add("flaky", 10 * MINUTE, 503);
    github.add("refused", 10 * MINUTE, 400);
    // Failed, then redelivered by someone else successfully.
    github.add("fixed", 10 * MINUTE, 500);
    github.add("fixed", 8 * MINUTE, 200, true);
    github.hooks.redeliver = (attempt) =>
      attempt.guid === "gone" ? new FakeGitHubError(404) : null;
    github.hooks.redeliveryStatus = (attempt) => (attempt.guid === "flaky" ? 503 : 200);

    // Unsettled until a later pass reads the redeliveries' attempts.
    expect(await pass(github)).toEqual({
      ran: true,
      redelivered: 2,
      unsettled: 2,
      caughtUp: true,
      examined: 6,
    });
    expect(github.redeliverCalls).toEqual([goneOnGitHub.id, healed.id, flaky.id]);

    // A minute on: the healed one is settled; the flaky one failed again,
    // but isn't asked for again until a finished scan read past the request.
    github.advance(MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    github.advance(5 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    github.advance(5 * MINUTE);
    const latestFlaky = github.attempts.filter((attempt) => attempt.guid === "flaky").at(-1)!;
    expect(latestFlaky.id).not.toBe(flaky.id);
    expect(await pass(github)).toMatchObject({ redelivered: 1, unsettled: 1 });
    expect(github.redeliverCalls.slice(3)).toEqual([latestFlaky.id]);

    // It heals: the next redelivery succeeds and nothing is left.
    github.hooks.redeliveryStatus = () => 200;
    github.advance(11 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 1, unsettled: 1 });
    github.advance(MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    expect(github.redeliverCalls.length).toBe(5);
  });

  test("GitHub throttling redeliveries with 422s stops the pass and gives nothing up", async () => {
    const github = fakeGitHub();
    const deliveries = Array.from({ length: 5 }, (_, index) =>
      github.add(`lost-${index}`, 10 * MINUTE - index * 1_000, 0),
    );
    // "Validation failed, or the endpoint has been spammed", for every request.
    github.hooks.redeliver = () => new FakeGitHubError(422);
    for (let round = 0; round < 4; round += 1) {
      expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 5 });
    }
    // Two refusals in a row stop a pass, and a refused delivery waits like a
    // requested one, so each pass asked for the next ones.
    expect(github.redeliverCalls).toEqual(deliveries.map((delivery) => delivery.id));
    github.hooks.redeliver = () => null;
    github.advance(11 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 5, unsettled: 5 });
  });

  test("two deliveries GitHub always refuses, side by side, don't hold up the others, on a busy App too", async () => {
    const github = fakeGitHub();
    const stuck = [github.add("stuck-0", 10 * MINUTE, 0), github.add("stuck-1", 10 * MINUTE, 0)];
    const fine = [0, 1, 2].map((index) => github.add(`fine-${index}`, 9 * MINUTE, 0));
    github.hooks.redeliver = (attempt) =>
      attempt.guid.startsWith("stuck") ? new FakeGitHubError(400) : null;
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 5 });
    expect(await pass(github)).toMatchObject({ redelivered: 3, unsettled: 5 });
    expect(github.redeliverCalls).toEqual([...stuck, ...fine].map((attempt) => attempt.id));
    // Busy: new deliveries keep every scan reaching now, so the pair is due
    // again each pass; failures that arrive later still go first.
    for (let round = 0; round < 4; round += 1) {
      github.advance(6 * MINUTE);
      github.add(`traffic-${round}`, 0, 200);
      const late = github.add(`late-${round}`, 2 * MINUTE, 502);
      expect(await pass(github)).toMatchObject({ redelivered: 1 });
      expect(github.redeliverCalls).toContain(late.id);
    }
    // A refused request waits like any other, so the pair comes back less and less often.
    expect(github.redeliverCalls.filter((id) => id === stuck[0]!.id).length).toBeLessThan(5);
  });

  test("a delivery GitHub keeps refusing while taking the next one is given up after three refusals", async () => {
    const github = fakeGitHub();
    const refused = github.add("refused", 10 * MINUTE, 0);
    // Its receiver keeps failing, so it is asked for again each time too.
    github.add("flaky", 9 * MINUTE, 0);
    github.hooks.redeliver = (attempt) =>
      attempt.guid === "refused" ? new FakeGitHubError(400) : null;
    github.hooks.redeliveryStatus = () => 503;
    const warnings: string[] = [];
    expect(await pass(github, warnings)).toMatchObject({ redelivered: 1, unsettled: 2 });
    // Its wait has started, like a redelivery's: asked again once a scan read past it.
    github.advance(MINUTE);
    expect(await pass(github, warnings)).toMatchObject({ redelivered: 0, unsettled: 2 });
    github.advance(10 * MINUTE);
    expect(await pass(github, warnings)).toMatchObject({ redelivered: 1, unsettled: 2 });
    github.advance(11 * MINUTE);
    expect(await pass(github, warnings)).toMatchObject({ redelivered: 1, unsettled: 1 });
    expect(github.redeliverCalls.filter((id) => id === refused.id).length).toBe(3);
    expect(warnings.filter((message) => message.includes("giving it up"))).toEqual([
      "GitHub keeps refusing to redeliver a webhook delivery; giving it up",
    ]);
  });

  test("a lone delivery GitHub refuses with 422s isn't given up, since that may be throttling", async () => {
    const github = fakeGitHub();
    const lone = github.add("lone", 10 * MINUTE, 0);
    github.hooks.redeliver = () => new FakeGitHubError(422);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    // Each refusal doubles its wait: 2, 4 and 8 minutes, and a scan must read past it.
    for (const minutes of [11, 11, 15]) {
      github.advance(minutes * MINUTE);
      expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    }
    expect(github.redeliverCalls.filter((id) => id === lone.id).length).toBe(4);
    github.hooks.redeliver = () => null;
    github.advance(20 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 1, unsettled: 1 });
  });

  test("a fresh delivery GitHub doesn't find is asked for again, and given up with its reason, id and event only after three refusals", async () => {
    const github = fakeGitHub();
    const missing = github.add("missing", 10 * MINUTE, 0);
    // Its receiver keeps failing, so it is asked for again each time too.
    github.add("flaky", 9 * MINUTE, 0);
    // GitHub answers 404 now and then for a delivery it has.
    github.hooks.redeliver = (attempt) =>
      attempt.guid === "missing" ? new FakeGitHubError(404) : null;
    github.hooks.redeliveryStatus = () => 503;
    const log = recorder();
    expect(await pass(github, [], { log })).toMatchObject({ redelivered: 1, unsettled: 2 });
    // Not given up: it waits like a refused one.
    expect(log.givenUp()).toBe(0);
    // Every reason's series exists from the first pass, once per observer.
    expect(log.registered).toEqual(
      ["refused", "gone", "expired", "attempt_id_unusable", "too_large"].map(
        (reason) => `${GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER}{reason=${reason}}`,
      ),
    );
    expect(log.warns.map((warn) => warn.message)).toEqual([
      "GitHub webhook redelivery request failed; it will retry",
    ]);
    expect(log.warns[0]!.attributes).toMatchObject({
      correlationId: "missing",
      "error.status_code": 404,
    });
    github.advance(MINUTE);
    expect(await pass(github, [], { log })).toMatchObject({ redelivered: 0, unsettled: 2 });
    github.advance(10 * MINUTE);
    expect(await pass(github, [], { log })).toMatchObject({ redelivered: 1, unsettled: 2 });
    expect(log.givenUp()).toBe(0);
    github.advance(11 * MINUTE);
    expect(await pass(github, [], { log })).toMatchObject({ redelivered: 1, unsettled: 1 });
    expect(github.redeliverCalls.filter((id) => id === missing.id).length).toBe(3);
    expect(log.counters).toEqual([
      {
        name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
        labels: { reason: "refused" },
        amount: 1,
      },
    ]);
    const givenUp = log.warns.filter((warn) => warn.message.includes("giving it up"));
    expect(givenUp).toEqual([
      {
        message: "GitHub keeps refusing to redeliver a webhook delivery; giving it up",
        attributes: {
          op: "github_webhook_redelivery",
          reason: "refused",
          correlationId: "missing",
          eventType: "pull_request",
          "error.status_code": 404,
        },
      },
    ]);
  });

  test("a delivery GitHub doesn't find near the end of its three days is given up at once, counted and logged", async () => {
    const github = fakeGitHub();
    const old = github.add("old", 71.5 * HOUR, 0);
    const fresh = github.add("fresh", 10 * MINUTE, 0);
    github.hooks.redeliver = () => new FakeGitHubError(410);
    const log = recorder();
    expect(await pass(github, [], { log })).toMatchObject({ redelivered: 0, unsettled: 1 });
    expect(github.redeliverCalls).toEqual([old.id, fresh.id]);
    expect(log.counters).toEqual([
      { name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER, labels: { reason: "gone" }, amount: 1 },
    ]);
    expect(log.warns.find((warn) => warn.attributes.reason === "gone")).toEqual({
      message: "GitHub no longer has a webhook delivery to redeliver; giving it up",
      attributes: {
        op: "github_webhook_redelivery",
        reason: "gone",
        correlationId: "old",
        eventType: "pull_request",
        "error.status_code": 410,
      },
    });
  });

  test("a lone delivery GitHub never finds is asked for less and less often and given up, counted, before GitHub stops keeping it", async () => {
    const github = fakeGitHub();
    const lone = github.add("lone", 10 * MINUTE, 0);
    const ends = lone.deliveredAt.getTime() + 72 * HOUR;
    github.hooks.redeliver = () => new FakeGitHubError(404);
    const log = recorder();
    let unsettled = 1;
    while (unsettled > 0 && github.now().getTime() < ends) {
      ({ unsettled } = await pass(github, [], { log }));
      github.advance(30 * MINUTE);
    }
    expect(unsettled).toBe(0);
    expect(github.now().getTime()).toBeLessThan(ends);
    expect(log.counters).toEqual([
      { name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER, labels: { reason: "gone" }, amount: 1 },
    ]);
    // Its wait doubled with each request: a dozen or so over three days.
    const requests = github.redeliverCalls.length;
    expect(requests).toBeGreaterThan(3);
    expect(requests).toBeLessThan(15);
  });

  test("a delivery GitHub doesn't find that every workspace recorded already is settled quietly", async () => {
    const github = fakeGitHub();
    const recorded = github.add("recorded", 10 * MINUTE, 500);
    github.add("unrecorded", 9 * MINUTE, 500);
    github.hooks.redeliver = () => new FakeGitHubError(404);
    const checked: GitHubWebhookDeliveryToCheck[] = [];
    const deliveryRecorded = async (delivery: GitHubWebhookDeliveryToCheck) => {
      checked.push(delivery);
      return delivery.deliveryId === "recorded";
    };
    const log = recorder();
    expect(await pass(github, [], { log, deliveryRecorded })).toMatchObject({
      redelivered: 0,
      unsettled: 1,
    });
    expect(checked).toEqual([
      {
        deliveryId: "recorded",
        installationId: DETAILS.installationId,
        repositoryId: DETAILS.repositoryId,
        firstAt: recorded.deliveredAt,
      },
      expect.objectContaining({ deliveryId: "unrecorded" }),
    ]);
    expect(log.givenUp()).toBe(0);
    expect(log.infos).toContainEqual({
      message: "GitHub didn't find a webhook delivery Opengeni recorded already; settled",
      attributes: expect.objectContaining({ correlationId: "recorded", "error.status_code": 404 }),
    });
    expect(log.warns.map((warn) => warn.attributes.correlationId)).toEqual(["unrecorded"]);

    // A check that fails takes it as not recorded: it is asked for again.
    github.advance(11 * MINUTE);
    const failing = async () => {
      throw new Error("database unavailable");
    };
    expect(await pass(github, [], { log, deliveryRecorded: failing })).toMatchObject({
      unsettled: 1,
    });
    expect(log.warns.map((warn) => warn.message)).toContain(
      "Could not check whether Opengeni recorded a webhook delivery; taking it as not recorded",
    );
    expect(log.givenUp()).toBe(0);
  });

  test("deliveries GitHub stopped keeping before a redelivery got through are counted as given up when forgotten", async () => {
    const github = fakeGitHub();
    const lost = github.add("lost", 10 * MINUTE, 0);
    // Its first attempt timed out on GitHub's side after Opengeni recorded it.
    const recorded = github.add("recorded", 10 * MINUTE, 0);
    github.add("fine", 9 * MINUTE, 200);
    // GitHub's redelivery endpoint fails each time.
    github.hooks.redeliver = () => new FakeGitHubError(502);
    const log = recorder();
    expect(await pass(github, [], { log })).toMatchObject({ unsettled: 2 });
    // Three days on GitHub keeps none of them.
    github.advance(74 * HOUR);
    github.attempts.splice(0);
    github.add("new", 0, 200);
    const checked: GitHubWebhookDeliveryToCheck[] = [];
    const deliveryRecorded = async (delivery: GitHubWebhookDeliveryToCheck) => {
      checked.push(delivery);
      return delivery.deliveryId === "recorded";
    };
    expect(await pass(github, [], { log, deliveryRecorded })).toMatchObject({ unsettled: 0 });
    // Each is checked against what Opengeni recorded, with what GitHub's list said.
    expect(checked).toEqual([
      {
        deliveryId: "lost",
        installationId: DETAILS.installationId,
        repositoryId: DETAILS.repositoryId,
        firstAt: lost.deliveredAt,
      },
      expect.objectContaining({ deliveryId: "recorded", firstAt: recorded.deliveredAt }),
    ]);
    expect(log.counters).toEqual([
      {
        name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
        labels: { reason: "expired" },
        amount: 1,
      },
    ]);
    expect(log.warns.find((warn) => warn.attributes.reason === "expired")).toEqual({
      message:
        "GitHub stopped keeping a webhook delivery before a redelivery got through; giving it up",
      attributes: {
        op: "github_webhook_redelivery",
        reason: "expired",
        correlationId: lost.guid,
        eventType: "pull_request",
      },
    });
  });

  test("a redelivery refused as too large is given up once, not left unsettled", async () => {
    const github = fakeGitHub();
    const large = github.add("large", 10 * MINUTE, 502);
    const recorded = github.add("recorded", 9 * MINUTE, 502);
    github.hooks.redeliveryStatus = () => 413;
    const log = recorder();
    const checked: GitHubWebhookDeliveryToCheck[] = [];
    const deliveryRecorded = async (delivery: GitHubWebhookDeliveryToCheck) => {
      checked.push(delivery);
      return delivery.deliveryId === "recorded";
    };
    expect(await pass(github, [], { log, deliveryRecorded })).toMatchObject({
      redelivered: 2,
      unsettled: 2,
    });
    expect(log.givenUp()).toBe(0);
    github.advance(5 * MINUTE);
    expect(await pass(github, [], { log, deliveryRecorded })).toMatchObject({
      redelivered: 0,
      unsettled: 0,
    });
    expect(checked.map((delivery) => delivery.deliveryId).sort()).toEqual(["large", "recorded"]);
    expect(checked.find((delivery) => delivery.deliveryId === "large")).toEqual({
      deliveryId: "large",
      installationId: DETAILS.installationId,
      repositoryId: DETAILS.repositoryId,
      firstAt: large.deliveredAt,
    });
    expect(log.counters).toEqual([
      {
        name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
        labels: { reason: "too_large" },
        amount: 1,
      },
    ]);
    expect(log.warns).toEqual([
      {
        message: "A redelivered webhook delivery was refused as too large; giving it up",
        attributes: {
          op: "github_webhook_redelivery",
          reason: "too_large",
          correlationId: "large",
          eventType: "pull_request",
        },
      },
    ]);
    // Neither asked for nor counted again, not even once GitHub forgets it.
    github.advance(74 * HOUR);
    github.attempts.splice(0);
    await pass(github, [], { log, deliveryRecorded });
    expect(log.givenUp()).toBe(1);
    expect(github.redeliverCalls).toEqual([large.id, recorded.id]);
  });

  test("a delivery refused as too large isn't given up before the scan read every page", async () => {
    const github = fakeGitHub();
    const log = recorder();
    github.add("arrived", 30_000, 502);
    expect(await pass(github, [], { log })).toMatchObject({ caughtUp: true, unsettled: 1 });
    // It arrives, then a repeat of it is refused, with a page of others between.
    github.add("arrived", 0, 200, true);
    for (let index = 0; index < 100; index += 1) github.add(crypto.randomUUID(), 0, 200);
    github.add("arrived", 0, 413, true);
    // One page takes the pass's whole time for reading.
    github.hooks.pageMs = 3 * MINUTE;
    expect(await pass(github, [], { log })).toMatchObject({ caughtUp: false });
    const states = await shared!.admin<{ settled: boolean; latest_status: number }[]>`
      select settled, latest_status from github_webhook_redelivery_states
      where app_id = ${github.port.appId} and guid = 'arrived'`;
    expect([...states]).toEqual([{ settled: false, latest_status: 413 }]);
    expect(log.givenUp()).toBe(0);
    expect(await pass(github, [], { log })).toMatchObject({ caughtUp: true, unsettled: 0 });
    expect(log.givenUp()).toBe(0);
  });

  test("a pass that lost the App gives up nothing refused as too large", async () => {
    const github = fakeGitHub();
    github.add("large", 21 * MINUTE, 502);
    github.add("large", 20 * MINUTE, 413, true);
    github.add("other", 10 * MINUTE, 502);
    github.hooks.redeliver = async () => {
      await shared!.admin`update github_webhook_reconciliations
        set claim_generation = claim_generation + 1 where app_id = ${github.port.appId}`;
      return null;
    };
    const log = recorder();
    await pass(github, [], { log });
    expect(github.redeliverCalls.length).toBe(1);
    expect(log.givenUp()).toBe(0);
    const states = await shared!.admin<{ settled: boolean; latest_status: number }[]>`
      select settled, latest_status from github_webhook_redelivery_states
      where app_id = ${github.port.appId} and guid = 'large'`;
    expect([...states]).toEqual([{ settled: false, latest_status: 413 }]);
  });

  test("a redelivery refused as too large whose first attempt was never read isn't given up", async () => {
    const github = fakeGitHub();
    const log = recorder();
    expect(await pass(github, [], { log })).toMatchObject({ caughtUp: true });
    // Someone repeats a delivery from before what the scans cover.
    github.add("earlier", 0, 413, true);
    expect(await pass(github, [], { log })).toMatchObject({ caughtUp: true });
    expect(log.givenUp()).toBe(0);
    const states = await shared!.admin<{ settled: boolean; awaiting: boolean }[]>`
      select settled, awaiting_first_attempt as awaiting from github_webhook_redelivery_states
      where app_id = ${github.port.appId} and guid = 'earlier'`;
    expect([...states]).toEqual([{ settled: false, awaiting: true }]);
  });

  test("a delivery is not counted as given up by a pass that lost the App to another replica", async () => {
    const github = fakeGitHub();
    github.add("old", 71.5 * HOUR, 0);
    github.hooks.redeliver = async () => {
      // Another replica claims the App (this pass's lease ran out) while GitHub answers.
      await shared!.admin`update github_webhook_reconciliations
        set claim_generation = claim_generation + 1 where app_id = ${github.port.appId}`;
      return new FakeGitHubError(404);
    };
    const log = recorder();
    // Its writes match nothing now; what it read still returns.
    await pass(github, [], { log });
    expect(log.givenUp()).toBe(0);
    const [state] = await shared!.admin<{ settled: boolean }[]>`
      select settled from github_webhook_redelivery_states
      where app_id = ${github.port.appId} and guid = 'old'`;
    expect(state).toEqual({ settled: false });
  });

  test("a rate-limited redelivery stops the pass's redeliveries", async () => {
    const github = fakeGitHub();
    github.add("first", 10 * MINUTE, 0);
    github.add("second", 9 * MINUTE, 0);
    github.hooks.redeliver = () => new FakeGitHubError(429);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 2 });
    expect(github.redeliverCalls.length).toBe(1);
    github.hooks.redeliver = () => null;
    expect(await pass(github)).toMatchObject({ redelivered: 2, unsettled: 2 });
  });

  test("a redelivery request that got no answer isn't sent again before a scan reads past it", async () => {
    const github = fakeGitHub();
    const failed = github.add("failed", 20 * MINUTE, 502);
    // GitHub takes the request, but its answer times out.
    github.hooks.redeliver = (attempt) => {
      github.add(attempt.guid, 0, 200, true);
      return new DOMException("The operation timed out.", "TimeoutError");
    };
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    expect(github.redeliverCalls).toEqual([failed.id]);
    github.hooks.redeliver = () => null;
    // The next pass can't read the newest page, which shows the redelivery.
    github.advance(5 * MINUTE);
    const calls = github.listCalls.length;
    github.hooks.failList = (call) =>
      call === calls + 1 ? new DOMException("The operation timed out.", "TimeoutError") : null;
    await expect(pass(github)).rejects.toThrow("list_deliveries: The operation timed out.");
    expect(github.redeliverCalls).toEqual([failed.id]);
    // Once a scan has read it, the delivery is settled.
    github.advance(5 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    expect(github.redeliverCalls).toEqual([failed.id]);
  });

  test("a pass whose page listing fails still asks for the redeliveries earlier pages found", async () => {
    const github = busyApp(3);
    const lost = github.attempts.at(-1)!;
    lost.statusCode = 0;
    github.hooks.failList = (call) =>
      call === 2 ? new DOMException("The operation timed out.", "TimeoutError") : null;
    const error = await pass(github).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubWebhookReconcileError);
    expect(githubWebhookReconcileFailureAttributes(error)).toMatchObject({
      dependency: "list_deliveries",
      "error.type": "TimeoutError",
      examined: 100,
      redelivered: 1,
    });
    expect(github.redeliverCalls).toEqual([lost.id]);
    expect((await reconciliation(github)).last_error).toBe(
      "list_deliveries: The operation timed out.",
    );
  });

  test("a pass that can't read the newest page asks for no redeliveries, since one may have succeeded since", async () => {
    const github = fakeGitHub();
    const failed = github.add("failed", 30_000, 502);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    // Someone redelivers it, and it arrives; the next pass can't list it.
    github.add("failed", 0, 200, true);
    github.advance(2 * MINUTE);
    const calls = github.listCalls.length;
    github.hooks.failList = (call) =>
      call === calls + 1 ? new DOMException("The operation timed out.", "TimeoutError") : null;
    await expect(pass(github)).rejects.toThrow("list_deliveries: The operation timed out.");
    expect(github.redeliverCalls).toEqual([]);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    expect(github.redeliverCalls).toEqual([]);
    expect(failed.statusCode).toBe(502);
  });

  test("when a full batch of redeliveries was due, the next pass follows at once", async () => {
    const github = fakeGitHub();
    for (let index = 0; index < 45; index += 1) {
      github.add(`lost-${index}`, 10 * MINUTE, 502);
    }
    expect(await pass(github)).toMatchObject({ redelivered: 40, caughtUp: true });
    expect((await reconciliation(github)).next_run_at.getTime()).toBe(github.now().getTime());
    expect(await pass(github)).toMatchObject({ redelivered: 5, caughtUp: true });
    expect((await reconciliation(github)).next_run_at.getTime()).toBe(
      github.now().getTime() + 5 * MINUTE,
    );
    expect(new Set(github.redeliverCalls).size).toBe(45);
  });

  test("an App that sends its webhooks elsewhere is left alone, also what was pending before", async () => {
    const github = fakeGitHub();
    // Found while the App sent its webhooks here, but GitHub limited the request.
    const pending = github.add("pending", 20 * MINUTE, 502);
    github.hooks.redeliver = () => new FakeGitHubError(429);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    github.hooks.redeliver = () => null;
    // Then it sends them to another receiver, where one fails.
    github.add("elsewhere", 2 * MINUTE, 502);
    github.port.getWebhookUrl = async () => "https://ci.example/hooks/github";
    const listed = github.listCalls.length;
    expect(await pass(github)).toEqual({
      ran: true,
      redelivered: 0,
      unsettled: 0,
      caughtUp: true,
      examined: 0,
    });
    expect(github.listCalls.length).toBe(listed);
    // Pointed here later: only what came after is looked at, also by the
    // passes after a quiet one.
    github.port.getWebhookUrl = async () => RECEIVER;
    for (let round = 0; round < 3; round += 1) {
      github.advance(5 * MINUTE);
      expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    }
    expect(github.redeliverCalls).toEqual([pending.id]);
  });

  test("a port without exact ids is called with numbers, and attempts it can only give rounded are skipped", async () => {
    const github = fakeGitHub({ legacy: true, firstId: 1_000n });
    const failed = github.add("failing", 10 * MINUTE, 502);
    expect(await pass(github)).toMatchObject({ caughtUp: true, redelivered: 1 });
    expect(github.numberRedeliverCalls).toEqual([Number(failed.id)]);

    // Ids past 2^53 given only as numbers: already rounded, so not saved.
    const rounded = fakeGitHub({ legacy: true });
    rounded.add("failing", 10 * MINUTE, 502);
    expect(await pass(rounded)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 0 });
    expect(rounded.redeliverCalls).toEqual([]);

    // Exact ids listed, but redelivered by number only: one past 2^53 can't
    // be named, so it isn't saved either.
    const mixed = fakeGitHub({ legacy: true, listsExact: true });
    mixed.add("failing", 10 * MINUTE, 502);
    expect(await pass(mixed)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 0 });
    expect(mixed.redeliverCalls).toEqual([]);

    // State saved for the App through a port with exact ids, redelivered
    // through one without: given up rather than sent rounded.
    const exact = fakeGitHub();
    exact.hooks.redeliver = () => new FakeGitHubError(429);
    exact.add("failing", 10 * MINUTE, 502);
    expect(await pass(exact)).toMatchObject({ redelivered: 0, unsettled: 1 });
    const { redeliverExact: _, ...numberOnly } = exact.port;
    exact.port = numberOnly;
    exact.hooks.redeliver = () => null;
    exact.advance(5 * MINUTE);
    expect(await pass(exact)).toMatchObject({ redelivered: 0, unsettled: 0 });
    expect(exact.numberRedeliverCalls).toEqual([]);
  });

  test("migration 2023 starts from where the release before had settled everything or gave a delivery up, and that release's state and this one's stay apart", async () => {
    // The release before (with 2011's state) saved ids rounded. On this
    // App it gave a delivery up after a 404 and moved settled_before past
    // it, and has a failure pending.
    const github = fakeGitHub();
    const appId = github.port.appId;
    const now = github.now().getTime();
    const settledBefore = new Date(now - 20 * MINUTE);
    github.add("elsewhere", 90 * MINUTE, 502);
    const abandoned = github.add("abandoned", 40 * MINUTE, 502);
    const failed = github.add("failing", 10 * MINUTE, 502);
    const rounded = (attempt: { id: string }) => BigInt(Number(attempt.id)).toString();
    expect(rounded(failed)).not.toBe(failed.id);
    await shared!.admin`insert into github_webhook_reconciliations
        (app_id, next_run_at, settled_before, scanned_through_at, scan_cursor, scan_failures)
      values (${appId}, now(), ${settledBefore}, ${new Date(now - MINUTE)}, 'old', 1)`;
    await shared!.admin`insert into github_webhook_delivery_states
        (app_id, guid, first_at, latest_attempt_id, latest_at, latest_status, settled, redeliveries)
      values
        (${appId}, 'abandoned', ${abandoned.deliveredAt}, ${rounded(abandoned)}::bigint,
          ${abandoned.deliveredAt}, 502, true, 1),
        (${appId}, 'failing', ${failed.deliveredAt}, ${rounded(failed)}::bigint,
          ${failed.deliveredAt}, 502, false, 0)`;
    // Another App's receiver changed: settled_before is that moment, and
    // the failure just before it went to the former receiver.
    const moved = fakeGitHub();
    const changedAt = new Date(now - 30 * MINUTE);
    moved.add("former", 32 * MINUTE, 502);
    // Sent to the former receiver, and redelivered here by hand, failing.
    moved.add("retried", 35 * MINUTE, 502);
    moved.add("retried", 5 * MINUTE, 502, true);
    const ours = moved.add("ours", 10 * MINUTE, 502);
    await shared!.admin`insert into github_webhook_reconciliations
        (app_id, next_run_at, settled_before)
      values (${moved.port.appId}, now(), ${changedAt})`;
    // A third App whose settled_before is its last scan's boundary exactly,
    // with a failure just before it that GitHub listed late.
    const late = fakeGitHub();
    const boundary = new Date(now - 10 * MINUTE);
    const listedLate = late.add("late", 12 * MINUTE, 502);
    await shared!.admin`insert into github_webhook_reconciliations
        (app_id, next_run_at, settled_before, scanned_through_at)
      values (${late.port.appId}, now(), ${boundary}, ${boundary})`;
    // A quiet App whose receiver changed: its only failure, just before the
    // change, stays before the cutoff on every later scan too.
    const quiet = fakeGitHub();
    quiet.add("former", 32 * MINUTE, 502);
    await shared!.admin`insert into github_webhook_reconciliations
        (app_id, next_run_at, settled_before, last_success_at)
      values (${quiet.port.appId}, now(), ${changedAt}, ${changedAt})`;
    // An App whose receiver changed longer ago than GitHub keeps, followed
    // by a quiet ordinary pass, and whose passes failed since: a delivery
    // first sent to the former receiver, redelivered here by hand within
    // what GitHub keeps, failing.
    const stale = fakeGitHub();
    stale.add("former", 85 * 60 * MINUTE, 502);
    stale.add("former", 5 * MINUTE, 502, true);
    await shared!.admin`insert into github_webhook_reconciliations
        (app_id, next_run_at, settled_before, last_success_at)
      values (${stale.port.appId}, now(), ${new Date(now - 82 * 60 * MINUTE - 5 * MINUTE)},
        ${new Date(now - 82 * 60 * MINUTE)})`;

    // Replay 2023 on this database as it was before it.
    const drizzle = new URL("../../db/drizzle/", import.meta.url).pathname;
    const [file] = [
      ...new Bun.Glob("*_github_webhook_redelivery_states.sql").scanSync({ cwd: drizzle }),
    ];
    const migration = await Bun.file(`${drizzle}${file}`).text();
    await shared!.admin.begin(async (tx) => {
      await tx.unsafe(`drop table github_webhook_redelivery_states;
        alter table github_webhook_reconciliations
          drop constraint github_webhook_reconciliations_redelivery_scan_cursor_chk,
          drop column redelivery_scan_from,
          drop column redelivery_scanned_through_at,
          drop column redelivery_scan_cursor,
          drop column redelivery_scan_top_at,
          drop column redelivery_scan_failures,
          drop column redelivery_settled_before`);
      await tx.unsafe(migration);
    });
    const scanFrom = async (app: string) =>
      (
        await shared!.admin<{ scan_from: Date | null }[]>`
          select redelivery_scan_from as scan_from
          from github_webhook_reconciliations where app_id = ${app}`
      )[0]!.scan_from;
    expect(await scanFrom(appId)).toEqual(abandoned.deliveredAt);
    expect(await scanFrom(moved.port.appId)).toEqual(changedAt);
    expect(await scanFrom(late.port.appId)).toEqual(new Date(boundary.getTime() - 5 * MINUTE));

    // A replica of the release before, still running, finishes a pass.
    await shared!.admin`update github_webhook_reconciliations
      set scanned_through_at = now() + interval '1 hour', scan_cursor = 'stale', scan_failures = 2,
        scan_top_at = now(), settled_before = now() - interval '6 minutes', last_success_at = now()
      where app_id = ${appId}`;
    await shared!.admin`update github_webhook_delivery_states set settled = true
      where app_id = ${appId}`;
    const old = async () =>
      await shared!.admin`
        select reconciliation.scanned_through_at, reconciliation.scan_cursor,
          reconciliation.scan_top_at, reconciliation.scan_failures,
          state.guid, state.latest_attempt_id::text as latest, state.settled,
          state.redeliveries, state.last_requested_at
        from github_webhook_reconciliations reconciliation
        join github_webhook_delivery_states state using (app_id)
        where reconciliation.app_id = ${appId} order by state.guid`;
    const before = await old();

    // This release reads from the snapshot: the delivery given up and the
    // pending failure are redelivered by their exact ids; the one before
    // isn't. The release before's state is left as it was.
    expect(await pass(github)).toMatchObject({ caughtUp: true, redelivered: 2, unsettled: 2 });
    expect(github.listCalls).toEqual([null]);
    expect(github.redeliverCalls).toEqual([abandoned.id, failed.id]);
    expect(await old()).toEqual(before);

    // From the receiver change exactly: not a minute before it, and not a
    // delivery first sent before it, though redelivered after.
    expect(await pass(moved)).toMatchObject({ caughtUp: true, redelivered: 1, unsettled: 1 });
    expect(moved.redeliverCalls).toEqual([ours.id]);
    moved.advance(5 * MINUTE);
    expect(await pass(moved)).toMatchObject({ redelivered: 0 });
    expect(moved.redeliverCalls).toEqual([ours.id]);
    expect(await pass(late)).toMatchObject({ caughtUp: true, redelivered: 1 });
    expect(late.redeliverCalls).toEqual([listedLate.id]);
    for (let round = 0; round < 2; round += 1) {
      expect(await pass(quiet)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 0 });
      quiet.advance(5 * MINUTE);
    }
    expect(quiet.redeliverCalls).toEqual([]);
    for (let round = 0; round < 2; round += 1) {
      expect(await pass(stale)).toMatchObject({ caughtUp: true, redelivered: 0, unsettled: 0 });
      stale.advance(5 * MINUTE);
    }
    expect(stale.redeliverCalls).toEqual([]);
  });

  test("a receiver change a replica of the release before records is this release's cutoff too", async () => {
    const github = fakeGitHub();
    const appId = github.port.appId;
    const pending = github.add("pending", 20 * MINUTE, 502);
    github.hooks.redeliver = () => new FakeGitHubError(429);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 1 });
    github.hooks.redeliver = () => null;
    // That release finishes an ordinary pass: nothing changes for this one.
    await shared!.admin`update github_webhook_reconciliations
      set settled_before = ${new Date(github.now().getTime() - 6 * MINUTE)}, last_success_at = now()
      where app_id = ${appId}`;
    github.advance(5 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 1 });
    // The App's webhooks went elsewhere, where one failed; a replica of the
    // release before saw it and recorded the change, then they came back.
    const elsewhere = github.add("elsewhere", MINUTE, 502);
    await shared!.admin`update github_webhook_reconciliations
      set settled_before = ${github.now()}, last_success_at = now(),
        scanned_through_at = ${new Date(github.now().getTime() + 5 * MINUTE)}
      where app_id = ${appId}`;
    await shared!.admin`delete from github_webhook_delivery_states where app_id = ${appId}`;
    github.add("pending", 0, 502, true);
    github.advance(5 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    github.advance(5 * MINUTE);
    expect(await pass(github)).toMatchObject({ redelivered: 0, unsettled: 0 });
    expect(github.redeliverCalls).toEqual([pending.id, pending.id]);
    expect(github.redeliverCalls).not.toContain(elsewhere.id);
  });

  test("folding pages is order-free and idempotent", async () => {
    const at = (minutes: number) => new Date(Date.now() - minutes * MINUTE);
    const attempts = [
      {
        id: "10",
        guid: "a",
        deliveredAt: at(1),
        statusCode: 200,
        redelivery: true,
      },
      {
        id: "2",
        guid: "b",
        deliveredAt: at(2),
        statusCode: 502,
        redelivery: true,
      },
      {
        id: "1",
        guid: "a",
        deliveredAt: at(3),
        statusCode: 0,
        redelivery: false,
      },
      {
        id: "0",
        guid: "b",
        deliveredAt: at(4),
        statusCode: 0,
        redelivery: false,
      },
    ];
    const states = async (appId: string) =>
      await shared!.admin`select guid, first_at, latest_attempt_id::text as latest, latest_status,
        settled, awaiting_first_attempt as awaiting
        from github_webhook_redelivery_states where app_id = ${appId} order by guid`;
    const fold = async (pages: (typeof attempts)[]) => {
      const appId = `app-${crypto.randomUUID().slice(0, 8)}`;
      const claim = await claimGitHubWebhookReconciliation(client.db, appId, 60_000);
      for (const page of pages) {
        expect(
          await saveGitHubWebhookScanPage(client.db, appId, claim!.generation, {
            attempts: page,
            position: { kind: "finished", through: new Date() },
          }),
        ).toBe(true);
      }
      return await states(appId);
    };
    const together = await fold([attempts]);
    expect(together.map((row) => [row.guid, row.latest, row.latest_status, row.settled])).toEqual([
      ["a", "10", 200, true],
      ["b", "2", 502, false],
    ]);
    expect(await fold([attempts.slice(2), attempts.slice(0, 2)])).toEqual(together);
    expect(await fold(attempts.map((attempt) => [attempt]).reverse())).toEqual(together);
    expect(await fold([attempts, attempts.slice(1), attempts])).toEqual(together);

    // A first attempt that succeeded, then a failed redelivery someone asked
    // for: settled, or awaiting a first attempt it won't get, whichever scan
    // reads which.
    const redelivered = [
      { id: "5", guid: "c", deliveredAt: at(6), statusCode: 200, redelivery: false },
      { id: "6", guid: "c", deliveredAt: at(5), statusCode: 502, redelivery: true },
    ];
    const unsettled = (rows: { guid: string; settled: boolean; awaiting: boolean }[]) =>
      rows.filter((row) => !row.settled && !row.awaiting).map((row) => row.guid);
    expect(unsettled(await fold([[redelivered[0]!], [redelivered[1]!]]))).toEqual([]);
    expect(unsettled(await fold([[redelivered[1]!], [redelivered[0]!]]))).toEqual([]);
    // After the first scan: a first attempt the receiver refused, then a
    // redelivery someone asked for that failed. Read in one scan (newest
    // page first), its latest attempt decides; when an earlier scan read the
    // refusal, which needs no row, the redelivery isn't repeated, like one
    // after a first attempt that succeeded.
    const refusedFirst = [
      { id: "7", guid: "d", deliveredAt: at(8), statusCode: 401, redelivery: false },
      { id: "8", guid: "d", deliveredAt: at(7), statusCode: 502, redelivery: true },
    ];
    expect(unsettled(await fold([[], [refusedFirst[1]!], [refusedFirst[0]!]]))).toEqual(["d"]);
    expect(unsettled(await fold([[], [refusedFirst[0]!], [refusedFirst[1]!]]))).toEqual([]);
  });
});
