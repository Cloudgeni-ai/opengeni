import type { ToolReviewContext } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";

import {
  boundedReviewList,
  UNREAD_RECIPIENTS,
  reviewAddress,
  reviewCount,
  reviewEventFacts,
  reviewLine,
  reviewText,
  type ToolReviewFact,
} from "./review-facts";
import { canonicalJson, sha256Hex } from "./revision";

/**
 * Who and what a Microsoft Graph call reaches when it names only an id: the
 * recipients of a draft or reply, the guests of an event, the members of a
 * chat. Read with the call's own account and existing access before a person
 * approves it, and once more right before it runs.
 */

/** A call as it will be sent: the concrete path below the Graph base URL. */
export type MicrosoftReviewCall = {
  definitionId: string;
  method: string;
  path: string;
  body?: unknown;
};

/** Reads one Graph object; rejects unless Graph answers with it. */
export type MicrosoftReviewGet = (
  path: string,
  query?: Record<string, string>,
) => Promise<Record<string, unknown>>;

export type MicrosoftReviewReader = {
  /** What the card says could not be loaded when the read fails. */
  unread: string;
  read: (get: MicrosoftReviewGet) => Promise<Partial<ToolReviewContext>>;
};

const BODY_LIMIT = 262_144;
const ADDRESSES_LIMIT = 32_000;
const ATTACHMENTS_LIMIT = 100;
/** Names nothing private, so everyone who can decide reads it. */
const MORE_ATTACHMENTS = "This draft has more attachments than are listed.";
/** Graph returns at most this many chat members with a chat, without saying more exist. */
const EXPANDED_MEMBERS_LIMIT = 25;

const MAIL_ACTION =
  /^(\/me\/(?:.+\/)?messages\/[^/]+)\/(?:microsoft\.graph\.)?(send|reply|replyall)$/iu;
const CALENDAR_EVENT =
  /^(\/me\/(?:.+\/)?(?:events|instances|calendarview|exceptionoccurrences)\/[^/]+)(?:\/(?:microsoft\.graph\.)?(accept|tentativelyaccept|decline|cancel|forward|permanentdelete))?$/iu;
const CALENDAR =
  /^(\/me\/(?:.+\/)?(?:calendars\/[^/]+|calendar))(?:\/(?:microsoft\.graph\.)?(permanentdelete))?$/iu;
const CHANNEL_MESSAGE = /^(\/teams\/[^/]+)(\/channels\/[^/]+)\/messages(?:\/[^/]+\/replies)?$/iu;
const CHAT_MESSAGE = /^(\/chats\/[^/]+)\/messages$/iu;

/** The reader for a call, or null when its own arguments already say what it reaches. */
export function microsoftReviewReader(call: MicrosoftReviewCall): MicrosoftReviewReader | null {
  const method = call.method.toLowerCase();
  if (call.definitionId === "microsoft-outlook-mail" && method === "post") {
    const match = MAIL_ACTION.exec(call.path);
    if (!match) return null;
    const message = match[1]!;
    const action = match[2]!.toLowerCase();
    return {
      unread: UNREAD_RECIPIENTS,
      read: async (get) =>
        action === "send"
          ? await readDraft(get, message)
          : await readReply(get, message, action === "replyall", call.body),
    };
  }
  if (call.definitionId === "microsoft-outlook-calendar") {
    const calendar = CALENDAR.exec(call.path);
    if (calendar && method === (calendar[2] ? "post" : "delete"))
      return { unread: "Calendar", read: async (get) => await readCalendar(get, calendar[1]!) };
    const match = CALENDAR_EVENT.exec(call.path);
    const action = match?.[2]?.toLowerCase();
    const reaches = action ? method === "post" : method === "patch" || method === "delete";
    if (!match || !reaches) return null;
    return {
      unread: "Event",
      read: async (get) => await readEvent(get, match[1]!, action ?? method),
    };
  }
  if (call.definitionId === "microsoft-teams" && method === "post") {
    const channel = CHANNEL_MESSAGE.exec(call.path);
    if (channel)
      return {
        unread: "Channel",
        read: async (get) => await readChannel(get, channel[1]!, channel[2]!),
      };
    const chat = CHAT_MESSAGE.exec(call.path);
    if (chat) return { unread: "Chat members", read: async (get) => await readChat(get, chat[1]!) };
  }
  return null;
}

type Address = { name: string; address: string };

function graphAddress(value: unknown): Address | null {
  const email = isRecord(value) && isRecord(value.emailAddress) ? value.emailAddress : null;
  const address = reviewLine(email?.address, 320);
  const name = reviewLine(email?.name, 120);
  return address || name ? { name, address } : null;
}

