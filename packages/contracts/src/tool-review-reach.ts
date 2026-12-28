// Who a tool action reaches, read from its saved review. Every surface that can
// approve without the full card reads it here: the web and phone inbox, and
// the desktop's and phone's notifications, so none of them approves an action
// another would hold back. Pure: no wording, no DOM.
import { toolKnownToReachNobody } from "./approvable-unseen";
import type { ToolActionReview } from "./tool-action-review";

/** The tool a settings-through-chat action calls; its card asks a plain question. */
export const APP_ACTION_TOOL_NAME = "admin_action_call";

type ReviewField = ToolActionReview["fields"][number];
const plain = (part: string) => part.toLowerCase().replace(/[^a-z]/g, "");
/** "to_recipients" and "toRecipients" are both "torecipients". */
const fieldName = (field: ReviewField) => plain(field.key ?? field.path.split("/").pop() ?? "");

const PERSON_SUFFIX = "(e?mails?|address(es)?|e?mailaddress(es)?|recipients?|list|ids?|userids?)?";
/** A field naming who gets the action, whatever a tool calls it: "to", "toRecipients", "attendees". */
const MAIN_PEOPLE_FIELD = new RegExp(
  `^((send|e?mail)?to|(add|remove|optional|required|additional|to|e?mail)?(recipient|attendee|invitee|guest|participant|signer)s?)${PERSON_SUFFIX}$`,
);
/** A field naming who gets a copy or the answer. It never says who the action is for. */
const OTHER_PEOPLE_FIELD = new RegExp(
  `^(add|remove|e?mail)?(cc|bcc|replyto)(recipient)?s?${PERSON_SUFFIX}$`,
);
const EMAIL_FIELD = /^e?mail(address(es)?|s)?$/;
const CHANNEL_FIELDS = new Set(["channel", "channelid", "channelname"]);
/** A "channel" that says how a message goes, not where. */
const DELIVERY_KIND = /^(e?mail|sms|text|push|whatsapp|voice|in[ _-]?app|none)$/i;
/** Where a message goes when its tool names a chat or a user instead of an address. */
const DESTINATION_FIELD =
  /^((to)?(chat|space|room|conversation|session|user|phone|phonenumber)(id|name)?s?|tonumbers?|(to)?receive(r|rid|id)s?)$/;
/** Who a file or record is shared with, and what they may do with it. */
const SHARE_FIELD = /^(type|roles?|scope|domain|allowfilediscovery)$/;
/** What a public reply says and answers. */
const PUBLIC_REPLY_FIELD = /^(text|inreplytoid)$/;
/** What the people named are sent or invited to. */
const SUBJECT_FIELDS = new Set(["subject", "title", "start", "end"]);
/** What an event is called and when it is, as calendar tools name them. */
const EVENT_ABOUT_FIELD = /^(title|subject|summary|when|(start|end)(s|time|date|datetime|at)?)$/;
/** A place many people read, unlike one person's ID or number. */
const CONVERSATION_FIELD = /channel|chat|space|room|conversation/;
/** A field that can't name an email thread, as "conversation_id" can. */
const CHAT_FIELD = /channel|chat|space|room/;
/** A tool that says it works in chats: there "conversation_id" is one. */
const CHAT_WORD =
  /^((google|rocket)?chat|channel|space|room|sms|dm|im|whatsapp)s?$|^((ms|microsoft)?teams|slack|telegram|discord|messenger|mattermost|webex|zulip|wechat|lark)$/;
const SENDER_FIELD =
  "(from|sender|mailfrom|sendas|onbehalfof|account|mailbox|inbox)(id|name|user|e?mail|address|e?mailaddress)?|phonenumberid";
const SENDER = new RegExp(`^(${SENDER_FIELD})$`);
/**
 * Fields of a sending tool that name nobody it reaches: its sender, its text,
 * its files and what it answers. Every other field is shown, so an unusual
 * name for a recipient is never left out without a word.
 */
const QUIET_FIELD = new RegExp(
  [
    SENDER_FIELD,
    "usergooglee?mail",
    "(e?mail|message|text|html|plain|rich)?(message|text|body|content|html|markdown|comment)(text|html|type|format|plain)?",
    "(attachment|file|image|block)s?(ids?)?",
    "(message|thread|draft|inreplyto|replyto(message)?|parent)(id|ts)",
    "caption|references|(dynamic)?template(model|data|variables)",
    "inreplyto|savetosentitems|unfurl(links|media)|parsemode|format|timezone",
    "(is)?html|priority|importance|templateid|idempotencykey|track(opens|clicks)|(send|scheduled)at",
  ]
    .map((part) => `^(${part})$`)
    .join("|"),
);
/** What a tool can send that is no message to anyone. */
const NOT_A_MESSAGE =
  /^(webhooks?|inputs?|keys?|keystrokes?|characters?|terminal|commands?|events?|signals?|transactions?|query|http)$/;
/** "send request", "send http request": a request to a server, unlike a signature or friend request. */
const SERVER_REQUEST =
  /(^| )(re)?send( (https?|api|raw|rest|rpc|graphql|web|get|post|custom|json|tcp))* requests?$/;
/** "undo send email", "cancel send message": the opposite of sending. */
const TAKES_BACK = /(^| )(undo|cancel|stop|abort) (re)?send( |$)/;
/** "draft reply", "create reply draft", "delete message reply": works on an answer without sending it. */
const KEEPS_ANSWER =
  /(^| )drafts?( |$)|(^| )(update|edit|delete|remove|save|get|list|read|search)( .*)? (reply|forward)( |$)/;

/** The pieces a name may write as one word: "sendemail", "outlookreply", "replytomessage". */
const JOINED_PIECES =
  /resend|send|reply|forward|post|broadcast|push(?=message|notification)|(?:[eg]?mail|message|notification|chat|channel|user|contact|text|dm|conversation|thread|ticket)(?:s(?!end|ms(?!teams)))?|sms|whatsapp|invit(?:ation|e)s?|outlook|(?:ms|microsoft)?teams|slack|telegram|discord|group|direct|bulk|batch|mass|test|raw|html|plain|templated?|new|all|to/g;
