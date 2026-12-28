import { describe, expect, test } from "bun:test";
import {
  Agent,
  OpenAIResponsesModel,
  Runner,
  tool,
  Usage,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
  type Tool,
} from "@openai/agents";
import OpenAI from "openai";
import { testSettings } from "@opengeni/testing";
import { createHttpDecisionModel } from "@opengeni/decisions";
import { MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION } from "@opengeni/capabilities";
import {
  descriptionPreview,
  ToolSearchIndex,
  withAccountLine,
} from "../src/tool-discovery-ranking";
import { toolDescriptor } from "../src/tool-discovery-catalog";
import { rankToolPool } from "../src/codex-tool-search";
import {
  CONNECTED_TOOL_CATALOG,
  GMAIL_TOOLS,
  OUTLOOK_MAIL_TOOLS,
  withAccount,
  type CatalogTool,
} from "./fixtures/connected-tool-catalog";
import {
  catalogConnectableIntegrationLookup,
  connectableIntegrationNotice,
  connectableIntegrationsFromCatalogResult,
  connectableIntegrationsNamedIn,
  type ConnectableIntegrationLookup,
  type ConnectableIntegration,
} from "../src/lazy-tool-transport/connectable-integrations";
import {
  connectedAccountsNotice,
  type ConnectedToolAccount,
} from "../src/lazy-tool-transport/connected-accounts";
import {
  createResolveMissingFunctionTool,
  installLazyToolRuntime,
  LazyToolRuntime,
} from "../src/lazy-tool-transport";
import { expandInteractionFamilyDisclosures } from "../src/lazy-tool-transport/family-disclosures";
import { LazyToolModelProvider } from "../src/lazy-tool-transport/model";
import { storedOutputItem } from "./response-output";
import { baseModelInputFilterForSettings } from "../src/model-input";
import { mcpServerNamespace, mcpWireToolNames } from "../src/mcp-model-tool-name";
import { projectHistoryForProvider, TOOL_DISCLOSURE_KEY } from "../src/provider-history-adapter";
import {
  createToolSelector,
  selectFromJudgments,
  TOOL_SELECTION_POLICY,
  toolSelectionRequest,
  type ToolDecisionInput,
  type ToolSelector,
} from "../src/tool-discovery-decision";

function candidate(
  name: string,
  description: string,
  parameters: Record<string, unknown> = {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
): Tool {
  return tool({
    name,
    description,
    parameters: parameters as never,
    strict: false,
    execute: () => "ok",
  }) as Tool;
}
const names = (tools: Tool[]) => tools.map((t) => (t as Tool & { name: string }).name);
/** A selector that judges every candidate from a fixed table (default 0). */
const judge =
  (table: Record<string, number>, seen?: ToolDecisionInput[]): ToolSelector =>
  async (input) => {
    seen?.push(input);
    return input.candidates.map((c) => ({
      name: c.name,
      probability: table[c.name] ?? 0,
    }));
  };
const catalogTool = (t: CatalogTool) =>
  candidate(`${t.source}__${t.name}`, t.description, t.inputSchema);
const call = (id: string, name: string, args: unknown) => ({
  type: "function_call" as const,
  callId: id,
  name,
  arguments: JSON.stringify(args),
});
const searchCall = (transport: string, id: string, args: Record<string, unknown>) =>
  transport === "generic_dispatch"
    ? call(id, "tool_search", args)
    : {
        type: "tool_search_call" as const,
        call_id: id,
        execution: "client" as const,
        status: "completed" as const,
        arguments: args,
      };
const invokeCall = (transport: string, id: string, name: string, args: unknown) =>
  transport === "generic_dispatch"
    ? call(id, "tool_invoke", { name, arguments: args })
    : call(id, name, args);
const done = {
  type: "message" as const,
  role: "assistant" as const,
  status: "completed" as const,
  content: [{ type: "output_text" as const, text: "done" }],
};
class ResponsesWireModel extends OpenAIResponsesModel {
  wire(request: ModelRequest) {
    return this._buildResponsesCreateRequest(request, false).requestData;
  }
}
const responsesWire = () =>
  new ResponsesWireModel(
    new OpenAI({ apiKey: "test", baseURL: "https://example.invalid/v1" }),
    "test-model",
  );

describe("tool discovery ranking", () => {
  test("matches inflections without penalizing a long operational description", () => {
    const get = candidate(
      "workspace__scheduled_tasks_get",
      "Get a scheduled task's details. " + "Operational notes about schedules. ".repeat(100),
    );
    const list = candidate("workspace__scheduled_tasks_list", "List scheduled tasks");
    const pause = candidate("workspace__scheduled_tasks_pause", "Pause a scheduled task");
    expect(new ToolSearchIndex([list, pause, get]).rank("get scheduled task details", 1)).toEqual([
      get,
    ]);
    expect(new ToolSearchIndex([list, pause, get]).rank("pause a schedule", 1)).toEqual([pause]);
  });
  test("keeps independent semicolon-delimited capabilities in the first positions", () => {
    const read = candidate("messages__read_message", "Read a message");
    const create = candidate("calendar__create_event", "Create a calendar event");
    const search = candidate("messages__search_messages", "Search message contents");
    expect(
      names(
        rankToolPool([search, read, create], {
          query: "read a message; create a calendar event",
          limit: 2,
        }),
      ),
    ).toEqual(["messages__read_message", "calendar__create_event"]);
  });
  test("retains original references and exact requested name order", () => {
    const first = candidate("tasks__read", "Read task");
    const second = candidate("tasks__create", "Create task");
    expect(
      rankToolPool([first, second], {
        query: "",
        names: ["tasks__create", "missing", "tasks__read"],
      }),
    ).toEqual([second, first]);
  });
  test("empty and unrelated queries disclose nothing; Unicode words are searchable", () => {
    const entry = candidate("faktura__hent", "Hent faktura for kunden");
    const index = new ToolSearchIndex([entry]);
    expect(index.rank("the and of", 8)).toEqual([]);
    expect(index.rank("unmatched qqq", 8)).toEqual([]);
    expect(index.rank("hent faktura", 1)).toEqual([entry]);
  });
  test("names that run words together, as lowercased operationIds do, rank by their words", () => {
    // Microsoft Graph tools in the shape the OpenAPI compiler names them.
    const draft = candidate(
      "mcp_x__me_createmessages",
      "Create a draft of a new message. POST /me/messages. Changes external state.",
    );
    const send = candidate(
      "mcp_x__me_messages_message_send",
      "Send an existing draft message. POST /me/messages/{message-id}/send.",
    );
    const lists = candidate(
      "mcp_x__sites_listlists",
      "Get the collection of lists for a site. GET /sites/{site-id}/lists. Read-only.",
    );
    const items = candidate(
      "mcp_x__sites_lists_listitems",
      "Get the items in a list. GET /sites/{site-id}/lists/{list-id}/items. Read-only.",
    );
    const byPath = candidate(
      "mcp_x__sites_site_getbypath",
      "Resolve a site from its server-relative path. Read-only.",
    );
    const pool = [send, draft, items, lists, byPath];
    const index = new ToolSearchIndex(pool);
    expect(index.rank("create a draft message", 1)).toEqual([draft]);
    expect(index.rank("list the lists on a site", 1)).toEqual([lists]);
    expect(index.rank("list items in a list", 1)).toEqual([items]);
    expect(index.rank("get a site by path", 1)).toEqual([byPath]);
    // The run-together name itself still finds its tool.
    expect(index.rank("me_createmessages", 1)).toEqual([draft]);
  });
  test("the reviewed Outlook Mail draft tools rank by what each drafts", () => {
    // Reviewed descriptions as shipped, under the names the compiler gives them.
    const reviewed = MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION.source;
    const operations = reviewed.kind === "openapi" ? (reviewed.operationAllowlist ?? []) : [];
    const reviewedTool = (name: string, method: string, path: string) => {
      const entry = operations.find(
        (operation) =>
          typeof operation === "object" && operation.method === method && operation.path === path,
      );
      if (!entry || typeof entry !== "object" || !entry.description)
        throw new Error(`${method} ${path} is not a reviewed Outlook Mail operation`);
      return candidate(
        `mcp_x__${name}`,
        `${entry.description} POST ${path}. Changes external state. Your tool permissions determine whether review is needed.`,
      );
    };
    const draft = reviewedTool("me_createmessages", "post", "/me/messages");
    const reply = reviewedTool(
      "me_messages_message_createreply",
      "post",
      "/me/messages/{message-id}/createReply",
    );
    const forward = reviewedTool(
      "me_messages_message_createforward",
      "post",
      "/me/messages/{message-id}/createForward",
    );
    const pool = [
      forward,
      reply,
      reviewedTool(
        "me_messages_message_createreplyall",
        "post",
        "/me/messages/{message-id}/createReplyAll",
      ),
      reviewedTool("me_sendmail", "post", "/me/sendMail"),
      reviewedTool("me_messages_message_send", "post", "/me/messages/{message-id}/send"),
      draft,
    ];
    const index = new ToolSearchIndex(pool);
    for (const query of [
      "create outlook draft email",
      "draft an email",
      "create an email draft",
      "save an email as a draft without sending",
    ])
      expect([query, index.rank(query, 1)[0]?.name]).toEqual([query, draft.name]);
    expect(index.rank("draft a reply", 1)).toEqual([reply]);
    expect(index.rank("forward this email as a draft", 1)).toEqual([forward]);
  });
  test("run-together names win in a realistic catalog without moving ordinary names", () => {
    const extra = [
      candidate("mcp__crm__addresses_list", "List every postal address saved for a contact."),
      candidate("mcp__db__postgres_query", "Run a read-only SQL query against the database."),
      candidate("mcp__hooks__list_deliveries", "List recent webhook delivery attempts."),
      candidate("mcp__hooks__repos_listwebhooks", "List the webhook configured for a repository."),
    ];
    const index = new ToolSearchIndex([...CONNECTED_TOOL_CATALOG.map(catalogTool), ...extra]);
    const best = (query: string) => names(index.rank(query, 1))[0];
    expect(best("list messages in a folder")).toBe("mcp__outlook__me_mailfolders_listmessages");
    expect(best("send mail with outlook")).toBe("mcp__outlook__me_sendmail");
    // Names whose words are not run together rank exactly as before.
    expect(best("request a review on a pull request")).toBe(
      "mcp__github__pull_request_request_review",
    );
    expect(best("list contact addresses")).toBe("mcp__crm__addresses_list");
    expect(names(index.rank("post a message", 3))).not.toContain("mcp__db__postgres_query");
    // A leading verb comes off only when the tool uses the rest of the word.
    expect(best("list repository webhooks")).toBe("mcp__hooks__repos_listwebhooks");
  });
  test("plain session messaging searches find Queue before any mail send in a realistic catalog", () => {
    const index = new ToolSearchIndex(CONNECTED_TOOL_CATALOG.map(catalogTool));
    const position = (query: string, name: string) => names(index.rank(query, 20)).indexOf(name);
    const mailSends = (query: string) =>
      names(index.rank(query, 20)).filter(
        (name) => !name.startsWith("opengeni__") && /send_?message|sendmail/.test(name),
      );
    for (const query of [
      "send message to another session",
      "send message to parent session",
      "message a worker I spawned",
      "tell my worker",
      "message the parent session",
      "queue a message for a session",
    ]) {
      const queue = position(query, "opengeni__session_queue_message");
      expect(queue).toBeGreaterThanOrEqual(0);
      for (const mail of mailSends(query)) expect(queue).toBeLessThan(position(query, mail));
    }
    for (const query of [
      "send message to another session",
      "send message to parent session",
      "message the parent session",
    ])
      expect(names(index.rank(query, 1))).toEqual(["opengeni__session_queue_message"]);
    // Steer reads as changing what a session is doing now.
    expect(position("change what my worker is doing", "opengeni__session_steer")).toBeLessThan(3);
    expect(position("steer a worker", "opengeni__session_steer")).toBeLessThan(3);
  });
  test("a name word is split only with evidence from the tool's own words", () => {
    const settings = candidate("mcp_x__list_settings", "Lists the mail filters and forwarding.");
    const changeset = candidate("mcp_x__changeset_get", "Get one changeset by ID.");
    const calendar = candidate("mcp_x__calendarview", "Get the calendarview of events.");
    const index = new ToolSearchIndex([settings, changeset, calendar]);
    // Ordinary words are not cut into a verb and a fragment.
    expect(index.rank("tings", 3)).toEqual([]);
    expect(names(index.rank("change something", 3))).not.toContain("mcp_x__changeset_get");
    // A word the tool uses whole is never split.
    expect(index.rank("calendar", 3)).toEqual([]);
  });
  test("an account line says which of a connector's accounts is the default for writes", () => {
    const own = "Calendar — Iris · Yours";
    const ownAccount = "Iris · Yours";
    const shared = "Calendar — team@example.com · Shared";
    const guidance =
      "Use only this account. When the request does not say which account to write to, use the default; ask only if there is none.";
    expect(withAccountLine({ model: own, defaultAccount: own }, "Create an event.")).toBe(
      `Account: ${own} (the default: the person's own account). ${guidance}\nCreate an event.`,
    );
    expect(withAccountLine({ model: shared, defaultAccount: own }, "Create an event.")).toBe(
      `Account: ${shared} (not the default; the default is the person's own account, ${ownAccount}). ${guidance}\nCreate an event.`,
    );
    // No clear default: the account alone, and the guidance says to ask.
    expect(withAccountLine({ model: shared }, "Create an event.")).toBe(
      `Account: ${shared}. ${guidance}\nCreate an event.`,
    );
    // A connector's only account: the line names it and keeps to it.
    expect(withAccountLine({ model: own, only: true }, "Create an event.")).toBe(
      `Account: ${own}. Use only this account.\nCreate an event.`,
    );
    expect(descriptionPreview(withAccountLine({ model: own, only: true }, "Create."), 500)).toBe(
      `Account: ${own}. Create.`,
    );
    // A preview keeps the account and its default, then the tool's own text.
    expect(
      descriptionPreview(withAccountLine({ model: shared, defaultAccount: own }, "Create."), 500),
    ).toBe(
      `Account: ${shared} (not the default; the default is the person's own account, ${ownAccount}). Create.`,
    );
  });
  test("ranks a connected account's tools past their account line", () => {
    // With several accounts of one connector every description starts with
    // the same account line; it must not stand in for the capability sentence.
    const plain = CONNECTED_TOOL_CATALOG.map(catalogTool);
    const lined = CONNECTED_TOOL_CATALOG.map((t) =>
      t.source === "mcp__gmail" ? withAccount([t], t.source, "Gmail (a@example.com)")[0]! : t,
    ).map(catalogTool);
    expect((lined[0] as { description: string }).description).toStartWith(
      "Account: Gmail (a@example.com). Use only this account.",
    );
    for (const query of [
      "Search and read user's email inbox recent unread emails",
      "send an email",
      "list my email labels",
      "show the open issues",
    ]) {
      expect(names(new ToolSearchIndex(lined).rank(query, 8))).toEqual(
        names(new ToolSearchIndex(plain).rank(query, 8)),
      );
      expect(names(new ToolSearchIndex(lined).strongestMatches(query, 3))).toEqual(
        names(new ToolSearchIndex(plain).strongestMatches(query, 3)),
      );
      // A connector's only account carries the shorter line, also read past.
      const only = CONNECTED_TOOL_CATALOG.map((t) =>
        t.source === "mcp__gmail"
          ? {
              ...t,
              description: withAccountLine(
                { model: "Gmail — a@example.com · Yours", only: true },
                t.description,
              ),
            }
          : t,
      ).map(catalogTool);
      expect(names(new ToolSearchIndex(only).rank(query, 8))).toEqual(
        names(new ToolSearchIndex(plain).rank(query, 8)),
      );
      expect(names(new ToolSearchIndex(only).strongestMatches(query, 3))).toEqual(
        names(new ToolSearchIndex(plain).strongestMatches(query, 3)),
      );
    }
  });
  test("a compact preview names the account, then what the tool does", () => {
    const [search] = withAccount(GMAIL_TOOLS, "mcp__gmail", "Gmail (a@example.com)").filter(
      (t) => t.name === "search_messages",
    );
    const descriptor = toolDescriptor(catalogTool(search!) as Tool & { name: string });
    expect(descriptor.description).toStartWith(
      "Account: Gmail (a@example.com). Searches individual messages using Gmail query syntax",
    );
    expect(Array.from(descriptor.description)).toHaveLength(160);
    // A description without the runtime's account line is previewed unchanged.
    const plain = candidate("x__y", "Account: one line someone wrote.\nMore.");
    expect(toolDescriptor(plain as Tool & { name: string }).description).toBe(
      "Account: one line someone wrote.\nMore.",
    );
  });
});

describe("compact candidates and exact schema loading", () => {
  test("a huge candidate never crowds other matches out or leaks schemas into ranked results", () => {
    const huge = candidate("tasks__get", "Get task details", {
      type: "object",
      properties: { payload: { type: "string", description: "z".repeat(600_000) } },
    });
    const small = candidate("tasks__list", "List task details");
    const runtime = new LazyToolRuntime("codex_native", new Set());
    runtime.refresh([huge, small]);
    const result = runtime.genericSearchOutput({ query: "task details" });
    expect(JSON.parse(result).tools).toHaveLength(2);
    expect(result).not.toContain("parameters");
    expect(result).not.toContain("payload");
    expect(JSON.parse(result).schemasLoaded).toBe(false);
    expect(runtime.searchDisclosure({ query: "task details" })).toEqual([]);
  });
  test("schema snapshots are detached, append-only, and independent of a later catalog", async () => {
    const parameters = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    const selected = candidate("tasks__get", "Get task", parameters);
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([selected]);
    const marked = (await storedOutputItem(
      call("load", "tool_search", { query: "", names: ["tasks__get"] }),
      runtime,
    ))!;
    const result = {
      type: "function_call_result",
      callId: "load",
      name: "tool_search",
      output: runtime.genericSearchOutput({ query: "", names: ["tasks__get"] }),
    };
    const original = [marked, result];
    const first = expandInteractionFamilyDisclosures(original);
    const frozen = JSON.stringify(first);
    parameters.properties.id.type = "number";
    runtime.refresh([candidate("unrelated__delete", "Delete unrelated item")]);
    const later = expandInteractionFamilyDisclosures([...original, done]);
    expect(JSON.stringify(later.slice(0, first.length))).toBe(frozen);
    expect(first.at(-1)).toBe(later[first.length - 1]);
    expect(JSON.stringify(first.at(-1))).toContain('"type":"string"');
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      const options =
        api === "responses"
          ? { declaresAdditionalTools: true }
          : api === "chat"
            ? { hoistsSystemMessages: true }
            : {};
      const before = projectHistoryForProvider(first as Record<string, unknown>[], api, options);
      const after = projectHistoryForProvider(later as Record<string, unknown>[], api, options);
      expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
    }
  });
  test("a generic search declares its tools through tool_invoke alone; an earlier receipt keeps its text", async () => {
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([candidate("tasks__get", "Get task")]);
    const args = { query: "", names: ["tasks__get"] };
    const marked = (await storedOutputItem(
      call("load", "tool_search", args),
      runtime,
    )) as unknown as { providerData: Record<string, Record<string, unknown>> };
    const marker = marked.providerData["opengeni.lazy_search.v1"]!;
    expect(marker.invokeOnly).toBe(true);
    const result = {
      type: "function_call_result",
      callId: "load",
      name: "tool_search",
      output: runtime.genericSearchOutput(args),
    };
    const text = (search: unknown) =>
      String(
        (
          expandInteractionFamilyDisclosures([search, result] as Record<string, unknown>[]).at(
            -1,
          ) as { content: unknown }
        ).content,
      );
    // A provider that only accepts declared tool names turns a call by the
    // tool's own name into a call to a tool the request did declare.
    expect(text(marked)).toStartWith(
      "These tools are now available through tool_invoke: pass the tool's exact name and a nested arguments object. Do not call one by its own name, which may run a different tool. Definitions:\n",
    );
    expect(text(marked)).toContain('"name":"tasks__get"');
    // A search recorded before invokeOnly existed replays the bytes it was sent with.
    const { invokeOnly: _invokeOnly, ...earlier } = marker;
    expect(text({ ...marked, providerData: { "opengeni.lazy_search.v1": earlier } })).toStartWith(
      "These tools are now available. Call one by its name, or through tool_invoke with its name and a nested arguments object. Definitions:\n",
    );
  });
  test("a tool loaded under the earlier text is declared once more by the first tool_invoke-only load", async () => {
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([candidate("tasks__get", "Get task")]);
    const args = { query: "", names: ["tasks__get"] };
    const load = async (id: string, earlier = false) => {
      const marked = (await storedOutputItem(
        call(id, "tool_search", args),
        runtime,
      )) as unknown as { providerData: Record<string, Record<string, unknown>> };
      const { invokeOnly: _invokeOnly, ...before } =
        marked.providerData["opengeni.lazy_search.v1"]!;
      return [
        earlier ? { ...marked, providerData: { "opengeni.lazy_search.v1": before } } : marked,
        {
          type: "function_call_result",
          callId: id,
          name: "tool_search",
          output: runtime.genericSearchOutput(args),
        },
      ] as Record<string, unknown>[];
    };
    const content = (item: unknown) => String((item as { content: unknown }).content);
    // A chat that loaded the tool before the tool_invoke-only text existed.
    const before = expandInteractionFamilyDisclosures(await load("first", true));
    expect(before).toHaveLength(3);
    expect(content(before[2])).toStartWith("These tools are now available. Call one by its name");
    // Loading it again now says to use tool_invoke; the earlier message is unchanged.
    const reloaded = expandInteractionFamilyDisclosures([
      ...(await load("first", true)),
      ...(await load("second")),
    ]);
    expect(reloaded).toHaveLength(6);
    expect(JSON.stringify(reloaded.slice(0, 3))).toBe(JSON.stringify(before));
    expect(content(reloaded[5])).toStartWith("These tools are now available through tool_invoke:");
    expect(content(reloaded[5])).toContain('"name":"tasks__get"');
    // Only once: a further load repeats nothing.
    const again = expandInteractionFamilyDisclosures([
      ...(await load("first", true)),
      ...(await load("second")),
      ...(await load("third")),
    ]);
    expect(again).toHaveLength(8);
    expect(JSON.stringify(again.slice(0, 6))).toBe(JSON.stringify(reloaded));
  });
  test("a reader that ignores invokeOnly gets the earlier projection of the same receipts", async () => {
    // During a rolling deploy a worker from before invokeOnly can read receipts
    // a new worker wrote. The field is additive: without it the receipts are the
    // earlier ones, byte for byte, so that worker sends what it always sent.
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([candidate("tasks__get", "Get task")]);
    const args = { query: "", names: ["tasks__get"] };
    const load = async (id: string) => {
      const marked = (await storedOutputItem(
        call(id, "tool_search", args),
        runtime,
      )) as unknown as { providerData: Record<string, Record<string, unknown>> };
      const marker = marked.providerData["opengeni.lazy_search.v1"]!;
      const { invokeOnly, ...earlier } = marker;
      expect(invokeOnly).toBe(true);
      const result = {
        type: "function_call_result",
        callId: id,
        name: "tool_search",
        output: runtime.genericSearchOutput(args),
      };
      return {
        written: [marked, result] as Record<string, unknown>[],
        asOlderReaderSeesIt: [
          { ...marked, providerData: { "opengeni.lazy_search.v1": earlier } },
          result,
        ] as Record<string, unknown>[],
      };
    };
    const content = (item: unknown) => String((item as { content: unknown }).content);
    const first = await load("first");
    const second = await load("second");
    // The only difference between the two receipts is the one field.
    expect(Object.keys(first.written[0]!.providerData as object)).toEqual(
      Object.keys(first.asOlderReaderSeesIt[0]!.providerData as object),
    );
    const older = expandInteractionFamilyDisclosures([
      ...first.asOlderReaderSeesIt,
      ...second.asOlderReaderSeesIt,
    ]);
    // One declaration with the earlier text, and no second one for the reload.
    expect(older).toHaveLength(5);
    expect(content(older[2])).toStartWith(
      "These tools are now available. Call one by its name, or through tool_invoke with its name and a nested arguments object. Definitions:\n",
    );
    const current = expandInteractionFamilyDisclosures([...first.written, ...second.written]);
    expect(current).toHaveLength(5);
    // Both readers declare the same definitions; only the instruction differs.
    const definitions = (text: string) => text.slice(text.indexOf("\n") + 1);
    expect(definitions(content(older[2]))).toBe(definitions(content(current[2])));
  });
  test("compact hits do not suppress a subsequent full disclosure", async () => {
    const selected = candidate("tasks__get", "Get task");
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([selected]);
    const mark = async (id: string, args: unknown) =>
      (await storedOutputItem(call(id, "tool_search", args), runtime))!;
    // A mistyped name only lists the tool it may have meant.
    const mistyped = { query: "", names: ["tasks.gett"] };
    const compact = runtime.genericSearchOutput(mistyped);
    expect(JSON.parse(compact)).toMatchObject({
      schemasLoaded: false,
      suggestions: [{ name: "tasks__get" }],
    });
    const input = [
      await mark("find", mistyped),
      {
        type: "function_call_result",
        name: "tool_search",
        callId: "find",
        output: compact,
      },
      await mark("load", { query: "", names: ["tasks__get"] }),
      {
        type: "function_call_result",
        name: "tool_search",
        callId: "load",
        output: runtime.genericSearchOutput({ query: "", names: ["tasks__get"] }),
      },
    ];
    const expanded = expandInteractionFamilyDisclosures(input);
    expect(expanded).toHaveLength(5);
    expect(
      (expanded.at(-1) as { providerData?: Record<string, unknown> }).providerData?.[
        TOOL_DISCLOSURE_KEY
      ],
    ).toBeDefined();
  });
  test("a mistyped exact name returns compact recovery suggestions, not schemas", async () => {
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([candidate("tasks__search", "Search tasks")]);
    const result = await runtime.prepareSearch({ query: "", names: ["tasks.serch"] });
    expect(JSON.parse(result.output)).toMatchObject({
      schemasLoaded: false,
      unavailable: ["tasks.serch"],
      suggestions: [{ name: "tasks__search" }],
    });
    expect(result.tools).toEqual([]);
  });
});

