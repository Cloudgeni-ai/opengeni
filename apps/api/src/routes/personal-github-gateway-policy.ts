import {
  GITHUB_REST_READ_TOOL_NAMES,
  UNATTENDED_APPROVAL_REFUSAL_TEXT,
  agentToolPermissionFor,
} from "@opengeni/contracts";
import type { AgentToolPermissionRuleInput, ToolReviewContext } from "@opengeni/contracts";
import {
  beginConnectorActionExecution,
  completeConnectorActionExecution,
  type ConnectorActionAttemptIdentity,
  getSessionCanUseChain,
  githubGatewayApprovalForRequest,
  resolveAttemptConnectorToolDecision,
  type Database,
  type ResolvedConnectorActionPolicy,
} from "@opengeni/db";
import {
  GITHUB_SENSITIVE_REQUEST_POLICY_NAME,
  agentSetupCanUseRuleSets,
  agentToolPermissionSetsForEnforcement,
  githubSensitiveRequestDecision,
} from "@opengeni/core";
import type { PersonalGitHubGitBrokerClaims } from "@opengeni/github";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { createGunzip, gunzip } from "node:zlib";
import {
  ZERO_OID,
  packBoundary,
  eventLoopYielder,
  parseReceivePackRequest,
  readPackCommits,
  receivePackRejection,
  type ReceivePackCommand,
  type ReceivePackRequest,
} from "../integrations/git-receive-pack";
import {
  refRewriteFollowsPolicy,
  type GitHubGatewayAction,
} from "../integrations/github-gateway-requests";
import { createFairQueue } from "../fair-queue";

/** The policy actions of `gh` and Git requests are the `github_personal` tools' own. */
export const PERSONAL_GITHUB_POLICY_SERVER_ID = "github_personal";

/** A request the gateway runs without a matching policy action. */
const UNMAPPED_REQUEST_TOOL = "github_request";

export type GatewayDecisionIdentity = {
  claims: PersonalGitHubGitBrokerClaims;
  initiator: ConnectorActionAttemptIdentity["initiator"];
  unattended: boolean;
};

export type GatewayDecision =
  | { kind: "allow" }
  | { kind: "run"; requestId: string }
  | { kind: "refuse"; status: 403 | 409; message: string; waiting: boolean };

export type GatewayDecisionInput = {
  action: Extract<GitHubGatewayAction, { kind: "write" }>;
  /** Binds an approval to this exact request. */
  digest: string;
  /** What the approval card shows (stored with the request). */
  reviewArguments: Record<string, unknown>;
  title: string;
};

export type GatewayDecider = (
  identity: GatewayDecisionIdentity,
  input: GatewayDecisionInput,
) => Promise<GatewayDecision>;

export type GatewayCompleter = (
  identity: GatewayDecisionIdentity,
  requestId: string,
  outcome: "completed" | "uncertain" | "not_executed",
) => Promise<void>;

/**
 * Decides one `gh` read (REST or GraphQL) against the chat's agents' Can
 * use: refused when they block every built-in GitHub read tool, else allowed.
 */
export type GatewayReadDecider = (
  identity: GatewayDecisionIdentity,
  title: string,
) => Promise<Extract<GatewayDecision, { kind: "allow" } | { kind: "refuse" }>>;

/** The agent setup floor for an ordinary Git push, or null where no setup applies. */
export type GatewayPushFloor = (
  identity: GatewayDecisionIdentity,
) => Promise<"allow" | "ask" | "block" | null>;

const DECISION_RANK = { allow: 0, ask: 1, block: 2 } as const;

/** The provider domain a Can use rule may name for `gh` and Git requests. */
const PERSONAL_GITHUB_PROVIDER_DOMAIN = "github.com";

/**
 * The strictest Can use choice of a chat's agents for one gateway tool, or
 * null when none names it. Rules match the `github_personal` server id or
 * `github.com`, the same as the agent's built-in GitHub tools.
 */
