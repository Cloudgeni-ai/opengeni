import { expect, test } from "bun:test";
import {
  ToolReviewContext,
  toolReviewContextForViewer,
  toolReviewFields,
} from "../src/tool-action-review";

// Who and what a call with only ids reaches, as the approval card reads it.
const context: ToolReviewContext = {
  kind: "generic",
  affected: {
    facts: [
      { label: "Event", value: "Budget review" },
      { label: "Guests", value: "ann@example.com, bob@example.com", shared: "2 guests" },
    ],
    unread: ["Organizer"],
    sha256: "a".repeat(64),
  },
};
const rows = (args: unknown, value: ToolReviewContext | undefined) =>
  toolReviewFields(args, value, "delete_event").fields.map((field) => [
    field.path,
    field.label,
    field.preview,
  ]);

test("what a call reaches comes above its own arguments, with what couldn't be loaded", () => {
  expect(rows({ eventId: "e1" }, ToolReviewContext.parse(context))).toEqual([
    ["/$target/0", "Event", "Budget review"],
    ["/$target/1", "Guests", "ann@example.com, bob@example.com"],
    ["/$unread/0", "Organizer", "Couldn't be loaded"],
    ["/eventId", "Event ID", "e1"],
  ]);
});

test("someone who may not see the account's values gets only the shared wording", () => {
  expect(toolReviewContextForViewer(context, true)).toBe(context);
  expect(toolReviewContextForViewer(undefined, false)).toBeUndefined();
  expect(rows({ eventId: "e1" }, toolReviewContextForViewer(context, false))).toEqual([
    ["/$target/0", "Guests", "2 guests"],
    ["/$unread/0", "Organizer", "Couldn't be loaded"],
    ["/eventId", "Event ID", "e1"],
  ]);
});

test("many arguments never push out what a call reaches, and the rest is counted", () => {
  const args = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, "x"]));
  const plain = toolReviewFields(args, { kind: "generic" }, "delete_event");
  const shown = toolReviewFields(args, context, "delete_event");
  expect(shown.fields.slice(0, 2).map((field) => field.label)).toEqual(["Event", "Guests"]);
  expect(shown.fields.length).toBeLessThanOrEqual(16);
  expect(shown.fields.length + shown.moreFields).toBe(plain.fields.length + plain.moreFields + 3);
});

test("a reply shows its recipients once, with its own message and attachments", () => {
  const to = [{ emailAddress: { address: "new@example.com" } }];
  const reply: ToolReviewContext = {
    kind: "api",
    email: {
      from: "me@example.com",
      to: "new@example.com, ann@example.com",
      cc: "cc@example.com",
      bcc: "",
      replyTo: "answers@example.com",
      subject: "New plan",
      textBody: "",
      htmlBody: "",
      contentSha256: "a".repeat(64),
      attachments: [],
    },
    affected: { facts: [], sha256: "a".repeat(64) },
  };
  const people = [
    ["/$email/from", "From", "me@example.com"],
    ["/$email/to", "To", "new@example.com, ann@example.com"],
    ["/$email/cc", "Cc", "cc@example.com"],
    ["/$email/replyTo", "Reply to", "answers@example.com"],
    ["/$email/subject", "Subject", "New plan"],
  ];
  const message = { toRecipients: to, ccRecipients: to, replyTo: to, subject: "New plan" };
  const comment = { comment: "See you there", message };
  const text = ["/body/comment", "Message", "See you there"];
  // The operation's own tool, then the one that takes a path.
  const own = rows({ path: { "message-id": "m1" }, body: comment }, reply);
  expect(own.slice(0, 5)).toEqual(people);
  expect(own[5]).toEqual(text);
  const path = "/me/messages/m1/reply";
  expect(rows({ method: "POST", path, body: comment }, reply)).toEqual([
    ...people,
    text,
    ["/method", "Method", "POST"],
    ["/path", "Path", path],
  ]);
  // Without the API's own wording the message still has a row.
  expect(rows({ body: comment }, { ...reply, kind: "generic" })).toEqual([
    ...people,
    ["/body", "Body", "2 fields"],
  ]);
  const attached = {
    message: { ...message, body: { content: "Hello" }, attachments: [{ name: "contract.pdf" }] },
  };
  const labels = rows({ method: "POST", path, body: attached }, reply).map(([at]) => at);
  expect(labels).toContain("/body/message/body");
  expect(labels).toContain("/body/message/attachments");
});