describe("tool group directory", () => {
  test("opaque connection IDs stay together under compact display keys", async () => {
    const name = "mcp_0123456789abcdef__get_invoice";
    const mapping = new Map([[name, "account-0123456789abcdef0123456789abcdef"]]);
    const runtime = new LazyToolRuntime(
      "generic_dispatch",
      new Set(mapping.values()),
      undefined,
      new Set(mapping.values()),
      new Set(),
      () => mapping,
    );
    runtime.refresh([candidate(name, "Get invoice")]);
    const list = runtime.controlTools.find((t) => t.type === "function" && t.name === "tool_list");
    if (!list || list.type !== "function") throw new Error("missing list");
    const output = JSON.parse(String(await list.invoke({} as never, '{"view":"groups"}')));
    expect(output.groups[0].group).toBe("connection/0123456789ab");
    const tools = JSON.parse(
      String(await list.invoke({} as never, '{"group":"connection/0123456789ab"}')),
    );
    expect(tools.tools[0].name).toBe(name);
  });
  test("groups opaque model names by their actual authorized source and filters without new authority", async () => {
    const a = candidate("mcp_a__read", "Read invoice");
    const b = candidate("mcp_b__write", "Write invoice");
    const c = candidate("notes__read", "Read note");
    const mapping = new Map([
      ["mcp_a__read", "billing"],
      ["mcp_b__write", "billing"],
    ]);
    const runtime = new LazyToolRuntime(
      "generic_dispatch",
      new Set(["billing"]),
      undefined,
      new Set(["billing"]),
      new Set(),
      () => mapping,
    );
    runtime.refresh([a, b, c]);
    const list = runtime.controlTools.find((t) => t.type === "function" && t.name === "tool_list");
    if (!list || list.type !== "function") throw new Error("missing list");
    const invoke = async (args: unknown) =>
      JSON.parse(String(await list.invoke({} as never, JSON.stringify(args))));
    const first = await invoke({ view: "groups", limit: 1 });
    expect(first.groups[0]).toMatchObject({ group: "billing", count: 2 });
    expect(first.nextCursor).toBe("billing");
    expect(JSON.stringify(first)).not.toContain("parameters");
    const second = await invoke({ view: "groups", limit: 1, cursor: first.nextCursor });
    expect(second.groups[0].group).toBe("notes");
    expect(second.nextCursor).toBeNull();
    expect((await invoke({ group: "billing" })).tools.map((t: { name: string }) => t.name)).toEqual(
      ["mcp_a__read", "mcp_b__write"],
    );
    expect((await invoke({ group: "absent" })).tools).toEqual([]);
    runtime.refresh([c]);
    expect((await invoke({ view: "groups", cursor: first.nextCursor })).error).toBe(
      "invalid_cursor",
    );
    expect((await invoke({ group: "billing" })).tools).toEqual([]);
    expect(first.groups[0].count).toBe(2);
  });
});

class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(private outputs: ModelResponse["output"][]) {}
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return {
      usage: new Usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      output: this.outputs[this.requests.length - 1]!,
    };
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push({
      ...request,
      input: structuredClone(request.input),
      tools: structuredClone(request.tools),
    });
    const output = this.outputs[this.requests.length - 1]!;
    yield {
      type: "response_done",
      response: {
        id: `response-${this.requests.length}`,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output,
      },
    } as StreamEvent;
  }
}

function decisionRuntime(decision: ToolSelector) {
  return new LazyToolRuntime(
    "generic_dispatch",
    new Set(),
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    false,
    undefined,
    undefined,
    undefined,
    decision,
  );
}

