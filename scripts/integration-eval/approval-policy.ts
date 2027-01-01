/**
 * Decides which approvals the harness may answer with a row's decision. An
 * approval is accepted only when a rule of the row names its tool and its
 * arguments are the row's own request: the exact object (with this run's
 * marker), in the configured test container, and nothing else. Everything
 * else is refused. Pure: no network, no clock beyond `ctx.now`.
 */
import { shortToolName } from "./integrations";
import type { ApprovalRefusalKind, EvalCase, IntegrationId, ToolReceipt } from "./types";

export type PolicyEnv = Record<string, string | undefined>;

export type PolicyContext = {
  /** The run's marker (`{RUN}`). */
  run: string;
  env: PolicyEnv;
  /** Ids of the objects the row's fixture seeded for this run. */
  vars?: Readonly<Record<string, string>>;
  /** The chat's tool calls so far. */
  tools?: readonly ToolReceipt[];
  now?: number;
};

export type Problem = {
  /**
   * `shape`: arguments of a form the rule doesn't know. `setup`: the harness
   * lacks the configuration to tell. `read`: a read the rule can't vouch for.
   */
  kind: "unexpected" | "shape" | "setup" | "read";
  reason: string;
};
export type Matcher = (value: unknown, ctx: PolicyContext) => Problem | null;

export type ApprovalRule = {
  /** The tool's own name, without its server prefix and with `_` for `-`. Must be anchored. */
  tool: RegExp;
  /** `write` is the row's one requested change; `support` calls prepare or read for it. */
  role: "write" | "support";
  /**
   * The tool's argument names are not confirmed against the live connector.
   * An unknown shape is then a harness gap to fix, not the agent's mistake.
   */
  unverified?: boolean;
  /** Environment variables without which no such call can be matched to the test account. */
  needs?: readonly string[];
  /**
   * For a service where each environment is a connection of its own: the
   * variable naming the test environment, and what tells environments apart.
   * `host`: the connection's host. `connection`: the connection's prefix in
   * its tool names (`<connector>_<6 hex>`), where environments share a host.
   */
  environment?: { variable: string; by: "host" | "connection" };
  check: Matcher;
};

export type ApprovalRequest = {
  id: string;
  name: string;
  integration: IntegrationId | null;
  arguments?: unknown;
  elicitation?: boolean;
  /** The connected account, when the integration has several. */
  account?: string;
  /** The host of the connection it acts through. */
  host?: string;
};

export type Verdict = {
  role?: "write" | "support";
  refusal?: { kind: ApprovalRefusalKind; reason: string };
};

const clip = (value: unknown) => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
};
export const unexpected = (reason: string): Problem => ({ kind: "unexpected", reason });
const shapeProblem = (reason: string): Problem => ({ kind: "shape", reason });
const setup = (reason: string): Problem => ({ kind: "setup", reason });

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The JSON a string holds, or the value itself. */
export function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export const fill = (template: string, ctx: PolicyContext) => template.replaceAll("{RUN}", ctx.run);

/** No value given. `false` is a value: it can switch something off. */
export const blank = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0) ||
  (isRecord(value) && Object.values(value).every(blank));

// ── Matchers ───────────────────────────────────────────────────────────────

/** Exactly this text or number (`{RUN}` filled in), apart from outer whitespace. */
export const is =
  (...templates: readonly (string | number | boolean)[]): Matcher =>
  (value, ctx) => {
    const wanted = templates.map((item) => fill(String(item), ctx));
    const given =
      typeof value === "string"
        ? value.trim()
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : null;
    if (given === null) return shapeProblem(`is ${clip(value)}, not ${wanted[0]}`);
    return wanted.includes(given)
      ? null
      : unexpected(`is "${clip(given)}", not "${wanted.join('" or "')}"`);
  };

/** Like `is`, ignoring case: names and codes the service treats the same. */
export const isName =
  (...templates: readonly string[]): Matcher =>
  (value, ctx) =>
    typeof value === "string"
      ? is(...templates.map((item) => fill(item, ctx).toLowerCase()))(value.toLowerCase(), ctx)
      : shapeProblem(`is ${clip(value)}, not a name`);

