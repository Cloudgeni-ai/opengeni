import { describe, expect, test } from "bun:test";
import {
  BROWSER_ACTION_SETTLE_MAX_MS,
  BROWSER_UPLOAD_SELECT_MS,
  BROWSER_UPLOAD_TRANSFER_BYTES_PER_SECOND,
  BrowserActionBatch,
  INTERACTION_ACTION_DEADLINE_FLOOR_MS,
  INTERACTION_ACTION_DEADLINE_MARGIN_MS,
  INTERACTION_ACTION_DEADLINE_MAX_MS,
  browserActionDeadlineMs,
  browserActionMaxWaitMs,
  computerActionDeadlineMs,
  type BrowserAction,
  type ComputerAction,
} from "../src";

const button = { kind: "role" as const, role: "button", name: "Save", exact: true };
const field = { kind: "label" as const, text: "Name" };

describe("browser action deadlines", () => {
  test("counts the settle after page input once per request", () => {
    // One pass (navigation 10 s, requests 1.5 s, apply 0.25 s, animations
    // 0.75 s plus their 1 s evaluation), a 1 s frame, and a second pass.
    expect(BROWSER_ACTION_SETTLE_MAX_MS).toBe(2 * 13_500 + 1_000);
  });

  test("a single action without waits keeps the historical one-minute request budget", () => {
    expect(browserActionDeadlineMs({ type: "press", key: "Enter" })).toBe(
      INTERACTION_ACTION_DEADLINE_FLOOR_MS,
    );
    expect(
      browserActionDeadlineMs({ type: "viewport", width: 800, height: 600, mobile: false }),
    ).toBe(60_000);
  });

  test("a single action whose own waits exceed the floor gets them", () => {
    // A click that navigates: its locator wait, dispatch and the settle.
    expect(browserActionDeadlineMs({ type: "click", locator: button })).toBe(
      10_000 + 2_000 + BROWSER_ACTION_SETTLE_MAX_MS + INTERACTION_ACTION_DEADLINE_MARGIN_MS,
    );
    expect(browserActionDeadlineMs({ type: "navigate", url: "https://example.test/" })).toBe(
      20_000 +
        30_000 +
        2_000 +
        BROWSER_ACTION_SETTLE_MAX_MS +
        INTERACTION_ACTION_DEADLINE_MARGIN_MS,
    );
  });

  test("a batch sums each action's declared waits plus one margin", () => {
    const batch = BrowserActionBatch.parse({
      type: "batch",
      actions: [
        { type: "wait", condition: "visible", locator: { kind: "text", text: "Uploaded" } },
        { type: "fill", locator: field, value: "Hello" },
        { type: "press", key: "Enter" },
        {
          type: "wait",
          condition: "visible",
          locator: { kind: "text", text: "Reply" },
          timeoutMs: 90_000,
        },
      ],
    });
    // wait 30 s + locator 10 s; fill locator 10 s; press without locator;
    // wait 90 s + locator 10 s; 2 s dispatch each; one settle; one 30 s margin.
    expect(browserActionDeadlineMs(batch)).toBe(
      40_000 + 10_000 + 0 + 100_000 + 4 * 2_000 + BROWSER_ACTION_SETTLE_MAX_MS + 30_000,
    );
  });

  test("an explicit wait's timeoutMs replaces the default wait", () => {
    const wait = (timeoutMs?: number): BrowserAction => ({
      type: "wait",
      condition: "load",
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    expect(browserActionMaxWaitMs(wait())).toBe(30_000 + 2_000);
    expect(browserActionMaxWaitMs(wait(120_000))).toBe(120_000 + 2_000);
    expect(browserActionDeadlineMs(wait(120_000))).toBe(
      120_000 + 2_000 + BROWSER_ACTION_SETTLE_MAX_MS + 30_000,
    );
  });

  test("a navigate with waitUntil, sent as navigate then wait, gets both bounds", () => {
    const batch = BrowserActionBatch.parse({
      type: "batch",
      actions: [
        { type: "navigate", url: "https://example.test/" },
        { type: "wait", condition: "network_idle" },
      ],
    });
    expect(browserActionDeadlineMs(batch)).toBe(
      20_000 + 30_000 + 2_000 + 30_000 + 2_000 + BROWSER_ACTION_SETTLE_MAX_MS + 30_000,
    );
  });

  test("locator-bearing actions add one locator wait per locator", () => {
    expect(browserActionMaxWaitMs({ type: "drag", from: button, to: field })).toBe(22_000);
    expect(
      browserActionMaxWaitMs({
        type: "upload",
        locator: button,
        workspaceFileIds: ["00000000-0000-4000-8000-000000000000"],
      }),
    ).toBe(10_000 + 30_000 + BROWSER_UPLOAD_SELECT_MS + 2_000);
  });

  test("an upload of unknown size may use the whole request to move its bytes", () => {
    expect(
      browserActionDeadlineMs({
        type: "upload",
        locator: button,
        workspaceFileIds: ["00000000-0000-4000-8000-000000000000"],
      }),
    ).toBe(INTERACTION_ACTION_DEADLINE_MAX_MS);
  });

  test("an upload of known size gets time that follows its bytes", () => {
    const upload: BrowserAction = {
      type: "upload",
      locator: button,
      workspaceFileIds: ["00000000-0000-4000-8000-000000000000"],
    };
    const fixed = 10_000 + 30_000 + BROWSER_UPLOAD_SELECT_MS + 2_000;
    // A small file keeps a short deadline, so a stuck upload is reported soon.
    expect(browserActionDeadlineMs(upload, { uploadBytes: 1024 })).toBe(
      fixed + 1 + BROWSER_ACTION_SETTLE_MAX_MS + 30_000,
    );
    const gib = 1024 ** 3;
    expect(browserActionDeadlineMs(upload, { uploadBytes: gib })).toBe(
      fixed +
        (gib / BROWSER_UPLOAD_TRANSFER_BYTES_PER_SECOND) * 1_000 +
        BROWSER_ACTION_SETTLE_MAX_MS +
        30_000,
    );
    // Larger files grow the deadline up to the controller request maximum.
    expect(browserActionDeadlineMs(upload, { uploadBytes: 64 * gib })).toBe(
      INTERACTION_ACTION_DEADLINE_MAX_MS,
    );
  });

  test("each upload in a batch gets its own selection time, and the bytes are counted once", () => {
    const upload = (id: string): BrowserAction => ({
      type: "upload",
      locator: button,
      workspaceFileIds: [id],
    });
    const batch = BrowserActionBatch.parse({
      type: "batch",
      actions: [
        upload("00000000-0000-4000-8000-000000000000"),
        upload("00000000-0000-4000-8000-000000000001"),
      ],
    });
    const bytes = 100 * 1024 * 1024;
    expect(browserActionDeadlineMs(batch, { uploadBytes: bytes })).toBe(
      2 * (10_000 + 30_000 + BROWSER_UPLOAD_SELECT_MS + 2_000) +
        Math.ceil((bytes / BROWSER_UPLOAD_TRANSFER_BYTES_PER_SECOND) * 1_000) +
        BROWSER_ACTION_SETTLE_MAX_MS +
        30_000,
    );
  });

  test("the upload size does not change a request without uploads", () => {
    const click: BrowserAction = { type: "click", locator: button };
    expect(browserActionDeadlineMs(click, { uploadBytes: 1024 ** 4 })).toBe(
      browserActionDeadlineMs(click),
    );
  });

  test("is capped at the controller request maximum", () => {
    const batch = BrowserActionBatch.parse({
      type: "batch",
      actions: Array.from({ length: 32 }, () => ({
        type: "wait",
        condition: "visible",
        locator: button,
        timeoutMs: 120_000,
      })),
    });
    expect(browserActionDeadlineMs(batch)).toBe(INTERACTION_ACTION_DEADLINE_MAX_MS);
    expect(INTERACTION_ACTION_DEADLINE_MAX_MS).toBe(20 * 60_000);
  });
});

describe("computer action deadlines", () => {
  const invoke = (locator: Extract<ComputerAction, { type: "semantic" }>["locator"]) =>
    ({ type: "semantic", locator, action: "invoke" }) as const;

  test("a single action keeps the one-minute floor", () => {
    expect(computerActionDeadlineMs(invoke({ kind: "ref", ref: "e1" }))).toBe(60_000);
    expect(computerActionDeadlineMs({ type: "launch", applicationId: "com.example.app" })).toBe(
      Math.max(60_000, 30_000 + 8_000 + 30_000),
    );
  });

  test("a batch waits for each named element but not for refs", () => {
    const named = { kind: "role" as const, role: "button", name: "OK" };
    const actions = [
      ...Array.from({ length: 10 }, () => invoke(named)),
      invoke({ kind: "ref", ref: "e2" }),
      { type: "keyboard" as const, action: "type" as const, value: "hello" },
    ];
    expect(computerActionDeadlineMs({ type: "batch", actions })).toBe(
      10 * (10_000 + 8_000) + 8_000 + 8_000 + 30_000,
    );
  });
});
