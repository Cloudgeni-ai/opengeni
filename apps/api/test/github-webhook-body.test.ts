import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import {
  createGitHubWebhookBodyReader,
  GITHUB_WEBHOOK_BODY_MAX_BYTES,
  GITHUB_WEBHOOK_REFUSED_COUNTER,
} from "../src/http/github-webhook-body";

const MiB = 1024 * 1024;
const SIGNATURE = `sha256=${"a".repeat(64)}`;

function recorder() {
  const counted: Record<string, number> = {};
  const warns: Array<Record<string, unknown> | undefined> = [];
  return {
    counted,
    warns,
    observability: {
      warn: (_message: string, attributes?: Record<string, unknown>) => {
        warns.push(attributes);
      },
      incrementCounter: (counter: {
        name: string;
        labels?: Record<string, unknown>;
        amount?: number;
      }) => {
        expect(counter.name).toBe(GITHUB_WEBHOOK_REFUSED_COUNTER);
        const reason = String(counter.labels?.reason);
        counted[reason] = (counted[reason] ?? 0) + (counter.amount ?? 1);
      },
    } as never,
  };
}

/** A request whose body arrives as the test says, counting what is pulled of it. */
function sent(
  options: { declared?: number; signature?: string | null; signal?: AbortSignal } = {},
) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start: (created) => {
        controller = created;
      },
      pull: () => {
        pulled += 1;
      },
      cancel: () => {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const { signature = SIGNATURE } = options;
  const request = new Request("https://opengeni.example/v1/webhooks/github", {
    method: "POST",
    headers: {
      ...(options.declared === undefined ? {} : { "content-length": String(options.declared) }),
      ...(signature ? { "x-hub-signature-256": signature } : {}),
    },
    body,
    signal: options.signal,
    duplex: "half",
  } as RequestInit);
  return {
    request,
    send: (bytes: number, value = 1) => controller.enqueue(new Uint8Array(bytes).fill(value)),
    end: () => controller.close(),
    pulled: () => pulled,
    cancelled: () => cancelled,
  };
}

const size = (body: Uint8Array) => body.byteLength;
const refused = async (reading: Promise<unknown>) => {
  const error = await reading.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HTTPException);
  return error as HTTPException & { details?: Record<string, unknown> };
};
const settled = async (reading: Promise<unknown>) =>
  await Promise.race([reading.then(() => true), Bun.sleep(20).then(() => false)]);

