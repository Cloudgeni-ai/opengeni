import "@/app-host";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import prReviewer from "../../../../../packages/core/src/agent-templates/pr-reviewer.agent.json";
import optimizer from "../../../../../packages/core/src/agent-templates/optimizer.agent.json";
import incidentResponder from "../../../../../packages/core/src/agent-templates/incident-responder.agent.json";

/* ----------------------------------------------------------------------------
   Engineering onboarding's first step, before the model: "What should your
   first agent do?" Three jobs, each a ready-made agent's whole-card choice
   with an example, plus Back and Skip.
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

test("leads with the jobs, each the ready-made agent named and drawn as its template", () => {
  // Alerts, then spend and builds, then pull requests: the order sign-up names them in.
  expect(FIRST_AGENT_CHOICES.map((choice) => choice.templateKey)).toEqual([
    "incident-responder",
    "optimizer",
    "pr-reviewer",
  ]);
  expect(FIRST_AGENT_CHOICES.map((choice) => choice.title)).toEqual([
    "Investigate alerts",
    "Find wasted spend and slow builds",
    "Review pull requests",
  ]);
  for (const template of [prReviewer, optimizer, incidentResponder]) {
    const choice = FIRST_AGENT_CHOICES.find((entry) => entry.templateKey === template.key)!;
    expect(choice.name).toBe(template.name);
    expect(choice.avatar).toEqual(template.avatar as typeof choice.avatar);
    expect(choice.example.lines).toHaveLength(3);
  }
});

test("each whole card picks its agent, with an example and no button on it; Back and Skip", async () => {
  const chosen: string[] = [];
  let skipped = 0;
  let backs = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <FirstAgentStep
        workspaceId="workspace-a"
        onChoose={(key) => chosen.push(key)}
        onSkip={() => (skipped += 1)}
        onBack={() => (backs += 1)}
      />,
    );
  });
  expect(container.querySelector("h1")?.textContent).toBe("What should your first agent do?");
  const cards = [...container.querySelectorAll<HTMLButtonElement>("[data-first-agent]")];
  expect(cards.map((card) => card.dataset.firstAgent)).toEqual([
    "incident-responder",
    "optimizer",
    "pr-reviewer",
  ]);
  for (const card of cards) {
    // The card itself is the one control: keyboard-focusable, named by its visible job first.
    expect(card.tagName).toBe("BUTTON");
    expect(card.getAttribute("aria-label")).not.toMatch(/Set up/u);
    expect(card.querySelector("button, a, [role='button']")).toBeNull();
    expect(card.textContent).not.toContain("Set up");
    expect(card.querySelector("[data-first-agent-example]")?.textContent).toContain("Example");
  }
  // The job leads; the agent that does it is named under it.
  expect(cards[0]!.textContent).toStartWith("Investigate alertsIncident responder");
  expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual([
    "Investigate alerts, Incident responder",
    "Find wasted spend and slow builds, Optimizer",
    "Review pull requests, PR reviewer",
  ]);
  expect(cards[2]!.textContent).toContain("Retries never stop when the endpoint returns 410.");
  await act(async () => cards[1]!.click());
  expect(chosen).toEqual(["optimizer"]);
  const named = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === text,
    );
  await act(async () => named("Skip")!.click());
  expect(skipped).toBe(1);
  await act(async () => named("Back")!.click());
  expect(backs).toBe(1);
  // Without a way back (the use case is settled), there's no Back.
  await act(async () => {
    root.render(
      <FirstAgentStep
        workspaceId="workspace-a"
        onChoose={() => undefined}
        onSkip={() => undefined}
      />,
    );
  });
  expect(named("Back")).toBeUndefined();
  expect(named("Skip")).toBeTruthy();
  await act(async () => root.unmount());
});
