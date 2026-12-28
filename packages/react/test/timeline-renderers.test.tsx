import { setStartupDetails } from "../src/timeline/startup-preference";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EMPTY_FINAL_REPLY_NOTICE, type SessionEvent } from "@opengeni/sdk";
import { act } from "react";
import { registerDom, renderComponent, flush, actRun } from "./render-hook";
import { OpenGeniLinkProvider } from "../src/components/open-geni-links";
import { formatAllowanceDate } from "../src/usage/allowance-copy";
import type {
  AuthNeededItem,
  MemoryItem,
  ToolCallItem,
  SandboxItem,
  StartupPhaseItem,
  ToolRegistry,
  TimelineItem,
} from "../src/timeline";
import { createOpenGeniText, OpenGeniMessagesProvider } from "../src/messages/runtime";

const englishText = createOpenGeniText();

/* ----------------------------------------------------------------------------
   Renderer integration tests for Issue-2 (multi-file apply_patch count) and
   Issue-3 (exec failure NUL-storage vs generic failure distinction).

   These render real `ActivityDisclosure` trees via happy-dom so the assertions
   touch actual DOM text — the only reliable way to confirm the renderer emits
   the right words given the dispatch logic lives in JSX.
   -------------------------------------------------------------------------- */

registerDom({ clock: "virtual" });

// The timeline's lazy rows load with real I/O, but this file runs on the
// virtual clock, where Date.now(), performance.now() and even Bun.nanoseconds()
// advance with every flush. A wait for a row is therefore a budget of flush
// steps, which a loaded runner can spend in a few real milliseconds before a
// cold import finishes. Load the modules once up front so no render waits on I/O.
beforeAll(async () => {
  await Promise.all([
    import("../src/timeline/fleet-decision-row"),
    import("../src/timeline/platform-activity-row"),
    import("../src/components/timeline-annotation-selection"),
    import("../src/components/timeline-annotation-markers"),
  ]);
});

// Radix chooses its layout-effect implementation at import time. Load the real
// renderers only after the DOM exists so close/open assertions test browser
// behavior, not the server no-op that leaves initially open content mounted.
const { defaultToolRegistry, ActivityRail, TimelineComputeLabelProvider } =
  await import("../src/timeline");
const { MessageTimeline } = await import("../src");
const { TimelineRow } = await import("../src/components/message-timeline/row");

test("chat rows use the authored Skill title and only preview provider reasoning in English", async () => {
  const reasoning = "Checking the document";
  const skillTitle = "Dokumentgjennomgang";
  const events = [
    timelineEvent("user.message", { text: "Review the document" }),
    timelineEvent("agent.reasoning.delta", { text: `**${reasoning}**` }),
    timelineEvent("agent.toolCall.created", {
      id: "read-guide",
      name: "skill_read",
      arguments: { skill: "document-review" },
    }),
    timelineEvent("agent.toolCall.output", {
      id: "read-guide",
      output: {
        files: [
          { path: "notes.md", content: "# Reference only" },
          {
            path: "SKILL.md",
            content: `---\nname: document-review\ndescription: Review a document.\n---\n# ${skillTitle}`,
          },
        ],
      },
    }),
  ];
  const render = (locale?: string) => (
    <OpenGeniMessagesProvider
      locale={locale}
      messages={
        locale === "nb"
          ? {
              "timeline.platformActivityRow.thought": "Tenkte",
              "timeline.toolStep.readGuide.done": "Leste en veiledning",
            }
          : undefined
      }
    >
      <MessageTimeline events={events} status="running" />
    </OpenGeniMessagesProvider>
  );
  const view = await renderComponent(render("nb"));
  try {
    await flush();
    expect(view.container.textContent).toContain("Leste en veiledning");
    expect(view.container.textContent).toContain(skillTitle);
    expect(view.container.textContent).not.toContain("Document review");
    expect(view.container.textContent).not.toContain("Reference only");
    const thought = [...view.container.querySelectorAll<HTMLElement>('[role="button"]')].find(
      (node) => node.textContent?.includes("Tenkte"),
    );
    expect(thought?.textContent?.trim()).toBe("Tenkte");
    expect(view.container.textContent).not.toContain(reasoning);
    await act(async () => thought!.click());
    await flush();
    expect(view.container.textContent).toContain(reasoning);
    await act(async () => thought!.click());
    for (const locale of ["en-GB", undefined]) {
      await view.rerender(render(locale));
      await flush();
      expect(view.container.querySelector(".og-reasoning-preview")?.textContent).toBe(reasoning);
    }
  } finally {
    await view.unmount();
  }
});

test("assistant links render and copy with clean destinations and bare labels", async () => {
  const r = await renderComponent(
    <MessageTimeline
      events={[
        timelineEvent("agent.message.completed", {
          phase: "final_answer",
          text: "[Guide](https://example.com/guide?page=2&amp;utm_campaign=launch#steps)\n\nhttps://example.com/page?utm_medium=search",
        }),
      ]}
    />,
  );
  try {
    await flush();
    expect(
      [...r.container.querySelectorAll('a[href^="https://example.com/"]')].map((link) => [
        link.getAttribute("href"),
        link.textContent,
      ]),
    ).toEqual([
      ["https://example.com/guide?page=2#steps", "Guide"],
      ["https://example.com/page", "https://example.com/page"],
    ]);
    const copy = r.container.querySelector<HTMLButtonElement>('button[aria-label="Copy message"]');
    expect(copy).not.toBeNull();
    await act(async () => copy!.click());
    expect(await navigator.clipboard.readText()).toBe(
      "[Guide](https://example.com/guide?page=2#steps)\n\nhttps://example.com/page",
    );
  } finally {
    await r.unmount();
  }
});

test("account-qualified native and Codemode calls render persisted labels after replay", async () => {
  for (const origin of ["native", "codemode"]) {
    const name = "a".repeat(64);
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("agent.toolCall.created", {
            id: `call-${origin}`,
            name,
            origin,
            arguments: {},
            display: {
              toolName: "search_documents",
              title: "Search documents",
              accountLabel: "Documents — Workspace: Team inbox",
            },
          }),
          timelineEvent("agent.toolCall.output", { id: `call-${origin}`, output: "done" }),
        ]}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Search documents");
    expect(r.container.textContent).not.toContain("Workspace: Team inbox");
    expect(r.container.textContent).not.toContain(name);
    await r.unmount();
  }
});

test("connector tool rows show the connector's logo and a short label", async () => {
  const name = "b".repeat(64);
  const events = [
    timelineEvent("agent.toolCall.created", {
      id: "call-logo",
      name,
      arguments: {},
      display: {
        toolName: "list_issues",
        connector: "Issues",
        providerDomain: "issues.example.test",
      },
    }),
    timelineEvent("agent.toolCall.output", { id: "call-logo", output: "done" }),
  ];
  const withLogo = await renderComponent(
    <MessageTimeline
      events={events}
      resolveProviderLogo={(domain) =>
        domain === "issues.example.test" ? "https://logos.example.test/issues.svg" : null
      }
    />,
  );
  await flush();
  const logo = withLogo.container.querySelector<HTMLImageElement>("img[data-og-connector-logo]");
  expect(logo?.getAttribute("src")).toBe("https://logos.example.test/issues.svg");
  expect(withLogo.container.textContent).toContain("List issues");
  expect(withLogo.container.textContent).not.toContain("Issues —");
  await withLogo.unmount();

  // Without a logo the row keeps its ordinary icon; nothing is drawn in its place.
  const withoutLogo = await renderComponent(<MessageTimeline events={events} />);
  await flush();
  expect(withoutLogo.container.querySelector("img[data-og-connector-logo]")).toBeNull();
  expect(withoutLogo.container.querySelector("svg")).not.toBeNull();
  expect(withoutLogo.container.textContent).toContain("List issues");
  await withoutLogo.unmount();
});

let timelineSequence = 0;

test("repeated empty final renders its notice without a failure label", async () => {
  const rendered = await renderComponent(
    <MessageTimeline
      events={[timelineEvent("turn.completed", { output: "", emptyFinalReply: true })]}
      status="idle"
    />,
  );
  await flush();
  expect(rendered.container.textContent).toContain(EMPTY_FINAL_REPLY_NOTICE);
  expect(rendered.container.textContent).not.toContain("Turn failed");
  await rendered.unmount();
});