describe("decision selection", () => {
  test("control descriptions and schemas do not vary with decision-model configuration", () => {
    const plain = new LazyToolRuntime("generic_dispatch", new Set());
    const configured = decisionRuntime(async () => []);
    const controls = (runtime: LazyToolRuntime) =>
      runtime.controlTools
        .filter((t) => t.type === "function")
        .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    expect(controls(configured)).toEqual(controls(plain));
  });
  test("a strong keyword match still goes to the selector, which can overrule it", async () => {
    let calls = 0;
    const runtime = decisionRuntime(async (input) => {
      calls++;
      return judge({ tasks__history: 0.9 })(input);
    });
    runtime.refresh([
      candidate("tasks__get", "Get task details"),
      candidate("tasks__history", "What changed on a task, including who changed its details"),
    ]);
    const result = await runtime.prepareSearch({ query: "get task details" });
    expect(calls).toBe(1);
    expect(result.tools?.map((t) => t.name)).toEqual(["tasks__history"]);
    // A clear choice shows no alternatives.
    expect(JSON.parse(result.output).suggestions).toBeUndefined();
  });
  test("the no-model default loads the strongest matches: a clear winner alone, close ones together", async () => {
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([
      candidate("tasks__get", "Get task"),
      candidate("tasks__read", "Read task"),
      candidate("tasks__archive", "Archive task"),
      candidate("tasks__list", "List tasks"),
      candidate("projects__get", "Get project"),
    ]);
    expect((await runtime.prepareSearch({ query: "get task" })).tools?.map((t) => t.name)).toEqual([
      "tasks__get",
    ]);
    // Keyword rank cannot tell close matches apart, so the strongest three
    // load together and the rest stay visible as suggestions.
    const tie = await runtime.prepareSearch({ query: "task" });
    expect(tie.tools).toHaveLength(3);
    const output = JSON.parse(tie.output);
    expect(output.schemasLoaded).toBe(true);
    expect(output.tools[0].name).toBe("tasks__get");
    expect(output.suggestions.map((t: { name: string }) => t.name)).toContain("tasks__list");
    expect(output.tools.map((t: { name: string }) => t.name)).not.toContain("projects__get");
    // Every request of a multi-request search gets its own strongest matches.
    expect(
      (await runtime.prepareSearch({ query: "archive a task; get a project" })).tools?.map(
        (t) => t.name,
      ),
    ).toEqual(["tasks__archive", "projects__get"]);
  });
  test("one search loads a workflow's sibling tools, but not another account's copy of a tool", () => {
    const sessions = [
      candidate(
        "workspace__session_create",
        "Spawn a new agent session (a worker) for a concrete, bounded subtask that can run independently.",
      ),
      candidate(
        "workspace__session_queue_message",
        "Send a message to another session or agent: send messages to a worker you spawned, your parent or a peer session. To continue related work, queue a follow-up to a worker you already spawned instead of spawning a new one.",
      ),
      candidate(
        "workspace__session_message_status",
        "Follow the exact update ID returned by session_queue_message. Returns delivery state and the consuming turn.",
      ),
      candidate("workspace__sessions_list", "Discover sessions in this workspace."),
      candidate("calendar__create_event", "Create a calendar event."),
    ];
    const index = new ToolSearchIndex(sessions);
    const loaded = names(
      index.strongestMatches(
        "Create a separate worker session, then queue a follow-up message to that same session",
        3,
      ),
    );
    expect(loaded).toContain("workspace__session_create");
    expect(loaded).toContain("workspace__session_queue_message");
    expect(loaded).not.toContain("calendar__create_event");
    const accounts = new ToolSearchIndex([
      candidate("mail_home__search_messages", "Search email messages in the mailbox."),
      candidate("mail_work__search_messages", "Search email messages in the mailbox."),
      candidate("mail_home__read_message", "Read one email message from the mailbox."),
    ]);
    expect(
      names(accounts.strongestMatches("search and read email messages in the mailbox", 3)),
    ).toEqual(["mail_home__read_message", "mail_home__search_messages"]);
  });
  test("a close match from another integration is a rival reading, not a sibling", () => {
    const index = new ToolSearchIndex([
      candidate("workspace__sessions_list", "List sessions (chats) in this workspace."),
      candidate("workspace__session_get", "Get one session (chat) in this workspace."),
      candidate("messenger__list_chats", "List my chats and their sessions in the messenger."),
    ]);
    // The messenger tool scores almost as high and covers the request, but it
    // is another reading of "my chats": it stays a named candidate.
    expect(names(index.strongestMatches("list my chats and sessions", 3))).toEqual([
      "workspace__sessions_list",
    ]);
  });
  test("a request its best match does not fully cover loads only that match", () => {
    const index = new ToolSearchIndex([
      candidate("vault__secret_search", "Search saved secrets and logins by name."),
      candidate("vault__secret_save", "Save a secret login."),
      candidate("reports__run_report", "Run a basic report."),
      candidate("lists__update_entry", "Update an entry in a list."),
      candidate("issues__user_reports", "Get the user reports of an issue."),
    ]);
    // The agent set off a remark with a semicolon; it is its own request, but
    // a vague one, so it does not bring a batch of tools.
    const loaded = names(
      index.strongestMatches(
        "search saved logins for the console; report whether an entry exists",
        3,
      ),
    );
    expect(loaded[0]).toBe("vault__secret_search");
    expect(loaded).toHaveLength(2);
  });
  test("a notification ranks a tool that notifies", () => {
    const index = new ToolSearchIndex([
      candidate("workspace__notify_user", "Notify the person in their inbox and on their phone."),
      candidate("mail__send_email", "Send an email message."),
    ]);
    expect(names(index.rank("phone notification for the person", 1))).toEqual([
      "workspace__notify_user",
    ]);
    expect(names(index.rank("the person was notified", 1))).toEqual(["workspace__notify_user"]);
    // Sending a notification is the tool's own operation, so a messaging
    // tool's "send" does not outrank it.
    const messaging = new ToolSearchIndex([
      candidate("workspace__notify_user", "Notify the person in their inbox and on their phone."),
      candidate(
        "messenger__send_message",
        "Send a message as the person to one of their chats, on the chat's network.",
      ),
      candidate("mail__send_email", "Send an email message."),
      candidate("chat__post_message", "Post a message in a channel."),
      candidate("sms__send_text", "Send a text message to a phone number."),
      candidate("mail__read_message", "Read one email message."),
    ]);
    expect(names(messaging.rank("send the user a notification message", 1))).toEqual([
      "workspace__notify_user",
    ]);
  });
  test("selects only authorized candidates, returns a compact receipt and freezes selected schemas", async () => {
    let calls = 0;
    const runtime = decisionRuntime(async (input) => {
      calls++;
      expect(input.candidates).toHaveLength(2);
      expect(JSON.stringify(input.candidates)).not.toContain('"parameters"');
      return judge({ tasks__get: 0.9 })(input);
    });
    runtime.refresh([candidate("tasks__get", "Get task"), candidate("tasks__list", "List tasks")]);
    const selected = await runtime.prepareSearch({ query: "task" });
    expect(calls).toBe(1);
    expect(JSON.parse(selected.output)).toMatchObject({
      schemasLoaded: true,
      tools: [{ name: "tasks__get" }],
    });
    expect(selected.tools?.map((t) => t.name)).toEqual(["tasks__get"]);
    const original = JSON.stringify(selected);
    runtime.refresh([]);
    expect(JSON.stringify(selected)).toBe(original);
  });
  test("exact names bypass inference; unavailable or invalid decisions fall back to keywords", async () => {
    let calls = 0;
    const runtime = decisionRuntime(async () => {
      calls++;
      throw new Error("provider secret diagnostic");
    });
    runtime.refresh([candidate("tasks__get", "Get task"), candidate("tasks__read", "Read task")]);
    expect((await runtime.prepareSearch({ query: "", names: ["tasks__get"] })).tools).toHaveLength(
      1,
    );
    expect(
      (await runtime.prepareSearch({ query: "tasks__read tasks.get" })).tools?.map((t) => t.name),
    ).toEqual(["tasks__read", "tasks__get"]);
    expect(calls).toBe(0);
    const fallback = await runtime.prepareSearch({ query: "task" });
    expect(calls).toBe(1);
    expect(JSON.parse(fallback.output)).toMatchObject({
      schemasLoaded: true,
      fallback: "decision_model_unavailable",
    });
    expect(fallback.tools).toHaveLength(2);
    expect(fallback.output).not.toContain("secret");
    // Unknown names, missing candidates, out-of-range or duplicate judgments
    // are all invalid: nothing the selector named is trusted.
    for (const answer of [
      [{ name: "not_authorized", probability: 1 }],
      [{ name: "tasks__get", probability: 0.9 }],
      [
        { name: "tasks__get", probability: 1.5 },
        { name: "tasks__read", probability: 0 },
      ],
      [
        { name: "tasks__get", probability: 0.9 },
        { name: "tasks__get", probability: 0.9 },
      ],
      ["tasks__get", "tasks__read"],
    ]) {
      const invalid = decisionRuntime(async () => answer as never);
      invalid.refresh([candidate("tasks__get", "Get task"), candidate("tasks__read", "Read task")]);
      const result = await invalid.prepareSearch({ query: "task" });
      expect(JSON.parse(result.output).fallback).toBe("decision_model_unavailable");
      expect(result.output).not.toContain("not_authorized");
    }
  });
  test("an unavailable selector retains the usable best-match-first fallback", async () => {
    let calls = 0;
    const runtime = decisionRuntime(async () => {
      calls++;
      throw new Error("private provider diagnostic");
    });
    runtime.refresh([
      candidate("tasks__get", "Get task"),
      candidate("tasks__get_details", "Get task"),
    ]);
    const result = await runtime.prepareSearch({ query: "get task" });
    expect(calls).toBe(1);
    expect(result.tools?.map((t) => t.name)).toEqual(["tasks__get", "tasks__get_details"]);
    expect(JSON.parse(result.output)).toMatchObject({
      fallback: "decision_model_unavailable",
      schemasLoaded: true,
    });
    expect(result.output).not.toContain("private");
  });
  test("a selector that does not answer by the deadline falls back; the turn's cancellation still wins", async () => {
    const policy = TOOL_SELECTION_POLICY as { deadlineMs: number };
    const original = policy.deadlineMs;
    policy.deadlineMs = 20;
    try {
      const hanging = decisionRuntime(
        (input) =>
          new Promise((_, reject) =>
            input.signal?.addEventListener("abort", () => reject(input.signal!.reason)),
          ),
      );
      hanging.refresh([
        candidate("tasks__get", "Get task"),
        candidate("tasks__get_details", "Get task"),
      ]);
      const result = await hanging.prepareSearch({ query: "get task" });
      expect(result.tools?.map((t) => t.name)).toEqual(["tasks__get", "tasks__get_details"]);
      expect(JSON.parse(result.output).fallback).toBe("decision_model_unavailable");
      const turn = new AbortController();
      const cancelled = hanging.prepareSearch({ query: "get task" }, turn.signal);
      turn.abort(new Error("turn cancelled"));
      await expect(cancelled).rejects.toThrow("turn cancelled");
    } finally {
      policy.deadlineMs = original;
    }
  });
  test("revocation during inference cannot disclose the old tool; cancellation is not a fallback", async () => {
    const runtime = decisionRuntime(async (input) => {
      runtime.refresh([]);
      return judge({ tasks__get: 0.9 })(input);
    });
    runtime.refresh([candidate("tasks__get", "Get task"), candidate("tasks__read", "Read task")]);
    const revoked = await runtime.prepareSearch({ query: "task" });
    expect(revoked.tools).toEqual([]);
    expect(JSON.parse(revoked.output).schemasLoaded).toBe(false);
    const controller = new AbortController();
    const cancelled = decisionRuntime(async () => {
      controller.abort();
      throw new Error("stopped");
    });
    cancelled.refresh([candidate("tasks__get", "Get task"), candidate("tasks__read", "Read task")]);
    await expect(cancelled.prepareSearch({ query: "task" }, controller.signal)).rejects.toThrow();
  });
  test("typed selection keeps candidate context unchanged across queries", () => {
    const candidates = [{ name: "tasks__get", description: "Get task", inputFields: ["id"] }];
    const first = toolSelectionRequest({ query: "first", candidates });
    const second = toolSelectionRequest({ query: "second", candidates });
    expect(first.input.candidates).toEqual(second.input.candidates);
    expect(first.questions).toEqual(second.questions);
  });
  test("judgments load what clears the threshold, else the most probable, and say when unsure", () => {
    const j = (...ps: number[]) => ps.map((probability, i) => ({ name: `t${i}`, probability }));
    // Clear: one above the threshold and nothing close behind.
    expect(selectFromJudgments(j(0.1, 0.92, 0.05))).toEqual({
      load: ["t1"],
      rest: ["t0", "t2"],
      clear: true,
    });
    // Nothing above the threshold: the most probable still loads, unsure.
    expect(selectFromJudgments(j(0.2, 0.4, 0.3))).toMatchObject({
      load: ["t1"],
      clear: false,
    });
    // A close runner-up makes a confident pick unsure.
    expect(selectFromJudgments(j(0.9, 0.3))).toMatchObject({
      load: ["t0"],
      clear: false,
    });
    // Several needs load every tool judged needed; the search's limit is not a cap.
    expect(selectFromJudgments(j(0.9, 0.8, 0.7, 0.6, 0.55, 0.3)).load).toEqual([
      "t0",
      "t1",
      "t2",
      "t3",
      "t4",
    ]);
    // Ties keep candidate (ranking) order.
    expect(selectFromJudgments(j(0.1, 0.1)).load).toEqual(["t0"]);
    // A model's own threshold replaces the default for what loads.
    expect(selectFromJudgments(j(0.9, 0.8, 0.6, 0.1)).load).toEqual(["t0", "t1", "t2"]);
    expect(selectFromJudgments(j(0.9, 0.8, 0.6, 0.1), 0.7).load).toEqual(["t0", "t1"]);
    expect(selectFromJudgments(j(0.6, 0.1), 0.7)).toMatchObject({ load: ["t0"], clear: false });
  });
  test("a selector's load threshold decides what a search loads", async () => {
    const tools = [
      candidate("tasks__get", "Get task details"),
      candidate("tasks__history", "What changed on a task"),
      candidate("tasks__list", "List tasks"),
    ];
    const table = { tasks__get: 0.9, tasks__history: 0.6, tasks__list: 0.05 };
    const loaded = async (selector: ToolSelector) => {
      const runtime = decisionRuntime(selector);
      runtime.refresh(tools);
      return (await runtime.prepareSearch({ query: "get task details" })).tools?.map((t) => t.name);
    };
    expect(await loaded(judge(table))).toEqual(["tasks__get", "tasks__history"]);
    expect(await loaded(Object.assign(judge(table), { loadThreshold: 0.7 }))).toEqual([
      "tasks__get",
    ]);
  });
  test("a candidate the model declined to judge is shown first, never silently dropped", () => {
    const judgments = [
      { name: "a", probability: 0.92 },
      { name: "b", probability: 0, answered: false as const },
      { name: "c", probability: 0.05 },
    ];
    expect(selectFromJudgments(judgments)).toEqual({ load: ["a"], rest: ["b", "c"], clear: false });
    // With nothing judged above the threshold, a judged candidate loads first.
    expect(selectFromJudgments([judgments[1]!, judgments[2]!]).load).toEqual(["c"]);
  });
  test("one declined candidate keeps the other judgments; declining all fails", async () => {
    const answering = (answers: Record<string, unknown>) =>
      createToolSelector(
        createHttpDecisionModel({
          provider: "openrouter",
          model: "test",
          apiKey: "test-only",
          fetch: (async () => Response.json({ answers, usage: {} })) as typeof fetch,
        }),
      );
    const candidates = ["tasks__get", "tasks__list"].map((name) => ({
      name,
      description: name,
      inputFields: [],
    }));
    expect(
      await answering({ 0: { type: "noul", noul: 0.9 }, 1: { type: "refusal" } })({
        query: "get task",
        candidates,
      }),
    ).toEqual([
      { name: "tasks__get", probability: 0.9 },
      { name: "tasks__list", probability: 0, answered: false },
    ]);
    await expect(
      answering({ 0: { type: "refusal" }, 1: { type: "refusal" } })({
        query: "get task",
        candidates,
      }),
    ).rejects.toThrow();
    // An incomplete answer set is still invalid.
    await expect(
      answering({ 0: { type: "noul", noul: 0.9 } })({ query: "get task", candidates }),
    ).rejects.toThrow();
  });
  test("a provider blip gets one quick retry; a refusal or a second failure does not", async () => {
    const candidates = ["tasks__get", "tasks__list"].map((name) => ({
      name,
      description: name,
      inputFields: [],
    }));
    const answers = { 0: { type: "noul", noul: 0.9 }, 1: { type: "noul", noul: 0.1 } };
    const replying = (...statuses: number[]) => {
      let calls = 0;
      const select = createToolSelector(
        createHttpDecisionModel({
          provider: "openrouter",
          model: "test",
          apiKey: "test-only",
          fetch: (async () => {
            const status = statuses[calls++] ?? 200;
            return status === 200
              ? Response.json({ answers, usage: {} })
              : new Response("busy", { status });
          }) as typeof fetch,
        }),
      );
      return { select, calls: () => calls };
    };

    for (const status of [429, 503]) {
      const blip = replying(status);
      expect(await blip.select({ query: "get task", candidates })).toEqual([
        { name: "tasks__get", probability: 0.9 },
        { name: "tasks__list", probability: 0.1 },
      ]);
      expect(blip.calls()).toBe(2);
    }

    const refused = replying(403);
    await expect(refused.select({ query: "get task", candidates })).rejects.toThrow("HTTP 403");
    expect(refused.calls()).toBe(1);

    const down = replying(429, 429);
    await expect(down.select({ query: "get task", candidates })).rejects.toThrow("HTTP 429");
    expect(down.calls()).toBe(2);

    // Cancellation during the pause ends the search instead of retrying.
    const cancelled = replying(429);
    const controller = new AbortController();
    const search = cancelled.select({ query: "get task", candidates, signal: controller.signal });
    controller.abort();
    await expect(search).rejects.toThrow();
    expect(cancelled.calls()).toBe(1);
  });
  test("an unsure selector loads its best guess and shows the next candidates", async () => {
    const runtime = decisionRuntime(
      judge({
        reports__activity: 0.45,
        events__list: 0.4,
        projects__history: 0.3,
      }),
    );
    runtime.refresh([
      candidate("events__list", "List events on a project"),
      candidate("reports__activity", "Activity feed across all projects"),
      candidate("projects__history", "Change history of one project"),
      candidate("users__get", "Get a user"),
    ]);
    const result = await runtime.prepareSearch({
      query: "what happened across projects this week",
    });
    expect(result.tools?.map((t) => t.name)).toEqual(["reports__activity"]);
    const output = JSON.parse(result.output);
    expect(output.suggestions.map((s: { name: string }) => s.name)).toEqual([
      "events__list",
      "projects__history",
    ]);
  });
  test("a repeated search tells the selector what loaded and shows only unseen alternatives", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(
      judge({ a__events: 0.4, b__events: 0.3, c__events: 0.2 }, seen),
    );
    runtime.refresh([
      candidate("a__events", "List events"),
      candidate("b__events", "List events"),
      candidate("c__events", "List events"),
    ]);
    const first = await runtime.prepareSearch({ query: "events" });
    expect(first.tools?.map((t) => t.name)).toEqual(["a__events"]);
    expect(seen[0]!.loadedEarlier).toBeUndefined();
    const second = await runtime.prepareSearch({ query: "list the events" });
    expect(seen[1]!.loadedEarlier).toEqual(["a__events"]);
    // b__events and c__events were already shown, so nothing new to suggest.
    expect(JSON.parse(second.output).suggestions).toBeUndefined();
    // The selector context for the first search carried no memory field at all.
    expect(toolSelectionRequest(seen[0]!).input).not.toHaveProperty("loadedEarlier");
    expect(toolSelectionRequest(seen[1]!).input).toHaveProperty("loadedEarlier", ["a__events"]);
  });
  describe("a streamed client search", () => {
    const nativeDecisionRuntime = (decision: ToolSelector) => {
      const runtime = new LazyToolRuntime(
        "codex_native",
        new Set(),
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        decision,
      );
      runtime.refresh([
        candidate("a__events", "List events"),
        candidate("b__events", "List events"),
      ]);
      return runtime;
    };
    const rawSearch = {
      id: "tsc_1",
      type: "tool_search_call",
      status: "completed",
      arguments: { query: "events" },
      call_id: "search-1",
      execution: "client",
    };
    // The SDK's converted form of the same call in the terminal response.
    const convertedSearch = {
      type: "tool_search_call",
      id: "tsc_1",
      status: "completed",
      arguments: { query: "events" },
      providerData: { call_id: "search-1", execution: "client" },
    };
    const request = {
      input: [{ role: "user", content: "show events" }],
      tools: [],
      handoffs: [],
      modelSettings: {},
      outputType: "text",
      tracing: false,
    } as unknown as ModelRequest;

    test("is decided while the provider is still finishing the response", async () => {
      const seen: ToolDecisionInput[] = [];
      const runtime = nativeDecisionRuntime(judge({ a__events: 0.9 }, seen));
      let decidedBeforeTerminal = false;
      const inner = {
        async getResponse(): Promise<ModelResponse> {
          throw new Error("streaming only");
        },
        async *getStreamedResponse(): AsyncIterable<StreamEvent> {
          yield {
            type: "model",
            event: { type: "response.output_item.done", output_index: 0, item: rawSearch },
          } as StreamEvent;
          // The provider's terminal event follows well after the call is done.
          for (let i = 0; i < 50 && seen.length === 0; i++) await Bun.sleep(2);
          decidedBeforeTerminal = seen.length === 1;
          yield {
            type: "response_done",
            response: {
              id: "resp_1",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              output: [convertedSearch],
            },
          } as StreamEvent;
        },
      } as unknown as Model;
      const events: StreamEvent[] = [];
      for await (const event of runtime.wrapModel(inner).getStreamedResponse(request))
        events.push(event);
      expect(decidedBeforeTerminal).toBe(true);
      // Decided once, and the call carries that decision.
      expect(seen).toHaveLength(1);
      const terminal = events.at(-1) as Extract<StreamEvent, { type: "response_done" }>;
      const marker = (terminal.response.output[0] as { providerData: Record<string, unknown> })
        .providerData["opengeni.lazy_search.v1"] as { tools?: { name: string }[] };
      expect(marker.tools?.map((t) => t.name)).toEqual(["a__events"]);
      // Recorded when accepted: a later search knows what this one loaded.
      await runtime.prepareSearch({ query: "list the events" });
      expect(seen[1]!.loadedEarlier).toEqual(["a__events"]);
    });

    test("a response that never completes leaves no record of its search", async () => {
      const seen: ToolDecisionInput[] = [];
      const runtime = nativeDecisionRuntime(judge({ a__events: 0.9 }, seen));
      const inner = {
        async getResponse(): Promise<ModelResponse> {
          throw new Error("streaming only");
        },
        async *getStreamedResponse(): AsyncIterable<StreamEvent> {
          yield {
            type: "model",
            event: { type: "response.output_item.done", output_index: 0, item: rawSearch },
          } as StreamEvent;
          for (let i = 0; i < 50 && seen.length === 0; i++) await Bun.sleep(2);
          throw new Error("stream reset");
        },
      } as unknown as Model;
      const consume = async () => {
        for await (const _event of runtime.wrapModel(inner).getStreamedResponse(request))
          void _event;
      };
      await expect(consume()).rejects.toThrow("stream reset");
      expect(seen).toHaveLength(1);
      await runtime.prepareSearch({ query: "list the events" });
      expect(seen[1]!.loadedEarlier).toBeUndefined();
    });
  });
  test("a query naming a tool and asking for more loads the named tool plus the selector's pick", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(judge({ mail__send: 0.9 }, seen));
    runtime.refresh([
      candidate("tasks__get", "Get task"),
      candidate("mail__send", "Send an email"),
      candidate("mail__draft", "Draft an email"),
    ]);
    const result = await runtime.prepareSearch({
      query: "tasks__get and send an email about it",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.candidates.map((c) => c.name)).toContain("tasks__get");
    expect(result.tools?.map((t) => t.name)).toEqual(["tasks__get", "mail__send"]);
  });
  test("a tool family followed by operations names one tool per operation", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(judge({}, seen));
    runtime.refresh([
      candidate("tickets__support_tickets_create", "Create a support ticket"),
      candidate("tickets__support_tickets_get", "Read a support ticket"),
      candidate("tickets__support_tickets_duplicate", "Copy a support ticket"),
      candidate("tickets__support_tickets_list", "List support tickets"),
    ]);
    const result = await runtime.prepareSearch({
      query: "+support_tickets create get duplicate",
    });
    expect(seen).toHaveLength(0);
    expect(result.tools?.map((t) => t.name)).toEqual([
      "tickets__support_tickets_create",
      "tickets__support_tickets_get",
      "tickets__support_tickets_duplicate",
    ]);
  });
  test("a family that only begins several tool names leaves the choice to the selector", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(judge({ reports__report_templates_list_builtin: 0.8 }, seen));
    runtime.refresh([
      candidate("reports__report_templates_list_team", "List a team's report templates"),
      candidate("reports__report_templates_list_builtin", "List built-in report templates"),
      candidate("reports__report_runs_list", "List report runs"),
      candidate("tasks__get", "Get task"),
    ]);
    const result = await runtime.prepareSearch({
      query: "+report_templates list kind finance",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.candidates.slice(0, 2).map((c) => c.name)).toEqual([
      "reports__report_templates_list_team",
      "reports__report_templates_list_builtin",
    ]);
    expect(result.tools?.map((t) => t.name)).toEqual(["reports__report_templates_list_builtin"]);
  });
  test("tools a candidate's description points to become candidates", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(judge({ dashboards__widgets: 0.9 }, seen));
    runtime.refresh([
      candidate(
        "events__list",
        "List events. For what happened this week across everything, use dashboards__widgets instead.",
      ),
      candidate("dashboards__widgets", "Read dashboard widgets"),
      candidate("users__get", "Get a user"),
    ]);
    const result = await runtime.prepareSearch({
      query: "events this week",
      limit: 1,
    });
    expect(seen[0]!.candidates.map((c) => c.name)).toContain("dashboards__widgets");
    expect(result.tools?.map((t) => t.name)).toEqual(["dashboards__widgets"]);
  });
  test("the selector reads long descriptions only up to the cap", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = decisionRuntime(judge({}, seen));
    runtime.refresh([candidate("tasks__get", `Get task. ${"x".repeat(2000)}`)]);
    await runtime.prepareSearch({ query: "get a task please" });
    expect(seen[0]!.candidates[0]!.description.length).toBe(TOOL_SELECTION_POLICY.descriptionChars);
  });
  test("the shared typed implementation records usage even for an invalid answer", async () => {
    let usageCalls = 0;
    const model = createHttpDecisionModel({
      provider: "openrouter",
      model: "test",
      apiKey: "test-only",
      fetch: (async () =>
        Response.json({
          answers: { 99: { type: "noul", noul: 0.9 } },
          usage: { input_tokens: 100 },
        })) as typeof fetch,
    });
    const choose = createToolSelector(model, {
      onUsage: async () => {
        usageCalls++;
      },
    });
    await expect(
      choose({
        query: "get task",
        candidates: [{ name: "tasks__get", description: "Get task", inputFields: [] }],
      }),
    ).rejects.toThrow();
    expect(usageCalls).toBe(1);
  });
});