function graphAddresses(value: unknown): Address[] {
  return Array.isArray(value)
    ? value.map(graphAddress).filter((entry): entry is Address => entry !== null)
    : [];
}

const addressKey = (entry: Address) => (entry.address || entry.name).toLowerCase();
/** Who is addressed, whatever order and letter case Graph answers with. */
const addressKeys = (entries: readonly Address[]) => entries.map(addressKey).sort();

const shownAddresses = (entries: readonly Address[]) =>
  boundedReviewList(
    entries.map((entry) => reviewAddress(entry.name, entry.address)),
    ADDRESSES_LIMIT,
  );

async function readDraft(
  get: MicrosoftReviewGet,
  path: string,
): Promise<Partial<ToolReviewContext>> {
  const [message, list] = await Promise.all([
    get(path, {
      $select: "from,toRecipients,ccRecipients,bccRecipients,replyTo,subject,body",
    }),
    get(`${path}/attachments`, { $select: "id,name,contentType,size" }),
  ]);
  const from = graphAddress(message.from);
  const to = graphAddresses(message.toRecipients);
  const cc = graphAddresses(message.ccRecipients);
  const bcc = graphAddresses(message.bccRecipients);
  const replyTo = graphAddresses(message.replyTo);
  const body = isRecord(message.body) ? message.body : {};
  const content = reviewText(body.content);
  const html = typeof body.contentType === "string" && body.contentType.toLowerCase() === "html";
  const attachments = (Array.isArray(list.value) ? list.value : []).filter(isRecord);
  const moreAttachments =
    attachments.length > ATTACHMENTS_LIMIT || list["@odata.nextLink"] !== undefined;
  const sha256 = sha256Hex(
    canonicalJson({
      from: from && addressKey(from),
      to: addressKeys(to),
      cc: addressKeys(cc),
      bcc: addressKeys(bcc),
      replyTo: addressKeys(replyTo),
      subject: reviewText(message.subject),
      body: content,
      html,
      attachments: attachments
        .map(({ id, name, contentType, size }) => canonicalJson({ id, name, contentType, size }))
        .sort(),
      moreAttachments,
    }),
  );
  const shownBody = shortened(content, html);
  return {
    email: {
      from: from ? reviewAddress(from.name, from.address) : "",
      to: shownAddresses(to),
      cc: shownAddresses(cc),
      bcc: shownAddresses(bcc),
      ...(replyTo.length > 0 ? { replyTo: shownAddresses(replyTo) } : {}),
      subject: reviewLine(message.subject, 2_000),
      textBody: html ? "" : shownBody,
      htmlBody: html ? shownBody : "",
      contentSha256: sha256,
      attachments: attachments.slice(0, ATTACHMENTS_LIMIT).map((attachment) => ({
        name: reviewLine(attachment.name) || "(Unnamed attachment)",
        mediaType: reviewLine(attachment.contentType) || "application/octet-stream",
        bytes:
          typeof attachment.size === "number" &&
          Number.isSafeInteger(attachment.size) &&
          attachment.size > 0
            ? attachment.size
            : 0,
      })),
    },
    affected: {
      facts: moreAttachments
        ? [{ label: "More attachments", value: MORE_ATTACHMENTS, shared: MORE_ATTACHMENTS }]
        : [],
      sha256,
    },
  };
}

function shortened(content: string, html: boolean): string {
  if (content.length <= BODY_LIMIT) return content;
  const note = "This message is too long to show in full. Only its start is shown.";
  const lead = html ? `<p><strong>${note}</strong></p>` : `${note}\n\n`;
  // Cutting between a surrogate pair would leave half a character.
  return lead + reviewText(content.slice(0, BODY_LIMIT - lead.length));
}

