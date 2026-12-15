import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { agentSetupHref } from "@opengeni/react/app/components/agents/agent-setup-page";
import { parseReturnTo } from "@opengeni/react/app/lib/return-to";
import { defaultParseSearch } from "@tanstack/react-router";

import { catalogConnectHref } from "@/components/enable/enable-setup";
import {
  AGENT_SETUP_RESUME_KEY,
  describedSetupReturnPath,
  newAgentSetupResumeKey,
  readAgentSetupResume,
  saveAgentSetupResume,
} from "@/lib/agent-setup-resume";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const workspaceId = "00000000-0000-4000-8000-000000000001";

test("Connect from a long described setup comes back to that setup and its description", () => {
  const describe =
    `Every weekday ${"check the deploy queue, summarize stuck jobs & who owns them; ".repeat(8)}`.slice(
      0,
      467,
    );
  const setupHref = agentSetupHref(workspaceId, { describe });
  expect(setupHref.length).toBeGreaterThan(512);
  const key = newAgentSetupResumeKey();
  expect(AGENT_SETUP_RESUME_KEY.test(key)).toBe(true);
  const back = describedSetupReturnPath(setupHref, workspaceId, key);
  expect(back).toEqual({
    path: `/workspaces/${workspaceId}/agents/setup?resume=${key}`,
    resume: true,
  });
  saveAgentSetupResume(workspaceId, key, describe);
  // The catalog's Connect page keeps the short return link and its Back label.
  const connect = new URL(
    catalogConnectHref(workspaceId, "item-1", { path: back.path, label: "Agent setup" }),
    "https://app.example.test",
  );
  const returnTo = parseReturnTo(Object.fromEntries(connect.searchParams));
  expect(returnTo).toEqual({ from: back.path, fromLabel: "Agent setup" });
  // Back on the setup, the description (and so its saved draft) is the same.
  const resumed = new URL(returnTo.from!, "https://app.example.test").searchParams.get("resume")!;
  expect(readAgentSetupResume(workspaceId, resumed)).toBe(describe);
  // Only in this workspace, and for an hour.
  expect(readAgentSetupResume("00000000-0000-4000-8000-000000000002", resumed)).toBeUndefined();
  expect(readAgentSetupResume(workspaceId, resumed, Date.now() + 61 * 60 * 1000)).toBeUndefined();
});

test("a key from a digits-only UUID stays a string through the router", () => {
  const randomUUID = crypto.randomUUID;
  crypto.randomUUID = () => "12345678-9012-4567-8901-234567890123";
  let key: string;
  try {
    key = newAgentSetupResumeKey();
  } finally {
    crypto.randomUUID = randomUUID;
  }
  expect(AGENT_SETUP_RESUME_KEY.test(key)).toBe(true);
  const path = describedSetupReturnPath("x".repeat(600), workspaceId, key).path;
  const { resume } = defaultParseSearch(new URL(path, "https://app.example.test").search) as {
    resume?: unknown;
  };
  expect(resume).toBe(key);
  saveAgentSetupResume(workspaceId, key, "Watch the deploy queue");
  expect(readAgentSetupResume(workspaceId, String(resume))).toBe("Watch the deploy queue");
});

test("a short described setup keeps its own URL as the return link", () => {
  const setupHref = agentSetupHref(workspaceId, { describe: "Flag stale pull requests" });
  expect(describedSetupReturnPath(setupHref, workspaceId, "abcdefgh12345678")).toEqual({
    path: setupHref,
    resume: false,
  });
});