const JOINED_VERB = /send|reply|forward|post|broadcast|push/;
/** A joined name's own words. Pieces are taken in one pass, so a long name can't be slow to read. */
function joinedWords(word: string): string[] {
  return JOINED_VERB.test(word) && !KEPT_WHOLE.test(word) && !word.replace(JOINED_PIECES, "")
    ? (word.match(JOINED_PIECES) ?? [word])
    : [word];
}
/** "sendto" and "replyto" name a setting or a system call as often as a message. */
const KEPT_WHOLE = /^(sendmail|(re)?sendto|replyto|replyall)$/;
/** "outlook reply", "reply to conversation", "teams forward": goes to someone, whatever it calls the message. */
const ANSWERS =
  /(^| )(reply|forward)( (all|to|in|with|as|on|by|and|for|via)( .*)?| (conversation|thread|ticket|user|customer|contact)s?)?$/;
/** "reply to comment", "resolve review and reply": an answer in public. */
const ANSWERS_IN_PUBLIC =
  /(^| )((comment|review|issue|pull|pr|tweet|video|story|question|discussion)s?|x|twitter|reddit|youtube|bluesky|mastodon)( |$)/;
/** "suggest reply", "port forward": no answer yet, or no message at all. */
const ANSWERS_NOBODY = new RegExp(
  [
    "(suggest|generate|write|compose|prepare|set|enable|disable|configure|no|auto|automatic|undo|cancel|stop|abort)( .*)? (reply|forward)",
    "(wait|await|check|view|show|hide|resolve|like|unlike|pin|unpin)( .*)? reply",
    "(port|url|domain|dns|ssh|tcp|proxy|call|roll|carry|fast|step|go|move|skip|seek|page|tab|back|browser|history|navigate|media|player|video) forward",
    "forward( .*)? (port|browser|page|traffic)s?",
  ]
    .map((part) => `(^| )${part}( |$)`)
    .join("|"),
);

/** "push text message", "create message": sends under another verb, unlike "create message template". */
const MESSAGE_VERB = /^(push|broadcast|post|create)$/;
const ABOUT_MESSAGES = /^(templates?|rules?|filters?|folders?|commit|drafts?|queues?|schemas?)$/;
/** "create notification channel", "create message batch": sets something up without sending it. */
const SETS_UP =
  /(^| )create alert notifications?$|(^| )create( .*)? (message|sms|dm)s? (thread|batch|campaign)(e?s)?$|(^| )notifications? (channel|polic(y|ie)|subscription|setting|preference|config(uration)?)s?$/;
/** The values a template is filled with. They're content, even when one is an address. */
const TEMPLATE = /^(dynamic)?template(model|data|variables)$/;

/** Microsoft Graph's "chats_createmessages": posts at once, unlike "me_createmessages", which saves a draft. */
const POSTS_TO_CHAT = /(^| )(chats|channels)( .*)? create(messages|replies)$/;
/** Somebody a tool's name can say it writes to or calls. */
const SOMEBODY =
  "(all|attendee|candidate|channel|client|colleague|contact|customer|employee|everybody|everyone|group|guest|lead|manager|me|member|number|owner|participant|patient|people|person|recipient|staff|subscriber|supplier|team|teammate|tenant|them|user|vendor)s?";
const NAMING = "(a|an|the|all|new|my|our|your|team|project|sales|phone)";
/** "notify user", "schedule message", "make call to customer", "remind user": reaches someone without the word "send". */
const REACHES_OUT = new RegExp(
  [
    "notify",
    "schedule( .*)? (e?mail|message|text|sms|dm|whatsapp|notification|reminder|call)s?",
    "(make|place|start|create|initiate)( (a|an|new|phone|voice|video|audio|outbound|outgoing))* calls?(?= (to|with) |$)",
    `(dial|remind|ping)( ${NAMING})* ${SOMEBODY}`,
  ]
    .map((part) => `(^| )${part}(?= |$)`)
    .join("|"),
);
/**
 * "text customer", "email invoice": the same, by a word that is a thing as
 * often as a verb. First in the name it is the verb. After a word that may be
 * a service or a verb ("twilio text customer", "pause text channel"), the
 * call's fields tell. A "phone number" is only somebody once it is called.
 */
const MAY_REACH_OUT = new RegExp(
  [
    `(e?mail|text|message|sms|dm|whatsapp|call|alert|phone(?! numbers?( |$)))( ${NAMING})* ${SOMEBODY}`,
    "e?mail( (a|an|the|my|our))* (contract|document|estimate|invoice|offer|quote|receipt|statement)s?",
  ]
    .map((part) => `(^| )${part}(?= |$)`)
    .join("|"),
);
/** A recipient, a number to call or a message's text: the call reaches someone. */
const REACHING_FIELD =
  /^((to)?phone(number)?s?|tonumbers?|(e?mail|message|text|sms)?(message|text|body|content|html|markdown))$/;
/** "user_id", "customerIds": somebody, named by an ID. */
const SOMEBODY_ID = new RegExp(`^${SOMEBODY}ids?$`);
/** Before it, another verb: "cancel schedule message", "get call participants", "rename text channel". */
const OTHER_VERB =
  /(^| )(un)?(add|archive|assign|block|buy|cancel|check|close|configure|copy|count|create|deactivate|delete|describe|disable|download|edit|enable|export|fetch|find|generate|get|hide|import|join|label|leave|link|list|lock|log|lookup|mark|merge|modify|move|mute|open|order|parse|patch|pin|port|provision|purchase|read|register|release|remove|rename|restore|save|search|select|set|sort|star|stop|store|subscribe|sync|tag|track|undo|update|upload|upsert|validate|verify|view)( |$)/;
/** After it, what is done with the record it names: "email contacts list", "notify settings update". */
const ABOUT_RECORDS =
  /(^| )(cleanup|config(uration)?|count|create|delete|export|fields?|get|history|ids?|import|list|logs?|polic(y|ies)|preferences?|read|rules?|search|settings?|sync|templates?|update)$/;

/** Each part of "find and email customer" is read on its own. */
function reachesOut(phrase: string, namesSomeone: boolean): boolean {
  const verbIn = (part: string, pattern: RegExp) => {
    const found = pattern.exec(part);
    return found !== null &&
      !OTHER_VERB.test(part.slice(0, found.index)) &&
      !ABOUT_RECORDS.test(part.slice(found.index + found[0].length))
      ? found
      : null;
  };
  return phrase.split(/ (?:and|or|then) /).some((part) => {
    if (verbIn(part, REACHES_OUT)) return true;
    const found = verbIn(part, MAY_REACH_OUT);
    return found !== null && (found.index === 0 || namesSomeone);
  });
}

