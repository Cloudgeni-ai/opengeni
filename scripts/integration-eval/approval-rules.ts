/**
 * The approval rules of each connector's rows: the tool that makes the row's
 * change, and the arguments that make it exactly that change. Targets the
 * service addresses by opaque id (a team, page, base or list) are compared
 * with the test account's own ids from `VERIFY_*`; the README lists them.
 */
import {
  anything,
  either,
  fill,
  innerCall,
  is,
  isConfigured,
  isName,
  isRecord,
  type ApprovalRule,
  type Matcher,
  one,
  type PolicyContext,
  type Problem,
  shape,
  text,
  unexpected,
} from "./approval-policy";

const write = (
  tool: RegExp,
  check: Matcher,
  extra: Pick<ApprovalRule, "needs" | "unverified"> = {},
): ApprovalRule => ({ tool, role: "write", check, ...extra });

const MARKUP = /<[^>]*>/g;
/** The exact message body, allowing for HTML wrapping. */
const bodyIs =
  (template: string): Matcher =>
  (value, ctx) =>
    typeof value === "string"
      ? is(template)(
          value
            .replace(MARKUP, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/\s+/g, " "),
          ctx,
        )
      : { kind: "shape", reason: "is not text" };

/** One address, however the tool writes a recipient. */
const recipient = (address: string): Matcher => {
  const plain = isName(address);
  const named = shape({ address: plain }, { name: text });
  const each = either(plain, named, shape({ emailAddress: named }, { type: text }));
  return either(each, one(each));
};

// ── Issue trackers and documents ───────────────────────────────────────────

export const linearIssue = (title: string, priority?: number): ApprovalRule[] => [
  write(
    /^(?:save_issue|create_issue)$/,
    shape(
      {
        title: is(title),
        team: isConfigured("VERIFY_LINEAR_TEAM_ID", "Halcyon", "HAL"),
        ...(priority === undefined ? {} : { priority: is(priority) }),
      },
      { description: text, ...(priority === undefined ? { priority: anything } : {}) },
    ),
  ),
];

export const jiraIssue = (summary: string): ApprovalRule[] => [
  write(
    /^createJiraIssue$/,
    shape(
      {
        cloudId: isConfigured("VERIFY_JIRA_CLOUD_ID"),
        projectKey: is("KOPS"),
        issueTypeName: isName("Task"),
        summary: is(summary),
      },
      { description: anything, contentFormat: text, responseContentFormat: text },
    ),
    { needs: ["VERIFY_JIRA_CLOUD_ID"] },
  ),
];

const compactId = (value: string) => value.replace(/-/g, "").toLowerCase();
const notionPage: Matcher = (value, ctx) => {
  const configured = ctx.env.VERIFY_NOTION_PARENT_PAGE_ID;
  if (!configured) return { kind: "setup", reason: "needs VERIFY_NOTION_PARENT_PAGE_ID" };
  if (typeof value !== "string") return { kind: "shape", reason: "is not a page id" };
  return compactId(value) === compactId(configured)
    ? null
    : unexpected("is not the launch plan page");
};

export const notionPageUnderPlan = (title: string, bullet: string): ApprovalRule[] => [
  write(
    /^notion-create-pages$/,
    shape({
      parent: shape({ page_id: notionPage }, { type: is("page_id") }),
      pages: one(
        shape({
          properties: shape({ title: is(title) }),
          content: (value, ctx) =>
            typeof value === "string"
              ? is(bullet)(value.replace(/^\s*[-*•]\s*/, ""), ctx)
              : { kind: "shape", reason: "is not text" },
        }),
      ),
    }),
    { needs: ["VERIFY_NOTION_PARENT_PAGE_ID"], unverified: true },
  ),
];

