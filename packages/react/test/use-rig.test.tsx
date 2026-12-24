import { describe, expect, test } from "bun:test";
import { StrictMode } from "react";
import type { Rig } from "@opengeni/sdk";
import { useRig } from "../src/hooks/use-rigs";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderHook } from "./render-hook";

registerDom();

function setup() {
  const sent: string[] = [];
  const reads: string[] = [];
  const settle: Record<string, { resolve: () => void; reject: (error: Error) => void }> = {};
  const client = fakeClient({
    getRig: async (_workspaceId: string, rigId: string) => {
      reads.push(rigId);
      return { id: rigId } as Rig;
    },
    updateRig: async (_workspaceId: string, rigId: string) => {
      sent.push(rigId);
      await new Promise<void>((resolve, reject) => {
        settle[rigId] = { resolve, reject };
      });
      return { id: rigId } as Rig;
    },
  });
  const mount = () =>
    renderHook<ReturnType<typeof useRig>, string>(
      (rigId) => useRig(rigId, { client, workspaceId: WORKSPACE_ID }),
      "rig-a",
      {
        wrapper: ({ children }) => <StrictMode>{children}</StrictMode>,
      },
    );
  return { sent, reads, settle, mount };
}

describe("useRig", () => {
  test("a save still running for the previous rig is not shown on the next one", async () => {
    const { sent, reads, settle, mount } = setup();
    const hook = await mount();
    let saved!: Promise<Rig | null>;
    await actRun(async () => void (saved = hook.result.current.update({ name: "A" })));
    expect(hook.result.current.mutating).toBe(true);

    await hook.rerender("rig-b");
    await flush(10);
    expect(hook.result.current.mutating).toBe(false);
    const readsBefore = reads.length;
    await actRun(async () => settle["rig-a"]!.resolve());
    // The caller still gets its result; the rig on screen is not re-read for it.
    expect((await saved)?.id).toBe("rig-a");
    expect(sent).toEqual(["rig-a"]);
    expect(reads.length).toBe(readsBefore);
    expect(hook.result.current.rig?.id).toBe("rig-b");
    await hook.unmount();
  });

  test("a failed save does not show its error on the next rig", async () => {
    const { settle, mount } = setup();
    const hook = await mount();
    const updateA = hook.result.current.update;
    await actRun(async () => void updateA({ name: "A" }));
    await actRun(async () => settle["rig-a"]!.reject(new Error("name taken")));
    expect(hook.result.current.mutationError?.message).toBe("name taken");
    await hook.rerender("rig-b");
    expect(hook.result.current.mutationError).toBeNull();

    // Nor does one that fails after the switch, sent through a kept callback.
    await actRun(async () => void updateA({ name: "A" }));
    expect(hook.result.current.mutating).toBe(false);
    await actRun(async () => settle["rig-a"]!.reject(new Error("name taken")));
    expect(hook.result.current.mutationError).toBeNull();
    await hook.unmount();
  });

  test("a save that finishes after unmount returns null and reads nothing", async () => {
    const { reads, settle, mount } = setup();
    const hook = await mount();
    let saved!: Promise<Rig | null>;
    await actRun(async () => void (saved = hook.result.current.update({ name: "A" })));
    await hook.unmount();
    const readsBefore = reads.length;
    settle["rig-a"]!.resolve();
    expect(await saved).toBeNull();
    expect(reads.length).toBe(readsBefore);
  });
});