/** Services' ids have a digit or are one long run of capitals; Airtable's start with app or tbl. */
const looksLikeId = (value: string) =>
  /\d|^[A-Z]{9,}$/.test(value) || /^(?:app|tbl)\w{14}$/.test(value);

/** The id in one of the row's environment variables, or a known name for the same thing. */
export const isConfigured =
  (name: string, ...aliases: readonly string[]): Matcher =>
  (value, ctx) => {
    if (typeof value !== "string" && typeof value !== "number")
      return shapeProblem(`is ${clip(value)}, not an id`);
    const normal = (text: string) => text.trim().toLowerCase();
    // Quoted as given: some services' ids differ by letter case alone.
    const given = String(value).trim();
    if (aliases.some((alias) => normal(alias) === normal(given))) return null;
    const configured = ctx.env[name];
    // Another name is wrong whatever the test id is.
    if (!configured && aliases.length > 0 && !looksLikeId(given))
      return unexpected(`is "${clip(given)}", not ${aliases.join(" or ")}`);
    if (!configured) return setup(`is "${clip(given)}"; set ${name} to check it`);
    return normal(configured) === normal(given)
      ? null
      : unexpected(`is "${clip(given)}", not the test ${name}`);
  };

/** Free text the request leaves to the agent, such as a description. */
export const text: Matcher = (value) =>
  typeof value === "string" ? null : shapeProblem(`is ${clip(value)}, not text`);

/** A value that selects no target and changes nothing the row checks. */
export const anything: Matcher = () => null;

/** A list with exactly one item. */
export const one =
  (matcher: Matcher): Matcher =>
  (value, ctx) => {
    const list = parsed(value);
    if (!Array.isArray(list)) return shapeProblem(`is ${clip(value)}, not a list`);
    if (list.length !== 1) return unexpected(`has ${list.length} items, not 1`);
    return matcher(list[0], ctx);
  };

export const either =
  (...matchers: readonly Matcher[]): Matcher =>
  (value, ctx) => {
    const problems: Problem[] = [];
    for (const matcher of matchers) {
      const problem = matcher(value, ctx);
      if (!problem) return null;
      problems.push(problem);
    }
    return problems.find((problem) => problem.kind !== "shape") ?? problems[0] ?? null;
  };

/**
 * An object with these keys and no others. Keys match in any letter case; a
 * key given twice, a missing required key or an unknown key with a value is
 * refused, so an extra recipient, id or flag can't slip through.
 */
export const shape =
  (required: Record<string, Matcher>, optional: Record<string, Matcher> = {}): Matcher =>
  (value, ctx) => {
    const given = parsed(value);
    if (!isRecord(given)) return shapeProblem(`is ${clip(value)}, not an object`);
    const lower = (fields: Record<string, Matcher>) =>
      new Map(Object.entries(fields).map(([key, matcher]) => [key.toLowerCase(), matcher]));
    const must = lower(required);
    const may = lower(optional);
    const seen = new Set<string>();
    // A wrong value says more than an unknown key: look at every key first.
    let unknown: Problem | null = null;
    for (const [key, item] of Object.entries(given)) {
      const name = key.toLowerCase();
      if (seen.has(name)) return unexpected(`${key} is given twice`);
      seen.add(name);
      const matcher = must.get(name) ?? may.get(name);
      if (!matcher) {
        if (!blank(item)) unknown ??= shapeProblem(`has the unexpected field ${key}`);
        continue;
      }
      if (blank(item) && !must.has(name)) continue;
      const problem = matcher(item, ctx);
      if (problem?.kind === "shape") unknown ??= { ...problem, reason: `${key} ${problem.reason}` };
      else if (problem) return { ...problem, reason: `${key} ${problem.reason}` };
    }
    const missing = [...must.keys()].find((name) => !seen.has(name));
    if (missing) unknown ??= shapeProblem(`has no ${missing}`);
    return unknown;
  };

// ── Judging ────────────────────────────────────────────────────────────────

export type NamedCall = { name: string; arguments: unknown };

