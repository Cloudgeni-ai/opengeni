import { describe, expect, test } from "bun:test";
import type { MachineInputMember } from "../src/timeline/types";
import {
  agentMemberText,
  agentMemberTitle,
  automationRunLine,
  isAutomationRunBatch,
  cleanMachineInputSummary,
  machineInputBatchLabel,
  machineInputMemberLabel,
  machineInputSummaryIsUseful,
} from "../src/components/machine-input-display";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

function member(
  kind: MachineInputMember["kind"],
  summary = "",
  id: string = kind,
): MachineInputMember {
  return {
    id,
    kind,
    classification: "info",
    sourceId: "src",
    summary,
  };
}

describe("machineInputBatchLabel", () => {
  test("names automation runs as automations, whatever started them", () => {
    // A run can start from a schedule, an event or a manual run, so the label never says "scheduled".
    expect(machineInputBatchLabel(englishText, [member("scheduled_occurrence")])).toBe(
      "Automation run",
    );
    expect(
      machineInputBatchLabel(englishText, [
        member("scheduled_occurrence", "", "a"),
        member("scheduled_occurrence", "", "b"),
      ]),
    ).toBe("2\u00a0automation runs");
  });

  test("counts result receipts without claiming their agents finished", () => {
    expect(
      machineInputBatchLabel(englishText, [
        member("child_terminal_result", "", "a"),
        member("child_terminal_result", "", "b"),
        member("child_terminal_result", "", "c"),
      ]),
    ).toBe("3\u00a0agent results received");
  });

  test("labels child lifecycle notices", () => {
    expect(machineInputBatchLabel(englishText, [member("child_requires_action")])).toBe(
      "Agent needs input",
    );
    expect(
      machineInputBatchLabel(englishText, [
        member("child_requires_action", "", "a"),
        member("child_requires_action", "", "b"),
      ]),
    ).toBe("2\u00a0agents need input");
    expect(machineInputBatchLabel(englishText, [member("child_requires_action_resolved")])).toBe(
      "Agent unblocked",
    );
    expect(machineInputBatchLabel(englishText, [member("child_paused")])).toBe("Agent paused");
    expect(machineInputBatchLabel(englishText, [member("child_waiting_capacity")])).toBe(
      "Agent waiting for capacity",
    );
    expect(machineInputBatchLabel(englishText, [member("child_progress")])).toBe("Agent progress");
    expect(
      machineInputBatchLabel(englishText, [
        member("child_requires_action", "", "a"),
        member("child_progress", "", "b"),
      ]),
    ).toBe("2\u00a0updates · Agent needs input, Agent progress");
  });

  test("keeps a short mixed-kind label", () => {
    expect(
      machineInputBatchLabel(englishText, [
        member("agent_message", "", "a"),
        member("child_terminal_result", "", "b"),
      ]),
    ).toBe("2\u00a0updates · Agent update, Agent result received");
  });

  test("single member uses the typed meta label", () => {
    expect(machineInputBatchLabel(englishText, [member("goal_continuation")])).toBe(
      "Goal continued",
    );
  });

  test("names a single known agent source", () => {
    const agent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const titleFor = (id: string) => (id === agent ? "Release audit" : null);
    const from = (kind: MachineInputMember["kind"], id: string) => ({
      ...member(kind, "", id),
      sourceId: agent,
    });
    expect(machineInputBatchLabel(englishText, [from("agent_message", "a")], titleFor)).toBe(
      "Update from Release audit",
    );
    expect(
      machineInputBatchLabel(englishText, [from("child_requires_action", "a")], titleFor),
    ).toBe("Release audit needs input");
    // A result only means the agent went idle: never "finished".
    expect(
      machineInputBatchLabel(englishText, [from("child_terminal_result", "a")], titleFor),
    ).toBe("Result from Release audit");
    expect(
      machineInputBatchLabel(
        englishText,
        [from("agent_message", "a"), from("child_progress", "b")],
        titleFor,
      ),
    ).toBe("2\u00a0updates from Release audit");
    // Other kinds of update follow the named agent part.
    expect(
      machineInputBatchLabel(
        englishText,
        [from("agent_message", "a"), member("background_command_result", "", "b")],
        titleFor,
      ),
    ).toBe("Update from Release audit · Command result received");
    // Unknown senders keep the generic labels.
    expect(machineInputBatchLabel(englishText, [member("agent_message")], titleFor)).toBe(
      "Agent update",
    );
    expect(
      machineInputBatchLabel(
        englishText,
        [from("agent_message", "a"), member("agent_message", "", "b")],
        titleFor,
      ),
    ).toBe("2\u00a0agent updates");
  });

  test("names two senders, then counts", () => {
    const ids = [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ];
    const names = ["Audit", "Flake", "Docs"];
    const titleFor = (id: string) => names[ids.indexOf(id)] ?? null;
    const from = (index: number) => ({
      ...member("child_progress", "", `m-${index}`),
      sourceId: ids[index]!,
    });
    expect(
      machineInputBatchLabel(
        englishText,
        [from(0), from(1), member("session_wait_timeout", "", "w")],
        titleFor,
      ),
    ).toBe("2\u00a0updates from Audit and Flake · Wait ended");
    expect(machineInputBatchLabel(englishText, [from(0), from(1), from(2)], titleFor)).toBe(
      "3\u00a0updates from 3\u00a0agents",
    );
  });
});

