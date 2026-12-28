import {
  parseKeyboardShortcutSettings,
  UpdateKeyboardShortcutsRequest,
  type KeyboardShortcutsResponse,
} from "@opengeni/contracts/keyboard-shortcuts";
import {
  managedHumanClientForAccessContext,
  requireAccessContext,
  type ApiRouteDeps,
} from "@opengeni/core";
import { selfKeyboardShortcuts, type StoredKeyboardShortcuts } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { ApiHttpError } from "../http/api-error";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestJson } from "../http/request-body";

export const KEYBOARD_SHORTCUTS_PATH = "/v1/me/keyboard-shortcuts";

function response(stored: StoredKeyboardShortcuts | null): KeyboardShortcutsResponse {
  const { mac, other } = parseKeyboardShortcutSettings(stored?.shortcuts);
  return {
    shortcuts: { mac, other } as KeyboardShortcutsResponse["shortcuts"],
    updatedAt: stored?.updatedAt ?? null,
  };
}

/** A person's own keyboard shortcuts, synced to their account. Never workspace- or key-scoped. */
export function registerKeyboardShortcutRoutes(app: Hono, deps: ApiRouteDeps): void {
  async function self(c: Context, mutate = false) {
    c.header("cache-control", "private, no-store");
    const client = managedHumanClientForAccessContext(await requireAccessContext(c, deps));
    if (!client || (client.authMethod === "cookie" && c.req.header("authorization"))) {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "Sign in to your Opengeni account.",
      });
    }
    if (mutate && client.authMethod === "cookie") requireSameOriginBrowserMutation(c, deps);
    return client;
  }

  app.get(KEYBOARD_SHORTCUTS_PATH, async (c) => {
    const { authUserId } = await self(c);
    return c.json(response(await selfKeyboardShortcuts(deps.db, authUserId)));
  });
  app.put(KEYBOARD_SHORTCUTS_PATH, async (c) => {
    const { authUserId } = await self(c, true);
    const update = await parseRequestJson(c, UpdateKeyboardShortcutsRequest);
    return c.json(response(await selfKeyboardShortcuts(deps.db, authUserId, update)));
  });
}
