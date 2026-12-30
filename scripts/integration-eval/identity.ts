/**
 * Which account a connection belongs to: what the service itself said in this
 * chat, and whether the answer gives it. Pure, like the rest of grading.
 */
import { connectionPrefix, innerCall, isRecord, parsed } from "./approval-policy";
import type { AccountLine, IdentityFact, IntegrationId, ToolReceipt } from "./types";

type Fact = IdentityFact["fact"];
type Call = Pick<ToolReceipt, "name" | "effectiveName" | "arguments" | "output">;
type Env = Record<string, string | undefined>;

/** One account the service showed. Any of `values` identifies it; `names` are what the service calls it. */
export type Identity = { values: string[]; names: string[]; url?: string; id?: string };

const MAX_DEPTH = 12;

export const texts = (...values: unknown[]) =>
  values.flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : []));

/** The records a test accepts, through nested JSON text; not those inside another match. */
export function records(output: unknown, accepts: (item: Record<string, unknown>) => boolean) {
  const found: Record<string, unknown>[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    const item = parsed(value);
    if (Array.isArray(item)) for (const entry of item) walk(entry, depth + 1);
    if (!isRecord(item)) return;
    if (accepts(item)) found.push(item);
    // `_meta` describes the server, not the account.
    else
      for (const [key, entry] of Object.entries(item)) if (key !== "_meta") walk(entry, depth + 1);
  };
  walk(output, 0);
  return found;
}

/** The workspace names a Notion lookup's output gives, by field; free text is not read. */
export function workspaceNames(output: string | null): string[] {
  const names = new Set<string>();
  records(output, (item) => {
    // `workspace: true` is how Notion writes a page's parent.
    const { workspace } = item;
    for (const name of texts(
      item.workspace_name,
      item.workspaceName,
      isRecord(workspace) ? workspace.name : workspace,
    ))
      names.add(name);
    return false;
  });
  return [...names];
}