export function agentGatewayFloor(
  ruleSets: readonly (readonly AgentToolPermissionRuleInput[])[],
  toolName: string,
): "allow" | "ask" | "block" | null {
  let strictest: "allow" | "ask" | "block" | null = null;
  for (const rules of ruleSets) {
    const decision = agentToolPermissionFor(rules, {
      serverId: PERSONAL_GITHUB_POLICY_SERVER_ID,
      providerDomain: PERSONAL_GITHUB_PROVIDER_DOMAIN,
      toolName,
    });
    if (decision && (strictest === null || DECISION_RANK[decision] > DECISION_RANK[strictest])) {
      strictest = decision;
    }
  }
  return strictest;
}

/**
 * A policy lookup raised to the agents' Can use floor: Allow or no rule
 * leaves the person's decision unchanged; Ask and Block only make it stricter.
 * `agentBlocked` records whether an agent rule caused a Block.
 */
export function withAgentGatewayFloor(
  ruleSets: readonly (readonly AgentToolPermissionRuleInput[])[],
  lookup: GatewayPolicyLookup,
): { lookup: GatewayPolicyLookup; agentBlocked: () => boolean } {
  let agentBlocked = false;
  return {
    agentBlocked: () => agentBlocked,
    lookup: async (input) => {
      const decision = await lookup(input);
      const floor = agentGatewayFloor(ruleSets, input.toolName);
      if (!floor || DECISION_RANK[floor] <= DECISION_RANK[decision]) return decision;
      if (floor === "block") agentBlocked = true;
      return floor;
    },
  };
}

/**
 * Whether the chat's agents block every built-in GitHub read tool. A `gh`
 * read can't be matched to one tool, so it follows Can use only when the
 * agents can't read GitHub through the built-in tools at all (for example
 * Block on all of GitHub's tools); a rule on one read tool applies to that
 * tool only. Ask first isn't applied to reads: the gateway has no approval
 * for reads, and the person's own GitHub settings don't cover reads either.
 */
export function agentsBlockEveryGitHubRead(
  ruleSets: readonly (readonly AgentToolPermissionRuleInput[])[],
): boolean {
  return (
    ruleSets.length > 0 &&
    GITHUB_REST_READ_TOOL_NAMES.every(
      (toolName) => agentGatewayFloor(ruleSets, toolName) === "block",
    )
  );
}

async function sessionAgentRuleSets(
  db: Database,
  claims: PersonalGitHubGitBrokerClaims,
): Promise<AgentToolPermissionRuleInput[][]> {
  const { agents, setups } = await sessionCanUseRuleSets(db, claims);
  return [...agents, ...setups];
}

async function sessionCanUseRuleSets(
  db: Database,
  claims: PersonalGitHubGitBrokerClaims,
  setupsOnly = false,
): Promise<{ agents: AgentToolPermissionRuleInput[][]; setups: AgentToolPermissionRuleInput[][] }> {
  const chain = await getSessionCanUseChain(db, {
    workspaceId: claims.workspaceId,
    sessionId: claims.sessionId,
    setupsOnly,
  });
  return {
    agents: chain.agents.flatMap((agent) => agentToolPermissionSetsForEnforcement(agent)),
    // An agent setup's chat takes a first look and changes nothing.
    setups: agentSetupCanUseRuleSets(chain.setups).map((set) => set.rules),
  };
}

/**
 * The setup floor for an ordinary push (a new ref or a fast-forward), which
 * otherwise goes on without a decision: null when no agent setup's chat is
 * in the chain, so other chats push as before.
 */
export function databaseGatewayPushFloor(db: Database): GatewayPushFloor {
  return async (identity) => {
    // Only the setups: an ordinary push never loads the chat's agents.
    const { setups } = await sessionCanUseRuleSets(db, identity.claims, true);
    return setups.length > 0 ? agentGatewayFloor(setups, "ref_create") : null;
  };
}

