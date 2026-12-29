import { describe, expect, test } from "bun:test";
import {
  decisionModelConfiguration,
  getSettings,
  voiceSpokenStopDecisionModelSettings,
  voiceSpokenStopEnabled,
} from "../src";

const MODEL = {
  OPENGENI_VOICE_SPOKEN_STOP_MODEL_PROVIDER: "openai",
  OPENGENI_VOICE_SPOKEN_STOP_MODEL_ID: "gpt-6-luna",
  OPENGENI_VOICE_SPOKEN_STOP_MODEL_API_KEY: "test-key",
};
const settings = (extra: Record<string, string>) =>
  getSettings({ OPENGENI_DATABASE_URL: "postgres://x/y", ...extra } as NodeJS.ProcessEnv);
const on = { voiceSpokenStopEnabled: true };
const off = { voiceSpokenStopEnabled: false };

describe("whether the voice is muted on a spoken stop", () => {
  test("off is the default, and no workspace can turn it on", () => {
    expect(settings({}).voiceSpokenStopMode).toBe("off");
    expect(voiceSpokenStopEnabled(settings(MODEL), on)).toBe(false);
  });

  test("a workspace chooses, and the deployment decides for those that haven't", () => {
    const optIn = settings({ ...MODEL, OPENGENI_VOICE_SPOKEN_STOP_MODE: "opt_in" });
    const byDefault = settings({ ...MODEL, OPENGENI_VOICE_SPOKEN_STOP_MODE: "default_on" });
    const chosen = [on, off, {}, null, { voiceSpokenStopEnabled: null }];
    expect(chosen.map((workspace) => voiceSpokenStopEnabled(optIn, workspace))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(chosen.map((workspace) => voiceSpokenStopEnabled(byDefault, workspace))).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
  });

  test("it needs its own model and borrows no other", () => {
    const other = settings({
      OPENGENI_VOICE_SPOKEN_STOP_MODE: "default_on",
      OPENGENI_DECISION_MODEL_PROVIDER: "openai",
      OPENGENI_DECISION_MODEL_ID: "other",
      OPENGENI_DECISION_MODEL_API_KEY: "other-key",
    });
    expect(voiceSpokenStopEnabled(other, on)).toBe(false);
    expect(decisionModelConfiguration(voiceSpokenStopDecisionModelSettings(other))).toBeUndefined();
  });

  test("a workspace that only allows EU inference doesn't get a model elsewhere", () => {
    const deployment = settings({ ...MODEL, OPENGENI_VOICE_SPOKEN_STOP_MODE: "default_on" });
    expect(voiceSpokenStopEnabled({ ...deployment, requiredModelGeography: "eu" }, on)).toBe(false);
  });
});