function timelineEvent(
  type: string,
  payload: unknown,
  turnId: string | null = "turn-1",
): SessionEvent {
  timelineSequence += 1;
  return {
    id: `timeline-evt-${timelineSequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence: timelineSequence,
    type,
    payload,
    occurredAt: new Date(1718000000000 + timelineSequence * 1000).toISOString(),
    turnId,
  };
}

async function fleetDecisionDisclosure(container: HTMLElement): Promise<HTMLElement> {
  // Virtual time (see the preload above): 500 flush steps, not five real seconds.
  for (let step = 0; step < 500; step += 1) {
    const disclosure = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"][aria-expanded]'),
    ).find((candidate) => candidate.textContent?.includes("Fleet policy shadow"));
    if (disclosure) return disclosure;
    await flush(10);
  }

  throw new Error("Fleet policy shadow disclosure did not render within 500 flush steps");
}

describe("allowance refusal rendering", () => {
  test.each(["workspace", "member"] as const)(
    "renders one %s remedy from paired usage and completed events",
    async (scope) => {
      const refusal = {
        code: "allowance_exhausted",
        scope,
        ...(scope === "member" ? { subjectId: "user:member" } : {}),
        resetsAt: "2026-10-01T02:30:00+02:00",
        message: "Private wrapper says buy credits",
      };
      const r = await renderComponent(
        <MessageTimeline
          events={[
            timelineEvent("usage.exhausted", refusal),
            timelineEvent("turn.completed", { ...refusal, segmentLimit: "budget_exhausted" }),
          ]}
        />,
      );
      await flush();
      const text = r.container.textContent ?? "";
      expect(text).toContain(
        scope === "workspace"
          ? "An organization admin can raise the workspace budget."
          : "A workspace admin can raise this limit.",
      );
      expect(text).toContain(`Resets ${formatAllowanceDate(englishText, refusal.resetsAt)}.`);
      expect(r.container.querySelectorAll("[data-og-allowance-exhausted]")).toHaveLength(1);
      expect(r.container.querySelector("[data-og-allowance-exhausted]")?.getAttribute("role")).toBe(
        "status",
      );
      expect(text).not.toMatch(/buy credits|subscription|private wrapper|API key/i);
      await r.unmount();
    },
  );

  test("hosts reword or replace the row and keep the typed refusal", async () => {
    const refusal = {
      code: "allowance_exhausted",
      scope: "member",
      subjectId: "user:member",
      resetsAt: null,
      message: "ignored",
    };
    const reworded = await renderComponent(
      <MessageTimeline
        events={[timelineEvent("usage.exhausted", refusal)]}
        allowanceExhaustedLabels={{
          memberLimitReachedTitle: "You're out of usage for this plan",
          memberRemedy: "Ask your team admin for more.",
          noReset: "Buy a top-up to keep going.",
        }}
      />,
    );
    await flush();
    const text = reworded.container.textContent ?? "";
    expect(text).toContain("You're out of usage for this plan");
    expect(text).toContain("Ask your team admin for more. Buy a top-up to keep going.");
    await reworded.unmount();

    const seen: unknown[] = [];
    const replaced = await renderComponent(
      <MessageTimeline
        events={[timelineEvent("usage.exhausted", { ...refusal, scope: "workspace" })]}
        renderAllowanceExhausted={(typed, { defaultRow }) => {
          seen.push(typed);
          return typed.scope === "workspace" ? (
            <p data-testid="custom">Your team has used this month's plan. Upgrade?</p>
          ) : (
            defaultRow
          );
        }}
      />,
    );
    await flush();
    expect(replaced.container.textContent).toContain("Upgrade?");
    expect(replaced.container.querySelectorAll("[data-og-allowance-exhausted]")).toHaveLength(0);
    expect(seen[0]).toMatchObject({ code: "allowance_exhausted", scope: "workspace" });
    await replaced.unmount();
  });
});

describe("context compaction rendering", () => {
  test("labels before and after values as estimated history tokens", async () => {
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("session.context.compacted", {
            trigger: "auto",
            estimatedTokensBefore: 59_471,
            estimatedTokensAfter: 2_858,
          }),
        ]}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain(
      "Conversation history compacted · ~59,471\u00a0→ ~2,858\u00a0estimated history tokens",
    );
    await r.unmount();
  });

  test("rebuilding a Codex chat for another model reads as one short note", async () => {
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.message", { text: "Now write the backfill script." }),
          timelineEvent("session.context.compaction.started", {
            trigger: "auto",
            implementation: "portable_model_switch",
          }),
          timelineEvent("session.context.compacted", {
            trigger: "auto",
            implementation: "portable_model_switch",
            estimatedTokensBefore: 59_471,
            estimatedTokensAfter: 2_858,
          }),
          timelineEvent("turn.started", {}),
          timelineEvent("agent.message.completed", { text: "Here is the script." }),
          timelineEvent("turn.completed", { output: "Here is the script." }),
        ]}
      />,
    );
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Earlier messages summarized for the new model");
    // One note only: no compaction headline and no "compacted" turn facet.
    expect(text).not.toMatch(/compacted/i);
    expect(text).not.toContain("estimated history tokens");
    expect(text).not.toContain("Auto");
    await r.unmount();
  });

  test("a provider-rejected compaction stays short and keeps diagnostics behind Details", async () => {
    const recorded =
      "compaction summarization failed: 400 Missing required parameter: 'input[116].status'.";
    const r = await renderComponent(
      <MessageTimeline
        turnSummary={{ rolling: true }}
        events={[
          timelineEvent("user.message", { text: "Continue" }, null),
          timelineEvent("turn.started", {}),
          timelineEvent("turn.startup.phase.started", { phase: "model_preparation" }),
          timelineEvent("session.context.compaction.started", { trigger: "auto" }),
          timelineEvent("session.context.compaction.skipped", {
            trigger: "auto",
            reason: "summarization_failed",
            providerRejection: {
              httpStatus: 400,
              type: "invalid_request_error",
              code: "missing_required_parameter",
              param: "input[116].status",
              requestId: "req_7f3a",
            },
          }),
          timelineEvent("turn.startup.phase.failed", {
            phase: "model_preparation",
            durationMs: 4_000,
            expectedTransition: false,
          }),
          timelineEvent("turn.failed", {
            error: recorded,
            code: "context_compaction_failed",
            retryable: false,
            recovery: "user_message",
            compacted: false,
          }),
        ]}
        status="failed"
      />,
    );
    try {
      await flush();
      const status = Array.from(r.container.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (element) => element.textContent?.includes("Couldn’t compact conversation history"),
      );
      expect(status?.textContent).toContain("Couldn’t compact conversation history · Auto");
      expect(status?.textContent).toContain(
        "Chat history is unchanged. If your next message fails too, start a new session.",
      );
      // One failure, one Details control: no separate notice repeats it.
      expect(
        Array.from(r.container.querySelectorAll("button, summary")).filter(
          (control) => control.textContent?.trim() === "Details",
        ),
      ).toHaveLength(1);
      // No raw provider text or identifiers in the visible summary.
      const panel = r.container.querySelector<HTMLElement>("[data-og-compaction-details]");
      expect(panel?.hidden).toBe(true);
      expect(status?.textContent).not.toContain("input[116].status");
      expect(status?.textContent).not.toContain("HTTP 400");
      // The turn chip names the outcome; the recorded text is only a hover title.
      const reason = Array.from(r.container.querySelectorAll<HTMLElement>("[title]")).find(
        (element) => element.title === recorded,
      );
      expect(reason?.textContent).toContain("Couldn’t compact conversation history");
      expect(r.container.textContent).not.toContain("Missing required parameter");

      const toggle = Array.from(status?.querySelectorAll("button") ?? []).find(
        (button) => button.textContent === "Details",
      );
      expect(toggle?.getAttribute("aria-expanded")).toBe("false");
      expect(toggle?.getAttribute("aria-controls")).toBe(panel?.id ?? "missing");
      await act(async () => toggle?.click());
      await flush();
      expect(toggle?.getAttribute("aria-expanded")).toBe("true");
      expect(panel?.hidden).toBe(false);
      expect(panel?.textContent).toContain(
        "HTTP 400 · invalid_request_error · missing_required_parameter",
      );
      expect(panel?.textContent).toContain("input[116].status");
      expect(panel?.textContent).toContain("req_7f3a");
      expect(panel?.textContent).toContain("rejects this request the same way");
    } finally {
      await r.unmount();
    }
  });

  test("a checkpoint that trimmed history reads as a recovery, with the provider's reason behind Details", async () => {
    const r = await renderComponent(
      <MessageTimeline
        turnSummary={{ rolling: true }}
        events={[
          timelineEvent("user.message", { text: "Continue" }, null),
          timelineEvent("session.context.compaction.started", { trigger: "auto" }),
          timelineEvent("session.context.compacted", {
            trigger: "auto",
            implementation: "deterministic_trim",
            estimatedTokensBefore: 240_000,
            estimatedTokensAfter: 9_000,
            fallback: {
              reason: "provider_rejected",
              providerRejection: {
                httpStatus: 400,
                type: "invalid_request_error",
                code: null,
                param: null,
                requestId: "req_trim",
              },
              providerMessage: "max_tokens exceeds the limit",
            },
          }),
        ]}
      />,
    );
    try {
      await flush();
      const status = Array.from(r.container.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (element) => element.textContent?.includes("Older messages trimmed"),
      );
      expect(status?.textContent).toContain("Older messages trimmed · Auto");
      expect(status?.textContent).toContain(
        "The model couldn’t summarize them. Chat history above is unchanged.",
      );
      expect(status?.textContent).not.toContain("Couldn’t compact");
      expect(status?.className).not.toContain("status-failed");
      const panel = r.container.querySelector<HTMLElement>("[data-og-compaction-details]");
      expect(panel?.hidden).toBe(true);
      expect(status?.textContent).not.toContain("max_tokens exceeds the limit");
      const toggle = Array.from(status?.querySelectorAll("button") ?? []).find(
        (button) => button.textContent === "Details",
      );
      await act(async () => toggle?.click());
      await flush();
      expect(panel?.hidden).toBe(false);
      expect(panel?.textContent).toContain("HTTP 400 · invalid_request_error");
      expect(panel?.textContent).toContain("req_trim");
      expect(panel?.textContent).toContain("max_tokens exceeds the limit");
      expect(panel?.textContent).not.toContain("rejects this request the same way");
    } finally {
      await r.unmount();
    }
  });

  test("a compaction cut short by worker shutdown reads as interrupted, not failed", async () => {
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.message", { text: "Continue" }, null),
          timelineEvent("turn.started", {}),
          timelineEvent("session.context.compaction.started", {
            trigger: "proactive",
            implementation: "responses_compaction_v2",
            estimatedTokensBefore: 291_549,
          }),
          timelineEvent("session.context.compaction.skipped", { reason: "interrupted" }),
          timelineEvent("turn.recovery.requested", { reason: "worker_shutdown" }),
        ]}
        status="recovering"
      />,
    );
    try {
      await flush();
      const status = Array.from(r.container.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (element) => element.textContent?.includes("Compaction interrupted"),
      );
      expect(status?.textContent).toContain("Compaction interrupted · Auto");
      expect(status?.textContent).toContain(
        "It will retry if still needed. Chat history is unchanged.",
      );
      expect(status?.className).not.toContain("og-status-failed");
      expect(r.container.textContent).not.toContain("Couldn’t compact conversation history");
      expect(r.container.querySelector("[data-og-compaction-details]")).toBeNull();
    } finally {
      await r.unmount();
    }
  });
});

describe("structured human-input history", () => {
  test("an answered question keeps its link clickable and wrapped inside the card", async () => {
    timelineSequence = 0;
    const url = `https://example.com/oauth/authorize?client_id=${"x".repeat(120)}&scope=a+b`;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("session.humanInput.requested", {
            request: {
              id: "request-link",
              questions: [
                {
                  id: "code",
                  kind: "text",
                  label: "Sign-in code",
                  prompt: `Open this link and approve: ${url}. Then paste the code.`,
                  options: [],
                },
              ],
            },
          }),
          timelineEvent("user.humanInputResponse", {
            requestId: "request-link",
            response: { outcome: "answered", answers: [{ questionId: "code", values: ["ok"] }] },
          }),
          timelineEvent("turn.completed", {}),
        ]}
      />,
    );
    await flush();
    try {
      const history = r.container.querySelector('[data-human-input-history="request-link"]');
      const anchor = history?.querySelector<HTMLAnchorElement>(`a[href="${url}"]`);
      expect(anchor).not.toBeNull();
      expect(anchor?.getAttribute("target")).toBe("_blank");
      expect(anchor?.parentElement?.className).toContain("[overflow-wrap:anywhere]");
      expect(history?.textContent).toContain(`${url}. Then paste the code.`);
    } finally {
      await r.unmount();
    }
  });

  test("an answered question renders its Markdown prompt like a chat reply", async () => {
    timelineSequence = 0;
    const fileId = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
    const r = await renderComponent(
      <MessageTimeline
        resolveLink={(target) =>
          target.kind === "file" ? { href: `/files/${target.fileId}` } : null
        }
        events={[
          timelineEvent("session.humanInput.requested", {
            request: {
              id: "request-markdown",
              questions: [
                {
                  id: "dish",
                  kind: "text",
                  prompt: `Is the **soup** in [the cookbook](artifact:${fileId}) or \`notes.md\`? [x](javascript:alert(1))`,
                  options: [],
                },
              ],
            },
          }),
          timelineEvent("user.humanInputResponse", {
            requestId: "request-markdown",
            response: { outcome: "answered", answers: [{ questionId: "dish", values: ["ok"] }] },
          }),
          timelineEvent("turn.completed", {}),
        ]}
      />,
    );
    await flush();
    try {
      const history = r.container.querySelector('[data-human-input-history="request-markdown"]');
      expect(history?.querySelector("strong")?.textContent).toBe("soup");
      expect(history?.querySelector("code")?.textContent).toBe("notes.md");
      const anchors = [...(history?.querySelectorAll<HTMLAnchorElement>("a") ?? [])];
      expect(anchors.map((anchor) => [anchor.textContent, anchor.getAttribute("href")])).toEqual([
        ["the cookbook", `/files/${fileId}`],
      ]);
      expect(history?.textContent).not.toContain("](");
      expect(history?.textContent).not.toContain("**");
    } finally {
      await r.unmount();
    }
  });

  test("keeps an answered request visible outside the collapsed steps", async () => {
    timelineSequence = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("agent.toolCall.created", {
            id: "human-input-call",
            name: "request_human_input",
            arguments: {
              questions: [{ id: "environment", kind: "single_select", prompt: "Where?" }],
            },
          }),
          timelineEvent("session.humanInput.requested", {
            request: {
              id: "request-1",
              toolCallId: "human-input-call",
              questions: [
                {
                  id: "environment",
                  kind: "single_select",
                  label: "Environment",
                  prompt: "Where?",
                  options: [{ id: "staging", label: "Staging" }],
                },
                {
                  id: "verification",
                  kind: "text",
                  label: "Verification",
                  prompt: "What should be checked?",
                  options: [],
                },
              ],
            },
          }),
          timelineEvent("user.humanInputResponse", {
            requestId: "request-1",
            response: {
              outcome: "answered",
              answers: [
                {
                  questionId: "environment",
                  values: [],
                  other: "Customer sandbox eu-42",
                },
                {
                  questionId: "verification",
                  values: ["Run migration smoke tests before handoff."],
                },
              ],
            },
          }),
          timelineEvent("agent.toolCall.output", {
            id: "human-input-call",
            output: JSON.stringify({ requestId: "request-1", outcome: "answered" }),
          }),
          timelineEvent("turn.completed", {}),
        ]}
      />,
    );
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Agent asked");
    expect(text).toContain("Answered");
    expect(text).not.toContain("You answered");
    expect(text).toContain("Environment");
    expect(text).toContain("Customer sandbox eu-42");
    expect(text).toContain("Verification");
    expect(text).toContain("Run migration smoke tests before handoff.");
    expect(text.match(/1\.\s*Environment/g)).toHaveLength(2);
    expect(text.match(/2\.\s*Verification/g)).toHaveLength(2);
    const steps = turnSummaryTrigger(r.container);
    expect(steps).toBeNull();
    expect(r.container.querySelector('[data-human-input-history="request-1"]')).not.toBeNull();
    await r.unmount();
  });

  // A sub-session whose question was answered by its parent agent (or a
  // person): the real readable turn the app renders.
  function subSessionQuestionEvents(respondedByKind?: string, outcome = "answered") {
    const questions = [
      {
        id: "base",
        kind: "single_select",
        label: "Target branch",
        prompt: "The fix also applies to the release branch. Where should it land?",
        options: [
          { id: "main", label: "main only" },
          { id: "both", label: "main and release/2026.10" },
        ],
      },
    ];
    return [
      timelineEvent("user.message", { text: "Review PR #4418 and land the fix." }, null),
      timelineEvent("turn.started", {}),
      timelineEvent("agent.message.completed", {
        messageId: "m1",
        text: "The fix is correct. Which branches should it land on?",
      }),
      timelineEvent("agent.toolCall.created", {
        id: "ask-1",
        name: "request_human_input",
        arguments: { questions },
      }),
      timelineEvent("session.humanInput.requested", {
        request: { id: "review-base", toolCallId: "ask-1", questions },
      }),
      timelineEvent("user.humanInputResponse", {
        requestId: "review-base",
        ...(respondedByKind ? { respondedByKind } : {}),
        response:
          outcome === "answered"
            ? { outcome, answers: [{ questionId: "base", values: ["both"] }] }
            : { outcome },
      }),
      timelineEvent("agent.toolCall.output", {
        id: "ask-1",
        output: JSON.stringify({ requestId: "review-base", outcome }),
      }),
      timelineEvent("agent.message.completed", {
        messageId: "m2",
        text: "Landing it on main and release/2026.10.",
      }),
      timelineEvent("turn.completed", {}),
    ];
  }

  test("folds a question the parent agent answered into the turn's work, off the person's side", async () => {
    timelineSequence = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={subSessionQuestionEvents("agent_attempt")}
        turnSummary={{ rolling: true }}
      />,
    );
    await flush();
    try {
      // Collapsed: only the conversation and the "Worked for" row.
      expect(r.container.querySelector("[data-human-input-history]")).toBeNull();
      const text = r.container.textContent ?? "";
      expect(text).not.toContain("Agent answered");
      expect(text).not.toContain("Answered");
      expect(text).not.toContain("Agent asked");
      expect(text).toContain("Landing it on main and release/2026.10.");

      const work = turnSummaryTrigger(r.container);
      expect(work).not.toBeNull();
      await act(async () => work!.click());
      await flush();

      // Expanded work: one quiet row, "Asked  Target branch → main and release/2026.10".
      const row = r.container.querySelector<HTMLElement>(
        '[data-og-agent-answered][data-human-input-history="review-base"]',
      );
      expect(row).not.toBeNull();
      expect(row!.textContent).toContain("Asked");
      expect(row!.textContent).toContain("Target branch → main and release/2026.10");
      expect(row!.textContent).not.toContain("Agent answered");
      // Not a user message: no bubble or right-aligned answer anywhere.
      expect(row!.querySelector(".justify-end")).toBeNull();

      // Opening the row keeps every detail: the question, who answered, the answer.
      const toggle = row!.querySelector<HTMLElement>('[role="button"]');
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flush();
      const details = row!.textContent ?? "";
      expect(details).toContain("Target branch");
      expect(details).toContain(
        "The fix also applies to the release branch. Where should it land?",
      );
      expect(details).toContain("Agent answered");
      expect(details).toContain("main and release/2026.10");
    } finally {
      await r.unmount();
    }
  });

  test("a question a person answered keeps its card and answer bubble in the conversation", async () => {
    for (const respondedByKind of ["human", "api", undefined]) {
      timelineSequence = 0;
      const r = await renderComponent(
        <MessageTimeline
          events={subSessionQuestionEvents(respondedByKind)}
          turnSummary={{ rolling: true }}
        />,
      );
      await flush();
      try {
        const history = r.container.querySelector<HTMLElement>(
          '[data-human-input-history="review-base"]',
        );
        expect(history).not.toBeNull();
        expect(history!.hasAttribute("data-og-agent-answered")).toBe(false);
        expect(history!.textContent).toContain("Agent asked");
        expect(history!.textContent).toContain("Answered");
        expect(history!.textContent).not.toContain("You answered");
        expect(history!.textContent).toContain("main and release/2026.10");
        expect(history!.querySelector(".justify-end")).not.toBeNull();
      } finally {
        await r.unmount();
      }
    }
  });

  test("an agent's skip is quiet work; a system skip or an expired question stays visible", async () => {
    timelineSequence = 0;
    let r = await renderComponent(
      <MessageTimeline
        events={subSessionQuestionEvents("agent_attempt", "skipped")}
        turnSummary={{ rolling: true }}
      />,
    );
    await flush();
    expect(r.container.querySelector("[data-human-input-history]")).toBeNull();
    await act(async () => turnSummaryTrigger(r.container)!.click());
    await flush();
    const skippedRow = r.container.querySelector("[data-og-agent-answered]");
    expect(skippedRow?.textContent).toContain("Target branch → Skipped");
    await act(async () => {
      skippedRow!
        .querySelector<HTMLElement>('[role="button"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(skippedRow?.textContent).toContain("Agent skipped");
    await r.unmount();

    // The system settles a question only when a scheduled run's question went
    // unanswered in time: the person must still see that card.
    timelineSequence = 0;
    r = await renderComponent(
      <MessageTimeline
        events={subSessionQuestionEvents("system", "skipped")}
        turnSummary={{ rolling: true }}
      />,
    );
    await flush();
    const systemSkipped = r.container.querySelector('[data-human-input-history="review-base"]');
    expect(systemSkipped).not.toBeNull();
    expect(systemSkipped?.hasAttribute("data-og-agent-answered")).toBe(false);
    expect(systemSkipped?.textContent).toContain("Skipped");
    await r.unmount();

    timelineSequence = 0;
    r = await renderComponent(
      <MessageTimeline
        events={subSessionQuestionEvents("system", "expired")}
        turnSummary={{ rolling: true }}
      />,
    );
    await flush();
    const expired = r.container.querySelector('[data-human-input-history="review-base"]');
    expect(expired?.hasAttribute("data-og-agent-answered")).toBe(false);
    expect(expired?.textContent).toContain("Expired");
    await r.unmount();
  });

  test("outside readable turns an agent's answer is still a quiet row", async () => {
    timelineSequence = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.humanInputResponse", {
            requestId: "request-agent",
            respondedByKind: "agent_attempt",
            response: {
              outcome: "answered",
              answers: [{ questionId: "region", values: ["eu-north"] }],
            },
          }),
        ]}
      />,
    );
    await flush();

    const row = r.container.querySelector('[data-human-input-history="request-agent"]');
    expect(row?.hasAttribute("data-og-agent-answered")).toBe(true);
    expect(row?.textContent).toContain("Region → eu-north");
    expect(row?.textContent).not.toContain("Answered");
    await r.unmount();
  });

  test("keeps fallback multi-answer labels visible when the request is outside the page", async () => {
    timelineSequence = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.humanInputResponse", {
            requestId: "request-before-window",
            response: {
              outcome: "answered",
              answers: [
                { questionId: "release_channel", values: ["canary"] },
                { questionId: "verification_plan", values: ["Run the smoke suite"] },
              ],
            },
          }),
        ]}
      />,
    );
    await flush();

    const history = r.container.querySelector('[data-human-input-history="request-before-window"]');
    const text = history?.textContent ?? "";
    expect(text).toMatch(/1\.\s*Release Channel/);
    expect(text).toContain("canary");
    expect(text).toMatch(/2\.\s*Verification Plan/);
    expect(text).toContain("Run the smoke suite");
    await r.unmount();
  });
});

describe("durable generated-video timeline", () => {
  test("renders the terminal system update with native zero-copy playback", async () => {
    const artifactId = "55555555-5555-4555-8555-555555555555";
    const operationId = "66666666-6666-4666-8666-666666666666";
    let loads = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("system.update.delivered", {
            members: [
              {
                id: "video-update-1",
                kind: "media_generation_result",
                classification: "success",
                sourceId: operationId,
                summary: "The requested video is ready.",
                result: {
                  type: "media_generation_result",
                  schemaVersion: 1,
                  status: "ready",
                  operationId,
                  receipt: {
                    type: "generated_video",
                    schemaVersion: 1,
                    operationId,
                    artifact: {
                      available: true,
                      artifactId,
                      kind: "generated_video",
                      contentType: "video/mp4",
                      originalBytes: 2_000_000,
                      sha256: "a".repeat(64),
                      retainedAt: "2026-08-10T10:00:00.000Z",
                      dimensions: { width: 1280, height: 720 },
                      retention: { policy: "workspace_file", expiresAt: null },
                      retrieval: {
                        method: "GET",
                        path: `/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/${artifactId}/content`,
                        acceptRanges: "bytes",
                        maxRangeBytes: 1024 * 1024,
                      },
                    },
                    video: {
                      durationSeconds: 5,
                      width: 1280,
                      height: 720,
                      fps: 24,
                      hasAudio: true,
                      videoCodec: "h264",
                      audioCodec: "aac",
                    },
                    sandboxPath: `/workspace/generated-videos/generated-video-${artifactId}.mp4`,
                  },
                },
              },
            ],
          }),
        ]}
        loadVideoArtifactPlayback={async (receivedArtifactId) => {
          loads += 1;
          expect(receivedArtifactId).toBe(artifactId);
          return {
            schemaVersion: 1,
            artifactId,
            url: "https://storage.example.test/generated.mp4?signature=opaque",
            expiresAt: "2026-08-10T10:05:00.000Z",
            contentType: "video/mp4",
            sizeBytes: 2_000_000,
            sha256: "a".repeat(64),
            acceptRanges: "bytes",
          };
        }}
      />,
    );
    await flush();
    const video = r.container.querySelector("video");
    expect(loads).toBe(1);
    expect(video).not.toBeNull();
    expect(video?.getAttribute("preload")).toBe("metadata");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.hasAttribute("playsinline")).toBe(true);
    expect(video?.hasAttribute("autoplay")).toBe(false);
    expect(r.container.textContent).toContain("1280×720 · 5s · Audio");
    await r.unmount();
  });
});

describe("provider MCP unavailable rendering", () => {
  test("labels Codex Apps auth failures as Codex Apps rather than ChatGPT domain text", async () => {
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          serverId: "codex_apps",
          providerDomain: "chatgpt.com",
          reason: "refresh_failed",
        })}
        onReconnect={() => undefined}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Reconnect Codex Apps");
    expect(r.container.textContent).not.toContain("Reconnect Chatgpt");
    await r.unmount();
  });

  test("does not offer a reconnect flow for unmarked unsupported auth", async () => {
    let reconnects = 0;
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("tool.auth_needed", {
            serverId: "gitlab-hosted",
            toolName: "search_projects",
            provider: "gitlab",
            providerDomain: "gitlab.com",
            connectionId: "host-gitlab-one",
            reason: "unsupported_auth",
            authorizationUrl: "https://should-not-be-used.example/connect",
          }),
        ]}
        onReconnect={() => {
          reconnects += 1;
        }}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Gitlab tools unavailable");
    expect(r.container.textContent).toContain(
      "This connection cannot authenticate the configured tool endpoint.",
    );
    expect(r.container.textContent).not.toContain("Reconnect");
    expect(r.container.querySelector("button")).toBeNull();
    expect(r.container.querySelector("a")).toBeNull();
    expect(reconnects).toBe(0);
    await r.unmount();
  });
});