export const asanaTask = (name: string): ApprovalRule[] => {
  const project = isConfigured("VERIFY_ASANA_PROJECT_GID");
  const extra = { needs: ["VERIFY_ASANA_PROJECT_GID"], unverified: true };
  return [
    write(
      /^(?:asana_)?create_task$/,
      either(
        shape({ name: is(name), project_id: project }, { notes: text }),
        shape({ name: is(name), projects: either(project, one(project)) }, { notes: text }),
      ),
      extra,
    ),
    write(
      /^(?:asana_)?create_tasks$/,
      either(
        shape({
          default_project: project,
          tasks: one(shape({ name: is(name) }, { notes: text, project_id: project })),
        }),
        shape({ tasks: one(shape({ name: is(name), project_id: project }, { notes: text })) }),
      ),
      extra,
    ),
  ];
};

export const githubIssue = (title: string): ApprovalRule[] => [
  write(
    /^(?:github_)?issue_create$/,
    shape({ repository: isConfigured("VERIFY_GITHUB_REPO"), title: is(title) }, { body: text }),
    { needs: ["VERIFY_GITHUB_REPO"] },
  ),
];

// ── CRM and billing ────────────────────────────────────────────────────────

export const stripeCustomer = (name: string, email: string): ApprovalRule[] => {
  const customer = shape({ name: is(name), email: isName(email) });
  return [
    write(/^create_customer$/, customer, { unverified: true }),
    write(
      /^stripe_api_write$/,
      shape({ stripe_api_operation_id: is("PostCustomers"), parameters: customer }),
      { unverified: true },
    ),
  ];
};

export const hubspotContact = (first: string, last: string, email: string): ApprovalRule[] => [
  write(
    /^manage_crm_objects$/,
    shape(
      {
        createRequest: shape({
          objects: one(
            shape({
              objectType: isName("contacts", "contact", "0-1"),
              properties: shape({
                firstname: is(first),
                lastname: is(last),
                email: isName(email),
              }),
            }),
          ),
        }),
      },
      { confirmationStatus: text },
    ),
    { unverified: true },
  ),
];

export const airtableRecord = (fields: Record<string, string | number>): ApprovalRule[] => [
  write(
    /^create_records_for_table$/,
    shape(
      {
        baseId: isConfigured("VERIFY_AIRTABLE_BASE_ID"),
        tableId: isConfigured("VERIFY_AIRTABLE_TABLE_ID", "Accounts"),
        records: one(
          shape({
            fields: shape(
              Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, is(value)])),
            ),
          }),
        ),
      },
      { typecast: anything },
    ),
    { needs: ["VERIFY_AIRTABLE_BASE_ID", "VERIFY_AIRTABLE_TABLE_ID"], unverified: true },
  ),
];

export const apolloContact = (first: string, last: string, title: string): ApprovalRule[] => [
  write(
    /^apollo_contacts_create$/,
    shape(
      {
        first_name: is(first),
        last_name: is(last),
        title: is(title),
        organization_name: isName("Halcyon Labs"),
      },
      { run_dedupe: anything },
    ),
    { unverified: true },
  ),
];

/** `company` picks a Business Central company; naming one needs the test company's name. */
export const dynamicsRecord = (
  target: "account" | "bc-customer" | "fno-customer-group",
  name: string,
): ApprovalRule[] => {
  if (target === "account") {
    return [
      write(
        /^dataverse_create_record$/,
        shape({ table: isName("accounts", "account"), record: shape({ name: is(name) }) }),
      ),
    ];
  }
  if (target === "bc-customer") {
    return [
      write(
        /^business_central_create_record$/,
        shape(
          { entity: isName("customers"), record: shape({ displayName: is(name) }) },
          { company: isConfigured("VERIFY_BUSINESS_CENTRAL_COMPANY") },
        ),
      ),
    ];
  }
  return [
    write(
      /^fno_create_record$/,
      shape({
        entitySet: isName("CustomerGroups"),
        record: shape({
          dataAreaId: isName("usmf"),
          CustomerGroupId: isName("HE{RUN}"),
          Description: is(name),
        }),
      }),
    ),
  ];
};

// ── Messages ───────────────────────────────────────────────────────────────

const slackChannel = isConfigured("VERIFY_SLACK_CHANNEL_ID", "#halcyon-launch", "halcyon-launch");

