import { describe, expect, test } from "bun:test";
import {
  parseSync,
  visitorKeys,
  type CallExpression,
  type Expression,
  type FunctionDeclaration,
  type Node,
} from "oxc-parser";
import { moduleSource, sourceUnit } from "@opengeni/testing/module-source";

function walk(root: Node, visitor: (node: Node, parent?: Node) => void): void {
  const visit = (node: Node, parent?: Node): void => {
    visitor(node, parent);
    for (const key of visitorKeys[node.type] ?? []) {
      const value = (node as unknown as Record<string, unknown>)[key];
      for (const child of Array.isArray(value) ? value : [value])
        if (child && typeof child === "object") visit(child as Node, node);
    }
  };
  visit(root);
}

function functionNamed(source: string, functionName: string): FunctionDeclaration {
  const parsed = parseSync("sessions.ts", source);
  if (parsed.errors.length) throw new Error("invalid admission source");
  for (const node of parsed.program.body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === functionName)
      return declaration;
  }
  throw new Error(`missing function ${functionName}`);
}

/** Every `const name = initializer` of a function; a reassignable name is not followed. */
function constants(declaration: FunctionDeclaration): Map<string, Expression> {
  const found = new Map<string, Expression>();
  walk(declaration, (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    for (const { id, init } of node.declarations)
      if (id.type === "Identifier" && init) found.set(id.name, init);
  });
  return found;
}

const callee = (node: Node | null | undefined): string | undefined =>
  node?.type === "CallExpression" && node.callee.type === "Identifier"
    ? node.callee.name
    : undefined;

/** `x.requireFunding(...)` where `x` is what the shared admission returned. */
function isSharedFundingGate(node: CallExpression, consts: Map<string, Expression>): boolean {
  if (
    node.callee.type !== "MemberExpression" ||
    node.callee.object.type !== "Identifier" ||
    node.callee.property.type !== "Identifier" ||
    node.callee.property.name !== "requireFunding"
  )
    return false;
  const admitted = consts.get(node.callee.object.name);
  return admitted?.type === "AwaitExpression" && callee(admitted.argument) === "admitPromptModel";
}

/** The gate behind `requireFunding` is one awaited credit check for the human it was given. */
function requireSharedCreditGate(source: string): void {
  const declaration = functionNamed(source, "admitPromptModel");
  const gates: Array<{ call: CallExpression; awaited: boolean }> = [];
  let human: string | undefined;
  walk(declaration, (node) => {
    if (
      node.type !== "Property" ||
      node.key.type !== "Identifier" ||
      node.key.name !== "requireFunding" ||
      node.value.type !== "ArrowFunctionExpression"
    )
      return;
    const parameter = node.value.params[0];
    if (parameter?.type === "Identifier") human = parameter.name;
    walk(node.value.body, (child, parent) => {
      if (child.type === "CallExpression" && callee(child) === "requireLimit")
        gates.push({ call: child, awaited: parent?.type === "AwaitExpression" });
    });
  });
  if (gates.length !== 1 || !gates[0]!.awaited)
    throw new Error("shared funding must await exactly one credit gate");
  const input = gates[0]!.call.arguments[1];
  const passed = input?.type === "CallExpression" ? input.arguments[0] : undefined;
  if (callee(input) !== "limit" || passed?.type !== "Identifier" || passed.name !== human)
    throw new Error("shared funding must check the human it was given");
  const limit = constants(declaration).get("limit");
  const parameter = limit?.type === "ArrowFunctionExpression" ? limit.params[0] : undefined;
  let forwarded = false;
  if (limit)
    walk(limit, (node) => {
      if (
        node.type === "Property" &&
        node.key.type === "Identifier" &&
        node.key.name === "initiatingHumanSubjectId" &&
        node.value.type === "Identifier" &&
        parameter?.type === "Identifier" &&
        node.value.name === parameter.name
      )
        forwarded = true;
    });
  if (!forwarded) throw new Error("shared funding must check the human it was given");
}

/** One awaited call of `first` ends before the only call of `then` starts. */
function requireAwaitedBefore(
  declaration: FunctionDeclaration,
  isFirst: (node: CallExpression) => boolean,
  isThen: (node: Node) => boolean,
): void {
  const first: Array<{ node: Node; awaited: boolean }> = [];
  const then: Node[] = [];
  walk(declaration, (node, parent) => {
    if (node.type === "CallExpression" && isFirst(node))
      first.push({ node, awaited: parent?.type === "AwaitExpression" });
    if (isThen(node)) then.push(node);
  });
  if (first.length !== 1 || then.length !== 1) throw new Error("expected one gate and one commit");
  if (!first[0]!.awaited) throw new Error("credit gate must be awaited");
  if (first[0]!.node.end > then[0]!.start) throw new Error("credit gate must precede persistence");
}

