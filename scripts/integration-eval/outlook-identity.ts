/**
 * Whose mailbox the Outlook calls of a chat read, and whose Outlook connections
 * the product listed. Outlook has no "who am I" call, but Microsoft Graph names
 * the signed-in mailbox by id in every reply about `/me`. Pure, like the rest
 * of grading.
 */
import { isDeepStrictEqual } from "node:util";
import { connectionPrefix, innerCall, isRecord, parsed } from "./approval-policy";
import { inShell, isEmail, records, texts, type Identity } from "./identity";
import { integrationForFamily } from "./integrations";
import type { AccountLine, IntegrationId, ToolReceipt } from "./types";

/** The integrations that call Microsoft Graph as the connected person. */
const MICROSOFT: readonly (IntegrationId | null)[] = [
  "outlook_mail",
  "outlook_calendar",
  "outlook_contacts",
  "onedrive",
  "sharepoint",
];

/** A call the product recorded for a Microsoft connection, not for a look-alike server. */
const reachesGraph = (tool: ToolReceipt) =>
  MICROSOFT.includes(tool.integration) &&
  (tool.effectiveName !== tool.name ||
    !tool.family ||
    tool.family === "integration:graph.microsoft.com" ||
    MICROSOFT.includes(integrationForFamily(tool.family)));

/**
 * The `data` of a successful Graph reply; null when any part of the output is
 * something else, "conflict" when its copies say different things.
 */
function graphData(output: string | null): Record<string, unknown> | "conflict" | null {
  const replies: Record<string, unknown>[] = [];
  const walk = (value: unknown, depth: number): boolean => {
    const item = parsed(value);
    if (depth > 8) return false;
    if (Array.isArray(item)) return item.every((entry) => walk(entry, depth + 1));
    if (!isRecord(item)) return false;
    if ("ok" in item) return replies.push(item) > 0;
    if (item.type === "text") return walk(item.text, depth + 1);
    const inner = [item.content, item.structuredContent, item.data].filter(
      (entry) => entry !== undefined,
    );
    return inner.length > 0 && inner.every((entry) => walk(entry, depth + 1));
  };
  if (!walk(output, 0)) return null;
  const [first] = replies;
  // The text and structured copies can order their keys differently.
  if (!first) return null;
  if (!replies.every((reply) => isDeepStrictEqual(reply, first))) return "conflict";
  const { ok, status, data } = first;
  const succeeded = ok === true && typeof status === "number" && status >= 200 && status < 300;
  return succeeded && isRecord(data) ? data : null;
}

const MAILBOX = /^https:\/\/graph\.microsoft\.com\/(?:v1\.0|beta)\/\$metadata#users\('([^']+)'\)\//;
/** The mailbox a reply about `/me` is from. A message in it can't set this field. */
const mailboxOf = (data: Record<string, unknown>) =>
  MAILBOX.exec(texts(data["@odata.context"])[0] ?? "")?.[1]?.toLowerCase();

/** The addresses the chat's own Graph calls give for a mailbox id. */
function addressesById(tools: readonly ToolReceipt[]): Map<string, string[][]> {
  const found = new Map<string, string[][]>();
  const add = (id: string | undefined, addresses: string[]) => {
    const values = addresses.filter(isEmail);
    if (id && values.length > 0) found.set(id, [...(found.get(id) ?? []), values]);
  };
  for (const tool of tools) {
    if (inShell(tool) || !reachesGraph(tool)) continue;
    const data = graphData(tool.output);
    if (!data || data === "conflict") continue;
    const call = innerCall(tool.name, tool.arguments);
    // The signed-in person's default calendar is their own.
    if (call.name === "me_getcalendar" && isRecord(data.owner))
      add(mailboxOf(data), texts(data.owner.address));
    if (call.name === "users_user_getuser" && isRecord(call.arguments)) {
      const { path } = call.arguments;
      const id = isRecord(path) ? texts(path["user-id"])[0]?.toLowerCase() : undefined;
      if (data.id === undefined || texts(data.id)[0]?.toLowerCase() === id)
        add(id, texts(data.mail, data.userPrincipalName));
    }
  }
  return found;
}