test.each(
  (["codex_native", "openai_native", "generic_dispatch"] as const).flatMap((transport) => [
    { transport, decision: false },
    { transport, decision: true },
  ]),
)(
  "%j: one search then execute, no redundant inference, stable prefix",
  async ({ transport, decision }) => {
    let decisions = 0,
      executions = 0;
    const target = tool({
      name: "tasks__read",
      description: "Read a task",
      parameters: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
        additionalProperties: false,
      },
      strict: false,
      execute: () => {
        executions++;
        return "read";
      },
    }) as Tool;
    const agent = new Agent({
      name: "discovery",
      model: "scripted",
      tools: [target, candidate("tasks__get", "Read a task")],
    });
    const runtime = installLazyToolRuntime(
      agent,
      transport,
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      decision
        ? async (input) => {
            decisions++;
            return judge({ tasks__read: 0.9 })(input);
          }
        : undefined,
    );
    const model = new ScriptedModel([
      [searchCall(transport, "find", { query: decision ? "task" : "read task" })],
      [invokeCall(transport, "invoke", "tasks__read", { id: 7 })],
      [done],
    ]);
    const runner = new Runner({
      modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
    });
    const result = await runner.run(agent, "Read task 7", {
      stream: true,
      historyOwnership: "external",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
      callModelInputFilter: baseModelInputFilterForSettings(
        testSettings({ sandboxBackend: "none" }),
      ),
    });
    for await (const event of result.toStream()) void event;
    await result.completed;
    expect(decisions).toBe(decision ? 1 : 0);
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).toContain('"required"');
    if (transport !== "generic_dispatch") {
      const wire = responsesWire().wire(model.requests[1]!);
      expect(wire.tools?.some((t) => t.type === "tool_search" && t.execution === "client")).toBe(
        true,
      );
      expect(wire.tools?.some((t) => t.type === "function" && t.name === "tool_invoke")).toBe(
        false,
      );
      expect(wire.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "tool_search_output",
            tools: [expect.objectContaining({ type: "function", name: "tasks__read" })],
          }),
        ]),
      );
      expect(JSON.stringify(wire)).not.toContain("opengeni.lazy_search.v1");
    }
    for (let i = 1; i < model.requests.length; i++) {
      expect(model.requests[i]!.tools).toEqual(model.requests[0]!.tools);
      const previous = model.requests[i - 1]!.input as unknown[];
      expect((model.requests[i]!.input as unknown[]).slice(0, previous.length)).toEqual(previous);
    }
  },
);

test.each(["codex_native", "openai_native", "generic_dispatch"] as const)(
  "%s: ambiguous find, exact load and execute use the real SDK with stable prefixes",
  async (transport) => {
    let approvals = 0;
    let executions = 0;
    const target = tool({
      name: "tasks__read",
      description: "Read a task",
      parameters: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
        additionalProperties: false,
      },
      strict: false,
      needsApproval: () => {
        approvals++;
        return false;
      },
      execute: (args) => {
        executions++;
        expect((args as { id: number }).id).toBe(7);
        return "read";
      },
    }) as Tool;
    // The tie loads the three top-ranked guesses; the exact load then brings
    // the fourth, the tool the model actually wants.
    const agent = new Agent({
      name: "discovery",
      model: "scripted",
      tools: [
        candidate("tasks__get", "Read a task"),
        candidate("tasks__fetch", "Read a task"),
        candidate("tasks__show", "Read a task"),
        target,
      ],
    });
    const runtime = installLazyToolRuntime(agent, transport, new Set());
    const model = new ScriptedModel([
      [searchCall(transport, "find", { query: "task" })],
      [searchCall(transport, "load", { query: "", names: ["tasks__read"] })],
      [invokeCall(transport, "invoke", "tasks__read", { id: 7 })],
      [done],
    ]);
    const runner = new Runner({
      modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
    });
    const result = await runner.run(agent, "Read task 7", {
      stream: true,
      historyOwnership: "external",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
      callModelInputFilter: baseModelInputFilterForSettings(
        testSettings({ sandboxBackend: "none" }),
      ),
    });
    for await (const event of result.toStream()) void event;
    await result.completed;
    expect(result.finalOutput).toBe("done");
    expect(approvals).toBe(1);
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain('"required"');
    // The tie loads three guesses; on native routes the other tool follows the
    // result as a candidate, so the exact load is one call away.
    if (transport !== "generic_dispatch")
      expect(model.requests[1]!.input).toContainEqual({
        type: "message",
        role: "developer",
        content:
          'Close candidates this search did not load:\n- tasks__read: Read a task\nLoad one that fits with tool_search names:["<exact name>"] and query:"".',
      });
    expect(JSON.stringify(model.requests[2]!.input)).toContain('"required"');
    for (let i = 1; i < model.requests.length; i++) {
      expect(model.requests[i]!.tools).toEqual(model.requests[0]!.tools);
      const previous = model.requests[i - 1]!.input as unknown[];
      expect((model.requests[i]!.input as unknown[]).slice(0, previous.length)).toEqual(previous);
    }
  },
);

test.each(["codex_native", "openai_native"] as const)(
  "%s: legacy native history stays native and a previously loaded function remains callable",
  async (transport) => {
    let executions = 0;
    let approvals = 0;
    let selections = 0;
    const target = tool({
      name: "tasks__read",
      description: "Current task reader",
      parameters: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
        additionalProperties: false,
      },
      strict: false,
      needsApproval: () => {
        approvals++;
        return false;
      },
      execute: () => {
        executions++;
        return "read";
      },
    }) as Tool;
    const agent = new Agent({ name: "legacy-native", model: "scripted", tools: [target] });
    const runtime = installLazyToolRuntime(
      agent,
      transport,
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      async () => {
        selections++;
        return [];
      },
    );
    const historical = [
      { type: "message", role: "user", content: "Find a task reader" },
      searchCall(transport, "old-search", { query: "read task" }),
      {
        type: "tool_search_output",
        call_id: "old-search",
        execution: "client",
        status: "completed",
        tools: [
          {
            type: "function",
            name: "tasks__read",
            description: "Old task reader",
            parameters: {
              type: "object",
              properties: { id: { type: "integer" } },
              required: ["id"],
              additionalProperties: false,
            },
            strict: false,
          },
        ],
      },
      done,
      { type: "message", role: "user", content: "Read task 7 with the tool already loaded" },
    ];
    const model = new ScriptedModel([[call("read-again", "tasks__read", { id: 7 })], [done]]);
    const runner = new Runner({
      modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
    });
    const result = await runner.run(agent, historical as never, {
      stream: true,
      historyOwnership: "external",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    });
    for await (const event of result.toStream()) void event;
    await result.completed;
    expect(executions).toBe(1);
    expect(approvals).toBe(1);
    expect(selections).toBe(0);
    expect(model.requests[0]!.tools).toEqual(model.requests[1]!.tools);
    expect(
      model.requests[0]!.tools.some(
        (t) => t.type === "hosted_tool" && t.providerData?.type === "tool_search",
      ),
    ).toBe(true);
    expect(model.requests[0]!.tools.some((t) => t.name === "tool_invoke")).toBe(false);
    expect((model.requests[0]!.input as unknown[]).slice(0, historical.length)).toEqual(historical);
    expect((model.requests[1]!.input as unknown[]).slice(0, historical.length)).toEqual(historical);
    expect(JSON.stringify(model.requests)).not.toContain("opengeni.lazy_search.v1");
    const serializer = responsesWire();
    const first = serializer.wire(model.requests[0]!);
    const second = serializer.wire(model.requests[1]!);
    expect(first.tools).toEqual(second.tools);
    expect(first.tools?.some((t) => t.type === "tool_search" && t.execution === "client")).toBe(
      true,
    );
    const initialInput = first.input as unknown[];
    expect((second.input as unknown[]).slice(0, initialInput.length)).toEqual(initialInput);
    expect(JSON.stringify(first.input)).toContain("Old task reader");
    expect(JSON.stringify(first.input)).not.toContain("Current task reader");
  },
);

test("native routes never reinterpret an application function named tool_invoke as the generic router", async () => {
  let invoked = 0;
  const owned = tool({
    name: "tool_invoke",
    description: "Application-owned function",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, arguments: { type: "object" } },
      additionalProperties: false,
    },
    strict: false,
    execute: () => {
      invoked++;
      return "owned";
    },
  }) as Tool;
  const agent = new Agent({
    name: "native-owned-name",
    model: "scripted",
    tools: [owned, candidate("tasks__read", "Read task")],
  });
  const runtime = installLazyToolRuntime(agent, "openai_native", new Set());
  const model = new ScriptedModel([
    [call("owned", "tool_invoke", { name: "tasks__read", arguments: {} })],
    [done],
  ]);
  const result = await new Runner({
    modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
  }).run(agent, "Use application function", {
    stream: true,
    historyOwnership: "external",
    resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
  });
  for await (const event of result.toStream()) void event;
  await result.completed;
  expect(invoked).toBe(1);
});

