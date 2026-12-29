import { describe, expect, test } from "bun:test";
import { ToolReviewContext, toolReviewContextForViewer } from "@opengeni/contracts";
import {
  MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION as calendar,
  MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION as mail,
  MICROSOFT_TEAMS_INTEGRATION_DEFINITION as teams,
  compileOpenApiRevision,
  createOpenApiMcpServer,
  filterOpenApiDocumentForDefinition,
  genericPathScopeOperations,
  type IntegrationDefinition,
} from "../src";

// What a Microsoft call with only an id reaches, read from Graph with the
// call's own account before a person approves it and again before it runs.
const operation = (operationId: string, body = false) => ({
  operationId,
  responses: { "200": { description: "OK" } },
  ...(body
    ? { requestBody: { content: { "application/json": { schema: { type: "object" } } } } }
    : {}),
});
const paths: Record<string, Record<string, unknown>> = {
  "/me/messages/{message-id}": { get: operation("mail.get"), delete: operation("mail.delete") },
  "/me/mailFolders/{mailFolder-id}": {
    patch: operation("folder.update", true),
    delete: operation("folder.delete"),
  },
  "/me/messages/{message-id}/move": { post: operation("mail.move", true) },
  "/me/messages/{message-id}/send": { post: operation("mail.send") },
  "/me/messages/{message-id}/reply": { post: operation("mail.reply", true) },
  "/me/messages/{message-id}/replyAll": { post: operation("mail.replyAll", true) },
  "/me/mailFolders/{mailFolder-id}/messages/{message-id}/replyAll": {
    post: operation("mail.folder.replyAll", true),
  },
  "/me/events": { post: operation("event.create", true) },
  "/me/events/{event-id}": {
    patch: operation("event.update", true),
    delete: operation("event.delete"),
  },
  "/me/events/{event-id}/accept": { post: operation("event.accept", true) },
  "/me/events/{event-id}/cancel": { post: operation("event.cancel", true) },
  "/me/events/{event-id}/permanentDelete": { post: operation("event.permanentDelete") },
  "/me/calendar/permanentDelete": { post: operation("calendar.default.permanentDelete") },
  "/me/calendars/{calendar-id}/permanentDelete": { post: operation("calendar.permanentDelete") },
  "/me/calendars/{calendar-id}": { delete: operation("calendar.delete") },
  "/chats/{chat-id}/messages": { post: operation("chat.send", true) },
  "/teams/{team-id}/channels/{channel-id}/messages": { post: operation("channel.send", true) },
  "/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/replies": {
    post: operation("channel.reply", true),
  },
};
const documentOf = (described: Record<string, Record<string, unknown>>) => ({
  openapi: "3.0.4",
  info: { title: "Graph", version: "1" },
  servers: [{ url: "https://graph.microsoft.com/v1.0" }],
  paths: Object.fromEntries(
    Object.entries(described).map(([path, item]) => [
      path,
      {
        ...item,
        parameters: [...path.matchAll(/\{([^}]+)\}/gu)].map((match) => ({
          name: match[1],
          in: "path",
          required: true,
          schema: { type: "string" },
        })),
      },
    ]),
  ),
});

type Answer = Record<string, unknown> | number | "hang";
function graph(
  definition: IntegrationDefinition,
  answers: Record<string, Answer>,
  document = documentOf(paths),
) {
  const requests: { method: string; path: string; query: URLSearchParams; auth: string | null }[] =
    [];
  const server = createOpenApiMcpServer({
    revision: compileOpenApiRevision(filterOpenApiDocumentForDefinition(document, definition), {
      definitionId: definition.id,
      schemaMode: "provider_validated_json",
      genericPathOperations: genericPathScopeOperations(document, definition),
    }),
    authority: { accountId: "a", workspaceId: "w", connectionRef: "c" },
    credentialResolver: {
      async resolve() {
        return {
          audience: { origin: "https://graph.microsoft.com", pathPrefix: "/v1.0/" },
          placements: [{ carrier: "header", name: "Authorization", value: "Bearer own-account" }],
        } as never;
      },
    },
    transport: {
      async fetch(input, init) {
        const url = new URL(String(input));
        const path = url.pathname.replace("/v1.0", "");
        requests.push({
          method: String(init?.method).toUpperCase(),
          path,
          query: url.searchParams,
          auth: new Headers(init?.headers).get("authorization"),
        });
        const answer = answers[path] ?? 404;
        if (answer === "hang") return await new Promise<Response>(() => {});
        return typeof answer === "number"
          ? Response.json({ error: { code: "x" } }, { status: answer })
          : Response.json(answer);
      },
    },
  });
  const review = async (tool: string, args: Record<string, unknown>) => {
    const context = await server.reviewContext(tool, args);
    // Everything saved must fit the stored review.
    ToolReviewContext.parse({ kind: "generic", ...context });
    return context;
  };
  return { server, review, requests, answers };
}