/** `gh` reads follow the chat's agents' Can use (see `agentsBlockEveryGitHubRead`). */
export function databaseGatewayReadDecider(db: Database): GatewayReadDecider {
  return async (identity, title) =>
    agentsBlockEveryGitHubRead(await sessionAgentRuleSets(db, identity.claims))
      ? {
          kind: "refuse",
          status: 403,
          waiting: false,
          message: `Blocked by this agent's Can use: ${title}. Do not retry it.`,
        }
      : { kind: "allow" };
}

function connectorIdentity(identity: GatewayDecisionIdentity): ConnectorActionAttemptIdentity {
  const { claims } = identity;
  return {
    accountId: claims.accountId,
    workspaceId: claims.workspaceId,
    sessionId: claims.sessionId,
    turnId: claims.turnId,
    attemptId: claims.attemptId,
    executionGeneration: claims.executionGeneration,
    initiator: identity.initiator,
  };
}

export function waitingForApprovalMessage(title: string): string {
  return `Waiting for approval: ${title}. End your turn now; after the person approves, run the same command again.`;
}

/** How one policy action of a gateway request resolves against the person's policies. */
export type GatewayPolicyLookup = (input: {
  toolName: string;
  defaultDecision: "allow" | "ask";
  decide?: (resolved: ResolvedConnectorActionPolicy) => "allow" | "ask" | "block";
}) => Promise<"allow" | "ask" | "block">;

/**
 * The strictest decision of a write's policy actions, and the policy action
 * an approval records. A sensitive write adds the Settings and deletions
 * action, which asks without an explicit choice for it. A write whose
 * repositories the gateway can't confirm (`unscoped`) asks even when every
 * policy allows it; Block still wins.
 *
 * The recorded action is the one whose policy decided, preferring Settings and
 * deletions when it is among the strictest, so the approval card names what
 * asked. A request run again after its approval reuses the action its approval
 * recorded (see `databaseGatewayDecider`), so a later policy change can't
 * break the match.
 */
export async function strictestGatewayPolicy(
  action: GatewayDecisionInput["action"],
  lookup: GatewayPolicyLookup,
): Promise<{ decision: "allow" | "ask" | "block"; toolName: string }> {
  const tools = [
    ...(action.tools.length > 0 ? action.tools : [UNMAPPED_REQUEST_TOOL]),
    ...(action.sensitive ? [GITHUB_SENSITIVE_REQUEST_POLICY_NAME] : []),
  ];
  const decisions = new Map<string, "allow" | "ask" | "block">();
  let strictest: "allow" | "ask" | "block" = "allow";
  for (const toolName of tools) {
    const decision =
      toolName === GITHUB_SENSITIVE_REQUEST_POLICY_NAME
        ? await lookup({ toolName, defaultDecision: "ask", decide: githubSensitiveRequestDecision })
        : await lookup({ toolName, defaultDecision: "allow" });
    if (!decisions.has(toolName)) decisions.set(toolName, decision);
    if (DECISION_RANK[decision] > DECISION_RANK[strictest]) strictest = decision;
  }
  const toolName =
    decisions.get(GITHUB_SENSITIVE_REQUEST_POLICY_NAME) === strictest
      ? GITHUB_SENSITIVE_REQUEST_POLICY_NAME
      : tools.find((tool) => decisions.get(tool) === strictest)!;
  if (action.unscoped && strictest === "allow") strictest = "ask";
  return { decision: strictest, toolName };
}

/**
 * Decide one write from the strictest of its actions' policies, plus the
 * person's Settings and deletions policy (Ask without a choice) for a
 * sensitive request: Block wins, Ask opens the normal approval card,
 * otherwise it runs. An approved request runs once when the same request is
 * sent again in the turn.
 */