describe("durable machine-input timeline", () => {
  test("does not render background command delivery notices in chat", async () => {
    resetTimelineEvents();
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("system.update.delivered", {
            members: [
              {
                id: "command-result",
                kind: "background_command_result",
                classification: "success",
                sourceId: "command-1",
                summary: "execCommand: completed successfully.",
              },
            ],
          }),
        ]}
      />,
    );
    await flush();
    expect(r.container.querySelector("details[data-og-machine-input-batch]")).toBeNull();
    expect(r.container.textContent).not.toContain("Command result received");
    await r.unmount();
  });

  test("opens the typed child source without treating receipt delivery as work completion", async () => {
    resetTimelineEvents();
    const childId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const opened: string[] = [];
    const r = await renderComponent(
      <MessageTimeline
        onOpenSession={(id) => opened.push(id)}
        events={[
          timelineEvent("system.update.delivered", {
            historyItemId: "history-results",
            count: 3,
            members: [
              {
                id: "result-1",
                kind: "child_terminal_result",
                classification: "success",
                sourceId: childId,
                summary: "The worker went idle while waiting for CI.",
              },
              {
                id: "result-2",
                kind: "child_terminal_result",
                classification: "failure",
                sourceId: childId,
                summary: "A later turn failed.",
              },
              {
                id: "result-3",
                kind: "child_terminal_result",
                classification: "success",
                sourceId: "not-a-session",
                summary: "Merged after verification.",
              },
            ],
          }),
        ]}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("3\u00a0agent results received");
    expect(r.container.textContent).not.toContain("agents finished");
    const links = [
      ...r.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Open agent session"]'),
    ];
    expect(links).toHaveLength(2);
    await act(async () => {
      links[0]?.click();
      links[1]?.click();
    });
    expect(opened).toEqual([childId, childId]);
    expect(r.container.textContent).toContain("A later turn failed.");
    expect(r.container.textContent).toContain("Merged after verification.");
    await r.unmount();
  });

  test("renders a collapsed landmark pill; details hold typed members", async () => {
    resetTimelineEvents();
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("system.update.delivered", {
            historyItemId: "history-1",
            count: 2,
            members: [
              {
                id: "update-1",
                kind: "agent_message",
                classification: "info",
                sourceId: "verification-agent",
                summary: "Cache verification completed.",
              },
              {
                id: "update-2",
                kind: "child_terminal_result",
                classification: "success",
                sourceId: "child-session",
                summary: "Child session finished.",
              },
            ],
          }),
        ]}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain(
      "2\u00a0updates · Agent update, Agent result received",
    );
    expect(r.container.textContent).not.toContain("updates joined this turn");
    expect(r.container.textContent).not.toContain("Input batch");
    expect(r.container.textContent).not.toContain('"sourceId"');
    const details = r.container.querySelector(
      "details[data-og-machine-input-batch]",
    ) as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    // Detail rows stay in the DOM for expand-on-demand audit.
    expect(r.container.textContent).toContain("Cache verification completed.");
    expect(r.container.textContent).toContain("Agent result received");
    await r.unmount();
  });

  test("names the sending agent, deep-links it, and keeps its words behind the pill", async () => {
    resetTimelineEvents();
    const agentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const opened: string[] = [];
    const r = await renderComponent(
      <MessageTimeline
        onOpenSession={(id) => opened.push(id)}
        resolveSessionTitle={(id) => (id === agentId ? "Release audit" : null)}
        events={[
          timelineEvent("system.update.delivered", {
            members: [
              {
                id: "update-1",
                kind: "agent_message",
                classification: "info",
                sourceId: agentId,
                summary: "Two breaking changes so far.",
              },
            ],
          }),
        ]}
      />,
    );
    await flush();
    const pill = r.container.querySelector("details[data-og-machine-input-batch] summary");
    expect(pill?.textContent).toBe("Update from Release audit");
    // No loose summary under the collapsed pill; the text sits in the named row.
    const batch = r.container.querySelector("details[data-og-machine-input-batch]")!;
    expect(batch.nextElementSibling).toBeNull();
    const row = batch.querySelector("[data-og-agent-row]")!;
    expect(row.textContent).toContain("Update from Release audit");
    expect(row.textContent).toContain("Two breaking changes so far.");
    const open = row.querySelector<HTMLButtonElement>('button[aria-label="Open Release audit"]');
    await actRun(() => open?.click());
    expect(opened).toEqual([agentId]);
    await r.unmount();
  });

  test("folds repeated progress notes from one agent into its latest note", async () => {
    resetTimelineEvents();
    const agentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const r = await renderComponent(
      <MessageTimeline
        resolveSessionTitle={() => "Checkout flake"}
        events={[
          timelineEvent("system.update.delivered", {
            members: ["Reproduced locally.", "Root cause found.", "Fix pushed."].map(
              (note, index) => ({
                id: `progress-${index}`,
                kind: "child_progress",
                classification: "info",
                sourceId: agentId,
                summary: `Worker ${agentId} progress: ${note}`,
              }),
            ),
          }),
        ]}
      />,
    );
    await flush();
    const batch = r.container.querySelector("details[data-og-machine-input-batch]")!;
    expect(batch.querySelector("summary")?.textContent).toBe("3\u00a0updates from Checkout flake");
    const rows = batch.querySelectorAll("[data-og-agent-row]");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Progress from Checkout flake");
    expect(rows[0]!.textContent).toContain("+2 earlier");
    expect(rows[0]!.querySelector("[data-og-agent-preview]")?.textContent).toBe("Fix pushed.");
    expect(r.container.textContent).not.toContain(agentId);
    await actRun(() => rows[0]!.querySelector<HTMLElement>("[role=button]")?.click());
    expect(rows[0]!.textContent).toContain("Reproduced locally.");
    expect(rows[0]!.textContent).toContain("Root cause found.");
    await r.unmount();
  });

  test("spawn and message rows name the agent from the spawn title", async () => {
    resetTimelineEvents();
    const agentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const opened: string[] = [];
    const r = await renderComponent(
      <MessageTimeline
        onOpenSession={(id) => opened.push(id)}
        events={[
          timelineEvent("agent.toolCall.created", {
            id: "call-spawn",
            name: "opengeni__session_create",
            arguments: { title: "API audit", initialMessage: "Diff the public SDK surface." },
          }),
          timelineEvent("agent.toolCall.output", {
            id: "call-spawn",
            output: { structuredContent: { sessionId: agentId, status: "queued" } },
          }),
          timelineEvent("agent.toolCall.created", {
            id: "call-message",
            name: "opengeni__session_queue_message",
            arguments: { sessionId: agentId, text: "Include webhooks too." },
          }),
          timelineEvent("agent.toolCall.output", {
            id: "call-message",
            output: { structuredContent: { sessionId: agentId } },
          }),
        ]}
      />,
    );
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Spawned API audit");
    expect(text).toContain("Messaged API audit");
    expect(text).toContain("Include webhooks too.");
    const links = r.container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Open API audit"]',
    );
    expect(links).toHaveLength(2);
    await actRun(() => links[1]?.click());
    expect(opened).toEqual([agentId]);
    await r.unmount();
  });

  test("result receipts collapse to a neutral count", async () => {
    resetTimelineEvents();
    const members = Array.from({ length: 15 }, (_, index) => ({
      id: `update-${index}`,
      kind: "child_terminal_result" as const,
      classification: "success" as const,
      sourceId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index.toString(16)}`,
      summary: `A worker session you spawned has finished its work and gone idle. Worker session id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index.toString(16)}`,
    }));
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("system.update.delivered", {
            historyItemId: "history-agents",
            count: members.length,
            members,
          }),
        ]}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("15\u00a0agent results received");
    expect(r.container.textContent).not.toContain("updates joined this turn");
    expect(
      (
        r.container.querySelector(
          "details[data-og-machine-input-batch]",
        ) as HTMLDetailsElement | null
      )?.open,
    ).toBe(false);
    await r.unmount();
  });
});

function resetTimelineEvents(): void {
  timelineSequence = 0;
}

function timelineEventAt(
  type: string,
  payload: unknown,
  occurredAt: string,
  turnId: string | null = "turn-1",
): SessionEvent {
  timelineSequence += 1;
  return {
    id: `timeline-evt-${timelineSequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence: timelineSequence,
    type,
    payload,
    occurredAt,
    turnId,
  };
}

function turnSummaryTriggers(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-og-work-header]"));
}

function turnSummaryTrigger(container: HTMLElement): HTMLButtonElement | null {
  return turnSummaryTriggers(container)[0] ?? null;
}

function toolItem(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    kind: "tool-call",
    id: "tc-1",
    turnId: "turn-1",
    callId: "call-1",
    name: "exec_command",
    arguments: {},
    output: undefined,
    truncation: null,
    raw: undefined,
    status: "complete",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("SiteArtifactRenderer", () => {
  test("Site actions expose pending and retry state instead of swallowing failures", async () => {
    let reject!: (error: Error) => void;
    let calls = 0;
    const pending = new Promise<void>((_resolve, rejectPending) => {
      reject = rejectPending;
    });
    const item = toolItem({
      name: "opengeni__artifacts_create",
      status: "complete",
      output: {
        artifact: {
          id: "22222222-2222-4222-8222-222222222222",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          title: "Board",
        },
        version: { revision: 1 },
      },
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const view = await renderComponent(
      <OpenGeniLinkProvider
        resolveLink={() => ({
          open: () => {
            calls++;
            return pending;
          },
        })}
      >
        <Renderer item={item} />
      </OpenGeniLinkProvider>,
    );
    try {
      await flush();
      const button = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open Board"]',
      )!;
      await actRun(() => button.click());
      await flush();
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-busy")).toBe("true");
      button.click();
      expect(calls).toBe(1);
      await actRun(() => reject(new Error("failed")));
      await flush();
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe("Retry open");
    } finally {
      await view.unmount();
    }
  });
  test("renders a direct durable Site link from the structured mutation result", async () => {
    const item = toolItem({
      name: "opengeni__artifacts_create",
      output: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              artifact: {
                id: "22222222-2222-4222-8222-222222222222",
                workspaceId: "11111111-1111-4111-8111-111111111111",
                title: "Incident board",
              },
              version: { revision: 1 },
              replayed: false,
            }),
          },
        ],
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    // Without a host resolver the console route would 404 inside an embedder.
    const bare = await renderComponent(<Renderer item={item} />);
    await flush();
    expect(bare.container.textContent).toContain("Published Incident board");
    expect(bare.container.querySelector('[aria-label="Open Incident board"]')).toBeNull();
    await bare.unmount();

    const r = await renderComponent(
      <OpenGeniLinkProvider
        resolveLink={(target) =>
          target.kind === "site"
            ? { href: `/workspaces/${target.workspaceId}/artifacts/${target.artifactId}` }
            : null
        }
      >
        <Renderer item={item} />
      </OpenGeniLinkProvider>,
    );
    await flush();
    const link = r.container.querySelector('a[aria-label="Open Incident board"]');
    expect(link?.getAttribute("href")).toBe(
      "/workspaces/11111111-1111-4111-8111-111111111111/artifacts/22222222-2222-4222-8222-222222222222",
    );

    await r.unmount();
  });
});

describe("published file presentation", () => {
  const artifactId = "33333333-3333-4333-8333-333333333333";
  function receipt(contentType = "image/png", filename = "implementation.png") {
    return {
      type: "sandbox_file",
      sandboxPath: `/workspace/${filename}`,
      filename,
      artifact: {
        available: true,
        artifactId,
        kind: "file",
        contentType,
        originalBytes: 1024,
        sha256: "c".repeat(64),
        retainedAt: "2026-09-12T00:00:00.000Z",
        retention: { policy: "workspace_file", expiresAt: null },
        retrieval: {
          method: "GET",
          path: `/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/${artifactId}/content`,
          acceptRanges: "bytes",
          maxRangeBytes: 1024 * 1024,
        },
      },
    };
  }

  test("a published patch stays visible and copies one command to apply it", async () => {
    resetTimelineEvents();
    const requests: Array<string | undefined> = [];
    const copied: string[] = [];
    const clipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = undefined;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.message", { text: "Implement it from my zip" }),
          timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
          timelineEvent("agent.toolCall.created", {
            id: "published-patch",
            name: "opengeni__sandbox_file_publish",
            arguments: { path: "/workspace/changes.patch" },
          }),
          timelineEvent("agent.toolCall.output", {
            id: "published-patch",
            output: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(receipt("application/octet-stream", "changes.patch")),
                },
              ],
            },
          }),
          timelineEvent("agent.message.completed", { text: "Here is your patch." }),
          timelineEvent("turn.completed", {}),
        ]}
        loadRetainedArtifact={async (_artifact, _signal, options) => {
          requests.push(options?.prefer);
          return {
            url: "https://objects.example/changes.patch?sig=a'b",
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          };
        }}
      />,
    );
    try {
      await flush();
      expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
      expect(r.container.textContent).toContain("Published changes.patch");
      const button = [...r.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Copy command to apply these changes",
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
      await flush();
      expect(requests).toEqual(["url"]);
      expect(copied).toEqual([
        "curl -fsSL 'https://objects.example/changes.patch?sig=a'\\''b' | git apply",
      ]);
      expect(r.container.textContent).toContain("The link in it expires in 5 minutes.");
    } finally {
      await r.unmount();
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = clipboardItem;
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test("published images are visible after a settled turn without filesystem access", async () => {
    resetTimelineEvents();
    const loads: string[] = [];
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("user.message", { text: "Show the implementation" }),
          timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
          timelineEvent("agent.toolCall.created", {
            id: "published-image",
            name: "opengeni__sandbox_file_publish",
            arguments: { path: "/workspace/implementation.png" },
          }),
          timelineEvent("agent.toolCall.output", {
            id: "published-image",
            output: { content: [{ type: "text", text: JSON.stringify(receipt()) }] },
          }),
          timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
          timelineEvent("turn.completed", {}),
        ]}
        loadRetainedArtifact={async (artifact) => {
          loads.push(artifact.artifactId);
          return { url: "https://objects.example/implementation.png" };
        }}
      />,
    );
    await flush();
    await flush();
    expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
    expect(r.container.textContent).toContain("Published implementation.png");
    expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
    expect(r.container.querySelector('button[aria-label="Expand image"]')).not.toBeNull();
    expect(
      r.container
        .querySelector('a[aria-label="Open implementation.png in Artifacts"]')
        ?.getAttribute("href"),
    ).toBe(`/workspaces/11111111-1111-4111-8111-111111111111/artifacts/files/${artifactId}`);
    expect(r.container.textContent).not.toContain("Retry live file");
    expect(loads).toEqual([artifactId]);
    await r.unmount();
  });

  function publicationEvents(name = "opengeni__sandbox_file_publish") {
    return [
      timelineEvent("user.message", { text: "Show the implementation" }),
      timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
      timelineEvent("agent.toolCall.created", {
        id: "prepare-image",
        name: "exec_command",
        arguments: { cmd: "prepare implementation image" },
      }),
      timelineEvent("agent.toolCall.output", { id: "prepare-image", output: "ready" }),
      timelineEvent("agent.toolCall.created", {
        id: "published-image",
        name,
        arguments: { path: "/workspace/implementation.png" },
      }),
    ];
  }

  test.each([false, true])(
    "streamed publications stay visible through narration and turn settlement (rolling=%p)",
    async (rolling) => {
      resetTimelineEvents();
      const events = publicationEvents();
      const loadRetainedArtifact = async () => ({
        url: "https://objects.example/implementation.png",
      });
      const timeline = (nextEvents: SessionEvent[], status: "running" | "idle" = "running") => (
        <MessageTimeline
          events={nextEvents}
          status={status}
          turnSummary={{ rolling }}
          loadRetainedArtifact={loadRetainedArtifact}
        />
      );
      const r = await renderComponent(timeline(events));
      try {
        const published = [
          ...events,
          timelineEvent("agent.toolCall.output", { id: "published-image", output: receipt() }),
        ];
        await r.rerender(timeline(published));
        await flush();
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
        expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();

        const narrated = [
          ...published,
          timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
        ];
        await r.rerender(timeline(narrated));
        await flush(2200);
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
        expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();

        await r.rerender(timeline([...narrated, timelineEvent("turn.completed", {})], "idle"));
        await flush();
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
        expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
      } finally {
        await r.unmount();
      }
    },
    10_000,
  );

  test.each([false, true])(
    "explicit image-activity collapse survives narration and turn settlement (rolling=%p)",
    async (rolling) => {
      resetTimelineEvents();
      const published = [
        ...publicationEvents(),
        timelineEvent("agent.toolCall.output", { id: "published-image", output: receipt() }),
      ];
      const loadRetainedArtifact = async () => ({
        url: "https://objects.example/implementation.png",
      });
      const timeline = (events: SessionEvent[], status: "running" | "idle" = "running") => (
        <MessageTimeline
          events={events}
          status={status}
          turnSummary={{ rolling }}
          loadRetainedArtifact={loadRetainedArtifact}
        />
      );
      const r = await renderComponent(timeline(published));
      try {
        await flush();
        const summary = turnSummaryTrigger(r.container);
        expect(summary?.getAttribute("aria-expanded")).toBe("true");
        await act(async () => summary?.click());
        expect(summary?.getAttribute("aria-expanded")).toBe("false");

        const narrated = [
          ...published,
          timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
        ];
        await r.rerender(timeline(narrated));
        await flush(2200);
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("false");

        await r.rerender(timeline([...narrated, timelineEvent("turn.completed", {})], "idle"));
        await flush();
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("false");
        expect(r.container.querySelector('img[alt="implementation.png"]') === null).toBe(true);
      } finally {
        await r.unmount();
      }
    },
    10_000,
  );

  // Readable turns have one stable work row; classic grouping retains its
  // multi-cluster turn wrap. The readable variant follows this test.
  test.each([false])(
    "explicit image collapse survives a multi-cluster turn wrap (rolling=%p)",
    async (rolling) => {
      resetTimelineEvents();
      const prepared = [
        timelineEvent("user.message", { text: "Show the implementation" }),
        timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
        ...["inspect-project", "prepare-project"].flatMap((id) => [
          timelineEvent("agent.toolCall.created", {
            id,
            name: "exec_command",
            arguments: { cmd: id },
          }),
          timelineEvent("agent.toolCall.output", { id, output: "ready" }),
        ]),
      ];
      const loadRetainedArtifact = async () => ({
        url: "https://objects.example/implementation.png",
      });
      const timeline = (events: SessionEvent[], status: "running" | "idle" = "running") => (
        <MessageTimeline
          events={events}
          status={status}
          turnSummary={{ rolling }}
          loadRetainedArtifact={loadRetainedArtifact}
        />
      );
      const r = await renderComponent(timeline(prepared));
      try {
        const narrated = [
          ...prepared,
          timelineEvent("agent.message.completed", { text: "The project is ready." }),
        ];
        await r.rerender(timeline(narrated));
        await flush(2200);
        expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("false");

        const published = [
          ...narrated,
          timelineEvent("agent.toolCall.created", {
            id: "prepare-image",
            name: "exec_command",
            arguments: { cmd: "prepare implementation image" },
          }),
          timelineEvent("agent.toolCall.output", { id: "prepare-image", output: "ready" }),
          timelineEvent("agent.toolCall.created", {
            id: "published-image",
            name: "opengeni__sandbox_file_publish",
            arguments: { path: "/workspace/implementation.png" },
          }),
          timelineEvent("agent.toolCall.output", { id: "published-image", output: receipt() }),
        ];
        await r.rerender(timeline(published));
        await flush();
        const liveTriggers = turnSummaryTriggers(r.container);
        expect(liveTriggers.map((trigger) => trigger.getAttribute("aria-expanded"))).toEqual([
          "false",
          "true",
        ]);
        expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
        await act(async () => liveTriggers[1]?.click());
        expect(liveTriggers[1]?.getAttribute("aria-expanded")).toBe("false");

        const settled = [
          ...published,
          timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
          timelineEvent("turn.completed", {}),
        ];
        await r.rerender(timeline(settled, "idle"));
        await flush();
        const settledTriggers = turnSummaryTriggers(r.container);
        expect(settledTriggers.map((trigger) => trigger.getAttribute("aria-expanded"))).toEqual([
          "true",
          "false",
          "false",
        ]);
        expect(r.container.querySelector('img[alt="implementation.png"]')).toBeNull();

        // The remembered choice survives the settle window, but is not a lock:
        // the reader can deliberately reopen the image's nested chip.
        await flush(2200);
        expect(r.container.querySelector('img[alt="implementation.png"]')).toBeNull();
        await act(async () => settledTriggers[2]?.click());
        await flush();
        expect(settledTriggers[2]?.getAttribute("aria-expanded")).toBe("true");
        expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
        await r.rerender(timeline(settled, "idle"));
        await flush();
        const reopenedTriggers = turnSummaryTriggers(r.container);
        expect(reopenedTriggers).toHaveLength(3);
        expect(reopenedTriggers[2]?.getAttribute("aria-expanded")).toBe("true");
        await act(async () => reopenedTriggers[2]?.click());
        expect(reopenedTriggers[2]?.getAttribute("aria-expanded")).toBe("false");
      } finally {
        await r.unmount();
      }
    },
    10_000,
  );

  test("readable turns keep an explicit image collapse while narration stays visible", async () => {
    resetTimelineEvents();
    const prepared = [
      timelineEvent("user.message", { text: "Show the implementation" }),
      timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
      ...["inspect-project", "prepare-project"].flatMap((id) => [
        timelineEvent("agent.toolCall.created", {
          id,
          name: "exec_command",
          arguments: { cmd: id },
        }),
        timelineEvent("agent.toolCall.output", { id, output: "ready" }),
      ]),
      timelineEvent("agent.message.completed", { text: "The project is ready." }),
    ];
    const loadRetainedArtifact = async () => ({
      url: "https://objects.example/implementation.png",
    });
    const timeline = (events: SessionEvent[], status: "running" | "idle" = "running") => (
      <MessageTimeline
        events={events}
        status={status}
        turnSummary={{ rolling: true }}
        loadRetainedArtifact={loadRetainedArtifact}
      />
    );
    const r = await renderComponent(timeline(prepared));
    try {
      await flush();
      // Phase-less narration is always an ordinary visible message.
      expect(turnSummaryTrigger(r.container)?.textContent).toMatch(/^Working · /);
      expect(r.container.querySelector("[data-og-wide-table-message]")?.textContent).toBe(
        "The project is ready.",
      );
      const published = [
        ...prepared,
        timelineEvent("agent.toolCall.created", {
          id: "published-image",
          name: "opengeni__sandbox_file_publish",
          arguments: { path: "/workspace/implementation.png" },
        }),
        timelineEvent("agent.toolCall.output", { id: "published-image", output: receipt() }),
      ];
      await r.rerender(timeline(published));
      await flush();
      // The work disclosure opens for its primary image; narration stays outside.
      const live = turnSummaryTriggers(r.container);
      expect(live.map((trigger) => trigger.getAttribute("aria-expanded"))).toEqual(["true"]);
      expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
      expect(r.container.querySelector("[data-og-wide-table-message]")?.textContent).toContain(
        "The project is ready.",
      );
      expect(r.container.querySelector("[data-og-activity-note]")).toBeNull();
      await act(async () => live[0]?.click());
      expect(live[0]?.getAttribute("aria-expanded")).toBe("false");

      const settled = [
        ...published,
        timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
        timelineEvent("turn.completed", {}),
      ];
      await r.rerender(timeline(settled, "idle"));
      await flush();
      const settledTriggers = turnSummaryTriggers(r.container);
      expect(settledTriggers.map((trigger) => trigger.getAttribute("aria-expanded"))).toEqual([
        "false",
      ]);
      expect(r.container.querySelector('img[alt="implementation.png"]') === null).toBe(true);
      // The remembered choice is not a lock.
      await act(async () => settledTriggers[0]?.click());
      await flush();
      expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
    } finally {
      await r.unmount();
    }
  }, 10_000);

  test.each([
    "sandbox_file_publish",
    "opengeni__sandbox_file_publish",
    "customer__sandbox_file_publish",
  ])("primary image presentation follows registry naming for %s", async (name) => {
    resetTimelineEvents();
    const r = await renderComponent(
      <MessageTimeline
        events={[
          ...publicationEvents(name),
          timelineEvent("agent.toolCall.output", { id: "published-image", output: receipt() }),
          timelineEvent("agent.message.completed", { text: "Here is the implementation." }),
          timelineEvent("turn.completed", {}),
        ]}
        loadRetainedArtifact={async () => ({ url: "https://objects.example/implementation.png" })}
      />,
    );
    try {
      await flush();
      expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
      expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
    } finally {
      await r.unmount();
    }
  });

  test("standalone image renderers retain an on-demand named download without a lightbox", async () => {
    const item = toolItem({ name: "sandbox_file_publish", output: receipt() });
    const Renderer = defaultToolRegistry.resolve(item);
    const downloads: Array<{ href: string; filename: string }> = [];
    const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push({ href: this.href, filename: this.download });
    });
    let loads = 0;
    const r = await renderComponent(
      <Renderer
        item={item}
        loadRetainedArtifact={async () => {
          loads++;
          return { url: "https://objects.example/implementation.png" };
        }}
      />,
    );
    try {
      await flush();
      expect(r.container.querySelector('img[alt="implementation.png"]')).not.toBeNull();
      expect(r.container.querySelector('button[aria-label="Expand image"]')).toBeNull();
      expect(loads).toBe(1);
      expect(downloads).toEqual([]);
      const download = Array.from(r.container.querySelectorAll("button")).find(
        (button) => button.textContent === "Download",
      );
      expect(download).toBeDefined();
      await act(async () => download?.click());
      await flush();
      expect(loads).toBe(2);
      expect(downloads).toEqual([
        { href: "https://objects.example/implementation.png", filename: "implementation.png" },
      ]);
    } finally {
      click.mockRestore();
      await r.unmount();
    }
  });

  test("HTML publications remain downloads and never mount an executable preview", async () => {
    const item = toolItem({
      name: "sandbox_file_publish",
      output: receipt("text/html", "report.html"),
    });
    const Renderer = defaultToolRegistry.resolve(item);
    let loads = 0;
    const r = await renderComponent(
      <Renderer
        item={item}
        loadRetainedArtifact={async () => {
          loads++;
          return null;
        }}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Download");
    expect(r.container.querySelector("iframe, img")).toBeNull();
    expect(loads).toBe(0);
    await r.unmount();
  });

  test("missing retained image bytes have an explicit unavailable state", async () => {
    const item = toolItem({ name: "sandbox_file_publish", output: receipt() });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(
      <Renderer item={item} loadRetainedArtifact={async () => null} />,
    );
    await flush();
    expect(r.container.textContent).toContain("bytes are unavailable");
    expect(r.container.querySelector("img, iframe")).toBeNull();
    expect(r.container.textContent).not.toContain("live file");
    await r.unmount();
  });
});

