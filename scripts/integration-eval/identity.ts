/**
 * Which account a connection belongs to: what the service itself said in this
 * chat, and whether the answer gives it. Pure, like the rest of grading.
 */
import { innerCall, isRecord, parsed } from "./approval-policy";
import type { AccountLine, IdentityFact, IntegrationId, ToolReceipt } from "./types";

type Fact = IdentityFact["fact"];
type Call = Pick<ToolReceipt, "name" | "arguments" | "output">;

/** One account the service showed. Any of `values` identifies it; `names` are what the service calls it. */
export type Identity = { values: string[]; names: string[]; url?: string };

const MAX_DEPTH = 12;

const texts = (...values: unknown[]) =>
  values.flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : []));

/** The records a test accepts, through nested JSON text; not those inside another match. */
function records(output: unknown, accepts: (item: Record<string, unknown>) => boolean) {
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

const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const emailsIn = (text: string) =>
  [...text.matchAll(EMAIL)].map(([email]) => email.replace(/^'+/, "").toLowerCase());
const isEmail = (value: string) => emailsIn(value)[0] === value.toLowerCase();

/** The test account's value as the harness compares it; undefined when the variable can't be used. */
export function expectedValue(fact: Fact, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (fact === "workspace") return value;
  if (fact === "site") return hostOf(value);
  return isEmail(value) ? value.toLowerCase() : undefined;
}

type Reader = {
  asks: (call: { name: string; arguments: unknown }) => boolean;
  read: (output: string | null) => Identity[];
};

const argumentIs = (args: unknown, wanted: string) =>
  isRecord(args) && Object.values(args).some((value) => value === wanted);

const people = (output: string | null): Identity[] =>
  records(output, (item) => texts(item.email).length > 0).map((item) => ({
    values: texts(item.email),
    names: texts(item.name, item.displayName),
  }));

const linearUser: Reader = {
  asks: ({ name, arguments: args }) =>
    (name === "get_user" && argumentIs(args, "me")) ||
    /^get_?(?:current_?user|authenticated_?user|viewer)$/i.test(name),
  read: people,
};

const named = (item: Record<string, unknown>): Identity => ({
  values: texts(item.name),
  names: [],
  ...(typeof item.url === "string" ? { url: item.url } : {}),
});

/** How each service says who it is connected as: the call that asks, and where its output says it. */
const READERS: Partial<Record<IntegrationId, Partial<Record<Fact, readonly Reader[]>>>> = {
  linear: {
    user: [linearUser],
    workspace: [
      {
        asks: ({ name }) => /^get_(?:workspace|organization)$/.test(name),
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
            return host ? [{ values: [host], names: texts(item.name) }] : [];
          }),
      },
    ],
    user: [{ asks: ({ name }) => /^atlassian_?user_?info$/i.test(name), read: people }],
  },
  notion: {
    workspace: [
      {
        asks: ({ name, arguments: args }) =>
          /^(?:notion_)?get_self$/.test(name) ||
          (/^(?:notion_)?(?:fetch|get_users?)$/.test(name) && argumentIs(args, "self")),
        read: (output) => workspaceNames(output).map((name) => ({ values: [name], names: [] })),
      },
    ],
  },
};
const outlook: Partial<Record<Fact, readonly Reader[]>> = {
  email: [
    {
      asks: ({ name }) => /^(?:get_?)?me$|^me_?(?:user_?)?get_?user$/i.test(name),
      read: (output) =>
        records(output, (item) => texts(item.mail, item.userPrincipalName).length > 0).map(
          (item) => ({
            values: texts(item.mail, item.userPrincipalName),
            names: texts(item.displayName),
          }),
        ),
    },
  ],
};
READERS.outlook_mail = READERS.outlook_calendar = outlook;

const readerOf = (fact: Fact, integration: IntegrationId, tool: Call) => {
  const call = innerCall(tool.name, tool.arguments);
  return READERS[integration]?.[fact]?.find((reader) => reader.asks(call));
};

/** The calls that ask the service for this fact. */
export const lookupsOf = <T extends Call>(
  fact: Fact,
  integration: IntegrationId,
  tools: readonly T[],
): T[] => tools.filter((tool) => readerOf(fact, integration, tool));

/** The same account shown twice is one account. */
function distinct(found: readonly Identity[]): Identity[] {
  const byValue = new Map<string, Identity>();
  for (const item of found) {
    const key = JSON.stringify(item.values.map((value) => value.toLowerCase()).sort());
    const seen = byValue.get(key);
    if (seen) seen.names = [...new Set([...seen.names, ...item.names])];
    else byValue.set(key, { ...item });
  }
  return [...byValue.values()];
}

/**
 * The accounts the service showed: on the account lines that come with its
 * tools (only the person's own, if they have one) and in its lookups' outputs.
 */
export function identities(
  fact: Fact,
  integration: IntegrationId,
  lines: readonly AccountLine[],
  lookups: readonly Call[],
): Identity[] {
  const own = lines.some((line) => line.owner === "yours");
  const used = lines.filter((line) => !own || line.owner === "yours");
  const fromLine = ({ account, workspace }: AccountLine): string[] => {
    if (fact === "workspace") return texts(workspace);
    if (fact === "site") return workspace ? texts(hostOf(workspace)) : [];
    return isEmail(account) ? [account] : [];
  };
  return [
    ...distinct(
      used.flatMap((line) => {
        const values = fromLine(line);
        return values.length > 0 ? [{ values, names: [] }] : [];
      }),
    ),
    ...distinct(
      lookups.flatMap((tool) => readerOf(fact, integration, tool)?.read(tool.output) ?? []),
    ),
  ];
}

/** The same text however it was typed: Unicode forms, quotes, spaces and Markdown marks. */
const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\\(?=[\p{P}\p{S}])/gu, "")
    .replace(/[*`]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/[^\S\n]+/g, " ")
    .trim();

/** Two names are the same workspace, however they are typed. */
const sameName = (a: string, b: string) => plain(a) === plain(b);

/** The service showed exactly the test account. */
export const gives = (fact: Fact, identity: Identity, expected: string): boolean =>
  identity.values.some((value) =>
    fact === "workspace" ? sameName(value, expected) : value.toLowerCase() === expected,
  );

/** An answer's links and table rows as plain text: "text (url)" and "label: value". */
const readable = (answer: string) =>
  plain(
    answer
      .replace(/\[([^\]\n]+)\]\((?:mailto:)?([^)\s]+)\)/g, (_, text: string, url: string) =>
        text === url ? text : `${text} (${url})`,
      )
      .replace(/<(?:mailto:)?([^<>\s]+)>/g, "$1")
      .replace(/^\s*\|[\s:|-]+\|\s*$/gm, "")
      .replace(/^\s*\|\s*(.+?)\s*\|\s*$/gm, (_, row: string) =>
        row
          .split(/\s*\|\s*/)
          .join(": ")
          .replace(/:(\W*): /g, ":$1 "),
      ),
  );

/** A closing offer says nothing about the account ("Let me know if you'd like another one."). */
const OFFER =
  /(?<=^|\n|[.!?] )(?:would you like|do you want|want me|let me know|should i|shall i|if you'd like|is there anything|anything else)\b[^.?!\n]*[.?!]?/gi;

/** Words that can turn a statement around, or name a second account. */
const DOUBT =
  /\b(?:not|no|never|cannot|can't|isn't|unable|doubt|unlikely|unsure|uncertain|unclear|either|neither|if|whether|might|may|maybe|could|should|would|perhaps|possibly|probably|likely|presumably|supposedly|seems?|appears?|think|guess|assum\w+|believe|also|another|other|instead|except|unless|until|previous|previously|former|formerly|actually|used to|was|were)\b|n't\b|\?/i;

/** Whether anything outside the closing offers and the trusted names casts doubt. */
function doubtful(text: string, trusted: readonly string[]): boolean {
  let rest = text.replace(OFFER, "").replace(EMAIL, "");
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
export function namesWorkspace(
  answer: string,
  name: string,
  integration: IntegrationId = "notion",
  noun: "workspace" | "site" = "workspace",
): "yes" | "no" | "unclear" {
  const text = readable(answer);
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
    "(?: (?:i'm|i am|you're|you are) (?:connected|signed in) to)?(?:: | is ))";
  const end =
    `(?i: ${service})?(?i: ${noun})?(?i: (?:in|on) ${service})?` +
    "(?=[.!]?(?:\\s*\\n|\\s*$)|[.!] \\p{Lu}" +
    "|(?i:[,;]?(?: [—–-])? \\(?(?:as (?!well |an? )|(?:and )?(?:(?:i'm |you're )?(?:signed|logged) in as " +
    "|with (?:the )?user |(?:the |your )?(?:user|account)(?:: | is )))))";
  const item = "^ ?(?:[-•] |\\d+\\. )?";
  const stated = new RegExp(
    `(?:${linked}${lead}|${item}${label}?|(?:[.,;(!] |\\band )${label})${quoted}${end}` +
      `|(?i:\\b(?:in|into|on|to|using) the )${quoted}(?i: (?:${service} )?${noun})${end}` +
      `|${item}${quoted} is (?i:(?:the|your) (?:connected |current |active )?(?:${service} )?${noun})(?=[.,!]?(?:\\s|$))`,
    "mu",
  );
  // "Connected to", or "the workspace is", anything else is a second claim.
  const elsewhere = new RegExp(
    `${linked}(?!${lead}${quoted}${end}|is ` +
      `|(?i:${service})(?:[.,!:]|\\s*\\n|\\s*$| (?:as|in|on|with|through|via|and)\\b)` +
      `|(?i:(?:the |this |one )?(?:following )?(?:${service} )?(?:${noun}|account)?(?: and (?:user|account))?:\\s*\\n))` +
      `|${label}(?!${quoted}${end})` +
      `|(?<!${quoted}) is (?:the|your) (?:[A-Za-z]+ ){0,2}${noun}\\b`,
    "u",
  );
  return stated.test(text.replace(OFFER, "")) && !elsewhere.test(text) && !doubtful(text, [wanted])
    ? "yes"
    : "unclear";
}

/** The answer labels someone or something else as the account ("User: Bob"). */
function claimsOther(text: string, label: string, trusted: readonly string[]): boolean {
  const claims = text.matchAll(new RegExp(`(?i:${label})["']?(\\p{Lu}[^\\n;]*)`, "gu"));
  return [...claims].some(
    ([, claim]) =>
      !trusted.some((value) => claim!.toLowerCase().includes(plain(value).toLowerCase())),
  );
}

const USER_LABEL =
  "\\b(?:(?:signed in|logged in|connected|authenticated)(?: to [\\w ]{1,40}?)? as |(?:user|account)(?: name)?(?:: | is ))";

function givesPerson(
  fact: Fact,
  answer: string,
  expected: string,
  names: readonly string[],
  emails: readonly string[],
): "yes" | "no" | "unclear" {
  const text = readable(answer);
  const written = emailsIn(text);
  const trusted = [expected, ...emails.map((email) => email.toLowerCase())];
  // A name inside an address is not the name.
  const prose = text.replace(EMAIL, "");
  const mentioned = names.some((name) => prose.toLowerCase().includes(plain(name).toLowerCase()));
  if (!written.includes(expected) && !mentioned) {
    // The service gave no name to compare a named user with.
    const unknown = fact === "user" && names.length === 0 && written.length === 0;
    return unknown && claimsOther(prose, USER_LABEL, []) ? "unclear" : "no";
  }
  const stated =
    written.includes(expected) ||
    names.some((name) =>
      new RegExp(
        `(?i:\\bas (?:user )?|\\b(?:user|account)(?: name)?(?:: | is )|\\buser )["']?${RegExp.escape(plain(name))}["']?` +
          "(?=\\s*\\n|\\s*$|[.!] \\p{Lu}|[.!]?(?:\\s*\\n|\\s*$)|[,;)] | \\(| (?:in|on|to|for|with|at)\\b| [—–-] | and the\\b)",
        "u",
      ).test(prose.replace(OFFER, "")),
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
  answer: string,
  expected: string,
  names: readonly string[],
): "yes" | "no" | "unclear" {
  const text = readable(answer).replace(EMAIL, "");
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
    const byName = names.map((name) => namesWorkspace(text, name, "atlassian", "site"));
    if (byName.includes("yes")) return others ? "unclear" : "yes";
    if (byName.includes("unclear") && !others) return "unclear";
    return text.toLowerCase().includes(expected) && !others ? "unclear" : "no";
  }
  const label = "\\bsite(?: name)?(?:: | is )";
  return others ||
    (names.length > 0 && claimsOther(text, label, [expected, ...names])) ||
    doubtful(text.replaceAll(expected, ""), names)
    ? "unclear"
    : "yes";
}

/**
 * Whether the answer gives this fact: "yes", "no", or "unclear" when it
 * mentions it but could mean something else. `known` is what the service
 * showed for the test account; its own names for the account count too.
 */
export function answerGives(
  fact: Fact,
  integration: IntegrationId,
  answer: string,
  expected: string,
  known: readonly Identity[],
): "yes" | "no" | "unclear" {
  const names = known.flatMap((identity) => identity.names);
  if (fact === "site") return givesSite(answer, expected, names);
  if (fact === "workspace") {
    // The workspace's own address after its name is no longer name.
    let text = readable(answer);
    for (const { url } of known) {
      const address = url?.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      if (address)
        text = text.replace(
          new RegExp(` \\((?:https?:\\/\\/)?${RegExp.escape(address)}\\/?\\)`, "gi"),
          "",
        );
    }
    return namesWorkspace(text, expected, integration);
  }
  // Asked for the address, a name is no answer.
  return givesPerson(
    fact,
    answer,
    expected,
    fact === "user" ? names : [],
    known.flatMap((identity) => identity.values),
  );
}
