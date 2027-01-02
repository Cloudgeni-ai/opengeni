import { EVENT_DELIVERY_BODY_MAX_BYTES } from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";

import { ApiHttpError } from "./api-error";

/**
 * Reads the bodies of the deployment's GitHub App webhooks. GitHub sends up
 * to 25 MB, and the signature can only be checked over the whole body, so
 * anyone could have this route hold that much. Bodies over
 * EVENT_DELIVERY_BODY_MAX_BYTES are therefore read only when they come with a
 * signature to check, and share a byte budget per replica, from before their
 * first byte is read until they were verified and reduced. One that finds the
 * budget taken waits unread (the connection's flow control holds the sender
 * back), then is answered 503, which the redelivery reconciler asks GitHub
 * for again. Smaller bodies are read as on every other webhook route.
 */

/** GitHub's payload cap: https://docs.github.com/en/webhooks/webhook-events-and-payloads#payload-cap */
export const GITHUB_WEBHOOK_BODY_MAX_BYTES = 25 * 1024 * 1024;

/** Large bodies held at a time per replica: one of the largest, or some twenty of 1.5 MB. */
const BUDGET_BYTES = 32 * 1024 * 1024;
/** Large bodies waiting for the budget, at most, and for how long: GitHub waits 10 seconds in all. */
const MAX_WAITING = 256;
const WAIT_MS = 5_000;
/** How long a sender may take to send a large body, and pause meanwhile: it holds the budget. */
const READ_MS = 10_000;
const STALL_MS = 2_000;
/** After such a pause, time to see bytes that arrived while this process itself was busy. */
const STALL_GRACE_MS = 50;
const RETRY_AFTER_SECONDS = 30;

export const GITHUB_WEBHOOK_REFUSED_COUNTER = "opengeni_github_webhook_refused_total";
const REFUSED_HELP = "GitHub App webhook deliveries refused by their body before verification.";

/**
 * Over GitHub's cap; over the limit for a body without a usable signature;
 * no room for a large body in time; a large body that took too long to arrive.
 */
type RefusalReason = "too_large" | "unsigned" | "busy" | "timed_out";
const REFUSAL_REASONS: RefusalReason[] = ["too_large", "unsigned", "busy", "timed_out"];

export type GitHubWebhookBodyReader = {
  /**
   * What `use` makes of the request's raw body. `use` is synchronous and must
   * not keep the body: a large one leaves the budget when it returns.
   */
  read<T>(request: Request, use: (body: Uint8Array) => T): Promise<T>;
};

/** Bytes shared first come, first served. */
function createByteBudget(options: { bytes: number; maxWaiting: number; waitMs: number }) {
  let free = options.bytes;
  const waiting: Array<{ bytes: number; admit: () => void }> = [];
  const admitNext = () => {
    while (waiting.length > 0 && waiting[0]!.bytes <= free) {
      const next = waiting.shift()!;
      free -= next.bytes;
      next.admit();
    }
  };
  return {
    /** Whether the bytes were taken; false after waiting too long, or when the sender left. */
    async take(bytes: number, signal: AbortSignal): Promise<boolean> {
      if (waiting.length === 0 && bytes <= free) {
        free -= bytes;
        return true;
      }
      if (waiting.length >= options.maxWaiting || signal.aborted) return false;
      return await new Promise<boolean>((resolve) => {
        const settle = (taken: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", leave);
          resolve(taken);
        };
        const entry = { bytes, admit: () => settle(true) };
        const leave = () => {
          waiting.splice(waiting.indexOf(entry), 1);
          settle(false);
          // The one behind it may fit.
          admitNext();
        };
        const timer = setTimeout(leave, options.waitMs);
        signal.addEventListener("abort", leave, { once: true });
        waiting.push(entry);
      });
    },
    give(bytes: number): void {
      free += bytes;
      admitNext();
    },
  };
}

function declaredBytes(request: Request): number | null {
  const value = request.headers.get("content-length");
  return value !== null && /^\d{1,15}$/u.test(value) ? Number(value) : null;
}

async function withinMs<T>(work: Promise<T>, ms: number): Promise<T | "timed_out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => resolve("timed_out"), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function joined(chunks: Uint8Array[], buffer: Uint8Array): Uint8Array {
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

