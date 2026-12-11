import { describe, expect, test } from "bun:test";
import type { ComponentProps } from "react";
import {
  MessageTimeline,
  TurnSummary,
  type TimelineItem,
  type ToolCallItem,
  type TurnSummaryFacet,
  type TurnSummaryFacetConfiguration,
} from "../src";
import type { MemoryItem, TurnStepsItem } from "../src/timeline";
import { formatElapsed } from "../src/timeline/turn-summary";
import { TimelineStoppingProvider, useStoppingLatch } from "../src/timeline/stopping";
import { flush, registerDom, renderComponent, renderHook } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

test("only the expanded outer work header is sticky; nested folds remain in flow", async () => {
  const view = await renderComponent(
    <TurnSummary items={[]} defaultOpen>
      <TurnSummary items={[]} defaultOpen bare>
        <p>Nested detail</p>
      </TurnSummary>
    </TurnSummary>,
  );
  try {
    const outer = view.container.querySelector('[data-og-work-header="outer"]')!;
    const nested = view.container.querySelector('[data-og-work-header="nested"]')!;
    expect(outer.classList.contains("sticky")).toBe(true);
    expect(nested.classList.contains("sticky")).toBe(false);
    expect(view.container.querySelectorAll("[data-og-work-section]")).toHaveLength(1);
    expect(outer.parentElement).toBe(view.container.querySelector("[data-og-work-section]"));
  } finally {
    await view.unmount();
  }
});

function toolCall(
  id: string,
  name: string,
  status: ToolCallItem["status"] = "complete",
): ToolCallItem {
  return {
    kind: "tool-call",
    id,
    turnId: "turn-1",
    callId: `call-${id}`,
    name,
    arguments: { id },
    output: { id, status },
    raw: undefined,
    status,
    occurredAt: new Date(Number(id) * 1000).toISOString(),
  };
}

function memory(id: string): MemoryItem {
  return {
    kind: "memory",
    id,
    turnId: "turn-1",
    variant: "saved",
    memoryKind: "semantic",
    preview: "A durable fact",
    memoryId: `memory-${id}`,
    occurredAt: new Date(Number(id) * 1000).toISOString(),
  };
}

function summaryText(container: HTMLElement): string {
  const value = container.querySelector("button .min-w-0");
  return value?.textContent ?? "";
}

function customFacet(id: string, content: string, ariaLabel?: string): TurnSummaryFacet {
  return {
    id,
    summarize: () => (ariaLabel ? { content, ariaLabel } : { content }),
  };
}