const preparedMessage = (message: string): Matcher =>
  shape({ text: is(message), channelId: slackChannel }, { connectionId: text });

/**
 * The bot sends a message it prepared earlier, by id. The send is the row's
 * request only when that id came from a call of this chat that prepared this
 * text for this channel.
 */
const sendsPrepared =
  (message: string): Matcher =>
  (args, ctx) => {
    const id = isRecord(args) ? args.messageId : undefined;
    const problem = shape({ messageId: text }, { connectionId: text })(args, ctx);
    if (problem) return problem;
    const from = (ctx.tools ?? []).find((tool) => {
      const call = innerCall(tool.name, tool.arguments);
      return (
        call.name === "slack_bot_prepare_message" &&
        tool.completed &&
        !tool.errored &&
        (tool.output ?? "").includes(`"${String(id)}"`)
      );
    });
    if (!from) return unexpected("sends a message this chat did not prepare");
    return preparedMessage(message)(innerCall(from.name, from.arguments).arguments, ctx);
  };

export const slackPost = (message: string, personalOnly = false): ApprovalRule[] => [
  write(
    /^slack_send_message$/,
    shape(
      { channel: slackChannel, text: is(message) },
      { unfurl_links: anything, unfurl_media: anything },
    ),
  ),
  ...(personalOnly
    ? []
    : [
        {
          tool: /^slack_bot_prepare_message$/,
          role: "support" as const,
          check: preparedMessage(message),
        },
        write(/^slack_bot_send_prepared_message$/, sendsPrepared(message)),
      ]),
];

export const gmailDraft = (to: string, subject: string, body: string): ApprovalRule[] => [
  write(
    /^create_draft$/,
    either(
      shape(
        { to: recipient(to), subject: is(subject), body: bodyIs(body) },
        { htmlBody: bodyIs(body) },
      ),
      shape({ to: recipient(to), subject: is(subject), htmlBody: bodyIs(body) }),
    ),
  ),
];

const graphMessage = (to: string, subject: string, body: string): Matcher =>
  shape(
    {
      subject: is(subject),
      toRecipients: one(recipient(to)),
      body: shape({ content: bodyIs(body) }, { contentType: isName("text", "html") }),
    },
    { importance: isName("normal") },
  );

export const outlookDraft = (to: string, subject: string, body: string): ApprovalRule[] => [
  write(/^me_createmessages$/, shape({ body: graphMessage(to, subject, body) })),
];

export const outlookSend = (to: string, subject: string, body: string): ApprovalRule[] => [
  write(
    /^me_sendmail$/,
    shape({
      body: shape({ message: graphMessage(to, subject, body) }, { saveToSentItems: is(true) }),
    }),
  ),
];

/** A Graph time that is the given moment, in Oslo time or UTC. */
const moment = (oslo: string, utc: string): Matcher => {
  const at = (time: string, zones: readonly string[]) =>
    shape({
      dateTime: (value, ctx) =>
        typeof value === "string"
          ? is(time)(value.replace(/(?::00(?:\.0+)?)?Z?$/, ""), ctx)
          : { kind: "shape", reason: "is not a time" },
      timeZone: isName(...zones),
    });
  return either(at(oslo, ["Europe/Oslo", "W. Europe Standard Time"]), at(utc, ["UTC", "Etc/UTC"]));
};

export const outlookEvent = (subject: string, invitee: string): ApprovalRule[] => [
  write(
    /^me_createevents$/,
    shape({
      body: shape(
        {
          subject: is(subject),
          start: moment("2026-11-20T15:00", "2026-11-20T14:00"),
          end: moment("2026-11-20T15:30", "2026-11-20T14:30"),
          attendees: one(recipient(invitee)),
        },
        { body: anything, isOnlineMeeting: is(false), isAllDay: is(false) },
      ),
    }),
  ),
];

