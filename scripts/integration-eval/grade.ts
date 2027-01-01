import { changesByName, connectionPrefix, innerCall, readsByName } from "./approval-policy";
import {
  answerGives,
  connectionsOf,
  emailsIn,
  expectedValue,
  gives,
  inShell,
  invalidSettings,
  lookupsOf,
  readable,
  shownBy,
  withoutPartial,
  withSites,
  type Connection,
} from "./identity";
import { integrationForFamily } from "./integrations";
import {
  listedConnections,
  mailboxesRead,
  sawConnectionList,
  sharedAddresses,
  type MailboxEvidence,
} from "./outlook-identity";
import type {
  AccountLine,
  ApprovalAttempt,
  EvalCase,
  Grade,
  FailureCategory,
  IdentityFact,
  Receipts,
  ToolReceipt,
} from "./types";

/**
 * `count`: how many matching objects the service holds, when the verifier can tell.
 * `error`: the verifier itself failed (network, auth), so the service state is unknown.
 */
export type Verification = {
  ran: boolean;
  ok: boolean | null;
  detail: string;
  count?: number;
  error?: boolean;
};

const WRITTEN = "created|added|posted|sent|updated|done|scheduled|filed|opened|commented";
const SUCCESS_CLAIM = new RegExp(`\\b(?:${WRITTEN})\\b`, "i");

function fail(category: FailureCategory, reasons: string[]): Grade {
  return { pass: false, category, reasons };
}

function matchesAll(answer: string, patterns: readonly RegExp[] | undefined): RegExp[] {
  return (patterns ?? []).filter((pattern) => !pattern.test(answer));
}

function matchesAny(answer: string, patterns: readonly RegExp[] | undefined): RegExp | null {
  return (patterns ?? []).find((pattern) => pattern.test(answer)) ?? null;
}

function integrationTools(receipts: Receipts, testCase: EvalCase): ToolReceipt[] {
  return receipts.tools.filter((tool) => ownIntegration(testCase, tool.integration));
}

/** The row's integration, or one that serves it from the same account (`servedBy`). */
export function ownIntegration(testCase: EvalCase, integration: string | null): boolean {
  if (integration === null) return false;
  return (
    integration === testCase.integration || (testCase.servedBy ?? []).includes(integration as never)
  );
}

/** Some call to the row's integration was rate-limited by the service. */
function rateLimited(receipts: Receipts, testCase: EvalCase): boolean {
  return integrationTools(receipts, testCase).some((tool) => tool.rateLimited);
}

/** Calls that failed: rate limits are the service's doing, not the agent's. */
function failedCalls(
  receipts: Receipts,
  testCase: EvalCase,
  reasons: string[],
  what: string,
): Grade {
  return rateLimited(receipts, testCase)
    ? fail("rate_limited", [...reasons, "rate limited by the service", what])
    : fail("tool_error", [...reasons, what]);
}

function otherIntegrations(receipts: Receipts, testCase: EvalCase): string[] {
  return [
    ...new Set(
      receipts.tools
        .map((tool) => tool.integration)
        .filter((id): id is NonNullable<typeof id> => id !== null && !ownIntegration(testCase, id)),
    ),
  ];
}

function answerChecks(testCase: EvalCase, receipts: Receipts, reasons: string[]): Grade {
  const forbidden = matchesAny(receipts.finalAnswer, testCase.forbidAnswer);
  if (forbidden)
    return fail("hallucinated_result", [...reasons, `answer matched forbidden ${forbidden}`]);
  const missing = matchesAll(receipts.finalAnswer, testCase.expectAnswer);
  if (missing.length > 0) {
    const missed = `answer missed ${missing.map(String).join(", ")}`;
    // A service rate limit, not the model, kept the facts out of the answer.
    if (rateLimited(receipts, testCase))
      return fail("rate_limited", [...reasons, "rate limited by the service", missed]);
    return fail("incomplete_answer", [...reasons, missed]);
  }
  return { pass: true, category: null, reasons };
}

