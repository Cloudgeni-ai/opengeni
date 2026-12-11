import { describe, expect, test } from "bun:test";
import type { SessionTurn } from "@opengeni/sdk";
import { createOpenGeniText } from "../src/messages/runtime";
import { labelReasoningEffort } from "../src/model-policy";
import { queuedTurnPresentation } from "../src/queue-presentation-model";
import { languageName } from "../src/recordings-model";
import { displayedUserMessageText, isFileOnlyPlaceholderText } from "../src/timeline-model";
import { toolRowPresentation } from "../src/timeline-model";
import type { ToolCallItem } from "../src/timeline/types";

const english = createOpenGeniText();
const norwegian = createOpenGeniText({
  locale: "nb",
  messages: {
    "modelPolicy.effortLow": "Lav",
    "modelPolicy.effortHigh": "Høy",
    "hooks.useComposer.seeAttachedContext": "(se vedlagt kontekst)",
    "queuePresentationModel.attachments_one": "{count} vedlegg",
    "queuePresentationModel.attachments_other": "{count} vedlegg",
    "recordingsModel.language.nb": "Norsk bokmål",
    "timeline.toolPresentation.running": "Kjører …",
    "timeline.chip.exitCode": "avsluttet med {code}",
  },
});

describe("words the host's catalog gives", () => {
  test("every reasoning effort reads through the catalog", () => {
    expect(labelReasoningEffort(norwegian, "low")).toBe("Lav");
    expect(labelReasoningEffort(norwegian, "high")).toBe("Høy");
    for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      expect(labelReasoningEffort(english, effort)).toMatch(/^[A-Z]/);
    }
    expect(labelReasoningEffort(english, "xhigh")).toBe("Extra high");
  });

  test("a language without Intl.DisplayNames is named by the catalog", () => {
    const displayNames = Intl.DisplayNames;
    // Hermes, the phone's JavaScript engine, has none.
    (Intl as { DisplayNames?: unknown }).DisplayNames = undefined;
    try {
      expect(languageName("nb", "nb", norwegian)).toBe("Norsk bokmål");
      expect(languageName("nob", "nb", norwegian)).toBe("Norsk bokmål");
      expect(languageName("nb", "en")).toBe("Norwegian Bokmål");
      expect(languageName("xx-unknown", "nb", norwegian)).toBe("xx-unknown");
    } finally {
      (Intl as { DisplayNames?: unknown }).DisplayNames = displayNames;
    }
  });

  test("a running or failed command's words come from the catalog", () => {
    const command = (partial: Partial<ToolCallItem>): ToolCallItem =>
      ({
        kind: "tool-call",
        id: "c1",
        name: "exec_command",
        arguments: { cmd: "ls" },
        status: "complete",
        occurredAt: "2026-12-01T10:00:00.000Z",
        ...partial,
      }) as ToolCallItem;
    const running = toolRowPresentation(norwegian, command({ status: "running", output: "" }));
    expect(JSON.stringify(running.preview)).toContain("Kjører …");
    const failed = toolRowPresentation(
      norwegian,
      command({ output: "Process exited with code 2\nOutput:\nnope" }),
    );
    expect(failed.chip).toEqual({ tone: "bad", text: "avsluttet med 2" });
  });

  test("a call the runtime lost track of reads as an unknown outcome, not its raw note", () => {
    const row = toolRowPresentation(english, {
      kind: "tool-call",
      id: "t1",
      name: "create_item",
      arguments: {},
      status: "failed",
      output: {
        type: "text",
        text: "Tool execution was interrupted by a worker restart before its result was durably recorded.",
      },
      occurredAt: "2026-12-01T10:00:00.000Z",
    } as ToolCallItem);
    expect(row.chip?.text).toBe("outcome unknown");
    expect(JSON.stringify(row.preview)).not.toContain("Tool execution");
  });

  test("a failed tool lookup keeps the runtime's error out of a plain row", () => {
    const row = toolRowPresentation(
      english,
      {
        kind: "tool-call",
        id: "s1",
        name: "tool_search",
        arguments: { query: "skills" },
        status: "failed",
        output: "Tool execution was interrupted by a restart",
        occurredAt: "2026-12-01T10:00:00.000Z",
      } as ToolCallItem,
      { details: "plain" },
    );
    expect(row.preview).toBeUndefined();
  });
});

describe("a send with only attachments", () => {
  const file = { kind: "file" as const, fileId: "f1" };

  test("shows its attachments, not the stand-in text the agent receives", () => {
    expect(isFileOnlyPlaceholderText(norwegian, "(se vedlagt kontekst)")).toBe(true);
    expect(isFileOnlyPlaceholderText(norwegian, "(see attached context)")).toBe(true);
    expect(isFileOnlyPlaceholderText(norwegian, "Se vedlegget")).toBe(false);
    expect(
      displayedUserMessageText(norwegian, { text: "(se vedlagt kontekst)", resources: [file] }),
    ).toBe("");
    // Without an attachment to show, the words stay.
    expect(
      displayedUserMessageText(norwegian, { text: "(se vedlagt kontekst)", resources: [] }),
    ).toBe("(se vedlagt kontekst)");
  });

  test("reads as its attachments in the queue", () => {
    const turn = {
      id: "turn-1",
      prompt: "(se vedlagt kontekst)",
      resources: [file, { kind: "file", fileId: "f2" }],
      metadata: {},
    } as unknown as SessionTurn;
    const queued = queuedTurnPresentation(norwegian, turn);
    expect(queued.kind).toBe("prompt");
    // The count keeps to its word with a no-break space.
    expect(queued.text).toMatch(/^2\svedlegg$/u);
    expect(queuedTurnPresentation(english, { ...turn, prompt: "Look at these" })).toEqual({
      kind: "prompt",
      text: "Look at these",
    });
  });
});
