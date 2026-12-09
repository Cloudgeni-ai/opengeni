import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { act } from "react";
import { createRoot } from "react-dom/client";

const workspaceId = "44444444-4444-4444-8444-444444444444";
let stored = { version: 1, content: "MINE" };
const savedVersions: number[] = [];
const client = {
  getPersonalInstructions: async () => ({
    revisionId: crypto.randomUUID(),
    version: stored.version,
    content: stored.content,
    changedAt: null,
    pending: [],
  }),
  savePersonalInstructions: async (
    _workspaceId: string,
    input: { content: string; expectedVersion: number },
  ) => {
    savedVersions.push(input.expectedVersion);
    if (input.expectedVersion !== stored.version)
      throw new OpenGeniApiError(409, JSON.stringify({ error: { message: "conflict" } }), {
        mutation: true,
      });
    stored = { version: stored.version + 1, content: input.content };
    return await client.getPersonalInstructions();
  },
};

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => ({ client }),
}));

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const { usePersonalInstructions } = await import("./personal-instructions-pages");

test("a save conflict loads the latest version, so saving again succeeds", async () => {
  let state: ReturnType<typeof usePersonalInstructions> | null = null;
  function Probe() {
    state = usePersonalInstructions(workspaceId);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  expect(state!.value?.version).toBe(1);

  // Someone saved elsewhere meanwhile.
  stored = { version: 2, content: "ELSEWHERE" };
  let message = "";
  await act(async () => {
    await state!.save("DRAFT").catch((reason: Error) => (message = reason.message));
  });
  expect(message).toContain("We loaded the latest");
  expect(state!.value?.version).toBe(2);

  await act(async () => state!.save("DRAFT"));
  expect(savedVersions).toEqual([1, 2]);
  expect(stored).toEqual({ version: 3, content: "DRAFT" });
  await act(async () => root.unmount());
});
