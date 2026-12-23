import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { moduleSource } from "../../../../../testing/src/module-source";
import { readFileSync } from "node:fs";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Root } from "react-dom/client";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  PrivateSessionIndicator,
  PRIVATE_SESSION_EXPLANATION,
  SessionVisibilityFace,
  sessionVisibilityLabel,
} = await import("./private-session-indicator");

afterAll(() => GlobalRegistrator.unregister());
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

test("the header mark is a lock named Only me that explains who can and can't see the chat", async () => {
  await act(async () => root.render(<PrivateSessionIndicator />));
  const mark = container.querySelector("[aria-label]")!;
  // Just the icon; its name carries the words.
  expect(mark.textContent).toBe("");
  expect(mark.getAttribute("aria-label")).toBe(`Only me. ${PRIVATE_SESSION_EXPLANATION}`);
  // ARIA prohibits aria-label on a role-less span; the mark needs a role to be named.
  expect(mark.getAttribute("role")).toBe("img");
  expect(container.querySelector("svg.lucide-lock")).not.toBeNull();
  // Truthful to the tenancy model: admins get no access; billing sees amounts only.
  expect(PRIVATE_SESSION_EXPLANATION).toContain("Organization admins can't open it");
  expect(PRIVATE_SESSION_EXPLANATION).toContain("usage amounts");
});

test("the face is just an icon: a lock for Only me, people for Workspace", async () => {
  await act(async () =>
    root.render(
      <>
        <SessionVisibilityFace visibility="private" />
        <SessionVisibilityFace visibility="workspace" />
      </>,
    ),
  );
  const [onlyMe, workspace] = [...container.querySelectorAll("[data-session-visibility]")];
  expect(onlyMe!.getAttribute("data-session-visibility")).toBe("private");
  expect(onlyMe!.textContent).toBe("");
  expect(onlyMe!.querySelector("svg.lucide-lock")).not.toBeNull();
  expect(workspace!.textContent).toBe("");
  expect(workspace!.querySelector("svg.lucide-users")).not.toBeNull();
  // What names it, in the words the rest of the app uses.
  expect(sessionVisibilityLabel("private")).toBe("Only me");
  expect(sessionVisibilityLabel("workspace")).toBe("Workspace");
});

test("the header and new-chat page show them only in a Personal workspace", () => {
  const slot = readFileSync(new URL("../rail/session-access-slot.tsx", import.meta.url), "utf8");
  expect(slot).toMatch(
    /isPersonalWorkspace\([\s\S]{0,200}\)\s*\)\s*\{[\s\S]{0,200}return <PrivateSessionIndicator \/>/,
  );
  const index = moduleSource("packages/react/src/app/routes/sessions-index.tsx");
  expect(index).toContain("{personalWorkspace ? <PrivateWorkspaceNote /> : null}");
  expect(index).toContain("Private: only you can see chats here.");
});