export function databaseGatewayDecider(db: Database): GatewayDecider {
  return async (identity, input) => {
    const ledgerIdentity = connectorIdentity(identity);
    // The chat's agents (its own and each above it) apply their Can use here
    // too, so `gh pr merge` follows the same Block as the merge tool. Read
    // per request (the worker reads them once per attempt), so an edit can
    // reach `gh` a turn sooner; either way it only makes calls stricter.
    const agentRuleSets = await sessionAgentRuleSets(db, identity.claims);
    const floored = withAgentGatewayFloor(agentRuleSets, (lookup) =>
      resolveAttemptConnectorToolDecision(db, ledgerIdentity, {
        connectionId: identity.claims.connectionId,
        serverId: PERSONAL_GITHUB_POLICY_SERVER_ID,
        ...lookup,
      }),
    );
    const { decision: strictest, toolName: decidingTool } = await strictestGatewayPolicy(
      input.action,
      floored.lookup,
    );
    if (strictest === "block") {
      return {
        kind: "refuse",
        status: 403,
        waiting: false,
        message: floored.agentBlocked()
          ? `Blocked by this agent's Can use: ${input.title}. Do not retry it.`
          : `Blocked by the person's GitHub action settings: ${input.title}.`,
      };
    }
    if (strictest === "allow") return { kind: "allow" };
    // A request run again after its approval keeps the action it was recorded
    // under, even if the gateway now classifies it differently.
    const recorded = await githubGatewayApprovalForRequest(db, ledgerIdentity, input.digest);
    const approvalId = recorded.approvalId;
    const approvalTool = recorded.toolName ?? decidingTool;
    const reviewContext: ToolReviewContext = {
      kind: "api",
      title: input.title.slice(0, 256),
    };
    if (identity.unattended) {
      return {
        kind: "refuse",
        status: 403,
        waiting: false,
        message: UNATTENDED_APPROVAL_REFUSAL_TEXT,
      };
    }
    const begun = await beginConnectorActionExecution(db, ledgerIdentity, {
      approvalId,
      connectionId: identity.claims.connectionId,
      serverId: PERSONAL_GITHUB_POLICY_SERVER_ID,
      toolName: approvalTool,
      actionName: approvalTool,
      arguments: input.reviewArguments,
      reviewContext,
      defaultDecision: "ask",
      minimumDecision: "ask",
    });
    if (begun.allowed) {
      return begun.managed ? { kind: "run", requestId: begun.requestId } : { kind: "allow" };
    }
    switch (begun.reason) {
      case "approval_required":
        return {
          kind: "refuse",
          status: 403,
          waiting: true,
          message: waitingForApprovalMessage(input.title),
        };
      case "rejected":
        return {
          kind: "refuse",
          status: 403,
          waiting: false,
          message: `Declined by the person: ${input.title}. Do not retry it.`,
        };
      case "blocked":
        return {
          kind: "refuse",
          status: 403,
          waiting: false,
          message: `Blocked by the person's GitHub action settings: ${input.title}.`,
        };
      default:
        return {
          kind: "refuse",
          status: 409,
          waiting: false,
          message: `This exact request already started and its outcome is unknown: ${input.title}. Check GitHub before trying again.`,
        };
    }
  };
}

export function databaseGatewayCompleter(db: Database): GatewayCompleter {
  return async (identity, requestId, outcome) => {
    await completeConnectorActionExecution(db, {
      accountId: identity.claims.accountId,
      workspaceId: identity.claims.workspaceId,
      requestId,
      attemptId: identity.claims.attemptId,
      outcome,
    });
  };
}

/** Stable JSON: object keys sorted, so the same request always has the same digest. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}

export function requestDigest(parts: unknown[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    if (part instanceof Uint8Array) hash.update(part);
    else hash.update(canonicalJson(part));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 40);
}

/** `requestDigest` of a push's ref updates, letting other requests run while it works. */
async function pushDigest(repository: string, commands: ReceivePackCommand[]): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`${canonicalJson("git-push")}\0${canonicalJson(repository)}\0[`);
  const yieldIfDue = eventLoopYielder();
  let separator = "";
  for (const command of commands) {
    const pause = yieldIfDue();
    if (pause) await pause;
    hash.update(separator + canonicalJson([command.oldOid, command.newOid, command.ref]));
    separator = ",";
  }
  hash.update("]\0");
  return hash.digest("hex").slice(0, 40);
}