function creditAdmissionBoundary(
  source: string,
  functionName: string,
  persistenceName: string,
  frozenInitiatorName: string,
) {
  const declaration = functionNamed(source, functionName);
  if (!declaration.body) throw new Error(`missing function ${functionName}`);
  const consts = constants(declaration);
  const gates: CallExpression[] = [];
  const persistence: CallExpression[] = [];
  const parents = new WeakMap<Node, Node>();
  walk(declaration.body, (node, parent) => {
    if (parent) parents.set(node, parent);
    if (node.type !== "CallExpression") return;
    if (callee(node) === "requireLimit" || isSharedFundingGate(node, consts)) gates.push(node);
    if (callee(node) === persistenceName) persistence.push(node);
  });
  if (persistence.length !== 1) {
    throw new Error("expected exactly one credit gate and persistence call in this function");
  }
  const commit = persistence[0]!;
  // Codex checks exact accepted-turn authority inside the persistence
  // transaction. That nested gate cannot satisfy the non-Codex preflight.
  const preflightGates = gates.filter((gate) => {
    for (let ancestor = parents.get(gate); ancestor; ancestor = parents.get(ancestor)) {
      if (ancestor === commit) return false;
    }
    return true;
  });
  if (preflightGates.length !== 1) {
    throw new Error("expected exactly one credit gate before the persistence call");
  }
  const gate = preflightGates[0]!;
  let awaitedGate: Node = gate;
  // The timing helper synchronously invokes its callback and returns its
  // promise. Its awaited call is the admission boundary, not the callback text.
  const gateParent = parents.get(gate);
  if (gateParent?.type === "ArrowFunctionExpression" && gateParent.body === gate) {
    const wrapper = parents.get(gateParent);
    if (
      wrapper?.type !== "CallExpression" ||
      wrapper.callee.type !== "Identifier" ||
      wrapper.callee.name !== "measureSessionStartPhase" ||
      wrapper.arguments[2] !== gateParent
    ) {
      throw new Error("credit gate must be awaited, not stored in a callback");
    }
    awaitedGate = wrapper;
  }
  if (parents.get(awaitedGate)?.type !== "AwaitExpression") {
    throw new Error("credit gate must be awaited");
  }
  if (parents.get(commit)?.type !== "AwaitExpression")
    throw new Error("persistence must be awaited");
  if (awaitedGate.start >= commit.start) {
    throw new Error("credit gate must precede persistence");
  }
  const shared = isSharedFundingGate(gate, consts);
  const input = gate.arguments[1];
  const human =
    input?.type === "ObjectExpression"
      ? input.properties.find(
          (property) =>
            property.type === "Property" &&
            property.key.type === "Identifier" &&
            property.key.name === "initiatingHumanSubjectId",
        )
      : undefined;
  const given = shared ? gate.arguments[0] : human?.type === "Property" ? human.value : undefined;
  const causalHuman = given?.type === "Identifier" ? consts.get(given.name) : given;
  if (
    causalHuman?.type !== "CallExpression" ||
    causalHuman.callee.type !== "Identifier" ||
    causalHuman.callee.name !== "initiatingHumanForAllowance" ||
    causalHuman.arguments[0]?.type !== "Identifier" ||
    causalHuman.arguments[0].name !== frozenInitiatorName
  ) {
    throw new Error("credit gate must use the frozen causal initiator");
  }
  return { declaration, gate };
}