/** Microsoft Graph's sharing of a file: "drives_…_createlink", "drives_…_invite". */
const SHARES_FILE = /(^| )drives? .*(createlink|create link|invite)$/;
const PERSON_NOUN =
  "(members?|memberships?|collaborators?|permissions?|invites?|invitations?|guests?|attendees?|participants?|shares?|(shared|sharing) links?)";
const GIVES = "(add|create|insert|grant|give|send)";
/** "invite user", "add team member", "grant access": reaches someone, even one the call only gives an ID. */
const INVOLVES_PERSON = new RegExp(
  [
    "(invite|share)",
    `${GIVES}( .*)? ${PERSON_NOUN}(?! (sets?|fields?|types?|templates?|roles?)( |$))`,
    `${PERSON_NOUN} ${GIVES}`,
    "(add|grant|give)( .*)? access( to .*)?$",
    "(add|assign)( .*)? (users?|people|person)(?! stor(y|ies))( .*)? to",
    "(add|enroll) users?$",
    "assign( .*)? to users?",
    "set( .*)? permissions?",
  ]
    .map((part) => `(^| )${part}( |$)`)
    .join("|"),
);
/** "revoke invite", "list shares": works on an invitation or share without making one, unlike "add remove members". */
const KEEPS_PERSON_OUT = new RegExp(
  `(^| )(${GIVES}( and| or)? )?(revoke|cancel|delete|remove|get|list|read|search|undo|disable)( (?!(and|or) )[a-z]+)*? ${PERSON_NOUN}(?= |$)`,
  "g",
);

const withoutTakingBack = (phrase: string) =>
  phrase
    .replace(KEEPS_PERSON_OUT, (match, _start, gives) => (gives ? match : " "))
    .replace(/(^| )(market shares?|shares? (class(es)?|prices?))( |$)/g, " ")
    .replace(/ +/g, " ")
    .trim();

const CHANGE_VERB =
  "(update|patch|(permanent)?delete|cancel|move|reschedule|postpone|modify|edit|change|remove|(tentatively)?accept|decline|respond|rsvp)";
const EVENT_NOUN = "(events?|meetings?|appointments?|bookings?|calendar (entry|entries|items?))";
/** "update event", "events patch", "updateevents", "add attendees to event": works on an event that may have guests. */
const CHANGES_EVENT = new RegExp(
  [
    `${CHANGE_VERB}( .*)? ${EVENT_NOUN}`,
    `${EVENT_NOUN}( .*)? ${CHANGE_VERB}`,
    `${CHANGE_VERB}${EVENT_NOUN}`,
    `add( .*)? (attendee|guest|participant|invitee)s?( .*)? ${EVENT_NOUN}`,
    `${EVENT_NOUN}( .*)? add( .*)? (attendee|guest|participant|invitee)s?`,
  ]
    .map((part) => `(^| )${part}( |$)`)
    .join("|"),
);
/** "create event", "schedule meeting", "createevents": makes one. */
const MAKES_EVENT = new RegExp(
  `(^| )(create|add|insert|schedule|book|make|new)(( .*)? )?${EVENT_NOUN}( |$)|(^| )${EVENT_NOUN} (create|add|insert|schedule|book)( |$)`,
);
const READS = /(^| )(get|list|read|search|find|fetch|export|track|log|capture|replay)( |$)/;
/** "update event type", "delete meeting notes": no calendar event is changed. */
const NO_EVENT_CHANGE =
  /(^| )(event|meeting)s? (types?|definitions?|schemas?|subscriptions?|triggers?|logs?|rules?|sources?|handlers?|listeners?|hubs?|streams?|bus|webhooks?|templates?|tags?|propert(y|ies)|notes?|agendas?|transcripts?|recordings?)( |$)|(^| )meetings? summar(y|ies)( |$)/;

/** The tool that calls any reviewed operation by its path: only the path says what it does. */
const GENERIC_CHANGE = /(^|[^a-z])call_change_operation$/;

/** Generic operations whose body may name people: "calendarpermissions", "members", "messagerules". */
const BODY_NAMES_PEOPLE =
  /(^| )([a-z]*(event|calendar|meeting|permission|member|owner|messagerule)s?|invite|invitations?|createlink|createchats|mailboxsettings)( |$)/;

/**
 * What a call does, read from its tool's name. A generic call is worded like
 * the named tool for the same operation: POST /chats/1/messages is "chats
 * createmessages". Null when its path is missing, cut off or can't be read.
 */
function actionReach(review: ToolActionReview): ToolReach | null {
  const name = review.toolName ?? "";
  if (!GENERIC_CHANGE.test(name)) {
    // A field the review leaves out or cuts may be the one that says it.
    const namesSomeone =
      review.moreFields > 0 ||
      review.fields.some(
        (entry) =>
          entry.truncated ||
          [MAIN_PEOPLE_FIELD, EMAIL_FIELD, REACHING_FIELD, SOMEBODY_ID].some((field) =>
            field.test(fieldName(entry)),
          ),
      );
    return namedReach(name, { namesSomeone });
  }
  const field = (path: string) => review.fields.find((entry) => entry.path === path);
  const path = field("/path");
  const method = field("/method")?.preview.trim().toLowerCase();
  if (!path || path.truncated || path.protected || !method) return null;
  let segments: string[];
  try {
    // The server decodes each segment before it matches the operation.
    segments = path.preview
      .trim()
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment).toLowerCase());
  } catch {
    return null;
  }
  const verb = method === "post" ? "create" : method === "delete" ? "delete" : "update";
  // DELETE /me/events/1 ends in an ID; its collection comes before it.
  const last = segments.at(method === "post" ? -1 : -2) ?? "";
  return toolReach([...segments, `${verb}${last}`].join("_"), { generic: true });
}

type ToolReach = {
  sends: boolean;
  /** Works on email, where a conversation is a thread that doesn't say who is in it. */
  mails: boolean;
  /** Works in chats, where a conversation is one. */
  chats: boolean;
  invites: boolean;
  shares: boolean;
  involvesPerson: boolean;
  changesEvent: boolean;
  /** Makes, changes or answers an event, so its title and time say what it does. */
  namesEvent: boolean;
  /** Works on an event without changing it: reads, tracks or logs it. */
  readsEvent: boolean;
  answersInvite: boolean;
  /** A generic call whose body may name people. */
  bodyNamesPeople: boolean;
  postsReply: boolean;
  replies: boolean;
  repliesToAll: boolean;
};