/**
 * Read a request body up to `maxBytes`. Returns the bytes read and, when the
 * body is longer, a stream that replays them followed by the rest.
 */
export async function readBodyPrefix(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; complete: boolean; stream: ReadableStream<Uint8Array> | null }> {
  if (!body) return { bytes: new Uint8Array(), complete: true, stream: null };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > maxBytes) {
      const prefix = Buffer.concat(chunks);
      let replayed = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!replayed) {
            replayed = true;
            controller.enqueue(prefix);
            return;
          }
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => undefined);
        },
      });
      return { bytes: prefix, complete: false, stream };
    }
  }
  return { bytes: Buffer.concat(chunks), complete: true, stream: null };
}

export const PUSH_INSPECTION_MAX_BYTES = 64 * 1024 * 1024;
/** Most history read for all branches of a push together, in commits and extra parents. */
const PUSH_WALK_MAX_WORK = 1_000_000;
/** Commits where new history joins existing history that GitHub is asked about, per branch. */
const MAX_ANCESTRY_CHECKS = 8;
/** Reading a push takes memory and time, so one is read at a time, people taking turns. */
const readInTurn = createFairQueue();
/** Enough of a push for its first command line, which carries the capabilities. */
const PUSH_HEAD_BYTES = 4096;

/** The first `length` bytes a gzip body inflates to, or fewer when it is cut short or damaged. */
async function gunzipHead(bytes: Uint8Array, length: number): Promise<Uint8Array> {
  const inflated: Buffer[] = [];
  let size = 0;
  const stream = createGunzip();
  try {
    stream.end(bytes);
    for await (const chunk of stream) {
      inflated.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= length) break;
    }
  } catch {
    // What came out before the damage still counts.
  } finally {
    stream.destroy();
  }
  return Buffer.concat(inflated).subarray(0, length);
}

/** What reading a push found, small enough to keep while GitHub or a person is asked. */
type PushReading =
  | { request: null; head: Uint8Array }
  | {
      request: ReceivePackRequest;
      /** Branch updates; one is a fast-forward if its old tip is an ancestor of any of `joins`. */
      updates: { command: ReceivePackCommand; fastForward: boolean; joins: string[] }[];
    };

async function readPush(
  body: { bytes: Uint8Array; complete: boolean },
  gzip: boolean,
): Promise<PushReading> {
  let raw: Uint8Array | null = body.bytes;
  if (gzip) {
    try {
      // Off the event loop, and only to the same limit as a plain body: a push
      // that inflates further is one this reader cannot read.
      raw = body.complete
        ? await promisify(gunzip)(body.bytes, { maxOutputLength: PUSH_INSPECTION_MAX_BYTES })
        : null;
    } catch {
      raw = null;
    }
  }
  const request = raw ? await parseReceivePackRequest(raw) : null;
  if (!request || !raw) {
    // A compressed push is inflated only as far as its first bytes.
    const head = raw
      ? new Uint8Array(raw.subarray(0, PUSH_HEAD_BYTES))
      : await gunzipHead(body.bytes, PUSH_HEAD_BYTES);
    return { request: null, head };
  }
  const moved = request.commands.filter(
    (command) => command.newOid !== ZERO_OID && command.oldOid !== ZERO_OID,
  );
  // Past the inspection limit the commits before the cut still count.
  const pack =
    moved.length > 0 && request.packOffset < raw.length
      ? await readPackCommits(raw.subarray(request.packOffset))
      : null;
  const updates: Extract<PushReading, { request: ReceivePackRequest }>["updates"] = [];
  let remaining = PUSH_WALK_MAX_WORK;
  const yieldIfDue = eventLoopYielder();
  for (const command of moved) {
    const pause = yieldIfDue();
    if (pause) await pause;
    if (!pack?.commits.has(command.newOid)) {
      // Moving a ref to a commit GitHub already has (no new objects).
      updates.push({ command, fastForward: false, joins: [command.newOid] });
      continue;
    }
    const walk = await packBoundary(pack.commits, command.newOid, command.oldOid, {
      maxWork: remaining,
    });
    remaining -= walk.work;
    // The new history joins existing history at these commits; the old tip
    // must be an ancestor of one of them.
    updates.push({
      command,
      fastForward: walk.reachedOld,
      joins: walk.boundary.slice(0, MAX_ANCESTRY_CHECKS),
    });
  }
  return { request, updates };
}

