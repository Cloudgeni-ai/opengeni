import { describe, expect, test } from "bun:test";
import {
  createHttpDecisionModel,
  DecisionRequestError,
  DecisionUnavailableError,
  predicate,
  type DecisionUsage,
} from "../src";

const questions = {
  relevant: predicate("Is this a defect?", { true: "Broken", false: "Working" }),
  team: {
    type: "choice",
    instructions: "Which team?",
    criteria: { ui: "Rendering", billing: "Payments" },
  },
  severity: { type: "score", instructions: "How severe?", criteria: ["Cosmetic", "Blocking"] },
} as const;
const mutableQuestions = {
  ...questions,
  severity: { ...questions.severity, criteria: [...questions.severity.criteria] },
};

function payload(provider: "openai" | "openrouter") {
  const answers = {
    relevant: { type: "predicate", probability: 0.9 },
    team: {
      type: "choice",
      choice: "ui",
      probabilities: { ui: 0.8, billing: 0.2 },
      confidence: 0.6,
    },
    severity: { type: "score", score: 0.75, probabilities: { 0: 0.25, 1: 0.75 }, confidence: 0.5 },
  };
  return {
    id: "decision-test",
    model: "actual-version",
    provider: "actual-provider",
    usage: { input_tokens: 100, output_tokens: 0, cost: 0.00001 },
    answers:
      provider === "openrouter"
        ? { ...answers, relevant: { type: "noul", noul: 0.9 } }
        : Object.entries(answers).map(([name, answer]) => ({
            ...answer,
            name,
            ...("probabilities" in answer
              ? {
                  probabilities: Object.entries(answer.probabilities).map(
                    ([value, probability]) => ({
                      value: name === "severity" ? Number(value) : value,
                      probability,
                    }),
                  ),
                }
              : {}),
          })),
  };
}

