import { connectionPrefix, isRecord, parsed } from "./approval-policy";
import {
  integrationForFamily,
  integrationForLabel,
  integrationForToolName,
  shortToolName,
} from "./integrations";
import type {
  AccountLine,
  ApprovalReceipt,
  CardReceipt,
  IntegrationId,
  Receipts,
  ToolReceipt,
} from "./types";

/** The subset of a public session event the parser reads. */
export type EventLike = {
  sequence: number;
  type: string;
  payload?: unknown;
  turnId?: string | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const ERROR_TEXT = [
  /"isError"\s*:\s*true/,
  /^\s*(?:error|failed)\b[:\s]/i,
  /\b(?:mcp_call_failed|mcp_connect_failed|account_reconnect_required|connection_unavailable)\b/,
];

const AUTH_ERROR =
  /\b(?:401 unauthorized|403 forbidden|invalid[_ ]token|token (?:has )?expired)\b/i;

/**
 * The text block the runtime puts first in an MCP tool result the server
 * flagged `isError` (see packages/runtime/src/mcp-result-custom-data.ts),
 * whose own error text follows in later blocks.
 */
const MCP_ERROR_LEAD = "The tool reported an error.";

/** Whether an output is content blocks led by the runtime's MCP error block. */
function mcpErrorBlocks(output: string): boolean {
  const json = parseJson(output);
  if (!Array.isArray(json)) return false;
  const first = record(json[0]);
  return first.type === "text" && first.text === MCP_ERROR_LEAD;
}

/**
 * Auth failures count only in an error-shaped output: plain text, or a
 * top-level `error`/`message`/`detail` field. A ticket or message body that
 * quotes "403 forbidden" doesn't turn a successful read into an error.
 */
function authErrorShaped(output: string): boolean {
  const json = parseJson(output);
  if (typeof json === "string") return AUTH_ERROR.test(json.slice(0, 300));
  const fields = record(json);
  return [fields.error, fields.message, fields.detail].some((value) =>
    AUTH_ERROR.test((text(value) ?? "").slice(0, 300)),
  );
}

const RATE_LIMIT_TEXT = /\b(?:rate[_ -]?limit(?:ed)?|ratelimited|too many requests)\b/i;

/**
 * Whether an errored tool output says the service rate-limited the call. A
 * successful read whose content mentions a rate limit is not one.
 */
export function outputRateLimited(errored: boolean, output: string | null): boolean {
  return errored && output !== null && RATE_LIMIT_TEXT.test(output.slice(0, 4000));
}

const RATE_LIMIT_LEAD =
  /^\s*(?:error:?\s*)?(?:rate[_ -]?limit(?:ed)?|ratelimited|too many requests)\b/i;

/**
 * A plain-text output that opens with a rate-limit phrase ("Rate limit
 * exceeded. Try again in 60 seconds.") is a failed call even without an
 * error flag. A JSON body, or text that only mentions a rate limit later, is not.
 */
function rateLimitShaped(output: string): boolean {
  const shown = parseJson(output);
  return typeof shown === "string" && RATE_LIMIT_LEAD.test(shown.slice(0, 200));
}

/** Whether a tool output reports a failure. Conservative: unknown shapes count as success. */
export function outputErrored(payload: Record<string, unknown>, output: string | null): boolean {
  if (payload.isError === true || payload.error) return true;
  const status = typeof payload.status === "string" ? payload.status.toLowerCase() : null;
  if (status === "failed" || status === "error") return true;
  if (output === null) return false;
  const head = output.slice(0, 4000);
  return (
    ERROR_TEXT.some((pattern) => pattern.test(head)) ||
    mcpErrorBlocks(output) ||
    authErrorShaped(output) ||
    rateLimitShaped(output)
  );
}

const ACCOUNT_DESCRIPTION =
  /"name"\s*:\s*"([^"]+)"\s*,\s*"description"\s*:\s*"Account: ([^"]+?)\s*(?:—|·|-)\s/g;

/** Map model-visible tool names to integrations from tool_search/tool_list outputs. */
function accountLabelsFromOutputs(outputs: readonly string[]): Map<string, IntegrationId> {
  const map = new Map<string, IntegrationId>();
  for (const output of outputs) {
    for (const match of output.matchAll(ACCOUNT_DESCRIPTION)) {
      const name = match[1];
      const id = integrationForLabel(match[2]);
      if (name && id) map.set(name, id);
    }
  }
  return map;
}

const OGTOOL_CALL = /\bogtool\s+call\s+([A-Za-z0-9_.:/-]+)/;
/** White space in a command, where a backslash can continue the line. */
const SPACE = String.raw`(?:\s|\\\r?\n)+`;
/** Every connector call in a command, through `ogtool` or the native client's `codemode`. */
const SHELL_CALLS = new RegExp(
  String.raw`\b(?:ogtool|codemode)["']?${SPACE}call${SPACE}` +
    String.raw`(?:--save-image${SPACE}\S+${SPACE}|--[\w-]+(?:=\S+)?${SPACE})*["']?([A-Za-z0-9_.:/-]+)`,
  "g",
);
/** `ogtool list` prints "connection.tool"; the other calls are "connection__tool". */
function calledName(path: string): string {
  const [, connection, tool] = /^(.+)(?:\.|__)(.+?)$/.exec(path) ?? [];
  return connection && tool ? `${connection.replaceAll("__", "_")}__${tool}` : path;
}

/** A tool entry in JSON that was cut off, so it can't be parsed. */
const CUT_ENTRY =
  /"name\\*"\s*:\s*\\*"([^"\\]+)\\*"\s*,\s*\\*"description\\*"\s*:\s*\\*"Account: ([^\n"\\]+)/g;
/** A tool listed in plain text: "- name: description". */
const NOTED = /^- ([^\s:]+): Account: (.+)$/gm;

/** The tools that open with an account line in discovery output: name and line. */
function describedTools(output: string): [name: string, line: string][] {
  const found: [string, string][] = [];
  const walk = (value: unknown): void => {
    const item = parsed(value);
    if (typeof item === "string") {
      const patterns = /^\s*[[{]/.test(item) ? [CUT_ENTRY, NOTED] : [NOTED];
      for (const pattern of patterns)
        for (const [, name, line] of item.matchAll(pattern)) found.push([name!, line!]);
    } else if (Array.isArray(item)) item.forEach(walk);
    else if (isRecord(item)) {
      const { name, description } = item;
      // A tool's own schema and text can say anything; only the start of its description counts.
      if (typeof name === "string" && typeof description === "string") {
        const [line = ""] = description.split("\n");
        if (line.startsWith("Account: ")) found.push([name, line.slice("Account: ".length)]);
        // A namespace lists its own tools.
        if (Array.isArray(item.tools)) item.tools.forEach(walk);
      } else Object.values(item).forEach(walk);
    }
  };
  walk(output);
  return found;
}

/** The account, then its workspace and more where given, then who may use it. */
const ACCOUNT_LINE = /^([^—·]+?) — ([^·]+?)((?: · [^·]+?)*?) · (Yours|Shared)\b/;

/**
 * The account lines on the tools that discovery listed. A line that can't be
 * read is kept without an account, unless its connection has a readable one.
 */
export function accountLinesFrom(discovered: readonly string[]): AccountLine[] {
  const lines = new Map<string, AccountLine>();
  for (const value of discovered) {
    for (const [name, shown] of describedTools(value)) {
      const integration = integrationForLabel(shown.split(" — ")[0]);
      if (!integration) continue;
      const connection = connectionPrefix(name, undefined);
      const [, , account = "", rest = "", owner] = ACCOUNT_LINE.exec(shown) ?? [];
      // "Connected Oct 25" and what follows it only tell equal accounts apart.
      const workspace = rest.split(/ · Connected [A-Z][a-z]{2} \d/)[0]!.split(" · ")[1];
      const line: AccountLine = {
        integration,
        ...(connection ? { connection } : {}),
        account,
        ...(workspace ? { workspace } : {}),
        owner: owner === "Shared" ? "shared" : "yours",
      };
      lines.set(JSON.stringify(line), line);
    }
  }
  const all = [...lines.values()];
  return all.filter(
    (line) =>
      line.account || !all.some((other) => other.account && other.connection === line.connection),
  );
}

/** Calls whose output lists tools. Any other output can quote an account line it was sent. */
const isDiscovery = (payload: Record<string, unknown>) =>
  payload.name === "tool_search" ||
  payload.name === "tool_list" ||
  payload.toolFamily === "tool_search";

/**
 * The MCP server's own name from a tool result (`_meta` serverInfo), such as
 * "linear". Some model routes record connector calls without a tool family,
 * and generic tool names (`list_issues`) name no integration on their own.
 */
export function mcpServerName(output: string | null): string | null {
  if (!output) return null;
  const meta = record(record(parseJson(output))._meta);
  const name = record(meta["io.modelcontextprotocol/serverInfo"]).name;
  if (typeof name === "string") return name;
  return (
    /"io\.modelcontextprotocol\/serverInfo"\s*:\s*\{\s*"name"\s*:\s*"([^"]+)"/.exec(output)?.[1] ??
    null
  );
}

/**
 * One question to the person. A connector that asks for more input while its
 * approved call runs reuses the call's approval id with a round number.
 */
export const approvalKey = (approvalId: string, round?: number) =>
  round === undefined ? approvalId : `${approvalId}#${round}`;

/**
 * Rebuild tool calls, approvals, connect cards and the answer from a
 * session's forensic events. The events are the source of truth: grading
 * never trusts the answer text alone.
 */
export function parseReceipts(events: readonly EventLike[]): Receipts {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  const created = new Map<string, { event: EventLike; payload: Record<string, unknown> }>();
  const outputs = new Map<string, Record<string, unknown>>();
  const approvals: ApprovalReceipt[] = [];
  const approvalById = new Map<string, ApprovalReceipt>();
  const cards: CardReceipt[] = [];
  const answers: string[] = [];
  const turnStatuses: string[] = [];
  let humanInputRequests = 0;
  const usage = {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    costMicros: null as number | null,
    unpricedTurns: 0,
  };
  // A turn's charge is `usage.creditsMicros` on its latest terminal event
  // (`TurnUsage` in @opengeni/contracts). Null there, or no `usage` at all,
  // means the price is unknown: never a 0.
  const turnCharges = new Map<string, unknown>();
  const addTurnCharge = (event: EventLike, payload: Record<string, unknown>) => {
    turnCharges.set(event.turnId ?? `seq-${event.sequence}`, record(payload.usage).creditsMicros);
  };

  for (const event of ordered) {
    const payload = record(event.payload);
    switch (event.type) {
      case "agent.toolCall.created": {
        const id = typeof payload.id === "string" ? payload.id : `seq-${event.sequence}`;
        created.set(id, { event, payload });
        break;
      }
      case "agent.toolCall.output": {
        if (typeof payload.id === "string") outputs.set(payload.id, payload);
        break;
      }
      case "session.requiresAction": {
        const list = Array.isArray(payload.approvals) ? payload.approvals : [];
        for (const raw of list) {
          const approval = record(raw);
          const approvalId = typeof approval.id === "string" ? approval.id : null;
          const asks = record(approval.elicitation);
          const round = typeof asks.round === "number" ? asks.round : undefined;
          if (!approvalId || approvalById.has(approvalKey(approvalId, round))) continue;
          const name = typeof approval.name === "string" ? approval.name : "tool";
          // Approvals carry the connector's display metadata; it names the
          // integration even when no matching tool call was recorded.
          const display = record(approval.display);
          const rawItem = record(approval.rawItem ?? approval.raw);
          const shown = approval.arguments ?? rawItem.arguments;
          // Given only where the connector has several accounts. It is compared
          // whole: an account may be named like its connector.
          const account =
            typeof display.accountLabel === "string" ? display.accountLabel.trim() : "";
          const receipt: ApprovalReceipt = {
            approvalId,
            name,
            integration:
              (typeof display.providerDomain === "string"
                ? integrationForFamily(`integration:${display.providerDomain}`)
                : null) ??
              integrationForLabel(
                typeof display.serverLabel === "string" ? display.serverLabel : null,
              ) ??
              integrationForLabel(typeof display.connector === "string" ? display.connector : null),
            decision: null,
            sequence: event.sequence,
            ...(shown === undefined ? {} : { arguments: parseJson(shown) }),
            ...(account ? { account } : {}),
            ...(typeof display.providerDomain === "string" ? { host: display.providerDomain } : {}),
            ...(approval.elicitation ? { elicitation: true } : {}),
            ...(round === undefined ? {} : { round }),
          };
          approvals.push(receipt);
          approvalById.set(approvalKey(approvalId, round), receipt);
        }
        break;
      }
      case "user.approvalDecision": {
        const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : null;
        const decision =
          payload.decision === "approve" || payload.decision === "reject" ? payload.decision : null;
        const round =
          typeof payload.elicitationRound === "number" ? payload.elicitationRound : undefined;
        const receipt = approvalId
          ? (approvalById.get(approvalKey(approvalId, round)) ??
            [...approvals].reverse().find((approval) => approval.approvalId === approvalId))
          : undefined;
        if (receipt) receipt.decision = decision;
        break;
      }
      case "tool.auth_needed": {
        const capability = record(payload.capability);
        const capabilityName = typeof capability.name === "string" ? capability.name : null;
        const capabilityId = typeof capability.id === "string" ? capability.id : null;
        const providerDomain =
          typeof payload.providerDomain === "string" ? payload.providerDomain : null;
        cards.push({
          capabilityId,
          capabilityName,
          providerDomain,
          integration:
            integrationForLabel(capabilityName) ??
            integrationForLabel(capabilityId) ??
            (providerDomain ? integrationForFamily(`integration:${providerDomain}`) : null),
          sequence: event.sequence,
        });
        break;
      }
      case "agent.message.completed": {
        if (typeof payload.text === "string" && payload.text.trim()) answers.push(payload.text);
        break;
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
        turnStatuses.push(event.type.slice("turn.".length));
        addTurnCharge(event, payload);
        break;
      case "turn.interrupted":
        turnStatuses.push(event.type.slice("turn.".length));
        break;
      case "turn.superseded":
        addTurnCharge(event, payload);
        break;
      default: {
        if (/humaninput/i.test(event.type) && /request/i.test(event.type)) humanInputRequests += 1;
        if (/usage/i.test(event.type)) {
          const tokens = record(payload.usage ?? payload);
          const number = (key: string) =>
            typeof tokens[key] === "number" ? (tokens[key] as number) : 0;
          usage.inputTokens += number("inputTokens");
          usage.cachedTokens += number("cachedInputTokens") + number("cachedTokens");
          usage.outputTokens += number("outputTokens");
        }
      }
    }
  }

  for (const charged of turnCharges.values()) {
    if (typeof charged === "number") usage.costMicros = (usage.costMicros ?? 0) + charged;
    else usage.unpricedTurns += 1;
  }

  const outputTexts = [...outputs.values()].map((payload) => text(payload.output) ?? "");
  const labelled = accountLabelsFromOutputs(outputTexts);
  // Discovery results can reach the model in the call itself (native tool
  // search returns them with the call), not only in the output event.
  const discovered = [...created].flatMap(([id, { payload }]) =>
    isDiscovery(payload)
      ? [text(outputs.get(id)?.output) ?? "", text(record(payload.raw).providerData) ?? ""]
      : [],
  );
  const accountLines = accountLinesFrom(discovered);
  const vouchedLabels = accountLabelsFromOutputs(discovered);

  const tools: ToolReceipt[] = [];
  for (const [callId, { event, payload }] of created) {
    const name = typeof payload.name === "string" ? payload.name : "tool";
    const args = parseJson(payload.arguments);
    let effectiveName = name;
    if (name === "tool_invoke") {
      const invoked = record(args).name;
      if (typeof invoked === "string") effectiveName = invoked;
    }
    const family = typeof payload.toolFamily === "string" ? payload.toolFamily : null;
    const display = record(payload.display);
    const outputPayload = outputs.get(callId);
    const output = outputPayload ? text(outputPayload.output) : null;
    const attribute = (labels: Map<string, IntegrationId>) =>
      (effectiveName === name ? integrationForFamily(family) : null) ??
      (effectiveName === name && typeof display.providerDomain === "string"
        ? integrationForFamily(`integration:${display.providerDomain}`)
        : null) ??
      labels.get(effectiveName) ??
      integrationForLabel(typeof display.serverLabel === "string" ? display.serverLabel : null) ??
      (effectiveName === name
        ? integrationForLabel(typeof display.connector === "string" ? display.connector : null)
        : null) ??
      integrationForToolName(effectiveName) ??
      integrationForLabel(mcpServerName(output));
    let integration = attribute(labelled);
    const vouched = attribute(vouchedLabels);
    const differs = vouched !== integration;
    let shellCalls: ToolReceipt["shellCalls"];
    if (name === "exec_command") {
      const command = typeof record(args).cmd === "string" ? (record(args).cmd as string) : "";
      shellCalls = [...command.matchAll(SHELL_CALLS)].map(([, path]) => {
        const called = calledName(path!);
        return {
          name: called,
          integration:
            vouchedLabels.get(shortToolName(called)) ??
            integrationForLabel(path!.replace(/[._/]/g, " ")),
        };
      });
      const path = integration ? undefined : OGTOOL_CALL.exec(command)?.[1];
      if (path) {
        effectiveName = path;
        integration =
          labelled.get(shortToolName(path)) ?? integrationForLabel(path.replace(/[._/]/g, " "));
      }
    }
    const errored = outputPayload ? outputErrored(outputPayload, output) : false;
    // Ending a turn, the product writes an output for each call still pending.
    const outcomeUnknown = record(outputPayload?.recovery).outcome === "unknown";
    tools.push({
      callId,
      name,
      effectiveName,
      family,
      integration,
      ...(differs ? { vouched } : {}),
      ...(shellCalls?.length ? { shellCalls } : {}),
      arguments: args,
      output,
      errored,
      completed: outputPayload !== undefined,
      ...(outcomeUnknown ? { outcomeUnknown } : {}),
      rateLimited: outputRateLimited(errored, output),
      sequence: event.sequence,
    });
  }

  for (const approval of approvals) {
    // Only the call the approval holds back speaks for it: another call of a
    // tool with the same name may belong to another connection.
    const matching = tools.find((tool) => tool.callId === approval.approvalId);
    approval.integration =
      approval.integration ??
      matching?.integration ??
      labelled.get(approval.name) ??
      integrationForToolName(approval.name);
  }

  return {
    tools,
    approvals,
    cards,
    accountLines,
    humanInputRequests,
    finalAnswer: answers.join("\n\n"),
    turnStatuses,
    usage,
  };
}