/** Whether `base` is an ancestor of (or equal to) `head` on GitHub; null when unknown. */
export type GitHubAncestryCheck = (base: string, head: string) => Promise<boolean | null>;

export type PushInspection =
  | { kind: "forward"; body: Uint8Array | ReadableStream<Uint8Array>; requestId: string | null }
  | { kind: "respond"; response: Response };

/** Told once Opengeni has what it reads of a push, so the client is no longer waited for; `signal` is whether it left. */
export type PushTurn = { signal: AbortSignal; waiting: () => void };

function refLabel(ref: string): string {
  return ref.replace(/^refs\/heads\//u, "").replace(/^refs\/tags\//u, "tag ");
}

/**
 * Inspect a `git-receive-pack` request. Deleting or force-pushing a branch
 * other than the default branch follows the person's `ref_create` policy;
 * the default branch, a tag or any other ref also follows their Settings and
 * deletions policy, as does a push this reader cannot read. Any other push is
 * unchanged. A refused push gets Git's own per-ref rejection with Opengeni's
 * reason.
 */
export async function inspectPersonalGitHubPush(input: {
  body: ReadableStream<Uint8Array> | null;
  gzip: boolean;
  repositoryFullName: string;
  /** The repository's default branch; null (or absent) when unknown, so every rewrite is sensitive. */
  defaultBranch?: string | null;
  isAncestor: GitHubAncestryCheck;
  identity: GatewayDecisionIdentity;
  decide: GatewayDecider;
  /** The agent setup floor for an ordinary push; absent or null: it goes on as before. */
  pushFloor?: GatewayPushFloor | undefined;
  turn?: PushTurn | undefined;
}): Promise<PushInspection> {
  const prefix = await readBodyPrefix(input.body, PUSH_INSPECTION_MAX_BYTES);
  const forwardBody = prefix.stream ?? prefix.bytes;
  // Taken once the body is here, so a slow upload holds up nobody.
  input.turn?.waiting();
  const reading = await readInTurn(
    input.identity.claims.ownerSubjectId,
    () => readPush(prefix, input.gzip),
    input.turn?.signal,
  );
  const request = reading.request;
  // A body with nothing to push (a flush) goes on as before.
  if (request && request.commands.length === 0) {
    return { kind: "forward", body: forwardBody, requestId: null };
  }
  // A push this reader cannot read (compressed past the inspection limit, a
  // push certificate, ...): the person decides.
  if (!request) {
    if (prefix.bytes.byteLength === 0) {
      return { kind: "forward", body: forwardBody, requestId: null };
    }
    const title = `Push to ${input.repositoryFullName}`.slice(0, 240);
    const decision = await input.decide(input.identity, {
      action: { kind: "write", tools: ["ref_create"], sensitive: true, title },
      digest: requestDigest(["git-push-raw", input.repositoryFullName.toLowerCase(), prefix.bytes]),
      reviewArguments: { repository: input.repositoryFullName, bytes: prefix.bytes.byteLength },
      title,
    });
    if (decision.kind === "allow") return { kind: "forward", body: forwardBody, requestId: null };
    if (decision.kind === "run") {
      return { kind: "forward", body: forwardBody, requestId: decision.requestId };
    }
    await prefix.stream?.cancel().catch(() => undefined);
    // Git shows a side-band error (band 3) as `remote: ...`; without
    // side-band an `ERR` packet ends the push with the same text. The
    // capabilities are on the first command line.
    const sideBand = Buffer.from(reading.head).includes("side-band");
    const line = Buffer.from(
      `${sideBand ? "\u0003" : "ERR "}GitHub gateway: ${decision.message}\n`,
      "utf8",
    );
    const packet = Buffer.concat([
      Buffer.from((line.byteLength + 4).toString(16).padStart(4, "0"), "ascii"),
      line,
    ]);
    return {
      kind: "respond",
      response: new Response(packet as unknown as BodyInit, {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "content-type": "application/x-git-receive-pack-result",
          "x-content-type-options": "nosniff",
        },
      }),
    };
  }
  const deletions = request.commands.filter((command) => command.newOid === ZERO_OID);
  const forced: ReceivePackCommand[] = [];
  for (const update of reading.updates) {
    let fastForward = update.fastForward;
    for (const join of update.joins) {
      if (fastForward) break;
      fastForward = (await input.isAncestor(update.command.oldOid, join)) === true;
    }
    if (!fastForward) forced.push(update.command);
  }
  // An ordinary push (new refs, fast-forwards) is decided only where an
  // agent setup's chat asks first or blocks it; the decider applies that floor.
  let ordinary: ReceivePackCommand[] = [];
  if (deletions.length === 0 && forced.length === 0) {
    const floor = input.pushFloor ? await input.pushFloor(input.identity) : null;
    if (floor !== "ask" && floor !== "block") {
      return { kind: "forward", body: forwardBody, requestId: null };
    }
    ordinary = request.commands.filter((command) => command.newOid !== ZERO_OID);
  }
  // Each part takes more than one character, so 240 fill the title.
  const parts = [
    ...deletions.slice(0, 240).map((command) => `delete ${refLabel(command.ref)}`),
    ...forced.slice(0, 240).map((command) => `force-push ${refLabel(command.ref)}`),
    ...ordinary.slice(0, 240).map((command) => `push ${refLabel(command.ref)}`),
  ];
  const title = `${capitalize(parts.join(", "))} on ${input.repositoryFullName}`.slice(0, 240);
  const sensitive = [...deletions, ...forced].some(
    (command) => !refRewriteFollowsPolicy(command.ref, input.defaultBranch ?? null),
  );
  const decision = await input.decide(input.identity, {
    action: { kind: "write", tools: ["ref_create"], sensitive, title },
    digest: await pushDigest(input.repositoryFullName.toLowerCase(), request.commands),
    reviewArguments: {
      repository: input.repositoryFullName,
      updates: [
        ...deletions.map((command) => ({
          ref: command.ref,
          change: "delete",
          from: command.oldOid,
        })),
        ...forced.map((command) => ({
          ref: command.ref,
          change: "force-push",
          from: command.oldOid,
          to: command.newOid,
        })),
        ...ordinary.map((command) => ({
          ref: command.ref,
          change: "push",
          from: command.oldOid,
          to: command.newOid,
        })),
      ],
    },
    title,
  });
  if (decision.kind === "allow") return { kind: "forward", body: forwardBody, requestId: null };
  if (decision.kind === "run") {
    return { kind: "forward", body: forwardBody, requestId: decision.requestId };
  }
  const asked = new Set([...deletions, ...forced, ...ordinary].map((command) => command.ref));
  const askedReason = decision.waiting ? "waiting for approval" : "refused by the GitHub gateway";
  return {
    kind: "respond",
    response: new Response(
      (await receivePackRejection(
        request,
        (ref) =>
          asked.has(ref) ? askedReason : "not pushed: another ref in this push needs approval",
        [`GitHub gateway: ${decision.message}`],
      )) as unknown as BodyInit,
      {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "content-type": "application/x-git-receive-pack-result",
          "x-content-type-options": "nosniff",
        },
      },
    ),
  };
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