describe.each(["openai", "openrouter"] as const)("%s typed decision backend", (provider) => {
  test("sends the real typed protocol and normalizes every answer kind and usage", async () => {
    const model = createHttpDecisionModel({
      provider,
      model: "requested-model",
      apiKey: "test-only",
      fetch: (async (url, init) => {
        expect(String(url)).toBe(
          provider === "openai"
            ? "https://api.openai.com/v1/decisions"
            : "https://openrouter.ai/api/alpha/decisions",
        );
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("requested-model");
        expect(body.messages).toBeUndefined();
        expect(body.tools).toBeUndefined();
        expect(body.reasoning).toBeUndefined();
        if (provider === "openai") {
          expect(body.questions[0]).toMatchObject({ name: "relevant", type: "predicate" });
          expect(body.questions[1].choices).toEqual([
            { value: "ui", description: "Rendering" },
            { value: "billing", description: "Payments" },
          ]);
          expect(body.questions[2].levels).toEqual([
            { label: "0", description: "Cosmetic" },
            { label: "1", description: "Blocking" },
          ]);
        } else expect(body.questions.relevant.type).toBe("noul");
        return Response.json(payload(provider));
      }) as typeof fetch,
    });
    const receipts: DecisionUsage[] = [];
    const result = await model.decide({ text: "The page is blank" }, mutableQuestions, {
      onUsage: (usage) => {
        receipts.push(usage);
      },
    });
    expect(result.answers).toMatchObject({
      relevant: { type: "predicate", probability: 0.9 },
      team: { choice: "ui" },
      severity: { score: 0.75 },
    });
    expect(result.usage).toMatchObject({
      model: "actual-version",
      provider: "actual-provider",
      requests: 1,
      inputTokens: 100,
      outputTokens: 0,
      costUsd: 0.00001,
      costSource: "provider-reported",
    });
    expect(receipts).toEqual([result.usage]);
  });

  test("records received usage before rejecting malformed answers", async () => {
    const body = { ...payload(provider), answers: provider === "openai" ? [] : {} };
    let usage: DecisionUsage | undefined;
    const model = createHttpDecisionModel({
      provider,
      model: "test",
      apiKey: "test-only",
      fetch: (async () => Response.json(body)) as typeof fetch,
    });
    await expect(
      model.decide("input", mutableQuestions, {
        onUsage: (r) => {
          usage = r;
        },
      }),
    ).rejects.toBeInstanceOf(DecisionUnavailableError);
    expect(usage?.inputTokens).toBe(100);
  });

  test("unknown usage/cost stays unknown rather than zero", async () => {
    const body = { ...payload(provider), usage: {} };
    const model = createHttpDecisionModel({
      provider,
      model: "test",
      apiKey: "test-only",
      fetch: (async () => Response.json(body)) as typeof fetch,
    });
    expect((await model.decide("input", mutableQuestions)).usage).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      costSource: "unknown",
    });
  });

  test("unavailability and rejected requests remain distinct without raw error bodies", async () => {
    for (const status of [401, 402, 429, 500, 400]) {
      const model = createHttpDecisionModel({
        provider,
        model: "test",
        apiKey: "test-only",
        fetch: (async () =>
          Response.json({ error: "private-provider-body" }, { status })) as typeof fetch,
      });
      try {
        await model.decide("input", mutableQuestions);
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(
          status === 400 ? DecisionRequestError : DecisionUnavailableError,
        );
        expect(String(error)).not.toContain("private-provider-body");
      }
    }
  });

  test("forwards abort without retry or prose fallback", async () => {
    const controller = new AbortController();
    let calls = 0;
    const model = createHttpDecisionModel({
      provider,
      model: "test",
      apiKey: "test-only",
      fetch: (async (_, init) => {
        calls++;
        expect(init?.signal).toBe(controller.signal);
        controller.abort(new Error("stop-judging"));
        throw controller.signal.reason;
      }) as typeof fetch,
    });
    await expect(
      model.decide("input", mutableQuestions, { signal: controller.signal }),
    ).rejects.toThrow("stop-judging");
    expect(calls).toBe(1);
  });

  test("an access token is fetched per request, and a rejected token is discarded", async () => {
    const issued = ["token-1", "token-2"];
    const discarded: string[] = [];
    const accessToken = Object.assign(async () => issued.shift()!, {
      discard: (token: string) => void discarded.push(token),
    });
    const sent: (string | null)[] = [];
    const model = createHttpDecisionModel({
      provider,
      model: "test",
      apiKey: accessToken,
      fetch: (async (_, init) => {
        sent.push(new Headers(init?.headers).get("authorization"));
        return sent.length === 1
          ? Response.json({ error: "expired" }, { status: 401 })
          : Response.json(payload(provider));
      }) as typeof fetch,
    });
    await expect(model.decide("input", mutableQuestions)).rejects.toBeInstanceOf(
      DecisionUnavailableError,
    );
    expect(discarded).toEqual(["token-1"]);
    expect((await model.decide("input", mutableQuestions)).answers.relevant).toMatchObject({
      probability: 0.9,
    });
    expect(sent).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  test("a failing token source makes the model unavailable without calling the provider", async () => {
    let calls = 0;
    const model = createHttpDecisionModel({
      provider,
      model: "test",
      apiKey: async () => {
        throw new Error("private-sign-in-detail");
      },
      fetch: (async () => {
        calls++;
        return Response.json(payload(provider));
      }) as typeof fetch,
    });
    const error = await model.decide("input", mutableQuestions).catch((caught) => caught);
    expect(error).toBeInstanceOf(DecisionUnavailableError);
    expect(String(error)).not.toContain("private-sign-in-detail");
    expect(calls).toBe(0);
  });
});

