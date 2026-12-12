import { describe, expect, test } from "bun:test";
import type { EventCondition } from "@opengeni/contracts";
import {
  eventSourceShapes,
  eventTriggerShapeProblem,
  workspaceEventShapes,
} from "../src/domain/event-triggers";

function problem(
  kind: Parameters<typeof eventSourceShapes>[0],
  eventTypes: string[],
  conditions: EventCondition[],
) {
  return eventTriggerShapeProblem({ eventTypes, conditions }, eventSourceShapes(kind), "Source");
}

describe("trigger conditions that could never match", () => {
  test("a field that is true or false takes true or false, not their text", () => {
    const ready = ["recording.transcript.ready"];
    expect(
      problem("workspace", ready, [
        { field: "data.purpose", op: "equals", value: "meeting" },
        { field: "data.recordedByYou", op: "equals", value: "true" },
      ]),
    ).toEqual({
      condition: 1,
      message:
        'data.recordedByYou is true or false, so "true" never matches it. Pass true or false without quotes.',
    });
    expect(
      problem("workspace", ready, [
        { field: "data.purpose", op: "equals", value: "meeting" },
        { field: "data.recordedByYou", op: "equals", value: true },
      ]),
    ).toBeNull();
    expect(
      problem(
        "github",
        ["pull_request.opened"],
        [{ field: "data.pull_request.draft", op: "equals", value: "false" }],
      )?.message,
    ).toStartWith("data.pull_request.draft is true or false");
    expect(
      problem(
        "github",
        ["pull_request.opened"],
        [{ field: "data.pull_request.draft", op: "equals", value: false }],
      ),
    ).toBeNull();
  });

  test("a field none of the trigger's event types carry is refused, with the fields they do carry", () => {
    const refused = problem(
      "workspace",
      ["recording.transcript.ready"],
      [{ field: "data.recordedBy", op: "exists" }],
    );
    expect(refused?.condition).toBe(0);
    expect(refused?.message).toStartWith(
      'data.recordedBy is not a field of "recording.transcript.ready" events. Their fields: data.title,',
    );
    expect(refused?.message).toContain("data.recordedByYou");
    // Every recording event may carry what the database writes for any of them.
    expect(
      problem(
        "workspace",
        ["recording.transcript.ready"],
        [
          { field: "data.segmentCount", op: "exists" },
          { field: "data.state", op: "equals", value: "ready" },
        ],
      ),
    ).toBeNull();
    // A field only some of the named types carry narrows the trigger to them.
    expect(
      problem(
        "workspace",
        ["turn.completed", "turn.failed"],
        [{ field: "data.error.code", op: "equals", value: "timeout" }],
      ),
    ).toBeNull();
    expect(
      problem(
        "workspace",
        ["turn.completed", "turn.cancelled"],
        [{ field: "data.error.code", op: "exists" }],
      )?.message,
    ).toStartWith("data.error.code is not a field of any of the trigger's event types.");
  });

  test("an event type the workspace never sends is refused", () => {
    expect(problem("workspace", ["recording.transcript_ready"], [])).toEqual({
      condition: null,
      message: 'Source doesn\'t offer "recording.transcript_ready" events',
    });
    expect(problem("workspace", ["recording.*"], [])).toBeNull();
    expect(problem("workspace", ["session.status.changed"], [])?.condition).toBeNull();
  });

  test("lists match with contains, objects through their fields, text with text", () => {
    const approvals = ["session.requiresAction"];
    expect(
      problem("workspace", approvals, [{ field: "data.tools", op: "equals", value: "send_email" }])
        ?.message,
    ).toBe(
      "data.tools is a list, so equals never matches it. Use contains to match one of its entries.",
    );
    expect(
      problem("workspace", approvals, [
        { field: "data.tools", op: "contains", value: "send_email" },
      ]),
    ).toBeNull();
    expect(
      problem(
        "workspace",
        ["turn.failed"],
        [{ field: "data.error", op: "equals", value: "timeout" }],
      )?.message,
    ).toBe(
      "data.error is an object of more fields, so equals never matches it. Match one of its fields, such as data.error.code.",
    );
    // An app record's data is the app's own: any field inside it may be there.
    expect(
      problem(
        "workspace",
        ["app.record.added"],
        [{ field: "data.record.customer.name", op: "equals", value: "Acme" }],
      ),
    ).toBeNull();
    expect(
      problem(
        "workspace",
        ["recording.finished"],
        [{ field: "data.title", op: "contains", value: 5 }],
      )?.message,
    ).toBe(
      "data.title is text, so contains 5 never matches it. Pass the text to look for in quotes.",
    );
    expect(
      problem(
        "workspace",
        ["recording.finished"],
        [{ field: "data.title", op: "in", value: [true] }],
      )?.message,
    ).toBe("data.title is text, so true never matches it.");
    // A number and its text match either way.
    expect(
      problem(
        "github",
        ["pull_request.opened"],
        [{ field: "data.pull_request.number", op: "in", value: ["42", 43] }],
      ),
    ).toBeNull();
  });

  test("what a source doesn't describe is taken as it comes", () => {
    // A GitHub event carries more than its catalog names, and other types than it lists.
    expect(
      problem(
        "github",
        ["pull_request.opened"],
        [{ field: "data.pull_request.requested_teams", op: "exists" }],
      ),
    ).toBeNull();
    expect(
      problem("github", ["*"], [{ field: "data.pull_request.draft", op: "equals", value: "true" }]),
    ).toBeNull();
    expect(problem("github", ["deployment.created"], [])).toBeNull();
    expect(
      problem("webhook", ["order.paid"], [{ field: "data.paid", op: "equals", value: "true" }]),
    ).toBeNull();
    // Every event's own fields are text.
    expect(
      problem("webhook", ["order.paid"], [{ field: "subject", op: "equals", value: true }])
        ?.message,
    ).toBe("subject is text, so true never matches it.");
  });

  test("every field the workspace catalog names has a kind", () => {
    for (const [type, shape] of workspaceEventShapes().types) {
      for (const field of shape.listed) {
        expect({ type, field, kind: shape.kinds.has(field) }).toEqual({ type, field, kind: true });
      }
    }
  });
});