describe("tool-output truncation disclosure", () => {
  test("shows bounded delivery and non-retention facts only after expansion", async () => {
    const item = toolItem({
      arguments: { cmd: "incident-canary-telemetry" },
      output: "bounded preview",
      truncation: {
        truncated: true,
        surface: "browser_legacy_guard",
        reason: "event_envelope_bytes_exceeded",
        omittedBytes: 83_000,
        fullEvidence: { available: false, reason: "not_retained" },
      },
    });
    const r = await renderComponent(<ActivityRail items={[item]} bare />);
    await flush();

    expect(r.container.textContent).not.toContain("not_retained");
    const disclosure = r.container.querySelector('[role="button"]');
    expect(disclosure).not.toBeNull();
    await act(async () => {
      disclosure?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(r.container.textContent).toContain("bounded preview");
    expect(r.container.textContent).toContain("browser_legacy_guard");
    expect(r.container.textContent).toContain("event_envelope_bytes_exceeded");
    expect(r.container.textContent).toContain("not_retained");
    expect(r.container.querySelector("[data-og-tool-output-truncation]")).not.toBeNull();

    await r.unmount();
  });

  test("keeps the near-identical ordinary output free of truncation claims", async () => {
    const item = toolItem({
      arguments: { cmd: "incident-canary-telemetry" },
      output: "bounded preview",
    });
    const r = await renderComponent(<ActivityRail items={[item]} bare />);
    await flush();

    const disclosure = r.container.querySelector('[role="button"]');
    expect(disclosure).not.toBeNull();
    await act(async () => {
      disclosure?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(r.container.textContent).toContain("bounded preview");
    expect(r.container.textContent).not.toContain("browser_legacy_guard");
    expect(r.container.textContent).not.toContain("not_retained");
    expect(r.container.querySelector("[data-og-tool-output-truncation]")).toBeNull();

    await r.unmount();
  });
});

function fleetDecisionEventPayload(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    mode: "shadow",
    actual: { outcome: "selected", candidateKey: "c00", reason: "active" },
    comparison: "different_candidate",
    replay: {
      schemaVersion: 1,
      policyVersion: "adaptive-shadow-v1",
      mode: "shadow",
      input: { candidates: [{ key: "c00" }, { key: "c01" }] },
      truncatedCandidateCount: 3,
      inputFingerprint: "secret-input-fingerprint",
      decisionFingerprint: "secret-decision-fingerprint",
      decision: {
        outcome: "selected",
        selectedCandidateKey: "c01",
        reason: "best_score",
        admission: {
          outcome: "admit",
          reason: "work_conserving_borrow",
          borrowedIdleCapacity: true,
        },
        borrowedOverlayCapacity: false,
        strandedEligibleCount: 1,
        confidence: "low",
        scores: [
          {
            candidateKey: "c00",
            eligible: false,
            rejectionReason: "overlay_isolation",
            total: 2_000,
            confidence: "low",
          },
          {
            candidateKey: "c01",
            eligible: true,
            rejectionReason: null,
            total: 1_200,
            confidence: "low",
          },
        ],
      },
    },
    accountEmail: "secret-owner@example.test",
    credentialId: "credential-secret",
  };
}

describe("timeline renderer isolation", () => {
  test("renders failed optimistic user messages with retry and remove actions", async () => {
    let retries = 0;
    let removals = 0;
    const r = await renderComponent(
      <MessageTimeline
        items={[
          {
            kind: "user-message",
            id: "optimistic-message",
            text: "Retry this prompt",
            resources: [],
            tools: [],
            occurredAt: new Date(0).toISOString(),
            delivery: {
              state: "failed",
              error: "Gateway unavailable",
              onRetry: () => {
                retries += 1;
              },
              onRemove: () => {
                removals += 1;
              },
            },
          },
        ]}
      />,
    );
    await flush();
    expect(r.container.querySelector('[role="status"]')?.textContent).toContain(
      "Gateway unavailable",
    );
    expect(r.container.querySelector('[role="status"] [title]')).toBeNull();
    expect(r.container.querySelector('[role="status"]')?.className).toContain(
      "text-og-status-failed",
    );
    const buttons = [...r.container.querySelectorAll("button")];
    const retry = buttons.find((button) => button.textContent === "Retry");
    const remove = buttons.find((button) => button.textContent === "Remove");
    expect(retry).toBeDefined();
    expect(remove).toBeDefined();
    await act(async () => {
      retry?.click();
      remove?.click();
    });
    expect({ retries, removals }).toEqual({ retries: 1, removals: 1 });
    await r.unmount();
  });

  test("renders a credit refusal inline with Edit message instead of Retry", async () => {
    let edits = 0;
    const r = await renderComponent(
      <MessageTimeline
        items={[
          {
            kind: "user-message",
            id: "credit-refused-message",
            text: "Keep the original message",
            resources: [],
            tools: [],
            occurredAt: new Date(0).toISOString(),
            delivery: {
              state: "failed",
              error:
                "Your organization has no Opengeni credits left. Add credits before sending again.",
              onEdit: () => {
                edits += 1;
              },
            },
          },
        ]}
      />,
    );
    await flush();
    expect(r.container.querySelector('[role="status"]')?.textContent).toContain(
      "no Opengeni credits left",
    );
    const buttons = [...r.container.querySelectorAll("button")];
    expect(buttons.find((button) => button.textContent === "Retry")).toBeUndefined();
    const edit = buttons.find((button) => button.textContent === "Edit message");
    expect(edit).toBeDefined();
    await act(async () => edit?.click());
    expect(edits).toBe(1);
    await r.unmount();
  });

  test("keeps neighboring groups visible and recovers when an undefined renderer is replaced", async () => {
    const items: TimelineItem[] = [
      {
        kind: "user-message",
        id: "before-broken-renderer",
        text: "Message before the broken renderer",
        resources: [],
        tools: [],
        occurredAt: new Date(0).toISOString(),
      },
      toolItem({
        id: "broken-renderer",
        callId: "broken-renderer",
        name: "consumer_tool_with_missing_renderer",
        occurredAt: new Date(1).toISOString(),
      }),
      {
        kind: "user-message",
        id: "after-broken-renderer",
        text: "Message after the broken renderer",
        resources: [],
        tools: [],
        occurredAt: new Date(2).toISOString(),
      },
    ];
    const brokenRegistry: ToolRegistry = {
      fallback: defaultToolRegistry.fallback,
      // Reproduce React error #130: an integration returned an undefined
      // component type for one historical tool row.
      resolve: () => undefined as never,
    };
    const error = spyOn(console, "error").mockImplementation(() => {});

    try {
      const r = await renderComponent(
        <MessageTimeline items={items} toolRegistry={brokenRegistry} />,
      );
      await flush();

      const text = r.container.textContent ?? "";
      expect(text).toContain("Message before the broken renderer");
      // Only the broken row is replaced; its work group still renders.
      expect(text).toContain("Consumer tool with missing renderer · couldn't be displayed");
      expect(text).toContain("Message after the broken renderer");
      expect(r.container.querySelectorAll('[data-testid="tool-row-render-error"]')).toHaveLength(1);
      expect(
        r.container.querySelectorAll('[data-testid="timeline-group-render-error"]'),
      ).toHaveLength(0);

      await r.rerender(<MessageTimeline items={items} toolRegistry={defaultToolRegistry} />);
      await flush();

      const recoveredText = r.container.textContent ?? "";
      expect(recoveredText).toContain("Message before the broken renderer");
      expect(recoveredText).toContain("Consumer tool with missing renderer");
      expect(recoveredText).toContain("Message after the broken renderer");
      expect(
        r.container.querySelectorAll('[data-testid="timeline-group-render-error"]'),
      ).toHaveLength(0);
      expect(r.container.querySelectorAll('[data-testid="tool-row-render-error"]')).toHaveLength(0);

      await r.unmount();
    } finally {
      error.mockRestore();
    }
  });
});

describe("FleetDecisionRow", () => {
  test("renders an accessible bounded production-vs-shadow explanation without secret metadata", async () => {
    resetTimelineEvents();
    const r = await renderComponent(
      <MessageTimeline
        events={[timelineEvent("codex.fleet.decision", fleetDecisionEventPayload())]}
      />,
    );

    const disclosure = await fleetDecisionDisclosure(r.container);
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(r.container.textContent ?? "").toContain("Fleet policy shadow");
    expect(r.container.textContent ?? "").toContain("Shadow preferred another candidate");

    await act(async () => {
      disclosure.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(
      r.container.querySelector('section[aria-label="Fleet policy shadow details"]'),
    ).toBeTruthy();
    expect(r.container.querySelectorAll("dt").length).toBeGreaterThanOrEqual(8);
    const text = r.container.textContent ?? "";
    expect(text).toContain("Shadow observation only");
    expect(text).toContain("Selected c00");
    expect(text).toContain("Selected c01");
    expect(text).toContain("Borrowed for standard work");
    expect(text).toContain("1\u00a0eligible candidate");
    expect(text).toContain("temporary and local to this event");
    expect(text).toContain("3 additional candidates were excluded");
    expect(text).not.toContain("different_candidate");
    expect(text).not.toContain("work_conserving_borrow");
    expect(text).not.toContain("overlay_isolation");
    expect(text).not.toContain("secret-owner@example.test");
    expect(text).not.toContain("credential-secret");
    expect(text).not.toContain("secret-input-fingerprint");
    expect(text).not.toContain("secret-decision-fingerprint");

    await r.unmount();
  });

  test("renders allocator-disabled production waiting as policy-constrained capacity", async () => {
    resetTimelineEvents();
    const payload = fleetDecisionEventPayload();
    Object.assign(payload.actual as Record<string, unknown>, {
      outcome: "waiting",
      candidateKey: null,
      reason: "allocator_disabled",
    });
    payload.comparison = "different_outcome";
    const r = await renderComponent(
      <MessageTimeline events={[timelineEvent("codex.fleet.decision", payload)]} />,
    );

    const disclosure = await fleetDecisionDisclosure(r.container);
    await act(async () => {
      disclosure.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("The policy-selected subscription was disabled for new allocations");
    expect(text).not.toContain("credential-secret");
    await r.unmount();
  });

  test("renders manager priority as standard-work pacing rather than manager admission", async () => {
    resetTimelineEvents();
    const payload = fleetDecisionEventPayload();
    payload.comparison = "different_outcome";
    const replay = payload.replay as { decision: Record<string, unknown> };
    replay.decision = {
      ...replay.decision,
      outcome: "paced",
      selectedCandidateKey: null,
      reason: "admission_paced",
      admission: {
        outcome: "pace",
        reason: "manager_priority",
        borrowedIdleCapacity: false,
      },
      borrowedOverlayCapacity: false,
      strandedEligibleCount: 0,
      scores: [],
    };
    const r = await renderComponent(
      <MessageTimeline events={[timelineEvent("codex.fleet.decision", payload)]} />,
    );
    const disclosure = await fleetDecisionDisclosure(r.container);
    await act(async () => {
      disclosure.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Standard work was paced for queued manager demand");
    expect(text).not.toContain("Manager-priority work was admitted");
    await r.unmount();
  });
});

function authNeededItem(overrides: Partial<AuthNeededItem> = {}): AuthNeededItem {
  return {
    kind: "auth-needed",
    id: "auth-1",
    turnId: "turn-1",
    serverId: null,
    providerDomain: "linear.app",
    connectionId: null,
    authoritySource: null,
    reason: "missing_connection",
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("TimelineRow — connection recovery", () => {
  test("unconfigured computer offers never turn event URLs or variables into a terminal setup fallback", async () => {
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          authoritySource: "host",
          authorizationUrl: "https://example.test/install?command=curl",
          capability: {
            id: "api:connected-machine",
            name: "Connected Machine",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "Use my computer",
            requiredVariables: ["OPENGENI_ENROLL_TOKEN"],
          },
        })}
      />,
    );
    expect(r.container.textContent).toContain("This app hasn't enabled computer setup here");
    expect(r.container.querySelector("a")).toBeNull();
    expect(r.container.textContent).not.toContain("OPENGENI_ENROLL_TOKEN");
    await r.unmount();
  });

  test("lets the authenticated host render setup inline and preserves the fallback", async () => {
    const row = authNeededItem();
    const custom = await renderComponent(
      <TimelineRow
        item={row}
        renderAuthNeeded={(value) => <button>Review {value.providerDomain} inline</button>}
      />,
    );
    expect(custom.container.textContent).toContain("Review linear.app inline");
    expect(custom.container.textContent).not.toContain("This tool call wasn't replayed");
    await custom.unmount();
    const fallback = await renderComponent(
      <TimelineRow item={row} renderAuthNeeded={() => undefined} onReconnect={() => {}} />,
    );
    expect(fallback.container.textContent).toContain("Connect Linear");
    await fallback.unmount();
  });

  test("renders a capability recommendation as ungranted access with one review action", async () => {
    let selected = "";
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          source: "capability",
          providerDomain: "github.com",
          capability: {
            id: "api:github-app",
            name: "GitHub App",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "Use the repositories selected for this workspace.",
            requiredVariables: [],
          },
        })}
        onReconnect={(item) => {
          selected = item.capability?.id ?? "";
        }}
      />,
    );
    await flush();

    expect(r.container.textContent).toContain("Connect GitHub App");
    expect(r.container.textContent).toContain("Provider: github.com");
    expect(r.container.textContent).toContain("No access has been granted");
    expect(r.container.textContent).not.toContain("wasn't replayed");
    await act(async () => {
      r.container
        .querySelector("button")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(selected).toBe("api:github-app");
    await r.unmount();
  });

  test("an agent's request to connect a new account offers to connect, never to reconnect", async () => {
    // The stock conversation's fallback row for an agent's catalog request
    // (for example in an embedded chat that cannot show the connect card).
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          source: "capability",
          reason: "expired",
          providerDomain: "calendar.example.com",
          capability: {
            id: "mcp:example-calendar",
            name: "Example Calendar",
            kind: "mcp",
            source: "library",
            action: "connect",
            rationale: "To read your calendar for this week.",
            requiredVariables: [],
          },
        })}
        onReconnect={() => {}}
      />,
    );
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Connect Example Calendar");
    expect(text).toContain("No access has been granted");
    expect(text).not.toMatch(/reconnect/i);
    expect(
      [...r.container.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Connect",
      ),
    ).toBe(true);
    await r.unmount();
  });

  test("says a missing connection starts a new-message retry rather than replaying the call", async () => {
    const r = await renderComponent(<TimelineRow item={authNeededItem()} />);
    await flush();

    expect(r.container.textContent).toContain("Connect Linear");
    expect(r.container.textContent).toContain("This tool call wasn't replayed.");
    expect(r.container.textContent).toContain("send a new message to try again");
    expect(r.container.textContent).not.toContain("Reconnect Linear");

    await r.unmount();
  });

  test("pins the authorization-opening state without claiming the turn is resuming", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({ connectionId: "conn-1", reason: "expired" })}
        onReconnect={() => pending}
      />,
    );
    await flush();

    const button = r.container.querySelector("button");
    expect(button?.textContent).toContain("Reconnect");
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(button?.textContent).toContain("Opening…");
    expect(button?.hasAttribute("disabled")).toBe(true);
    expect(r.container.textContent).toContain("After reconnecting, send a new message");
    expect(r.container.textContent).not.toContain("Resuming");

    finish();
    await flush();
    await r.unmount();
  });

  test("uses only the host recovery link for host-owned auth", async () => {
    let reconnectCalls = 0;
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          authoritySource: "host",
          authorizationUrl: "https://host.example/recover",
          connectionId: "host:connection:42",
          reason: "refresh_failed",
        })}
        onReconnect={() => {
          reconnectCalls += 1;
        }}
      />,
    );
    await flush();

    expect(r.container.querySelector("button")).toBeNull();
    expect(r.container.querySelector("a")?.getAttribute("href")).toBe(
      "https://host.example/recover",
    );
    expect(reconnectCalls).toBe(0);
    await r.unmount();
  });

  test("offers no native reconnect action when a host recovery link is absent", async () => {
    const r = await renderComponent(
      <TimelineRow
        item={authNeededItem({
          authoritySource: "host",
          connectionId: "host:connection:42",
          reason: "refresh_failed",
        })}
        onReconnect={() => {
          throw new Error("host auth must not invoke the native reconnect callback");
        }}
      />,
    );
    await flush();

    expect(r.container.querySelector("button")).toBeNull();
    expect(r.container.querySelector("a")).toBeNull();
    await r.unmount();
  });
});