async function readReply(
  get: MicrosoftReviewGet,
  path: string,
  all: boolean,
  body: unknown,
): Promise<Partial<ToolReviewContext>> {
  const added = addedRecipients(body);
  // A MIME reply carries its recipients inside encoded text.
  if (!added) throw new Error("The reply's own recipients can't be read");
  const [message, me] = await Promise.all([
    get(path, { $select: "from,toRecipients,ccRecipients,replyTo,subject" }),
    // Only used to leave the person out of their own reply-all.
    get("/me", { $select: "mail,userPrincipalName" }).catch(() => null),
  ]);
  const own = new Set(
    [me?.mail, me?.userPrincipalName]
      .map((address) => reviewLine(address, 320).toLowerCase())
      .filter(Boolean),
  );
  const from = graphAddress(message.from);
  const replyTo = graphAddresses(message.replyTo);
  const originalTo = graphAddresses(message.toRecipients);
  const originalCc = graphAddresses(message.ccRecipients);
  const others = (entries: Address[]) => entries.filter((entry) => !own.has(addressKey(entry)));
  const fromSelf = from !== null && own.has(addressKey(from));
  const seen = new Set<string>();
  const unique = (entries: Address[]) =>
    entries.filter((entry) => {
      const key = addressKey(entry);
      return seen.has(key) ? false : Boolean(seen.add(key));
    });
  const to = unique([
    // Whom the agent added comes first, where a long list can't cut them off.
    ...added.to,
    // Graph answers an original's reply-to addresses instead of its sender.
    ...(replyTo.length > 0 ? replyTo : from ? [from] : []),
    // A reply to one's own sent message goes to the people it was sent to.
    ...(all || fromSelf ? others(originalTo) : []),
  ]);
  const cc = unique([...added.cc, ...(all ? others(originalCc) : [])]);
  const subject = reviewLine(message.subject, 2_000);
  const ownAddress = reviewLine(me?.mail, 320) || reviewLine(me?.userPrincipalName, 320);
  const sha256 = sha256Hex(
    canonicalJson({
      from: from && addressKey(from),
      replyTo: addressKeys(replyTo),
      to: addressKeys(originalTo),
      cc: addressKeys(originalCc),
      subject: reviewText(message.subject),
    }),
  );
  return {
    email: {
      from: added.from ? reviewAddress(added.from.name, added.from.address) : ownAddress,
      to: shownAddresses(to),
      cc: shownAddresses(cc),
      bcc: shownAddresses(unique(added.bcc)),
      ...(added.replyTo.length > 0 ? { replyTo: shownAddresses(added.replyTo) } : {}),
      subject: added.subject ?? (/^re:/iu.test(subject) ? subject : `RE: ${subject}`.trim()),
      // The reply's own words are in the call; the original isn't what is sent.
      textBody: "",
      htmlBody: "",
      contentSha256: sha256,
      attachments: [],
    },
    affected: { facts: [], sha256 },
  };
}

type AddedRecipients = {
  from?: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject?: string;
};

/**
 * What the call itself adds to a reply. Graph reads property names without
 * regard to case, so every spelling counts. Null when any of it can't be read.
 */
function addedRecipients(body: unknown): AddedRecipients | null {
  const added: AddedRecipients = { to: [], cc: [], bcc: [], replyTo: [] };
  if (body === undefined || body === null) return added;
  if (!isRecord(body)) return null;
  const address = (value: unknown): Address | null => {
    const [email] = property(value, "emailAddress");
    const [shown] = property(email, "address");
    const [name] = property(email, "name");
    const entry = { name: reviewLine(name, 120), address: reviewLine(shown, 320) };
    return entry.address ? entry : null;
  };
  for (const message of property(body, "message")) {
    if (message === null) continue;
    if (!isRecord(message)) return null;
    for (const [name, list] of [
      ["toRecipients", added.to],
      ["ccRecipients", added.cc],
      ["bccRecipients", added.bcc],
      ["replyTo", added.replyTo],
    ] as const) {
      for (const value of property(message, name)) {
        if (value === null) continue;
        if (!Array.isArray(value)) return null;
        for (const entry of value) {
          const read = address(entry);
          if (!read) return null;
          list.push(read);
        }
      }
    }
    for (const value of property(message, "from")) {
      if (value === null) continue;
      const read = address(value);
      if (!read) return null;
      added.from = read;
    }
    for (const value of property(message, "subject")) {
      if (value === null) continue;
      if (typeof value !== "string") return null;
      added.subject = reviewLine(value, 2_000);
    }
  }
  return added;
}

function property(value: unknown, name: string): unknown[] {
  return isRecord(value)
    ? Object.entries(value)
        .filter(([key]) => key.toLowerCase() === name.toLowerCase())
        .map(([, entry]) => entry)
    : [];
}

async function readCalendar(
  get: MicrosoftReviewGet,
  path: string,
): Promise<Partial<ToolReviewContext>> {
  const calendar = await get(path, { $select: "name" });
  // The id in the call fixes which calendar goes, so there is nothing to check again.
  return {
    affected: {
      facts: [{ label: "Calendar", value: reviewLine(calendar.name) || "(No name)" }],
    },
  };
}