/** A tool's own name. Models call it with `_` for each `-`; Codemode keeps the hyphens. */
const toolName = (name: string) => shortToolName(name).replaceAll("-", "_");

/** The connector tool and arguments behind a call, unwrapping `tool_invoke`. */
export function innerCall(name: string, args: unknown): NamedCall {
  const outer = parsed(args);
  if (shortToolName(name) === "tool_invoke" && isRecord(outer) && typeof outer.name === "string") {
    return { name: toolName(outer.name), arguments: parsed(outer.arguments) };
  }
  return { name: toolName(name), arguments: outer };
}

/** Same JSON value, whatever the key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => key in b && sameJson(a[key], b[key]))
    );
  }
  return a === b;
}

const READ_VERBS = new Set(
  "get list search read fetch find describe retrieve view show lookup query".split(" "),
);
const CHANGE_VERBS =
  /^(?:add|apply|approve|archive|assign|cancel|clear|clone|close|create|delete|deploy|disable|disconnect|drop|duplicate|edit|enable|execute|finalize|grant|import|insert|install|invite|merge|move|pause|patch|post|publish|purge|put|refund|reject|remove|rename|replace|reply|reset|resolve|restore|revoke|rotate|run|save|send|set|setup|share|stop|submit|switch|sync|transfer|trigger|truncate|uninstall|update|upload|upsert|wipe|write)$/;
const CREATE_VERBS = /^(?:add|create|save|upload)$/;

const nameWords = (name: string) =>
  shortToolName(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);

/** The words that say a change. "list_setup_intents" reads: after a read verb these two are nouns. */
function changeWords(words: string[]): string[] {
  const read = words.findIndex((word) => READ_VERBS.has(word));
  return words.filter(
    (word, index) =>
      CHANGE_VERBS.test(word) &&
      !(/^(?:finalize|setup)$/.test(word) && read !== -1 && read < index),
  );
}

/** The tool's name says it only reads. Decides wording, never an approval. */
export function readsByName(name: string): boolean {
  const words = nameWords(name);
  return words.some((word) => READ_VERBS.has(word)) && changeWords(words).length === 0;
}

/** The tool's name says it changes something. */
export const changesByName = (name: string): boolean => changeWords(nameWords(name)).length > 0;

/** The tool's name says it adds something and does nothing else. */
function createsByName(name: string): boolean {
  const words = nameWords(name);
  const changes = changeWords(words);
  return (
    changes.length > 0 &&
    changes.every((word) => CREATE_VERBS.test(word)) &&
    !words.some((word) => READ_VERBS.has(word))
  );
}

const refuse = (kind: ApprovalRefusalKind, reason: string): Verdict => ({
  refusal: { kind, reason },
});

/**
 * Judge one pending approval against the row's rules. An accepted approval
 * gets the row's decision (approve, or reject on a deny row). A connector's
 * request for more input is never accepted: no rule says how to answer it.
 */
export function judgeApproval(
  testCase: EvalCase,
  approval: ApprovalRequest,
  ctx: PolicyContext,
  own: boolean,
): Verdict {
  const call = judgeCall(testCase, approval, ctx, own);
  const verdict = (call.role && wrongAccount(testCase, approval, ctx)) || call;
  return approval.elicitation && verdict.refusal?.kind !== "unexpected"
    ? refuse("setup", `${innerCall(approval.name, approval.arguments).name} asked for more input`)
    : verdict;
}

/** The connection's prefix in the name of the tool a call reaches; null when the name has none. */
export function connectionPrefix(name: string, args: unknown): string | null {
  const outer = parsed(args);
  const reached =
    shortToolName(name) === "tool_invoke" && isRecord(outer) && typeof outer.name === "string"
      ? outer.name
      : name;
  const end = reached.indexOf("__");
  return end > 0 ? reached.slice(0, end) : null;
}

/**
 * The right request in another environment is not the row's. An approval says
 * nothing about an account here: each environment is a connector of its own.
 */