describe("MessageTimeline — settled turn folding", () => {
  test("auto-opens a settled turn that contains a connection recovery warning", async () => {
    resetTimelineEvents();
    const turnId = "turn-auth-warning";
    const events = [
      timelineEvent(
        "tool.auth_needed",
        {
          serverId: "mcp-linear",
          toolName: "create_issue",
          providerDomain: "linear.app",
          reason: "missing_connection",
        },
        turnId,
      ),
      timelineEvent("agent.reasoning.delta", { text: "Continuing without Linear." }, turnId),
      timelineEvent(
        "agent.message.completed",
        { text: "The unrelated work completed; Linear was unavailable." },
        turnId,
      ),
      timelineEvent("turn.completed", {}, turnId),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const disclosure = r.container.querySelector("button[aria-expanded]") as HTMLElement | null;
    expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
    expect(r.container.textContent).toContain("Connect Linear");
    expect(r.container.textContent).toContain("It isn't connected yet.");

    await r.unmount();
  });

  test("keeps generated images visible as primary output with image-specific lightbox copy", async () => {
    resetTimelineEvents();
    const artifactId = "33333333-3333-4333-8333-333333333333";
    const receipt = {
      type: "generated_image",
      artifact: {
        available: true,
        artifactId,
        kind: "generated_image",
        contentType: "image/png",
        originalBytes: 1024,
        sha256: "c".repeat(64),
        retainedAt: "2026-08-08T00:00:00.000Z",
        dimensions: { width: 1024, height: 1024 },
        retention: { policy: "workspace_file", expiresAt: null },
        retrieval: {
          method: "GET",
          path: `/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/${artifactId}/content`,
          acceptRanges: "bytes",
          maxRangeBytes: 1024 * 1024,
        },
      },
      sandboxPath: `/workspace/generated-images/generated-image-${artifactId}.png`,
    };
    const events = [
      timelineEvent("user.message", { text: "Generate a teal sphere" }),
      timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-image-1",
        name: "generate_image",
        arguments: { prompt: "A glossy teal sphere" },
        raw: {
          type: "function_call",
          name: "generate_image",
          status: "completed",
        },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-image-1", output: receipt }),
      timelineEvent("agent.message.completed", { text: "Generated the image." }),
      timelineEvent("turn.completed", {}),
    ];
    const r = await renderComponent(
      <MessageTimeline
        events={events}
        loadRetainedArtifact={async () => ({
          url: "https://objects.example/generated.png?signature=test",
        })}
      />,
    );
    await flush();
    await flush();

    expect(turnSummaryTrigger(r.container)?.getAttribute("aria-expanded")).toBe("true");
    const generatedRow = Array.from(r.container.querySelectorAll('[role="button"]')).find(
      (element) =>
        element.hasAttribute("aria-expanded") && element.textContent?.includes("Generated image"),
    );
    expect(generatedRow?.getAttribute("aria-expanded")).toBe("true");
    expect(r.container.querySelectorAll("img")).toHaveLength(1);
    expect(r.container.textContent).toContain("1024×1024");
    expect(r.container.textContent).toContain(receipt.sandboxPath);

    const expand = r.container.querySelector(
      'button[aria-label="Expand generated image"]',
    ) as HTMLButtonElement | null;
    expect(expand).not.toBeNull();
    expect(r.container.querySelector('button[aria-label="Expand screenshot"]')).toBeNull();

    await r.unmount();
  });

  test("settled turn renders one top-level chip, final answer, and folded narration", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Run the checks" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "bun test" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "first pass failed" }),
      timelineEvent("agent.message.completed", {
        text: "Narration: one fixture needs a quick patch.",
      }),
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "bun test --watch=false" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-2", output: "ok" }),
      timelineEvent("agent.message.completed", { text: "Final answer: checks are green." }),
      timelineEvent("turn.completed", {}),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    expect(turnSummaryTriggers(r.container)).toHaveLength(1);
    expect(r.container.textContent).toContain("Final answer: checks are green.");
    expect(r.container.textContent).not.toContain("Narration: one fixture needs a quick patch.");

    const trigger = turnSummaryTrigger(r.container);
    // Duration only: steps and commands are not counted.
    expect(trigger?.textContent).toBe("6s");
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(r.container.textContent).toContain("Narration: one fixture needs a quick patch.");
    // Outer turn chip + one nested chip per activity cluster split by narration.
    const afterExpand = turnSummaryTriggers(r.container);
    expect(afterExpand).toHaveLength(3);
    // Nested chips start closed — expand one to reach the command body.
    await act(async () => {
      afterExpand[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(r.container.textContent).toContain("Ran tests");

    await r.unmount();
  });

  test("held-turn commentary stays readable outside the disclosure without duplication", async () => {
    resetTimelineEvents();
    const fallback = "The child is still running; I will resume when it finishes.";
    const events = [
      timelineEvent("user.message", { text: "Wait for the child" }),
      timelineEvent("agent.message.completed", {
        text: fallback,
        phase: "commentary",
      }),
      timelineEvent("agent.toolCall.created", {
        id: "input-wait-1",
        name: "wait_for_input",
        arguments: { reason: "child still running", timeoutSeconds: 900 },
      }),
      timelineEvent("session.wait.started", { actor: "agent", reason: "child still running" }),
      timelineEvent("agent.toolCall.output", {
        id: "input-wait-1",
        output: { status: "waiting_for_input" },
      }),
      timelineEvent("agent.message.completed", { text: fallback }),
      timelineEvent("turn.completed", { output: fallback }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const trigger = turnSummaryTrigger(r.container);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(r.container.textContent?.split(fallback)).toHaveLength(2);
    expect(r.container.textContent).toContain("Waiting: child still running");

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(r.container.textContent?.split(fallback)).toHaveLength(2);
    expect(r.container.textContent).toContain("Waiting: child still running");
    expect(r.container.textContent).toContain("Waited");

    await r.unmount();
  });

  test.each([
    "streamed",
    "completed",
    "completed-before-commentary",
    "whitespace-tail",
    "opaque-tail",
  ])("a %s answer stays visible once when a trailing wait ends with empty output", async (mode) => {
    resetTimelineEvents();
    const answer = "Not yet. The browser test still times out; I have resumed the repair.";
    const events = [
      timelineEvent("user.message", { text: "Is it mergeable?" }),
      timelineEvent("agent.message.delta", { text: "Checking CI now." }),
      timelineEvent("agent.toolCall.created", {
        id: "check",
        name: "exec_command",
        arguments: { cmd: "gh pr checks" },
      }),
      timelineEvent("agent.toolCall.output", { id: "check", output: "one failure" }),
      timelineEvent("agent.message.delta", { text: answer.slice(0, 12) }),
      timelineEvent("agent.message.delta", { text: answer.slice(12) }),
      ...(mode === "streamed" || mode === "whitespace-tail" || mode === "opaque-tail"
        ? []
        : [timelineEvent("agent.message.completed", { text: answer, phase: "final_answer" })]),
      ...(mode === "whitespace-tail" || mode === "opaque-tail"
        ? [
            timelineEvent("agent.toolCall.created", {
              id: "tail",
              name: "exec_command",
              arguments: {},
            }),
            timelineEvent("agent.toolCall.output", { id: "tail", output: "ok" }),
            timelineEvent("agent.message.delta", {
              text: mode === "opaque-tail" ? "citeopaque-handle" : "  ",
            }),
          ]
        : []),
      ...(mode === "completed-before-commentary"
        ? [
            timelineEvent("agent.toolCall.created", {
              id: "follow",
              name: "exec_command",
              arguments: {},
            }),
            timelineEvent("agent.toolCall.output", { id: "follow", output: "ok" }),
            timelineEvent("agent.message.completed", {
              text: "Waiting for the worker now.",
              phase: "commentary",
            }),
          ]
        : []),
      timelineEvent("agent.toolCall.created", {
        id: "wait",
        name: "wait_for_input",
        arguments: { reason: "Repair running", timeoutSeconds: 300 },
      }),
      timelineEvent("session.wait.started", { actor: "agent", reason: "Repair running" }),
      timelineEvent("agent.toolCall.output", {
        id: "wait",
        output: { status: "waiting_for_input" },
      }),
      timelineEvent("turn.completed", { output: "" }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();
    const trigger = turnSummaryTrigger(r.container);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(r.container.textContent?.split(answer)).toHaveLength(2);
    expect(r.container.textContent).not.toContain("Checking CI now.");
    if (mode !== "completed") expect(r.container.textContent).toContain("Waiting: Repair running");
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(r.container.textContent?.split(answer)).toHaveLength(2);
    expect(r.container.textContent).toContain("Checking CI now.");
    await r.unmount();
  });

  test("empty wait turns keep their durable reason outside the collapsed steps", async () => {
    resetTimelineEvents();
    const reason = "Two delegated reviews are still running.";
    const events = [
      timelineEvent("user.message", { text: "Wait for the reviews" }),
      timelineEvent("agent.toolCall.created", {
        id: "input-wait-1",
        name: "wait_for_input",
        arguments: { reason, timeoutSeconds: 3600 },
      }),
      timelineEvent("session.wait.started", {
        actor: "agent",
        waitTurnId: "turn-1",
        deadlineAt: "2026-06-10T13:00:00.000Z",
        reason,
      }),
      timelineEvent("agent.toolCall.output", {
        id: "input-wait-1",
        output: { status: "waiting_for_input" },
      }),
      timelineEvent("agent.message.completed", { text: "" }),
      timelineEvent("turn.completed", { output: "" }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const trigger = turnSummaryTrigger(r.container);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(r.container.textContent).toContain(`Waiting: ${reason}`);
    expect(r.container.textContent?.split(reason)).toHaveLength(2);
    const visibleOutcome = Array.from(
      r.container.querySelectorAll('[data-og-recorded-outcome="wait"]'),
    ).find((element) => element.textContent?.includes(`Waiting: ${reason}`));
    expect(visibleOutcome).not.toBeUndefined();
    expect(visibleOutcome?.tagName).toBe("DETAILS");
    expect(visibleOutcome?.hasAttribute("open")).toBe(false);
    expect(visibleOutcome?.querySelector("summary")?.textContent).not.toContain(reason);
    expect(visibleOutcome?.getAttribute("role")).toBe("note");
    // An open wait says since when; no delegated workers are known here.
    expect(visibleOutcome?.querySelector("summary")?.textContent).toStartWith("Waiting · since ");
    expect(visibleOutcome?.querySelector("time")?.getAttribute("datetime")).toBe(
      events[2]!.occurredAt,
    );
    // A wait from an earlier day keeps its date, so it never reads as current.
    expect(visibleOutcome?.querySelector("time")?.textContent).toContain(
      String(new Date(events[2]!.occurredAt).getFullYear()),
    );

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(visibleOutcome?.isConnected).toBe(true);
    expect(r.container.textContent).toContain("Waited");

    await r.unmount();
  });

  test("live turn activity keeps an open TurnSummary shell (no remount on settle)", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Run the checks" }),
      timelineEvent("agent.reasoning.delta", { text: "Checking the suite." }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "bun test" },
      }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} status="running" />);
    await flush();

    // Same shell while live so mid-turn fold only collapses — it does not
    // remount a bare rail into a brand-new steps wrapper (that was the yank).
    const trigger = turnSummaryTrigger(r.container);
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("data-state")).toBe("open");
    expect(r.container.textContent).toContain("Checking the suite.");

    await r.unmount();
  });

  test("waiting prompts stay out of the timeline until their turn begins", async () => {
    resetTimelineEvents();
    const pendingEvents = [
      timelineEvent("user.message", { text: "Follow up after this turn" }, null),
      timelineEvent(
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "timeline-evt-1", source: "user" },
        "turn-b",
      ),
    ];
    const pending = await renderComponent(<MessageTimeline events={pendingEvents} />);
    await flush();

    expect(pending.container.textContent).not.toContain("Follow up after this turn");
    expect(pending.container.textContent).not.toContain("queued");
    await pending.unmount();

    resetTimelineEvents();
    const anchoredEvents = [
      timelineEvent("user.message", { text: "Follow up after this turn" }, null),
      timelineEvent(
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "timeline-evt-1", source: "user" },
        "turn-b",
      ),
      timelineEvent("turn.started", { triggerEventId: "timeline-evt-1" }, "turn-b"),
    ];
    const anchored = await renderComponent(<MessageTimeline events={anchoredEvents} />);
    await flush();

    expect(anchored.container.textContent).toContain("Follow up after this turn");
    expect(anchored.container.textContent).not.toContain("queued");
    await anchored.unmount();
  });

  test("duration facet renders when the settled turn lasts at least one second", async () => {
    resetTimelineEvents();
    const start = Date.UTC(2024, 5, 10, 12, 0, 0);
    const events = [
      timelineEventAt(
        "user.message",
        { text: "Run the checks" },
        new Date(start).toISOString(),
        null,
      ),
      timelineEventAt(
        "agent.toolCall.created",
        { id: "call-1", name: "exec_command", arguments: { cmd: "bun test" } },
        new Date(start + 1000).toISOString(),
      ),
      timelineEventAt(
        "agent.toolCall.output",
        { id: "call-1", output: "ok" },
        new Date(start + 2000).toISOString(),
      ),
      timelineEventAt(
        "agent.message.completed",
        { text: "Done." },
        new Date(start + 290000).toISOString(),
      ),
      timelineEventAt("turn.completed", {}, new Date(start + 301000).toISOString()),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    expect(turnSummaryTrigger(r.container)?.textContent).toContain("5m");

    await r.unmount();
  });

  test("duration facet stays hidden below one second", async () => {
    resetTimelineEvents();
    const start = Date.UTC(2024, 5, 10, 12, 0, 0);
    const events = [
      timelineEventAt(
        "user.message",
        { text: "Run the checks" },
        new Date(start).toISOString(),
        null,
      ),
      timelineEventAt(
        "agent.toolCall.created",
        { id: "call-1", name: "exec_command", arguments: { cmd: "bun test" } },
        new Date(start + 100).toISOString(),
      ),
      timelineEventAt(
        "agent.toolCall.output",
        { id: "call-1", output: "ok" },
        new Date(start + 200).toISOString(),
      ),
      timelineEventAt("turn.completed", {}, new Date(start + 999).toISOString()),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    expect(turnSummaryTrigger(r.container)?.textContent).not.toContain("1s");

    await r.unmount();
  });

  test("failed turns start expanded and show the failure text on the summary chip", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Deploy preview" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "helm upgrade preview ./chart" },
      }),
      timelineEvent("turn.failed", { error: "provider down" }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const trigger = turnSummaryTrigger(r.container);
    expect(trigger?.getAttribute("data-state")).toBe("open");
    // Unclassified text is a diagnostic: the chip names the outcome and keeps
    // the recorded text as its hover title, never as visible chip text.
    expect(trigger?.textContent).toContain("The turn stopped unexpectedly");
    expect(trigger?.textContent).not.toContain("provider down");
    expect(trigger?.querySelector('[title="provider down"]')).not.toBeNull();

    await r.unmount();
  });

  test("copy written for people stays on the failed summary chip", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Deploy preview" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "helm upgrade preview ./chart" },
      }),
      timelineEvent("turn.failed", {
        code: "mcp_server_unavailable",
        error: "The GitHub connection is unavailable.",
      }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const trigger = turnSummaryTrigger(r.container);
    expect(trigger?.textContent).toContain("The GitHub connection is unavailable.");
    expect(trigger?.querySelector("[title]")).toBeNull();

    await r.unmount();
  });

  test("completed clusters of a RUNNING turn fold behind neutral chips; the live tail stays bare", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Do a long job" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat step-one.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
      timelineEvent("agent.message.delta", { text: "Step one done, moving on." }),
      timelineEvent("agent.message.completed", { text: "Step one done, moving on." }),
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "cat step-two.md" },
      }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} status="running" />);
    await flush();

    const triggers = turnSummaryTriggers(r.container);
    // Settled cluster chip + live-open shell for the running tail (same shell
    // type so settle never remounts bare rail → wrapper).
    expect(triggers).toHaveLength(2);
    const settled = triggers.find((node) => node.getAttribute("data-state") === "closed");
    const live = triggers.find((node) => node.getAttribute("data-state") === "open");
    expect(settled).toBeTruthy();
    expect(live).toBeTruthy();
    expect(settled?.querySelectorAll("svg")).toHaveLength(1);
    // Settled activity stays neutral even while a later cluster is running.
    expect(settled?.querySelector(".animate-og-pulse")).toBeNull();
    // The live tail stays expanded: its command is visible without expanding.
    expect(r.container.textContent).toContain("step-two.md");
    // The folded cluster's contents are NOT in the DOM until expanded.
    expect(r.container.textContent).not.toContain("step-one.md");

    await r.unmount();
  });

  test("a cluster paused for approval does NOT fold — the reader needs the context in view", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Deploy it" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat deploy-plan.txt" },
      }),
      timelineEvent("session.requiresAction", {}),
    ];
    const r = await renderComponent(<MessageTimeline events={events} status="requires_action" />);
    await flush();

    // The waiting notice follows the cluster, but a notice is not agent
    // PROGRESS — the paused work stays expanded next to the approval ask.
    // Live shell chip is present and open (not collapsed).
    const triggers = turnSummaryTriggers(r.container);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.getAttribute("data-state")).toBe("open");
    expect(r.container.textContent).toContain("deploy-plan.txt");
    expect(r.container.textContent).toContain("Approval needed");

    await r.unmount();
  });

  test("readable turns carry a live approval wait in the header, not a second banner", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Deploy it" }),
      timelineEvent("turn.started", {}),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat deploy-plan.txt" },
      }),
      timelineEvent("session.requiresAction", {}),
    ];
    const r = await renderComponent(
      <MessageTimeline events={events} status="requires_action" turnSummary={{ rolling: true }} />,
    );
    await flush();

    // The host's approval surface is the one place to decide.
    expect(r.container.textContent).toContain("Waiting for you");
    expect(r.container.textContent).not.toContain("Approval needed");

    await r.unmount();
  });

  test("a STREAMING cluster never folds while another prompt waits outside the timeline", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Do a long job" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat step-one.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
      timelineEvent("agent.message.delta", { text: "Step one done, moving on." }),
      timelineEvent("agent.message.completed", { text: "Step one done, moving on." }),
      // The ACTIVE cluster: tool call still running (no output yet).
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "cat step-two-running.md" },
      }),
      // The queued follow-up remains exclusively in the prompt queue. Its
      // absence from the timeline must not make the live cluster fold.
      timelineEvent("user.message", { text: "queued follow-up" }, null),
      timelineEvent(
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "timeline-evt-7", source: "user" },
        "turn-b",
      ),
    ];
    const r = await renderComponent(<MessageTimeline events={events} status="running" />);
    await flush();

    // Settled first cluster folded; running cluster keeps an open live shell.
    const triggers = turnSummaryTriggers(r.container);
    expect(triggers).toHaveLength(2);
    expect(triggers.some((node) => node.getAttribute("data-state") === "open")).toBe(true);
    expect(r.container.textContent).toContain("step-two-running.md");
    expect(r.container.textContent).not.toContain("queued follow-up");

    await r.unmount();
  });

  test("when the running turn settles, live-cluster chips give way to the single turn fold", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Do a long job" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat step-one.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
      timelineEvent("agent.message.delta", { text: "Step one done, moving on." }),
      timelineEvent("agent.message.completed", { text: "Step one done, moving on." }),
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "cat step-two.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-2", output: "ok" }),
      timelineEvent("agent.message.completed", { text: "All finished." }),
      timelineEvent("turn.completed", {}),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const triggers = turnSummaryTriggers(r.container);
    // Bulk/history paint: no settle beat — one settled OUTER chip. Successful
    // summaries are intentionally quiet, so only the disclosure chevron remains;
    // the final answer sits outside it.
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.querySelectorAll("svg")).toHaveLength(1);
    expect(r.container.textContent).toContain("All finished.");

    await r.unmount();
  });

  test("live activity→turn wrap remounts a settle-open chip (no insta-collapse)", async () => {
    resetTimelineEvents();
    const midTurn = [
      timelineEvent("user.message", { text: "Do a long job" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat step-one.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
      timelineEvent("agent.message.completed", { text: "Mid-turn checkpoint" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "cat step-two.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-2", output: "ok" }),
      timelineEvent("agent.message.completed", { text: "All finished." }),
    ];
    const r = await renderComponent(<MessageTimeline events={midTurn} status="running" />);
    // One frame passes, clearing the initial bulk-paint marker, so the
    // completion below arrives live.
    await flush(16);
    // Two live/settling cluster chips before turn.completed.
    expect(turnSummaryTriggers(r.container).length).toBeGreaterThanOrEqual(1);

    await r.rerender(
      <MessageTimeline events={[...midTurn, timelineEvent("turn.completed", {})]} status="idle" />,
    );
    await flush();

    const triggers = turnSummaryTriggers(r.container);
    const outer = triggers[0];
    expect(outer).not.toBeNull();
    // Fresh turn key + settleFold: open during the beat, not snapped shut.
    expect(outer?.getAttribute("data-state")).toBe("open");
    expect(outer?.className ?? "").toContain("animate-og-settle-chip");
    // Settle beat keeps nested structure (force-open) — never flat-map to bare
    // rails (that flash made clusters look unordered then re-nest on expand).
    expect(triggers).toHaveLength(3);
    expect(triggers.slice(1).every((t) => t.getAttribute("data-state") === "open")).toBe(true);
    expect(r.container.textContent).toContain("Mid-turn checkpoint");
    expect(r.container.textContent).toContain("step-one.md");

    // The outer fold closes after its beat but remains in settle choreography
    // through the slow collapse. Assert that durable state on the trigger, not
    // Radix Presence's transient nested DOM: Bun's native shard runner may
    // release happy-dom's CSS-only exit subtree immediately.
    await flush(1150);
    expect(outer?.getAttribute("data-state")).toBe("closed");
    expect(outer?.className ?? "").toContain("animate-og-settle-chip");

    // Settle chrome clears after the slow collapse; nested remount closed.
    await flush(900);
    expect(outer?.getAttribute("data-state")).toBe("closed");
    const afterChrome = turnSummaryTriggers(r.container);
    // Presence may keep closed content mounted briefly — nested must be closed.
    expect(afterChrome[0]).toBe(outer);
    expect(afterChrome.slice(1).every((t) => t.getAttribute("data-state") === "closed")).toBe(true);

    await act(async () => {
      outer?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const expanded = turnSummaryTriggers(r.container);
    // Outer + two nested cluster chips once the reader opens the settled turn.
    expect(expanded).toHaveLength(3);
    expect(expanded.slice(1).every((t) => t.getAttribute("data-state") === "closed")).toBe(true);
    expect(r.container.textContent).toContain("Mid-turn checkpoint");
    expect(r.container.textContent).not.toContain("step-one.md");

    await r.unmount();
  });

  test("a cluster that finished its settle fold stays closed as siblings append and the turn wraps", async () => {
    resetTimelineEvents();
    // Grand finale choreography, streamed live: tool marathon → narration
    // (cluster one settle-folds) → more tools → finale text (cluster two
    // settle-folds) → turn.completed (wrap). Nothing that already settled
    // closed may reopen at any point.
    const phase1 = [
      timelineEvent("user.message", { text: "Grand finale" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "cat step-one.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
    ];
    const r = await renderComponent(<MessageTimeline events={phase1} status="running" />);
    await flush();
    let triggers = turnSummaryTriggers(r.container);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.getAttribute("data-state")).toBe("open");

    // Narration arrives → cluster one runs its full settle choreography.
    const phase2 = [
      ...phase1,
      timelineEvent("agent.message.completed", { text: "Mid-turn checkpoint" }),
    ];
    await r.rerender(<MessageTimeline events={phase2} status="running" />);
    await flush(2200);
    triggers = turnSummaryTriggers(r.container);
    expect(triggers[0]?.getAttribute("data-state")).toBe("closed");

    // More tools append below: the settled cluster must stay closed.
    const phase3 = [
      ...phase2,
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "cat step-two.md" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-2", output: "ok" }),
    ];
    await r.rerender(<MessageTimeline events={phase3} status="running" />);
    await flush();
    triggers = turnSummaryTriggers(r.container);
    expect(triggers).toHaveLength(2);
    expect(triggers[0]?.getAttribute("data-state")).toBe("closed");
    expect(triggers[1]?.getAttribute("data-state")).toBe("open");

    // Finale text folds cluster two the same way.
    const phase4 = [...phase3, timelineEvent("agent.message.completed", { text: "All finished." })];
    await r.rerender(<MessageTimeline events={phase4} status="running" />);
    await flush(2200);
    triggers = turnSummaryTriggers(r.container);
    expect(triggers.every((t) => t.getAttribute("data-state") === "closed")).toBe(true);

    // Snappy close: the turn wraps. The NEW outer chip takes its one settle
    // beat, but the clusters that already settled closed must not reopen —
    // force-opening them here was the "already-collapsed cluster auto-expands
    // at the end" bug.
    await r.rerender(
      <MessageTimeline events={[...phase4, timelineEvent("turn.completed", {})]} status="idle" />,
    );
    await flush();
    triggers = turnSummaryTriggers(r.container);
    expect(triggers).toHaveLength(3);
    const outer = triggers[0];
    expect(outer?.getAttribute("data-state")).toBe("open");
    expect(outer?.className ?? "").toContain("animate-og-settle-chip");
    expect(triggers.slice(1).every((t) => t.getAttribute("data-state") === "closed")).toBe(true);
    // Narration (visible pre-wrap) rides the beat; folded step rows do not.
    expect(r.container.textContent).toContain("Mid-turn checkpoint");
    expect(r.container.textContent).not.toContain("step-one.md");

    // Through the collapse and after chrome clears: everything stays closed.
    await flush(2200);
    triggers = turnSummaryTriggers(r.container);
    expect(triggers[0]?.getAttribute("data-state")).toBe("closed");
    expect(triggers.slice(1).every((t) => t.getAttribute("data-state") === "closed")).toBe(true);

    await r.unmount();
  }, 15_000);

  test("a failed turn keeps nested cluster chips quiet under the outer failure", async () => {
    resetTimelineEvents();
    const events = [
      timelineEvent("user.message", { text: "Deploy preview" }),
      timelineEvent("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "helm dep update" },
      }),
      timelineEvent("agent.toolCall.output", { id: "call-1", output: "ok" }),
      timelineEvent("agent.message.delta", { text: "Dependencies ready, deploying now." }),
      timelineEvent("agent.message.completed", { text: "Dependencies ready, deploying now." }),
      timelineEvent("agent.toolCall.created", {
        id: "call-2",
        name: "exec_command",
        arguments: { cmd: "helm upgrade preview ./chart" },
      }),
      timelineEvent("turn.failed", { error: "provider down" }),
    ];
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();

    const triggers = turnSummaryTriggers(r.container);
    // Outer owns the loud failure (auto-open). Nested cluster chips stay bare /
    // closed — no repeated failure text, two calm sub-expands for the two clusters.
    expect(triggers).toHaveLength(3);
    expect(triggers[0]?.textContent ?? "").toContain("The turn stopped unexpectedly");
    expect(triggers[0]?.getAttribute("data-state")).toBe("open");
    expect(
      triggers.slice(1).every((t) => !(t.textContent ?? "").includes("stopped unexpectedly")),
    ).toBe(true);
    expect(triggers.slice(1).every((t) => t.getAttribute("data-state") === "closed")).toBe(true);

    await r.unmount();
  });
});

/* ---- Issue 2: multi-file apply_patch count ------------------------------ */

describe("ApplyPatchRenderer — multi-file with one malformed op", () => {
  // Build a raw apply_patch_call with two ops: one valid update and one that
  // will throw in v4aToGitFileDiff (content with no @@ anchor on an update).
  const raw = {
    type: "apply_patch_call",
    operations: [
      // Valid: has a proper @@ anchor.
      { type: "update_file", path: "src/good.ts", diff: "@@ -1,2 +1,2 @@\n context\n-old\n+new" },
      // Malformed: update_file with non-empty content but no @@ anchor → v4aToGitFileDiff throws.
      { type: "update_file", path: "src/bad.ts", diff: "this has no hunk anchor at all" },
    ],
  };

  test("title and preview show ops.length (2), not the parsed-only count (1)", async () => {
    const item = toolItem({
      name: "apply_patch_call",
      raw,
      status: "complete",
      output: "ok",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // The title "Edited 2 files" must be present — not "Edited 1 files".
    const titleText = r.container.textContent ?? "";
    expect(titleText).toContain("2\u00a0files");
    expect(titleText).not.toContain("Edited 1 files");

    await r.unmount();
  });

  test("the malformed op renders a raw fallback, not silent omission", async () => {
    const item = toolItem({
      name: "apply_patch_call",
      raw,
      status: "complete",
      output: "ok",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // Expand the disclosure to see the body content.
    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const bodyText = r.container.textContent ?? "";
    // The raw patch fallback label must appear for the malformed op.
    expect(bodyText.toLowerCase()).toContain("raw patch");

    await r.unmount();
  });
});

/* ---- Issue 3: exec failure NUL-storage vs generic failure --------------- */

describe("ExecRenderer — failed+empty-output distinction", () => {
  const execArgs = JSON.stringify({ cmd: "npm test" });

  test("output===undefined (no output event) → NUL-storage explanation", async () => {
    // output stays undefined: projection never received agent.toolCall.output for this call.
    const item = toolItem({
      name: "exec_command",
      arguments: execArgs,
      output: undefined,
      status: "failed",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Must mention NUL / NUL byte — the specific storage-failure explanation.
    expect(text.toLowerCase()).toContain("nul");

    await r.unmount();
  });

  test("output===null (output event arrived, empty) → generic failure, NOT NUL explanation", async () => {
    // output is null: an output event arrived (e.g. MCP isError) but with null payload.
    const item = toolItem({
      name: "exec_command",
      arguments: execArgs,
      output: null,
      status: "failed",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Must NOT claim NUL byte caused this failure.
    expect(text.toLowerCase()).not.toContain("nul");
    // Must surface a general failure signal.
    expect(text.toLowerCase()).toContain("fail");

    await r.unmount();
  });

  test("output==='' (output event arrived, empty string) → generic failure, NOT NUL explanation", async () => {
    // output is empty string: an output event arrived with error:true and empty output.
    const item = toolItem({
      name: "exec_command",
      arguments: execArgs,
      output: "",
      status: "failed",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).not.toContain("nul");
    expect(text.toLowerCase()).toContain("fail");

    await r.unmount();
  });
});

/* ---- Finding A: WebSearchRenderer — null entry in results array --------- */

describe("WebSearchRenderer — null/undefined entries in results array", () => {
  test("renders a completed open-page action as settled page activity", async () => {
    const item = toolItem({
      name: "web_search_call",
      raw: {
        type: "hosted_tool_call",
        status: "completed",
        providerData: {
          action: { type: "open_page", url: "https://openai.com/research" },
        },
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Opened web page");
    expect(text).toContain("https://openai.com/research");
    expect(text).not.toContain("query unavailable");

    await r.unmount();
  });

  test("shows an opened page without the tracking the hosted search tagged on", async () => {
    const item = toolItem({
      name: "web_search_call",
      raw: {
        type: "hosted_tool_call",
        status: "completed",
        providerData: {
          action: {
            type: "open_page",
            url: "https://example.com/rules/4-1?page=2&_t_q=which+rule&utm_source=openai",
          },
        },
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("https://example.com/rules/4-1?page=2");
    expect(text).not.toContain("utm_source");
    expect(text).not.toContain("_t_q");

    await r.unmount();
  });

  test("renders modern queries[] when deprecated singular query is absent", async () => {
    const item = toolItem({
      name: "web_search_call",
      raw: {
        type: "hosted_tool_call",
        status: "in_progress",
        providerData: {
          action: {
            type: "search",
            queries: ["hexagonal diamond lonsdaleite 2026 Nature paper"],
          },
        },
      },
      status: "running",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Searching the web");
    expect(text).toContain("hexagonal diamond lonsdaleite 2026 Nature paper");
    expect(text).not.toContain("query unavailable");

    await r.unmount();
  });

  test("renders without throwing when results contains a null entry", async () => {
    // Simulate a host-enriched output where one entry is null (untrusted data).
    const item = toolItem({
      name: "web_search_call",
      arguments: JSON.stringify({ query: "safe null test" }),
      raw: { providerData: { action: { query: "safe null test" } } },
      output: {
        results: [
          null,
          { title: "Good Result", domain: "example.com", snippet: "A real result." },
          undefined,
          { title: "Another Good", domain: "other.com", snippet: "Also real." },
        ],
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    // Must not throw during render.
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // Expand the disclosure to see the body.
    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    // The two valid entries should appear; the nulls are silently dropped.
    expect(text).toContain("Good Result");
    expect(text).toContain("Another Good");

    await r.unmount();
  });

  test("all-null results array renders the fallback note, not a crash", async () => {
    const item = toolItem({
      name: "web_search_call",
      arguments: JSON.stringify({ query: "all null" }),
      raw: { providerData: { action: { query: "all null" } } },
      output: { results: [null, null] },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // Expand.
    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    // No valid results → fallback note.
    expect(text.toLowerCase()).toContain("no list available");

    await r.unmount();
  });
});

describe("ToolSearchRenderer", () => {
  test("running shows capability query without flashing Done", async () => {
    const item = toolItem({
      name: "tool_search",
      arguments: { query: "send an email to someone", limit: 8 },
      raw: {
        type: "tool_search_call",
        call_id: "ts1",
        execution: "client",
        arguments: { query: "send an email to someone", limit: 8 },
      },
      status: "running",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    expect(Renderer.name).toBe("ToolSearchRenderer");
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Looking up tools");
    expect(text).toContain("send an email to someone");
    expect(text).not.toContain("Done");

    await r.unmount();
  });

  test("settled disclosed-tools text lists leaves with source prefix", async () => {
    const item = toolItem({
      name: "tool_search",
      arguments: { query: "email" },
      raw: { type: "tool_search_call", call_id: "ts2", execution: "client" },
      output: {
        type: "text",
        text: "Disclosed tools: codex_apps__gmail_send_email, slack__post_message",
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    expect(r.container.textContent).toContain("Looked up tools");
    expect(r.container.textContent).toContain("2\u00a0tools");

    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("gmail_send_email");
    expect(text).toContain("post_message");
    expect(text).toContain("codex_apps");
    expect(text).toContain("slack");
    expect(text).toContain("capability query: email");
    // Parsed list owns the face — no raw "Disclosed tools:" dump.
    expect(text).not.toContain("Disclosed tools:");

    await r.unmount();
  });

  test("no matches settles quietly", async () => {
    const item = toolItem({
      name: "tool_search",
      arguments: JSON.stringify({ query: "teleport to mars" }),
      output: { type: "text", text: "No matching tools found." },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    expect(r.container.textContent).toContain("No matches");

    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect((r.container.textContent ?? "").toLowerCase()).toContain("no deferred tools matched");

    await r.unmount();
  });

  test("structured tools array on output is accepted", async () => {
    const item = toolItem({
      name: "tool_search",
      arguments: { query: "calendar" },
      output: {
        tools: [
          { type: "function", name: "codex_apps__google_calendar_create_event" },
          null,
          { type: "function", name: "codex_apps__google_calendar_list_events" },
        ],
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    expect(r.container.textContent).toContain("2\u00a0tools");

    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(r.container.textContent).toContain("google_calendar_create_event");
    expect(r.container.textContent).toContain("google_calendar_list_events");

    await r.unmount();
  });
});

/* ---- Finding B: failed tool WITH non-empty output shows failure affordance */

describe("ExecRenderer — failed status with non-empty output", () => {
  const execArgs = JSON.stringify({ cmd: "make build" });

  test("failed status with non-empty output carries the failure affordance", async () => {
    // Simulate a tool that returned output but the SDK marked the call failed
    // (e.g. MCP isError:true with a non-empty error message in output).
    const item = toolItem({
      name: "exec_command",
      arguments: execArgs,
      output: "make: *** [build] Error 2\nsome build output here",
      status: "failed",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // The failure affordance must be present — either the "failed" chip text
    // or the exit-code chip. We look for "fail" to cover both cases.
    expect(text.toLowerCase()).toContain("fail");

    await r.unmount();
  });

  test("failed status with non-empty output still shows the output on expand", async () => {
    const item = toolItem({
      name: "exec_command",
      arguments: execArgs,
      output: "unique-output-marker-xyz",
      status: "failed",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // Expand.
    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    // Output still visible after expand.
    expect(text).toContain("unique-output-marker-xyz");

    await r.unmount();
  });
});

/* ---- Running-state: apply_patch_call -------------------------------------- */

describe("ApplyPatchRenderer — running state (in-flight affordance)", () => {
  const rawSingleOp = {
    type: "apply_patch_call",
    operations: [
      { type: "update_file", path: "src/foo.ts", diff: "@@ -1,2 +1,2 @@\n context\n-old\n+new" },
    ],
  };
  const rawMultiOp = {
    type: "apply_patch_call",
    operations: [
      { type: "update_file", path: "src/a.ts", diff: "@@ -1,2 +1,2 @@\n context\n-old\n+new" },
      { type: "update_file", path: "src/b.ts", diff: "@@ -1,2 +1,2 @@\n ctx\n-x\n+y" },
    ],
  };

  test("running single-op: row animates (running class) and shows in-flight copy, not 'Edited'", async () => {
    const item = toolItem({
      name: "apply_patch_call",
      raw: rawSingleOp,
      status: "running",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Must show "Applying" verb, not the settled "Edited" verb.
    expect(text).toContain("Applying");
    expect(text).not.toContain("Edited");
    // The running animation must be present on the text line.
    const shimmer = r.container.querySelector(".og-command-reel-running");
    expect(shimmer).not.toBeNull();

    await r.unmount();
  });

  test("running multi-op: row animates and shows file count as in-flight, not settled count", async () => {
    const item = toolItem({
      name: "apply_patch_call",
      raw: rawMultiOp,
      status: "running",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Title must say "Applying 2 files" (not "Edited 2 files").
    expect(text).toContain("Applying");
    expect(text).toContain("2");
    expect(text).not.toContain("Edited");
    const shimmer = r.container.querySelector(".og-command-reel-running");
    expect(shimmer).not.toBeNull();

    await r.unmount();
  });

  test("settled apply_patch still shows 'Edited' (regression guard)", async () => {
    const item = toolItem({
      name: "apply_patch_call",
      raw: rawSingleOp,
      status: "complete",
      output: "ok",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Edited");
    expect(text).not.toContain("Applying");

    await r.unmount();
  });

  test("Codex function-tool { patch } shape uses the specialized renderer", async () => {
    const freeform = [
      "*** Begin Patch",
      "*** Update File: src/hello.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    const item = toolItem({
      name: "apply_patch",
      raw: {
        type: "function_call",
        name: "apply_patch",
        arguments: JSON.stringify({ patch: freeform }),
      },
      arguments: JSON.stringify({ patch: freeform }),
      status: "complete",
      output: "Patch applied.",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Edited");
    expect(text).toContain("hello.ts");
    // Must not fall through to GenericRenderer chrome.
    expect(text).not.toMatch(/Apply patch/i);
    expect(r.container.textContent).not.toContain("Arguments");

    await r.unmount();
  });
});

/* ---- Running-state: write_stdin ------------------------------------------- */

describe("WriteStdinRenderer — running state (in-flight affordance)", () => {
  test("running write_stdin: row animates and shows 'sending…', not settled 'sent'", async () => {
    const item = toolItem({
      name: "write_stdin",
      arguments: JSON.stringify({ session_id: "sess-42", chars: "ls\n" }),
      status: "running",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Must show in-flight copy.
    expect(text.toLowerCase()).toContain("sending");
    // Must NOT show the settled "sent" copy.
    expect(text).not.toContain("sent");
    // Running animation must be on the text line.
    const shimmer = r.container.querySelector(".og-command-reel-running");
    expect(shimmer).not.toBeNull();

    await r.unmount();
  });

  test("settled write_stdin shows 'sent' copy (regression guard)", async () => {
    const item = toolItem({
      name: "write_stdin",
      arguments: JSON.stringify({ session_id: "sess-42", chars: "ls\n" }),
      status: "complete",
      output: "",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).toContain("sent");

    await r.unmount();
  });
});

/* ---- Running-state: view_image -------------------------------------------- */

describe("ViewImageRenderer — running state (in-flight affordance)", () => {
  test("running view_image: row animates (not settled); body shows 'reading' copy on expand", async () => {
    const item = toolItem({
      name: "view_image",
      arguments: JSON.stringify({ path: "/tmp/screenshot.png" }),
      status: "running",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    // Running animation must be present on the text line — this is the in-flight signal.
    const shimmer = r.container.querySelector(".og-command-reel-running");
    expect(shimmer).not.toBeNull();

    // Expand the row to see the body note.
    const trigger = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).toContain("reading");

    await r.unmount();
  });
});

/* ---- Running-state: environment_set_variable ------------------------------ */

describe("SecretSetRenderer — running state (in-flight affordance)", () => {
  test("running environment_set_variable: row animates and shows 'setting…'", async () => {
    const item = toolItem({
      name: "environment_set_variable",
      arguments: JSON.stringify({ name: "MY_SECRET", value: "hunter2" }),
      status: "running",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).toContain("setting");
    // Settled copy "write-only · never returned" must NOT appear during in-flight.
    expect(text).not.toContain("write-only");
    const shimmer = r.container.querySelector(".og-command-reel-running");
    expect(shimmer).not.toBeNull();

    await r.unmount();
  });

  test("settled environment_set_variable confirms exact value preservation", async () => {
    const item = toolItem({
      name: "environment_set_variable",
      arguments: JSON.stringify({ name: "MY_SECRET", value: "hunter2" }),
      status: "complete",
      output: "ok",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).toContain("exact value preserved");
    expect(text.toLowerCase()).not.toContain("write-only");

    await r.unmount();
  });

  // Fix 2: failed environment_set_variable must show failure affordance, NOT success copy
  test("failed environment_set_variable shows failed affordance, NOT write-only success copy", async () => {
    const item = toolItem({
      name: "environment_set_variable",
      arguments: JSON.stringify({ name: "MY_SECRET", value: "hunter2" }),
      status: "failed",
      output: "permission denied",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    // Must surface the failure affordance.
    expect(text.toLowerCase()).toContain("fail");
    // Must NOT show the success "write-only" copy.
    expect(text.toLowerCase()).not.toContain("write-only");
    // The error output must be accessible.
    expect(text).toContain("permission denied");

    await r.unmount();
  });

  test("failed environment_set_variable with no output shows generic failure, NOT write-only copy", async () => {
    const item = toolItem({
      name: "environment_set_variable",
      arguments: JSON.stringify({ name: "MY_SECRET", value: "hunter2" }),
      status: "failed",
      output: undefined,
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text.toLowerCase()).toContain("fail");
    expect(text.toLowerCase()).not.toContain("write-only");

    await r.unmount();
  });
});

/* ---- Fix 1: SandboxRow — failed chip ---------------------------------------- */

function sandboxItem(overrides: Partial<SandboxItem>): SandboxItem {
  return {
    kind: "sandbox",
    id: "sb-1",
    turnId: "turn-1",
    name: "exec",
    command: "terraform apply",
    output: "",
    status: "complete",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("SandboxRow — failed chip", () => {
  test("a failed sandbox item shows the failed chip (not just the red icon tone)", async () => {
    const item = sandboxItem({ status: "failed", output: "connection refused" });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();

    const text = r.container.textContent ?? "";
    // The "failed" chip text must appear in the collapsed row.
    expect(text.toLowerCase()).toContain("failed");

    await r.unmount();
  });

  test("a complete sandbox item does NOT show a failed chip (regression guard)", async () => {
    const item = sandboxItem({ status: "complete" });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();

    const text = r.container.textContent ?? "";
    // No failure chip for a successful op.
    expect(text.toLowerCase()).not.toContain("failed");

    await r.unmount();
  });

  test("sandbox establishment says whether the box was reattached", async () => {
    const item = sandboxItem({
      name: "sandbox.provision",
      status: "complete",
      origin: "resumed",
    });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();

    expect(r.container.textContent ?? "").toContain("Sandbox reattached");

    await r.unmount();
  });
});

describe("StartupPhaseRow", () => {
  test("a failed step keeps its recorded error behind Details, not in its title", async () => {
    const detail = "This compute sandbox's agent is too old (capabilities.op_release).";
    const item: StartupPhaseItem = {
      kind: "startup-phase",
      id: "sandbox-failed",
      turnId: "turn-failed",
      phase: "sandbox",
      status: "failed",
      detail,
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(1000).toISOString(),
      durationMs: 1000,
      outcome: null,
      occurredAt: new Date(0).toISOString(),
    };
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    const row = r.container.querySelector<HTMLElement>('[role="button"][data-status="failed"]');
    expect(row?.textContent ?? "").toContain("Sandbox didn’t start");
    expect(r.container.textContent ?? "").not.toContain(detail);
    expect(row?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => row!.click());
    expect(r.container.textContent ?? "").toContain("Details");
    expect(r.container.textContent ?? "").toContain(detail);
    await r.unmount();

    // A host that hides raw technical detail keeps the row a plain status.
    const { ToolDetailsProvider } = await import("../src/timeline/tool-details");
    const plain = await renderComponent(
      <ToolDetailsProvider value="plain">
        <ActivityRail items={[item]} />
      </ToolDetailsProvider>,
    );
    await flush();
    expect(plain.container.querySelector('[role="button"][data-status="failed"]')).toBeNull();
    expect(plain.container.textContent ?? "").toContain("Sandbox didn’t start");
    expect(plain.container.textContent ?? "").not.toContain(detail);
    await plain.unmount();
  });

  test("names a sandbox rotation wait", async () => {
    const item: StartupPhaseItem = {
      kind: "startup-phase",
      id: "rotation-wait",
      turnId: "turn-rotation",
      phase: "sandbox",
      status: "cancelled",
      blockedReason: "rotation_in_progress",
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(1000).toISOString(),
      durationMs: 1000,
      outcome: null,
      occurredAt: new Date(0).toISOString(),
    };
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    expect(r.container.textContent ?? "").toContain("Waiting for sandbox rotation");
    expect(r.container.textContent ?? "").not.toContain("Sandbox startup interrupted");
    await r.unmount();
  });

  test("a running setup step names its environment and counts up while it runs", async () => {
    setStartupDetails(true);
    const startedAt = new Date(Date.now() - 41_500).toISOString();
    const running: StartupPhaseItem = {
      kind: "startup-phase",
      id: "rig-running",
      turnId: "turn-setup",
      phase: "rig",
      status: "running",
      subject: "cloudgeni",
      startedAt,
      completedAt: null,
      durationMs: null,
      outcome: null,
      occurredAt: startedAt,
    };
    const r = await renderComponent(<ActivityRail items={[running]} />);
    try {
      await flush();
      const text = () => r.container.textContent ?? "";
      // The time runs in the title, as in the turn header; no gutter chip.
      expect(text()).toContain("Setting up cloudgeni · 41s");
      await flush(1_100);
      expect(text()).toContain("Setting up cloudgeni · 42s");

      // Settled, the step shows its recorded duration and the ordinary title.
      await r.rerender(
        <ActivityRail
          items={[
            {
              ...running,
              status: "complete",
              completedAt: new Date().toISOString(),
              durationMs: 66_400,
            },
          ]}
        />,
      );
      await flush();
      expect(text()).toContain("Sandbox Environment ready");
      expect(text()).not.toContain("·");
      expect(text()).toContain("1m 06s");
    } finally {
      await r.unmount();
      setStartupDetails(false);
    }
  });

  beforeEach(() => setStartupDetails(true));
  afterEach(() => setStartupDetails(false));

  test("rotation recovery replaces neutral preparation waits with successful startup", async () => {
    const firstAttemptId = "566d06b5-006d-48b8-9e54-9c2f0fc1b28c";
    const recoveredAttemptId = "e77d3179-b001-4b0b-a0a8-6e6443a164a7";
    const receipt = (type: string, payload: unknown, attemptId = firstAttemptId) => ({
      ...timelineEvent(type, payload),
      turnAttemptId: attemptId,
    });
    const waiting = [
      receipt("turn.startup.phase.started", { phase: "model_preparation" }),
      receipt("sandbox.operation.started", { name: "sandbox.provision" }),
      receipt("sandbox.operation.failed", {
        name: "sandbox.provision",
        retryable: true,
        failureCode: "rotation_in_progress",
        failureStage: "lifecycle_wait",
        failureCategory: "drain_capture_wait",
        expectedTransition: true,
      }),
      receipt("turn.startup.phase.failed", { phase: "model_preparation", durationMs: 3_000 }),
      receipt("turn.recovery.requested", { reason: "sandbox_deadline_rotation" }),
    ];
    const r = await renderComponent(<MessageTimeline events={waiting} status="running" />);
    try {
      await flush();

      expect(r.container.textContent).toContain("Waiting for sandbox rotation");
      expect(r.container.textContent).not.toContain("Runtime/model preparation failed");
      expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(0);
      expect(r.container.querySelectorAll(".text-og-status-failed")).toHaveLength(0);

      await r.rerender(
        <MessageTimeline
          events={[
            ...waiting,
            receipt("turn.started", {}, recoveredAttemptId),
            receipt(
              "turn.startup.phase.started",
              { phase: "model_preparation" },
              recoveredAttemptId,
            ),
            receipt("sandbox.operation.started", { name: "sandbox.provision" }, recoveredAttemptId),
            receipt(
              "sandbox.operation.completed",
              { name: "sandbox.provision", origin: "resumed" },
              recoveredAttemptId,
            ),
            receipt(
              "turn.startup.phase.completed",
              { phase: "model_preparation", durationMs: 500 },
              recoveredAttemptId,
            ),
            receipt("agent.model.request", { phase: "started" }, recoveredAttemptId),
            receipt(
              "agent.model.request",
              { phase: "first_byte", durationMs: 125 },
              recoveredAttemptId,
            ),
            receipt("turn.completed", { output: "Ready." }, recoveredAttemptId),
          ]}
          status="idle"
        />,
      );
      await flush();
      expect(r.container.textContent).toContain("Ready.");
      // The startup-only turn folds behind its duration.
      const summary = turnSummaryTrigger(r.container);
      expect(summary?.textContent).toBe("6s");
      expect(summary?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => summary?.click());
      await flush();
      expect(r.container.textContent).toContain("Model request dispatched");
      expect(r.container.textContent).toContain("Sandbox reattached");
      expect(r.container.textContent).not.toContain("Waiting for sandbox rotation");
      expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(0);
    } finally {
      await r.unmount();
    }
  });

  test("actual preparation and provider failures retain red failure rows", async () => {
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("turn.startup.phase.failed", {
            phase: "model_preparation",
            durationMs: 500,
            expectedTransition: false,
            error: "Model request rejected",
          }),
          timelineEvent("agent.model.request", { phase: "started" }),
          timelineEvent("agent.model.request", { phase: "failed", durationMs: 125 }),
        ]}
        status="failed"
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Runtime/model preparation failed");
    expect(r.container.textContent).toContain("Model didn’t respond");
    expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(2);
    expect(r.container.querySelectorAll(".text-og-status-failed").length).toBeGreaterThan(0);
    await r.unmount();
  });

  test("compacting before the first model request is a calm step, not a preparation failure", async () => {
    const attemptId = "0c4d3b8e-5f7a-4e21-9d6c-2b8a1f3e7c90";
    const receipt = (type: string, payload: unknown) => ({
      ...timelineEvent(type, payload),
      turnAttemptId: attemptId,
    });
    const compacting = [
      receipt("turn.started", {}),
      receipt("turn.startup.phase.started", { phase: "model_preparation" }),
      receipt("turn.startup.phase.failed", {
        phase: "model_preparation",
        durationMs: 145,
        expectedTransition: true,
        failureCategory: "context_compaction",
        failureStage: "context_compaction",
        failureCode: "compaction_required",
        retryable: true,
      }),
      receipt("session.context.compaction.started", { trigger: "threshold" }),
    ];
    const r = await renderComponent(<MessageTimeline events={compacting} status="running" />);
    try {
      // One frame passes, so the retried request below arrives live.
      await flush(16);
      expect(r.container.textContent).toContain("Compacting conversation first");
      expect(r.container.textContent).not.toContain("Runtime/model preparation failed");
      expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(0);
      expect(r.container.querySelectorAll(".text-og-status-failed")).toHaveLength(0);

      // The same attempt reopens preparation for the retried request.
      await r.rerender(
        <MessageTimeline
          events={[
            ...compacting,
            receipt("session.context.compacted", { trigger: "threshold" }),
            receipt("turn.startup.phase.started", { phase: "model_preparation" }),
            receipt("turn.startup.phase.completed", { phase: "model_preparation", durationMs: 90 }),
            receipt("agent.model.request", { phase: "started" }),
            receipt("agent.model.request", { phase: "first_byte", durationMs: 125 }),
            receipt("turn.completed", { output: "Continued." }),
          ]}
          status="idle"
        />,
      );
      await flush();
      expect(r.container.textContent).toContain("Continued.");
      // The startup-only turn folds behind its compaction facet.
      const summary = turnSummaryTrigger(r.container);
      expect(summary?.textContent).toBe("compacted");
      if (summary?.getAttribute("aria-expanded") === "false") {
        await act(async () => summary.click());
        await flush();
      }
      expect(r.container.textContent).toContain("Model request dispatched");
      expect(r.container.textContent).not.toContain("Runtime/model preparation failed");
      expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(0);
    } finally {
      await r.unmount();
    }
  });

  test("an expected preparation wait leaves a lost command failed with retained output", async () => {
    const callId = "8f71c668-a605-4291-93ef-f4e57a37a4d1";
    const command = {
      commandId: "5c81f730-9a3b-40d9-a5b4-cad84c897c73",
      status: "lost",
      reason: "provider_deadline_containment",
      exitCode: null,
      stdout: "Check started; intermediate result retained.",
    };
    const r = await renderComponent(
      <MessageTimeline
        events={[
          timelineEvent("turn.startup.phase.started", { phase: "model_preparation" }),
          timelineEvent("sandbox.operation.failed", {
            name: "sandbox.provision",
            expectedTransition: true,
            retryable: true,
            failureCode: "rotation_in_progress",
            failureStage: "lifecycle_wait",
            failureCategory: "drain_capture_wait",
          }),
          timelineEvent("turn.startup.phase.failed", {
            phase: "model_preparation",
            durationMs: 500,
          }),
          timelineEvent("agent.toolCall.created", {
            id: callId,
            name: "exec_command",
            arguments: { cmd: "bun run checks" },
          }),
          timelineEvent("agent.toolCall.output", {
            id: callId,
            error: true,
            output: JSON.stringify(command),
          }),
        ]}
        status="running"
      />,
    );
    try {
      await flush();
      expect(r.container.textContent).toContain("Waiting for sandbox rotation");
      expect(r.container.textContent).not.toContain("Runtime/model preparation failed");
      expect(r.container.querySelectorAll('[data-status="failed"]')).toHaveLength(1);
      const failed = r.container.querySelector<HTMLElement>('[data-status="failed"]');
      expect(failed?.querySelector(".text-og-status-failed")).not.toBeNull();
      await act(async () => failed?.click());
      await flush();
      expect(r.container.textContent).toContain("provider_deadline_containment");
      expect(r.container.textContent).toContain('"status":"lost"');
      expect(r.container.textContent).toContain('"exitCode":null');
      expect(r.container.textContent).toContain(command.stdout);
    } finally {
      await r.unmount();
    }
  });

  test("shows the settled phase duration and truthful sandbox origin", async () => {
    const item: StartupPhaseItem = {
      kind: "startup-phase",
      id: "startup-1",
      turnId: "turn-1",
      phase: "sandbox",
      status: "complete",
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(45_544).toISOString(),
      durationMs: 45_544,
      outcome: "restored",
      occurredAt: new Date(0).toISOString(),
    };
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();

    expect(r.container.textContent ?? "").toContain("Sandbox restored");
    expect(r.container.textContent ?? "").toContain("45.5s");

    await r.unmount();
  });

  test("makes the overlapping model-preparation parent span explicit", async () => {
    const item: StartupPhaseItem = {
      kind: "startup-phase",
      id: "startup-model-1",
      turnId: "turn-1",
      phase: "model_preparation",
      status: "complete",
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(27_500).toISOString(),
      durationMs: 27_500,
      outcome: null,
      occurredAt: new Date(0).toISOString(),
    };
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();

    const text = r.container.textContent ?? "";
    expect(text).toContain("Model request dispatched");
    expect(text).toContain(
      "Includes overlapping sandbox startup, custom environment setup, repository preparation, and runtime setup",
    );
    expect(text).toContain("27.5s");

    await r.unmount();
  });
});

function memoryItem(overrides: Partial<MemoryItem>): MemoryItem {
  return {
    kind: "memory",
    id: "mem-item-1",
    turnId: "turn-1",
    variant: "saved",
    memoryKind: "preference",
    preview: "Prefers concise prose.",
    memoryId: "mem-1",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("MemoryRow", () => {
  test("renders a neutral saved row with a human kind chip and the memory text on expand", async () => {
    const r = await renderComponent(<ActivityRail items={[memoryItem({})]} />);
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Saved to memory");
    // Human kind label, never the raw enum slug.
    expect(text).toContain("Preference");
    expect(text).not.toContain("preference");
    // A save is ordinary progress — no failure affordance.
    expect(text.toLowerCase()).not.toContain("failed");
    await r.unmount();
  });

  test("without an onMemoryClick handler the row draws no deep-link affordance", async () => {
    const r = await renderComponent(<ActivityRail items={[memoryItem({})]} />);
    await flush();
    // Expand the row so any body affordance would be present.
    const row = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(r.container.textContent ?? "").not.toContain("View in memory");
    await r.unmount();
  });

  test("with a handler, expanding shows 'View in memory' and clicking it links the saved record", async () => {
    const clicked: string[] = [];
    const r = await renderComponent(
      <ActivityRail
        items={[memoryItem({ memoryId: "mem-saved" })]}
        onMemoryClick={(id) => clicked.push(id)}
      />,
    );
    await flush();
    const row = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const link = Array.from(r.container.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("View in memory"),
    );
    expect(link).toBeTruthy();
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(clicked).toEqual(["mem-saved"]);
    await r.unmount();
  });

  test("a supersede shows old text struck vs new and deep-links the LIVE replacement record", async () => {
    const clicked: string[] = [];
    const item = memoryItem({
      variant: "corrected",
      preview: "Deploy from the release branch.",
      replacementPreview: "Deploy from main after staging.",
      memoryId: "mem-old",
      replacementMemoryId: "mem-new",
    });
    const r = await renderComponent(
      <ActivityRail items={[item]} onMemoryClick={(id) => clicked.push(id)} />,
    );
    await flush();
    expect(r.container.textContent ?? "").toContain("Updated memory");
    const row = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Deploy from the release branch.");
    expect(text).toContain("Deploy from main after staging.");
    const link = Array.from(r.container.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("View in memory"),
    );
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    // Links to the replacement (the live record), never the archived original.
    expect(clicked).toEqual(["mem-new"]);
    await r.unmount();
  });

  test("an in-place update (corrected, action 'updated', no replacement) shows the live text, not 'Archived'", async () => {
    const item = memoryItem({
      variant: "corrected",
      action: "updated",
      preview: "Prefers dark mode.",
      memoryId: "mem-upd",
    });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    const row = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Prefers dark mode.");
    expect(text).toContain("Updated in place.");
    expect(text).not.toContain("Archived");
    await r.unmount();
  });

  test("an archive (corrected, action 'archived', no replacement) shows the archived note", async () => {
    const item = memoryItem({
      variant: "corrected",
      action: "archived",
      preview: "Tried the beta once.",
      memoryId: "mem-arc",
    });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    const row = r.container.querySelector('[role="button"]') as HTMLElement | null;
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Archived.");
    expect(text).not.toContain("Updated in place.");
    await r.unmount();
  });
});

describe("turn fold — memory facet", () => {
  async function foldedTrigger(events: SessionEvent[]) {
    const r = await renderComponent(<MessageTimeline events={events} />);
    await flush();
    return { r, trigger: turnSummaryTrigger(r.container) };
  }

  test("one saved memory reads '1 memory saved'", async () => {
    resetTimelineEvents();
    const { r, trigger } = await foldedTrigger([
      timelineEvent("user.message", { text: "note it" }),
      timelineEvent("memory.saved", {
        memoryId: "mem-1",
        kind: "preference",
        preview: "A preference.",
      }),
      timelineEvent("turn.completed", {}),
    ]);
    expect(trigger?.textContent).toContain("1\u00a0memory saved");
    expect(trigger?.textContent).not.toContain("memories saved");
    await r.unmount();
  });

  test("multiple saved memories pluralize to 'N memories saved'", async () => {
    resetTimelineEvents();
    const { r, trigger } = await foldedTrigger([
      timelineEvent("user.message", { text: "note them" }),
      timelineEvent("memory.saved", { memoryId: "mem-1", kind: "preference", preview: "One." }),
      timelineEvent("memory.saved", { memoryId: "mem-2", kind: "semantic", preview: "Two." }),
      timelineEvent("turn.completed", {}),
    ]);
    expect(trigger?.textContent).toContain("2\u00a0memories saved");
    await r.unmount();
  });

  test("a correction reads '1 memory updated'", async () => {
    resetTimelineEvents();
    const { r, trigger } = await foldedTrigger([
      timelineEvent("user.message", { text: "fix it" }),
      timelineEvent("memory.corrected", {
        memoryId: "mem-1",
        kind: "decision",
        preview: "Old.",
        action: "archived",
      }),
      timelineEvent("turn.completed", {}),
    ]);
    expect(trigger?.textContent).toContain("1\u00a0memory updated");
    await r.unmount();
  });
});

describe("ask / run_on / exec collapsed previews", () => {
  test("request_human_input shows Ask + first question, not Done", async () => {
    const item = toolItem({
      name: "request_human_input",
      arguments: {
        questions: [{ id: "q1", prompt: "Which region should we deploy to?", kind: "text" }],
        allowSkip: false,
      },
      output: JSON.stringify({ requestId: "req-1", outcome: "answered" }),
      status: "complete",
    });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Ask");
    expect(text).toContain("Which region should we deploy to?");
    expect(text).not.toContain("Done");
    expect(text).not.toContain("Request human input");
    await r.unmount();
  });

  test("run_on shows machine name from tool output + exec gist", async () => {
    const item = toolItem({
      name: "run_on",
      arguments: {
        target: "sandbox-abc",
        op: { kind: "exec", cmd: "uname -a" },
      },
      output: JSON.stringify({
        target: "sandbox-abc",
        targetName: "studio-mac",
        kind: "exec",
        ok: true,
        stdout: "Darwin\n",
        exitCode: 0,
      }),
      status: "complete",
    });
    const r = await renderComponent(<ActivityRail items={[item]} />);
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Run on studio-mac");
    expect(text).toContain("$ uname -a");
    expect(text).not.toContain("Done");
    await r.unmount();
  });

  test("exec_command prefixes preview with computeLabel", async () => {
    const item = toolItem({
      name: "exec_command",
      arguments: { cmd: "pwd" },
      output: "Chunk ID none\nProcess exited with code 0\nOutput:\n/workspace\n",
      status: "complete",
    });
    const r = await renderComponent(
      <TimelineComputeLabelProvider value="studio-mac">
        <ActivityRail items={[item]} />
      </TimelineComputeLabelProvider>,
    );
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Ran a command");
    expect(text).toContain("on studio-mac");
    expect(text).toContain("/workspace");
    await r.unmount();
  });
});

describe("GenericRenderer — permission Block", () => {
  test("a blocked connector call reads as a permission decision, not a tool error", async () => {
    const item = toolItem({
      name: "mcp_example__read_wiki_structure",
      arguments: JSON.stringify({ repoName: "example/repo" }),
      output: {
        content: [
          {
            type: "text",
            text: "An error occurred while running the tool. Please try again. Error: Connector action was not executed: blocked",
          },
        ],
        isError: true,
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("Blocked by your permission settings");
    expect(text).not.toContain("Please try again");
    expect(text).not.toContain("error");
    await r.unmount();
  });
});

describe("GenericRenderer — uncertain outcome", () => {
  test("an uncertain connector outcome never invites a blind retry", async () => {
    const item = toolItem({
      name: "mcp_example__read_wiki_contents",
      arguments: JSON.stringify({ repoName: "example/repo" }),
      output: {
        content: [
          {
            type: "text",
            text: "An error occurred while running the tool. Please try again. Error: Connector action outcome is uncertain; inspect provider state before retrying",
          },
        ],
        isError: true,
      },
      status: "complete",
    });
    const Renderer = defaultToolRegistry.resolve(item);
    const r = await renderComponent(<Renderer item={item} />);
    await flush();
    const text = r.container.textContent ?? "";
    expect(text).toContain("outcome unknown");
    expect(text).not.toContain("Please try again");
    await r.unmount();
  });
});
