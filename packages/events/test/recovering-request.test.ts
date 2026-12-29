import { describe, expect, test } from "bun:test";
import type { Msg, NatsConnection, Subscription, SubscriptionOptions, Status } from "nats";
import { recoveringRequest } from "../src/recovering-request";

function transport() {
  const subscriptions = new Map<string, SubscriptionOptions>();
  const publications: Array<{
    subject: string;
    data: Uint8Array;
    reply: string;
    headers?: { get(name: string): string };
  }> = [];
  const reconnects = new Set<(status: Status) => void>();
  const recoveries = new Set<() => void>();
  let publishError: unknown;
  const connection = {
    options: {},
    subscribe(subject: string, options: SubscriptionOptions) {
      subscriptions.set(subject, options);
      let close!: () => void;
      return {
        closed: new Promise<void>((resolve) => {
          close = resolve;
        }),
        unsubscribe() {
          subscriptions.delete(subject);
          close();
        },
      } as Subscription;
    },
    publish(
      subject: string,
      data: Uint8Array,
      { reply, headers }: { reply: string; headers?: { get(name: string): string } },
    ) {
      if (publishError) throw publishError;
      publications.push({ subject, data, reply, ...(headers ? { headers } : {}) });
    },
  } as unknown as NatsConnection;
  return {
    connection,
    publications,
    subscriptions,
    reconnects,
    recoveries,
    observe: {
      statuses(callback: (status: Status) => void) {
        reconnects.add(callback);
        return () => {
          reconnects.delete(callback);
        };
      },
      recoveries(callback: () => void) {
        recoveries.add(callback);
        return () => {
          recoveries.delete(callback);
        };
      },
    },
    emit(subject: string, data = new Uint8Array([7]), code?: number) {
      // `prefix.*` matches exactly one more token, as NATS does.
      const wildcard = subject.slice(0, subject.lastIndexOf(".") + 1) + "*";
      const options = subscriptions.get(subject) ?? subscriptions.get(wildcard);
      options?.callback?.(null, { data, headers: { code } } as Msg);
    },
    failPublish(error: unknown) {
      publishError = error;
    },
  };
}

