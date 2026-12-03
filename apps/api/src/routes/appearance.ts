import {
  parseAppearanceSettings,
  UpdateAppearanceRequest,
  type AppearanceResponse,
} from "@opengeni/contracts/appearance";
import {
  managedHumanClientForAccessContext,
  requireAccessContext,
  type ApiRouteDeps,
} from "@opengeni/core";
import { selfAppearancePreferences, type StoredAppearancePreferences } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { ApiHttpError } from "../http/api-error";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestJson } from "../http/request-body";

export const APPEARANCE_PATH = "/v1/me/appearance";

function response(stored: StoredAppearancePreferences | null): AppearanceResponse {
  // Lenient: a value saved by a newer or older release still loads, with
  // unknown choices falling back to the defaults.
  return stored
    ? { settings: parseAppearanceSettings(stored.settings), updatedAt: stored.updatedAt }
    : { settings: null, updatedAt: null };
}

/** A person's own look, synced to their account. Never workspace- or key-scoped. */
export function registerAppearanceRoutes(app: Hono, deps: ApiRouteDeps): void {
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

  app.get(APPEARANCE_PATH, async (c) => {
    const { authUserId } = await self(c);
    return c.json(response(await selfAppearancePreferences(deps.db, authUserId)));
  });
  app.put(APPEARANCE_PATH, async (c) => {
    const { authUserId } = await self(c, true);
    const { settings } = await parseRequestJson(c, UpdateAppearanceRequest);
    return c.json(response(await selfAppearancePreferences(deps.db, authUserId, { ...settings })));
  });
}