test("OpenAI named refusals are preserved; duplicate names are invalid", async () => {
  const make = (answers: unknown) =>
    createHttpDecisionModel({
      provider: "openai",
      model: "test",
      apiKey: "test-only",
      fetch: (async () => Response.json({ model: "test", answers })) as typeof fetch,
    });
  expect(
    (await make([{ name: "q", type: "refusal" }]).decide("input", { q: predicate("Question") }))
      .answers.q.type,
  ).toBe("refusal");
  await expect(
    make([
      { name: "q", type: "predicate", probability: 0.9 },
      { name: "q", type: "predicate", probability: 0.8 },
    ]).decide("input", { q: predicate("Question") }),
  ).rejects.toThrow("duplicate answer names");
});

describe("image assets", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]).toString("base64");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]).toString("base64");
  const assets = {
    frame: { type: "image", format: "jpeg", dataBase64: jpeg },
    plan: { type: "image", format: "png", dataBase64: png },
  } as const;
  const imageQuestions = {
    ladder: predicate("Is a ladder visible in frame?", { true: "Yes", false: "No" }),
  };
  function capture(provider: "openai" | "openrouter", usage: Record<string, unknown>) {
    const sent: Record<string, unknown>[] = [];
    const model = createHttpDecisionModel({
      provider,
      model: "decision-image-test",
      apiKey: "test-only",
      fetch: (async (_, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({
          usage,
          answers:
            provider === "openrouter"
              ? { ladder: { type: "noul", noul: 0.2 } }
              : [{ name: "ladder", type: "predicate", probability: 0.2 }],
        });
      }) as typeof fetch,
    });
    return { model, sent };
  }

  test("HTTP adapters declare image support", () => {
    expect(capture("openai", {}).model.acceptsImages).toBe(true);
    expect(capture("openrouter", {}).model.acceptsImages).toBe(true);
  });

  test("OpenRouter-shaped endpoints get the named assets map with the state and questions unchanged", async () => {
    const { model, sent } = capture("openrouter", { prompt_tokens: 2670 });
    const result = await model.decide("A site photo, image:frame, and the plan", imageQuestions, {
      assets,
    });
    expect(sent[0]).toEqual({
      model: "decision-image-test",
      state: "A site photo, image:frame, and the plan",
      questions: {
        ladder: {
          type: "noul",
          instructions: "Is a ladder visible in frame?",
          criteria: { true: "Yes", false: "No" },
        },
      },
      assets: {
        frame: { type: "image", format: "jpeg", data_base64: jpeg },
        plan: { type: "image", format: "png", data_base64: png },
      },
    });
    expect(result.answers.ladder).toEqual({ type: "predicate", probability: 0.2 });
    // Image input is billed as input tokens, reported under either name.
    expect(result.usage.inputTokens).toBe(2670);
  });

  test("OpenAI gets each image as a data URL part after a text part naming it", async () => {
    const { model, sent } = capture("openai", { input_tokens: 2700, output_tokens: 0 });
    await model.decide({ photo: "frame" }, imageQuestions, { assets });
    expect(sent[0]!.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: '{"photo":"frame"}' },
          { type: "input_text", text: "frame" },
          { type: "input_image", image_url: `data:image/jpeg;base64,${jpeg}` },
          { type: "input_text", text: "plan" },
          { type: "input_image", image_url: `data:image/png;base64,${png}` },
        ],
      },
    ]);
  });

  test("requests without assets keep their exact earlier shape", async () => {
    for (const provider of ["openai", "openrouter"] as const) {
      const { model, sent } = capture(provider, {});
      await model.decide("text", imageQuestions, { assets: {} });
      expect(sent[0]!.assets).toBeUndefined();
      if (provider === "openai") expect(sent[0]!.input).toBe("text");
      else expect(sent[0]!.state).toBe("text");
    }
  });

  test("chat-style usage names are read when the typed names are absent", async () => {
    const { model } = capture("openrouter", { prompt_tokens: 12, completion_tokens: 1 });
    expect((await model.decide("x", imageQuestions)).usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 1,
    });
  });
});