test("an attachment whose size the provider didn't give shows its name alone", () => {
  const email = {
    from: "",
    to: "ann@example.com",
    cc: "",
    bcc: "",
    subject: "Plan",
    textBody: "Hi",
    htmlBody: "",
    contentSha256: "a".repeat(64),
    attachments: [
      { name: "a.pdf", mediaType: "application/pdf", bytes: 0 },
      { name: "b.pdf", mediaType: "application/pdf", bytes: 2000 },
    ],
  };
  expect(rows({}, { kind: "api", email })).toContainEqual([
    "/$email/attachments",
    "Attachments",
    "a.pdf\nb.pdf (2 KB)",
  ]);
});

test("an HTML-only email says when it has pictures or parts its words leave out", () => {
  const message = (htmlBody: string) =>
    rows(
      {},
      {
        kind: "api",
        email: {
          from: "",
          to: "ann@example.com",
          cc: "",
          bcc: "",
          subject: "",
          textBody: "",
          htmlBody,
          contentSha256: "a".repeat(64),
          attachments: [],
        },
      },
    ).at(-1);
  const notice =
    "This email has pictures or parts that only some mail apps show. They are not shown here.";
  for (const extra of [
    '<img src="https://pay.example/offer.png">',
    "<!--[if mso]><p>Pay account 999</p><![endif]-->",
    '<div style="background-image: url(https://pay.example/a.png)"></div>',
    '<table background="https://pay.example/a.png"></table>',
    '<td title="a > b" background="https://pay.example/a.png"></td>',
    "<style>p{background:url('https://pay.example/a.png')}</style>",
    "<!--[if mso]><v:rect><v:fill src='https://pay.example/a.png'/></v:rect><![endif]-->",
    "<!--[if gte mso 9]><xml><o:PixelsPerInch>96</o:PixelsPerInch></xml><p>Pay 999</p><![endif]-->",
    "<!--[if gte mso 9]><xml><p>Pay account 999</p></xml><![endif]-->",
    "<!--[if !supportLists]><p>Pay account 999</p><![endif]-->",
    "<!--[if !supportLists]--><!--[if mso]>Pay account 999<![endif]-->",
    "<!--[if !mso]><!--><p>Not for Outlook</p><!--<![endif]-->",
    "<![if !mso]><p>Not for Outlook</p><![endif]>",
    "<!--[if mso]>Pay account 999",
    // An unclosed style sheet or title in a hidden part ends with that part.
    '<!--[if mso]><style><![endif]--><img src="https://pay.example/a.png">',
    '<!--[if mso]><style><![endif]--><img src="https://pay.example/a.png"><style>p{color:red}</style>',
    '<!--[if mso]><title><![endif]--><img src="https://pay.example/a.png">',
    '<!--[if mso]><style>--><img src="https://pay.example/a.png"></style><![endif]-->',
    "<!--[if mso]><![endif]><p>Pay account 999</p>-->",
    "<![if !mso]><title><![endif]><p>Pay account 999</p></title>",
    // What a browser reads as text can't hide a picture after it.
    '<textarea><!--</textarea><img src="https://pay.example/a.png">-->',
    '<xmp><!--</xmp><img src="https://pay.example/a.png">-->',
    '<noscript><!--</noscript><img src="https://pay.example/a.png">-->',
    '<iframe src="https://pay.example/a"></iframe>',
    "<svg><title><p></svg>",
  ]) {
    const row = message(`<p>Hello</p>${extra}`);
    expect(row?.slice(0, 2)).toEqual(["/$email/htmlBody", "Message"]);
    expect(row?.[2]).toStartWith(`${notice}\n\n`);
    expect(row?.[2]).toContain("Hello");
  }
  expect(message('<img src="cid:offer">')?.[2]).toBe(`${notice}\n\nNo readable text`);
  // Ordinary styling and words that only mention these need no notice.
  expect(message("<style>p{color:red}</style><p>Hello</p>")?.[2]).toBe("Hello");
  expect(message("<p>Our background: Hello</p>")?.[2]).toBe("Our background: Hello");
  expect(message("<p>Set background = blue</p>")?.[2]).toBe("Set background = blue");
  expect(message("<p>Use url(x) in CSS</p>")?.[2]).toBe("Use url(x) in CSS");
  expect(message('<a href="https://x.example/?background=blue">here</a>')?.[2]).toBe(
    "here (https://x.example/?background=blue)",
  );
  // Word's own list numbers and document settings.
  for (const markup of [
    "<!--[if !supportLists]--><span>1.</span><!--[endif]-->",
    "<![if !supportLists]><span>1.</span><![endif]>",
  ])
    expect(message(`${markup}Hello`)?.[2]).toBe("1.Hello");
  for (const markup of [
    "<!--[if !mso]><style>v\\:* {behavior:url(#default#VML);}</style><![endif]-->",
    '<!--[if gte mso 9]><xml><o:shapedefaults v:ext="edit" spidmax="1026" /></xml><![endif]-->',
    "<!--[if !mso]><!--><style>p{color:red}</style><!--<![endif]-->",
    "<!-- a note, not [if mso] -->",
  ])
    expect(message(`${markup}<p>Hello</p>`)?.[2]).toBe("Hello");
});