async function readEvent(
  get: MicrosoftReviewGet,
  path: string,
  action: string,
): Promise<Partial<ToolReviewContext>> {
  const event = await get(path, {
    $select: "subject,start,end,isAllDay,attendees,organizer,isOrganizer,type",
  });
  const organizer = graphAddress(event.organizer);
  // A response tells only the organizer; a forward names its people itself.
  const reachesGuests = ["patch", "delete", "permanentdelete", "cancel"].includes(action);
  const recurring = event.type === "seriesMaster";
  const guests = graphAddresses(event.attendees).filter(
    (guest) => !organizer || addressKey(guest) !== addressKey(organizer),
  );
  const time = (value: unknown) =>
    isRecord(value) ? { dateTime: value.dateTime, timeZone: value.timeZone } : null;
  return {
    affected: {
      facts: reviewEventFacts(
        {
          title: event.subject,
          when: eventWhen(event),
          recurring,
          ...(event.isOrganizer !== true && organizer ? { organizer } : {}),
          ...(reachesGuests ? { guests } : {}),
        },
        action === "patch",
      ),
      sha256: sha256Hex(
        canonicalJson({
          subject: reviewText(event.subject),
          start: time(event.start),
          end: time(event.end),
          allDay: event.isAllDay === true,
          recurring,
          organizer: organizer && addressKey(organizer),
          ...(reachesGuests ? { guests: addressKeys(guests) } : {}),
        }),
      ),
    },
  };
}

/** Graph gives event times in UTC unless a request asks otherwise. */
function eventWhen(event: Record<string, unknown>): string {
  const read = (value: unknown) => {
    const match =
      isRecord(value) && typeof value.dateTime === "string"
        ? /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/u.exec(value.dateTime)
        : null;
    return match ? { day: match[1]!, time: match[2]! } : null;
  };
  const start = read(event.start);
  const end = read(event.end);
  if (!start) return "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
    new Date(`${start.day}T00:00:00Z`).getUTCDay()
  ];
  const lead = weekday ? `${weekday} ${start.day}` : start.day;
  if (event.isAllDay === true) {
    // An all-day event ends at midnight after its last day.
    const last = end
      ? new Date(Date.parse(`${end.day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
      : start.day;
    return last > start.day ? `${lead} to ${last} (all day)` : `${lead} (all day)`;
  }
  const zone = reviewLine((event.start as Record<string, unknown>).timeZone, 64) || "UTC";
  if (!end) return `${lead} ${start.time} (${zone})`;
  return `${lead} ${start.time} to ${end.day === start.day ? "" : `${end.day} `}${end.time} (${zone})`;
}

async function readChannel(
  get: MicrosoftReviewGet,
  team: string,
  channel: string,
): Promise<Partial<ToolReviewContext>> {
  const name = async (label: string, path: string): Promise<ToolReviewFact | string> => {
    const value = await get(path, { $select: "displayName" }).then(
      (found) => reviewLine(found.displayName),
      () => "",
    );
    return value ? { label, value } : label;
  };
  const read = await Promise.all([name("Team", team), name("Channel", `${team}${channel}`)]);
  const unread = read.filter((entry): entry is string => typeof entry === "string");
  // The ids in the call fix where the message goes, so there is nothing to check again.
  return {
    affected: {
      facts: read.filter((entry): entry is ToolReviewFact => typeof entry !== "string"),
      ...(unread.length > 0 ? { unread } : {}),
    },
  };
}

const CHAT_TYPES: Readonly<Record<string, string>> = {
  oneOnOne: "One-on-one chat",
  group: "Group chat",
  meeting: "Meeting chat",
};

async function readChat(
  get: MicrosoftReviewGet,
  path: string,
): Promise<Partial<ToolReviewContext>> {
  const chat = await get(path, { $expand: "members" });
  if (!Array.isArray(chat.members)) throw new Error("The chat's members were not returned");
  const members = chat.members.filter(isRecord);
  const type = (typeof chat.chatType === "string" && CHAT_TYPES[chat.chatType]) || "Chat";
  const partial =
    members.length >= EXPANDED_MEMBERS_LIMIT || chat["members@odata.nextLink"] !== undefined;
  const names = members.map(
    (member) => reviewAddress(member.displayName, member.email) || "(Unknown member)",
  );
  const count = reviewCount(members.length, "person", "people");
  return {
    affected: {
      facts: [
        { label: "Chat", value: reviewLine(chat.topic) || type, shared: type },
        {
          label: "Members",
          value: partial
            ? `${boundedReviewList(names, 900)} (the list may be incomplete)`
            : boundedReviewList(names, 1000) || "No members",
          shared: partial ? `At least ${count}` : count,
        },
      ],
      // A list that may be incomplete can't show whether someone joined.
      ...(partial
        ? {}
        : {
            sha256: sha256Hex(
              canonicalJson(
                members.map((member) => reviewText(member.userId) || reviewText(member.id)).sort(),
              ),
            ),
          }),
    },
  };
}
