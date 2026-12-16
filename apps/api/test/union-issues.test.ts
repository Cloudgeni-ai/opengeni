import { expect, test } from "bun:test";
import * as z from "zod/v4";
import { CreateScheduledTaskRequest } from "@opengeni/contracts";
import { requestValidationError } from "../src/http/request-body";
import { withSharedUnionIssues } from "../src/http/union-issues";

// A failed union used to be reported as a bare "Invalid input". An issue every
// alternative shares is now reported itself, with its full path.

const reported = (issues: readonly z.core.$ZodIssue[]) =>
  withSharedUnionIssues(issues).map(({ code, path, message }) => ({ code, path, message }));

test("an issue every alternative shares replaces the union issue, with its full path", () => {
  const schema = z.object({
    task: z.union([
      z.object({ kind: z.literal("a").optional(), hour: z.number().max(23) }),
      z.object({ hour: z.number().max(23), prompt: z.string() }).transform((value) => value),
    ]),
  });
  const result = schema.safeParse({ task: { hour: 25, prompt: "Hi" } });
  expect(result.success).toBe(false);
  expect(reported(result.error!.issues)).toEqual([
    { code: "too_big", path: ["task", "hour"], message: "Too big: expected number to be <=23" },
  ]);
});

test("a union whose alternatives disagree stays as it was", () => {
  const schema = z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]);
  const result = schema.safeParse({});
  expect(result.success).toBe(false);
  expect(withSharedUnionIssues(result.error!.issues)).toEqual(result.error!.issues);
  const plain = z.object({ a: z.string() }).safeParse({});
  expect(withSharedUnionIssues(plain.error!.issues)).toEqual(plain.error!.issues);
});

test("an existing-chat create names the wrong field instead of 'Invalid input'", () => {
  const result = CreateScheduledTaskRequest.safeParse({
    name: "Nudge",
    schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 25, minute: 0 },
    prompt: "Check the invoices",
    targetSessionId: crypto.randomUUID(),
  });
  expect(result.success).toBe(false);
  const error = requestValidationError(result.error!, "body", {
    message: "invalid scheduled task request",
  });
  const issues = error.details?.issues as Array<{ path: string }>;
  expect(issues.map((issue) => issue.path)).toEqual(["schedule.hour"]);
});