describe("reading a GitHub webhook's body", () => {
  test("every reason is registered before the first refusal", () => {
    const log = recorder();
    createGitHubWebhookBodyReader({ acceptLarge: true, observability: log.observability });
    expect(log.counted).toEqual({ too_large: 0, unsigned: 0, busy: 0, timed_out: 0 });
  });

  test("a body up to GitHub's cap is read whole, declared or not", async () => {
    const reader = createGitHubWebhookBodyReader({ acceptLarge: true });
    for (const declared of [GITHUB_WEBHOOK_BODY_MAX_BYTES, undefined]) {
      const delivery = sent({ declared });
      const reading = reader.read(delivery.request, (body) => [
        body.byteLength,
        body[0],
        body[MiB],
        body.at(-1),
      ]);
      delivery.send(MiB, 1);
      delivery.send(GITHUB_WEBHOOK_BODY_MAX_BYTES - MiB - 1, 2);
      delivery.send(1, 3);
      delivery.end();
      expect(await reading).toEqual([GITHUB_WEBHOOK_BODY_MAX_BYTES, 1, 2, 3]);
    }
  });

  test("a body over the cap is refused, unread when it is declared", async () => {
    const log = recorder();
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      observability: log.observability,
    });
    const declared = sent({ declared: GITHUB_WEBHOOK_BODY_MAX_BYTES + 1 });
    expect((await refused(reader.read(declared.request, size))).status).toBe(413);
    expect(declared.pulled()).toBe(0);

    const streamed = sent();
    const reading = refused(reader.read(streamed.request, size));
    streamed.send(GITHUB_WEBHOOK_BODY_MAX_BYTES);
    streamed.send(1);
    expect((await reading).status).toBe(413);
    expect(streamed.cancelled()).toBe(true);
    expect(log.counted.too_large).toBe(2);
    expect(log.warns).toEqual([
      {
        op: "github_webhook_body",
        reason: "too_large",
        originalBytes: GITHUB_WEBHOOK_BODY_MAX_BYTES + 1,
      },
      {
        op: "github_webhook_body",
        reason: "too_large",
        originalBytes: GITHUB_WEBHOOK_BODY_MAX_BYTES + 1,
      },
    ]);
  });

  test("a large body without a signature that can be checked is refused as before", async () => {
    const log = recorder();
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      observability: log.observability,
    });
    for (const signature of [null, "sha256=short", `sha1=${"a".repeat(40)}`]) {
      const declared = sent({ declared: MiB + 1, signature });
      expect((await refused(reader.read(declared.request, size))).status).toBe(413);
      expect(declared.pulled()).toBe(0);
    }
    const streamed = sent({ signature: null });
    const reading = refused(reader.read(streamed.request, size));
    streamed.send(MiB + 1);
    expect((await reading).status).toBe(413);
    // No secret to check a signature with.
    const unconfigured = createGitHubWebhookBodyReader({
      acceptLarge: false,
      observability: log.observability,
    });
    expect(
      (await refused(unconfigured.read(sent({ declared: MiB + 1 }).request, size))).status,
    ).toBe(413);
    expect(log.counted).toMatchObject({ unsigned: 5, too_large: 0 });
  });

  test("large bodies share the budget first come, first served; small ones don't wait", async () => {
    const reader = createGitHubWebhookBodyReader({ acceptLarge: true, budgetBytes: 5 * MiB });
    const first = sent({ declared: 4 * MiB });
    const second = sent({ declared: 3 * MiB });
    // Would fit next to the first, but came after the second.
    const third = sent({ declared: MiB + 1 });
    const readings = [first, second, third].map(({ request }) => reader.read(request, size));
    await Bun.sleep(5);
    expect(first.pulled()).toBeGreaterThan(0);
    expect([second.pulled(), third.pulled()]).toEqual([0, 0]);

    const small = sent({ declared: MiB, signature: null });
    small.send(MiB);
    small.end();
    expect(await reader.read(small.request, size)).toBe(MiB);

    first.send(4 * MiB);
    first.end();
    expect(await readings[0]).toBe(4 * MiB);
    await Bun.sleep(5);
    // Both fit now.
    expect(second.pulled()).toBeGreaterThan(0);
    expect(third.pulled()).toBeGreaterThan(0);
    third.send(MiB + 1);
    third.end();
    second.send(3 * MiB);
    second.end();
    expect(await Promise.all(readings.slice(1))).toEqual([3 * MiB, MiB + 1]);
  });

  test("one that finds no room in time is asked to come back, and leaves its place", async () => {
    const log = recorder();
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      observability: log.observability,
      budgetBytes: 4 * MiB,
      maxWaiting: 1,
      waitMs: 30,
    });
    const holder = sent({ declared: 2 * MiB });
    const holding = reader.read(holder.request, size);
    const waiting = refused(reader.read(sent({ declared: 3 * MiB }).request, size));
    // The line is full: refused at once.
    const turnedAway = await refused(reader.read(sent({ declared: 2 * MiB }).request, size));
    expect(turnedAway.status).toBe(503);
    const busy = await waiting;
    expect(busy.status).toBe(503);
    expect(busy.details).toEqual({ retryAfterSeconds: 30 });
    expect(log.counted.busy).toBe(2);
    // The budget is whole again once the holder is done.
    const next = sent({ declared: 2 * MiB });
    const reading = reader.read(next.request, size);
    next.send(2 * MiB);
    next.end();
    expect(await reading).toBe(2 * MiB);
    holder.send(2 * MiB);
    holder.end();
    expect(await holding).toBe(2 * MiB);
    const all = sent({ declared: 4 * MiB });
    const last = reader.read(all.request, size);
    all.send(4 * MiB);
    all.end();
    expect(await last).toBe(4 * MiB);
  });

  test("a sender that leaves while waiting frees its place for the next", async () => {
    const reader = createGitHubWebhookBodyReader({ acceptLarge: true, budgetBytes: 4 * MiB });
    const holder = sent({ declared: 2 * MiB });
    const holding = reader.read(holder.request, size);
    const abort = new AbortController();
    const left = refused(
      reader.read(sent({ declared: 3 * MiB, signal: abort.signal }).request, size),
    );
    const next = sent({ declared: 2 * MiB });
    const reading = reader.read(next.request, size);
    expect(await settled(reading)).toBe(false);
    abort.abort();
    await left;
    next.send(2 * MiB);
    next.end();
    expect(await reading).toBe(2 * MiB);
    holder.send(2 * MiB);
    holder.end();
    await holding;
  });

  test("a body that takes too long to arrive gives its budget back", async () => {
    const log = recorder();
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      observability: log.observability,
      budgetBytes: 4 * MiB,
      readMs: 100,
    });
    const slow = sent({ declared: 4 * MiB });
    let answered = false;
    const reading = refused(reader.read(slow.request, size)).finally(() => {
      answered = true;
    });
    // Never pauses long enough to count as stalled.
    for (let part = 0; part < 200 && !answered; part += 1) {
      slow.send(1024);
      await Bun.sleep(10);
    }
    expect(answered).toBe(true);
    expect((await reading).status).toBe(408);
    expect(slow.cancelled()).toBe(true);
    expect(log.counted.timed_out).toBe(1);
    const next = sent({ declared: 4 * MiB });
    const after = reader.read(next.request, size);
    next.send(4 * MiB);
    next.end();
    expect(await after).toBe(4 * MiB);
  });

  test("a sender that stops sending gives its budget back long before the deadline", async () => {
    const log = recorder();
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      observability: log.observability,
      budgetBytes: 4 * MiB,
      stallMs: 60,
    });
    const steady = sent({ declared: 2 * MiB });
    const reading = reader.read(steady.request, size);
    const started = performance.now();
    let silentFor = Infinity;
    const silent = refused(reader.read(sent({ declared: 2 * MiB }).request, size)).finally(() => {
      silentFor = performance.now() - started;
    });
    // Takes longer than one pause may, without ever pausing that long.
    for (let part = 0; part < 8; part += 1) {
      steady.send(MiB / 4);
      await Bun.sleep(15);
    }
    steady.end();
    expect(await reading).toBe(2 * MiB);
    expect((await silent).status).toBe(408);
    expect(silentFor).toBeLessThan(5_000);
    expect(log.counted.timed_out).toBe(1);
  });

  test("bytes that arrive while the process itself is busy don't count as a pause", async () => {
    const reader = createGitHubWebhookBodyReader({ acceptLarge: true, stallMs: 40 });
    const delivery = sent({ declared: 2 * MiB });
    const reading = reader.read(delivery.request, size);
    await Bun.sleep(5);
    // Due after the pause limit, but both are overdue once the process is free again.
    setTimeout(() => {
      delivery.send(2 * MiB);
      delivery.end();
    }, 45);
    const busyUntil = performance.now() + 120;
    while (performance.now() < busyUntil);
    expect(await reading).toBe(2 * MiB);
  });

  test("the budget is given back when reading or using the body fails", async () => {
    const reader = createGitHubWebhookBodyReader({
      acceptLarge: true,
      budgetBytes: 2 * MiB,
      waitMs: 30,
    });
    for (let round = 0; round < 3; round += 1) {
      const delivery = sent({ declared: 2 * MiB });
      const reading = reader.read(delivery.request, () => {
        throw new Error("unreadable");
      });
      delivery.send(2 * MiB);
      delivery.end();
      await expect(reading).rejects.toThrow("unreadable");
    }
    // A sender whose body is larger than it said.
    const liar = sent({ declared: 2 * MiB });
    const lying = refused(reader.read(liar.request, size));
    liar.send(2 * MiB + 1);
    expect((await lying).status).toBe(413);
    const last = sent({ declared: 2 * MiB });
    const reading = reader.read(last.request, size);
    last.send(2 * MiB);
    last.end();
    expect(await reading).toBe(2 * MiB);
  });
});
