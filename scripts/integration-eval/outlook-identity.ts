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

/** The `data` of a successful Graph reply; null when any part of the output is something else. */
function graphData(output: string | null): Record<string, unknown> | null {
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
  if (!first || !replies.every((reply) => isDeepStrictEqual(reply, first))) return null;
  const { ok, status, data } = first;
  const succeeded = ok === true && typeof status === "number" && status >= 200 && status < 300;
  return succeeded && isRecord(data) ? data : null;
}

const MAILBOX = /^https:\/\/graph\.microsoft\.com\/(?:v1\.0|beta)\/\$metadata#users\('([^']+)'\)\//;
/** The mailbox a reply about `/me` is from. A message in it can't set this field. */
const mailboxOf = (data: Record<string, unknown>) =>
  MAILBOX.exec(texts(data["@odata.context"])[0] ?? "")?.[1];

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
    if (!data) continue;
    const call = innerCall(tool.name, tool.arguments);
    // The signed-in person's default calendar is their own.
    if (call.name === "me_getcalendar" && isRecord(data.owner))
      add(mailboxOf(data), texts(data.owner.address));
    if (call.name === "users_user_getuser" && isRecord(call.arguments)) {
      const { path } = call.arguments;
      const id = isRecord(path) ? texts(path["user-id"])[0] : undefined;
      if (data.id === undefined || data.id === id)
        add(id, texts(data.mail, data.userPrincipalName));
    }
  }
  return found;
}

/**
 * The accounts whose mailbox each connection of this integration read. An id
 * counts only with an address: from a user lookup of exactly that id, from the
 * same mailbox's own calendar, or from `known`, the test account's id. Who
 * sent or received a message says nothing about whose mailbox it is in.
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
): { accounts: Identity[]; settled: boolean }[] {
  const done = tools.filter((tool) => tool.completed && !tool.errored);
  const addresses = addressesById(done);
  const connections = new Map<string | null, Set<string | undefined>>();
  for (const tool of done) {
    if (!innerCall(tool.effectiveName, null).name.startsWith("me_")) continue;
    // Whose tool a shell command reached can't be told, nor whose mailbox.
    if (!inShell(tool) && !(reachesGraph(tool) && tool.integration === integration)) continue;
    const name = inShell(tool) ? "a shell" : connectionPrefix(tool.effectiveName, null);
    const data = inShell(tool) ? null : graphData(tool.output);
    const ids = connections.get(name) ?? new Set();
    connections.set(name, ids.add(data ? mailboxOf(data) : undefined));
  }
  const own = lines.some((line) => line.owner === "yours" && line.account);
  const shared = sharedAddresses(lines);
  return [...connections.values()].flatMap((seen) => {
    const ids = [...seen].filter((id) => id !== undefined);
    const found = ids.map((id) => [
      ...(addresses.get(id) ?? []),
      ...(id === known.id ? [[known.address]] : []),
    ]);
    const accounts = found.flat().map((values) => ({ values, names: [] }));
    const settled = found.length > 0 && found.every((values) => values.length > 0);
    if (!own) return [{ accounts, settled }];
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
 * The Outlook accounts on the product's own list of connections, which has the
 * person's own and the shared ones. A list that was cut short can leave out
 * another own account, so it only shows accounts that are not the test one.
 */
export function listedConnections(
  integration: IntegrationId,
  tools: readonly ToolReceipt[],
  expected: string,
): AccountLine[] {
  const definition = DEFINITIONS[integration];
  if (!definition) return [];
  return tools.flatMap((tool) => {
    const lists =
      tool.name === "opengeni__admin_action_call" &&
      tool.family === "admin_action_call" &&
      isRecord(tool.arguments) &&
      tool.arguments.id === "listConnections" &&
      tool.completed &&
      !tool.errored;
    if (!lists) return [];
    const replies = records(tool.output, (item) => item.status === 200 && isRecord(item.body));
    return replies.flatMap((reply) => {
      const { connections } = reply.body as Record<string, unknown>;
      const entries = Array.isArray(connections) ? connections.filter(isRecord) : [];
      const lines = entries.flatMap((entry): AccountLine[] => {
        const details = isRecord(entry.metadata) ? entry.metadata : {};
        const serves =
          entry.status === "active" &&
          details.providerFamily === "microsoft" &&
          details.credentialRole === "api_integration_oauth" &&
          Array.isArray(details.authorizedDefinitionIds) &&
          details.authorizedDefinitionIds.includes(definition);
        if (!serves || entry.subjectId === undefined) return [];
        return [
          {
            integration,
            account: texts(details.providerEmail)[0] ?? "",
            owner: entry.subjectId === null ? "shared" : "yours",
          },
        ];
      });
      return reply.truncated
        ? lines.filter((line) => line.owner === "yours" && line.account.toLowerCase() !== expected)
        : lines;
    });
  });
}