describe("TurnSummary facets", () => {
  test("keeps successful summaries quiet while preserving exceptional state indicators", async () => {
    const successful = await renderComponent(
      <TurnSummary items={[]} outcome="complete">
        details
      </TurnSummary>,
    );
    expect(successful.container.querySelector("svg.lucide-check")).toBeNull();
    expect(successful.container.querySelectorAll("svg")).toHaveLength(1);
    await successful.unmount();

    const failed = await renderComponent(
      <TurnSummary items={[]} outcome="failed">
        details
      </TurnSummary>,
    );
    expect(failed.container.querySelector("svg.lucide-triangle-alert")).not.toBeNull();
    await failed.unmount();

    const cancelled = await renderComponent(
      <TurnSummary items={[]} outcome="cancelled">
        details
      </TurnSummary>,
    );
    expect(cancelled.container.querySelector("svg.lucide-circle-slash")).not.toBeNull();
    await cancelled.unmount();

    const active = await renderComponent(
      <TurnSummary items={[toolCall("1", "exec_command", "running")]}>details</TurnSummary>,
    );
    expect(active.container.querySelector(".animate-og-pulse")).not.toBeNull();
    await active.unmount();

    const settled = await renderComponent(
      <TurnSummary items={[toolCall("1", "exec_command")]}>details</TurnSummary>,
    );
    expect(settled.container.querySelector(".animate-og-pulse")).toBeNull();
    // Steps are not counted (a turn's steps load on open); the row names them.
    expect(summaryText(settled.container)).toBe("Steps");
    await settled.unmount();
  });

  test("omitted configuration preserves the exact built-in summary", async () => {
    const items = [toolCall("1", "exec_command"), memory("2")];
    const rendered = await renderComponent(
      <TurnSummary items={items} outcome="complete" durationMs={5_000}>
        details
      </TurnSummary>,
    );

    expect(summaryText(rendered.container)).toBe("1\u00a0memory saved · 5s");
    await rendered.unmount();
  });

  test("add appends custom facets without changing defaults", async () => {
    const rendered = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command"), memory("2")]}
        outcome="complete"
        facets={{ add: [customFacet("records", "2 records")] }}
      >
        details
      </TurnSummary>,
    );

    expect(summaryText(rendered.container)).toBe("1\u00a0memory saved · 2 records");
    await rendered.unmount();
  });

  test("remove omits only the selected built-in facet", async () => {
    const rendered = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command"), memory("2")]}
        outcome="complete"
        durationMs={5_000}
        facets={{ remove: ["memories"] }}
      >
        details
      </TurnSummary>,
    );

    expect(summaryText(rendered.container)).toBe("5s");
    await rendered.unmount();
  });

  test("replace renders only custom facets in supplied order", async () => {
    const rendered = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command")]}
        outcome="complete"
        facets={{
          replace: [customFacet("records", "3 records"), customFacet("tasks", "1 task")],
        }}
      >
        details
      </TurnSummary>,
    );

    expect(summaryText(rendered.container)).toBe("3 records · 1 task");
    await rendered.unmount();
  });

  test("null, empty, duplicate, and throwing facets are isolated", async () => {
    const rendered = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command")]}
        outcome="complete"
        facets={{
          replace: [
            { id: "null", summarize: () => null },
            { id: "empty", summarize: () => ({ content: "" }) },
            customFacet("kept", "kept"),
            customFacet("kept", "duplicate"),
            {
              id: "broken",
              summarize: () => {
                throw new Error("host facet failed");
              },
            },
          ],
        }}
      >
        details
      </TurnSummary>,
    );

    expect(summaryText(rendered.container)).toBe("kept");
    await rendered.unmount();
  });

  test("a facet aggregates normalized tool calls and sees incomplete state", async () => {
    let observedStatuses: ToolCallItem["status"][] = [];
    const aggregate: TurnSummaryFacet = {
      id: "aggregate",
      summarize: (context) => {
        observedStatuses = context.toolCalls.map((call) => call.status);
        return {
          content: `${context.toolCalls.length} calls, ${context.settled ? "settled" : "working"}`,
        };
      },
    };
    const rendered = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "tasks.create"), toolCall("2", "records.update", "running")]}
        facets={{ replace: [aggregate] }}
      >
        details
      </TurnSummary>,
    );

    expect(observedStatuses).toEqual(["complete", "running"]);
    expect(summaryText(rendered.container)).toBe("2 calls, working");
    await rendered.unmount();
  });

  test("accessible labels and titles are applied to the facet", async () => {
    const rendered = await renderComponent(
      <TurnSummary
        items={[]}
        outcome="complete"
        facets={{
          replace: [
            {
              id: "records",
              summarize: () => ({
                content: "2 records",
                ariaLabel: "Two records updated",
                title: "Updated records",
              }),
            },
          ],
        }}
      >
        details
      </TurnSummary>,
    );

    const facet = rendered.container.querySelector('[aria-label="Two records updated"]');
    expect(facet?.getAttribute("title")).toBe("Updated records");
    await rendered.unmount();
  });

  test("MessageTimeline forwards one configuration to its collapsed turns", async () => {
    const items: TimelineItem[] = [
      toolCall("1", "exec_command"),
      memory("2"),
      {
        kind: "turn-end",
        id: "end-1",
        turnId: "turn-1",
        outcome: "complete",
        failureText: null,
        occurredAt: new Date(1_500).toISOString(),
      },
    ];
    const rendered = await renderComponent(
      <MessageTimeline items={items} turnSummary={{ facets: { remove: ["duration"] } }} />,
    );
    await flush();

    expect(summaryText(rendered.container)).toBe("1\u00a0memory saved");
    await rendered.unmount();
  });

  test("only agentSignals' turnDetail switch replaces the host's facets with the status", async () => {
    const items: TimelineItem[] = [
      toolCall("1", "exec_command"),
      {
        kind: "turn-end",
        id: "end-1",
        turnId: "turn-1",
        outcome: "complete",
        failureText: null,
        occurredAt: new Date(1_500).toISOString(),
      },
    ];
    const facets: TurnSummaryFacetConfiguration = {
      replace: [customFacet("records", "2 records updated")],
    };
    const rowFor = async (agentSignals: ComponentProps<typeof MessageTimeline>["agentSignals"]) => {
      const rendered = await renderComponent(
        <MessageTimeline items={items} turnSummary={{ facets }} agentSignals={agentSignals} />,
      );
      await flush();
      const text = summaryText(rendered.container);
      await rendered.unmount();
      return text;
    };
    expect(await rowFor(undefined)).toBe("2 records updated");
    expect(await rowFor({ goal: false, agents: false, commands: false })).toBe("2 records updated");
    expect(await rowFor({ turnDetail: false })).not.toContain("2 records updated");
    expect(await rowFor(false)).not.toContain("2 records updated");
  });

  test("a settled turn's facets learn whether its steps are all loaded", async () => {
    const turnEnd: TimelineItem = {
      kind: "turn-end",
      id: "end-1",
      turnId: "turn-1",
      outcome: "complete",
      failureText: null,
      occurredAt: new Date(9_000).toISOString(),
    };
    const steps = (state: TurnStepsItem["state"]): TurnStepsItem => ({
      kind: "turn-steps",
      id: "steps-1",
      turnId: "turn-1",
      occurredAt: new Date(0).toISOString(),
      state,
      load: () => {},
      retain: () => () => {},
    });
    // Counts the loaded calls, and says when they are only part of the turn.
    const fetched: TurnSummaryFacet = {
      id: "fetched",
      summarize: ({ toolCalls, unloadedSteps }) => ({
        content: `${toolCalls.length}${unloadedSteps ? "+" : ""} fetched`,
      }),
    };
    const rowFor = async (state: TurnStepsItem["state"] | null, rolling: boolean) => {
      const items: TimelineItem[] = [
        ...(state ? [steps(state)] : []),
        toolCall("1", "fetch"),
        toolCall("2", "fetch"),
        turnEnd,
      ];
      const rendered = await renderComponent(
        <MessageTimeline items={items} turnSummary={{ rolling, facets: { add: [fetched] } }} />,
      );
      await flush();
      const text = rendered.container.textContent ?? "";
      await rendered.unmount();
      return text;
    };
    for (const rolling of [true, false]) {
      expect(await rowFor("partial", rolling)).toContain("2+ fetched");
      expect(await rowFor("idle", rolling)).toContain("2+ fetched");
      expect(await rowFor("complete", rolling)).toContain("2 fetched");
      expect(await rowFor(null, rolling)).toContain("2 fetched");
    }
  });
});