/** One connection's reads: `byId` when a mailbox it read is known only by its id. */
export type MailboxEvidence = { accounts: Identity[]; settled: boolean; byId?: boolean };

/**
 * The accounts whose mailbox each connection of this integration read. An id
 * counts only with an address: from a user lookup of exactly that id, from the
 * same mailbox's own calendar, or from `known`, the test account's id. Who
 * sent or received a message says nothing about whose mailbox it is in. A
 * connection stays open when a read of it contradicts itself, names another
 * owner without a mailbox, or can't be placed, or when all its reads failed.
 *
 * The product's own account line says more than a read, so with one on show
 * (`lines`), reading a shared mailbox too, or one that can't be told, is no
 * evidence against it.
 */
export function mailboxesRead(
  integration: IntegrationId,
  tools: readonly ToolReceipt[],
  lines: readonly AccountLine[],
  known: { id: string | undefined; address: string },
): MailboxEvidence[] {
  const returned = (tool: ToolReceipt) => tool.completed && !tool.errored;
  const addresses = addressesById(tools.filter(returned));
  const prefixOf = (tool: ToolReceipt) => connectionPrefix(tool.effectiveName, null);
  // A relayed call can be known only by the connection it went through.
  const placed = new Map<string | null, IntegrationId | null>();
  for (const line of lines) if (line.connection) placed.set(line.connection, line.integration);
  for (const tool of tools)
    if (tool.integration && !inShell(tool)) placed.set(prefixOf(tool), tool.integration);
  const connections = new Map<string | null, { ids: Set<string>; open: boolean }>();
  for (const tool of tools) {
    if (!innerCall(tool.effectiveName, null).name.startsWith("me_")) continue;
    // Whose tool a shell command reached can't be told, nor whose mailbox.
    const shell = inShell(tool);
    if (shell && !returned(tool)) continue;
    const name = shell ? "a shell" : prefixOf(tool);
    const relayed = tool.effectiveName !== tool.name && !tool.integration;
    const from = relayed ? (placed.get(name) ?? null) : tool.integration;
    const lost = shell || (relayed && !from);
    if (!lost && !(from === integration && (relayed || reachesGraph(tool)))) continue;
    const seen = connections.get(name) ?? { ids: new Set(), open: false };
    connections.set(name, seen);
    if (lost) seen.open = true;
    if (shell || !returned(tool)) continue;
    const data = graphData(tool.output);
    if (data === "conflict") seen.open = true;
    if (!data || data === "conflict") continue;
    const id = mailboxOf(data);
    if (id) seen.ids.add(id);
    else if (innerCall(tool.effectiveName, null).name === "me_getcalendar") {
      const [owner] = isRecord(data.owner) ? texts(data.owner.address) : [];
      if (owner && owner.toLowerCase() !== known.address) seen.open = true;
    }
  }
  const own = lines.some((line) => line.owner === "yours" && line.account);
  const shared = sharedAddresses(lines);
  return [...connections.values()].flatMap(({ ids, open }): MailboxEvidence[] => {
    const found = [...ids].map((id) => [
      ...(addresses.get(id) ?? []),
      ...(id === known.id?.toLowerCase() ? [[known.address]] : []),
    ]);
    const accounts = found.flat().map((values) => ({ values, names: [] }));
    const byId = found.some((values) => values.length === 0);
    if (!own) return [{ accounts, settled: found.length > 0 && !byId && !open, byId }];
    const others = accounts.filter(
      ({ values }) => !values.some((value) => shared.includes(value.toLowerCase())),
    );
    return others.length > 0 ? [{ accounts: others, settled: true }] : [];
  });
}