describe("replay-safe request reconnect notifications", () => {
  test("publish permission errors are scoped and do not wait for the deadline", async () => {
    const fixture = transport();
    const pending = recoveringRequest(
      fixture.connection,
      "exact.delivery",
      new Uint8Array(),
      { timeout: 60_000, resendOn: "exact.hello" },
      fixture.observe,
    );
    for (const observer of fixture.reconnects) {
      observer({
        type: "error",
        data: "PERMISSIONS_VIOLATION",
        permissionContext: { operation: "publish", subject: "another.delivery" },
      });
    }
    expect(fixture.subscriptions.size).toBe(2);
    for (const observer of fixture.reconnects) {
      observer({
        type: "error",
        data: "PERMISSIONS_VIOLATION",
        permissionContext: { operation: "publish", subject: "exact.delivery" },
      });
    }
    await expect(pending).rejects.toMatchObject({ code: "PERMISSIONS_VIOLATION" });
    expect(fixture.subscriptions.size).toBe(0);
    expect(fixture.reconnects.size).toBe(0);
    expect(fixture.recoveries.size).toBe(0);
  });

  test("a local publish failure releases its listeners immediately", async () => {
    const fixture = transport();
    fixture.failPublish(Object.assign(new Error("too large"), { code: "MAX_PAYLOAD_EXCEEDED" }));
    await expect(
      recoveringRequest(
        fixture.connection,
        "exact.delivery",
        new Uint8Array(),
        { timeout: 60_000, resendOn: "exact.hello" },
        fixture.observe,
      ),
    ).rejects.toMatchObject({ code: "MAX_PAYLOAD_EXCEEDED" });
    expect(fixture.subscriptions.size).toBe(0);
    expect(fixture.reconnects.size).toBe(0);
    expect(fixture.recoveries.size).toBe(0);
  });
  test("resends on responder or requester recovery, each copy with its own reply subject", async () => {
    const fixture = transport();
    const payload = new Uint8Array([1]);
    const pending = recoveringRequest(
      fixture.connection,
      "exact.delivery",
      payload,
      { timeout: 60_000, resendOn: "exact.hello" },
      fixture.observe,
    );
    expect([...fixture.subscriptions.keys()]).toContain("exact.hello");
    fixture.emit("other.hello");
    expect(fixture.publications).toHaveLength(1);
    fixture.emit("exact.hello");
    // A bare reconnect status no longer resends by itself: the bus signals
    // recovery (reconnect or cluster route change) once subscriptions are back.
    for (const reconnect of fixture.reconnects) reconnect({ type: "reconnect", data: "" });
    expect(fixture.publications).toHaveLength(2);
    for (const recover of fixture.recoveries) recover();
    expect(fixture.publications).toHaveLength(3);
    expect(
      fixture.publications.every(
        (message) => message.data === payload && message.subject === "exact.delivery",
      ),
    ).toBe(true);
    // A responder answers each delivery it receives once, so copies that reach
    // the same responder connection must not share a reply subject.
    const replies = fixture.publications.map((message) => message.reply);
    expect(new Set(replies).size).toBe(3);
    // One listener covers every copy; an answer to any of them settles it.
    const listener = replies[0]!.slice(0, replies[0]!.lastIndexOf("."));
    expect(replies.every((reply) => reply.startsWith(`${listener}.`))).toBe(true);
    expect([...fixture.subscriptions.keys()]).toContain(`${listener}.*`);
    fixture.emit(replies[1]!);
    expect((await pending).data).toEqual(new Uint8Array([7]));
    expect(fixture.subscriptions.size).toBe(0);
    expect(fixture.reconnects.size).toBe(0);
    expect(fixture.recoveries.size).toBe(0);
  });

  test("responder recovery never resets a slow operation's deadline", async () => {
    const fixture = transport();
    const pending = recoveringRequest(
      fixture.connection,
      "exact.delivery",
      new Uint8Array(),
      { timeout: 30, resendOn: "exact.hello" },
      fixture.observe,
    );
    const check = expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });
    fixture.emit("exact.hello");
    await check;
    expect(fixture.subscriptions.size).toBe(0);
    expect(fixture.reconnects.size).toBe(0);
    expect(fixture.recoveries.size).toBe(0);
  });

  for (const recovered of [false, true]) {
    test(`sends its headers with every copy and says whether it ${recovered ? "resent" : "sent once"}`, async () => {
      const fixture = transport();
      const pending = recoveringRequest(
        fixture.connection,
        "exact.delivery",
        new Uint8Array(),
        { timeout: 60_000, resendOn: "exact.hello", headers: { "Opengeni-Answer-If-Full": "1" } },
        fixture.observe,
      );
      if (recovered) fixture.emit("exact.hello");
      expect(fixture.publications).toHaveLength(recovered ? 2 : 1);
      expect(
        fixture.publications.every(
          (message) => message.headers?.get("Opengeni-Answer-If-Full") === "1",
        ),
      ).toBe(true);
      fixture.emit(fixture.publications[0]!.reply);
      expect((await pending).resent).toBe(recovered);
    });
  }

  for (const recovered of [false, true]) {
    test(`no responder preserves ${recovered ? "uncertain" : "never-sent"} outcome`, async () => {
      const fixture = transport();
      const pending = recoveringRequest(
        fixture.connection,
        "exact.delivery",
        new Uint8Array(),
        { timeout: 60_000, resendOn: "exact.hello" },
        fixture.observe,
      );
      if (recovered) fixture.emit("exact.hello");
      fixture.emit(fixture.publications[0]!.reply, new Uint8Array(), 503);
      await expect(pending).rejects.toMatchObject({ code: recovered ? "TIMEOUT" : "503" });
      expect(fixture.subscriptions.size).toBe(0);
    });
  }

  test("a permanent resend failure retains uncertainty and its original cause", async () => {
    const fixture = transport();
    const pending = recoveringRequest(
      fixture.connection,
      "exact.delivery",
      new Uint8Array(),
      { timeout: 60_000, resendOn: "exact.hello" },
      fixture.observe,
    );
    fixture.failPublish(Object.assign(new Error("too large"), { code: "MAX_PAYLOAD_EXCEEDED" }));
    fixture.emit("exact.hello");
    await expect(pending).rejects.toMatchObject({
      code: "TIMEOUT",
      cause: { code: "MAX_PAYLOAD_EXCEEDED" },
    });
    expect(fixture.subscriptions.size).toBe(0);
  });
});