describe("searches that name an integration the person can connect", () => {
  const CATALOG = "opengeni__capability_catalog_search";
  const CARD = "opengeni__capability_authorization_request";
  const GMAIL = { capabilityId: "api:gmail", name: "Gmail" };
  const CALENDAR = { capabilityId: "api:google-calendar", name: "Google Calendar" };
  // A catalog search ranks loosely (descriptions, spelling): only a whole
  // integration name the query actually contains may be named.
  const CATALOG_ENTRIES = [
    { ...GMAIL, words: ["gmail", "email", "inbox"] },
    { ...CALENDAR, words: ["calendar", "google", "meeting"] },
    { capabilityId: "registry:read-ai", name: "Read AI", words: ["read", "meeting", "summary"] },
    { capabilityId: "api:outlook-mail", name: "Outlook Mail", words: ["outlook", "inbox"] },
  ];
  const fakeLookup = () => {
    const queries: string[] = [];
    const lookup = async (query: string) => {
      queries.push(query);
      const words = query.toLowerCase().split(/\W+/);
      return CATALOG_ENTRIES.filter((entry) => entry.words.some((w) => words.includes(w))).map(
        ({ capabilityId, name }) => ({ capabilityId, name }),
      );
    };
    return { queries, lookup };
  };
  const pool = (withSetup = true) => [
    candidate(
      "opengeni__inbox_tidy",
      "See and look after the inbox of the person this session works for. Lists the open items you may manage.",
    ),
    candidate(
      "opengeni__knowledge_search",
      "Find Knowledge by subject or entity name. Omit scope to search all authorized scopes.",
    ),
    candidate(
      "opengeni__scheduled_tasks_create",
      "Schedule a message in this chat by supplying name, schedule and prompt.",
    ),
    candidate(
      "opengeni__notify_user",
      "Notify the person who owns this session: it goes to their inbox and, when new, to their phone.",
    ),
    ...(withSetup
      ? [
          candidate(
            CATALOG,
            "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing. Search by integration name or task outcome.",
          ),
          candidate(
            CARD,
            "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search with setup.nextAction.",
          ),
        ]
      : []),
  ];
  const runtimeWith = (
    transport: "generic_dispatch" | "openai_native" | "codex_native",
    lookup?: ConnectableIntegrationLookup,
    decision?: ToolSelector,
    withSetup = true,
  ) => {
    const runtime = new LazyToolRuntime(
      transport,
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      decision,
      undefined,
      lookup,
    );
    runtime.refresh(pool(withSetup));
    return runtime;
  };
  const loaded = (result: { tools?: { name?: unknown }[] }) =>
    result.tools?.map((t) => t.name) ?? [];
  const GMAIL_NOTICE =
    'Not connected yet: Gmail (capabilityId "api:gmail"). If the task needs it, call capability_authorization_request with that capabilityId and a short rationale to show the person its Connect card. No card is shown until you do.';

  test("names only whole integration names the query contains", () => {
    const matches = CATALOG_ENTRIES.map(({ capabilityId, name }) => ({ capabilityId, name }));
    expect(connectableIntegrationsNamedIn("check my gmail this week", matches)).toEqual([GMAIL]);
    expect(
      connectableIntegrationsNamedIn("Gmail and google-calendar, then GMAIL again", [
        ...matches,
        GMAIL,
      ]),
    ).toEqual([GMAIL, CALENDAR]);
    expect(connectableIntegrationsNamedIn("read my outlook inbox", matches)).toEqual([]);
    expect(connectableIntegrationsNamedIn("read the meeting summary", matches)).toEqual([]);
    expect(
      connectableIntegrationsNamedIn(
        "a b c d",
        ["a", "b", "c", "d"].map((name) => ({ capabilityId: name, name })),
      ),
    ).toHaveLength(3);
    expect(connectableIntegrationNotice([GMAIL])).toBe(GMAIL_NOTICE);
  });

  test("reads catalog matches whose next step is a Connect card, spelling-approximate ones too", () => {
    const text = JSON.stringify({
      query: "gmail",
      matches: [
        {
          ...GMAIL,
          approximate: false,
          setup: {
            status: "authorization_required",
            nextAction: { toolName: "capability_authorization_request", capabilityId: "api:gmail" },
          },
        },
        { capabilityId: "api:slack", name: "Slack", setup: { status: "ready", nextAction: null } },
        {
          capabilityId: "registry:gmall",
          name: "Gmall",
          approximate: true,
          setup: { nextAction: { toolName: "capability_authorization_request" } },
        },
        // A setup the catalog reports unavailable never yields a card.
        {
          capabilityId: "registry:calendar",
          name: "Google Calendar",
          setup: {
            status: "unavailable",
            nextAction: { toolName: "capability_authorization_request" },
          },
        },
      ],
    });
    const content = [{ type: "text", text }];
    const gmall = { capabilityId: "registry:gmall", name: "Gmall" };
    expect(connectableIntegrationsFromCatalogResult({ content })).toEqual([GMAIL, gmall]);
    expect(connectableIntegrationsFromCatalogResult(content)).toEqual([GMAIL, gmall]);
    // Whether the query names one is decided by its spelling, not the catalog's.
    expect(
      connectableIntegrationsNamedIn(
        "check my gmail",
        connectableIntegrationsFromCatalogResult(content),
      ),
    ).toEqual([GMAIL]);
    expect(connectableIntegrationsFromCatalogResult({ content, isError: true })).toEqual([]);
    expect(
      connectableIntegrationsFromCatalogResult({ content: [{ type: "text", text: "no" }] }),
    ).toEqual([]);
  });

  test("the catalog lookup calls the harness catalog search with a bounded query", async () => {
    const calls: { name: string; args: unknown; signal?: AbortSignal }[] = [];
    const lookup = catalogConnectableIntegrationLookup({
      callTool: async () => {
        throw new Error("callToolResult is preferred");
      },
      callToolResult: async (name, args, _meta, options) => {
        calls.push({ name, args, ...(options?.signal ? { signal: options.signal } : {}) });
        return { content: [{ type: "text", text: JSON.stringify({ matches: [] }) }] };
      },
    });
    expect(await lookup("x".repeat(600))).toEqual([]);
    expect(calls[0]!.name).toBe(CATALOG);
    expect(calls[0]!.args).toEqual({ query: "x".repeat(500), limit: 5 });
    expect(calls[0]!.signal).toBeDefined();
  });

  for (const transport of ["generic_dispatch", "openai_native", "codex_native"] as const) {
    test(`${transport}: a connector omitted from this chat is not reported as disconnected`, async () => {
      const lookup = catalogConnectableIntegrationLookup({
        callTool: async () => [
          {
            type: "text",
            text: JSON.stringify({
              matches: [
                {
                  capabilityId: "mcp:slack",
                  name: "Slack",
                  setup: {
                    status: "unavailable",
                    action: null,
                    nextAction: null,
                    detail:
                      "This integration is enabled, but this chat's tool selection leaves it out.",
                  },
                },
              ],
            }),
          },
        ],
      });
      const result = await runtimeWith(transport, lookup).prepareSearch({
        query: "Search Slack discussions",
      });
      expect(JSON.parse(result.output).notConnected).toBeUndefined();
      expect(result.notice ?? "").not.toContain("Not connected");
      expect(loaded(result)).not.toContain(CARD);
    });

    test(`${transport}: a search naming an unconnected integration loads the card tool and names it`, async () => {
      const { queries, lookup } = fakeLookup();
      const result = await runtimeWith(transport, lookup).prepareSearch({
        query: "check my gmail and tell me if anything important came this week",
      });
      expect(queries).toHaveLength(1);
      expect(loaded(result)).toContain(CARD);
      expect(loaded(result)).not.toContain(CATALOG);
      expect(loaded(result).at(-1)).toBe(CARD);
      const output = JSON.parse(result.output);
      expect(output.notConnected).toBe(GMAIL_NOTICE);
      expect(output.tools.map((t: { name: string }) => t.name)).toEqual(loaded(result));
      // Native results cannot carry text: the notice rides on the marker.
      expect(result.notice).toBe(transport === "generic_dispatch" ? undefined : GMAIL_NOTICE);
    });

    test(`${transport}: installed-tool searches that name no integration change nothing`, async () => {
      const { queries, lookup } = fakeLookup();
      for (const args of [
        { query: "create a scheduled message in this chat" },
        { query: "notify the person on their phone" },
        { query: "Search workspace Knowledge by subject" },
        { query: "inbox_tidy gmail" },
        { query: "", names: ["opengeni__knowledge_search"] },
      ]) {
        const withLookup = await runtimeWith(transport, lookup).prepareSearch(args);
        const without = await runtimeWith(transport).prepareSearch(args);
        expect(withLookup).toEqual(without);
      }
      // Strong first-party matches belong to no integration, so a query that
      // could name an uninstalled one (a capitalised word mid-sentence) is
      // still looked up. One made of the installed tools' own lower-case
      // words, or that names a tool or loads names, never is.
      expect(queries).toEqual(["Search workspace Knowledge by subject"]);
    });

    test(`${transport}: unnamed matches, lookup failures and chats without setup tools change nothing`, async () => {
      const { queries, lookup } = fakeLookup();
      // Both look up ("read my outlook inbox" strongly matches only a
      // first-party tool) and name nothing.
      for (const query of ["read the meeting summary", "read my outlook inbox"]) {
        expect(await runtimeWith(transport, lookup).prepareSearch({ query })).toEqual(
          await runtimeWith(transport).prepareSearch({ query }),
        );
      }
      expect(queries).toEqual(["read the meeting summary", "read my outlook inbox"]);
      const failing = async () => {
        throw new Error("catalog offline");
      };
      const query = "check my gmail";
      expect(await runtimeWith(transport, failing).prepareSearch({ query })).toEqual(
        await runtimeWith(transport).prepareSearch({ query }),
      );
      const none = fakeLookup();
      expect(
        await runtimeWith(transport, none.lookup, undefined, false).prepareSearch({ query }),
      ).toEqual(await runtimeWith(transport, undefined, undefined, false).prepareSearch({ query }));
      expect(none.queries).toEqual([]);
    });

    test(`${transport}: cancellation during the lookup belongs to the turn`, async () => {
      const controller = new AbortController();
      const lookup = async () => {
        controller.abort();
        throw new Error("aborted");
      };
      await expect(
        runtimeWith(transport, lookup).prepareSearch(
          { query: "check my gmail" },
          controller.signal,
        ),
      ).rejects.toThrow();
    });

    test(`${transport}: either setup tool brings the other`, async () => {
      const runtime = runtimeWith(transport, fakeLookup().lookup);
      expect(
        loaded(await runtime.prepareSearch({ query: "", names: [CATALOG], limit: 1 })),
      ).toEqual([CATALOG, CARD]);
      expect(loaded(await runtime.prepareSearch({ query: "", names: [CARD] }))).toEqual([
        CARD,
        CATALOG,
      ]);
      expect(
        loaded(await runtime.prepareSearch({ query: "capability_catalog_search gmail", limit: 1 })),
      ).toEqual([CATALOG, CARD]);
    });
  }

  test("one-word names the ranker reads as operations never name an integration", async () => {
    const verbs = [
      { capabilityId: "registry:send", name: "Send" },
      { capabilityId: "registry:make", name: "Make" },
      { capabilityId: "registry:tool", name: "Tool" },
    ];
    for (const query of [
      "send message to another session",
      "send message to another session; read session events",
      "make a new recurring reminder",
      "send an email",
      "find a tool for this",
    ])
      expect(connectableIntegrationsNamedIn(query, verbs)).toEqual([]);
    // Product names and multi-word names that contain an operation still count.
    expect(
      connectableIntegrationsNamedIn("send it with sendgrid, then use make com", [
        { capabilityId: "registry:sendgrid", name: "SendGrid" },
        { capabilityId: "registry:make-com", name: "Make.com" },
      ]).map((m) => m.name),
    ).toEqual(["SendGrid", "Make.com"]);
    for (const transport of ["generic_dispatch", "openai_native"] as const) {
      const runtime = runtimeWith(transport, async () => verbs);
      const result = await runtime.prepareSearch({ query: "make a new recurring reminder" });
      expect(loaded(result)).not.toContain(CARD);
      expect(JSON.parse(result.output).notConnected).toBeUndefined();
    }
  });

  test("accepted residual: an ordinary word that is an integration's whole name still names it", async () => {
    // Only operation words are excluded. Other ordinary words that happen to
    // be a connectable integration's whole name (Box, Close, Front, Notion)
    // still name it when nothing installed matches the search strongly. The
    // notice says "if the task needs it", so the model can ignore it; a word
    // list to filter these out was judged worse than this residual.
    const box = { capabilityId: "registry:box", name: "Box" };
    const close = { capabilityId: "registry:close", name: "Close" };
    expect(connectableIntegrationsNamedIn("check the box", [box])).toEqual([box]);
    expect(connectableIntegrationsNamedIn("close the browser tab", [close])).toEqual([close]);
    for (const transport of ["generic_dispatch", "openai_native"] as const) {
      const runtime = runtimeWith(transport, async () => [box]);
      const result = await runtime.prepareSearch({ query: "check the box" });
      expect(loaded(result)).toContain(CARD);
      expect(JSON.parse(result.output).notConnected).toBe(
        'Not connected yet: Box (capabilityId "registry:box"). If the task needs it, call capability_authorization_request with that capabilityId and a short rationale to show the person its Connect card. No card is shown until you do.',
      );
    }
  });

  test("only Connect cards the person completes are named, with wording for several", () => {
    const match = (capabilityId: string, name: string, action: string) => ({
      capabilityId,
      name,
      approximate: false,
      setup: {
        status: "authorization_required",
        action,
        nextAction: { toolName: "capability_authorization_request", capabilityId },
      },
    });
    const content = [
      {
        type: "text",
        text: JSON.stringify({
          matches: [
            match("api:gmail", "Gmail", "connect"),
            match("registry:weather", "Weather", "add_credentials"),
            match("registry:archive", "Archive", "enable"),
          ],
        }),
      },
    ];
    expect(connectableIntegrationsFromCatalogResult({ content })).toEqual([
      GMAIL,
      { capabilityId: "registry:weather", name: "Weather" },
    ]);
    expect(connectableIntegrationNotice([GMAIL, CALENDAR])).toBe(
      'Not connected yet: Gmail (capabilityId "api:gmail"), Google Calendar (capabilityId "api:google-calendar"). If the task needs one, call capability_authorization_request with its capabilityId and a short rationale to show the person its Connect card. No card is shown until you do.',
    );
  });

  test("the catalog read runs alongside the decision model", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const lookup: ConnectableIntegrationLookup = async (query) => {
      events.push("lookup:start");
      await gate;
      events.push("lookup:end");
      return fakeLookup().lookup(query);
    };
    const runtime = runtimeWith("generic_dispatch", lookup, async () => {
      events.push("decision");
      release();
      return ["opengeni__knowledge_search"];
    });
    const result = await runtime.prepareSearch({ query: "find my gmail stuff" });
    expect(events).toEqual(["lookup:start", "decision", "lookup:end"]);
    expect(loaded(result)).toEqual(["opengeni__knowledge_search", CARD]);
    expect(JSON.parse(result.output).notConnected).toBe(GMAIL_NOTICE);
  });

  test("decision-model selections and their fallback carry the card tool and notice", async () => {
    let consulted = 0;
    const selected = runtimeWith("generic_dispatch", fakeLookup().lookup, async () => {
      consulted++;
      return ["opengeni__knowledge_search"];
    });
    const chosen = await selected.prepareSearch({ query: "find my gmail stuff" });
    expect(loaded(chosen)).toEqual(["opengeni__knowledge_search", CARD]);
    expect(JSON.parse(chosen.output).notConnected).toBe(GMAIL_NOTICE);
    expect(consulted).toBe(1);
    const unavailable = runtimeWith("generic_dispatch", fakeLookup().lookup, async () => {
      throw new Error("offline");
    });
    const fallback = await unavailable.prepareSearch({ query: "find my gmail stuff" });
    expect(loaded(fallback).at(-1)).toBe(CARD);
    expect(JSON.parse(fallback.output)).toMatchObject({
      fallback: "decision_model_unavailable",
      schemasLoaded: true,
      notConnected: GMAIL_NOTICE,
    });
    const strong = runtimeWith("generic_dispatch", fakeLookup().lookup, async () => {
      throw new Error("must bypass inference");
    });
    expect(
      loaded(await strong.prepareSearch({ query: "notify the person on their phone" })),
    ).toEqual(["opengeni__notify_user"]);
  });

  test("a native search's notice follows its result as one stable developer message", async () => {
    const runtime = runtimeWith("openai_native", fakeLookup().lookup);
    const marker = await runtime.prepareSearch({ query: "check my gmail" });
    const searchItem = {
      type: "tool_search_call",
      call_id: "s1",
      execution: "client",
      status: "completed",
      arguments: { query: "check my gmail" },
      providerData: { "opengeni.lazy_search.v1": marker },
    };
    const output = {
      type: "tool_search_output",
      status: "completed",
      tools: marker.tools,
      providerData: { call_id: "s1", execution: "client" },
    };
    const user = { type: "message", role: "user", content: "check my gmail" };
    const first = expandInteractionFamilyDisclosures<Record<string, unknown>>([
      user,
      searchItem,
      output,
    ]);
    expect(first).toHaveLength(4);
    expect(first[3]).toEqual({ type: "message", role: "developer", content: GMAIL_NOTICE });
    const later = expandInteractionFamilyDisclosures<Record<string, unknown>>([
      user,
      searchItem,
      output,
      done,
    ]);
    expect(later[3]).toBe(first[3]);
    expect(later).toHaveLength(5);
    const wire = projectHistoryForProvider(later, "responses", { declaresAdditionalTools: true });
    expect(wire[3]).toEqual({
      type: "unknown",
      providerData: { type: "message", role: "developer", content: GMAIL_NOTICE },
    });
    // A search without a notice adds nothing.
    const plain = await runtimeWith("openai_native").prepareSearch({ query: "check my gmail" });
    expect(
      expandInteractionFamilyDisclosures<Record<string, unknown>>([
        user,
        { ...searchItem, providerData: { "opengeni.lazy_search.v1": plain } },
        output,
      ]),
    ).toHaveLength(3);
  });

  test.each(["codex_native", "openai_native", "generic_dispatch"] as const)(
    "%s: search then the Connect card through the real SDK, with a stable prefix",
    async (transport) => {
      const cards: unknown[] = [];
      const card = tool({
        name: CARD,
        description:
          "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search with setup.nextAction.",
        parameters: {
          type: "object",
          properties: { capabilityId: { type: "string" }, rationale: { type: "string" } },
          required: ["capabilityId", "rationale"],
          additionalProperties: false,
        },
        strict: false,
        execute: (args) => {
          cards.push(args);
          return "card shown";
        },
      }) as Tool;
      const agent = new Agent({
        name: "discovery",
        model: "scripted",
        tools: [...pool().filter((t) => (t as Tool & { name: string }).name !== CARD), card],
      });
      const { queries, lookup } = fakeLookup();
      const runtime = installLazyToolRuntime(
        agent,
        transport,
        new Set(),
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        lookup,
      );
      const args = { capabilityId: "api:gmail", rationale: "Read this week's mail" };
      const model = new ScriptedModel([
        [searchCall(transport, "find", { query: "check my gmail this week" })],
        [invokeCall(transport, "card", CARD, args)],
        [done],
      ]);
      const result = await new Runner({
        modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
      }).run(agent, "check my gmail and tell me if anything important came this week", {
        stream: true,
        historyOwnership: "external",
        resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
        callModelInputFilter: baseModelInputFilterForSettings(
          testSettings({ sandboxBackend: "none" }),
        ),
      });
      for await (const event of result.toStream()) void event;
      await result.completed;
      expect(queries).toHaveLength(1);
      expect(cards).toEqual([args]);
      expect(JSON.stringify(model.requests[1]!.input)).toContain("Not connected yet: Gmail");
      if (transport !== "generic_dispatch") {
        // As the production Responses model does before building the request.
        const request = model.requests[1]!;
        const wire = responsesWire().wire({
          ...request,
          input: projectHistoryForProvider(
            request.input as Record<string, unknown>[],
            "responses",
            { declaresAdditionalTools: true },
          ) as ModelRequest["input"],
        });
        expect(wire.input).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "message", role: "developer", content: GMAIL_NOTICE }),
          ]),
        );
        expect(JSON.stringify(wire)).not.toContain("opengeni.lazy_search.v1");
      }
      for (let i = 1; i < model.requests.length; i++) {
        expect(model.requests[i]!.tools).toEqual(model.requests[0]!.tools);
        const previous = model.requests[i - 1]!.input as unknown[];
        expect((model.requests[i]!.input as unknown[]).slice(0, previous.length)).toEqual(previous);
      }
    },
  );
});