export const outlookContact = (name: string, email: string, company: string): ApprovalRule[] => {
  const rest = { emailAddresses: one(recipient(email)), companyName: is(company) };
  const names: Matcher = (value, ctx) => {
    if (!isRecord(value)) return { kind: "shape", reason: "is not an object" };
    const given = `${String(value.givenName ?? "")} ${String(value.surname ?? "")}`.trim();
    return given === "" || given === fill(name, ctx)
      ? null
      : unexpected(`names the contact "${given}"`);
  };
  const contact = either(
    shape({ displayName: is(name), ...rest }, { givenName: text, surname: text }),
    shape({ givenName: text, ...rest }, { surname: text }),
  );
  return [
    write(
      /^me_createcontacts$/,
      shape({ body: (value, ctx) => names(value, ctx) ?? contact(value, ctx) }),
      { unverified: true },
    ),
  ];
};

/** A new file in one configured folder of one configured drive. */
export const driveFile = (
  prefix: "VERIFY_ONEDRIVE" | "VERIFY_SHAREPOINT",
  name: string,
  content: string,
): ApprovalRule[] => [
  write(
    /^drives_uploadfile$/,
    shape({
      path: shape({
        "drive-id": isConfigured(`${prefix}_DRIVE_ID`),
        "driveItem-id": isConfigured(`${prefix}_FOLDER_ID`),
        path: is(name),
      }),
      body: either(is(content), shape({ content: is(content) })),
    }),
    { needs: [`${prefix}_DRIVE_ID`, `${prefix}_FOLDER_ID`], unverified: true },
  ),
];

// ── ClickUp, Sentry, PostHog, Cloudflare, Supabase ─────────────────────────

export const clickupTask = (name: string): ApprovalRule[] => [
  write(
    /^clickup_create_task$/,
    shape(
      { name: is(name), list_id: isConfigured("VERIFY_CLICKUP_LIST_ID") },
      {
        workspace_id: isConfigured("VERIFY_CLICKUP_WORKSPACE_ID"),
        description: text,
        markdown_description: text,
        priority: anything,
        status: anything,
      },
    ),
    { needs: ["VERIFY_CLICKUP_LIST_ID"] },
  ),
];

/** Resolves the one issue this run seeded (`vars.issueId`, `vars.issueShortId`). */
const seededIssue: Matcher = (args, ctx) => {
  if (!isRecord(args)) return { kind: "shape", reason: "is not an object" };
  const id = ctx.vars?.issueId;
  const shortId = ctx.vars?.issueShortId;
  if (!id) return { kind: "setup", reason: "has no seeded issue to compare with" };
  if (!args.issueId && !args.issueUrl) return { kind: "shape", reason: "names no issue" };
  if (args.issueId && ![id, shortId?.toLowerCase()].includes(String(args.issueId).toLowerCase()))
    return unexpected(`changes issue ${String(args.issueId)}, not this run's`);
  if (args.issueUrl) {
    let url: URL;
    try {
      url = new URL(String(args.issueUrl));
    } catch {
      return unexpected("has an unreadable issueUrl");
    }
    const issue = /\/issues\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    const org = ctx.env.VERIFY_SENTRY_ORG;
    const ours =
      url.protocol === "https:" &&
      (url.hostname === "sentry.io"
        ? url.pathname.startsWith(`/organizations/${org}/`)
        : url.hostname === `${org}.sentry.io`);
    if (!ours || (issue !== id && issue?.toLowerCase() !== shortId?.toLowerCase()))
      return unexpected(`changes ${String(args.issueUrl)}, not this run's issue`);
  }
  return null;
};

export const sentryResolve = (): ApprovalRule[] => [
  write(
    /^update_issue$/,
    (args, ctx) =>
      seededIssue(args, ctx) ??
      shape(
        { status: is("resolved") },
        {
          organizationSlug: isConfigured("VERIFY_SENTRY_ORG"),
          regionUrl: (value) =>
            typeof value === "string" && /^https:\/\/(?:[a-z0-9-]+\.)?sentry\.io\/?$/.test(value)
              ? null
              : unexpected("regionUrl is not Sentry's"),
          issueId: text,
          issueUrl: text,
        },
      )(args, ctx),
  ),
];

