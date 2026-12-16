import { ModelPickerPreferences, UpdateModelPickerPreferencesRequest } from "@opengeni/contracts";
import {
  managedHumanClientForAccessContext,
  requireAccessContext,
  type ApiRouteDeps,
} from "@opengeni/core";
import { selfModelPickerPreferences } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { ApiHttpError } from "../http/api-error";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestJson } from "../http/request-body";

export const MODEL_PICKER_PREFERENCES_PATH = "/v1/me/model-picker";

/**
 * A person's own model picker choice: show only the newest version of each
 * model, or not, or null to follow their organization's default. The same in
 * every organization. Never workspace- or key-scoped. Workspace model catalogs
 * report the result as `newestModelVersionsOnly`.
 */
export function registerModelPickerPreferencesRoutes(app: Hono, deps: ApiRouteDeps): void {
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

  app.get(MODEL_PICKER_PREFERENCES_PATH, async (c) => {
    const { authUserId } = await self(c);
    return c.json(
      ModelPickerPreferences.parse(await selfModelPickerPreferences(deps.db, authUserId)),
    );
  });
  app.put(MODEL_PICKER_PREFERENCES_PATH, async (c) => {
    const { authUserId } = await self(c, true);
    const request = await parseRequestJson(c, UpdateModelPickerPreferencesRequest);
    return c.json(
      ModelPickerPreferences.parse(await selfModelPickerPreferences(deps.db, authUserId, request)),
    );
  });
}