describe("TurnSummary status line", () => {
  test("formats elapsed wall time with seconds below an hour", () => {
    expect(formatElapsed(englishText, 900)).toBe("0s");
    expect(formatElapsed(englishText, 14_000)).toBe("14s");
    expect(formatElapsed(englishText, 120_000)).toBe("2m");
    expect(formatElapsed(englishText, 134_000)).toBe("2m 14s");
    expect(formatElapsed(englishText, 3_900_000)).toBe("1h 05m");
    expect(formatElapsed(englishText, 86_399_000)).toBe("23h 59m");
    expect(formatElapsed(englishText, 86_400_000)).toBe("1d 00h");
    expect(formatElapsed(englishText, 2_008_860_000)).toBe("23d 06h");
  });

  test("a settled exchange states its span once and reads as a separator", async () => {
    const r = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command"), toolCall("2", "exec_command")]}
        outcome="complete"
        durationMs={250_000}
        status={{ kind: "worked", durationMs: 250_000 }}
      >
        details
      </TurnSummary>,
    );
    expect(summaryText(r.container)).toBe("Worked for 4m 10s");
    expect(r.container.querySelector("button .h-px")).not.toBeNull();
    await r.unmount();
  });

  test("a sub-second settled span shows only the facets", async () => {
    const r = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command"), memory("2")]}
        outcome="complete"
        status={{ kind: "worked", durationMs: 400 }}
      >
        details
      </TurnSummary>,
    );
    expect(summaryText(r.container)).toBe("1\u00a0memory saved");
    await r.unmount();
  });

  test("live work keeps one short line and previews only its current step", async () => {
    const r = await renderComponent(
      <TurnSummary
        items={[toolCall("1", "exec_command"), toolCall("2", "exec_command", "running")]}
        status={{
          kind: "working",
          since: new Date(Date.now() - 134_000).toISOString(),
          preview: <span>Checking the second file.</span>,
        }}
      >
        details
      </TurnSummary>,
    );
    expect(summaryText(r.container)).toMatch(/^Working · 2m 1[3-5]s$/);
    expect(r.container.querySelector("[data-og-exchange-preview]")?.textContent).toBe(
      "Checking the second file.",
    );
    expect(r.container.querySelector("[data-og-exchange-note]")).toBeNull();
    await r.unmount();
  });

  test("the moment Stop is pressed, the live row reads Stopping instead of Working", async () => {
    const r = await renderComponent(
      <TimelineStoppingProvider value>
        <TurnSummary
          items={[toolCall("1", "exec_command", "running")]}
          status={{ kind: "working", since: new Date(Date.now() - 4_000).toISOString() }}
        >
          details
        </TurnSummary>
      </TimelineStoppingProvider>,
    );
    expect(summaryText(r.container)).toMatch(/^Stopping · [3-5]s$/);
    await r.unmount();
  });

  test("Stopping holds from the press until the run ends, and clears at once if Stop fails", async () => {
    type Props = { stopping: boolean; running: boolean; failed: boolean };
    const latch = await renderHook(
      (props: Props) => useStoppingLatch(props.stopping, props.running, props.failed),
      { stopping: false, running: true, failed: false },
    );
    expect(latch.result.current).toBe(false);
    await latch.rerender({ stopping: true, running: true, failed: false });
    expect(latch.result.current).toBe(true);
    // The request returned; the run hasn't ended yet: still Stopping.
    await latch.rerender({ stopping: false, running: true, failed: false });
    expect(latch.result.current).toBe(true);
    await latch.rerender({ stopping: false, running: false, failed: false });
    expect(latch.result.current).toBe(false);
    // A refused Stop goes back to Working.
    await latch.rerender({ stopping: true, running: true, failed: false });
    expect(latch.result.current).toBe(true);
    await latch.rerender({ stopping: false, running: true, failed: true });
    expect(latch.result.current).toBe(false);
    await latch.unmount();
  });
});

const validModification: TurnSummaryFacetConfiguration = {
  add: [customFacet("records", "records")],
  remove: ["memories"],
};
const validReplacement: TurnSummaryFacetConfiguration = {
  replace: [customFacet("records", "records")],
};
// @ts-expect-error replacement is deliberately mutually exclusive with modification.
const invalidMixedConfiguration: TurnSummaryFacetConfiguration = {
  replace: [customFacet("records", "records")],
  add: [customFacet("tasks", "tasks")],
};
void validModification;
void validReplacement;
void invalidMixedConfiguration;
