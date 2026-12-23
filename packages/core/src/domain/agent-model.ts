import { resolveModelProviderForTurn, type Settings } from "@opengeni/config";
import type { ReasoningEffort } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";

import { resolveWorkspaceCatalogSettings } from "../model-catalog";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
} from "./sessions/model-policy";

/** An agent's own model and reasoning level; each is null when it follows the default. */
export type AgentModelSetting = { model: string | null; reasoningEffort: ReasoningEffort | null };

/**
 * An agent's model and reasoning level as a save stores them, or undefined
 * when the save changes neither. A model must be one the workspace's catalog
 * lists and its model policy allows, exactly as a chat or an automation that
 * names it; it is stored under its canonical id. A reasoning level can be set
 * with or without a model: with one, it must be a level that model offers;
 * without one, it is brought down to what the default model offers when a
 * chat starts. Changing the model without naming a level drops a level the
 * new model doesn't offer.
 *
 * Whether whoever starts a chat can run the model (their subscription, the
 * organization's credits) is decided when the chat starts, where a model that
 * can't run is skipped for the workspace default.
 */
export async function agentModelSettingForSave(
  db: Database,
  settings: Settings,
  home: { accountId: string; workspaceId: string },
  input: {
    model: string | null | undefined;
    reasoningEffort: ReasoningEffort | null | undefined;
    current: AgentModelSetting | null;
  },
): Promise<AgentModelSetting | undefined> {
  if (input.model === undefined && input.reasoningEffort === undefined) return undefined;
  const current = input.current ?? { model: null, reasoningEffort: null };
  const wanted =
    input.reasoningEffort !== undefined ? input.reasoningEffort : current.reasoningEffort;
  if (input.model === null || (input.model === undefined && current.model === null)) {
    return { model: null, reasoningEffort: wanted };
  }
  const catalogSettings = (await resolveWorkspaceCatalogSettings(db, settings, home)).settings;
  let model = current.model as string;
  if (input.model !== undefined) {
    model = canonicalConfiguredModel(catalogSettings, input.model) as string;
    await assertWorkspaceModelPolicyAllows(db, catalogSettings, home.workspaceId, model);
  }
  if (wanted === null) return { model, reasoningEffort: null };
  const offered = resolveModelProviderForTurn(catalogSettings, model)?.model;
  // A model kept from before that the workspace no longer lists: its work
  // runs on the default model, so the level is fitted there like any other.
  if (!offered && input.model === undefined) return { model, reasoningEffort: wanted };
  const efforts = offered?.capabilities.reasoning.efforts ?? [];
  if (efforts.includes(wanted)) return { model, reasoningEffort: wanted };
  // A level this save names must be one the model offers. One kept from
  // before a model change is dropped instead: nobody chose it for this model.
  if (input.reasoningEffort) {
    throw new HTTPException(422, {
      message: `model "${model}" does not offer reasoning effort "${input.reasoningEffort}"`,
    });
  }
  return { model, reasoningEffort: model === current.model ? wanted : null };
}
