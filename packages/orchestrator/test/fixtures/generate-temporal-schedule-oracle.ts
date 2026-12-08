#!/usr/bin/env bun
/**
 * Regenerates `temporal-schedule-oracle.json`: what a real Temporal server
 * computes for the exact Schedule specs Opengeni creates for scheduled tasks.
 * The Postgres-native schedule calculator
 * (`packages/orchestrator/src/schedules/calculator.ts`) is tested against
 * this fixture by `packages/core/test/temporal-schedule-oracle.test.ts`.
 *
 * Usage, from the repository root after `bun install` (`@temporalio/client` is a
 * dependency of apps/api and apps/worker and resolves through the hoisted root
 * node_modules):
 *
 *   TEMPORAL_ADDRESS=127.0.0.1:7233 \
 *   TEMPORAL_CROSSCHECK_ADDRESSES=127.0.0.1:7234 \
 *   bun packages/orchestrator/test/fixtures/generate-temporal-schedule-oracle.ts
 *
 * - TEMPORAL_ADDRESS (required): the primary server, namespace `default`. Its
 *   results are the fixture's `matchingTimes`. Use the server version Opengeni
 *   runs (compose and helm: `temporalio/auto-setup:1.28`).
 * - TEMPORAL_CROSSCHECK_ADDRESSES (optional, comma separated): other servers
 *   whose matching times are compared with the primary. A case where they
 *   differ records the other server's times under `crossCheckDifferences`.
 *   For example `temporalio/temporal:1.7.1 server start-dev` (Temporal server
 *   1.31.0, the production version).
 * - TEMPORAL_ORACLE_OUTPUT (optional): output path; defaults to the fixture
 *   next to this script.
 * - TEMPORAL_ORACLE_SKIP_LIVE=1 (optional): skip the live samples (action
 *   workflow ids, describe shapes, next action times), which start real
 *   schedules and wait for them to fire.
 *
 * The case list is fixed and deterministic. Every matching-times case creates
 * a PAUSED schedule with Opengeni's options, asks the server for
 * ListScheduleMatchingTimes over the case window, and deletes the schedule.
 * The live samples create unpaused schedules on the task queue
 * `opengeni-temporal-oracle` (no worker needed), then delete the schedules and
 * terminate the workflows they started.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  type ScheduleDescription,
  type ScheduleOptions,
  type ScheduleSpec,
  type ScheduleUpdateOptions,
} from "@temporalio/client";
import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";

type OracleSpec = Exclude<ScheduledTaskScheduleSpec, { type: "manual" }>;
type OverlapPolicy = "skip" | "buffer_one" | "allow_all";

const NAMESPACE = "default";
const TASK_QUEUE = "opengeni-temporal-oracle";
const SCHEDULE_PREFIX = "opengeni-oracle";
const MAX_LIST_MATCHING_TIMES = 1000; // maxListMatchingTimesCount in the server

// ---------------------------------------------------------------------------
// Mirror of apps/api/src/index.ts (temporalScheduleSpec, temporalIntervalSpec,
// temporalScheduleOptions, temporalScheduleUpdateOptions, temporalOverlapPolicy).
// Keep in sync with that file.
// ---------------------------------------------------------------------------

const TEMPORAL_MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
] as const;

function temporalOverlapPolicy(policy: OverlapPolicy): ScheduleOverlapPolicy {
  if (policy === "skip") return ScheduleOverlapPolicy.SKIP;
  if (policy === "buffer_one") return ScheduleOverlapPolicy.BUFFER_ONE;
  return ScheduleOverlapPolicy.ALLOW_ALL;
}

function temporalScheduleSpec(schedule: OracleSpec): ScheduleSpec {
  if (schedule.type === "interval") {
    return {
      intervals: [temporalIntervalSpec(schedule)],
      ...(schedule.startAt ? { startAt: new Date(schedule.startAt) } : {}),
      ...(schedule.endAt ? { endAt: new Date(schedule.endAt) } : {}),
    };
  }
  if (schedule.type === "calendar") {
    return {
      calendars: [
        {
          hour: schedule.hour,
          minute: schedule.minute,
          second: 0,
          ...(schedule.daysOfWeek ? { dayOfWeek: schedule.daysOfWeek } : {}),
        },
      ],
      timezone: schedule.timeZone,
    };
  }
  const runAt = new Date(schedule.runAt);
  return {
    calendars: [
      {
        year: runAt.getUTCFullYear(),
        month: TEMPORAL_MONTHS[runAt.getUTCMonth()]!,
        dayOfMonth: runAt.getUTCDate(),
        hour: runAt.getUTCHours(),
        minute: runAt.getUTCMinutes(),
        second: runAt.getUTCSeconds(),
      },
    ],
    timezone: "UTC",
  };
}

function temporalIntervalSpec(
  schedule: Extract<OracleSpec, { type: "interval" }>,
): NonNullable<ScheduleSpec["intervals"]>[number] {
  const every = `${schedule.everySeconds}s` as `${number}s`;
  if (!schedule.startAt) return { every };
  const everyMilliseconds = BigInt(schedule.everySeconds) * 1_000n;
  const startMilliseconds = BigInt(new Date(schedule.startAt).getTime());
  const offsetMilliseconds =
    ((startMilliseconds % everyMilliseconds) + everyMilliseconds) % everyMilliseconds;
  return {
    every,
    ...(offsetMilliseconds === 0n ? {} : { offset: `${offsetMilliseconds}ms` as `${number}ms` }),
  };
}

function temporalScheduleOptions(
  scheduleId: string,
  schedule: OracleSpec,
  input: { paused: boolean; overlap: OverlapPolicy },
): ScheduleOptions {
  return {
    scheduleId,
    spec: temporalScheduleSpec(schedule),
    action: {
      type: "startWorkflow",
      workflowType: "scheduledTaskFireWorkflow",
      taskQueue: TASK_QUEUE,
      args: [
        {
          accountId: "00000000-0000-4000-8000-000000000001",
          workspaceId: "00000000-0000-4000-8000-000000000002",
          taskId: "00000000-0000-4000-8000-000000000003",
          triggerType: "scheduled",
        },
      ],
    },
    policies: {
      overlap: temporalOverlapPolicy(input.overlap),
      catchupWindow: "24h",
      pauseOnFailure: false,
    },
    state: {
      paused: input.paused,
      ...(schedule.type === "once" ? { remainingActions: 1 } : {}),
    },
    memo: {
      accountId: "00000000-0000-4000-8000-000000000001",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      scheduledTaskId: "00000000-0000-4000-8000-000000000003",
      name: `oracle ${scheduleId}`,
    },
  };
}

function temporalScheduleUpdateOptions(options: ScheduleOptions): ScheduleUpdateOptions {
  return {
    spec: options.spec,
    action: options.action,
    ...(options.policies ? { policies: options.policies } : {}),
    state: options.state ?? {},
  };
}

// ---------------------------------------------------------------------------
// Case list (deterministic).
// ---------------------------------------------------------------------------

interface OracleCase {
  id: string;
  description: string;
  spec: OracleSpec;
  window: { start: string; end: string };
}

const DAY_MS = 86_400_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function around(date: string, daysBefore: number, daysAfter: number) {
  const center = Date.parse(`${date}T12:00:00.000Z`);
  return { start: iso(center - daysBefore * DAY_MS), end: iso(center + daysAfter * DAY_MS) };
}

function windowOf(start: string, end: string) {
  return { start: iso(Date.parse(start)), end: iso(Date.parse(end)) };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

type DayOfWeek = NonNullable<Extract<OracleSpec, { type: "calendar" }>["daysOfWeek"]>[number];

function calendarCase(
  timeZone: string,
  hour: number,
  minute: number,
  window: { start: string; end: string },
  label: string,
  daysOfWeek?: DayOfWeek[],
): OracleCase {
  const days = daysOfWeek ? `-${daysOfWeek.map((d) => d.slice(0, 3).toLowerCase()).join("")}` : "";
  return {
    id: `calendar-${slug(timeZone)}-${pad2(hour)}${pad2(minute)}${days}-${slug(label)}`,
    description: `calendar ${pad2(hour)}:${pad2(minute)} ${timeZone}${
      daysOfWeek ? ` on ${daysOfWeek.join(",")}` : " daily"
    }, ${label}`,
    spec: {
      type: "calendar",
      timeZone,
      hour,
      minute,
      ...(daysOfWeek ? { daysOfWeek } : {}),
    },
    window,
  };
}

function intervalCase(
  id: string,
  description: string,
  spec: { everySeconds: number; startAt?: string; endAt?: string },
  window: { start: string; end: string },
): OracleCase {
  return { id: `interval-${id}`, description, spec: { type: "interval", ...spec }, window };
}

function onceCase(
  id: string,
  description: string,
  spec: { runAt: string; timeZone: string },
  window: { start: string; end: string },
): OracleCase {
  return { id: `once-${id}`, description, spec: { type: "once", ...spec }, window };
}

function buildCases(): OracleCase[] {
  const cases: OracleCase[] = [];

  // DST transitions in Europe/Oslo and America/New_York, 2026 and 2027.
  const transitions: Array<{ timeZone: string; date: string; label: string }> = [
    { timeZone: "Europe/Oslo", date: "2026-03-29", label: "spring forward 2026-03-29" },
    { timeZone: "Europe/Oslo", date: "2026-10-25", label: "fall back 2026-10-25" },
    { timeZone: "Europe/Oslo", date: "2027-03-28", label: "spring forward 2027-03-28" },
    { timeZone: "Europe/Oslo", date: "2027-10-31", label: "fall back 2027-10-31" },
    { timeZone: "America/New_York", date: "2026-03-08", label: "spring forward 2026-03-08" },
    { timeZone: "America/New_York", date: "2026-11-01", label: "fall back 2026-11-01" },
    { timeZone: "America/New_York", date: "2027-03-14", label: "spring forward 2027-03-14" },
    { timeZone: "America/New_York", date: "2027-11-07", label: "fall back 2027-11-07" },
  ];
  const dstTimes: Array<[number, number]> = [
    [1, 30],
    [2, 0],
    [2, 30],
    [2, 59],
    [3, 0],
  ];
  for (const t of transitions) {
    for (const [hour, minute] of dstTimes) {
      cases.push(calendarCase(t.timeZone, hour, minute, around(t.date, 3, 3), t.label));
    }
    cases.push(
      calendarCase(t.timeZone, 2, 30, around(t.date, 8, 8), t.label, ["SUNDAY"]),
      calendarCase(t.timeZone, 2, 30, around(t.date, 8, 8), t.label, ["MONDAY", "FRIDAY"]),
      calendarCase(t.timeZone, 1, 30, around(t.date, 8, 8), t.label, ["SATURDAY", "SUNDAY"]),
      calendarCase(t.timeZone, 3, 0, around(t.date, 8, 8), t.label, ["SUNDAY"]),
    );
  }

  // Long weekly windows across a transition.
  cases.push(
    calendarCase(
      "Europe/Oslo",
      9,
      0,
      windowOf("2026-09-01T00:00:00Z", "2026-10-31T00:00:00Z"),
      "60 days across fall back 2026",
      ["MONDAY"],
    ),
    calendarCase(
      "America/New_York",
      2,
      30,
      windowOf("2027-02-01T00:00:00Z", "2027-04-02T00:00:00Z"),
      "60 days across spring forward 2027",
      ["SUNDAY"],
    ),
    calendarCase(
      "UTC",
      12,
      0,
      windowOf("2026-12-01T00:00:00Z", "2027-01-30T00:00:00Z"),
      "60 days across new year",
      ["WEDNESDAY"],
    ),
  );

  // UTC and fixed-offset zones, day and month boundaries.
  cases.push(
    calendarCase("UTC", 9, 0, windowOf("2026-12-05T00:00:00Z", "2026-12-10T00:00:00Z"), "plain days"),
    calendarCase(
      "UTC",
      9,
      0,
      windowOf("2026-12-07T09:00:00Z", "2026-12-09T09:00:00Z"),
      "window start and end exactly on a match",
    ),
    calendarCase(
      "UTC",
      9,
      0,
      windowOf("2026-12-07T08:59:59.999Z", "2026-12-09T08:59:59.999Z"),
      "window boundaries 1 ms before a match",
    ),
    calendarCase(
      "UTC",
      9,
      0,
      windowOf("2026-12-07T09:00:00.001Z", "2026-12-09T09:00:00.001Z"),
      "window boundaries 1 ms after a match",
    ),
    calendarCase(
      "UTC",
      0,
      0,
      windowOf("2027-01-28T00:00:00Z", "2027-02-03T00:00:00Z"),
      "Jan 31 to Feb 2027",
    ),
    calendarCase(
      "UTC",
      23,
      59,
      windowOf("2027-01-28T00:00:00Z", "2027-02-03T00:00:00Z"),
      "Jan 31 to Feb 2027",
    ),
    calendarCase(
      "UTC",
      0,
      0,
      windowOf("2028-02-26T00:00:00Z", "2028-03-03T00:00:00Z"),
      "leap Feb 2028",
    ),
    calendarCase(
      "UTC",
      23,
      59,
      windowOf("2028-02-26T00:00:00Z", "2028-03-03T00:00:00Z"),
      "leap Feb 2028",
    ),
    calendarCase(
      "UTC",
      0,
      0,
      windowOf("2027-02-25T00:00:00Z", "2027-03-03T00:00:00Z"),
      "non-leap Feb 2027",
    ),
    calendarCase(
      "UTC",
      23,
      59,
      windowOf("2026-12-29T00:00:00Z", "2027-01-03T00:00:00Z"),
      "new year 2027",
    ),
    calendarCase(
      "Europe/Oslo",
      0,
      0,
      windowOf("2027-01-28T00:00:00Z", "2027-02-03T00:00:00Z"),
      "Jan 31 to Feb 2027",
    ),
    calendarCase(
      "Europe/Oslo",
      23,
      59,
      windowOf("2028-02-26T00:00:00Z", "2028-03-03T00:00:00Z"),
      "leap Feb 2028",
    ),
    calendarCase(
      "America/New_York",
      23,
      59,
      windowOf("2027-01-28T00:00:00Z", "2027-02-03T00:00:00Z"),
      "Jan 31 to Feb 2027",
    ),
    calendarCase(
      "America/New_York",
      0,
      0,
      windowOf("2028-02-26T00:00:00Z", "2028-03-03T00:00:00Z"),
      "leap Feb 2028",
    ),
    calendarCase("Asia/Kolkata", 9, 15, around("2026-12-07", 3, 3), "plain days"),
    calendarCase(
      "Asia/Kolkata",
      0,
      0,
      windowOf("2027-01-28T00:00:00Z", "2027-02-03T00:00:00Z"),
      "Jan 31 to Feb 2027",
    ),
    calendarCase(
      "Asia/Kolkata",
      23,
      59,
      windowOf("2028-02-26T00:00:00Z", "2028-03-03T00:00:00Z"),
      "leap Feb 2028",
    ),
    calendarCase(
      "Asia/Kolkata",
      5,
      30,
      windowOf("2026-12-29T00:00:00Z", "2027-01-03T00:00:00Z"),
      "new year 2027",
      ["FRIDAY"],
    ),
  );

  // Australia/Lord_Howe: 30-minute DST at 02:00 local.
  for (const t of [
    { date: "2026-04-05", label: "DST end 2026-04-05 (01:30-02:00 repeated)" },
    { date: "2026-10-04", label: "DST start 2026-10-04 (02:00-02:30 skipped)" },
    { date: "2027-04-04", label: "DST end 2027-04-04" },
    { date: "2027-10-03", label: "DST start 2027-10-03" },
  ]) {
    for (const [hour, minute] of [
      [1, 30],
      [1, 45],
      [2, 0],
      [2, 15],
      [2, 30],
    ] as Array<[number, number]>) {
      cases.push(calendarCase("Australia/Lord_Howe", hour, minute, around(t.date, 3, 3), t.label));
    }
  }

  // Pacific/Chatham: +12:45 standard, +13:45 DST, transitions at 02:45 / 03:45 local.
  for (const t of [
    { date: "2026-04-05", label: "DST end 2026-04-05 (02:45-03:45 repeated)" },
    { date: "2026-09-27", label: "DST start 2026-09-27 (02:45-03:45 skipped)" },
  ]) {
    for (const [hour, minute] of [
      [2, 45],
      [3, 0],
      [3, 15],
      [3, 45],
      [9, 0],
    ] as Array<[number, number]>) {
      cases.push(calendarCase("Pacific/Chatham", hour, minute, around(t.date, 3, 3), t.label));
    }
  }

  // Pacific/Apia: skipped 2011-12-30 entirely (dateline move); no DST since 2021.
  cases.push(
    calendarCase(
      "Pacific/Apia",
      12,
      0,
      windowOf("2011-12-26T00:00:00Z", "2012-01-03T00:00:00Z"),
      "dateline jump 2011-12-30 skipped",
    ),
    calendarCase(
      "Pacific/Apia",
      0,
      0,
      windowOf("2011-12-26T00:00:00Z", "2012-01-03T00:00:00Z"),
      "dateline jump 2011-12-30 skipped",
    ),
    calendarCase(
      "Pacific/Apia",
      9,
      0,
      windowOf("2011-12-26T00:00:00Z", "2012-01-10T00:00:00Z"),
      "dateline jump 2011-12-30 skipped",
      ["FRIDAY", "SATURDAY"],
    ),
    calendarCase("Pacific/Apia", 3, 30, around("2021-04-04", 3, 3), "former DST end 2021-04-04"),
    calendarCase("Pacific/Apia", 3, 30, around("2026-09-27", 3, 3), "no DST in 2026"),
  );

  // America/Sao_Paulo: DST at midnight until 2019, abolished since.
  cases.push(
    calendarCase(
      "America/Sao_Paulo",
      0,
      0,
      around("2018-11-04", 3, 3),
      "DST start at midnight 2018-11-04 (00:00-01:00 skipped)",
    ),
    calendarCase(
      "America/Sao_Paulo",
      0,
      30,
      around("2018-11-04", 3, 3),
      "DST start at midnight 2018-11-04 (00:00-01:00 skipped)",
    ),
    calendarCase(
      "America/Sao_Paulo",
      1,
      0,
      around("2018-11-04", 3, 3),
      "DST start at midnight 2018-11-04 (00:00-01:00 skipped)",
    ),
    calendarCase(
      "America/Sao_Paulo",
      0,
      0,
      around("2018-11-04", 8, 8),
      "DST start at midnight 2018-11-04",
      ["SUNDAY"],
    ),
    calendarCase(
      "America/Sao_Paulo",
      23,
      30,
      around("2019-02-16", 3, 3),
      "DST end 2019-02-17 00:00 -> 2019-02-16 23:00 (23:00-24:00 repeated)",
    ),
    calendarCase(
      "America/Sao_Paulo",
      0,
      0,
      around("2019-02-16", 3, 3),
      "DST end 2019-02-17 00:00 -> 2019-02-16 23:00",
    ),
    calendarCase(
      "America/Sao_Paulo",
      23,
      30,
      around("2019-02-16", 8, 8),
      "DST end 2019-02-17",
      ["SATURDAY"],
    ),
    calendarCase("America/Sao_Paulo", 0, 0, around("2026-11-01", 3, 3), "no DST in 2026"),
  );

  // Europe/Moscow: 2014-10-26 02:00 -> 01:00 (+04 -> +03), a permanent offset change.
  cases.push(
    calendarCase(
      "Europe/Moscow",
      1,
      30,
      around("2014-10-26", 3, 3),
      "offset change 2014-10-26 (01:00-02:00 repeated)",
    ),
    calendarCase("Europe/Moscow", 2, 0, around("2014-10-26", 3, 3), "offset change 2014-10-26"),
  );

  // Interval cases. Windows stay under the server's 1000-result cap.
  const day = "2026-12-07";
  cases.push(
    intervalCase(
      "60s-no-start",
      "every 60s, no startAt (epoch aligned)",
      { everySeconds: 60 },
      windowOf(`${day}T00:00:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "300s-no-start",
      "every 300s, no startAt",
      { everySeconds: 300 },
      windowOf(`${day}T00:00:00Z`, "2026-12-10T00:00:00Z"),
    ),
    intervalCase(
      "3600s-no-start",
      "every 3600s, no startAt",
      { everySeconds: 3600 },
      windowOf(`${day}T00:30:00Z`, "2026-12-14T00:30:00Z"),
    ),
    intervalCase(
      "86400s-no-start",
      "every 86400s, no startAt",
      { everySeconds: 86_400 },
      windowOf(`${day}T00:00:00Z`, "2027-01-06T00:00:00Z"),
    ),
    intervalCase(
      "7d-no-start",
      "every 7 days, no startAt (epoch aligned: Thursday 00:00 UTC)",
      { everySeconds: 604_800 },
      windowOf(`${day}T00:00:00Z`, "2027-04-06T00:00:00Z"),
    ),
    intervalCase(
      "90m-no-start",
      "every 90 minutes, no startAt",
      { everySeconds: 5400 },
      windowOf(`${day}T00:00:00Z`, "2026-12-14T00:00:00Z"),
    ),
    intervalCase(
      "45s-no-start",
      "every 45s, no startAt",
      { everySeconds: 45 },
      windowOf(`${day}T00:00:00Z`, `${day}T10:00:00Z`),
    ),
    intervalCase(
      "1s-no-start",
      "every 1s, no startAt, window with millisecond boundaries",
      { everySeconds: 1 },
      windowOf(`${day}T10:00:00.500Z`, `${day}T10:05:00.500Z`),
    ),
    intervalCase(
      "60s-start-750ms-window-before",
      "every 60s, startAt 10:00:00.750 (offset 750ms), window starts before startAt",
      { everySeconds: 60, startAt: `${day}T10:00:00.750Z` },
      windowOf(`${day}T09:58:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "60s-start-750ms-window-after",
      "every 60s, startAt 10:00:00.750, window starts after startAt",
      { everySeconds: 60, startAt: `${day}T10:00:00.750Z` },
      windowOf(`${day}T10:30:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "60s-start-750ms-window-at-start",
      "every 60s, startAt 10:00:00.750, window start exactly startAt",
      { everySeconds: 60, startAt: `${day}T10:00:00.750Z` },
      windowOf(`${day}T10:00:00.750Z`, `${day}T10:30:00Z`),
    ),
    intervalCase(
      "300s-start-17250ms",
      "every 300s, startAt 10:00:17.250 (offset 17.25s)",
      { everySeconds: 300, startAt: `${day}T10:00:17.250Z` },
      windowOf(`${day}T09:00:00Z`, "2026-12-09T09:00:00Z"),
    ),
    intervalCase(
      "45s-start-999ms",
      "every 45s, startAt 10:00:00.999",
      { everySeconds: 45, startAt: `${day}T10:00:00.999Z` },
      windowOf(`${day}T09:59:00Z`, `${day}T18:00:00Z`),
    ),
    intervalCase(
      "45s-start-1999ms",
      "every 45s, startAt 10:00:01.999 (offset not a multiple of 45s)",
      { everySeconds: 45, startAt: `${day}T10:00:01.999Z` },
      windowOf(`${day}T09:59:00Z`, `${day}T18:00:00Z`),
    ),
    intervalCase(
      "3600s-start-future",
      "every 3600s, startAt 2026-12-08T03:20:00Z after the window start",
      { everySeconds: 3600, startAt: "2026-12-08T03:20:00Z" },
      windowOf(`${day}T00:00:00Z`, "2026-12-11T00:00:00Z"),
    ),
    intervalCase(
      "3600s-start-future-ms",
      "every 3600s, startAt 2026-12-08T03:20:00.400Z after the window start",
      { everySeconds: 3600, startAt: "2026-12-08T03:20:00.400Z" },
      windowOf(`${day}T00:00:00Z`, "2026-12-11T00:00:00Z"),
    ),
    intervalCase(
      "3600s-start-on-window-start",
      "every 3600s, startAt exactly the window start",
      { everySeconds: 3600, startAt: `${day}T10:00:00Z` },
      windowOf(`${day}T10:00:00Z`, "2026-12-09T10:00:00Z"),
    ),
    intervalCase(
      "3600s-start-ms-on-window-start",
      "every 3600s, startAt with milliseconds exactly the window start",
      { everySeconds: 3600, startAt: `${day}T10:00:00.500Z` },
      windowOf(`${day}T10:00:00.500Z`, "2026-12-09T10:00:00.500Z"),
    ),
    intervalCase(
      "3600s-start-ms-window-inside-clamp",
      "every 3600s, startAt 10:00:00.500, window start 09:59:59.600 (inside the startAt-1s clamp)",
      { everySeconds: 3600, startAt: `${day}T10:00:00.500Z` },
      windowOf(`${day}T09:59:59.600Z`, "2026-12-08T10:00:00Z"),
    ),
    intervalCase(
      "86400s-start-0830",
      "every 86400s, startAt 2026-12-07T08:30:00Z",
      { everySeconds: 86_400, startAt: `${day}T08:30:00Z` },
      windowOf("2026-12-01T00:00:00Z", "2027-01-15T00:00:00Z"),
    ),
    intervalCase(
      "7d-start-monday",
      "every 7 days, startAt Monday 2026-12-07T09:00:00.123Z",
      { everySeconds: 604_800, startAt: `${day}T09:00:00.123Z` },
      windowOf("2026-11-01T00:00:00Z", "2027-03-01T00:00:00Z"),
    ),
    intervalCase(
      "90m-start",
      "every 90 minutes, startAt 2026-12-07T10:10:10Z",
      { everySeconds: 5400, startAt: `${day}T10:10:10Z` },
      windowOf(`${day}T00:00:00Z`, "2026-12-12T00:00:00Z"),
    ),
    intervalCase(
      "600s-end-on-boundary",
      "every 600s, endAt exactly on a match (12:00:00)",
      { everySeconds: 600, endAt: `${day}T12:00:00Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T14:00:00Z`),
    ),
    intervalCase(
      "600s-end-ms-after-boundary",
      "every 600s, endAt 12:00:00.400 (milliseconds after a match)",
      { everySeconds: 600, endAt: `${day}T12:00:00.400Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T14:00:00Z`),
    ),
    intervalCase(
      "600s-end-ms-before-boundary",
      "every 600s, endAt 11:59:59.999 (1 ms before a match)",
      { everySeconds: 600, endAt: `${day}T11:59:59.999Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T14:00:00Z`),
    ),
    intervalCase(
      "600s-start-end",
      "every 600s, startAt 10:05:00.250 and endAt 12:05:00.250",
      { everySeconds: 600, startAt: `${day}T10:05:00.250Z`, endAt: `${day}T12:05:00.250Z` },
      windowOf(`${day}T09:00:00Z`, `${day}T14:00:00Z`),
    ),
    intervalCase(
      "600s-start-end-window-inside",
      "every 600s, startAt/endAt outside a window strictly inside them",
      { everySeconds: 600, startAt: `${day}T08:00:00Z`, endAt: `${day}T16:00:00Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "60s-end-before-window",
      "every 60s, endAt before the window (no matches)",
      { everySeconds: 60, endAt: `${day}T09:00:00Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "60s-start-after-window",
      "every 60s, startAt after the window (no matches)",
      { everySeconds: 60, startAt: `${day}T13:00:00Z` },
      windowOf(`${day}T10:00:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "300s-start-past",
      "every 300s, startAt in the past with offset 123.456s",
      { everySeconds: 300, startAt: "2026-01-01T00:02:03.456Z" },
      windowOf(`${day}T00:00:00Z`, `${day}T12:00:00Z`),
    ),
    intervalCase(
      "30d-start",
      "every 30 days, startAt 2026-12-07T06:00:00Z",
      { everySeconds: 2_592_000, startAt: `${day}T06:00:00Z` },
      windowOf("2026-12-01T00:00:00Z", "2027-12-31T00:00:00Z"),
    ),
  );

  // Once cases (Temporal: one UTC calendar from runAt, seconds precision).
  cases.push(
    onceCase(
      "future-ms-utc",
      "once at 2027-01-15T08:30:45.500Z, timeZone UTC",
      { runAt: "2027-01-15T08:30:45.500Z", timeZone: "UTC" },
      windowOf("2027-01-14T00:00:00Z", "2027-01-17T00:00:00Z"),
    ),
    onceCase(
      "future-ms-oslo-offset",
      "once at 2027-01-15T09:30:45.500+01:00 with timeZone Europe/Oslo (Temporal uses UTC)",
      { runAt: "2027-01-15T09:30:45.500+01:00", timeZone: "Europe/Oslo" },
      windowOf("2027-01-14T00:00:00Z", "2027-01-17T00:00:00Z"),
    ),
    onceCase(
      "future-ny-dst-gap-local",
      "once at 2027-03-14T02:30:00-05:00 (nonexistent New York local time) with timeZone America/New_York",
      { runAt: "2027-03-14T02:30:00-05:00", timeZone: "America/New_York" },
      windowOf("2027-03-13T00:00:00Z", "2027-03-16T00:00:00Z"),
    ),
    onceCase(
      "window-start-on-runat",
      "once, window start exactly the run time (excluded)",
      { runAt: "2027-01-15T08:30:45Z", timeZone: "UTC" },
      windowOf("2027-01-15T08:30:45Z", "2027-01-17T00:00:00Z"),
    ),
    onceCase(
      "window-end-on-runat",
      "once, window end exactly the run time (included)",
      { runAt: "2027-01-15T08:30:45Z", timeZone: "UTC" },
      windowOf("2027-01-14T00:00:00Z", "2027-01-15T08:30:45Z"),
    ),
    onceCase(
      "window-start-inside-truncated-ms",
      "once at 08:30:45.500, window start 08:30:45.200 (after the truncated match)",
      { runAt: "2027-01-15T08:30:45.500Z", timeZone: "UTC" },
      windowOf("2027-01-15T08:30:45.200Z", "2027-01-17T00:00:00Z"),
    ),
    onceCase(
      "leap-day",
      "once at 2028-02-29T23:59:59.999Z",
      { runAt: "2028-02-29T23:59:59.999Z", timeZone: "UTC" },
      windowOf("2028-02-27T00:00:00Z", "2028-03-03T00:00:00Z"),
    ),
    onceCase(
      "outside-window",
      "once outside the window (no matches)",
      { runAt: "2027-06-01T00:00:00Z", timeZone: "UTC" },
      windowOf("2027-01-14T00:00:00Z", "2027-01-17T00:00:00Z"),
    ),
  );

  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate oracle case id ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

interface Server {
  address: string;
  connection: Connection;
  client: Client;
  serverVersion: string;
}

function timestampMs(ts: { seconds?: unknown; nanos?: number | null } | null | undefined): number {
  if (!ts) throw new Error("missing timestamp");
  const seconds = Number(String(ts.seconds ?? 0));
  return seconds * 1000 + Math.floor((ts.nanos ?? 0) / 1_000_000);
}

function msTimestamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return { seconds, nanos: (ms - seconds * 1000) * 1_000_000 };
}

function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (v && typeof v === "object" && "low" in v && "high" in v && "unsigned" in v) {
        return String(v);
      }
      return v;
    }),
  );
}

function describeView(description: ScheduleDescription): unknown {
  const { raw: _raw, ...rest } = description as ScheduleDescription & { raw?: unknown };
  return plain(rest);
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function retry<T>(label: string, work: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      await sleep(250 * (attempt + 1));
    }
  }
  throw new Error(`${label}: ${String(lastError)}`);
}

async function deleteIfExists(server: Server, scheduleId: string) {
  try {
    await server.client.schedule.getHandle(scheduleId).delete();
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
  }
}

async function connect(address: string): Promise<Server> {
  const connection = await Connection.connect({ address });
  const client = new Client({ connection, namespace: NAMESPACE });
  const info = await connection.workflowService.getSystemInfo({});
  return { address, connection, client, serverVersion: info.serverVersion ?? "unknown" };
}

async function matchingTimes(server: Server, c: OracleCase) {
  const scheduleId = `${SCHEDULE_PREFIX}-${c.id}`;
  await deleteIfExists(server, scheduleId);
  const handle = await server.client.schedule.create(
    temporalScheduleOptions(scheduleId, c.spec, { paused: true, overlap: "skip" }),
  );
  try {
    const response = await retry(`listScheduleMatchingTimes ${c.id}`, () =>
      server.connection.workflowService.listScheduleMatchingTimes({
        namespace: NAMESPACE,
        scheduleId,
        startTime: msTimestamp(Date.parse(c.window.start)),
        endTime: msTimestamp(Date.parse(c.window.end)),
      }),
    );
    const times = (response.startTime ?? []).map((ts) => iso(timestampMs(ts)));
    const description = await handle.describe();
    return {
      times,
      hitResultCap: times.length >= MAX_LIST_MATCHING_TIMES,
      describedSpec: plain(description.spec),
    };
  } finally {
    await handle.delete();
  }
}

async function inBatches<T, R>(items: T[], size: number, work: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  }
  return out;
}

async function terminateStarted(server: Server, workflowIds: Iterable<string>) {
  for (const workflowId of new Set(workflowIds)) {
    try {
      await server.client.workflow.getHandle(workflowId).terminate("temporal oracle cleanup");
    } catch {
      // Already closed or never started.
    }
  }
}

function recentActionRows(scheduleId: string, description: ScheduleDescription) {
  return description.info.recentActions.map((action) => ({
    scheduleId,
    scheduledAt: action.scheduledAt.toISOString(),
    takenAt: action.takenAt.toISOString(),
    workflowId: action.action.workflow.workflowId,
  }));
}

// Unpaused schedules whose next actions lie in the future: what
// describe().info.nextActionTimes reports right after creation.
function nextActionSpecs(): Array<{ id: string; spec: OracleSpec }> {
  return [
    {
      id: "calendar-oslo-0230",
      spec: { type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 30 },
    },
    {
      id: "calendar-ny-0900-mon-fri",
      spec: {
        type: "calendar",
        timeZone: "America/New_York",
        hour: 9,
        minute: 0,
        daysOfWeek: ["MONDAY", "FRIDAY"],
      },
    },
    {
      id: "interval-86400-start-2027",
      spec: { type: "interval", everySeconds: 86_400, startAt: "2027-01-01T06:00:00.250Z" },
    },
    {
      id: "interval-7d-no-start",
      spec: { type: "interval", everySeconds: 604_800 },
    },
    {
      id: "interval-3600-start-end-2027",
      spec: {
        type: "interval",
        everySeconds: 3600,
        startAt: "2027-02-01T00:30:00Z",
        endAt: "2027-02-01T04:30:00Z",
      },
    },
    {
      id: "once-2027",
      spec: { type: "once", runAt: "2027-01-15T08:30:45.500Z", timeZone: "UTC" },
    },
  ];
}

async function nextActionSamples(server: Server) {
  const out = [];
  for (const sample of nextActionSpecs()) {
    const scheduleId = `${SCHEDULE_PREFIX}-next-${sample.id}`;
    await deleteIfExists(server, scheduleId);
    const handle = await server.client.schedule.create(
      temporalScheduleOptions(scheduleId, sample.spec, { paused: false, overlap: "skip" }),
    );
    try {
      const description = await retry(`describe ${scheduleId}`, () => handle.describe());
      out.push({
        id: sample.id,
        spec: sample.spec,
        createdAt: description.info.createdAt.toISOString(),
        remainingActions: description.state.remainingActions ?? null,
        nextActionTimes: description.info.nextActionTimes.map((d) => d.toISOString()),
      });
    } finally {
      await handle.delete();
    }
  }
  return out;
}

async function actionWorkflowIdSamples(server: Server) {
  const now = Date.now();
  // Every 7s with a 750 ms phase, anchored a little in the future.
  const anchor = Math.ceil(now / 7000) * 7000 + 7000 + 750;
  const configs: Array<{ id: string; overlap: OverlapPolicy; spec: OracleSpec }> = [
    { id: "skip-5s", overlap: "skip", spec: { type: "interval", everySeconds: 5 } },
    { id: "allow-all-5s", overlap: "allow_all", spec: { type: "interval", everySeconds: 5 } },
    { id: "buffer-one-5s", overlap: "buffer_one", spec: { type: "interval", everySeconds: 5 } },
    {
      id: "allow-all-7s-start-750ms",
      overlap: "allow_all",
      spec: { type: "interval", everySeconds: 7, startAt: iso(anchor) },
    },
  ];
  const handles = [];
  for (const config of configs) {
    const scheduleId = `${SCHEDULE_PREFIX}-action-${config.id}`;
    await deleteIfExists(server, scheduleId);
    handles.push({
      config,
      scheduleId,
      handle: await server.client.schedule.create(
        temporalScheduleOptions(scheduleId, config.spec, {
          paused: false,
          overlap: config.overlap,
        }),
      ),
    });
  }
  await sleep(24_000);
  const samples = [];
  const schedules = [];
  const started: string[] = [];
  for (const { config, scheduleId, handle } of handles) {
    const description = await handle.describe();
    await handle.delete();
    const rows = recentActionRows(scheduleId, description);
    started.push(...rows.map((row) => row.workflowId));
    samples.push(...rows.map((row) => ({ ...row, overlap: config.overlap })));
    schedules.push({
      scheduleId,
      overlap: config.overlap,
      spec: config.spec,
      temporalSpec: plain(temporalScheduleSpec(config.spec)),
      numActionsTaken: description.info.numActionsTaken,
      numActionsSkippedOverlap: description.info.numActionsSkippedOverlap,
      runningActions: plain(description.info.runningActions),
      recentActions: plain(description.info.recentActions),
    });
  }
  await terminateStarted(server, started);
  return { samples, schedules };
}

async function describeSamples(server: Server) {
  const scheduleId = `${SCHEDULE_PREFIX}-describe-calendar`;
  await deleteIfExists(server, scheduleId);
  const created: OracleSpec = { type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 30 };
  const updated: OracleSpec = {
    type: "calendar",
    timeZone: "America/New_York",
    hour: 9,
    minute: 15,
    daysOfWeek: ["MONDAY", "FRIDAY"],
  };
  const steps: Array<{ step: string; at: string; description: unknown }> = [];
  const handle = await server.client.schedule.create(
    temporalScheduleOptions(scheduleId, created, { paused: false, overlap: "skip" }),
  );
  try {
    const record = async (step: string) => {
      await sleep(1500);
      const description = await retry(`describe ${scheduleId}`, () => handle.describe());
      steps.push({ step, at: new Date().toISOString(), description: describeView(description) });
    };
    await record("afterCreate");
    await handle.update(() =>
      temporalScheduleUpdateOptions(
        temporalScheduleOptions(scheduleId, updated, { paused: false, overlap: "buffer_one" }),
      ),
    );
    await record("afterFullUpdate");
    await handle.pause("oracle pause note");
    await record("afterPause");
    await handle.unpause("oracle unpause note");
    await record("afterUnpause");
    await handle.update(() =>
      temporalScheduleUpdateOptions(
        temporalScheduleOptions(scheduleId, updated, { paused: true, overlap: "buffer_one" }),
      ),
    );
    await record("afterFullUpdateWithPausedTrue");
  } finally {
    await handle.delete();
  }
  return { scheduleId, createdSpec: created, updatedSpec: updated, steps };
}

function sdkVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(require.resolve("@temporalio/client/package.json"), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------

async function main() {
  const primaryAddress = process.env.TEMPORAL_ADDRESS;
  if (!primaryAddress) throw new Error("set TEMPORAL_ADDRESS (namespace default)");
  const crossAddresses = (process.env.TEMPORAL_CROSSCHECK_ADDRESSES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const output =
    process.env.TEMPORAL_ORACLE_OUTPUT ??
    join(dirname(import.meta.path), "temporal-schedule-oracle.json");
  const skipLive = process.env.TEMPORAL_ORACLE_SKIP_LIVE === "1";

  const primary = await connect(primaryAddress);
  const others = await Promise.all(crossAddresses.map(connect));
  const cases = buildCases();
  const crossLabel =
    others.map((s) => `${s.address} (server ${s.serverVersion})`).join(", ") || "none";
  console.log(
    `primary ${primary.address} (server ${primary.serverVersion}); cross-check ${crossLabel}; ${cases.length} cases`,
  );

  const results = await inBatches(cases, 8, async (c) => {
    const mine = await matchingTimes(primary, c);
    const crossCheckDifferences: Array<{ serverVersion: string; matchingTimes: string[] }> = [];
    for (const other of others) {
      const theirs = await matchingTimes(other, c);
      if (JSON.stringify(theirs.times) !== JSON.stringify(mine.times)) {
        crossCheckDifferences.push({
          serverVersion: other.serverVersion,
          matchingTimes: theirs.times,
        });
      }
    }
    return {
      id: c.id,
      description: c.description,
      spec: c.spec,
      temporalSpec: plain(temporalScheduleSpec(c.spec)),
      describedSpec: mine.describedSpec,
      window: c.window,
      matchingTimes: mine.times,
      ...(mine.hitResultCap ? { hitResultCap: true } : {}),
      ...(crossCheckDifferences.length > 0 ? { crossCheckDifferences } : {}),
    };
  });
  for (const r of results) {
    const differs = "crossCheckDifferences" in r ? " DIFFERS" : "";
    console.log(`${r.id}: ${r.matchingTimes.length}${differs}`);
  }

  let liveSamples = {};
  if (!skipLive) {
    const nextActions = await nextActionSamples(primary);
    const actions = await actionWorkflowIdSamples(primary);
    const describes = await describeSamples(primary);
    const crossCheckLiveSamples = [];
    for (const other of others) {
      crossCheckLiveSamples.push({
        serverVersion: other.serverVersion,
        nextActionSamples: await nextActionSamples(other),
        actionWorkflowIdSamples: (await actionWorkflowIdSamples(other)).samples,
      });
    }
    liveSamples = {
      nextActionSamples: nextActions,
      actionWorkflowIdSamples: actions.samples,
      actionWorkflowIdSchedules: actions.schedules,
      describeSamples: describes,
      crossCheckLiveSamples,
    };
  }

  const fixture = {
    description:
      "What a real Temporal server computes for the Schedule specs Opengeni creates for scheduled tasks. Regenerate with packages/orchestrator/test/fixtures/generate-temporal-schedule-oracle.ts.",
    generatedAt: new Date().toISOString(),
    temporalClientSdkVersion: sdkVersion(),
    namespace: NAMESPACE,
    primaryServer: { serverVersion: primary.serverVersion },
    crossCheckServers: others.map((s) => ({ serverVersion: s.serverVersion })),
    semantics: {
      listScheduleMatchingTimes:
        "Iterates t = GetNextTime(t) starting from the window start: every returned time t satisfies start < t <= end (start exclusive, end inclusive). GetNextTime first clamps its input to max(input, spec.startAt - 1s), works on whole UTC seconds (input truncated with Unix()), and stops past spec.endAt (t > endAt). At most 1000 times are returned; every case window here stays below that cap.",
      actionWorkflowId:
        "workflowId = `${action workflowId}-${nominal time UTC truncated to whole seconds, RFC3339 with Z}`; the TS SDK default action workflowId is `${scheduleId}-workflow`. The server appends the timestamp for every overlap policy (AlwaysAppendTimestamp defaults to true).",
    },
    cases: results,
    ...liveSamples,
  };

  writeFileSync(output, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${output}`);
  await Promise.all([primary, ...others].map((s) => s.connection.close()));
}

await main();