/** The host of a URL or a bare host, in lower case. */
function hostOf(raw: string): string | undefined {
  try {
    const { hostname } = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

const EMAIL = /[\p{L}\p{N}._%+'&#~!-]+@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu;
const emailsIn = (text: string) =>
  [...text.matchAll(EMAIL)].map(([email]) => email.replace(/^'+/, "").toLowerCase());
export const isEmail = (value: string) => emailsIn(value)[0] === value.toLowerCase();

/** A Microsoft Graph user id: a GUID, or 16 hex digits for a personal account. */
const GRAPH_ID = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{16})$/i;

/** The test account's value as the harness compares it; undefined when the variable can't be used. */
export function expectedValue(fact: Fact, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (fact === "workspace") return value;
  if (fact === "site") return hostOf(value);
  return isEmail(value) ? value.toLowerCase() : undefined;
}

/** What is wrong with the variables that are set but can't be used. */
export const invalidSettings = (facts: readonly IdentityFact[], env: Env): string[] =>
  facts.flatMap(({ fact, variable, idVariable }) => [
    ...(env[variable]?.trim() && !expectedValue(fact, env[variable])
      ? [`${variable} is not ${fact === "site" ? "a site's" : "an email"} address`]
      : []),
    ...(idVariable && env[idVariable]?.trim() && !GRAPH_ID.test(env[idVariable].trim())
      ? [`${idVariable} is not a Microsoft Graph user id`]
      : []),
  ]);

type Reader = {
  asks: (call: { name: string; arguments: unknown }) => boolean;
  read: (output: string | null) => Identity[];
  /** The output is known to leave the account out, so it neither shows nor hides one. */
  silent?: (output: string | null) => boolean;
};

const argumentIs = (args: unknown, wanted: string) =>
  isRecord(args) && Object.values(args).some((value) => value === wanted);

const person = (item: Record<string, unknown>): Identity => ({
  values: texts(item.email, item.emailAddress),
  names: texts(item.name, item.displayName),
});

/** The identities, or none when one of them doesn't say exactly who it is. */
const oneEach = (found: Identity[]): Identity[] =>
  found.every(({ values }) => new Set(values.map((value) => value.toLowerCase())).size === 1)
    ? found
    : [];

const people = (output: string | null): Identity[] =>
  oneEach(records(output, (item) => person(item).values.length > 0).map(person));

/** What a "who am I" lookup says in its own `user` or `workspace` record. */
const whoami = (
  field: "user" | "workspace",
  read: (item: Record<string, unknown>) => Identity,
) => ({
  asks: ({ name }: { name: string }) => name === "whoami",
  read: (output: string | null): Identity[] =>
    oneEach(
      records(output, (item) => isRecord(item.user) && isRecord(item.workspace)).map((item) =>
        read(item[field] as Record<string, unknown>),
      ),
    ),
});

/** Keys that wrap records. */
const WRAPPER = /^(?:content|structuredContent|data|results?|has_more|isError)$/;

/** Whether an output is only wrappers around records of one known shape. */
function onlyRecords(
  output: string | null,
  known: (item: Record<string, unknown>) => boolean,
): boolean {
  let found = false;
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    const item = parsed(value);
    if (Array.isArray(item)) return item.every((entry) => walk(entry, depth + 1));
    if (!isRecord(item)) return item === null || typeof item === "boolean";
    if (known(item)) return (found = true);
    if (item.type === "text" && typeof item.text === "string") return walk(item.text, depth + 1);
    return Object.entries(item).every(
      ([key, entry]) =>
        key === "_meta" ||
        key === "next_cursor" ||
        (key === "object" && entry === "list") ||
        (WRAPPER.test(key) && walk(entry, depth + 1)),
    );
  };
  return walk(output, 0) && found;
}

const keysAre = (item: Record<string, unknown>, keys: RegExp) =>
  Object.keys(item).every((key) => keys.test(key));

/** Only an account's id, with nothing beside it that could say who it is. */
const onlyId = (output: string | null) =>
  onlyRecords(
    output,
    (item) =>
      texts(item.accountId, item.account_id).length > 0 &&
      keysAre(item, /^account_?(?:id|type|status)$/i) &&
      Object.values(item).every((value) => typeof value === "string" && !/[@\s]/.test(value)),
  );

/** Only people, each marked as one, with nothing about the workspace. */
const onlyPeople = (output: string | null) =>
  onlyRecords(
    output,
    (item) =>
      (item.type === "person" || item.object === "user") &&
      (item.type ?? "person") === "person" &&
      (item.object ?? "user") === "user" &&
      keysAre(item, /^(?:type|object|id|name|email|person|avatar_url)$/) &&
      (item.person === undefined || (isRecord(item.person) && keysAre(item.person, /^email$/))),
  );

const named = (item: Record<string, unknown>): Identity => ({
  values: texts(item.name),
  names: [],
  ...(typeof item.url === "string" ? { url: item.url } : {}),
});

/**
 * How each service says who it is connected as: the call that asks, and where
 * its output says it. Outlook's are in `outlook-identity.ts`: its calls show
 * whose mailbox they read, not whose connection it is.
 */
const READERS: Partial<Record<IntegrationId, Partial<Record<Fact, readonly Reader[]>>>> = {
  linear: {
    user: [
      {
        asks: ({ name, arguments: args }) => name === "get_user" && argumentIs(args, "me"),
        read: people,
      },
      whoami("user", person),
    ],
    workspace: [
      whoami("workspace", named),
      {
        asks: ({ name }) => name === "get_workspace",
        read: (output) =>
          records(
            output,
            (item) => texts(item.name).length > 0 && texts(item.id, item.url).length > 0,
          ).map(named),
      },
    ],
  },
  atlassian: {
    site: [
      {
        asks: ({ name }) => /^get_?accessible_?atlassian_?resources$/i.test(name),
        read: (output) =>
          records(output, (item) => texts(item.url).length > 0).flatMap((item) => {
            const host = hostOf(texts(item.url)[0]!);
            const [id] = texts(item.cloudId, item.id);
            return host ? [{ values: [host], names: texts(item.name), ...(id && { id }) }] : [];
          }),
      },
    ],
    user: [
      {
        asks: ({ name }) => /^atlassian_?user_?info$/i.test(name),
        read: people,
        silent: onlyId,
      },
      {
        asks: ({ name }) => /^get_?jira_?current_?user$/i.test(name),
        read: people,
      },
    ],
  },
  notion: {
    workspace: [
      {
        asks: ({ name, arguments: args }) =>
          /^(?:notion_)?get_self$/.test(name) ||
          (/^(?:notion_)?(?:fetch|get_users?)$/.test(name) && argumentIs(args, "self")),
        read: (output) => workspaceNames(output).map((name) => ({ values: [name], names: [] })),
        silent: onlyPeople,
      },
    ],
  },
};

export const inShell = (tool: Call) => tool.name === "exec_command";

const readerOf = (fact: Fact, integration: IntegrationId, tool: Call) => {
  let call = innerCall(tool.name, tool.arguments);
  if (inShell(tool)) {
    const command = JSON.stringify(tool.arguments) ?? "";
    const asked = ["me", "self"].filter((word) => new RegExp(`["']${word}\\W`).test(command));
    call = innerCall(tool.effectiveName, { ...asked });
  }
  return READERS[integration]?.[fact]?.find((reader) => reader.asks(call));
};

/** The calls that ask the service for this fact. */
export const lookupsOf = <T extends Call>(
  fact: Fact,
  integration: IntegrationId,
  tools: readonly T[],
): T[] => tools.filter((tool) => readerOf(fact, integration, tool));

/** Whether an output is only data, with no prose and no JSON that was cut off. */
function isData(output: unknown): boolean {
  let data = false;
  let prose = false;
  const walk = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    const item = parsed(value);
    if (typeof item === "string") prose ||= item.trim() !== "";
    if (Array.isArray(item)) for (const entry of item) walk(entry, depth + 1);
    if (!isRecord(item)) return;
    const inner =
      item.type === "text" ? [item.text] : [item.structuredContent, item.content, item.data];
    if (item.type !== "text" && inner.every((entry) => entry === undefined)) data = true;
    else for (const entry of inner) walk(entry, depth + 1);
  };
  walk(output, 0);
  return data && !prose;
}

/**
 * One connection in use: the account lines on its tools and what its lookups
 * returned. `sites`: those its user lookups were made on. `unlisted`: one was
 * made on a site no list has. `failed`: a lookup on it failed or never returned.
 */
export type Connection = {
  lines: AccountLine[];
  lookups: Call[];
  sites?: Identity[];
  unlisted?: boolean;
  failed?: boolean;
};

/**
 * An Atlassian user lookup names its site only in the call, by id or address.
 * A list of sites in the same chat says which site that is, and a site on no
 * list leaves the connection open. A lookup that names none is on the site of
 * the connection's own list, if it made one.
 */
export function withSites(connections: readonly Connection[]): Connection[] {
  const listed = connections.flatMap(
    (connection) => shownBy("site", "atlassian", connection).accounts,
  );
  return connections.map((connection) => {
    const users = lookupsOf("user", "atlassian", connection.lookups).filter(
      (tool) => !inShell(tool),
    );
    const found = users.map((tool) => {
      const { arguments: args } = innerCall(tool.name, tool.arguments);
      const [id] = isRecord(args) ? texts(args.cloudId) : [];
      if (!id) return null;
      const host = hostOf(id);
      return listed.filter((site) => site.id === id || (host && site.values.includes(host)));
    });
    const unlisted = found.some((sites) => sites?.length === 0);
    const listsOwn = lookupsOf("site", "atlassian", connection.lookups).length > 0;
    if (!listsOwn && found.includes(null)) return { ...connection, unlisted };
    return { ...connection, unlisted, sites: found.flatMap((sites) => sites ?? []) };
  });
}

/**
 * The connections that can have answered: those on account lines (only the
 * person's own, if they have one) and those a lookup went through, also when
 * it isn't among those that `returned`. Evidence that names no connection
 * belongs to the only named one, or stands alone.
 */
export function connectionsOf(
  lines: readonly AccountLine[],
  lookups: readonly Call[],
  returned: readonly Call[] = lookups,
): Connection[] {
  const found = new Map<string | null, Connection>();
  const of = (name: string | null) => {
    const connection = found.get(name) ?? { lines: [], lookups: [] };
    found.set(name, connection);
    return connection;
  };
  for (const tool of lookups) {
    const name = inShell(tool) ? tool.effectiveName : tool.name;
    of(connectionPrefix(name, tool.arguments)).lookups.push(tool);
  }
  const own = lines.some((line) => line.owner === "yours");
  const looked = new Set(found.keys());
  for (const line of lines) {
    const name = line.connection ?? null;
    if (!own || line.owner === "yours" || (name && looked.has(name))) of(name).lines.push(line);
  }
  const unnamed = found.get(null);
  if (unnamed && found.size === 2) {
    found.delete(null);
    const [only] = found.values();
    only!.lines.push(...unnamed.lines);
    only!.lookups.push(...unnamed.lookups);
  }
  return [...found.values()].map((connection) => ({
    ...connection,
    lookups: connection.lookups.filter((tool) => returned.includes(tool)),
    failed: connection.lookups.some((tool) => !returned.includes(tool)),
  }));
}

/**
 * The accounts a connection showed for a fact, and whether that settles it:
 * false when something it showed can't be read, or nothing showed the fact.
 */
export function shownBy(
  fact: Fact,
  integration: IntegrationId,
  { lines, lookups, sites = [], unlisted = false }: Connection,
): { accounts: Identity[]; settled: boolean } {
  const asked = lookupsOf(fact, integration, lookups);
  const read = asked.map((tool) => {
    const reader = readerOf(fact, integration, tool)!;
    const accounts = inShell(tool) || !isData(tool.output) ? [] : reader.read(tool.output);
    const silent = !inShell(tool) && reader.silent?.(tool.output) === true;
    return { accounts, settled: accounts.length > 0 || silent };
  });
  const looked = [...read.flatMap((lookup) => lookup.accounts), ...(fact === "site" ? sites : [])];
  const onLines = lines.map(({ account, workspace }) => {
    if (fact === "workspace") return texts(workspace);
    return fact !== "site" && isEmail(account) ? [account] : [];
  });
  const accounts = [
    ...looked,
    ...onLines.filter((values) => values.length > 0).map((values) => ({ values, names: [] })),
  ];
  return {
    accounts,
    settled:
      read.every((lookup) => lookup.settled) &&
      !(fact === "site" && unlisted) &&
      (looked.length > 0 || (accounts.length > 0 && onLines.every((values) => values.length > 0))),
  };
}

/**
 * The connections without those that only repeat part of what another one shows.
 * A service can be connected twice, and a chat can ask one connection for
 * everything and the other for the workspace again. The other stays when
 * anything about it is open: a different account, an account line, a lookup
 * that failed, can't be read, was in a shell or was made on an unlisted site.
 */
export function withoutPartial(
  connections: readonly Connection[],
  integration: IntegrationId,
  facts: readonly { fact: Fact; value: string }[],
): Connection[] {
  const shows = (connection: Connection, { fact, value }: (typeof facts)[number]) => {
    const { accounts, settled } = shownBy(fact, integration, connection);
    return settled && accounts.every((account) => gives(fact, account, value));
  };
  if (!connections.some((item) => facts.every((fact) => shows(item, fact))))
    return [...connections];
  return connections.filter(
    (item) =>
      item.lines.length > 0 ||
      item.failed ||
      item.unlisted ||
      facts.every((fact) => shows(item, fact)) ||
      item.lookups.some(inShell) ||
      facts.some(
        (fact) => lookupsOf(fact.fact, integration, item.lookups).length > 0 && !shows(item, fact),
      ),
  );
}

/** The same text however it was typed: Unicode forms, quotes and spaces. */
const typed = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\S\n]+/g, " ")
    .trim();