/** A named tool's reach. Reading "outlook_reply_v2" without its version may add to it, never lift a hold. */
function namedReach(toolName: string, options: { namesSomeone: boolean }): ToolReach {
  const written = toolReach(toolName, options);
  const versionless = toolReach(
    toolName.replace(/[-_.]?v\d+((alpha|beta)\d*)?(?![a-z0-9])/gi, ""),
    options,
  );
  return {
    ...written,
    sends: written.sends || versionless.sends,
    mails: written.mails || versionless.mails,
    chats: written.chats || versionless.chats,
    replies: written.replies || versionless.replies,
    repliesToAll: written.repliesToAll || versionless.repliesToAll,
  };
}

/** Whether a tool sends something to someone or invites them, read from its own name; its fields settle a name that reads both ways. */
function toolReach(
  toolName: string,
  { namesSomeone = false, generic = false }: { namesSomeone?: boolean; generic?: boolean } = {},
): ToolReach {
  const written = toolName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  // "sendemail_to_list" sends; "list_sendemail_logs" doesn't.
  const readsOnly =
    !generic &&
    READS.test(written.join(" ").replace(/ to( [a-z]+)? list( |$)/, " ")) &&
    !written.some((word) => /^(and|or)$/.test(word));
  const words = readsOnly ? written : written.flatMap(joinedWords);
  const has = (pattern: RegExp) => words.some((word) => pattern.test(word));
  const message = has(/^(g?mail|e?mail|message|draft|invit(e|ation)|sms|dm|whatsapp)s?$/);
  const phrase = words.join(" ");
  // A generic path has IDs in it, which may look like any word, so no word in
  // it lifts a hold.
  // "find and update event" does more than read.
  const readsEvent = READS.test(phrase) && !has(/^(and|or)$/);
  const send = has(/^(re)?send$/) && (generic || !TAKES_BACK.test(phrase));
  const answers = generic || send || has(/^and$/) || !KEEPS_ANSWER.test(phrase);
  const onEvent = (pattern: RegExp) =>
    pattern.test(phrase) && (generic || !(readsEvent || NO_EVENT_CHANGE.test(phrase)));
  const changesEvent = onEvent(CHANGES_EVENT);
  const repliesToAll = answers && (has(/^replyall$/) || /(^| )reply all( |$)/.test(phrase));
  const postsReply = /(^| )post reply( |$)/.test(phrase);
  // A name with no word for the message: "outlook_reply", "forward_to_user".
  const answersSomeone =
    (generic && has(/^(reply|forward)$/)) ||
    (answers &&
      !readsOnly &&
      !send &&
      ANSWERS.test(phrase) &&
      !ANSWERS_IN_PUBLIC.test(phrase) &&
      // "check and reply" does reply.
      !ANSWERS_NOBODY.test(phrase.replace(/^.* (and|or) (?=(.* )?(reply|forward)( |$))/, "")) &&
      !(postsReply && !has(CHAT_WORD) && !has(/^outlook$/)) &&
      !/(^| )reply to( [a-z]+)? posts?$/.test(phrase));
  const replies = repliesToAll || (has(/^reply$/) && ((answers && message) || answersSomeone));
  return {
    sends:
      replies ||
      answersSomeone ||
      has(/^send(mail|activitynotification)$/) ||
      POSTS_TO_CHAT.test(phrase) ||
      // A generic path has IDs in it; its operation's own verb is read above.
      (!generic && reachesOut(phrase, namesSomeone)) ||
      (answers && message && has(/^forward$/)) ||
      (has(/^(message|sms|dm|notification)s?$/) &&
        has(MESSAGE_VERB) &&
        !has(ABOUT_MESSAGES) &&
        !SETS_UP.test(phrase) &&
        !has(/^(update|edit|delete|remove|get|list|read|search)$/)) ||
      (send && (message || !(has(NOT_A_MESSAGE) || SERVER_REQUEST.test(phrase)))),
    mails: has(/^(g?mail|e?mail|sendmail)s?$/),
    chats: !generic && (has(CHAT_WORD) || /(^| )direct messages?( |$)/.test(phrase)),
    invites: has(/^(invite|event|meeting|calendar)s?$/),
    shares: has(/^(permission|share|sharing|collaborator)s?$/) || SHARES_FILE.test(phrase),
    involvesPerson: SHARES_FILE.test(phrase) || INVOLVES_PERSON.test(withoutTakingBack(phrase)),
    changesEvent,
    namesEvent: changesEvent || onEvent(MAKES_EVENT),
    readsEvent,
    answersInvite: has(/^((tentatively)?accept|decline|respond|rsvp)$/),
    bodyNamesPeople: generic && BODY_NAMES_PEOPLE.test(phrase),
    postsReply,
    replies,
    repliesToAll,
  };
}

/** One line of who an action reaches: people one by one, or plain text. */
export type ToolReviewReachFact = {
  path: string;
  label: string;
  /** Everyone the field names, or its text as one value. */
  values: string[];
  people: boolean;
  /** Says what an event is called or when it is, not who it reaches. */
  about?: true;
};

const ADDRESS = /^([^@]*<[^\s@<>]+@[^\s@<>]+>|[^\s@]+@[^\s@]+\.[^\s@]+)$/;
/** Exactly one person: a name with a comma in it is quoted. */
const ONE_ADDRESS =
  /^(("([^"\\]|\\.)*"|[^",@<>]*)\s*<[^\s@<>]+@[^\s@<>]+>|[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+)$/;
/** Lists and objects of a message that never hold a recipient. */
const HARMLESS_LIST =
  /^((attachment|file|image|block|tag|label)s?(ids?)?|references|(dynamic)?template(model|data|variables))$/;

export type ToolReviewReach = {
  /** Empty for an action that names nobody. */
  facts: ToolReviewReachFact[];
  /** False when somebody may be missing: then the surface must not offer Approve. */
  complete: boolean;
  /** What the review says it couldn't load ("Event", "Recipients"). */
  unread: string[];
};

