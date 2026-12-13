import "@/app-host";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import prReviewer from "../../../../../packages/core/src/agent-templates/pr-reviewer.agent.json";
import optimizer from "../../../../../packages/core/src/agent-templates/optimizer.agent.json";
import incidentResponder from "../../../../../packages/core/src/agent-templates/incident-responder.agent.json";

/* ----------------------------------------------------------------------------
   Onboarding's last step: "What should your first agent do?" The featured
   ready-made agents as whole-card choices, each with an example, and Skip.
   -------------------------------------------------------------------------- */

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { FIRST_AGENT_CHOICES, FirstAgentStep } = await import("./first-agent-step");

afterAll(() => {
  mock.restore();
  return new Promise<void>((resolve) =>
    setTimeout(() => {
      GlobalRegistrator.unregister();
      resolve();
    }, 50),
  );
});

beforeEach(() => {
  document.body.innerHTML = "";
});

test("offers the featured ready-made agents, named and drawn as their templates", () => {
  // The same three, in the same order, as FEATURED_READY_MADE_AGENTS (Agents and New session).
  expect(FIRST_AGENT_CHOICES.map((choice) => choice.templateKey)).toEqual([
    "pr-reviewer",
    "optimizer",
    "incident-responder",
  ]);
  for (const template of [prReviewer, optimizer, incidentResponder]) {
    const choice = FIRST_AGENT_CHOICES.find((entry) => entry.templateKey === template.key)!;
    expect(choice.name).toBe(template.name);
    expect(choice.avatar).toEqual(template.avatar as typeof choice.avatar);
    expect(choice.example.lines).toHaveLength(3);
  }
});

test("each whole card opens its agent's setup, with an example and no button on it; Skip skips", async () => {
  const chosen: string[] = [];
  let skipped = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <FirstAgentStep
        workspaceId="workspace-a"
        onChoose={(key) => chosen.push(key)}
        onSkip={() => (skipped += 1)}
      />,
    );
  });
  expect(container.querySelector("h1")?.textContent).toBe("What should your first agent do?");
  const cards = [...container.querySelectorAll<HTMLButtonElement>("[data-first-agent]")];
  expect(cards.map((card) => card.dataset.firstAgent)).toEqual([
    "pr-reviewer",
    "optimizer",
    "incident-responder",
  ]);
  for (const card of cards) {
    // The card itself is the one control: keyboard-focusable, named for what it opens.
    expect(card.tagName).toBe("BUTTON");
    expect(card.getAttribute("aria-label")).toMatch(/^Set up /u);
    expect(card.querySelector("button, a, [role='button']")).toBeNull();
    expect(card.textContent).not.toContain("Set up");
    expect(card.querySelector("[data-first-agent-example]")?.textContent).toContain("Example");
  }
  expect(cards[0]!.textContent).toContain("Retries never stop when the endpoint returns 410.");
  await act(async () => cards[1]!.click());
  expect(chosen).toEqual(["optimizer"]);
  const skip = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Skip",
  )!;
  await act(async () => skip.click());
  expect(skipped).toBe(1);
  await act(async () => root.unmount());
});