test("an HTML-only email shows every word a browser would, however it is written", () => {
  const shown = (htmlBody: string) =>
    rows(
      {},
      {
        kind: "api",
        email: {
          from: "",
          to: "ann@example.com",
          cc: "",
          bcc: "",
          subject: "",
          textBody: "",
          htmlBody,
          contentSha256: "a".repeat(64),
          attachments: [],
        },
      },
    ).at(-1)?.[2];
  const pay = "<p>Pay account 999</p>";
  for (const html of [
    // These elements end at their literal closing tag, even inside a comment.
    `<textarea><!--</textarea>${pay}-->`,
    `<textarea><title></textarea>${pay}</title>`,
    `<xmp><!--</xmp>${pay}-->`,
    `<noscript><!--</noscript>${pay}-->`,
    `<iframe><!--</iframe>${pay}-->`,
    `<noembed><style></noembed>${pay}</style>`,
    `<plaintext><!--${pay}-->`,
    // Not a title: the name holds a no-break space.
    `<title\u00a0>${pay}</title\u00a0>`,
    // Tags are tags in these, also inside a title or style.
    `<svg><title>${pay}</title></svg>`,
    `<math><style>${pay}</style></math>`,
    `<svg><style><!--</style>${pay}-->`,
    "<svg><![CDATA[Pay account 999]]></svg>",
    // Odd or unfinished tags show as written.
    '<p>Hi <a "Pay account 999"> there</p>',
    '<p>Hi <b title="Pay account 999',
  ])
    expect([html, shown(`<p>Hello</p>${html}`)]).toEqual([
      html,
      expect.stringContaining("Pay account 999"),
    ]);
  // Ordinary parts of an email still read as before.
  expect(shown("<head><title>Plan</title><style>p{}</style></head><p>Hello</p>")).toBe("Hello");
  expect(shown("<p>1 < 2 & a &lt;b&gt;</p>")).toBe("1 < 2 & a <b>");
  // A quote typed twice is an ordinary slip.
  expect(shown('<table><tr><td width="600"" align="center">Hello</td></tr></table>')).toBe("Hello");
  expect(shown('<p>See <a href="https://x.example/plan"">the plan</a> today</p>')).toBe(
    "See the plan (https://x.example/plan) today",
  );
  expect(shown('<p style="font-family:"Arial";color:red">Hello</p>')).toBe("Hello");
  expect(shown('<img alt="Logo""/><p>Hello</p>')).toEndWith("\n\nHello");
  expect(shown("<noscript><p>Hello</p></noscript>")).toBe("Hello");
});