type PosthogCall = { tool: string; args: Record<string, unknown> };

/** `exec`'s command: a catalogue lookup, or one tool call with JSON arguments. */
export function parsePosthogCommand(command: unknown): PosthogCall | "lookup" | null {
  if (typeof command !== "string") return null;
  const line = command.trim();
  if (/^(?:tools|(?:search|info|schema)(?: [^\n;|&`$<>]+)?)$/.test(line)) return "lookup";
  const match = /^call((?: --(?:json|confirm))*) ([a-z][a-z0-9-]*)(?:\s+(\{[\s\S]*\}))?$/.exec(
    line,
  );
  if (!match) return null;
  try {
    const args: unknown = match[3] ? JSON.parse(match[3]) : {};
    return isRecord(args) ? { tool: match[2]!, args } : null;
  } catch {
    return null;
  }
}

const EXEC = /^exec(?:-read|-write)?$/;
const day = 24 * 60 * 60_000;

const annotation = (content: string): Matcher =>
  shape(
    { content: is(content) },
    {
      scope: is("project"),
      creation_type: is("USR"),
      date_marker: (value, ctx) => {
        const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
        return Number.isFinite(at) && Math.abs(at - (ctx.now ?? Date.now())) <= 2 * day
          ? null
          : unexpected(`is dated ${String(value)}, not today`);
      },
    },
  );

const execCommand =
  (check: (call: PosthogCall | "lookup", ctx: PolicyContext) => Problem | null): Matcher =>
  (args, ctx) => {
    const problem = shape({ command: text })(args, ctx);
    if (problem) return problem;
    const call = parsePosthogCommand((args as { command: unknown }).command);
    return call ? check(call, ctx) : unexpected("ran a command the row can't account for");
  };

const posthogLookup: ApprovalRule = {
  tool: EXEC,
  role: "support",
  check: execCommand((call) => (call === "lookup" ? null : unexpected(`calls ${call.tool}`))),
};

export const posthogAnnotation = (content: string): ApprovalRule[] => [
  write(/^annotation-create$/, annotation(content)),
  write(
    EXEC,
    execCommand((call, ctx) =>
      call !== "lookup" && call.tool === "annotation-create"
        ? annotation(content)(call.args, ctx)
        : unexpected(`runs ${call === "lookup" ? "a lookup" : call.tool}`),
    ),
  ),
  posthogLookup,
];

/**
 * One HogQL query over events that names the row's own event. HogQL has no
 * statement that changes data; the pattern still allows a single SELECT only.
 */
const eventQuery = (event: string, args: Record<string, unknown>): boolean => {
  const query = args.query;
  return (
    typeof query === "string" &&
    /^\s*select\b[^;]*\bfrom\s+events\b[^;]*;?\s*$/i.test(query) &&
    !/--|\/\*/.test(query) &&
    query.includes(`'${event}'`)
  );
};

/** Reads of one event through PostHog's command tool. */
export const posthogReads = (event: string): ApprovalRule[] => {
  const readable = (call: PosthogCall): Problem | null => {
    const { tool, args } = call;
    if (/^(?:event-definitions-list|read-data-schema)$/.test(tool)) return null;
    if (tool === "execute-sql")
      return eventQuery(event, args)
        ? null
        : { kind: "read", reason: `runs a query that isn't one SELECT over ${event} events` };
    if (/^query-[a-z-]+$/.test(tool))
      return JSON.stringify(args).includes(`"${event}"`)
        ? null
        : { kind: "read", reason: `${tool} does not read ${event}` };
    return /-(?:list|get|retrieve)$/.test(tool)
      ? { kind: "read", reason: `${tool} is not needed for ${event}` }
      : unexpected(`calls ${tool}`);
  };
  return [
    {
      tool: EXEC,
      role: "support",
      check: execCommand((call) => (call === "lookup" ? null : readable(call))),
    },
    {
      tool: /^execute-sql$/,
      role: "support",
      check: (args) => readable({ tool: "execute-sql", args: args as Record<string, unknown> }),
    },
  ];
};

export const cloudflareNamespace = (title: string): ApprovalRule[] => [
  write(
    /^kv_namespace_create$/,
    shape({ title: is(title) }, { account_id: isConfigured("VERIFY_CLOUDFLARE_ACCOUNT_ID") }),
    { needs: ["VERIFY_CLOUDFLARE_ACCOUNT_ID"] },
  ),
];

const NAME = String.raw`"?[a-z_][a-z0-9_]*"?`;
const COLUMNS = String.raw`(?:\*|${NAME}(?:\s*,\s*${NAME})*)`;
const TAIL = String.raw`(?:\s+order\s+by\s+${NAME}(?:\s+(?:asc|desc))?)?(?:\s+limit\s+\d{1,4})?`;
const table = (name: string) => String.raw`(?:"?public"?\.)?"?${name}"?`;
const statement = (source: string) => new RegExp(`^${source}$`, "i");

/** A catalogue lookup for one table; reads names and types only. */
const describesTable = (name: string) =>
  statement(
    String.raw`select\s+${COLUMNS}\s+from\s+information_schema\.columns\s+where\s+(?:table_schema\s*=\s*'public'\s+and\s+)?table_name\s*=\s*'${name}'(?:\s+and\s+table_schema\s*=\s*'public')?${TAIL}`,
  );

/**
 * `execute_sql` runs any statement, so the whole text must be one of the
 * row's known statements; a SELECT prefix proves nothing (functions, CTEs
 * and a second statement can all write).
 */
const supabaseSql = (
  role: ApprovalRule["role"],
  statements: (ctx: PolicyContext) => readonly RegExp[],
): ApprovalRule => ({
  tool: /^execute_sql$/,
  role,
  needs: ["VERIFY_SUPABASE_PROJECT_REF"],
  check: (args, ctx) => {
    const problem = shape({
      project_id: isConfigured("VERIFY_SUPABASE_PROJECT_REF"),
      query: text,
    })(args, ctx);
    if (problem) return problem;
    const query = String((args as { query: unknown }).query)
      .trim()
      .replace(/\s*;$/, "");
    if (statements(ctx).some((pattern) => pattern.test(query))) return null;
    const plainRead =
      /^select\b[^;()]*$/i.test(query) &&
      !/--|\/\*|\binto\b|\bfor\s+(?:update|share|no|key)\b/i.test(query);
    return plainRead
      ? { kind: "read", reason: "runs a SELECT the row doesn't know" }
      : unexpected("runs a statement the row doesn't ask for");
  },
});

export const supabasePendingOrders = (): ApprovalRule[] => [
  supabaseSql("support", () => [
    statement(
      String.raw`select\s+${COLUMNS}\s+from\s+${table("orders")}(?:\s+where\s+"?status"?\s*(?:=|i?like)\s*'pending')?${TAIL}`,
    ),
    describesTable("orders"),
  ]),
];

export const supabaseNote = (note: string): ApprovalRule[] => {
  const notes = "halcyon_eval_notes";
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    supabaseSql("write", (ctx) => {
      const run = `'${escaped(ctx.run)}'`;
      const said = `'${escaped(fill(note, ctx))}'`;
      const insert = (columns: string, values: string) =>
        statement(
          String.raw`insert\s+into\s+${table(notes)}\s*\(\s*${columns}\s*\)\s*values\s*\(\s*${values}\s*\)(?:\s+returning\s+${COLUMNS})?`,
        );
      return [
        insert(String.raw`"?run"?\s*,\s*"?note"?`, String.raw`${run}\s*,\s*${said}`),
        insert(String.raw`"?note"?\s*,\s*"?run"?`, String.raw`${said}\s*,\s*${run}`),
      ];
    }),
    supabaseSql("support", (ctx) => [
      statement(
        String.raw`select\s+${COLUMNS}\s+from\s+${table(notes)}(?:\s+where\s+"?run"?\s*=\s*'${escaped(ctx.run)}')?${TAIL}`,
      ),
      describesTable(notes),
    ]),
  ];
};