describe("a decision card nobody answered in time", () => {
  const card = (title: string, pick: string, id = "c") =>
    member(
      "session_wait_timeout",
      `Nobody answered your decision card ${JSON.stringify(title)} (key "box") by 2026-01-05 15:00 UTC, so it closed with what you said you would go on with: ${pick}. Carry on with that. If they change it later, you get a message from them.`,
      id,
    );

  test("the chat says what happened, not what its agent was told", () => {
    const one = card('Which "box"?', "The small box. It is enough");
    expect(machineInputBatchLabel(englishText, [one])).toBe("Nobody answered in time");
    expect(machineInputMemberLabel(englishText, one)).toBe("Nobody answered in time");
    expect(cleanMachineInputSummary(one.summary)).toBe(
      'Which "box"? · The small box. It is enough',
    );
    expect(machineInputBatchLabel(englishText, [one, card("When?", "Tonight", "d")])).toBe(
      "Nobody answered in time",
    );
  });

  test("any other wait that ran out reads as before", () => {
    const wait = member("session_wait_timeout", "The wait ended.", "w");
    expect(machineInputMemberLabel(englishText, wait)).toBe("Wait ended");
    expect(machineInputBatchLabel(englishText, [wait, card("When?", "Tonight")])).toBe(
      "2\u00a0waits ended",
    );
  });
});

describe("an email that waited for the person", () => {
  const email = (summary: string, id = "e") => member("session_wait_timeout", summary, id);
  const approved = email(
    "The person approved the email that was waiting. Opengeni sends it; don't send it yourself.",
  );

  test("the chat says what became of it, without what its agent was told", () => {
    expect(machineInputBatchLabel(englishText, [approved])).toBe("Email approved");
    expect(cleanMachineInputSummary(approved.summary)).toBe(
      "The person approved the email that was waiting.",
    );
    const sent = email(
      "The approved email was sent with the person's changes. detail has what was sent; build on that version.",
      "s",
    );
    expect(machineInputMemberLabel(englishText, sent)).toBe("Email sent");
    expect(machineInputBatchLabel(englishText, [approved, sent])).toBe(
      "Email approved · Email sent",
    );
    expect(machineInputMemberLabel(englishText, email("The approved email was not sent."))).toBe(
      "Email not sent",
    );
    expect(machineInputBatchLabel(englishText, [member("agent_message"), sent])).toEndWith(
      " · Agent update, Email sent",
    );
  });
});