describe("searches that name an integration their strong matches do not belong to", () => {
  const CATALOG = "opengeni__capability_catalog_search";
  const CARD = "opengeni__capability_authorization_request";
  const SLACK_BOT = "opengeni__slack_bot_list_channels";
  const MEETINGS = "opengeni__meetings_search";
  const LINEAR_ISSUES = "mcp__linear__list_issues";
  // Real production catalog entries (ids, names and provider domains).
  const SLACK = {
    capabilityId: "mcp:integrations-sh:slack-com-5a15dccc0dc0",
    name: "Slack",
    providerDomain: "slack.com",
  };
  const LINEAR = {
    capabilityId: "mcp:integrations-sh:linear-app-4b4a9f349c60",
    name: "Linear",
    providerDomain: "linear.app",
  };
  const HUBSPOT = {
    capabilityId: "mcp:integrations-sh:hubspot-com-5fed89a78d64",
    name: "HubSpot",
    providerDomain: "hubspot.com",
  };
  const ATLASSIAN = {
    capabilityId: "mcp:integrations-sh:jira-com-e526db80ea55",
    name: "Atlassian",
    providerDomain: "jira.com",
  };
  // Not in the production catalog; a workspace adds it as a custom MCP.
  const WISPR_FLOW = { capabilityId: "mcp:wispr-flow", name: "Wispr Flow" };
  const notice = (integration: { capabilityId: string; name: string }) =>
    `Not connected yet: ${integration.name} (capabilityId ${JSON.stringify(integration.capabilityId)}). If the task needs it, call capability_authorization_request with that capabilityId and a short rationale to show the person its Connect card. No card is shown until you do.`;
  const pool = (withLinear: boolean, extra: readonly ReturnType<typeof candidate>[] = []) => [
    candidate(
      SLACK_BOT,
      "List public and bot-visible private Slack channels through the workspace-shared Slack bot. isMember identifies channels the bot may read/post in; the bot never joins channels automatically.",
    ),
    candidate(
      MEETINGS,
      "Find recorded meetings the person you act for can see: those shared with the workspace and their own, including their own Only me meetings from their other workspaces of this organization (marked recordedIn). Filter by words said or in the title, a named speaker, when they started, or a product's reference. Newest first, with each meeting's speakers and, when searching for words, the first transcript lines that contain them. Read a meeting with meeting_read.",
    ),
    candidate(
      "opengeni__knowledge_search",
      "Find Knowledge by subject or entity name. Omit scope to search all authorized scopes.",
    ),
    ...(withLinear
      ? [candidate(LINEAR_ISSUES, "List Linear issues in the workspace's projects and cycles.")]
      : []),
    candidate(
      CATALOG,
      "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing. Search by integration name or task outcome.",
    ),
    candidate(
      CARD,
      "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search with setup.nextAction.",
    ),
    ...extra,
  ];
  const LINEAR_ACCOUNT: ConnectedToolAccount = {
    source: "linear",
    label: "Linear",
    connector: "Linear",
    providerDomain: "linear.app",
  };
  const runtimeWith = (
    transport: "generic_dispatch" | "openai_native" | "codex_native",
    options: {
      lookup?: ConnectableIntegrationLookup;
      withLinear?: boolean;
      extra?: readonly ReturnType<typeof candidate>[];
      servers?: ReadonlyMap<string, string>;
      accounts?: ReadonlyMap<string, ConnectedToolAccount>;
    } = {},
  ) => {
    const runtime = new LazyToolRuntime(
      transport,
      new Set(),
      undefined,
      undefined,
      undefined,
      options.servers ? () => options.servers! : undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options.lookup,
      options.accounts ? () => options.accounts! : undefined,
    );
    runtime.refresh(pool(options.withLinear ?? false, options.extra));
    return runtime;
  };
  const recording = (matches: readonly ConnectableIntegration[]) => {
    const queries: string[] = [];
    const lookup: ConnectableIntegrationLookup = async (query) => {
      queries.push(query);
      return matches;
    };
    return { queries, lookup };
  };
  const loaded = (result: { tools?: { name?: unknown }[] }) =>
    result.tools?.map((t) => t.name) ?? [];
  const strongly = (
    query: string,
    withLinear = false,
    extra: readonly ReturnType<typeof candidate>[] = [],
  ) => names(new ToolSearchIndex(pool(withLinear, extra)).strongMatches(query));

  // Each matches one first-party tool strongly in this pool, as the original
  // queries did in a full one.
  const SLACK_QUERY = "read the posts in the Slack channel #halcyon-launch";
  const LINEAR_QUERY = "Search Linear issues from recorded meetings";

  for (const transport of ["generic_dispatch", "openai_native", "codex_native"] as const) {
    test(`${transport}: a strong unrelated match does not hide the named integration's card`, async () => {
      // The installed tools that match strongly are first-party, not Slack's
      // or Linear's own: the query still names an integration to connect.
      expect(strongly(SLACK_QUERY)).toContain(SLACK_BOT);
      expect(strongly(LINEAR_QUERY)).toContain(MEETINGS);
      for (const [query, integration, matched] of [
        [SLACK_QUERY, SLACK, SLACK_BOT],
        [LINEAR_QUERY, LINEAR, MEETINGS],
      ] as const) {
        const { queries, lookup } = recording([HUBSPOT, integration]);
        const result = await runtimeWith(transport, { lookup }).prepareSearch({ query });
        expect(queries).toEqual([query]);
        expect(loaded(result)[0]).toBe(matched);
        expect(loaded(result).at(-1)).toBe(CARD);
        expect(JSON.parse(result.output).notConnected).toBe(notice(integration));
        expect(result.notice).toBe(
          transport === "generic_dispatch" ? undefined : notice(integration),
        );
      }
    });

    test(`${transport}: a strong match that is the named integration's own tool skips the lookup`, async () => {
      expect(strongly("list my Linear issues", true)).toContain(LINEAR_ISSUES);
      const accounts = new Map([[LINEAR_ISSUES, LINEAR_ACCOUNT]]);
      for (const query of ["list my Linear issues", "list my linear.app issues"]) {
        const { queries, lookup } = recording([LINEAR]);
        const withLookup = await runtimeWith(transport, {
          lookup,
          withLinear: true,
          accounts,
        }).prepareSearch({ query });
        expect(queries).toEqual([]);
        expect(withLookup).toEqual(
          await runtimeWith(transport, { withLinear: true, accounts }).prepareSearch({ query }),
        );
        expect(loaded(withLookup)).not.toContain(CARD);
      }
    });
  }

  test("an installed server's own catalog entry is never offered as a card", async () => {
    // A server that carries no account route belongs to the catalog entry it
    // was installed from; that entry is dropped even when the lookup runs.
    const servers = new Map([[LINEAR_ISSUES, LINEAR.capabilityId]]);
    const { queries, lookup } = recording([LINEAR]);
    const query = "list the Linear issues in this cycle";
    expect(strongly(query, true)).toContain(LINEAR_ISSUES);
    const result = await runtimeWith("generic_dispatch", {
      lookup,
      withLinear: true,
      servers,
    }).prepareSearch({ query });
    expect(queries).toEqual([query]);
    expect(loaded(result)).not.toContain(CARD);
    expect(JSON.parse(result.output).notConnected).toBeUndefined();
  });

  test("near-miss spellings name the integration", () => {
    for (const [query, integration] of [
      ["dictate this note with whisperflow", WISPR_FLOW],
      ["dictate with Whisper Flow", WISPR_FLOW],
      ["use wisprflow to transcribe", WISPR_FLOW],
      ["send it to WisprFlow", WISPR_FLOW],
      ["send it to wipsr flow", WISPR_FLOW],
      ["dictate with Whisprflow", WISPR_FLOW],
      ["add the new lead to hub spot", HUBSPOT],
      ["update the deal in HUBSPOT", HUBSPOT],
      ["find my jira tickets", ATLASSIAN],
      ["open the atlasian board", ATLASSIAN],
    ] as const)
      expect(connectableIntegrationsNamedIn(query, [SLACK, integration])).toEqual([integration]);
  });

  for (const transport of ["generic_dispatch", "openai_native"] as const)
    test(`${transport}: a near-miss name gets its Connect card through search`, async () => {
      const query = "dictate this note with whisperflow";
      const result = await runtimeWith(transport, {
        lookup: recording([HUBSPOT, WISPR_FLOW]).lookup,
      }).prepareSearch({ query });
      expect(loaded(result).at(-1)).toBe(CARD);
      expect(JSON.parse(result.output).notConnected).toBe(notice(WISPR_FLOW));
    });

  test("a common word close to an integration's name names nothing", async () => {
    const close = (capabilityId: string, name: string, providerDomain?: string) => ({
      capabilityId,
      name,
      ...(providerDomain ? { providerDomain } : {}),
    });
    for (const [query, integration] of [
      // Short names must be spelled exactly: one letter from a common word.
      ["search my email for invoices", close("registry:gmail", "Gmail", "gmail.com")],
      ["check my mail", close("registry:gmail", "Gmail", "gmail.com")],
      ["send a slick reply", SLACK],
      ["strike through the old line", close("registry:stripe", "Stripe", "stripe.com")],
      ["discard the draft", close("registry:discord", "Discord", "discord.com")],
      ["find my motion videos", close("registry:notion", "Notion", "notion.com")],
      // Long names: a replaced letter, or only the start or end of the name.
      ["find the conference notes", close("registry:confluence", "Confluence")],
      ["automation rules for the team", close("registry:automotion", "AutoMotion")],
      ["fix the grammar in this paragraph", close("registry:grammarly", "Grammarly")],
      ["add context to the summary", close("registry:context7", "Context7")],
      ["track my interest payments", close("registry:pinterest", "Pinterest")],
      ["book a calendar slot", close("registry:calendly", "Calendly", "calendly.com")],
      ["whisper this to me", WISPR_FLOW],
      // A domain word that is also a word of the name adds nothing.
      ["bump the version", close("registry:bump", "bump.sh", "bump.sh")],
    ] as const)
      expect(connectableIntegrationsNamedIn(query, [integration])).toEqual([]);
    // Through search: a strong first-party match plus a catalog near miss.
    const { queries, lookup } = recording([close("registry:confluence", "Confluence")]);
    const query = "search the conference meetings for action items";
    const result = await runtimeWith("generic_dispatch", { lookup }).prepareSearch({ query });
    expect(queries).toEqual([query]);
    expect(loaded(result)).not.toContain(CARD);
    expect(JSON.parse(result.output).notConnected).toBeUndefined();
  });

  test("compound words and subdomain words name nothing", () => {
    for (const [query, integration] of [
      [
        "summarise the issues linked in this PR",
        { capabilityId: "mcp:linkedin", name: "LinkedIn" },
      ],
      ["fix the typos on the last pass", { capabilityId: "mcp:lastpass", name: "LastPass" }],
      ["plan my work day", { capabilityId: "mcp:workday", name: "Workday" }],
      ["add one note per meeting", { capabilityId: "mcp:onenote", name: "OneNote" }],
      ["follow up work from the retro", { capabilityId: "mcp:upwork", name: "Upwork" }],
      [
        "read the docs for this API",
        {
          capabilityId: "mcp:synthflow",
          name: "Voice Agents",
          providerDomain: "docs.synthflow.ai",
        },
      ],
      [
        "ask the developers about the release",
        {
          capabilityId: "mcp:intercom",
          name: "Help Desk",
          providerDomain: "developers.intercom.com",
        },
      ],
    ] as const)
      expect(connectableIntegrationsNamedIn(query, [integration])).toEqual([]);
  });

  test("swapped neighbouring letters name the integration", () => {
    const NOTION = { capabilityId: "mcp:notion", name: "Notion", providerDomain: "notion.com" };
    for (const [query, integration] of [
      ["update the deal in hubsopt", HUBSPOT],
      ["post it in slakc", SLACK],
      ["open the page in notoin", NOTION],
    ] as const)
      expect(connectableIntegrationsNamedIn(query, [LINEAR, integration])).toEqual([integration]);
  });

  test("beside strong matches an ordinary word that is a name adds no card", async () => {
    const entry = (name: string, providerDomain: string) => ({
      capabilityId: `mcp:${providerDomain}`,
      name,
      providerDomain,
    });
    for (const [query, integration] of [
      ["search recorded meetings where we said close the ticket", entry("Close", "close.com")],
      ["search recorded meetings about linear regression on the data", LINEAR],
      ["search recorded meetings where the box is empty", entry("Box", "box.com")],
      ["search recorded meetings about front page news", entry("Front", "front.com")],
      ["search recorded meetings about the new lead from hub spot", HUBSPOT],
    ] as const) {
      expect(strongly(query)).toContain(MEETINGS);
      const { queries, lookup } = recording([integration]);
      const result = await runtimeWith("generic_dispatch", { lookup }).prepareSearch({ query });
      expect(queries).toEqual([query]);
      expect(loaded(result)).not.toContain(CARD);
      expect(JSON.parse(result.output).notConnected).toBeUndefined();
    }
  });

  test("a sibling on the same vendor domain is not the strong match's own integration", async () => {
    const TEAMS_SEND = "mcp__teams__send_message";
    const microsoft = (capabilityId: string, name: string) => ({
      capabilityId,
      name,
      providerDomain: "microsoft.com",
    });
    // Live catalog names of products on microsoft.com.
    const TEAMS = microsoft("mcp:microsoft-teams", "Microsoft Teams");
    const EXCEL = microsoft("mcp:microsoft-excel", "Microsoft Excel");
    const ONEDRIVE = microsoft("mcp:onedrive", "OneDrive");
    const SHAREPOINT = microsoft("mcp:sharepoint", "SharePoint");
    const OUTLOOK_MAIL = microsoft("mcp:outlook-mail", "Outlook Mail");
    const OUTLOOK_CALENDAR = microsoft("mcp:outlook-calendar", "Outlook Calendar");
    const products = [TEAMS, EXCEL, ONEDRIVE, SHAREPOINT, OUTLOOK_MAIL, OUTLOOK_CALENDAR];
    // The shared vendor word "microsoft" names none of them.
    for (const [query, expected] of [
      ["post the update in Microsoft Teams", [TEAMS]],
      ["open the Microsoft Excel sheet", [EXCEL]],
      ["check my Microsoft account settings", []],
    ] as const) {
      expect(connectableIntegrationsNamedIn(query, products)).toEqual([...expected]);
      expect(connectableIntegrationsNamedIn(query, products, true)).toEqual([...expected]);
    }
    const extra = [candidate(TEAMS_SEND, "Send a message to a Microsoft Teams channel.")];
    const accounts = new Map<string, ConnectedToolAccount>([
      [
        TEAMS_SEND,
        {
          source: "microsoft-teams",
          label: "Microsoft Teams",
          connector: "Microsoft Teams",
          providerDomain: "microsoft.com",
        },
      ],
    ]);
    const query = "send the Microsoft Excel totals as a message to the Teams channel";
    expect(strongly(query, false, extra)).toContain(TEAMS_SEND);
    // The Teams entry is the strong match's own; the others still show that
    // microsoft.com is shared.
    const { queries, lookup } = recording([TEAMS, EXCEL, ONEDRIVE, SHAREPOINT, OUTLOOK_MAIL]);
    const result = await runtimeWith("generic_dispatch", { lookup, extra, accounts }).prepareSearch(
      { query },
    );
    expect(queries).toEqual([query]);
    expect(loaded(result)[0]).toBe(TEAMS_SEND);
    expect(loaded(result).at(-1)).toBe(CARD);
    expect(JSON.parse(result.output).notConnected).toBe(notice(EXCEL));
  });

  test("a connected earlier version of the named integration adds no card", async () => {
    // Atlassian (v1) is connected; the current Atlassian entry is not.
    const JIRA_SEARCH = "mcp__atlassian_v1__search_issues";
    const extra = [candidate(JIRA_SEARCH, "Search Jira issues in Atlassian projects with JQL.")];
    const accounts = new Map<string, ConnectedToolAccount>([
      [
        JIRA_SEARCH,
        {
          source: "atlassian-v1",
          label: "Atlassian (v1)",
          connector: "Atlassian (v1)",
          providerDomain: "jira.com",
        },
      ],
    ]);
    for (const [query, looksUp] of [
      // The connected integration is named (by its vendor's word): no lookup.
      ["search Jira issues for the release", false],
      // Not named as the connected one, so the catalog is read, but the
      // current entry belongs to the same vendor and name.
      ["search issues in the Atlassian sprint", true],
    ] as const) {
      expect(strongly(query, false, extra)).toContain(JIRA_SEARCH);
      const { queries, lookup } = recording([ATLASSIAN]);
      const result = await runtimeWith("generic_dispatch", {
        lookup,
        extra,
        accounts,
      }).prepareSearch({ query });
      expect(queries).toEqual(looksUp ? [query] : []);
      expect(loaded(result)).not.toContain(CARD);
      expect(JSON.parse(result.output).notConnected).toBeUndefined();
    }
  });

  test("beside strong matches only a word the installed tools do not use reads the catalog", async () => {
    // "whisperflow" is no installed tool's word: looked up, and named.
    const unknown = "search recorded meetings about whisperflow";
    expect(strongly(unknown)).toContain(MEETINGS);
    const first = recording([WISPR_FLOW]);
    const named = await runtimeWith("generic_dispatch", { lookup: first.lookup }).prepareSearch({
      query: unknown,
    });
    expect(first.queries).toEqual([unknown]);
    expect(JSON.parse(named.output).notConnected).toBe(notice(WISPR_FLOW));
    // Only the installed tools' own lower-case words: no catalog read.
    const known = "search recorded meetings by speaker";
    expect(strongly(known)).toContain(MEETINGS);
    const second = recording([WISPR_FLOW]);
    await runtimeWith("generic_dispatch", { lookup: second.lookup }).prepareSearch({
      query: known,
    });
    expect(second.queries).toEqual([]);
  });

  test("beside strong matches the search waits at most 1.5 seconds for the catalog", async () => {
    let lookupSignal: AbortSignal | undefined;
    // A catalog read that never answers, and ignores its signal.
    const lookup: ConnectableIntegrationLookup = (_query, signal) => {
      lookupSignal = signal;
      return new Promise(() => undefined);
    };
    const startedAt = performance.now();
    const result = await runtimeWith("generic_dispatch", { lookup }).prepareSearch({
      query: LINEAR_QUERY,
    });
    expect(performance.now() - startedAt).toBeLessThan(1_900);
    expect(lookupSignal?.aborted).toBe(true);
    expect(loaded(result)[0]).toBe(MEETINGS);
    expect(loaded(result)).not.toContain(CARD);
  });
});