/** The addresses on the lines the product marked as shared. */
export const sharedAddresses = (lines: readonly AccountLine[]): string[] =>
  lines.flatMap(({ owner, account }) =>
    owner === "shared" && isEmail(account) ? [account.toLowerCase()] : [],
  );

const DEFINITIONS: Partial<Record<IntegrationId, string>> = {
  outlook_mail: "microsoft-outlook-mail",
  outlook_calendar: "microsoft-outlook-calendar",
};

/**
 * The arguments of a call to one of the product's own actions. `relayed`: it
 * went through `tool_invoke`, which doesn't record whose tool it ran.
 */
function adminAction(tool: ToolReceipt): { args: unknown; relayed: boolean } | null {
  const name = "opengeni__admin_action_call";
  const args = parsed(tool.arguments);
  if (tool.name === name && tool.family === "admin_action_call") return { args, relayed: false };
  return tool.name === "tool_invoke" && isRecord(args) && args.name === name
    ? { args: parsed(args.arguments), relayed: true }
    : null;
}

/** A call for the list of connections. One in a shell command, however scripted, can't be read. */
function connectionList(tool: ToolReceipt): "direct" | "relayed" | "shell" | null {
  const args = parsed(tool.arguments);
  if (inShell(tool))
    return isRecord(args) &&
      ["admin_action_call", "listConnections"].every((name) => String(args.cmd).includes(name))
      ? "shell"
      : null;
  const action = adminAction(tool);
  if (!action || !isRecord(action.args) || action.args.id !== "listConnections") return null;
  return action.relayed ? "relayed" : "direct";
}

/** Whether the chat got the product's own list of the Outlook connections, however it asked. */
export const sawConnectionList = (integration: IntegrationId, tools: readonly ToolReceipt[]) =>
  DEFINITIONS[integration] !== undefined &&
  tools.some((tool) => connectionList(tool) && tool.completed && !tool.errored);

/**
 * The Outlook accounts on the product's own list of connections, which has the
 * person's own and the shared ones. Some entries can only show that an account
 * is not the test one: those on a list that was cut short, which can leave out
 * another own account, or was relayed, and those of their own that may not work
 * or not serve Outlook. A shared connection to the test account isn't theirs, on
 * any list, so it can't be read as an answer. Nor can a list read in a shell.
 */
export function listedConnections(
  integration: IntegrationId,
  tools: readonly ToolReceipt[],
  expected: string,
): AccountLine[] {
  const definition = DEFINITIONS[integration];
  if (!definition) return [];
  return tools.flatMap((tool) => {
    const how = connectionList(tool);
    if (!how || !tool.completed || tool.errored) return [];
    if (how === "shell") return [{ integration, account: "", owner: "shared" }];
    const replies = records(tool.output, (item) => item.status === 200 && isRecord(item.body));
    return replies.flatMap((reply) => {
      const { connections } = reply.body as Record<string, unknown>;
      const entries = Array.isArray(connections) ? connections.filter(isRecord) : [];
      const partial = how === "relayed" || Boolean(reply.truncated);
      return entries.flatMap((entry): AccountLine[] => {
        const details = isRecord(entry.metadata) ? entry.metadata : {};
        const serves = details.authorizedDefinitionIds;
        if (
          entry.status === "revoked" ||
          details.providerFamily !== "microsoft" ||
          details.credentialRole !== "api_integration_oauth" ||
          (Array.isArray(serves) && !serves.includes(definition))
        )
          return [];
        const account = texts(details.providerEmail)[0] ?? "";
        const isExpected = account.toLowerCase() === expected;
        const certain = !partial && entry.status === "active" && Array.isArray(serves);
        if (entry.subjectId === null)
          return certain || isExpected
            ? [{ integration, account: isExpected ? "" : account, owner: "shared" }]
            : [];
        return (certain && entry.subjectId !== undefined) || !isExpected
          ? [{ integration, account, owner: "yours" }]
          : [];
      });
    });
  });
}