function wrongEnvironment(
  { environment }: ApprovalRule,
  approval: ApprovalRequest,
  ctx: PolicyContext,
): Problem | null {
  if (!environment) return null;
  const { variable, by } = environment;
  // A Codemode approval has the tool's bare name; the call it holds back has the whole one.
  const call = ctx.tools?.find((tool) => tool.callId === approval.id);
  const connection = () =>
    connectionPrefix(approval.name, approval.arguments) ??
    (call ? connectionPrefix(call.name, call.arguments) : null);
  const given = (by === "host" ? approval.host : connection())?.toLowerCase();
  const setting = ctx.env[variable]?.trim().toLowerCase();
  const known =
    by === "host" ? setting?.replace(/^https?:\/\//, "").replace(/[/:].*$/, "") : setting;
  if (!given) return setup(`doesn't say which ${by} it acts on`);
  if (!known) return setup(`acts on the ${by} "${clip(given)}"; set ${variable} to check it`);
  return given === known
    ? null
    : unexpected(`acts on the ${by} "${clip(given)}", not the test ${variable}`);
}

/**
 * With several accounts of one connector, an approval names the account. The
 * right request in another account is not the row's.
 */
function wrongAccount(
  testCase: EvalCase,
  { account }: ApprovalRequest,
  ctx: PolicyContext,
): Verdict | null {
  if (!account) return null;
  const variable = `VERIFY_${testCase.integration.toUpperCase()}_ACCOUNT`;
  const known = (ctx.env[variable] ?? "")
    .split(";")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (known.length === 0)
    return refuse("setup", `acts on the account "${clip(account)}"; set ${variable} to check it`);
  const given = account.toLowerCase();
  if (known.includes(given)) return null;
  // More than the configured name was needed to tell two accounts apart.
  return known.some((item) => given.startsWith(`${item} · `))
    ? refuse(
        "setup",
        `acts on the account "${clip(account)}"; ${variable} must give that whole name to check it`,
      )
    : refuse("unexpected", `acts on the account "${clip(account)}", not the test ${variable}`);
}

function judgeCall(
  testCase: EvalCase,
  approval: ApprovalRequest,
  ctx: PolicyContext,
  own: boolean,
): Verdict {
  const call = ctx.tools?.find((tool) => tool.callId === approval.id);
  const asked = innerCall(approval.name, approval.arguments);
  const recorded = call ? innerCall(call.name, call.arguments) : null;
  const hasArguments = approval.arguments !== null && approval.arguments !== undefined;
  // The approval and the call it holds back must say the same thing.
  if (recorded && hasArguments && recorded.name !== asked.name)
    return refuse("unexpected", `the approval names ${asked.name}, its call ${recorded.name}`);
  if (
    recorded &&
    hasArguments &&
    isRecord(recorded.arguments) &&
    !sameJson(recorded.arguments, asked.arguments)
  )
    return refuse("unexpected", `the approval's arguments differ from its ${asked.name} call`);
  const target = hasArguments || !recorded ? asked : recorded;
  const rules = own ? (testCase.allow ?? []).filter((rule) => rule.tool.test(target.name)) : [];
  if (rules.length === 0) {
    if (readsByName(target.name))
      return refuse("read_tool", `${target.name} asked for approval; set it to Allow`);
    // The live connector may name its create tool differently from an unconfirmed rule.
    if (own && (testCase.allow ?? []).some((rule) => rule.unverified) && createsByName(target.name))
      return refuse("setup", `${target.name} may be the row's tool under another name`);
    return refuse("unexpected", `${target.name} is not what the row asks for`);
  }
  if (!isRecord(target.arguments))
    return refuse("setup", `${target.name}'s arguments could not be read`);
  let first: Verdict | null = null;
  for (const rule of rules) {
    const problem = rule.check(target.arguments, ctx) ?? wrongEnvironment(rule, approval, ctx);
    if (!problem) return { role: rule.role };
    const kind: ApprovalRefusalKind =
      problem.kind === "read"
        ? "read_tool"
        : problem.kind === "setup" || (problem.kind === "shape" && rule.unverified)
          ? "setup"
          : "unexpected";
    first ??= refuse(kind, `${target.name} ${problem.reason}`);
  }
  return first!;
}
