import { describe, expect, test } from "bun:test";
import type { EventSourceRecord } from "@opengeni/db";
import {
  BLOCKED_RETRY_MAX_MS,
  BLOCKED_RETRY_MIN_MS,
  blockedRetryAt,
  sourceStatusFromTriggers,
} from "../src/domain/event-triggers";

const source = {
  id: "6d2f7a52-1d0c-4c55-9a3e-6a0f0b8f0a01",
  workspaceId: "6d2f7a52-1d0c-4c55-9a3e-6a0f0b8f0a02",
  kind: "mcp",
  name: "Cloudgeni workspace signals",
  status: "active",
  statusReason: null,
  statusReasonCode: null,
  statusReasonDetail: null,
} as unknown as EventSourceRecord;

const notAnswering = {
  statusReason: "Cloudgeni workspace signals hasn't answered for over an hour",
  code: "not_answering",
  detail: null,
};
const forbidden = { statusReason: "Not allowed", code: "forbidden", detail: "Queue is private" };

describe("a source's status from its triggers", () => {
  test("every running trigger blocked for a source-wide reason reads as blocked", () => {
    expect(
      sourceStatusFromTriggers(source, { live: 2, blocked: [notAnswering, forbidden] }),
    ).toMatchObject({
      status: "blocked",
      statusReason: notAnswering.statusReason,
      statusReasonCode: "not_answering",
    });
  });

  test("a trigger still receiving, a settings refusal or nothing listening keeps it as stored", () => {
    expect(sourceStatusFromTriggers(source, { live: 2, blocked: [notAnswering] })).toBe(source);
    expect(sourceStatusFromTriggers(source, { live: 1, blocked: [forbidden] })).toBe(source);
    expect(sourceStatusFromTriggers(source, { live: 0, blocked: [] })).toBe(source);
    expect(sourceStatusFromTriggers(source, undefined)).toBe(source);
    const off = { ...source, status: "disabled" } as EventSourceRecord;
    expect(sourceStatusFromTriggers(off, { live: 1, blocked: [notAnswering] })).toBe(off);
  });
});

describe("checking a blocked stream again", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const wait = (failingForMs: number | null, code: string | null = "not_answering") =>
    blockedRetryAt(
      failingForMs === null ? null : new Date(now.getTime() - failingForMs),
      now,
      code,
    ).getTime() - now.getTime();

  test("while the app isn't answering, waits as long as it has been failing, from 15 minutes up to 6 hours", () => {
    expect(wait(null)).toBe(BLOCKED_RETRY_MIN_MS);
    expect(wait(60_000)).toBe(BLOCKED_RETRY_MIN_MS);
    expect(wait(2 * 60 * 60_000)).toBe(2 * 60 * 60_000);
    expect(wait(30 * 24 * 60 * 60_000)).toBe(BLOCKED_RETRY_MAX_MS);
  });

  test("a block a person fixes, such as reconnecting, is checked every 15 minutes", () => {
    for (const code of [
      "reconnect",
      "host_sign_in",
      "missing_permission",
      "connector_removed",
      null,
    ]) {
      expect(wait(2 * 60 * 60_000, code)).toBe(BLOCKED_RETRY_MIN_MS);
    }
  });
});
