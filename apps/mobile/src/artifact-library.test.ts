import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { flush, registerDom, renderHook } from "../../../packages/react/test/render-hook";
import type { ArtifactCatalogItem } from "@opengeni/sdk";

// The library's hooks need React; the mobile app's own install isn't required here.
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
mock.module("expo-crypto", () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
registerDom();

const { cachedArtifact, loadArtifactItem, useArtifactCatalog, useHeldArtifact } =
  await import("./artifact-library");

function siteClient(title: string) {
  return {
    getWorkspaceArtifact: async () => ({
      artifact: {
        title,
        createdAt: "2026-11-17T10:00:00.000Z",
        updatedAt: "2026-11-17T10:00:00.000Z",
        status: "active",
      },
    }),
    listArtifactCatalog: async () => ({ items: [], nextCursor: null }),
  } as unknown as Parameters<typeof loadArtifactItem>[0];
}

test("what one account read is never shown to another in the same workspace", async () => {
  const a = siteClient("Private to A");
  const b = siteClient("B's view");
  await loadArtifactItem(a, "shared-workspace", "site", "site-1", undefined);
  expect(cachedArtifact(a, "shared-workspace", "site", "site-1")?.title).toBe("Private to A");
  expect(cachedArtifact(b, "shared-workspace", "site", "site-1")).toBeNull();
});

const row = (title: string): ArtifactCatalogItem => ({
  id: "site-1",
  kind: "site",
  title,
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  status: "active",
});

test("an app opened from a link knows the app's pin, so its menu can change it", async () => {
  const app = async (pinned?: boolean) => {
    const client = siteClient("Usage");
    const read = client.getWorkspaceArtifact.bind(client);
    client.getWorkspaceArtifact = async (...args) => {
      const detail = await read(...args);
      return {
        ...detail,
        artifact: { ...detail.artifact, ...(pinned === undefined ? {} : { pinned }) },
      };
    };
    return await loadArtifactItem(client, "workspace", "site", "site-1", undefined);
  };
  expect((await app(true)).pinned).toBe(true);
  expect((await app(false)).pinned).toBe(false);
  // An older server doesn't say, and the menu then leaves Pin out.
  expect((await app()).pinned).toBeUndefined();
});

test("a row on screen never stays after the account changes", async () => {
  const a = {};
  const b = {};
  const kept = new Map<object, ArtifactCatalogItem | null>([
    [a, row("Private to A")],
    [b, null],
  ]);
  const hook = await renderHook(
    ({ client }: { client: object }) => useHeldArtifact(client, () => kept.get(client) ?? null),
    { client: a },
  );
  expect(hook.result.current[0]?.title).toBe("Private to A");
  await hook.rerender({ client: b });
  expect(hook.result.current[0]).toBeNull();
  await React.act(async () => hook.result.current[1](row("B's own")));
  expect(hook.result.current[0]?.title).toBe("B's own");
  // Back to A: A's kept row, never B's.
  await hook.rerender({ client: a });
  expect(hook.result.current[0]?.title).toBe("Private to A");
  await hook.unmount();
});

test("a late failure of an earlier search never shows over the current list", async () => {
  let failOld: ((error: Error) => void) | undefined;
  const client = {
    listArtifactCatalog: (_workspace: string, options: { q?: string }) =>
      options.q === "old"
        ? new Promise<never>((_, reject) => {
            failOld = reject;
          })
        : new Promise<never>(() => undefined),
  } as unknown as Parameters<typeof useArtifactCatalog>[0];
  const hook = await renderHook(
    ({ query }: { query: string }) => useArtifactCatalog(client, "work", "all", query),
    { query: "old" },
  );
  await flush(300);
  await hook.rerender({ query: "" });
  await flush();
  await React.act(async () => failOld?.(new Error("Old search failed")));
  await flush();
  expect(hook.result.current.error).toBeNull();
  expect(hook.result.current.loading).toBe(true);
  await hook.unmount();
});