/** A list or object the review only counts ("9 items", "3 fields"), so its content isn't known. */
function unreadable(field: { preview: string; truncated: boolean }): boolean {
  return field.truncated && /^[1-9][\d,]* (item|field)s?$/.test(field.preview);
}

/** Whether the calendar emails an event's guests. The review has this row only for an event with guests. */
const GUEST_EMAILS = "/$event/sendUpdates";
const NOBODY = /^(no|none|false)$/i;
/** A row the server adds once it has read the calendar event. */
const isEventRow = (field: ReviewField) => field.path.startsWith("/$event/");

/**
 * Who an action reaches and about what, for a surface that shows less than
 * the full card (the inbox, a notification): email recipients and subject, a
 * meeting's guests, a message's channel. In the card's order, with the review's
 * own labels and values.
 */
export function toolReviewReach(review: ToolActionReview): ToolReviewReach {
  const { toolName, moreFields } = review;
  // An app action's title already asks its whole question.
  if (toolName === APP_ACTION_TOOL_NAME) return { facts: [], complete: true, unread: [] };
  const isUnread = (field: ReviewField) => field.path.startsWith("/$unread/");
  const unread = review.fields.filter(isUnread).map((field) => field.label);
  const fields = review.fields.filter((field) => !isUnread(field));
  const name = fieldName;
  const within = (field: ReviewField, pattern: RegExp) =>
    field.path
      .split("/")
      .slice(0, -1)
      .some((part) => pattern.test(plain(part)));
  // "account_id" says who sends, but not inside a "bcc".
  const quiet = (field: ReviewField) =>
    within(field, SENDER) ||
    within(field, TEMPLATE) ||
    (QUIET_FIELD.test(name(field)) &&
      !within(field, MAIN_PEOPLE_FIELD) &&
      !within(field, OTHER_PEOPLE_FIELD));
  const email = fields.some((field) => field.path.startsWith("/$email/"));
  const target = fields.some((field) => field.path.startsWith("/$target/"));
  const known = actionReach(review);
  const reach = known ?? toolReach("");
  // A prepared email and stated target facts already say who the action reaches.
  const sends = reach.sends && !email && !target;
  // An empty value names nobody and hides nobody.
  const empty = (field: ReviewField) =>
    field.count === 0 || /^(None|0 fields)?$/.test(field.preview.trim());
  const namesPeople = (field: ReviewField) => {
    const key = name(field);
    if (field.booleanValue !== undefined || field.path.startsWith("/$target/")) return false;
    if (within(field, TEMPLATE)) return false;
    if (MAIN_PEOPLE_FIELD.test(key) || OTHER_PEOPLE_FIELD.test(key)) return true;
    if (within(field, SENDER)) return false;
    return (
      EMAIL_FIELD.test(key) ||
      (!quiet(field) &&
        !SUBJECT_FIELDS.has(key) &&
        !DESTINATION_FIELD.test(key) &&
        field.preview.includes("@") &&
        splitRecipients(field.preview).every((entry) => ADDRESS.test(entry)))
    );
  };
  // Elsewhere an address is only worth showing: a contact's email reaches nobody.
  const reaches = (field: ReviewField) =>
    sends ||
    reach.invites ||
    reach.shares ||
    MAIN_PEOPLE_FIELD.test(name(field)) ||
    OTHER_PEOPLE_FIELD.test(name(field));
  const isChannel = (field: ReviewField) =>
    CHANNEL_FIELDS.has(name(field)) && !empty(field) && !DELIVERY_KIND.test(field.preview.trim());
  // "conversation_id" may name an email thread, which doesn't say who is in it.
  const maybeThread = (field: ReviewField) =>
    /conversation/.test(name(field)) &&
    !CHAT_FIELD.test(name(field)) &&
    (reach.mails || !reach.chats);
  // A place many people read. "<CAF1@mail.example.com>" is an email thread instead.
  const isConversation = (field: ReviewField) =>
    !reach.mails && CONVERSATION_FIELD.test(name(field)) && !/^<.*@.*>$/.test(field.preview.trim());
  const isDestination = (field: ReviewField) =>
    isChannel(field) ||
    (sends &&
      DESTINATION_FIELD.test(name(field)) &&
      !maybeThread(field) &&
      !quiet(field) &&
      !empty(field) &&
      // "me" and an account's own address say who sends it. A chat's own ID may
      // hold an "@": "19:…@thread.v2" in Teams, "@news" in Telegram.
      !/^(me|primary|default)$/i.test(field.preview.trim()) &&
      (isConversation(field) || !field.preview.includes("@")));
  const channel = fields.some(isChannel);
  // Everyone mentioned in a chat or channel already reads it there.
  const conversation = fields.some((field) => isDestination(field) && isConversation(field));
  const event = fields.some(isEventRow);
  const aboutEvent = (field: ReviewField) =>
    (event ? isEventRow(field) : reach.namesEvent) &&
    (EVENT_ABOUT_FIELD.test(name(field)) ||
      // Google's own API nests the time: "/start/dateTime".
      /\/(start|end)\/date(time)?$/i.test(field.path) ||
      field.path === "/$event/event") &&
    !within(field, /^recurrence$/) &&
    !empty(field) &&
    !unreadable(field);
  const people = fields.some((field) => namesPeople(field) && !empty(field));
  let complete =
    !review.approveOnCard &&
    unread.length === 0 &&
    known !== null &&
    !(
      reach.bodyNamesPeople &&
      !email &&
      fields.some(
        (field) =>
          (field.path === "/body" && !empty(field)) ||
          (field.path.startsWith("/body/") && unreadable(field)),
      )
    );
  const facts = fields.flatMap((field): ToolReviewReachFact[] => {
    const key = name(field);
    const text = { path: field.path, label: field.label, values: [field.preview], people: false };
    if (field.path.startsWith("/$target/")) {
      // A guest list reads like any other recipients; "3 guests" stays as it is.
      const listed = splitRecipients(field.preview);
      return [
        listed.length > 1 && listed.every((entry) => ONE_ADDRESS.test(entry))
          ? { ...text, values: listed, people: true }
          : text,
      ];
    }
    if (namesPeople(field)) {
      if (empty(field)) return [];
      const listed = splitRecipients(field.preview);
      if (field.protected || field.truncated) {
        if (reaches(field)) complete = false;
        // "9 items": the review keeps only how many there are.
        if (field.protected || unreadable(field)) return [text];
        // Cut text ends inside its last recipient, who is better left out than half named.
        const whole = listed.slice(0, -1);
        return whole.length > 0 ? [{ ...text, values: whole, people: true }] : [];
      }
      // A list the split read differently than the tool sends it is shown whole.
      const values =
        field.count !== undefined && field.count !== listed.length ? [field.preview] : listed;
      return values.length > 0 ? [{ ...text, values, people: true }] : [];
    }
    if (reach.shares && SHARE_FIELD.test(key) && !empty(field)) return [text];
    if (reach.postsReply && PUBLIC_REPLY_FIELD.test(key)) return [text];
    if (isDestination(field)) {
      if (field.truncated) complete = false;
      return [text];
    }
    if (
      (people && SUBJECT_FIELDS.has(key)) ||
      (target && /^\/\$event\/(title|event)$/.test(field.path))
    )
      return [text];
    if (!sends && aboutEvent(field)) return [{ ...text, about: true }];
    if (channel && !people && (key === "message" || key === "text")) return [text];
    if (!sends || empty(field)) return [];
    if (field.booleanValue !== undefined) {
      // "Reply all" reaches people the call doesn't name.
      if (field.booleanValue && /all$/.test(key)) complete = false;
      // "Notify everyone" does say who gets it.
      return field.booleanValue && !quiet(field) ? [text] : [];
    }
    if (quiet(field)) {
      if (unreadable(field) && !HARMLESS_LIST.test(key) && !within(field, TEMPLATE))
        complete = false;
      return [];
    }
    if (conversation && key === "mentions" && unreadable(field)) return [];
    // A cut subject still hides nobody; any other cut field may.
    if (field.truncated && !SUBJECT_FIELDS.has(key) && !HARMLESS_LIST.test(key)) complete = false;
    return [text];
  });
  // A change, deletion or answer may notify the people an event already has.
  // Only the event itself says who they are; the call names it by ID, and at
  // most the guests it adds or removes.
  const emailsGuests = event
    ? fields.some((field) => field.path === GUEST_EMAILS && !NOBODY.test(field.preview.trim()))
    : !target &&
      (reach.changesEvent ||
        (reach.invites &&
          !reach.readsEvent &&
          fields.some((field) => name(field) === "eventid"))) &&
      !fields.some(
        (field) =>
          (/^(sendupdates|notificationlevel|sendnotifications)$/.test(name(field)) ||
            // Cancelling tells the guests whatever the call says.
            (reach.answersInvite && name(field) === "sendresponse")) &&
          (field.booleanValue === false || NOBODY.test(field.preview.trim())),
      );
  const namesGuests = fields.some(
    (field) =>
      (/^(guests|attendees)$/.test(name(field)) && !empty(field)) ||
      (field.path.startsWith("/$target/") && /^guests/i.test(field.label)),
  );
  if (emailsGuests && !namesGuests) complete = false;
  // Any call but a prepared email, which lists its recipients first, may name
  // somebody in the fields the review leaves out. Target facts only say who an
  // event or chat reaches now, not whom the call adds; an event's own rows do.
  if (
    !email &&
    (sends ||
      (reach.invites && (target || !event)) ||
      fields.some((field) => namesPeople(field) && !empty(field) && reaches(field))) &&
    moreFields > 0
  )
    complete = false;
  if (sends) {
    // Beside a thread, a user or session may be who writes or whose mailbox it is.
    const thread = fields.some((field) => maybeThread(field) && !empty(field));
    const destination = fields.some(
      (field) => isDestination(field) && !(thread && /^(user|session)/.test(name(field))),
    );
    const main = fields.some(
      (field) =>
        namesPeople(field) &&
        !empty(field) &&
        (MAIN_PEOPLE_FIELD.test(name(field)) || EMAIL_FIELD.test(name(field))),
    );
    if (!main && !destination) complete = false;
    // A reply also goes to whoever wrote the message, which only its ID says.
    const answers = fields.some((field) =>
      /^((message|thread|e?mail)id|conversation(id)?)$/.test(name(field)),
    );
    if (reach.repliesToAll || (reach.replies && answers && !destination)) complete = false;
  }
  return { facts, complete, unread };
}

