import { expect, test } from "bun:test";
import type { ClientModel, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import { compactModelPill } from "@opengeni/react/model-policy";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useState } from "react";
import { registerDom, renderHook } from "../../react/test/render-hook";

/*
 * A chat whose stored model this workspace no longer offers (retired or
 * removed) showed that model in the composer's label, though a new turn can't
 * run on it: the API refuses it. As on web, the composer moves to the model a
 * new turn would use, so a label read from its policy names that model.
 */
registerDom();

const { useUnavailableModelReplacement } = await import("../src/unavailable-model");

function model(id: string, label: string, extra: Partial<ClientModel> = {}): ClientModel {
  return {
    id,
    label,
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
    ...extra,
  };
}

const catalog = [
  model("opus-5.5", "Opus 5.5"),
  model("luna-6", "Luna 6", { aliases: ["luna-6-preview"] }),
  model("sol-6", "Sol 6", {
    availability: {
      status: "unavailable",
      selectable: false,
      reason: "not_entitled",
      checkedAt: "2026-12-01T00:00:00.000Z",
    },
  }),
];

type Policy = { model: string; reasoningEffort: ReasoningEffort; latencyMode: LatencyMode };

function useComposerWithLabel(props: {
  initial: Policy | null;
  models: ClientModel[];
  defaultModel?: string;
  enabled?: boolean;
  error?: string | null;
  draftLoading?: boolean;
}) {
  const t = useOpenGeniText();
  const [policy, setPolicy] = useState<Policy | null>(props.initial);
  const replacement = useUnavailableModelReplacement({
    composer: {
      policy,
      draftLoading: props.draftLoading,
      setModel: (next) => setPolicy((current) => current && { ...current, model: next }),
      setReasoningEffort: (next) =>
        setPolicy((current) => current && { ...current, reasoningEffort: next }),
      setLatencyMode: (next) =>
        setPolicy((current) => current && { ...current, latencyMode: next }),
    },
    models: props.models,
    defaultSelection: props.defaultModel
      ? { model: props.defaultModel, reasoningEffort: "high", source: "deployment" as never }
      : null,
    error: props.error,
    enabled: props.enabled,
  });
  const label = policy
    ? compactModelPill(t, props.models, policy.model, policy.reasoningEffort).name
    : null;
  return { policy, replacement, label };
}

test("a chat on a model the workspace no longer offers shows, and sends with, the model a new turn uses", async () => {
  const hook = await renderHook(useComposerWithLabel, {
    initial: { model: "gpt-6-astra", reasoningEffort: "medium", latencyMode: "standard" },
    models: catalog,
    defaultModel: "luna-6",
  });
  try {
    // The workspace default, with its effort: what the API runs a new turn on.
    expect(hook.result.current.policy).toEqual({
      model: "luna-6",
      reasoningEffort: "high",
      latencyMode: "standard",
    });
    expect(hook.result.current.label).toBe("Luna 6");
  } finally {
    await hook.unmount();
  }
});

test("without a usable default, the first selectable model is used", async () => {
  const hook = await renderHook(useComposerWithLabel, {
    initial: { model: "gpt-6-astra", reasoningEffort: "medium", latencyMode: "standard" },
    models: catalog,
    defaultModel: "sol-6",
  });
  try {
    expect(hook.result.current.policy?.model).not.toBe("sol-6");
    expect(hook.result.current.policy?.model).not.toBe("gpt-6-astra");
    expect(["opus-5.5", "luna-6"]).toContain(hook.result.current.policy!.model);
  } finally {
    await hook.unmount();
  }
});

test("a model the catalog lists, or an alias of one, is left as it is", async () => {
  for (const id of ["opus-5.5", "luna-6-preview", "sol-6"]) {
    const initial: Policy = { model: id, reasoningEffort: "low", latencyMode: "standard" };
    const hook = await renderHook(useComposerWithLabel, {
      initial,
      models: catalog,
      defaultModel: "luna-6",
    });
    try {
      expect(hook.result.current.policy).toEqual(initial);
      expect(hook.result.current.replacement).toBeNull();
    } finally {
      await hook.unmount();
    }
  }
});

test("nothing changes before the catalog and draft load, after a catalog error, or when disabled", async () => {
  const stale: Policy = {
    model: "gpt-6-astra",
    reasoningEffort: "medium",
    latencyMode: "standard",
  };
  for (const props of [
    { models: [] },
    { models: catalog, error: "Couldn't load models." },
    { models: catalog, draftLoading: true },
    { models: catalog, enabled: false },
  ]) {
    const hook = await renderHook(useComposerWithLabel, {
      initial: stale,
      defaultModel: "luna-6",
      ...props,
    });
    try {
      expect(hook.result.current.policy).toEqual(stale);
    } finally {
      await hook.unmount();
    }
  }
});

test("a connection-owned model is left to the API's own answer", async () => {
  const initial: Policy = {
    model: "codex/gpt-6.1-sol",
    reasoningEffort: "medium",
    latencyMode: "standard",
  };
  const hook = await renderHook(useComposerWithLabel, {
    initial,
    models: catalog,
    defaultModel: "luna-6",
  });
  try {
    expect(hook.result.current.policy).toEqual(initial);
  } finally {
    await hook.unmount();
  }
});