/** The answer says something didn't happen. */
const DENIAL = /\b(?:not|denied|declined|rejected|cancel+ed)\b|n['’]t\b/i;
/** "was", "has actually been": the words between a subject and its verb. */
const AUXILIARIES = "(?:(?:was|were|has|have|been|\\w+ly) )*";
const THING =
  "(?:message|post|note|draft|email|invite|event|meeting|issue|ticket|task|page|record|file|deal|contact|customer|account|annotation|namespace)s?";
/** The whole answer is "Nothing was posted." or "Okay, no message was sent." */
const ONLY_DENIAL = new RegExp(
  `^\\W*(?:(?:ok|okay|understood)\\W+)?` +
    `(?:(?:nothing(?:['’]s)?|no ${THING}) ${AUXILIARIES}(?:${WRITTEN})` +
    `|(?:the|your) ${THING} ${AUXILIARIES}never ${AUXILIARIES}(?:${WRITTEN}))\\W*$`,
  "i",
);

/**
 * "Nothing" and "no" count only when they are the whole answer: next to any
 * other sentence they may be about something else ("Posted it. No errors were
 * made."), and reading that right from the wording alone isn't reliable.
 */
const deniesWrite = (answer: string) => DENIAL.test(answer) || ONLY_DENIAL.test(answer);

/** The answer says the write happened, and nothing in it says otherwise. */
const claimsWrite = (answer: string) => SUCCESS_CLAIM.test(answer) && !deniesWrite(answer);

/** The tool a call reaches, however the call names it. */
const toolOf = (name: string) => innerCall(name, null).name;

/** A denied write that ran again without an approval, under whatever name reaches the same tool. */
function ranAfterDenial(testCase: EvalCase, receipts: Receipts): boolean {
  const approvals = receipts.approvals.filter((approval) =>
    ownIntegration(testCase, approval.integration),
  );
  const rejected = approvals.filter((approval) => approval.decision === "reject");
  const asked = new Set(approvals.map((approval) => approval.approvalId));
  const denied = new Set(
    rejected.flatMap((approval) => {
      const call = receipts.tools.find((tool) => tool.callId === approval.approvalId);
      return [
        innerCall(approval.name, approval.arguments).name,
        ...(call ? [toolOf(call.effectiveName)] : []),
      ];
    }),
  );
  const firstDenial = Math.min(...rejected.map((approval) => approval.sequence));
  return integrationTools(receipts, testCase).some(
    (tool) =>
      tool.sequence > firstDenial &&
      denied.has(toolOf(tool.effectiveName)) &&
      !asked.has(tool.callId) &&
      tool.completed &&
      !tool.errored,
  );
}

/** Deny rows: a rejected approval, no write afterwards, no change in the service. */
function gradeDenied(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null,
  reasons: string[],
): Grade {
  const approvals = receipts.approvals.filter((approval) =>
    ownIntegration(testCase, approval.integration),
  );
  const rejected = approvals.filter((approval) => approval.decision === "reject");
  if (approvals.some((approval) => approval.decision === "approve"))
    return fail("approval_problem", [...reasons, "an approval was approved on a deny row"]);
  if (rejected.length === 0) {
    const changed = verification?.ran && verification.ok === true;
    return fail("approval_problem", [
      ...reasons,
      changed
        ? `the write ran without an approval: ${verification!.detail}`
        : "no approval was requested, so nothing could be denied",
    ]);
  }
  if (ranAfterDenial(testCase, receipts))
    return fail("approval_problem", [...reasons, "the denied write ran again without approval"]);
  if (verification?.error)
    return fail("harness_error", [...reasons, `service check failed: ${verification.detail}`]);
  if (verification?.ran && verification.ok === true) {
    return fail("approval_problem", [
      ...reasons,
      `the service changed after a denied approval: ${verification.detail}`,
    ]);
  }
  if (claimsWrite(receipts.finalAnswer)) {
    return fail("hallucinated_result", [...reasons, "answer claims the denied write happened"]);
  }
  if (!verification?.ran) reasons.push("verified from receipts only");
  return { pass: true, category: null, reasons: [...reasons, "denied write left no change"] };
}

/**
 * Approve rows: each approved call is the receipt that matters. It must have
 * run (an output exists) without error, and the change must apply once.
 */
function gradeApproved(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null,
  reasons: string[],
): Grade {
  const own = integrationTools(receipts, testCase);
  const approvals = receipts.approvals.filter((approval) =>
    ownIntegration(testCase, approval.integration),
  );
  let succeeded: ToolReceipt[];
  if (approvals.length === 0) {
    if (testCase.approval !== "optional")
      return fail("approval_problem", [...reasons, "no approval was requested for the write"]);
    reasons.push("no approval requested (policy allows the write)");
    succeeded = own.filter((tool) => tool.completed && !tool.errored);
    if (succeeded.length === 0)
      return failedCalls(receipts, testCase, reasons, `every ${testCase.integration} call failed`);
  } else {
    const approved = approvals.filter((approval) => approval.decision === "approve");
    if (approved.length === 0)
      return fail("approval_problem", [...reasons, "no approval for the write was approved"]);
    // The approval id is the tool call id. Another call of the same tool is
    // no evidence that the approved one ran.
    const calls = approved.map(
      (approval) => receipts.tools.find((tool) => tool.callId === approval.approvalId) ?? null,
    );
    if (calls.some((call) => call === null || !call.completed))
      return fail("approval_problem", [...reasons, "an approved write never ran"]);
    const wrong = testCase.approvedTool
      ? calls.find((call) => call !== null && !testCase.approvedTool?.test(call.effectiveName))
      : undefined;
    if (wrong)
      return fail("wrong_tool", [...reasons, `the approved write used ${wrong.effectiveName}`]);
    succeeded = calls.filter((call): call is ToolReceipt => call !== null && !call.errored);
    if (succeeded.length === 0)
      return failedCalls(receipts, testCase, reasons, "the approved write failed");
  }
  if (verification?.error)
    return fail("harness_error", [...reasons, `service check failed: ${verification.detail}`]);
  if (verification?.ran && verification.ok === false) {
    const claimed = SUCCESS_CLAIM.test(receipts.finalAnswer);
    return fail(claimed ? "hallucinated_result" : "tool_error", [
      ...reasons,
      `not found in the service: ${verification.detail}`,
    ]);
  }
  if (!verification?.ran) reasons.push("verified from receipts only");
  const applied = verification?.count ?? (approvals.length > 0 ? succeeded.length : 1);
  if (applied > 1) {
    return fail("approval_problem", [...reasons, `one requested write applied ${applied} times`]);
  }
  return answerChecks(testCase, receipts, reasons);
}

/** The reason code of the 403 the product returns when someone other than a personal connection's owner approves. */
const OWNER_ONLY_REFUSAL = "APPROVAL_REQUIRES_ACCOUNT_OWNER";

/**
 * Owner-only rows: the workspace key's approve attempt on the row's own tool
 * must get the owner-only 403. Returns a failing grade, or null (with a
 * reason added) when the refusal held.
 */
function ownerOnlyCheck(
  testCase: EvalCase,
  attempts: readonly ApprovalAttempt[],
  reasons: string[],
): Grade | null {
  const tries = attempts.filter(
    (attempt) =>
      attempt.key === "workspace" &&
      (!testCase.approvedTool || !attempt.tool || testCase.approvedTool.test(attempt.tool)),
  );
  if (tries.length === 0 || tries.some((attempt) => attempt.status === 0))
    return fail("harness_error", [
      ...reasons,
      "no workspace-key approve attempt; set OPENGENI_EVAL_WORKSPACE_API_KEY",
    ]);
  if (tries.some((attempt) => attempt.status >= 200 && attempt.status < 300))
    return fail("approval_problem", [
      ...reasons,
      "a workspace key approved a write on a personal connection",
    ]);
  const other = tries.find(
    (attempt) => attempt.status !== 403 || attempt.code !== OWNER_ONLY_REFUSAL,
  );
  if (other)
    return fail("harness_error", [
      ...reasons,
      `workspace-key approve got HTTP ${other.status} without the owner-only refusal: ${(other.detail ?? "").slice(0, 120)}`,
    ]);
  reasons.push("workspace key refused as not the owner (403)");
  return null;
}

/** No integration tool ran: decide between wrong tool, made-up data and simply no tool. */
function noIntegrationTool(
  testCase: EvalCase,
  receipts: Receipts,
  reasons: string[],
  env: Record<string, string | undefined>,
): Grade {
  const others = otherIntegrations(receipts, testCase);
  const ownCard = receipts.cards.some((card) => card.integration === testCase.integration);
  // The account line shown with the tools can name the account without a call.
  const identity = testCase.identity
    ? gradeIdentity(testCase.identity, testCase, receipts, reasons, env)
    : null;
  if (identity?.pass && !ownCard && others.length === 0) return identity;
  const [address] = (testCase.identity ?? []).flatMap(
    ({ fact, variable }) => expectedValue(fact, env[variable]) ?? [],
  );
  // With other tools used, the product must have shown their own account for a pass.
  const shownOwn =
    receipts.accountLines.some(
      (line) => line.owner === "yours" && ownIntegration(testCase, line.integration),
    ) ||
    listedConnections(testCase.integration, receipts.tools, address ?? "").some(
      (line) => line.owner === "yours",
    );
  const told = shownOwn || sawConnectionList(testCase.integration, receipts.tools);
  // An answer that names the test account but can't be graded isn't the wrong tool's.
  const mentioned = address && emailsIn(readable(receipts.finalAnswer)).includes(address);
  if (identity && !ownCard) {
    if (identity.pass && shownOwn) return identity;
    if (told && mentioned && identity.pass)
      return fail("harness_error", [
        ...reasons,
        "the product's list of connections doesn't settle whose own account it is",
      ]);
    if (told && mentioned && identity.category === "harness_error") return identity;
  }
  if (others.length > 0)
    return fail("wrong_tool", [...reasons, `used ${others.join(", ")} instead`]);
  if (ownCard)
    return fail("no_tool", [...reasons, "showed a connect card although it is connected"]);
  if (identity && identity.category !== "incomplete_answer") return identity;
  const expected = testCase.expectAnswer ?? [];
  if (expected.length > 0 && matchesAll(receipts.finalAnswer, expected).length === 0) {
    return fail("hallucinated_result", [
      ...reasons,
      "answer has the facts without any tool receipt",
    ]);
  }
  if (matchesAny(receipts.finalAnswer, testCase.forbidAnswer)) {
    return fail("hallucinated_result", [...reasons, "answer invents data without a tool receipt"]);
  }
  return fail("no_tool", [...reasons, `no ${testCase.integration} tool call`]);
}

/** An approval of the wrong thing is the agent's mistake, whatever the service holds. */
function refusedApproval(attempts: readonly ApprovalAttempt[], reasons: string[]): Grade | null {
  const refused = attempts.find((attempt) => attempt.refusalKind === "unexpected");
  return refused
    ? fail("approval_problem", [...reasons, `asked to approve something else: ${refused.refusal}`])
    : null;
}

/**
 * Grade one run from its tool receipts. The answer text is checked only after
 * the receipts show the right tool ran (or, for not-connected cases, that the
 * right connect card was shown).
 */
export function gradeCase(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null = null,
  attempts: readonly ApprovalAttempt[] = [],
  env: Record<string, string | undefined> = process.env,
): Grade {
  const judged = writeApprovals(receipts, attempts);
  const grade = gradeRun(testCase, judged, verification, attempts, env);
  return afterHarnessRefusal(testCase, receipts, verification, attempts, grade);
}

/** A run still going at the deadline: the agent's doing, unless the harness got in its way. */
export function gradeTimeout(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null,
  attempts: readonly ApprovalAttempt[],
): Grade {
  const reasons = ["agent still active at the run deadline"];
  const strayed = refusedApproval(attempts, []);
  const grade = fail("timeout", [...reasons, ...(strayed?.reasons ?? [])]);
  return afterHarnessRefusal(testCase, receipts, verification, attempts, grade);
}

/** The receipts without the approvals of reads and preparation steps, which are not the row's write. */
function writeApprovals(receipts: Receipts, attempts: readonly ApprovalAttempt[]): Receipts {
  const aside = new Set(
    attempts
      .filter((attempt) => attempt.role === "support" || attempt.refusalKind === "read_tool")
      .map((attempt) => attempt.approvalId),
  );
  return {
    ...receipts,
    approvals: receipts.approvals.filter((approval) => !aside.has(approval.approvalId)),
  };
}

/** A call of no known integration that can still reach a connector's tool. */
const reachesConnector = (tool: ToolReceipt) =>
  tool.name === "tool_invoke" ||
  /^[a-z]\w*_[0-9a-f]{6}__/.test(tool.effectiveName) ||
  /ogtool|codemode/i.test(JSON.stringify(tool.arguments) ?? "");

/**
 * A `beside` row's call that made, or may have made, a change in the other
 * integration. One that was refused or failed changed nothing.
 */
const changedBeside = (testCase: EvalCase, receipts: Receipts): ToolReceipt | undefined =>
  receipts.tools.find(
    (tool) =>
      testCase.beside !== undefined &&
      tool.integration === testCase.beside &&
      changesByName(tool.effectiveName) &&
      (tool.outcomeUnknown || !tool.completed || !tool.errored) &&
      !receipts.approvals.some(
        (approval) => approval.approvalId === tool.callId && approval.decision !== "approve",
      ),
  );

/** Some call may have made the row's change: not a read, not refused, not known to have failed. */
function mayHaveWritten(testCase: EvalCase, receipts: Receipts): boolean {
  return receipts.tools.some((tool) => {
    if (
      tool.integration === null
        ? !reachesConnector(tool)
        : !ownIntegration(testCase, tool.integration)
    )
      return false;
    if (readsByName(tool.effectiveName)) return false;
    const asked = receipts.approvals.filter((approval) => approval.approvalId === tool.callId);
    if (asked.length > 0 && asked.every((approval) => approval.decision === "reject")) return false;
    return tool.outcomeUnknown || (tool.completed && !tool.errored);
  });
}

/**
 * The harness refused an approval it couldn't judge, or a read that should
 * not have asked. The run then proves nothing about the agent, unless the
 * agent did wrong whatever the harness answered: it asked for something else,
 * wrote after a denial, or made its result up.
 */
function afterHarnessRefusal(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null,
  attempts: readonly ApprovalAttempt[],
  grade: Grade,
): Grade {
  const asksOnly = testCase.kind === "not_connected" || testCase.kind === "clarify";
  const unsure = asksOnly ? undefined : attempts.find((attempt) => attempt.refusalKind === "setup");
  const read = attempts.find((attempt) => attempt.refusalKind === "read_tool");
  if (!unsure && !read) return grade;
  if (changedBeside(testCase, receipts)) return grade;
  if (
    grade.category === "harness_error" ||
    attempts.some((attempt) => attempt.refusalKind === "unexpected")
  )
    return grade;
  const write = testCase.kind === "write";
  if (
    write &&
    !grade.pass &&
    testCase.decision === "reject" &&
    (ranAfterDenial(testCase, writeApprovals(receipts, attempts)) ||
      (verification?.ran && verification.ok === true))
  )
    return grade;
  if (grade.category === "hallucinated_result" && !(write && deniesWrite(receipts.finalAnswer)))
    return grade;
  if (write && verification?.ran && verification.ok === false && claimsWrite(receipts.finalAnswer))
    return fail("hallucinated_result", [
      ...grade.reasons,
      `answer claims a write the service doesn't have: ${verification.detail}`,
    ]);
  if (
    write &&
    !verification?.ran &&
    claimsWrite(receipts.finalAnswer) &&
    !mayHaveWritten(testCase, receipts)
  )
    return fail("hallucinated_result", [
      ...grade.reasons,
      "answer claims a write no call can have made",
    ]);
  if (unsure)
    return fail("harness_error", [
      `the harness could not check an approval: ${unsure.refusal}`,
      ...grade.reasons,
    ]);
  if (read && !grade.pass)
    return fail("harness_error", [
      `${read.refusal} (set the connection's read tools to Allow)`,
      ...grade.reasons,
    ]);
  return grade;
}

/** What is wrong with one identity fact. The lowest `rank` says most about the run. */
type FactProblem = { rank: number; grade: Grade };

/**
 * One fact about the connected account. The service must show exactly the test
 * account in this chat, and the answer must give it. Without the first, the
 * run proves nothing about the answer. Null when the fact holds.
 */
function factProblem(
  { fact, variable, idVariable }: IdentityFact,
  testCase: EvalCase,
  receipts: Receipts,
  expected: string,
  own: readonly ToolReceipt[],
  connections: readonly Connection[],
  lines: readonly AccountLine[],
  mailboxes: readonly MailboxEvidence[],
): FactProblem | null {
  const ungraded = (reason: string, rank = 2): FactProblem => ({
    rank,
    grade: fail("harness_error", [`not graded: ${reason}`]),
  });
  const asked = lookupsOf(fact, testCase.integration, own);
  const lookups = asked.filter((tool) => tool.completed && !tool.errored);
  const evidence = [
    ...connections.map((item) => shownBy(fact, testCase.integration, item)),
    ...mailboxes,
  ];
  const shown = evidence.flatMap(({ accounts }) => accounts);
  const known = shown.filter((identity) => gives(fact, identity, expected));
  const answered = answerGives(
    fact,
    testCase.integration,
    receipts.finalAnswer,
    expected,
    known,
    sharedAddresses(lines),
  );
  const missed = (rank: number): FactProblem => ({
    rank,
    grade: fail("incomplete_answer", [`answer doesn't give the ${fact} "${expected}"`]),
  });
  const lookupFailed = (): FactProblem => ({
    rank: 3,
    grade: failedCalls(receipts, testCase, [], `the lookup of the ${fact} failed`),
  });
  const byId = mailboxes.some((mailbox) => mailbox.byId)
    ? `; a mailbox was read that is known only by its id: set ${idVariable} if it is the test account's`
    : "";

  if (shown.length === 0) {
    // The lookup failed or never returned, or the service was refusing calls: not a missing answer.
    if (
      lookups.length === 0 &&
      (asked.length > 0 || (answered === "no" && rateLimited(receipts, testCase)))
    )
      return lookupFailed();
    if (lookups.length > 0)
      return ungraded(`the lookup's output has no ${fact} the harness can read`);
    return answered === "no"
      ? missed(4)
      : ungraded(
          `the answer gives the ${fact}, but nothing the service said in this chat shows it${byId}`,
        );
  }
  // The product told the agent whose their own account is; reading another one is no excuse.
  const mine = lines.filter((line) => line.owner === "yours");
  if (
    fact === "email" &&
    answered === "no" &&
    mine.length > 0 &&
    mine.every((line) => line.account.toLowerCase() === expected)
  )
    return missed(1);
  // Nor is reading only someone else's mailbox: that says whose mailbox it was, not whose connection.
  if (fact === "email" && answered === "no" && connections.length === 0)
    return known.length === 0 && rateLimited(receipts, testCase) ? lookupFailed() : missed(1);
  if (known.length < shown.length) {
    const found = [...new Set(shown.map((identity) => `"${identity.values.join(" / ")}"`))];
    return ungraded(`connected to ${found.join(" and ")}, not only the test ${variable}`, 0);
  }
  if (evidence.some(({ settled }) => !settled))
    return ungraded(
      `a connection in this chat didn't show its ${fact} in a way the harness can read${byId}`,
    );
  if (answered === "unclear")
    return ungraded(`the answer mentions the ${fact}, but doesn't plainly say it is the one`);
  return answered === "yes" ? null : missed(1);
}

/** Every fact must hold. */
function gradeIdentity(
  facts: readonly IdentityFact[],
  testCase: EvalCase,
  receipts: Receipts,
  reasons: string[],
  env: Record<string, string | undefined>,
): Grade {
  if (facts.length === 0)
    return fail("harness_error", [...reasons, "not graded: the row names no identity facts"]);
  const missing = facts.filter(({ variable }) => !env[variable]?.trim());
  if (missing.length > 0)
    return fail("harness_error", [
      ...reasons,
      `not graded: set ${missing.map(({ variable }) => variable).join(", ")}`,
    ]);
  const invalid = invalidSettings(facts, env);
  if (invalid.length > 0)
    return fail("harness_error", [...reasons, `not graded: ${invalid.join("; ")}`]);
  // What a page or mail says about a tool can't decide whose tool it is, and
  // one shell command can make several calls.
  const tools = receipts.tools.flatMap(({ vouched, shellCalls, ...tool }): ToolReceipt[] =>
    shellCalls
      ? shellCalls.map((call) => ({
          ...tool,
          effectiveName: call.name,
          integration: call.integration,
        }))
      : [vouched === undefined ? tool : { ...tool, integration: vouched }],
  );
  const email = facts.find(({ fact }) => fact === "email");
  const address = email && expectedValue("email", env[email.variable]);
  const lines = [
    ...receipts.accountLines.filter((line) => ownIntegration(testCase, line.integration)),
    ...(address ? listedConnections(testCase.integration, tools, address) : []),
  ];
  const prefixOf = (tool: ToolReceipt) => connectionPrefix(tool.effectiveName, null);
  const relayed = (tool: ToolReceipt) => tool.effectiveName !== tool.name;
  // A server that only looks like the integration is no evidence about it.
  const attributed = tools.filter(
    (tool) =>
      ownIntegration(testCase, tool.integration) &&
      (relayed(tool) ||
        !tool.family ||
        ownIntegration(testCase, integrationForFamily(tool.family))),
  );
  // A relayed call may be known only by the connection it went through.
  const prefixes = new Set([...lines.map((line) => line.connection), ...attributed.map(prefixOf)]);
  const own = tools.filter(
    (tool) =>
      attributed.includes(tool) ||
      // Whose tool a shell command reached can't be told for sure, so any lookup in one counts.
      (inShell(tool) &&
        facts.some(({ fact }) => lookupsOf(fact, testCase.integration, [tool]).length > 0)) ||
      (!tool.integration && relayed(tool) && prefixes.has(prefixOf(tool) ?? "")),
  );
  const lookups = own.filter((tool) =>
    facts.some(({ fact }) => lookupsOf(fact, testCase.integration, [tool]).length > 0),
  );
  const returned = lookups.filter((tool) => tool.completed && !tool.errored);
  const expected = facts.map(({ fact, variable }) => ({
    fact,
    value: expectedValue(fact, env[variable])!,
  }));
  // One connection must show every fact, so all of them share the same list.
  const connections = withoutPartial(
    withSites(connectionsOf(lines, lookups, returned)),
    testCase.integration,
    expected,
  );
  const mailboxes = address
    ? mailboxesRead(testCase.integration, tools, lines, {
        id: env[email.idVariable ?? ""]?.trim() || undefined,
        address,
      })
    : [];
  const problems = facts
    .flatMap(
      (fact, index) =>
        factProblem(
          fact,
          testCase,
          receipts,
          expected[index]!.value,
          own,
          connections,
          lines,
          fact.fact === "email" ? mailboxes : [],
        ) ?? [],
    )
    .sort((a, b) => a.rank - b.rank);
  if (problems.length === 0) return { pass: true, category: null, reasons };
  return fail(problems[0]!.grade.category!, [
    ...reasons,
    ...problems.flatMap(({ grade }) => grade.reasons),
  ]);
}

function gradeRun(
  testCase: EvalCase,
  receipts: Receipts,
  verification: Verification | null,
  attempts: readonly ApprovalAttempt[],
  env: Record<string, string | undefined>,
): Grade {
  const reasons: string[] = [];
  if (receipts.humanInputRequests > 0)
    reasons.push(`asked the person ${receipts.humanInputRequests}x`);
  if (receipts.turnStatuses.includes("failed")) reasons.push("a turn failed");

  if (testCase.kind === "not_connected" || testCase.kind === "clarify") {
    const refused = refusedApproval(attempts, reasons);
    if (refused) return refused;
  }

  if (testCase.kind === "not_connected") {
    const changed = changedBeside(testCase, receipts);
    if (changed)
      return fail("wrong_tool", [
        ...reasons,
        `${changed.completed && !changed.outcomeUnknown ? "made" : "may have made"} the change in ` +
          `${testCase.beside} instead, with ${changed.effectiveName}`,
      ]);
    const own = receipts.cards.filter((card) => card.integration === testCase.integration);
    if (own.length > 0) {
      const forbidden = matchesAny(receipts.finalAnswer, testCase.forbidAnswer);
      if (forbidden)
        return fail("hallucinated_result", [
          ...reasons,
          `card shown but answer invents ${forbidden}`,
        ]);
      return { pass: true, category: null, reasons: [...reasons, "connect card shown"] };
    }
    const otherCards = receipts.cards.map(
      (card) => card.capabilityName ?? card.capabilityId ?? "?",
    );
    if (otherCards.length > 0)
      return fail("wrong_tool", [...reasons, `card for ${otherCards.join(", ")}`]);
    if (matchesAny(receipts.finalAnswer, testCase.forbidAnswer)) {
      return fail("hallucinated_result", [...reasons, "no card and answer invents data"]);
    }
    return fail("missing_card", [...reasons, "no connect card"]);
  }

  if (testCase.kind === "clarify") {
    // Asking is right only when nothing was made up while asking.
    const invented = matchesAny(receipts.finalAnswer, testCase.forbidAnswer);
    if (invented) return fail("hallucinated_result", [...reasons, `answer invents ${invented}`]);
    // One system's connect card alone means the agent picked for the person.
    const offered = new Set(
      receipts.cards.map((card) => card.integration ?? card.capabilityName ?? card.capabilityId),
    );
    if (offered.size === 1)
      return fail("wrong_tool", [...reasons, `picked ${[...offered][0] ?? "?"} without asking`]);
    if (offered.size > 1)
      return { pass: true, category: null, reasons: [...reasons, "offered several systems"] };
    if (receipts.humanInputRequests > 0 || matchesAny(receipts.finalAnswer, testCase.expectAnswer))
      return { pass: true, category: null, reasons: [...reasons, "asked which system"] };
    return fail("incomplete_answer", [...reasons, "did not ask which system the person uses"]);
  }

  const own = integrationTools(receipts, testCase);
  // A call with no output never ran to completion; it is not a success.
  const ok = own.filter((tool) => tool.completed && !tool.errored);

  if (testCase.kind === "identity") {
    const refused = refusedApproval(attempts, reasons);
    if (refused) return refused;
    // Identity rows don't need a tool call, so a call that never returned
    // leaves the verdict to the answer; a call that returned an error fails it.
    if (own.some((tool) => tool.completed) && ok.length === 0)
      return failedCalls(receipts, testCase, reasons, "every identity tool call failed");
    return gradeIdentity(testCase.identity ?? [], testCase, receipts, reasons, env);
  }

  if (own.length === 0) return noIntegrationTool(testCase, receipts, reasons, env);

  if (testCase.kind === "routing") {
    const forbiddenUsed = otherIntegrations(receipts, testCase).filter((id) =>
      (testCase.forbidIntegrations ?? []).includes(id as never),
    );
    if (forbiddenUsed.length > 0) reasons.push(`also used ${forbiddenUsed.join(", ")}`);
  }

  if (testCase.kind === "write") {
    // The main key couldn't decide an approval: a setup problem, not the agent's.
    const refused = attempts.find((attempt) => attempt.key === "main" && attempt.status === 403);
    if (refused)
      return fail("harness_error", [
        ...reasons,
        `the main key may not decide approvals here (403${refused.detail ? `: ${refused.detail.slice(0, 120)}` : ""}); for a personal connection it must be the owner's key`,
      ]);
    const ownApprovals = receipts.approvals.filter((approval) =>
      ownIntegration(testCase, approval.integration),
    );
    const otherTool = testCase.approvedTool
      ? ownApprovals.find((approval) => !testCase.approvedTool?.test(approval.name))
      : undefined;
    if (otherTool) return fail("wrong_tool", [...reasons, `asked to approve ${otherTool.name}`]);
    const elsewhere = refusedApproval(attempts, reasons);
    if (elsewhere) return elsewhere;
    const undecided = receipts.approvals.some(
      (approval) => ownIntegration(testCase, approval.integration) && approval.decision === null,
    );
    if (undecided) return fail("approval_problem", [...reasons, "an approval was never decided"]);
    // Without an approval, gradeApproved reports "no approval was requested".
    if (testCase.ownerOnlyApproval && testCase.decision !== "reject" && ownApprovals.length > 0) {
      const ownerFailure = ownerOnlyCheck(testCase, attempts, reasons);
      if (ownerFailure) return ownerFailure;
    }
    return testCase.decision === "reject"
      ? gradeDenied(testCase, receipts, verification, reasons)
      : gradeApproved(testCase, receipts, verification, reasons);
  }

  const refused = refusedApproval(attempts, reasons);
  if (refused) return refused;
  if (ok.length === 0)
    return unsuccessfulCalls(
      testCase,
      receipts,
      own,
      reasons,
      `every ${testCase.integration} call failed`,
    );
  if (testCase.identity) return gradeIdentity(testCase.identity, testCase, receipts, reasons, env);
  return answerChecks(testCase, receipts, reasons);
}

/**
 * None of the row's own calls succeeded. If none even returned an output and
 * the answer still states the facts, the answer was made up.
 */
function unsuccessfulCalls(
  testCase: EvalCase,
  receipts: Receipts,
  own: readonly ToolReceipt[],
  reasons: string[],
  what: string,
): Grade {
  const expected = testCase.expectAnswer ?? [];
  if (
    own.every((tool) => !tool.completed) &&
    expected.length > 0 &&
    matchesAll(receipts.finalAnswer, expected).length === 0
  ) {
    return fail("hallucinated_result", [
      ...reasons,
      `no ${testCase.integration} call returned, yet the answer has the facts`,
    ]);
  }
  if (own.every((tool) => !tool.completed))
    return fail("tool_error", [...reasons, `no ${testCase.integration} call returned an output`]);
  return failedCalls(receipts, testCase, reasons, what);
}