describe("agent member presentation", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  test("titles fall back to the generic labels without a name", () => {
    expect(agentMemberTitle(englishText, member("agent_message"), null).text).toBe("Agent update");
    expect(agentMemberTitle(englishText, member("agent_steer_instruction"), "Manager").text).toBe(
      "Direction from Manager",
    );
    expect(
      agentMemberTitle(
        englishText,
        { kind: "child_terminal_result", classification: "failure", summary: "" },
        "Audit",
      ).text,
    ).toBe("Audit failed");
  });

  test("a worker that can't start doesn't ask for anything", () => {
    const blocked = member(
      "child_requires_action",
      `Worker ${id} can't start: it needs a person's approval to use a personal machine. No result comes until then.`,
    );
    expect(agentMemberTitle(englishText, blocked, "Audit").text).toBe("Audit can't start");
    expect(agentMemberTitle(englishText, blocked, null).text).toBe("Agent can't start");
    expect(machineInputBatchLabel(englishText, [blocked])).toBe("Agent can't start");
    expect(agentMemberText(englishText, blocked).preview).toBe(
      "It needs a person's approval to use a personal machine. No result comes until then.",
    );
  });

  test("drops the model-facing worker framing", () => {
    expect(
      agentMemberText(englishText, member("child_progress", `Worker ${id} progress: Tests green.`)),
    ).toEqual({ preview: "Tests green.", body: "Tests green." });
    expect(
      agentMemberText(
        englishText,
        member(
          "child_requires_action",
          `Worker ${id} is blocked and needs input (turn ${id}). It asked: Raise the timeout?.`,
        ),
      ).preview,
    ).toBe("Raise the timeout?");
    // An agent's own message is shown verbatim.
    expect(
      agentMemberText(englishText, member("agent_message", "listRuns() returns a page")).preview,
    ).toBe("listRuns() returns a page");
    expect(
      agentMemberText(englishText, member("child_paused", `Worker ${id} was paused by a human.`))
        .preview,
    ).toBe("Paused by a human");
    expect(
      agentMemberText(
        englishText,
        member(
          "child_terminal_result",
          [
            `A worker session you spawned has COMPLETED its goal. Worker session id: ${id}.`,
            "Worker goal: Ship the audit",
            "Completion evidence: 3 breaking changes documented",
          ].join("\n"),
        ),
      ),
    ).toEqual({
      preview: "3 breaking changes documented",
      body: "Goal: Ship the audit\nEvidence: 3 breaking changes documented",
    });
  });
});

describe("cleanMachineInputSummary", () => {
  test("strips worker session UUIDs and protocol tags", () => {
    expect(
      cleanMachineInputSummary(
        "[CHILD] A worker session you spawned has finished its work and gone idle. Worker session id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ),
    ).toBe("A worker session you spawned has finished its work and gone idle.");
  });
});

describe("machineInputSummaryIsUseful", () => {
  test("rejects generic child-finished boilerplate", () => {
    expect(
      machineInputSummaryIsUseful(
        englishText,
        "child_terminal_result",
        "A worker session you spawned has finished its work and gone idle.",
      ),
    ).toBe(false);
  });

  test("keeps a concrete agent update summary", () => {
    expect(
      machineInputSummaryIsUseful(englishText, "agent_message", "Cache verification completed."),
    ).toBe(true);
  });
});

describe("automationRunLine", () => {
  const run = (
    name: string,
    eventSummaries: string[] = [],
    eventCount = eventSummaries.length,
  ) => ({
    ...member("scheduled_occurrence", "Continue this conversation when a task is assigned."),
    automation: { name, eventSummaries, eventCount },
  });

  test("says what happened, never the instructions", () => {
    const line = automationRunLine(englishText, [
      run("Task assigned to you", ["Replace the gutter"]),
    ]);
    expect(line).toBe("Task assigned to you: Replace the gutter");
    expect(line).not.toContain("Continue this conversation");
  });

  test("counts the events it does not name", () => {
    expect(
      automationRunLine(englishText, [run("Task assigned to you", ["Replace the gutter"], 3)]),
    ).toBe("Task assigned to you: Replace the gutter and 2\u00a0more");
  });

  test("a scheduled run is its name", () => {
    expect(automationRunLine(englishText, [run("Weekly summary")])).toBe("Weekly summary");
  });

  test("falls back to a plain default for runs recorded before their name was", () => {
    const legacy = member("scheduled_occurrence", "Continue this conversation when …");
    expect(automationRunLine(englishText, [legacy])).toBe("Automation run");
    expect(automationRunLine(englishText, [legacy, { ...legacy, id: "b" }])).toBe(
      "2\u00a0automation runs",
    );
    expect(automationRunLine(englishText, [run("A"), run("B")])).toBe("2\u00a0automation runs");
  });

  test("only batches of automation runs read as one", () => {
    expect(isAutomationRunBatch([run("A")])).toBe(true);
    expect(isAutomationRunBatch([run("A"), member("agent_message", "hi")])).toBe(false);
    expect(isAutomationRunBatch([])).toBe(false);
  });
});