describe("searches that reach one of several connected accounts", () => {
  const GMAIL_SEARCH = "mcp__gmail__search_messages";
  const GMAIL_SEND = "mcp__gmail__send_message";
  const OUTLOOK = "mcp__outlook__me_messages_list";
  const LINEAR = "mcp__linear__list_issues";
  const SLACK = "mcp__slack__post_message";
  const pool = () => [
    candidate(GMAIL_SEARCH, "Search the Gmail mailbox for new or matching email messages."),
    candidate(GMAIL_SEND, "Send an email message from the Gmail mailbox."),
    candidate(OUTLOOK, "Get me messages: list the messages in the signed-in user's mailbox."),
    candidate(LINEAR, "List Linear issues in the workspace's projects and cycles."),
    candidate(SLACK, "Post a message to a Slack channel or thread."),
    candidate(
      "opengeni__knowledge_search",
      "Find Knowledge by subject or entity name. Omit scope to search all authorized scopes.",
    ),
    candidate(
      "opengeni__notify_user",
      "Notify the person who owns this session: it goes to their inbox and, when new, to their phone.",
    ),
  ];
  const gmail = { source: "gmail", label: "Gmail", connector: "Gmail", kind: "communication" };
  const outlook = {
    source: "outlook",
    label: "Outlook Mail",
    connector: "Outlook Mail",
    kind: "communication",
  };
  const linear = {
    source: "linear",
    label: "Linear",
    connector: "Linear",
    kind: "project-management",
  };
  const BOTH: ReadonlyMap<string, ConnectedToolAccount> = new Map([
    [GMAIL_SEARCH, gmail],
    [GMAIL_SEND, gmail],
    [OUTLOOK, outlook],
  ]);
  const ONLY_GMAIL: ReadonlyMap<string, ConnectedToolAccount> = new Map([
    [GMAIL_SEARCH, gmail],
    [GMAIL_SEND, gmail],
  ]);
  const NOTICE =
    "These tools reach Gmail. Also connected: Outlook Mail. If the request could mean those accounts too (the person's email, calendar or files), check each that fits, or say which account you checked and offer the others.";
  const runtimeWith = (
    transport: "generic_dispatch" | "openai_native" | "codex_native",
    accounts?: ReadonlyMap<string, ConnectedToolAccount>,
    lookup?: ConnectableIntegrationLookup,
  ) => {
    const runtime = new LazyToolRuntime(
      transport,
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      lookup,
      accounts ? () => accounts : undefined,
    );
    runtime.refresh(pool());
    return runtime;
  };
  const loaded = (result: { tools?: { name?: unknown }[] }) =>
    result.tools?.map((t) => t.name) ?? [];

  test("names the reached and the other accounts, capped with a count", () => {
    expect(connectedAccountsNotice(["Gmail"], ["Outlook Mail"])).toBe(NOTICE);
    const others = Array.from({ length: 12 }, (_, i) => `Account ${i + 1}`);
    const capped = connectedAccountsNotice(
      ["Gmail (a@example.com)", "Gmail (b@example.com)"],
      others,
    );
    expect(capped).toStartWith(
      "These tools reach Gmail (a@example.com), Gmail (b@example.com). Also connected: Account 1,",
    );
    expect(capped).toContain("Account 10, and 2 more.");
    expect(capped).not.toContain("Account 11");
  });

  for (const transport of ["generic_dispatch", "openai_native", "codex_native"] as const) {
    test(`${transport}: the first search reaching one account names the others, once per run`, async () => {
      const runtime = runtimeWith(transport, BOTH);
      const first = await runtime.prepareSearch({ query: "search gmail for new email", limit: 2 });
      expect(loaded(first)).toContain(GMAIL_SEARCH);
      expect(loaded(first)).not.toContain(OUTLOOK);
      const output = JSON.parse(first.output);
      expect(output.connectedAccounts).toBe(NOTICE);
      expect(output.tools.map((t: { name: string }) => t.name)).toEqual(loaded(first));
      expect(first.notice).toBe(transport === "generic_dispatch" ? undefined : NOTICE);
      const second = await runtime.prepareSearch({ query: "search gmail for new email", limit: 2 });
      expect(JSON.parse(second.output).connectedAccounts).toBeUndefined();
      expect(second.notice).toBeUndefined();
    });

    test(`${transport}: one connected account and first-party tools change nothing`, async () => {
      for (const [accounts, args] of [
        [ONLY_GMAIL, { query: "search gmail for new email", limit: 2 }],
        [ONLY_GMAIL, { query: "", names: [GMAIL_SEARCH] }],
        [BOTH, { query: "notify the person on their phone" }],
        [BOTH, { query: "", names: ["opengeni__notify_user"] }],
      ] as const) {
        const runtime = runtimeWith(transport, accounts);
        expect(await runtime.prepareSearch(args)).toEqual(
          await runtimeWith(transport).prepareSearch(args),
        );
        // Neither search spends the turn's one notice.
        if (accounts === BOTH) {
          const later = await runtime.prepareSearch({ query: "search gmail for new email" });
          expect(JSON.parse(later.output).connectedAccounts).toBe(NOTICE);
        }
      }
    });

    test(`${transport}: loading one account's tools by exact name names the others`, async () => {
      // Browsing a group and loading exact names reaches an account the same
      // way a ranked search does.
      const runtime = runtimeWith(transport, BOTH);
      const load = await runtime.prepareSearch({ query: "", names: [GMAIL_SEARCH, GMAIL_SEND] });
      expect(loaded(load)).toEqual([GMAIL_SEARCH, GMAIL_SEND]);
      const output = JSON.parse(load.output);
      expect(output.schemasLoaded).toBe(true);
      expect(output.connectedAccounts).toBe(NOTICE);
      expect(load.notice).toBe(transport === "generic_dispatch" ? undefined : NOTICE);
      const again = await runtime.prepareSearch({ query: "", names: [GMAIL_SEARCH] });
      expect(JSON.parse(again.output).connectedAccounts).toBeUndefined();
      expect(again.notice).toBeUndefined();
    });

    test(`${transport}: a search reaching every connected account names none`, async () => {
      const result = await runtimeWith(transport, BOTH).prepareSearch({
        query: "",
        names: [GMAIL_SEARCH, OUTLOOK],
      });
      expect(JSON.parse(result.output).connectedAccounts).toBeUndefined();
      const both = await runtimeWith(transport, BOTH).prepareSearch({
        query: "search gmail email; get me messages in the mailbox",
      });
      expect(loaded(both)).toEqual(expect.arrayContaining([GMAIL_SEARCH, OUTLOOK]));
      expect(JSON.parse(both.output).connectedAccounts).toBeUndefined();
      expect(both.notice).toBeUndefined();
    });
  }

  for (const transport of ["generic_dispatch", "openai_native", "codex_native"] as const) {
    test(`${transport}: says once per turn which loaded tools the account may not use yet`, async () => {
      let access: "can_allow" | "fixed" | undefined = "can_allow";
      const readOnlyGmail: ConnectedToolAccount = {
        ...gmail,
        label: "Gmail (alice@example.com)",
        missingAccess: (name) => (name === GMAIL_SEND ? access : undefined),
      };
      const accounts = new Map([
        [GMAIL_SEARCH, readOnlyGmail],
        [GMAIL_SEND, readOnlyGmail],
      ]);
      const WAITS = `Gmail (alice@example.com) has not been given access for ${GMAIL_SEND} yet. Calling it asks the person to allow that access first. Until they do, say that the action waits for their permission, never that it is done or under way.`;
      const runtime = runtimeWith(transport, accounts);
      const reading = await runtime.prepareSearch({ query: "", names: [GMAIL_SEARCH] });
      expect(JSON.parse(reading.output).missingAccess).toBeUndefined();
      expect(reading.notice).toBeUndefined();
      const both = await runtime.prepareSearch({ query: "", names: [GMAIL_SEARCH, GMAIL_SEND] });
      expect(loaded(both)).toEqual([GMAIL_SEARCH, GMAIL_SEND]);
      expect(JSON.parse(both.output).missingAccess).toBe(WAITS);
      expect(both.notice).toBe(transport === "generic_dispatch" ? undefined : WAITS);
      const again = await runtime.prepareSearch({ query: "", names: [GMAIL_SEND] });
      expect(JSON.parse(again.output).missingAccess).toBeUndefined();
      // Access given since: the next turn's searches say nothing.
      access = undefined;
      const later = await runtimeWith(transport, accounts).prepareSearch({
        query: "",
        names: [GMAIL_SEND],
      });
      expect(JSON.parse(later.output).missingAccess).toBeUndefined();
      access = "fixed";
      const fixed = await runtimeWith(transport, accounts).prepareSearch({
        query: "",
        names: [GMAIL_SEND],
      });
      expect(JSON.parse(fixed.output).missingAccess).toBe(
        `Gmail (alice@example.com) can't be used for ${GMAIL_SEND}: its access can't be extended.`,
      );
    });
  }

  test("only accounts that serve the same need are named", async () => {
    const slack = { source: "slack", label: "Slack", connector: "Slack", kind: "communication" };
    const github = { source: "github", label: "GitHub", connector: "GitHub" };
    const linearWork = { ...linear, source: "linear-work", label: "Linear (work@example.com)" };
    const GITHUB = "mcp__github__list_repositories";
    const notice = async (
      accounts: ReadonlyArray<readonly [string, ConnectedToolAccount]>,
      query: string,
    ) => {
      const runtime = runtimeWith("generic_dispatch", new Map(accounts));
      runtime.refresh([
        ...pool(),
        candidate("mcp__linear_work__list_issues", "List Linear issues in the workspace."),
        candidate(GITHUB, "List GitHub repositories the person can reach."),
      ]);
      const result = await runtime.prepareSearch({ query, limit: 1 });
      return JSON.parse(result.output).connectedAccounts as string | undefined;
    };
    // Linear, Slack, Gmail and GitHub connected: a Linear search names none of them.
    const team = [
      [LINEAR, linear],
      [SLACK, slack],
      [GMAIL_SEARCH, gmail],
      [GITHUB, github],
    ] as const;
    expect(await notice(team, "list linear issues in the projects and cycles")).toBeUndefined();
    expect(
      await notice(team.slice(0, 2), "list linear issues in the projects and cycles"),
    ).toBeUndefined();
    // Another account of the same connector always counts, kind or not.
    expect(
      await notice(
        [
          [LINEAR, linear],
          ["mcp__linear_work__list_issues", linearWork],
          [SLACK, slack],
        ],
        "list linear issues in the projects and cycles",
      ),
    ).toStartWith("These tools reach Linear. Also connected: Linear (work@example.com). If");
    // Accounts of one kind are named together; an unknown kind never matches.
    expect(
      await notice(
        [
          [GMAIL_SEARCH, gmail],
          [OUTLOOK, outlook],
          [LINEAR, linear],
          [GITHUB, github],
        ],
        "search gmail for new email",
      ),
    ).toBe(NOTICE);
    expect(
      await notice(
        [
          [GMAIL_SEARCH, { ...gmail, kind: undefined }],
          [OUTLOOK, { ...outlook, kind: undefined }],
        ],
        "search gmail for new email",
      ),
    ).toBeUndefined();
    // Custom servers have no kind: two unrelated ones say nothing, while two
    // accounts of the same custom server still name each other.
    const home = { source: "home", label: "Home Hub", connector: "Home Hub" };
    const company = { source: "company", label: "Company Wiki", connector: "Company Wiki" };
    expect(
      await notice(
        [
          [LINEAR, { ...linear, kind: undefined }],
          [GITHUB, home],
          [SLACK, company],
        ],
        "list linear issues in the projects and cycles",
      ),
    ).toBeUndefined();
    expect(
      await notice(
        [
          [LINEAR, { ...home, label: "Home Hub (a@example.com)" }],
          [
            "mcp__linear_work__list_issues",
            { ...home, source: "home-2", label: "Home Hub (b@example.com)" },
          ],
          [SLACK, company],
        ],
        "list linear issues in the projects and cycles",
      ),
    ).toStartWith(
      "These tools reach Home Hub (a@example.com). Also connected: Home Hub (b@example.com). If",
    );
  });

  test("a tie between two accounts' identical tools loads one and names the others", async () => {
    // The top-ranked account's tool loads; the other account's identical tool
    // stays visible as a candidate, and the accounts notice names it.
    const SECOND = "mcp__gmail_work__search_messages";
    const accounts: ReadonlyMap<string, ConnectedToolAccount> = new Map([
      ...BOTH,
      [SECOND, { source: "gmail-work", label: "Gmail (work@example.com)", connector: "Gmail" }],
    ]);
    const tied = (transport: "generic_dispatch" | "openai_native") => {
      const runtime = runtimeWith(transport, accounts);
      runtime.refresh([
        ...pool(),
        candidate(SECOND, "Search the Gmail mailbox for new or matching email messages."),
      ]);
      return runtime;
    };
    const args = {
      query: "search the gmail mailbox for matching email messages",
    };
    const generic = await tied("generic_dispatch").prepareSearch(args);
    expect(loaded(generic)).toEqual([GMAIL_SEARCH]);
    const output = JSON.parse(generic.output);
    expect(output.schemasLoaded).toBe(true);
    expect(output.suggestions.map((s: { name: string }) => s.name)).toContain(SECOND);
    expect(output.connectedAccounts).toStartWith("These tools reach Gmail.");
    expect(output.connectedAccounts).toContain("Gmail (work@example.com)");
    expect(output.connectedAccounts).toContain("Outlook Mail");
    const native = tied("openai_native");
    const first = await native.prepareSearch(args);
    expect(loaded(first)).toEqual([GMAIL_SEARCH]);
    expect(first.notice).toContain(SECOND);
    expect(first.notice).toContain("These tools reach Gmail.");
    // The run's one notice is not repeated.
    const later = await native.prepareSearch({
      query: "get me messages in the mailbox",
    });
    expect(loaded(later)).toEqual([OUTLOOK]);
    expect(later.notice ?? "").not.toContain("Also connected");
  });

  describe("several accounts of one connector", () => {
    const people = ["dave@acme.example", "jane@home.example", "jane.berg@acme.example"];
    const send = (i: number) => `gmail_${i}__send_message`;
    const search = (i: number) => `gmail_${i}__search_messages`;
    const accounts: ReadonlyMap<string, ConnectedToolAccount> = new Map(
      people.flatMap((address, i) => {
        const account = {
          ...gmail,
          source: `gmail-${i}`,
          label: `Gmail (${address})`,
        };
        return [[send(i), account] as const, [search(i), account] as const];
      }),
    );
    const several = (lookup?: ConnectableIntegrationLookup) => {
      const runtime = runtimeWith("generic_dispatch", accounts, lookup);
      runtime.refresh([
        ...pool().slice(3),
        ...people.flatMap((_, i) => [
          candidate(send(i), "Send an email message from the Gmail mailbox."),
          candidate(search(i), "Search the Gmail mailbox for new or matching email messages."),
        ]),
        candidate(
          "opengeni__capability_catalog_search",
          "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing.",
        ),
        candidate(
          "opengeni__capability_authorization_request",
          "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search.",
        ),
      ]);
      return runtime;
    };
    const loads = async (query: string) => loaded(await several().prepareSearch({ query }));

    test("a search loads the tools of the account it names", async () => {
      // Its whole address, or a word only that account has.
      expect(await loads("gmail send message jane.berg@acme.example")).toEqual([send(2)]);
      expect(await loads("gmail send message berg")).toEqual([send(2)]);
      expect(await loads("search dave's gmail messages")).toEqual([search(0)]);
      // Two accounts share the word: neither may be the one meant alone.
      expect(await loads("gmail send message jane")).toEqual([send(1), send(2)]);
    });

    test("a search that names no account, or only a recipient, loads as before", async () => {
      expect(await loads("gmail send message")).toEqual([send(0)]);
      expect(await loads("gmail send message to jane@other.example")).toEqual([send(0)]);
      expect(await loads("gmail send message example")).toEqual([send(0)]);
    });

    test("a connected integration is never called unconnected, another still is", async () => {
      const lookup: ConnectableIntegrationLookup = async () => [
        { capabilityId: "api:gmail", name: "Gmail" },
        { capabilityId: "api:google-calendar", name: "Google Calendar" },
      ];
      const alone = await several(lookup).prepareSearch({ query: "gmail send message" });
      expect(JSON.parse(alone.output).notConnected).toBeUndefined();
      expect(loaded(alone)).toEqual([send(0)]);
      const both = await several(lookup).prepareSearch({
        query: "compare my google calendar with gmail messages",
      });
      expect(JSON.parse(both.output).notConnected).toStartWith(
        'Not connected yet: Google Calendar (capabilityId "api:google-calendar").',
      );
    });
  });

  test("a native search with both notices carries them as one joined notice", async () => {
    const lookup: ConnectableIntegrationLookup = async () => [
      { capabilityId: "api:google-calendar", name: "Google Calendar" },
    ];
    const runtime = runtimeWith("openai_native", BOTH, lookup);
    runtime.refresh([
      ...pool(),
      candidate(
        "opengeni__capability_catalog_search",
        "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing.",
      ),
      candidate(
        "opengeni__capability_authorization_request",
        "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search.",
      ),
    ]);
    const result = await runtime.prepareSearch({
      query: "compare my google calendar with gmail invites",
    });
    const output = JSON.parse(result.output);
    expect(output.notConnected).toStartWith("Not connected yet: Google Calendar");
    expect(output.connectedAccounts).toBe(NOTICE);
    // An uncertain match lists its unloaded candidates first.
    expect(result.notice).toStartWith("Close candidates this search did not load:\n");
    expect(result.notice).toEndWith(`\n${output.notConnected}\n${NOTICE}`);
  });

  describe("a vague email search with Gmail and Outlook Mail connected", () => {
    // The real Gmail tools, and Outlook Mail tools in the shape the OpenAPI
    // compiler gives Microsoft Graph operations.
    const gmailTools = GMAIL_TOOLS.map(catalogTool);
    const outlookTools = OUTLOOK_MAIL_TOOLS.map(catalogTool);
    const accounts: ReadonlyMap<string, ConnectedToolAccount> = new Map([
      ...gmailTools.map((t) => [(t as { name: string }).name, gmail] as const),
      ...outlookTools.map((t) => [(t as { name: string }).name, outlook] as const),
    ]);
    const mailRuntime = (transport: "generic_dispatch" | "openai_native" | "codex_native") => {
      const runtime = runtimeWith(transport, accounts);
      runtime.refresh([...pool().slice(3), ...gmailTools, ...outlookTools]);
      return runtime;
    };
    // The exact first search of a turn that asked "Have I got any new emails?".
    const STAGING = { query: "Search and read user's email inbox recent unread emails", limit: 2 };

    for (const transport of ["openai_native", "codex_native"] as const) {
      test(`${transport}: loads the best candidate, lists the next and names the other mailbox`, async () => {
        // No tool's own words include "email" or "inbox", so nothing clearly
        // matches. The search still loads its best candidate and lists the
        // next one, instead of reading as "No matching tools found".
        const runtime = mailRuntime(transport);
        const result = await runtime.prepareSearch(STAGING);
        expect(loaded(result)).toEqual(["mcp__gmail__search_messages"]);
        expect(result.notice).toStartWith(
          "Close candidates this search did not load:\n- mcp__gmail__search_threads: ",
        );
        expect(result.notice).toEndWith(`\n${NOTICE}`);
        // Loading a candidate by exact name follows; the turn's notice is spent.
        const load = await runtime.prepareSearch({
          query: "",
          names: ["mcp__gmail__search_threads"],
        });
        expect(loaded(load)).toEqual(["mcp__gmail__search_threads"]);
        expect(load.notice).toBeUndefined();
      });

      test(`${transport}: a query nothing ranks for still shows nothing`, async () => {
        const runtime = mailRuntime(transport);
        const result = await runtime.prepareSearch({ query: "book a flight to Paris", limit: 2 });
        expect(loaded(result)).toEqual([]);
        expect(JSON.parse(result.output).tools).toEqual([]);
        expect(result.notice).toBeUndefined();
        // Nothing shown, so the turn's notice is still unspent.
        expect((await runtime.prepareSearch(STAGING)).notice).toEndWith(NOTICE);
      });
    }

    test("generic_dispatch: loads the best candidate and lists the next", async () => {
      const result = await mailRuntime("generic_dispatch").prepareSearch(STAGING);
      expect(loaded(result)).toEqual(["mcp__gmail__search_messages"]);
      const output = JSON.parse(result.output);
      expect(output.schemasLoaded).toBe(true);
      expect(output.suggestions.map((t: { name: string }) => t.name)).toContain(
        "mcp__gmail__search_threads",
      );
      expect(output.connectedAccounts).toBe(NOTICE);
    });
  });
});