/**
 * "Kari <kari@example.com>, "Berg, Ola" <ola@example.com>" → one entry each.
 * Nothing is dropped: text that can't be told apart stays in one entry.
 */
export function splitRecipients(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  let quoted = false;
  let address = false;
  // Where the text goes on after its line breaks, read once however many there are.
  let resumes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted && char === "\\") {
      part += char + (text[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (char === '"' && !address) quoted = !quoted;
    else if (char === "<" && !quoted) address = true;
    else if (char === ">" && !quoted) address = false;
    // A line break separates people too, unless it only wraps one before their address.
    if (char === "\n" && resumes <= index) {
      resumes = index + 1;
      while (resumes < text.length && /\s/.test(text[resumes]!)) resumes += 1;
    }
    const newLine = char === "\n" && text[resumes] !== "<";
    if ((char === "," || char === ";" || newLine) && !quoted && !address) {
      parts.push(part);
      part = "";
    } else part += char;
  }
  if (quoted || address) return [text.trim()].filter(Boolean);
  parts.push(part);
  const entries = parts.map((entry) => entry.trim()).filter(Boolean);
  if (!entries.some((entry) => entry.includes("@"))) return entries;
  // "Berg, Ola <ola@example.com>" without quotes is one person, not two.
  const people: string[] = [];
  let pending = "";
  for (const entry of entries) {
    pending = pending ? `${pending}, ${entry}` : entry;
    if (!entry.includes("@")) continue;
    people.push(pending);
    pending = "";
  }
  if (pending) people.push(pending);
  return people;
}

/** Mail tools that add labels, where "TRASH" and "SPAM" are labels like any other. */
const LABELS_MAIL =
  /^(label_message|label_thread|modify_message|modify_thread|batch_modify_messages)$/;
/** Whether labels put mail in Trash or Spam, which are emptied later, or may: a field isn't shown whole. */
function movesMailToTrash(review: ToolActionReview): boolean {
  if (!LABELS_MAIL.test(review.toolName ?? "")) return false;
  return (
    review.moreFields > 0 ||
    review.fields.some(
      (field) =>
        // Which mail it is about, and labels it takes off, move nothing there.
        !/^((message|thread)ids?|remove.*)$/.test(fieldName(field)) &&
        (field.truncated || /\b(trash|spam)\b/i.test(field.preview)),
    )
  );
}

/**
 * Whether an action may be approved where nothing says who it reaches, such as
 * a notification: it waits, can be approved as it is, and is known to reach
 * nobody, spend nothing and remove nothing. A tool nobody here knows is not.
 */
export function approvableUnseen(review: ToolActionReview): boolean {
  if (
    review.status !== "pending" ||
    !review.availableActions.includes("approve") ||
    review.accessNeeded ||
    // The person may have changed it on another screen, which shows their version.
    review.editable ||
    // Nothing says what it does.
    !review.toolName ||
    review.consequenceKind === "external" ||
    // For an app action, the server decides from the action itself.
    review.approveOnCard ||
    review.changeKind === "delete"
  )
    return false;
  // Its question may name the person it invites, and a notification can cut that off.
  if (review.toolName === APP_ACTION_TOOL_NAME)
    return ![review.title, ...review.fields.map((field) => field.preview)].some((text) =>
      text.includes("@"),
    );
  return (
    toolKnownToReachNobody(review.toolName) &&
    !movesMailToTrash(review) &&
    readsAsReachingNobody(review)
  );
}

/**
 * Whether nothing in a tool's name or fields says that it reaches someone. It
 * never vouches for a tool: a name nobody here knows can do anything.
 */
export function readsAsReachingNobody(review: ToolActionReview): boolean {
  // Its guests see the change in their calendar, emailed or not.
  if (review.fields.some((field) => field.path === GUEST_EMAILS)) return false;
  // The person may be named only by an ID, which says nothing to a reader.
  const reach = actionReach(review);
  if (!reach || reach.involvesPerson) return false;
  if (reach.bodyNamesPeople && review.fields.some((field) => field.path.startsWith("/body")))
    return false;
  // Nothing says whether the event it changes has guests.
  if (reach.changesEvent && !review.fields.some(isEventRow)) return false;
  const { facts, complete } = toolReviewReach(review);
  // An event's own title and time reach nobody.
  return complete && facts.every((fact) => fact.about);
}

/** Tools that change what is already there, where a list of people replaces the current one. */
const UPDATE_WORD =
  /^(update(?!s$|d$|rs?$)[a-z]*|patch(?!es$)[a-z]*|edit|modify|replace|overwrite|upsert|change|clear|reset|set)$/;
/** Tools that may make something new or write over it. */
const SAVE_WORD = /^(save|store|put|write|sync|configure|manage)$/;
/** Tools whose "to" can only be somebody. */
const MAIL_WORD = /^(g?mail|e?mail|message|draft|forward|forwarding|sms|notification|reminder)s?$/;
const DELIVERS = /^(re)?(send|post|publish|share|forward)$/;
/** "add_attendees", "set_cc", "guests_remove": changes who gets something. "guest_settings" doesn't. */
const LIST_CHANGE = "(add|remove|clear|reset|set|update|delete|replace|edit|change)";
const LISTED = "((recipient|attendee|guest|invitee|participant|signer)s?|b?cc)";
const CHANGES_PEOPLE = new RegExp(
  `(^| )(${LIST_CHANGE}( [a-z]+){0,3}? ${LISTED}( (to|from|on|in|for|of|and|list|ids?|e?mails?|address(es)?)( .*)?)?$|${LISTED} ${LIST_CHANGE}( |$))`,
);
const PEOPLE_LIST = /^((recipient|attendee|guest|invitee|participant|signer)s|b?cc)$/;
/** An event's own rows list these arguments ("Guests", "Adds guests"). */
const EVENT_PEOPLE = new Set(["/attendees", "/addAttendees", "/removeAttendees"]);
/** Others who hear about something or see it. Shown, they say so themselves; left out, nobody knows. */
const INVOLVED_FIELD = new RegExp(
  `^(add|remove|notify|share|invite)?(members|users|assignees|watchers|followers|subscribers|collaborators|reviewers|viewers|editors|(member|assignee|watcher|follower|subscriber|collaborator|reviewer|viewer|editor)(?=e?mails?|address|ids?)|shared?with)${PERSON_SUFFIX}$|^userids$`,
);
/** Text that is only addresses, read from its start: a long list says so early. */
function onlyAddresses(value: unknown): boolean {
  if (typeof value !== "string" || !value.includes("@")) return false;
  const listed = splitRecipients(value.slice(0, 2_000));
  const whole = value.length > 2_000 ? listed.slice(0, -1) : listed;
  return whole.length > 0 && whole.every((entry) => ADDRESS.test(entry) && CONTACT.test(entry));
}
/** An address or a phone number in a value's text, unlike "+02:00", "now+1h" or "@scope/pkg@2". */
const CONTACT = /[^\s@"'<>/]@[\p{L}\p{N}.-]{1,253}\.\p{L}{2,}|\+\d[\d ().-]{5,}/u;
/** People named deeper than this are taken as not shown. */
const PEOPLE_DEPTH = 8;
/** An argument name longer than this is in no path, or each path under it would repeat it. */
const PEOPLE_NAME = 256;

const namesNobody = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "") ||
  (typeof value === "object" && Object.keys(value as object).length === 0);

type PeopleArgument = {
  path: string;
  key: string;
  deep: boolean;
  empty: boolean;
  /** Names someone under a field that isn't for recipients: it matters only when its row is left out. */
  other: boolean;
  /** Under a name too long to look its row up by. */
  unnamed: boolean;
};

/** Every argument that names who gets something, wherever the call nests it. */
function peopleArguments(args: Record<string, unknown>, mails: boolean): PeopleArgument[] {
  const found: PeopleArgument[] = [];
  // `searched`: a "to" above it holds no contact, so nothing in it does either.
  const open: {
    value: object;
    path: string;
    depth: number;
    searched: boolean;
    unnamed: boolean;
  }[] = [{ value: args, path: "", depth: 0, searched: false, unnamed: false }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value: parent, path: above, depth, searched } = next;
    for (const [name, value] of Object.entries(parent)) {
      const key = Array.isArray(parent) ? "" : plain(name);
      // A sender's own fields and a template's values name no recipient.
      if (SENDER.test(key) || TEMPLATE.test(key)) continue;
      const unnamed = next.unnamed || name.length > PEOPLE_NAME;
      const deep = unnamed || depth >= PEOPLE_DEPTH;
      const path = deep ? above : `${above}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if (MAIN_PEOPLE_FIELD.test(key) || OTHER_PEOPLE_FIELD.test(key)) {
        // "to" is as often a date, a place or a state; there it is an address
        // or a phone number, or an emptied list. Not set, it is somebody only
        // where a message is changed.
        const people =
          key === "to"
            ? (namesNobody(value) && (mails || Array.isArray(value))) ||
              (!searched && CONTACT.test(JSON.stringify(value) ?? ""))
            : typeof value !== "boolean" && (typeof value !== "number" || /ids?$/.test(key));
        if (people) {
          found.push({ path, key, deep, empty: namesNobody(value), other: false, unnamed });
          continue;
        }
      }
      if (
        (!QUIET_FIELD.test(key) && onlyAddresses(value)) ||
        (typeof value !== "boolean" &&
          typeof value !== "number" &&
          !namesNobody(value) &&
          (INVOLVED_FIELD.test(key) || (key === "to" && (mails || Array.isArray(value)))))
      ) {
        found.push({ path, key, deep, empty: false, other: true, unnamed });
        continue;
      }
      if (value !== null && typeof value === "object")
        open.push({ value, path, depth: depth + 1, searched: searched || key === "to", unnamed });
    }
  }
  return found;
}

/** "DELETE /events/1/attendees/2": only the path says whom it adds or removes. */
function changesPeopleByPath(args: Record<string, unknown>): boolean {
  if (typeof args.path !== "string" || /^get$/i.test(String(args.method ?? "").trim()))
    return false;
  const parts = args.path.split(/[?#]/)[0]!.split("/").filter(Boolean);
  try {
    // The server decodes each part before it matches the operation.
    return parts.slice(-2).some((part) => PEOPLE_LIST.test(plain(decodeURIComponent(part))));
  } catch {
    return true;
  }
}

/** Each path with everything above it: "/body/to" is under "/body". */
function pathsWithParents(fields: readonly Pick<ReviewField, "path">[]): Set<string> {
  const paths = new Set<string>();
  for (const { path } of fields)
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
      paths.add(path.slice(0, end));
  return paths;
}

/**
 * Whether an action may be approved only on its full card: it adds, removes or
 * clears people, or names some its rows leave out. The server decides it from
 * the whole call, since a surface that shows less can't tell what is missing.
 * What this viewer may not see never changes the answer: without `changes`,
 * it follows from the call alone.
 */
export function approvalNeedsCard(call: {
  toolName: string;
  args: Record<string, unknown> | null;
  /** The rows the review keeps, and every row it would have without a limit. */
  shown: readonly ReviewField[];
  all: readonly ReviewField[];
  /** The review lists a prepared email's or an event's people in rows of their own. */
  email?: boolean;
  event?: boolean;
  /** Gmail's own tools, which write a draft as a whole: what a call leaves out is cleared. */
  gmail?: boolean;
  /** What changes, and which current values were read; absent when this viewer may not see it. */
  changes?: readonly { key: string }[] | undefined;
  current?: readonly string[] | undefined;
}): boolean {
  const { toolName, args, changes, current = [] } = call;
  if (toolName === APP_ACTION_TOOL_NAME || !args) return false;
  const isPeople = (key: string) => MAIN_PEOPLE_FIELD.test(key) || OTHER_PEOPLE_FIELD.test(key);
  const lastName = (path: string) => plain(path.split(/[/.]/).pop() ?? "");
  if (changes?.some((change) => isPeople(lastName(change.key)))) return true;

  const words = toolName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  const generic = GENERIC_CHANGE.test(toolName);
  if (CHANGES_PEOPLE.test(words.join(" "))) return true;
  if (generic && changesPeopleByPath(args)) return true;

  const kept = new Set(call.shown.map((field) => field.path));
  const cut = call.all.filter((field) => !kept.has(field.path));
  if (cut.some((field) => field.path.startsWith("/$"))) return true;
  const shownPaths = pathsWithParents(call.shown);
  const cutPaths = pathsWithParents(cut);

  const cutRows = new Set(cut.map((field) => field.path));
  // Its own row is left out, or the one that holds it.
  const isCut = (path: string) => {
    if (cutPaths.has(path)) return true;
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
      if (cutRows.has(path.slice(0, end))) return true;
    return false;
  };
  const named = peopleArguments(
    args,
    words.some((word) => MAIL_WORD.test(word)),
  );
  if (!call.email && named.some(({ path, other, unnamed }) => other && (unnamed || isCut(path))))
    return true;
  const people = named.filter(({ other }) => !other);
  if (
    people.some(({ path, key, deep, empty }) => {
      if (empty) return false;
      if (/^(add|remove)/.test(key)) return true;
      if (call.email || (call.event && EVENT_PEOPLE.has(path))) return false;
      return deep || !shownPaths.has(path) || cutPaths.has(path);
    })
  )
    return true;

  const updates = generic
    ? /^(patch|put)$/i.test(String(args.method ?? "").trim())
    : words.some(
        (word, index) =>
          UPDATE_WORD.test(word) &&
          words[index - 1] !== "create" &&
          !words.slice(0, index).some((earlier) => DELIVERS.test(earlier)),
      );
  // Saving over what is there clears a list the call sends empty.
  const saves = !generic && words.some((word) => SAVE_WORD.test(word));
  if (!updates && !saves) return false;
  // Leaving out a draft's recipients removes them, which only its current ones show.
  const draft =
    !generic &&
    words.some((word) => /^drafts?$/.test(word)) &&
    !words.some((word) => /^templates?$/.test(word)) &&
    (call.gmail || words.some((word) => /^(e?mail|gmail|message)s?$/.test(word)));
  const readRecipients =
    changes !== undefined && current.some((key) => /^(to|b?cc)$/.test(plain(key)));
  if (updates && draft && !readRecipients) return true;
  // The list replaces the current one. Only a current one read as the same
  // shows that nobody is added or removed.
  return people.some(({ path, key, empty }) => {
    if (!updates && !empty) return false;
    if (empty && (/^(add|remove)/.test(key) || (draft && readRecipients))) return false;
    const read = current.some(
      (name) => path === `/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`,
    );
    return !(changes !== undefined && changes.length < CHANGES_MAX && read);
  });
}
/** `toolReviewChanges` compares no more fields than this. */
const CHANGES_MAX = 32;
