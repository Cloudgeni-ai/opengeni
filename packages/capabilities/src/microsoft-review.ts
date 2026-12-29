import {
  reviewAllDay,
  reviewInstant,
  reviewTime,
  reviewTimeZone,
  type ToolReviewContext,
  type ToolReviewTime,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";

import {
  boundedReviewList,
  UNREAD_RECIPIENTS,
  reviewAddress,
  reviewCount,
  reviewEmailSamples,
  reviewEventFacts,
  reviewLine,
  reviewText,
  type ReviewEmailSample,
  type ToolReviewFact,
} from "./review-facts";
import { canonicalJson, sha256Hex } from "./revision";

/**
 * Who and what a Microsoft Graph call reaches when it names only an id: the
 * recipients of a draft or reply, the guests of an event, the members of a
 * chat. Read with the call's own account and existing access before a person
 * approves it, and once more right before it runs. A call that works on one
 * email or folder says which: its id fixes that, so it isn't read again.
 */

/** A call as it will be sent: the concrete path below the Graph base URL. */
export type MicrosoftReviewCall = {
  definitionId: string;
  method: string;
  path: string;
  /** The names of the path's own parameters ("message-id"). */
  pathParameters?: readonly string[];
  body?: unknown;
};

/** Reads one Graph object; rejects unless Graph answers with it. */
export type MicrosoftReviewGet = (
  path: string,
  query?: Record<string, string>,
) => Promise<Record<string, unknown>>;

export type MicrosoftReviewReader = {
  /** What the card says when the read fails or takes too long. */
  unread: () => Partial<ToolReviewContext>;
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
/** Any other call that works on one message, or on what it holds. */
const MAIL_MESSAGE =
  /^(\/me\/(?:.+\/)?messages\/([^/]+))(?:\/(?:microsoft\.graph\.)?([^/]+)(?:\/.*)?)?$/iu;
const MAIL_FOLDER =
  /^(\/me\/mailfolders\/[^/]+(?:\/childfolders\/[^/]+)*)(?:\/(?:microsoft\.graph\.)?(move|copy|permanentdelete|childfolders|messages))?$/iu;
const CALENDAR_EVENT =
  /^(\/me\/(?:.+\/)?(?:events|instances|calendarview|exceptionoccurrences)\/[^/]+)(?:\/(?:microsoft\.graph\.)?(accept|tentativelyaccept|decline|cancel|forward|permanentdelete))?$/iu;
const CALENDAR =
  /^(\/me\/(?:.+\/)?(?:calendars\/[^/]+|calendar))(?:\/(?:microsoft\.graph\.)?(permanentdelete))?$/iu;
const CHANNEL_MESSAGE = /^(\/teams\/[^/]+)(\/channels\/[^/]+)\/messages(?:\/[^/]+\/replies)?$/iu;
const CHAT_MESSAGE = /^(\/chats\/[^/]+)\/messages$/iu;

/** The reader for a call, or null when its own arguments already say what it reaches. */
export function microsoftReviewReader(call: MicrosoftReviewCall): MicrosoftReviewReader | null {
  const method = call.method.toLowerCase();
  const unread = (label: string) => () => ({ affected: { facts: [], unread: [label] } });
  if (call.definitionId === "microsoft-outlook-mail") {
    const match = method === "post" ? MAIL_ACTION.exec(call.path) : null;
    if (!match) return method === "get" ? null : mailChangeReader(call, method);
    const message = match[1]!;
    const action = match[2]!.toLowerCase();
    return {
      unread: unread(UNREAD_RECIPIENTS),
      read: async (get) =>
        action === "send"
          ? await readDraft(get, message)
          : await readReply(get, message, action === "replyall", call.body),
    };
  }
  if (call.definitionId === "microsoft-outlook-calendar") {
    const calendar = CALENDAR.exec(call.path);
    if (calendar && method === (calendar[2] ? "post" : "delete"))
      return {
        unread: unread("Calendar"),
        read: async (get) => await readCalendar(get, calendar[1]!),
      };
    const match = CALENDAR_EVENT.exec(call.path);
    const action = match?.[2]?.toLowerCase();
    const reaches = action ? method === "post" : method === "patch" || method === "delete";
    if (!match || !reaches) return null;
    const ids = pathIds(call, "event-id");
    const named = ids.length > 0 ? { detailsOnly: ids } : {};
    return {
      unread: () => ({ ...unread("Event")(), ...named }),
      read: async (get) => ({ ...(await readEvent(get, match[1]!, action ?? method)), ...named }),
    };
  }
  if (call.definitionId === "microsoft-teams" && method === "post") {
    const channel = CHANNEL_MESSAGE.exec(call.path);
    if (channel)
      return {
        unread: unread("Channel"),
        read: async (get) => await readChannel(get, channel[1]!, channel[2]!),
      };
    const chat = CHAT_MESSAGE.exec(call.path);
    if (chat)
      return {
        unread: unread("Chat members"),
        read: async (get) => await readChat(get, chat[1]!),
      };
  }
  return null;
}

type Sender = ReviewEmailSample["from"];

/** Where the call's own path holds these ids; the card names them in words instead. */
const pathIds = (call: MicrosoftReviewCall, ...names: string[]) =>
  (call.pathParameters ?? [])
    .filter((name) => names.some((id) => id.toLowerCase() === name.toLowerCase()))
    .map((name) => `/path/${name}`);

/** An id Graph takes in a path as it is; anything else isn't read. */
const FOLDER_ID = /^[A-Za-z0-9_=+-]{1,1024}$/;

/**
 * Which email or folder a call works on, and where it moves or copies it.
 * Each is read on its own, so one that can't be read doesn't hide the other.
 */
function mailChangeReader(call: MicrosoftReviewCall, method: string): MicrosoftReviewReader | null {
  const message = MAIL_MESSAGE.exec(call.path);
  const folder = message ? null : MAIL_FOLDER.exec(call.path);
  if (!message && !folder) return null;
  const action = (message?.[3] ?? folder?.[2])?.toLowerCase();
  // A folder itself takes no POST, and what it holds is only added to by one.
  if (folder && (action ? method !== "post" : method !== "patch" && method !== "delete"))
    return null;
  const moves = method === "post" && (action === "move" || action === "copy");
  const targets = moves
    ? Object.entries(isRecord(call.body) ? call.body : {}).filter(
        ([key]) => key.toLowerCase() === "destinationid",
      )
    : [];
  // Spelled more than once, nothing says which one Graph follows.
  const target = targets.length === 1 ? targets[0]![1] : undefined;
  const ids = [
    ...pathIds(call, "message-id", "mailFolder-id"),
    ...targets.map(([key]) => `/body/${key}`),
  ];
  const namedInWords = ids.length > 0 ? { detailsOnly: ids } : {};
  const id = message ? decodeURIComponent(message[2]!) : "";
  let email: ReviewEmailSample | undefined;
  let name: string | undefined;
  let destination: string | undefined;
  const context = (): Partial<ToolReviewContext> => {
    const facts: ToolReviewFact[] = [];
    const unread: string[] = [];
    // Everyone who may approve it must see what it is, as they see the email.
    const say = (label: string, value: string | undefined) => {
      if (value === undefined) unread.push(label);
      else facts.push({ label, value, shared: value });
    };
    if (folder) say("Folder", name);
    if (targets.length > 0) say("To folder", destination);
    return {
      ...(message ? reviewEmailSamples([email ?? { id, unread: "message" }]) : {}),
      ...(facts.length + unread.length > 0
        ? { affected: { facts, ...(unread.length > 0 ? { unread } : {}) } }
        : {}),
      ...namedInWords,
    };
  };
  return {
    unread: context,
    read: async (get) => {
      await Promise.allSettled([
        message &&
          // Never its text: the card only says which email it is.
          get(message[1]!, { $select: "subject,from,receivedDateTime" }).then((found) => {
            email = {
              id,
              subject: found.subject,
              from: isRecord(found.from) ? (found.from.emailAddress as Sender) : null,
              at: reviewInstant(found.receivedDateTime, "UTC"),
            };
          }),
        folder &&
          readFolder(get, folder[1]!, method === "delete" || action === "permanentdelete").then(
            (found) => {
              name = found;
            },
          ),
        typeof target === "string" &&
          FOLDER_ID.test(target) &&
          readFolder(get, `/me/mailFolders/${encodeURIComponent(target)}`, false).then((found) => {
            destination = found;
          }),
      ]);
      return context();
    },
  };
}

/** A folder by name; one that goes also says what goes with it. */
async function readFolder(get: MicrosoftReviewGet, path: string, goes: boolean): Promise<string> {
  const folder = await get(path, {
    $select: goes ? "displayName,totalItemCount,childFolderCount" : "displayName",
  });
  const name = reviewLine(folder.displayName, 120) || "(No name)";
  if (!goes) return name;
  const count = (value: unknown, one: string, many: string) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? [reviewCount(value, one, many)]
      : [];
  const holds = [
    ...count(folder.totalItemCount, "email", "emails"),
    ...count(folder.childFolderCount, "subfolder", "subfolders"),
  ];
  return holds.length > 0 ? `${name} (${holds.join(", ")})` : name;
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
    $select:
      "subject,start,end,isAllDay,originalStartTimeZone,attendees,organizer,isOrganizer,type",
  });
  const when = eventWhen(event);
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
    ...(when.time ? { times: [when.time] } : {}),
    affected: {
      facts: reviewEventFacts(
        {
          title: event.subject,
          when: when.text,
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

/**
 * When an event is, in its own zone. Graph gives its times in UTC unless a
 * request asks otherwise, and names the zone it was made in beside them. One
 * made in a zone nobody else knows reads in UTC, and says so.
 */
function eventWhen(event: Record<string, unknown>): { text: string; time?: ToolReviewTime } {
  const written = (value: unknown) => (isRecord(value) ? value.dateTime : undefined);
  if (event.isAllDay === true) {
    const day = (value: unknown) =>
      /^\d{4}-\d{2}-\d{2}(?=T)/u.exec(reviewText(written(value)))?.[0] ?? "";
    // An all-day event ends at midnight after its last day.
    const end = Date.parse(`${day(event.end)}T00:00:00Z`) - 86_400_000;
    return {
      text: reviewAllDay(
        day(event.start),
        Number.isFinite(end) ? new Date(end).toISOString().slice(0, 10) : undefined,
      ),
    };
  }
  const at = (value: unknown) =>
    reviewInstant(
      written(value),
      reviewTimeZone(isRecord(value) ? value.timeZone : undefined) ?? "UTC",
    );
  const start = at(event.start);
  if (start === undefined) return { text: "" };
  const time = reviewTime(start, at(event.end), reviewTimeZone(event.originalStartTimeZone));
  return time ? { text: time.text, time } : { text: "" };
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