export function createGitHubWebhookBodyReader(options: {
  /** Whether there is a webhook secret to check a signature with. */
  acceptLarge: boolean;
  observability?: Pick<Observability, "warn" | "incrementCounter"> | undefined;
  budgetBytes?: number;
  maxWaiting?: number;
  waitMs?: number;
  readMs?: number;
  stallMs?: number;
}): GitHubWebhookBodyReader {
  const { observability } = options;
  const readMs = options.readMs ?? READ_MS;
  const stallMs = options.stallMs ?? STALL_MS;
  const budget = createByteBudget({
    bytes: options.budgetBytes ?? BUDGET_BYTES,
    maxWaiting: options.maxWaiting ?? MAX_WAITING,
    waitMs: options.waitMs ?? WAIT_MS,
  });
  const count = (reason: RefusalReason, amount: number) =>
    observability?.incrementCounter({
      name: GITHUB_WEBHOOK_REFUSED_COUNTER,
      help: REFUSED_HELP,
      labels: { reason },
      amount,
    });
  // Every reason's series exists from the start, so the first refusal shows as an increase.
  for (const reason of REFUSAL_REASONS) count(reason, 0);

  /** `bytes`: the size the sender declared, else what was read of it. */
  const refusal = (reason: RefusalReason, bytes: number): HTTPException => {
    count(reason, 1);
    observability?.warn("Refused a GitHub webhook delivery before verifying it", {
      op: "github_webhook_body",
      reason,
      originalBytes: bytes,
    });
    switch (reason) {
      case "too_large":
      case "unsigned":
        return new HTTPException(413, { message: "webhook payload is too large" });
      case "busy":
        return new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "Too many large webhook deliveries at once. Send it again later.",
          retryable: true,
          details: { retryAfterSeconds: RETRY_AFTER_SECONDS },
        });
      case "timed_out":
        return new HTTPException(408, { message: "the webhook payload took too long to arrive" });
    }
  };

  /** Read the rest of a large body into `buffer`, which holds `length` bytes of it already. */
  const fill = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buffer: Uint8Array,
    length: number,
    declared: number | null,
  ): Promise<Uint8Array> => {
    const deadline = performance.now() + readMs;
    for (;;) {
      const chunk = reader.read();
      const left = Math.max(0, deadline - performance.now());
      let next = await withinMs(chunk, Math.min(stallMs, left));
      if (next === "timed_out" && stallMs < left) next = await withinMs(chunk, STALL_GRACE_MS);
      if (next === "timed_out") throw refusal("timed_out", declared ?? length);
      if (next.done) return buffer.subarray(0, length);
      if (length + next.value.byteLength > buffer.byteLength) {
        throw refusal("too_large", length + next.value.byteLength);
      }
      buffer.set(next.value, length);
      length += next.value.byteLength;
    }
  };

  return {
    async read(request, use) {
      const large =
        options.acceptLarge &&
        /^sha256=[0-9a-f]{64}$/iu.test(request.headers.get("x-hub-signature-256") ?? "");
      const declared = declaredBytes(request);
      if (declared !== null && declared > EVENT_DELIVERY_BODY_MAX_BYTES) {
        if (!large) throw refusal("unsigned", declared);
        if (declared > GITHUB_WEBHOOK_BODY_MAX_BYTES) throw refusal("too_large", declared);
      }
      if (!request.body) return use(new Uint8Array());
      const reader = request.body.getReader();
      let reserved = 0;
      const reserve = async (bytes: number, seen: number) => {
        if (!(await budget.take(bytes, request.signal))) throw refusal("busy", seen);
        reserved = bytes;
      };
      try {
        if (declared !== null && declared > EVENT_DELIVERY_BODY_MAX_BYTES) {
          await reserve(declared, declared);
          return use(await fill(reader, new Uint8Array(declared), 0, declared));
        }
        const chunks: Uint8Array[] = [];
        let length = 0;
        let done = false;
        while (!done && length <= EVENT_DELIVERY_BODY_MAX_BYTES) {
          const next = await reader.read();
          done = next.done;
          if (next.value) {
            chunks.push(next.value);
            length += next.value.byteLength;
          }
        }
        if (done) return use(joined(chunks, new Uint8Array(length)));
        // Larger than a plain body, of a size only its end tells: room for the largest.
        if (!large) throw refusal("unsigned", length);
        await reserve(GITHUB_WEBHOOK_BODY_MAX_BYTES, length);
        const buffer = joined(chunks.splice(0), new Uint8Array(GITHUB_WEBHOOK_BODY_MAX_BYTES));
        return use(await fill(reader, buffer, length, null));
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        if (reserved > 0) budget.give(reserved);
      }
    },
  };
}