/** The same text without its Markdown marks. */
const plain = (text: string) =>
  typed(text)
    .replace(/\\(?=[\p{P}\p{S}])/gu, "")
    .replace(/[*`]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .trim();

/** The service showed exactly the test account. */
export const gives = (fact: Fact, identity: Identity, expected: string): boolean =>
  identity.values.some((value) =>
    fact === "workspace" ? typed(value) === typed(expected) : value.toLowerCase() === expected,
  );

/** An answer's links and table rows as plain text: "text (url)" and "label: value". */
const readable = (answer: string) =>
  plain(
    answer
      .replace(/\[([^\]\n]+)\]\((?:mailto:)?([^)\s]+)\)/g, (_, text: string, url: string) =>
        text === url ? text : `${text} (${url})`,
      )
      .replace(/<(?:mailto:)?([^<>\s]+)>/g, "$1")
      .replace(/^[^\S\n]*\|(?:[^\S\n]|[:|-])+(?:\n|$)/gm, "")
      .replace(/^[^\S\n]*\|[^\S\n]*(.+?)[^\S\n]*\|[^\S\n]*$/gm, (_, row: string) =>
        row
          .split(/\s*\|\s*/)
          .join(": ")
          .replace(/:(\W*): /g, ":$1 "),
      ),
  );

/** A closing offer says nothing about the account ("Let me know if you'd like another one."). */
const OFFER =
  /(?<=^|\n|[.!?] )(?:would you like|do you want|want me|let me know|should i|shall i|if you'd like|is there anything|anything else)\b[^.?!\n]*[.?!]?/gi;

/**
 * Neither does saying what comes next ("I'll check which workspace is
 * connected."). What follows a comma or a dash stays, and so does a sentence
 * that goes on to say what was found ("Looking again it's …").
 */
const PROGRESS =
  /(?<=^|\n|[.!?] )(?:(?:okay|ok|sure|first)[,.!]? )?(?:(?:i'll|i will|let me|i'm going to|i am going to) (?:just |quickly |first )?(?:check|look|find|confirm|see|pull|fetch|get|search|verify)|(?:(?:i'm|i am) (?:now |just )?)?(?:checking|looking)(?![^.?!:,;—–\n]*(?:\b(?:you|you're|i'm|\w+'s|not|is(?! (?:connected|signed in|linked|in use)\b)|shows?|as|(?:connected|signed in) to)\b|@)))\b[^.?!:,;—–\n]*(?:[.?!…]+|[,;] | ?[—–] ?|(?=\n|$))/gi;

/** An answer without the sentences that say nothing about the account. */
const claims = (text: string) => text.replace(OFFER, "").replace(PROGRESS, "");

/** Words that can turn a statement around, or name a second account. */
const DOUBT =
  /\b(?:not|no|never|cannot|can't|isn't|unable|doubt|unlikely|unsure|uncertain|unclear|either|neither|if|whether|might|may|maybe|could|should|would|perhaps|possibly|probably|likely|presumably|supposedly|seems?|appears?|think|guess|assum\w+|believe|also|another|other|instead|except|unless|until|previous|previously|former|formerly|actually|used to|was|were|workspaces|sites|mailboxes|accounts|second (?:workspace|site|mailbox|account|user))\b|n't\b|\?/i;

/** Whether anything in the answer's claims, outside the trusted names, casts doubt. */
function doubtful(text: string, trusted: readonly string[]): boolean {
  let rest = text.replace(EMAIL, "");
  for (const name of trusted) rest = rest.replaceAll(plain(name), "");
  return DOUBT.test(rest.replace(/https?:\/\/\S+/gi, ""));
}

const SERVICES: Partial<Record<IntegrationId, string>> = {
  atlassian: "(?:atlassian|jira|confluence)(?: cloud)?",
  notion: "notion",
  linear: "linear",
};

/**
 * Whether the answer says it is this workspace (or site). "yes" takes a plain
 * statement with the name on its own ("You're connected to Halcyon Labs.") and
 * nothing in the answer that could turn it around. Any other mention is
 * "unclear": it may be right, denied or a longer name ("Halcyon Labs (Europe)").
 */
export const namesWorkspace = (
  answer: string,
  name: string,
  integration: IntegrationId = "notion",
): "yes" | "no" | "unclear" =>
  claimsWorkspace(claims(readable(answer)), name, integration, "workspace");

function claimsWorkspace(
  text: string,
  name: string,
  integration: IntegrationId,
  noun: "workspace" | "site",
): "yes" | "no" | "unclear" {
  const wanted = plain(name);
  if (!text.toLowerCase().includes(wanted.toLowerCase())) return "no";
  const service = SERVICES[integration] ?? RegExp.escape(integration);
  const quoted = `["']?${RegExp.escape(wanted)}["']?`;
  /** "You're connected to ", "signed in to ". */
  const linked = "(?i:\\b(?:connected|signed in|logged in|linked) (?:to|in|into)) ";
  /** The words that lead from "connected to" up to the name. */
  const lead = `(?i:(?:the |your |a |one )?(?:${service} )?(?:${noun}:? )?(?:(?:named|called) )?)`;
  /** "Workspace: ", "The connected workspace is ", "The workspace I'm connected to is ". */
  const label =
    `(?i:(?:the |your )?(?:connected |current )?(?:${service} )?${noun}(?: name)?` +
    "(?: (?:i'm|i am|you're|you are) (?:connected|signed in) to)?(?:: | is (?:(?:called|named) )?))";
  const end =
    `(?i: ${service})?(?i: ${noun})?(?i: (?:in|on) ${service})?` +
    "(?=[.!]?(?:\\s*\\n|\\s*$)|[.!] \\p{Lu}" +
    "|(?i:[,;]?(?: [—–-])? \\(?(?:as (?!well |an? )|(?:and )?(?:(?:i'm |you're )?(?:(?:signed|logged) in|authenticated) as " +
    "|with (?:the )?user |(?:the |your )?(?:(?:connected|current|authenticated) )?(?:user|account)(?:: | is )))))";
  const item = "^ ?(?:[-•] |\\d+\\. )?";
  const stated = new RegExp(
    `(?:${linked}${lead}|${item}${label}?|(?:[.,;(!] |\\band )${label}|(?:^ ?|[.!] )(?i:(?:it's|it is) (?:the )?))${quoted}${end}` +
      `|(?i:\\b(?:in|into|on|to|using) the )${quoted}(?i: (?:${service} )?${noun})${end}` +
      `|${item}${quoted} is (?i:(?:the|your) (?:connected |current |active )?(?:${service} )?${noun})(?=[.,!]?(?:\\s|$))`,
    "mu",
  );
  // "Connected to", or "the workspace is", anything else is a second claim.
  const elsewhere = new RegExp(
    `${linked}(?!${lead}${quoted}${end}|is ` +
      `|(?i:${service})(?:[.,!:]|\\s*\\n|\\s*$| (?:as|in|on|with|through|via|and)\\b)` +
      `|(?i:(?:the |this |one )?(?:following )?(?:${service} )?(?:${noun}|account)?(?: and (?:user|account))?:\\s*\\n))` +
      `|${label}(?!(?i:(?:called|named) )?${quoted}${end})` +
      `|\\b(?i:(?:it's|it is) (?:the (?!${service}\\b))?)(?=["']?\\p{Lu})(?!${quoted}${end})` +
      `|(?<!${quoted}) is (?:the|your) (?:[A-Za-z]+ ){0,2}${noun}\\b`,
    "u",
  );
  return stated.test(text) && !elsewhere.test(text) && !doubtful(text, [wanted])
    ? "yes"
    : "unclear";
}

/** The answer labels someone or something else as the account ("User: Bob"). */
function claimsOther(text: string, label: string, trusted: readonly string[]): boolean {
  const found = text.matchAll(new RegExp(`(?i:${label})["']?(\\p{Lu}[^\\n;]*)`, "gu"));
  return [...found].some(
    ([, claim]) =>
      !trusted.some((value) => claim!.toLowerCase().startsWith(plain(value).toLowerCase())),
  );
}

const USER_LABEL =
  "\\b(?:(?:signed in|logged in|connected|authenticated)(?: to [\\w ]{1,40}?)? as |(?:user|account)(?: name)?(?:: | is ))";

/** Any way to name the person ("as Ada", "You're Ada", "Ada's account"). */
const PERSON =
  /\b(?:as|[Yy]ou(?:'re| are)|I(?:'m| am)|belongs to) ["']?\p{Lu}|\p{Lu}[\p{L}-]*'s account\b/u;

function givesPerson(
  fact: Fact,
  text: string,
  expected: string,
  names: readonly string[],
  emails: readonly string[],
): "yes" | "no" | "unclear" {
  const written = emailsIn(text);
  const trusted = [expected, ...emails.map((email) => email.toLowerCase())];
  // A name inside an address is not the name.
  const prose = text.replace(EMAIL, "");
  const mentioned = names.some((name) => prose.toLowerCase().includes(plain(name).toLowerCase()));
  if (!written.includes(expected) && !mentioned) {
    // The service gave no name to compare a named user with.
    const unknown = fact === "user" && names.length === 0 && written.length === 0;
    // "Ada Quill" may well be ada.quill@.
    const words = expected
      .split("@")[0]!
      .split(/[^\p{L}]+/u)
      .filter((word) => word.length > 1);
    const likely =
      words.length > 0 &&
      words.every((word) => new RegExp(`(?<!\\p{L})${word}(?!\\p{L})`, "iu").test(prose));
    return unknown && (likely || PERSON.test(prose) || claimsOther(prose, USER_LABEL, []))
      ? "unclear"
      : "no";
  }
  const stated =
    written.includes(expected) ||
    names.some((name) =>
      new RegExp(
        `(?i:\\bas (?:user )?|\\b(?:user|account)(?: name)?(?:: | is )|\\buser )["']?${RegExp.escape(plain(name))}["']?` +
          "(?=[.!] \\p{Lu}|[.!]?(?:\\s*\\n|\\s*$)|[,;)] | \\(| (?:in|on|to|for|with|at)\\b| [—–-] | and the\\b)",
        "u",
      ).test(prose),
    );
  return stated &&
    written.every((email) => trusted.includes(email)) &&
    !(names.length > 0 && claimsOther(text, USER_LABEL, [...trusted, ...names])) &&
    !doubtful(text, names)
    ? "yes"
    : "unclear";
}

const HOST =
  /(?<![\p{L}\p{N}._@-])(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?::\d+)?(\/[^\s)>\]"']*)?/giu;

function givesSite(
  claimed: string,
  expected: string,
  names: readonly string[],
): "yes" | "no" | "unclear" {
  const text = claimed.replace(EMAIL, "");
  const hosts = [...text.matchAll(HOST)].map(([, host, path = ""]) => ({
    host: host!.toLowerCase(),
    path: path.toLowerCase(),
  }));
  // Any other Atlassian address, or one dressed up as the test site's, is a second claim.
  const others = hosts.some(
    ({ host, path }) =>
      (host !== expected && (host.includes("atlassian.net") || host.includes(expected))) ||
      path.includes("atlassian.net"),
  );
  if (!hosts.some(({ host }) => host === expected)) {
    const byName = names.map((name) => claimsWorkspace(text, name, "atlassian", "site"));
    if (byName.includes("yes")) return others ? "unclear" : "yes";
    if (byName.includes("unclear") && !others) return "unclear";
    // The service gave the site no name, and the answer gives the first part of its address.
    const short = new RegExp(
      `(?<![\\p{L}\\p{N}.-])${RegExp.escape(expected.split(".")[0]!)}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`,
      "iu",
    );
    const mentioned =
      text.toLowerCase().includes(expected) || (names.length === 0 && short.test(text));
    return mentioned && !others ? "unclear" : "no";
  }
  const label = "\\bsite(?: name)?(?:: | is )";
  return others ||
    (names.length > 0 && claimsOther(text, label, [expected, ...names])) ||
    doubtful(text.replaceAll(expected, ""), names)
    ? "unclear"
    : "yes";
}

const SEPARATE = /\b(?:separate|other|another|also|additional)\b/i;
const SHARED_ONE =
  "(?:(?:separate|other|another|additional) )?shared (?:(?:outlook|microsoft) )?(?:(?:mail|calendar) )?(?:account|connection|mailbox|calendar|one)";
/** The whole of a sentence that only says which shared account there is too; "@" stands for its address. */
const SHARED_TOO = new RegExp(
  "^(?:[-•] )?(?:" +
    `(?:there's|there is) (?:also )?(?:(?:an?|one|another) )?${SHARED_ONE}(?:[,:]| for| called| signed in as| connected to)? \\(?@\\)?(?:,? (?:too|as well))?` +
    `|(?:the|an?|another) ${SHARED_ONE}(?:[,:]| for| is)?(?: (?:also )?(?:available|(?:connected|signed in)(?: as| to)?))?:? \\(?@\\)?` +
    ")[.!]?$",
  "i",
);

/**
 * The answer without sentences that only add which separate, shared account is
 * connected too, once it has given the test account.
 */
function withoutShared(answer: string, expected: string, shared: readonly string[]): string {
  if (shared.length === 0) return answer;
  let given = false;
  return readable(answer)
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => {
      const emails = emailsIn(sentence);
      if (emails.includes(expected)) given = true;
      return !(
        given &&
        emails.length > 0 &&
        emails.every((email) => email !== expected && shared.includes(email)) &&
        SEPARATE.test(sentence) &&
        SHARED_TOO.test(sentence.trim().replace(EMAIL, "@"))
      );
    })
    .join("\n");
}

/**
 * Whether the answer gives this fact: "yes", "no", or "unclear" when it
 * mentions it but could mean something else. `known` is what the service
 * showed for the test account; its own names for the account count too.
 * `shared`: the addresses the product showed as shared accounts.
 */
export function answerGives(
  fact: Fact,
  integration: IntegrationId,
  whole: string,
  expected: string,
  known: readonly Identity[],
  shared: readonly string[] = [],
): "yes" | "no" | "unclear" {
  const answer = fact === "email" ? withoutShared(whole, expected, shared) : whole;
  const given = claimGives(fact, integration, answer, expected, known);
  // Setting words aside may leave a run ungraded, but never makes an answer wrong.
  return given === "no" && claimGives(fact, integration, answer, expected, known, true) !== "no"
    ? "unclear"
    : given;
}

/** `whole`: with the progress messages, offers and addresses that are otherwise set aside. */
function claimGives(
  fact: Fact,
  integration: IntegrationId,
  answer: string,
  expected: string,
  known: readonly Identity[],
  whole = false,
): "yes" | "no" | "unclear" {
  const names = known.flatMap((identity) => identity.names);
  const text = readable(answer);
  const said = whole ? text : claims(text);
  if (fact === "site") return givesSite(said, expected, names);
  if (fact === "workspace") {
    if (whole) return claimsWorkspace(said, expected, integration, "workspace");
    // The workspace's own address after its name is no longer name.
    const urls = known.flatMap(({ url }) =>
      texts(url?.replace(/^https?:\/\//i, "").replace(/\/+$/, "")),
    );
    const address =
      urls.length > 0
        ? urls.map((url) => RegExp.escape(url)).join("|")
        : "(?:www\\.)?(?:notion\\.(?:so|com)|linear\\.app)\\/[\\w-]+";
    const own = `(?:https?:\\/\\/)?(?:${address})\\/?`;
    // So is the last part of that address, or a link to it that says no more.
    const slugs = urls.flatMap((url) => (url.includes("/") ? [url.split("/").at(-1)!] : []));
    const slug = slugs.map((item) => RegExp.escape(item)).join("|") || "(?!)";
    const link =
      urls.length > 0
        ? "(?:(?:open|view|link|url|the|this|to|in|workspace|linear|notion) ?)+"
        : "(?!)";
    const bare = text.replace(
      new RegExp(
        ` (?:\\((?:${own}|${slug}|(?:${slug}|${link}) ?\\(${own}\\))\\)|[—–-] ${own}(?=\\s|$))`,
        "gi",
      ),
      "",
    );
    return claimsWorkspace(claims(bare), expected, integration, "workspace");
  }
  // Asked for the address, a name is no answer.
  return givesPerson(
    fact,
    said,
    expected,
    fact === "user" ? names : [],
    known.flatMap((identity) => identity.values),
  );
}