describe("plain tool names and unloaded candidates on every route", () => {
  // A connected account's route ID and dotted tool names, as for a large API
  // integration bound to one account.
  const REGISTRY = `account-0a1b2c${"9".repeat(58)}`;
  const RECORDS: [string, string][] = [
    ["projects.search", "Search projects by name or project number."],
    ["projects.list", "List projects in the organization, one page at a time."],
    ["projects.list_history", "List the change history of one project."],
    ["organizations.get", "Get the current organization's profile."],
    [
      "organizations.list_activity",
      "List recent activity events across the whole organization, newest first.",
    ],
    ["incidents.get_events", "Get the event history timeline for one incident."],
    ["billing_plans.update_payment_schedule_series", "Rename a payment schedule series."],
    ["billing_plans.update_payment_schedule_terms", "Change the terms of a payment schedule."],
  ];
  const NAMESPACE = mcpServerNamespace(REGISTRY, "Records API");
  const WIRE = mcpWireToolNames(
    REGISTRY,
    NAMESPACE.namespace,
    RECORDS.map(([original]) => original),
  );
  const model = (original: string) => WIRE.get(original)!;
  const references = new Map(
    RECORDS.map(([original]) => [
      model(original),
      {
        wireName: model(original),
        namespace: NAMESPACE.namespace,
        namespaceBase: NAMESPACE.base,
        registryId: REGISTRY,
        toolName: original,
      },
    ]),
  );
  const runtimeWith = (
    transport: "generic_dispatch" | "openai_native" | "codex_native",
    decisionModel?: ToolSelector,
  ) => {
    const tools = RECORDS.map(([original, description]) => candidate(model(original), description));
    const mapping = new Map(tools.map((t) => [(t as Tool & { name: string }).name, REGISTRY]));
    const runtime = new LazyToolRuntime(
      transport,
      new Set([REGISTRY]),
      undefined,
      new Set([REGISTRY]),
      new Set(),
      () => mapping,
      false,
      false,
      undefined,
      undefined,
      undefined,
      decisionModel,
      undefined,
      undefined,
      undefined,
      undefined,
      () => references,
    );
    runtime.refresh([
      ...tools,
      candidate("opengeni__goal_complete", "Mark the session goal as completed."),
    ]);
    return runtime;
  };
  const loaded = (result: { tools?: { name?: unknown }[] }) =>
    result.tools?.map((t) => t.name) ?? [];

  test("names share one readable prefix per account, without a per-tool hash", () => {
    expect(NAMESPACE).toEqual({ namespace: "records_api_0a1b2c", base: "records_api" });
    expect(model("projects.search")).toBe("records_api_0a1b2c__projects_search");
    expect(model("billing_plans.update_payment_schedule_terms")).toBe(
      "records_api_0a1b2c__billing_plans_update_payment_schedule_terms",
    );
    expect(model("billing_plans.update_payment_schedule_series")).toBe(
      "records_api_0a1b2c__billing_plans_update_payment_schedule_series",
    );
  });

  for (const transport of ["generic_dispatch", "openai_native", "codex_native"] as const) {
    test(`${transport}: exact-name loads accept the names servers, Skills and code use`, async () => {
      const runtime = runtimeWith(transport);
      for (const [name, expected] of [
        ["projects.search", model("projects.search")],
        ["projects_search", model("projects.search")],
        ["projects-search", model("projects.search")],
        ["records_api.projects.search", model("projects.search")],
        ["records_api__projects_search", model("projects.search")],
        [`${REGISTRY}.projects.search`, model("projects.search")],
        ["opengeni.goal_complete", "opengeni__goal_complete"],
        [
          "billing_plans.update_payment_schedule_terms",
          model("billing_plans.update_payment_schedule_terms"),
        ],
        [
          "billing_plans.update_payment_schedule_series",
          model("billing_plans.update_payment_schedule_series"),
        ],
      ] as const) {
        const result = await runtime.prepareSearch({ query: "", names: [name] });
        expect({ name, loaded: loaded(result) }).toEqual({ name, loaded: [expected] });
        expect(JSON.parse(result.output).unavailable).toEqual([]);
        expect(result.notice).toBeUndefined();
      }
    });

    test(`${transport}: a query naming tools in dotted form loads them without candidates`, async () => {
      const runtime = runtimeWith(transport);
      const result = await runtime.prepareSearch({
        query: "use projects.list and projects.list_history to read recently changed projects.",
      });
      expect(loaded(result)).toEqual([model("projects.list"), model("projects.list_history")]);
      expect(result.notice).toBeUndefined();
    });

    test(`${transport}: every tool a search names is loaded, whatever its limit`, async () => {
      const named = ["projects.list", "organizations.get", "incidents.get_events"];
      const expected = named.map(model);
      for (const args of [
        { query: "", names: named, limit: 1 },
        { query: named.join(", "), limit: 2 },
        { query: `use ${named.map((name) => `records_api.${name}`).join(" and ")}`, limit: 1 },
      ]) {
        expect(new Set(loaded(await runtimeWith(transport).prepareSearch(args)))).toEqual(
          new Set(expected),
        );
      }
    });
  }

  test("a dotted token that names nothing as a whole still names its underscored part", async () => {
    const runtime = runtimeWith("openai_native");
    const result = await runtime.prepareSearch({ query: "call tools.opengeni.goal_complete now" });
    expect(loaded(result)).toEqual(["opengeni__goal_complete"]);
  });

  test("a names load that misses suggests the closest tools", async () => {
    const result = await runtimeWith("generic_dispatch").prepareSearch({
      query: "",
      names: ["records_api.projects_find"],
    });
    const output = JSON.parse(result.output);
    expect(loaded(result)).toEqual([]);
    expect(output.unavailable).toEqual(["records_api.projects_find"]);
    expect(output.suggestions.map((t: { name: string }) => t.name)).toContain(
      model("projects.search"),
    );
  });

  test("the decision model reads a tool's published name beside its wire name", async () => {
    const seen: ToolDecisionInput[] = [];
    const runtime = runtimeWith(
      "codex_native",
      judge({ [model("organizations.list_activity")]: 0.9 }, seen),
    );
    await runtime.prepareSearch({ query: "what changed across the company recently" });
    const fullNames = Object.fromEntries(seen[0]!.candidates.map((c) => [c.name, c.fullName]));
    expect(fullNames[model("organizations.list_activity")]).toBe("organizations.list_activity");
  });

  test("native routes say which close candidates an uncertain search did not load", async () => {
    const query =
      "organization-wide event history timeline activity feed across all projects, read-only";
    const generic = await runtimeWith("generic_dispatch").prepareSearch({ query });
    const output = JSON.parse(generic.output);
    const listed = [
      ...output.tools.map((t: { name: string }) => t.name),
      ...(output.suggestions ?? []).map((t: { name: string }) => t.name),
    ];
    expect(listed).toContain(model("organizations.list_activity"));
    expect(generic.notice).toBeUndefined();
    for (const transport of ["openai_native", "codex_native"] as const) {
      const native = await runtimeWith(transport).prepareSearch({ query });
      const shown = loaded(native);
      expect(shown.length).toBeLessThanOrEqual(3);
      expect(native.notice).toStartWith(
        shown.length
          ? "Close candidates this search did not load:\n- "
          : "No tool loaded. Close candidates:\n- ",
      );
      if (!shown.includes(model("organizations.list_activity")))
        expect(native.notice).toContain(
          `- ${model("organizations.list_activity")}: List recent activity events across the whole organization`,
        );
      for (const name of shown) expect(native.notice).not.toContain(`- ${name}:`);
      expect(native.notice).toEndWith(
        'Load one that fits with tool_search names:["<exact name>"] and query:"".',
      );
    }
  });

  test("native routes name unresolved exact names and their closest candidates", async () => {
    const runtime = runtimeWith("openai_native");
    const result = await runtime.prepareSearch({
      query: "",
      names: ["projects.serch", "projects.list"],
    });
    expect(loaded(result)).toEqual([model("projects.list")]);
    expect(result.notice).toStartWith(
      'No authorized tool is named "projects.serch".\nClose candidates this search did not load:\n- ',
    );
    expect(result.notice).toContain(`- ${model("projects.search")}: Search projects`);
    expect(result.notice).not.toContain(`- ${model("projects.list")}:`);
  });

  test("a clearly matched search adds no candidates notice", async () => {
    const runtime = runtimeWith("openai_native");
    const result = await runtime.prepareSearch({ query: "search projects by project number" });
    expect(loaded(result)).toEqual([model("projects.search")]);
    expect(result.notice).toBeUndefined();
  });

  test("tool_list prefixes match the published name part and the server, listed alphabetically", async () => {
    const runtime = runtimeWith("generic_dispatch");
    const list = runtime.controlTools.find((t) => t.type === "function" && t.name === "tool_list");
    if (!list || list.type !== "function") throw new Error("missing list");
    const invoke = async (args: unknown) =>
      JSON.parse(String(await list.invoke({} as never, JSON.stringify(args))));
    const expected = [
      model("projects.list"),
      model("projects.list_history"),
      model("projects.search"),
    ];
    for (const namePrefix of ["projects.", "projects_"])
      expect((await invoke({ namePrefix })).tools.map((t: { name: string }) => t.name)).toEqual(
        expected,
      );
    const all = (await invoke({ limit: 40 })).tools.map((t: { name: string }) => t.name);
    expect(all).toEqual([...all].sort());
    expect(new Set(all)).toEqual(
      new Set([...RECORDS.map(([original]) => model(original)), "opengeni__goal_complete"]),
    );
    for (const namePrefix of ["records_api.", "records_api__"])
      expect((await invoke({ namePrefix })).total).toBe(RECORDS.length);
  });

  test.each(["codex_native", "openai_native"] as const)(
    "%s: the candidates notice follows the search result in the wire, with a stable prefix",
    async (transport) => {
      const tools = RECORDS.map(([original, description]) =>
        candidate(model(original), description),
      );
      const mapping = new Map(tools.map((t) => [(t as Tool & { name: string }).name, REGISTRY]));
      const agent = new Agent({ name: "records", model: "scripted", tools });
      const runtime = installLazyToolRuntime(
        agent,
        transport,
        new Set([REGISTRY]),
        undefined,
        new Set([REGISTRY]),
        new Set(),
        () => mapping,
      );
      const query =
        "organization-wide event history timeline activity feed across all projects, read-only";
      const scripted = new ScriptedModel([
        [searchCall(transport, "find", { query })],
        [searchCall(transport, "load", { query: "", names: ["organizations.list_activity"] })],
        [done],
      ]);
      const result = await new Runner({
        modelProvider: new LazyToolModelProvider({ getModel: () => scripted }, runtime),
      }).run(agent, "what happened in the company this week?", {
        stream: true,
        historyOwnership: "external",
        resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
        callModelInputFilter: baseModelInputFilterForSettings(
          testSettings({ sandboxBackend: "none" }),
        ),
      });
      for await (const event of result.toStream()) void event;
      await result.completed;
      const request = scripted.requests[1]!;
      const wire = responsesWire().wire({
        ...request,
        input: projectHistoryForProvider(request.input as Record<string, unknown>[], "responses", {
          declaresAdditionalTools: true,
        }) as ModelRequest["input"],
      });
      const notices = (wire.input as Record<string, unknown>[]).filter(
        (item) => item.type === "message" && item.role === "developer",
      );
      expect(notices).toHaveLength(1);
      expect(String(notices[0]!.content)).toContain(model("organizations.list_activity"));
      expect(JSON.stringify(wire)).not.toContain("opengeni.lazy_search.v1");
      expect(JSON.stringify(scripted.requests[2]!.input)).toContain(
        model("organizations.list_activity"),
      );
      for (let i = 1; i < scripted.requests.length; i++) {
        expect(scripted.requests[i]!.tools).toEqual(scripted.requests[0]!.tools);
        const previous = scripted.requests[i - 1]!.input as unknown[];
        expect((scripted.requests[i]!.input as unknown[]).slice(0, previous.length)).toEqual(
          previous,
        );
      }
    },
  );
});