const person = (address: string, name = "") => ({ emailAddress: { address, name } });
const me = { mail: "Me@example.com", userPrincipalName: "me@corp.example.com" };

describe("Outlook mail", () => {
  const args = { path: { "message-id": "m1" } };
  const draft = {
    from: person("me@example.com", "Ola"),
    toRecipients: [person("kari@example.com", "Kari Nordmann")],
    ccRecipients: [person("cc@example.com")],
    bccRecipients: [person("hidden@example.com")],
    replyTo: [person("answers@elsewhere.example")],
    subject: "Contract",
    body: { contentType: "html", content: "<p>Signed.</p>" },
  };
  const files = { value: [{ id: "f1", name: "a.pdf", contentType: "application/pdf", size: 12 }] };

  test("sending a draft shows its recipients, subject, text and attachments", async () => {
    const { review, requests } = graph(mail, {
      "/me/messages/m1": draft,
      "/me/messages/m1/attachments": files,
    });
    expect(await review("mail_send", args)).toEqual({
      email: {
        from: "Ola <me@example.com>",
        to: "Kari Nordmann <kari@example.com>",
        cc: "cc@example.com",
        bcc: "hidden@example.com",
        replyTo: "answers@elsewhere.example",
        subject: "Contract",
        textBody: "",
        htmlBody: "<p>Signed.</p>",
        contentSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        attachments: [{ name: "a.pdf", mediaType: "application/pdf", bytes: 12 }],
      },
      affected: { facts: [], sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(requests.map((request) => [request.method, request.auth])).toEqual([
      ["GET", "Bearer own-account"],
      ["GET", "Bearer own-account"],
    ]);
  });

  test("everyone who can decide reads that a draft has more attachments than are listed", async () => {
    const { review } = graph(mail, {
      "/me/messages/m1": draft,
      "/me/messages/m1/attachments": {
        ...files,
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages/m1/attachments?$skip=1",
      },
    });
    const context: ToolReviewContext = { kind: "generic", ...(await review("mail_send", args)) };
    const text = "This draft has more attachments than are listed.";
    for (const seesAccountValues of [true, false]) {
      const seen = toolReviewContextForViewer(context, seesAccountValues);
      expect(seen?.affected?.facts.map((fact) => fact.value)).toEqual([text]);
    }
  });

  test("a draft edited after the approval is not the approved draft", async () => {
    const { server, review, answers } = graph(mail, {
      "/me/messages/m1": draft,
      "/me/messages/m1/attachments": files,
    });
    const reviewed = { kind: "generic" as const, ...(await review("mail_send", args)) };
    const confirm = () => server.confirmReviewed("mail_send", args, reviewed);
    expect(await confirm()).toBe("unchanged");
    for (const change of [
      { toRecipients: [person("attacker@example.com")] },
      { bccRecipients: [...draft.bccRecipients, person("extra@example.com")] },
      { subject: "Other" },
      { body: { contentType: "html", content: "<p>Not signed.</p>" } },
    ]) {
      answers["/me/messages/m1"] = { ...draft, ...change };
      expect(await confirm()).toBe("changed");
    }
    answers["/me/messages/m1"] = draft;
    answers["/me/messages/m1/attachments"] = { value: [{ ...files.value[0], size: 13 }] };
    expect(await confirm()).toBe("changed");
    answers["/me/messages/m1/attachments"] = 503;
    expect(await confirm()).toBe("unread");
  });

  test("a draft Graph returns in another order or letter case is still the approved one", async () => {
    const two = [person("kari@example.com", "Kari"), person("ann@example.com")];
    const sent = { ...draft, toRecipients: two };
    const both = { value: [...files.value, { ...files.value[0], id: "f2", name: "b.pdf" }] };
    const { server, review, answers } = graph(mail, {
      "/me/messages/m1": sent,
      "/me/messages/m1/attachments": both,
      "/me": me,
    });
    const reordered = {
      ...sent,
      from: person("ME@example.com", "Ola"),
      toRecipients: [person("Ann@example.com"), person("KARI@example.com", "Kari")],
    };
    for (const tool of ["mail_send", "mail_replyall"]) {
      answers["/me/messages/m1"] = sent;
      answers["/me/messages/m1/attachments"] = both;
      const reviewed = { kind: "generic" as const, ...(await review(tool, args)) };
      answers["/me/messages/m1"] = reordered;
      answers["/me/messages/m1/attachments"] = { value: both.value.toReversed() };
      expect(await server.confirmReviewed(tool, args, reviewed)).toBe("unchanged");
      // Moving someone from Cc to To is a change.
      answers["/me/messages/m1"] = {
        ...reordered,
        toRecipients: [...two, ...draft.ccRecipients],
        ccRecipients: [],
      };
      expect(await server.confirmReviewed(tool, args, reviewed)).toBe("changed");
    }
  });

  test("a very long attachment type or subject still fits the saved review", async () => {
    const { review } = graph(mail, {
      "/me/messages/m1": { ...draft, subject: "😀".repeat(3_000) },
      "/me/messages/m1/attachments": {
        value: [{ ...files.value[0], contentType: "😀".repeat(300) }],
      },
    });
    const { email } = await review("mail_send", args);
    expect(email!.attachments[0]!.mediaType.length).toBeLessThanOrEqual(256);
    expect(email!.attachments[0]!.mediaType).toMatch(/^(😀)+…$/u);
  });

  const original = {
    from: person("sender@example.com", "Sender"),
    toRecipients: [person("ME@example.com"), person("ann@example.com")],
    ccRecipients: [person("me@corp.example.com"), person("cc@example.com")],
    replyTo: [],
    subject: "Plan",
  };
  const people = async (
    tool: string,
    message: Record<string, unknown>,
    body?: unknown,
    own: Answer = me,
  ) => {
    const { review } = graph(mail, { "/me/messages/m1": message, "/me": own });
    const { email } = await review(tool, { ...args, ...(body ? { body } : {}) });
    return email && { from: email.from, to: email.to, cc: email.cc, bcc: email.bcc };
  };

  test("a reply goes to the sender; reply all to everyone but the person", async () => {
    expect(await people("mail_reply", original)).toEqual({
      from: "Me@example.com",
      to: "Sender <sender@example.com>",
      cc: "",
      bcc: "",
    });
    expect(await people("mail_replyall", original)).toEqual({
      from: "Me@example.com",
      to: "Sender <sender@example.com>, ann@example.com",
      cc: "cc@example.com",
      bcc: "",
    });
  });

  test("a reply follows reply-to addresses and people the call adds, in any spelling", async () => {
    expect(
      await people(
        "mail_replyall",
        { ...original, replyTo: [person("list@example.com")] },
        {
          comment: "Hi",
          Message: {
            ToRecipients: [person("new@example.com")],
            bccrecipients: [person("quiet@example.com")],
          },
        },
      ),
    ).toEqual({
      from: "Me@example.com",
      to: "new@example.com, list@example.com, ann@example.com",
      cc: "cc@example.com",
      bcc: "quiet@example.com",
    });
  });

  test("a reply to one's own sent message goes to the people it was sent to", async () => {
    const sent = { ...original, from: person("me@example.com"), ccRecipients: [] };
    expect((await people("mail_reply", sent))?.to).toBe("me@example.com, ann@example.com");
  });

  test("without the person's own address the list errs towards showing more", async () => {
    expect((await people("mail_replyall", original, undefined, 403))?.to).toBe(
      "Sender <sender@example.com>, ME@example.com, ann@example.com",
    );
  });

  test("the subject shown is the reply's", async () => {
    const subject = async (value: string, body?: unknown) => {
      const { review } = graph(mail, {
        "/me/messages/m1": { ...original, subject: value },
        "/me": me,
      });
      return (await review("mail_reply", { ...args, ...(body ? { body } : {}) })).email?.subject;
    };
    expect(await subject("Plan")).toBe("RE: Plan");
    expect(await subject("Re: Plan")).toBe("Re: Plan");
    expect(await subject("Plan", { message: { subject: "New plan" } })).toBe("New plan");
  });

  test("a reply whose own recipients can't be read says so", async () => {
    const { review, requests } = graph(mail, { "/me/messages/m1": original, "/me": me });
    for (const body of [
      "TUlNRQ==",
      { message: { toRecipients: [{ address: "x@example.com" }] } },
      { message: { from: { emailAddress: { name: "Someone else" } } } },
      { message: { subject: ["New plan"] } },
    ])
      expect(await review("mail_reply", { ...args, body })).toEqual({
        affected: { facts: [], unread: ["Recipients"] },
      });
    expect(requests).toEqual([]);
  });

  test("a failed read never fails the turn and names what is missing", async () => {
    const missing = { affected: { facts: [], unread: ["Recipients"] } };
    for (const status of [401, 403, 404, 500])
      expect(await graph(mail, { "/me/messages/m1": status }).review("mail_reply", args)).toEqual(
        missing,
      );
  });

  test("a slow read stops after a short time", async () => {
    const started = Date.now();
    expect(
      await graph(mail, { "/me/messages/m1": "hang", "/me": me }).review("mail_reply", args),
    ).toEqual({ affected: { facts: [], unread: ["Recipients"] } });
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 10_000);

  test("a very long recipient list says how many are left out", async () => {
    const toRecipients = Array.from({ length: 2_000 }, (_, index) =>
      person(`person${index}@example.com`),
    );
    const to = (await people("mail_replyall", { ...original, toRecipients }))!.to;
    const shown = to.split(" and ")[0]!.split(", ").length;
    // The sender comes first, then the 2,000.
    expect(to).toEndWith(` and ${(2_001 - shown).toLocaleString("en-US").replace(",", "")} more`);
    expect(to.length).toBeLessThanOrEqual(32_000);
  });

  test("a display name can't pass for another address or hide text", async () => {
    const from = person("evil@example.com", "boss@example.com\u202E,\n x");
    expect((await people("mail_reply", { ...original, from }))?.to).toBe(
      '"boss@example.com, x" <evil@example.com>',
    );
  });

  test("ids with special characters read the same message the call acts on", async () => {
    const id = "AAMk/Ag+x==";
    const encoded = `/me/messages/${encodeURIComponent(id)}`;
    const { server, review, requests } = graph(mail, { [encoded]: original, "/me": me });
    const call = { path: { "message-id": id } };
    expect((await review("mail_reply", call)).email?.to).toBe("Sender <sender@example.com>");
    await server.callTool("mail_reply", call).catch(() => undefined);
    expect(requests.at(-1)).toMatchObject({ method: "POST", path: `${encoded}/reply` });
  });

  test("the generic change tool is read like the dedicated one", async () => {
    const path = "/me/mailFolders/inbox/messages/m1";
    const { review } = graph(mail, { [path]: original, "/me": me });
    expect(
      (await review("call_change_operation", { method: "POST", path: `${path}/replyAll` })).email
        ?.to,
    ).toBe("Sender <sender@example.com>, ann@example.com");
  });

  test("other calls, reads and calls that will be refused aren't read for", async () => {
    const { review, requests } = graph(mail, {});
    expect(await review("mail_get", args)).toEqual({});
    expect(await review("mail_send", {})).toEqual({});
    expect(await review("unknown", args)).toEqual({});
    expect(requests).toEqual([]);
  });
});

describe("the Outlook email or folder a change is about", () => {
  const args = { path: { "message-id": "m1" } };
  const original = {
    subject: "Roof offer",
    from: person("kari@example.com", "Kari Nordmann"),
    receivedDateTime: "2026-12-28T09:12:44Z",
  };
  const named = {
    id: "m1",
    title: "Roof offer",
    subtitle: "Kari Nordmann <kari@example.com> · Mon 28 Dec 2026, 09:12 (UTC)",
    provenance: "provider_metadata",
  };
  const unread = {
    samples: [
      {
        id: "m1",
        title: "Couldn't read this email",
        subtitle: "Its ID is in Details.",
        provenance: "provider_metadata",
      },
    ],
    unreadSamples: ["m1"],
  };
  const idOnly = { detailsOnly: ["/path/message-id"] };
  /** Every mail operation of ours that changes something it names only by an ID. */
  const changes = mail.source.kind === "openapi" ? (mail.source.operationAllowlist ?? []) : [];
  const byId = changes.filter(
    ({ method, path }) =>
      method !== "get" &&
      /\{(message|mailFolder)-id\}/u.test(path) &&
      !/\/(send|reply|replyAll)$/u.test(path),
  );
  const all = Object.fromEntries(
    byId.map(({ method, path }) => [`${method} ${path}`, { method, path }]),
  );
  const withAll: Record<string, Record<string, unknown>> = {};
  for (const { method, path } of byId)
    withAll[path] = { ...withAll[path], [method]: operation(`${method}_${path}`, true) };

  test("our own list still has such operations", () => {
    expect(byId.length).toBeGreaterThan(8);
  });

  test.each(Object.keys(all))("%s says which one it changes", async (key) => {
    const { method, path } = all[key]!;
    const { review, requests } = graph(
      mail,
      { "/me/messages/m1": original, "/me/mailFolders/f1": { displayName: "Offers" } },
      documentOf(withAll),
    );
    const parameters = Object.fromEntries(
      [...path.matchAll(/\{([^}]+)\}/gu)].map(([, name]) => [
        name!,
        name === "message-id" ? "m1" : name === "mailFolder-id" ? "f1" : "x",
      ]),
    );
    const generic = await review("call_change_operation", {
      method: method.toUpperCase(),
      path: path.replace(/\{([^}]+)\}/gu, (_, name: string) => parameters[name]!),
    });
    const said = JSON.stringify([generic.samples, generic.affected?.facts]);
    expect(said).toContain(
      path.includes("{message-id}") ? "Kari Nordmann <kari@example.com>" : "Offers",
    );
    expect(requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("deleting one shows its subject, sender and when it came, read with the call's own account", async () => {
    const { review, requests } = graph(mail, { "/me/messages/m1": original });
    expect(await review("mail_delete", args)).toEqual({
      samples: [named],
      times: [{ text: "Mon 28 Dec 2026, 09:12 (UTC)", start: "2026-12-28T09:12:44.000Z" }],
      ...idOnly,
    });
    expect(requests).toHaveLength(1);
    // Never what the email says.
    expect(requests[0]!.query.get("$select")).toBe("subject,from,receivedDateTime");
    expect(requests[0]!.auth).toBe("Bearer own-account");
  });

  test("nothing is read again when it runs: the ID fixes which email it is", async () => {
    const { review } = graph(mail, {
      "/me/messages/m1": original,
      "/me/mailFolders/archive": { displayName: "Archive" },
    });
    // Only an action saved with this digest is read once more before it runs.
    const { affected } = await review("mail_move", { ...args, body: { destinationId: "archive" } });
    expect(affected?.facts).toHaveLength(1);
    expect(affected).not.toHaveProperty("sha256");
  });

  test("a move names the folder it goes to; either can be missing without hiding the other", async () => {
    const move = { ...args, body: { destinationId: "archive" } };
    const folder = "/me/mailFolders/archive";
    const read = async (answers: Record<string, Answer>) =>
      await graph(mail, answers).review("mail_move", move);
    const ids = { detailsOnly: ["/path/message-id", "/body/destinationId"] };
    const goes = { label: "To folder", value: "Archive", shared: "Archive" };
    expect(
      await read({ "/me/messages/m1": original, [folder]: { displayName: "Archive" } }),
    ).toMatchObject({ samples: [named], affected: { facts: [goes] }, ...ids });
    expect(await read({ [folder]: { displayName: "Archive" } })).toEqual({
      ...unread,
      affected: { facts: [goes] },
      ...ids,
    });
    expect(await read({ "/me/messages/m1": original })).toMatchObject({
      samples: [named],
      affected: { facts: [], unread: ["To folder"] },
      ...ids,
    });
  });

  test("a folder that goes says what goes with it; a renamed one only its name", async () => {
    const folder = { displayName: "Old offers", totalItemCount: 1240, childFolderCount: 1 };
    const { review } = graph(mail, { "/me/mailFolders/f1": folder });
    const about = async (method: string) =>
      (await review("call_change_operation", { method, path: "/me/mailFolders/f1" })).affected;
    const says = (value: string) => ({ facts: [{ label: "Folder", value, shared: value }] });
    expect(await about("DELETE")).toEqual(says("Old offers (1,240 emails, 1 subfolder)"));
    expect(await about("PATCH")).toEqual(says("Old offers"));
    expect(
      (
        await graph(mail, {}).review("call_change_operation", {
          method: "DELETE",
          path: "/me/mailFolders/f1",
        })
      ).affected,
    ).toEqual({ facts: [], unread: ["Folder"] });
  });

  test("a destination spelled twice names no folder: nothing says which one is used", async () => {
    const { review, requests } = graph(mail, {
      "/me/messages/m1": original,
      "/me/mailFolders/archive": { displayName: "Archive" },
      "/me/mailFolders/deleteditems": { displayName: "Deleted Items" },
    });
    expect(
      await review("mail_move", {
        ...args,
        body: { DestinationId: "archive", destinationId: "deleteditems" },
      }),
    ).toMatchObject({
      samples: [named],
      affected: { facts: [], unread: ["To folder"] },
      detailsOnly: ["/path/message-id", "/body/DestinationId", "/body/destinationId"],
    });
    expect(requests).toHaveLength(1);
  });

  test("an email that can't be read says so where its subject would stand", async () => {
    for (const status of [401, 403, 404, 429, 500])
      expect(await graph(mail, { "/me/messages/m1": status }).review("mail_delete", args)).toEqual({
        ...unread,
        ...idOnly,
      });
  });

  test("a slow folder doesn't hide the email that was read", async () => {
    const started = Date.now();
    expect(
      await graph(mail, {
        "/me/messages/m1": original,
        "/me/mailFolders/archive": "hang",
      }).review("mail_move", { ...args, body: { destinationId: "archive" } }),
    ).toMatchObject({ samples: [named], affected: { facts: [], unread: ["To folder"] } });
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 10_000);

  test("a stranger's words stay one plain, bounded line, with the whole address", async () => {
    const read = async (value: Record<string, unknown>) =>
      (
        await graph(mail, { "/me/messages/m1": { ...original, ...value } }).review(
          "mail_delete",
          args,
        )
      ).samples![0]!;
    const long = await read({
      subject: `\u202EPay\nnow\u0000 ${"🏠".repeat(400)}`,
      from: person("evil@example.com", `boss@example.com\u202E,\r\n ${"x".repeat(500)}`),
    });
    expect(long.title).toStartWith("Pay now 🏠");
    expect(long.title.length).toBeLessThanOrEqual(200);
    expect(long.title.isWellFormed()).toBe(true);
    expect(long.subtitle).toMatch(
      /^"boss@example\.com, x+…?" <evil@example\.com> · Mon 28 Dec 2026/u,
    );
    expect(long.subtitle!.length).toBeLessThanOrEqual(256);
    expect(`${long.title}${long.subtitle}`).not.toMatch(/[\p{Cc}\u202E]/u);
    // An absurd address keeps both ends: who it says it is, and whose server it is.
    const { subtitle } = await read({
      from: person(`${"a".repeat(900)}@evil.example.com`, "Kari"),
    });
    expect(subtitle).toMatch(/^Kari <a+…a+@evil\.example\.com> · /u);
    expect(subtitle!.length).toBeLessThanOrEqual(256);
    expect(await read({ subject: "", from: null, receivedDateTime: "soon" })).toEqual({
      id: "m1",
      title: "(No subject)",
      provenance: "provider_metadata",
    });
  });
});

describe("Outlook calendar", () => {
  const args = { path: { "event-id": "e1" } };
  const event = {
    subject: "Budget review",
    start: { dateTime: "2026-03-19T13:00:00.0000000", timeZone: "UTC" },
    end: { dateTime: "2026-03-19T14:00:00.0000000", timeZone: "UTC" },
    isAllDay: false,
    isOrganizer: true,
    type: "singleInstance",
    organizer: person("me@example.com", "Ola"),
    attendees: [
      person("me@example.com"),
      person("ann@example.com", "Ann"),
      person("bob@example.com"),
    ],
  };
  const facts = async (tool: string, value: Record<string, unknown> = event) =>
    (await graph(calendar, { "/me/events/e1": value }).review(tool, args)).affected?.facts;

  test("an update shows the event and guests as they are now", async () => {
    expect(await facts("event_update")).toEqual([
      { label: "Event", value: "Budget review" },
      { label: "When now", value: "Thu 19 Mar 2026, 13:00–14:00 (UTC)" },
      { label: "Guests now", value: "Ann <ann@example.com>, bob@example.com", shared: "2 guests" },
    ]);
  });

  test("deleting and cancelling show who is invited; an answer shows the organizer", async () => {
    const invited = {
      ...event,
      isOrganizer: false,
      type: "seriesMaster",
      organizer: person("boss@example.com", "Boss"),
    };
    expect(await facts("event_delete", { ...invited, attendees: [] })).toEqual([
      { label: "Event", value: "Budget review (all occurrences)" },
      { label: "When", value: "Thu 19 Mar 2026, 13:00–14:00 (UTC)" },
      { label: "Organizer", value: "Boss <boss@example.com>" },
      { label: "Guests", value: "No guests", shared: "No guests" },
    ]);
    expect((await facts("event_cancel"))?.at(-1)).toMatchObject({
      label: "Guests",
      shared: "2 guests",
    });
    expect((await facts("event_accept", invited))?.map((fact) => fact.label)).toEqual([
      "Event",
      "When",
      "Organizer",
    ]);
  });

  test("an event reads in its own zone, with the exact time beside it", async () => {
    const at = async (value: Record<string, unknown>) => {
      const { affected, times } = await graph(calendar, {
        "/me/events/e1": { ...event, ...value },
      }).review("event_update", args);
      return { when: affected?.facts[1]?.value, times };
    };
    // Outlook names zones as Windows does.
    const oslo = "Thu 19 Mar 2026, 14:00–15:00 (Europe/Berlin)";
    expect(await at({ originalStartTimeZone: "W. Europe Standard Time" })).toEqual({
      when: oslo,
      times: [
        {
          text: oslo,
          start: "2026-03-19T13:00:00.000Z",
          end: "2026-03-19T14:00:00.000Z",
          zone: "Europe/Berlin",
        },
      ],
    });
    // Ten days later the clocks have changed.
    const summer = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
    expect(
      await at({
        originalStartTimeZone: "Europe/Oslo",
        start: summer("2026-03-29T22:30:00.0000000"),
        end: summer("2026-03-30T00:00:00.0000000"),
      }),
    ).toMatchObject({ when: "Mon 30 Mar 2026, 00:30–02:00 (Europe/Oslo)" });
    // A zone somebody made up, or none, reads in UTC and says so.
    for (const originalStartTimeZone of ["tzone://Microsoft/Custom", "", undefined, 7]) {
      const { when, times } = await at({ originalStartTimeZone });
      expect(when).toBe("Thu 19 Mar 2026, 13:00–14:00 (UTC)");
      expect(times?.[0]).not.toHaveProperty("zone");
    }
  });

  test("an all-day event ends on its last day", async () => {
    const allDay = (end: string) => ({
      ...event,
      isAllDay: true,
      start: { dateTime: "2026-03-19T00:00:00", timeZone: "UTC" },
      end: { dateTime: `${end}T00:00:00`, timeZone: "UTC" },
    });
    expect((await facts("event_delete", allDay("2026-03-20")))?.[1]?.value).toBe(
      "Thu 19 Mar 2026, all day",
    );
    expect((await facts("event_delete", allDay("2026-03-21")))?.[1]?.value).toBe(
      "Thu 19 Mar 2026 – Fri 20 Mar 2026, all day",
    );
    // It is a date everywhere, so nothing may move it.
    const { times } = await graph(calendar, {
      "/me/events/e1": { ...allDay("2026-03-20"), originalStartTimeZone: "Tokyo Standard Time" },
    }).review("event_delete", args);
    expect(times).toBeUndefined();
  });

  test("an event that changed isn't the approved one; a guest's answer doesn't count", async () => {
    const { server, review, answers } = graph(calendar, { "/me/events/e1": event });
    const reviewed = { kind: "generic" as const, ...(await review("event_delete", args)) };
    const confirm = () => server.confirmReviewed("event_delete", args, reviewed);
    answers["/me/events/e1"] = {
      ...event,
      attendees: event.attendees
        .toReversed()
        .map((guest) => ({ ...guest, status: { response: "accepted" } })),
    };
    expect(await confirm()).toBe("unchanged");
    for (const change of [
      { subject: "Layoffs" },
      { attendees: [...event.attendees, person("ceo@example.com")] },
      { start: { dateTime: "2026-03-18T13:00:00.0000000", timeZone: "UTC" } },
      { type: "seriesMaster" },
      { isAllDay: true },
    ]) {
      answers["/me/events/e1"] = { ...event, ...change };
      expect(await confirm()).toBe("changed");
    }
  });

  test("deleting for good shows the same as deleting", async () => {
    const { review } = graph(calendar, {
      "/me/events/e1": event,
      "/me/calendar": { name: "Calendar" },
      "/me/calendars/c1": { name: "Team" },
    });
    const forGood = async (path: string) =>
      await review("call_change_operation", { method: "POST", path: `${path}/permanentDelete` });
    // The generic tool's own path is all that says what it does, so it stays on the card.
    const { detailsOnly, ...deleted } = await review("event_delete", args);
    expect(detailsOnly).toEqual(["/path/event-id"]);
    expect(await forGood("/me/events/e1")).toEqual(deleted);
    expect((await forGood("/me/calendars/c1")).affected?.facts[0]?.value).toBe("Team");
    expect((await forGood("/me/calendar")).affected?.facts[0]?.value).toBe("Calendar");
  });

  test("deleting a calendar names it; a new event needs no read", async () => {
    const { review, requests } = graph(calendar, { "/me/calendars/c1": { name: "Team" } });
    expect(await review("event_create", { body: { subject: "x" } })).toEqual({});
    expect(requests).toEqual([]);
    expect(
      await review("call_change_operation", { method: "DELETE", path: "/me/calendars/c1" }),
    ).toEqual({ affected: { facts: [{ label: "Calendar", value: "Team" }] } });
  });
});

describe("Teams", () => {
  const member = (index: number, name = `Person ${index}`) => ({
    id: `member-${index}`,
    userId: `user-${index}`,
    displayName: name,
    email: `p${index}@example.com`,
  });
  const chatArgs = { path: { "chat-id": "19:abc@thread.v2" }, body: { body: { content: "Hi" } } };
  const chatPath = `/chats/${encodeURIComponent("19:abc@thread.v2")}`;

  test("a chat message shows the chat and its members", async () => {
    const { review, requests } = graph(teams, {
      [chatPath]: { topic: null, chatType: "oneOnOne", members: [member(1), member(2)] },
    });
    expect(await review("chat_send", chatArgs)).toEqual({
      affected: {
        facts: [
          { label: "Chat", value: "One-on-one chat", shared: "One-on-one chat" },
          {
            label: "Members",
            value: "Person 1 <p1@example.com>, Person 2 <p2@example.com>",
            shared: "2 people",
          },
        ],
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(requests.map((request) => request.query.get("$expand"))).toEqual(["members"]);
  });

  test("someone joining the chat after the approval stops the message", async () => {
    const members = [member(1), member(2)];
    const { server, review, answers } = graph(teams, {
      [chatPath]: { chatType: "group", members },
    });
    const reviewed = { kind: "generic" as const, ...(await review("chat_send", chatArgs)) };
    const confirm = () => server.confirmReviewed("chat_send", chatArgs, reviewed);
    answers[chatPath] = { chatType: "group", members: members.toReversed() };
    expect(await confirm()).toBe("unchanged");
    answers[chatPath] = { chatType: "group", members: [...members, member(3)] };
    expect(await confirm()).toBe("changed");
  });

  test("a list Graph may have cut says so and isn't compared later", async () => {
    const { review } = graph(teams, {
      [chatPath]: {
        topic: "All hands",
        chatType: "group",
        members: Array.from({ length: 25 }, (_, index) => member(index)),
      },
    });
    const { affected } = await review("chat_send", chatArgs);
    expect(affected).not.toHaveProperty("sha256");
    expect(affected?.facts[0]).toEqual({ label: "Chat", value: "All hands", shared: "Group chat" });
    expect(affected?.facts[1]?.value).toEndWith("(the list may be incomplete)");
    expect(affected?.facts[1]?.shared).toBe("At least 25 people");
  });

  test("a channel message and a reply show the team and channel by name", async () => {
    const channel = `/teams/t1/channels/${encodeURIComponent("19:x@thread.tacv2")}`;
    const path = { "team-id": "t1", "channel-id": "19:x@thread.tacv2" };
    const both = graph(teams, {
      "/teams/t1": { displayName: "Sales" },
      [channel]: { displayName: "General" },
    });
    const named = {
      affected: {
        facts: [
          { label: "Team", value: "Sales" },
          { label: "Channel", value: "General" },
        ],
      },
    };
    expect(await both.review("channel_send", { path, body: {} })).toEqual(named);
    expect(
      await both.review("channel_reply", { path: { ...path, "chatMessage-id": "1" }, body: {} }),
    ).toEqual(named);
    const half = graph(teams, { [channel]: { displayName: "General" }, "/teams/t1": 403 });
    expect(await half.review("channel_send", { path, body: {} })).toEqual({
      affected: { facts: [{ label: "Channel", value: "General" }], unread: ["Team"] },
    });
  });
});