describe("allowance admission lifecycle boundaries", () => {
  test("scheduled refusal retains the task's causal human and is visible before acceptance", async () => {
    // The occurrence resolves its admission before its model is accepted.
    const dispatch = moduleSource("apps/worker/src/activities/scheduled-tasks/activities");
    const source = sourceUnit(
      moduleSource("apps/worker/src/activities/scheduled-tasks/occurrence-steps/admission"),
      "export async function admitOccurrenceAuthority(",
    );
    const human = source.indexOf("const causalHumanSubjectId =");
    const admission = source.indexOf(
      "const admissionDenial = await agentRunAdmissionDenial(",
      human,
    );
    const refused = source.indexOf("exit: await refuseAdmission(", admission);
    const admitted = dispatch.indexOf("await admitOccurrenceAuthority({");
    const accepted = dispatch.indexOf("const acceptedModel =", admitted);
    expect(human).toBeGreaterThan(0);
    expect(admission).toBeGreaterThan(human);
    expect(refused).toBeGreaterThan(admission);
    expect(admitted).toBeGreaterThan(0);
    expect(accepted).toBeGreaterThan(admitted);
    expect(source.slice(admission, refused)).toContain(
      "initiatingHumanSubjectId: causalHumanSubjectId",
    );
    // Run receipts record API work and own-key use without paid credit as out of credits.
    const receipt = source.slice(refused).replace(/\s+/g, " ");
    for (const code of [
      "api_credits_required",
      "byok_paid_credit_required",
      "byok_upgrade_required",
    ]) {
      expect(receipt).toContain(`admissionDenial === "${code}"`);
    }
    expect(receipt).toContain('? "insufficient_credits" : admissionDenial,');
    const recorder = dispatch.indexOf("const refuseAdmission: RefuseAdmission = async");
    expect(dispatch.slice(recorder, admitted)).toContain("recordScheduledTaskAdmissionRefusal(db,");
    expect(dispatch.slice(recorder, admitted)).toContain("producerKey: stableProducerKey");
  });

  test("goal refusal is applied through materialization without creating a continuation", async () => {
    const source = await Bun.file(new URL("../src/activities/goals.ts", import.meta.url)).text();
    const materialize = source.indexOf("const decision = await materializeGoalContinuation(");
    const check = source.indexOf("admission: async (tx, causalTurn)", materialize);
    expect(materialize).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(materialize);
    expect(source.slice(materialize, source.indexOf("policy:", materialize))).toContain(
      "budgetPausedReason:",
    );
    const sharedAdmission = await Bun.file(
      new URL("../../../packages/core/src/goal-admission.ts", import.meta.url),
    ).text();
    expect(source.slice(check)).toContain("await goalRunBudgetBlocked(");
    expect(sharedAdmission).toContain('pausedReason: "allowance"');
    expect(sharedAdmission).toContain(
      "agentRunAdmissionDenial(services, { ...input, requestedAgentRuns: 1 })",
    );
    expect(source).toContain(
      "initiatingHumanSubjectId: causalTurn?.initiatingHumanSubjectId ?? null",
    );
  });

  test("non-Codex credit refusal is checked before core create and prompt persistence", () => {
    const source = moduleSource("packages/core/src/domain/sessions");
    creditAdmissionBoundary(
      source,
      "createSessionForRequestInFileScope",
      "createAndStartSessionWithOutcome",
      "frozenCreationInitiator",
    );
    const prompt = creditAdmissionBoundary(
      source,
      "acceptSessionUserMessageInFileScope",
      "postUserMessageTurn",
      "frozenAdmissionInitiator",
    );
    const beforePromptGate = source.slice(prompt.declaration.start, prompt.gate.start);
    expect(beforePromptGate).toContain(
      'delivery !== "steer" && input.expectedDraftRevision != null',
    );
    expect(beforePromptGate).toContain("draft.sourceTurnId");
  });

  test("a typed prompt and a voice delegation share one awaited credit gate", async () => {
    const read = (path: string) => Bun.file(new URL(`../../../${path}`, import.meta.url)).text();
    requireSharedCreditGate(await read("packages/core/src/domain/prompt-model-admission.ts"));

    // The voice's admission is handed out only after its gate passed.
    const voice = functionNamed(
      await read("packages/core/src/domain/realtime-delegation-admission.ts"),
      "resolveRealtimeDelegationAdmission",
    );
    const consts = constants(voice);
    requireAwaitedBefore(
      voice,
      (node) => isSharedFundingGate(node, consts),
      (node) =>
        node.type === "Property" &&
        node.key.type === "Identifier" &&
        node.key.name === "captureTurnAuthority" &&
        node.value.type === "ArrowFunctionExpression",
    );
    const human = consts.get("initiatingHumanSubjectId");
    expect(callee(human)).toBe("initiatingHumanForAllowance");

    // The route resolves that admission before the transaction that starts work.
    const route = parseSync(
      "realtime.ts",
      await read("apps/api/src/routes/sessions/realtime.ts"),
    ).program.body.flatMap((node) => {
      const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
      if (declaration?.type !== "FunctionDeclaration") return [];
      let commits = false;
      walk(declaration, (child) => {
        if (callee(child) === "syncSessionRealtimeLedgerInTransaction") commits = true;
      });
      return commits ? [declaration] : [];
    });
    expect(route).toHaveLength(1);
    requireAwaitedBefore(
      route[0]!,
      (node) => callee(node) === "resolveRealtimeDelegationAdmission",
      (node) => callee(node) === "syncSessionRealtimeLedgerInTransaction",
    );
  });

  test("the shared gate is followed only from the shared admission, and must really check", () => {
    const admitted = "const model = await admitPromptModel(deps, {});";
    const human = "const human = initiatingHumanForAllowance(frozen);";
    const boundary = (body: string) => () =>
      creditAdmissionBoundary(
        `async function admission() { ${body} }`,
        "admission",
        "persist",
        "frozen",
      );
    expect(
      boundary(`${admitted} ${human} await model.requireFunding(human); await persist({});`),
    ).not.toThrow();
    for (const [body, message] of [
      [`${admitted} ${human} await persist({});`, "expected exactly one credit gate"],
      [
        `const model = other(); ${human} await model.requireFunding(human); await persist({});`,
        "expected exactly one credit gate",
      ],
      [
        `${admitted} ${human} await persist({ run: async () => { await model.requireFunding(human); } });`,
        "expected exactly one credit gate",
      ],
      [
        `${admitted} ${human} model.requireFunding(human); await persist({});`,
        "credit gate must be awaited",
      ],
      [
        `${admitted} ${human} await persist({}); await model.requireFunding(human);`,
        "credit gate must precede persistence",
      ],
      [
        `${admitted} let human = initiatingHumanForAllowance(frozen); await model.requireFunding(human); await persist({});`,
        "credit gate must use the frozen causal initiator",
      ],
      [
        `${admitted} await model.requireFunding(grant.subjectId); await persist({});`,
        "credit gate must use the frozen causal initiator",
      ],
    ] as const) {
      expect(boundary(body)).toThrow(message);
    }

    const shared = (gate: string, forwarded = "initiatingHumanSubjectId") =>
      `export async function admitPromptModel() {
         const limit = (initiatingHumanSubjectId) => ({ initiatingHumanSubjectId: ${forwarded} });
         return { requireFunding: async (subject) => { ${gate} } };
       }`;
    expect(() =>
      requireSharedCreditGate(shared("await requireLimit(deps, limit(subject));")),
    ).not.toThrow();
    for (const source of [
      shared(""),
      shared("requireLimit(deps, limit(subject));"),
      shared("await requireLimit(deps, limit(null));"),
      shared("await requireLimit(deps, limit(subject));", "null"),
    ]) {
      expect(() => requireSharedCreditGate(source)).toThrow("shared funding must");
    }
  });

  test("a transactional gate does not replace the independent preflight gate", () => {
    const gate =
      "requireLimit(deps, { initiatingHumanSubjectId: initiatingHumanForAllowance(frozen) })";
    const commit = `await persist({ captureTurnAuthority: async () => { await ${gate}; } });`;
    expect(() =>
      creditAdmissionBoundary(
        `async function admission() { await ${gate}; ${commit} }`,
        "admission",
        "persist",
        "frozen",
      ),
    ).not.toThrow();
    expect(() =>
      creditAdmissionBoundary(
        `async function admission() { ${commit} }`,
        "admission",
        "persist",
        "frozen",
      ),
    ).toThrow("expected exactly one credit gate before the persistence call");
  });

  test("the structured guard accepts awaited direct and timing-wrapped credit checks", () => {
    const gate =
      "requireLimit(deps, { initiatingHumanSubjectId: initiatingHumanForAllowance(frozen) })";
    for (const statement of [
      `await ${gate};`,
      `await measureSessionStartPhase(observer, "allowance", () => ${gate});`,
    ]) {
      expect(() =>
        creditAdmissionBoundary(
          `async function admission() { ${statement} await persist({}); }`,
          "admission",
          "persist",
          "frozen",
        ),
      ).not.toThrow();
    }
  });

  test("the structured guard rejects misplaced, missing, unawaited and borrowed credit gates", () => {
    const gate =
      "requireLimit(deps, { initiatingHumanSubjectId: initiatingHumanForAllowance(frozen) })";
    for (const [body, message] of [
      [`await persist({}); await ${gate};`, "credit gate must precede persistence"],
      ["await persist({});", "expected exactly one credit gate"],
      [`${gate}; await persist({});`, "credit gate must be awaited"],
      [`const later = () => ${gate}; await persist({});`, "credit gate must be awaited"],
      [
        `measureSessionStartPhase(observer, "allowance", () => ${gate}); await persist({});`,
        "credit gate must be awaited",
      ],
      [
        "await requireLimit(deps, { initiatingHumanSubjectId: grant.subjectId }); await persist({});",
        "credit gate must use the frozen causal initiator",
      ],
    ]) {
      expect(() =>
        creditAdmissionBoundary(
          `async function unrelated() { await ${gate}; }
           async function admission() { ${body} }`,
          "admission",
          "persist",
          "frozen",
        ),
      ).toThrow(message);
    }
  });
});