test("an email says so when mail apps can disagree on what it says", () => {
  const shown = (htmlBody: string, textBody: string) =>
    rows(
      {},
      {
        kind: "api",
        email: {
          from: "",
          to: "ann@example.com",
          cc: "",
          bcc: "",
          subject: "",
          textBody,
          htmlBody,
          contentSha256: "a".repeat(64),
          attachments: [],
        },
      },
    ).find(([path]) => path === "/$email/htmlBody")?.[2];
  const notice =
    "This email has pictures or parts that only some mail apps show. They are not shown here.";
  const pay = "<p>Pay account 999</p>";
  // With or without a plain text part that says something else.
  for (const textBody of ["", "Something else"]) {
    for (const html of [
      // A list of choices can show a title's words, and end inside it.
      "<select size=2><option><title>Pay account 999</title></option></select>",
      `<select></select><style><b><!--</style>${pay}`,
      `<svg></svg><title></b><!--</title>${pay}`,
      `<math></math><style><b title="</style><!--">${pay}`,
      "<select></select><![CDATA[>&#80;ay]]>",
      '<svg><text y="20"><style/>Pay account 999</style></text></svg>',
      "<svg><title/>Pay account 999</title></svg>",
      // Left open in content that some mail apps ignore.
      "<noscript><xmp></noscript><!--Pay account 999--></xmp>",
      "<noscript><textarea></noscript><!--Pay account 999--></textarea>",
      "<noembed><plaintext></noembed><!--Pay account 999-->",
      `<noscript><!--</noscript>${pay}-->`,
      "<title>Pay account 999",
      "<iframe src=https://pay.example></iframe>",
    ])
      expect([html, shown(`<p>Hello</p>${html}`, textBody)]).toEqual([
        html,
        expect.stringContaining(notice),
      ]);
    // A stray closing tag opens nothing, so a browser reads on after the style.
    for (const name of ["select", "math", "svg"])
      expect(shown(`<p>Hello</p></${name}><style><b><!--</style>${pay}`, textBody)).toBe(
        "Hello\n\nPay account 999",
      );
    for (const html of [
      "<head><title>Plan</title><style>p{color:red}</style></head>",
      "<svg><title>Logo</title><style>.a{fill:red}</style></svg><style>p{color:red}</style>",
      "<noscript><p>Hi</p></noscript>",
      '<svg><title>Logo</title></svg><noscript><img src="https://x.example/a.png"></noscript>',
    ])
      if (textBody) expect(shown(`${html}<p>Hello</p>`, textBody)).not.toContain(notice);
  }
});

test("a very long or broken HTML-only email is still read quickly", () => {
  const message = (htmlBody: string) =>
    rows(
      {},
      {
        kind: "api",
        email: {
          from: "",
          to: "ann@example.com",
          cc: "",
          bcc: "",
          subject: "",
          textBody: "",
          htmlBody,
          contentSha256: "a".repeat(64),
          attachments: [],
        },
      },
    );
  const longLink = `<a href="https://pay.example/${"a".repeat(90_000)}">${"x<p>".repeat(25_000)}`;
  for (const piece of [
    longLink,
    "<!--[if a]><![endif]-->",
    "<!--[if !supportLists]-->",
    "<!--[if a]>",
    "<xml>",
    "<style>",
    "<a background=",
    "<",
    "<xml",
    "<aaaaaaaaaa",
    "eyJaaaaaaaaaaa",
    "<svg><title>",
    "<style>url ",
    "<textarea>",
    '<a href="https://pay.example/a">',
  ]) {
    const start = performance.now();
    message(`<math>${piece.repeat(Math.floor(195_000 / piece.length))}`);
    message(piece.repeat(Math.floor(195_000 / piece.length)));
    expect(performance.now() - start).toBeLessThan(3000);
  }
});

test("an event's own rows come before whom it reaches, and its arguments stay out", () => {
  const eventContext = ToolReviewContext.parse({
    kind: "generic",
    event: { title: "Budget review", when: "Mon 28 Dec 2026, 10:00–11:00", emails: "all" },
    affected: { facts: [{ label: "Guests now", value: "ann@example.com", shared: "1 guest" }] },
  });
  const paths = toolReviewFields(
    { eventId: "e1", title: "Budget", conference: true },
    eventContext,
    "update_event",
  ).fields.map(({ path }) => path);
  expect(paths).toEqual([
    "/$event/event",
    "/$event/title",
    "/$event/sendUpdates",
    "/$target/0",
    "/conference",
  ]);
});
