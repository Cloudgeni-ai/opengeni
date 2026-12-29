import { reviewTime, type ToolReviewContext, type ToolReviewTime } from "@opengeni/contracts";

/**
 * Helpers for bridges that read, before a person approves a call, who and what
 * it reaches (`ToolReviewContext.affected`).
 */
export type ToolReviewAffected = NonNullable<ToolReviewContext["affected"]>;
export type ToolReviewFact = ToolReviewAffected["facts"][number];

/** What a card says couldn't be loaded when it's unknown whom an email reaches. */
export const UNREAD_RECIPIENTS = "Recipients";

/** A review waits this long for the provider, then says what it couldn't load. */
export const REVIEW_READ_TIMEOUT_MS = 2_500;
/** The check right before an approved call runs refuses the call when it fails. */
export const REVIEW_CONFIRM_TIMEOUT_MS = 10_000;

/** Runs a read and gives up at the limit, even when the read ignores its signal. */
export async function withinReviewTime<T>(
  limitMs: number,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("The review read took too long");
      reject(error);
      controller.abort(error);
    }, limitMs);
  });
  const reading = read(controller.signal);
  // The loser of the race may still reject later.
  reading.catch(() => undefined);
  try {
    return await Promise.race([reading, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Provider text as it may be saved: no NUL or broken Unicode. */
export function reviewText(value: unknown): string {
  return typeof value === "string"
    ? value.replaceAll("\u0000", "").replace(/\p{Surrogate}/gu, "\uFFFD")
    : "";
}

/** One line of provider text, without characters that hide or reorder what is read. */
export function reviewLine(value: unknown, limit = 256): string {
  const line = reviewText(value)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    // Joiners shape words in some scripts and emoji; other format characters don't show.
    .replace(/[^\P{Cf}\u200C\u200D]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (line.length <= limit) return line;
  // Saved limits count UTF-16 units; a cut never leaves half a character.
  return `${line.slice(0, limit - 1).replace(/\p{Surrogate}$/u, "")}…`;
}

/** `Name <address>`, or the address alone when the name adds nothing. */
export function reviewAddress(name: unknown, address: unknown): string {
  const shownAddress = reviewLine(address, 320);
  const shownName = reviewLine(name, 120);
  if (!shownAddress) return quotedName(shownName);
  if (!shownName || shownName.toLowerCase() === shownAddress.toLowerCase()) return shownAddress;
  return `${quotedName(shownName)} <${shownAddress}>`;
}

/** What stands where an unreadable email's subject would. */
export const UNREAD_SAMPLE = {
  message: "Couldn't read this email",
  conversation: "Couldn't read this conversation",
} as const;
const UNREAD_SAMPLE_NOTE = "Its ID is in Details.";

/** The email an action works on, as its mailbox names it: never its text. */
export type ReviewEmailSample = {
  id: string;
  subject: unknown;
  from?:
    | {
        name?: unknown;
        address?: unknown;
        /** The other addresses, when the email names several senders. */
        others?: readonly unknown[] | undefined;
      }
    | null
    | undefined;
  /** When it arrived, in milliseconds since 1970. */
  at?: number | undefined;
};

/**
 * The parts of a review that say which emails an action works on. Strangers
 * write a subject and a sender's name, so both are one plain, bounded line,
 * and the address always follows the name, which alone could be anyone's.
 */
export function reviewEmailSamples(
  emails: readonly (ReviewEmailSample | { id: string; unread: keyof typeof UNREAD_SAMPLE })[],
): Pick<ToolReviewContext, "samples" | "unreadSamples" | "times"> {
  const times: ToolReviewTime[] = [];
  const unreadSamples: string[] = [];
  const samples = emails.map((email) => {
    const id = email.id.slice(0, 256);
    const provenance = "provider_metadata" as const;
    if ("unread" in email) {
      unreadSamples.push(id);
      return { id, title: UNREAD_SAMPLE[email.unread], subtitle: UNREAD_SAMPLE_NOTE, provenance };
    }
    const arrived = email.at === undefined ? undefined : reviewTime(email.at);
    if (arrived) times.push(arrived);
    const subtitle = [reviewSender(email.from), arrived?.text].filter(Boolean).join(" · ");
    return {
      id,
      title: reviewSubject(email.subject),
      ...(subtitle ? { subtitle } : {}),
      provenance,
    };
  });
  return {
    samples,
    ...(unreadSamples.length > 0 ? { unreadSamples } : {}),
    ...(times.length > 0 ? { times } : {}),
  };
}

/** An email's subject as one line, cut where a card still reads well. */
export const reviewSubject = (subject: unknown): string =>
  reviewLine(subject, 200) || "(No subject)";

const SENDER_LIMIT = 200;

/** A whole address, or both its ends when it is absurdly long. */
function senderAddress(value: unknown): string {
  const address = reviewLine(value, 2_000);
  return address.length <= 120
    ? address
    : `${address.slice(0, 40)}…${address.slice(-79)}`.replace(/\p{Surrogate}/gu, "");
}

/** `Name <address>`; several senders by their addresses alone, so that none hides another. */
export function reviewSender(from: ReviewEmailSample["from"]): string {
  const shown = senderAddress(from?.address);
  const others = (from?.others ?? []).map(senderAddress).filter(Boolean);
  if (others.length > 0) return boundedReviewList([shown, ...others], SENDER_LIMIT);
  const named = reviewAddress(reviewLine(from?.name, 60), shown);
  return named.length <= SENDER_LIMIT ? named : shown;
}

/** A name never reads as a second address: `"Doe, Ann"`. */
function quotedName(name: string): string {
  return /[",;:<>@()[\]\\]/u.test(name) ? `"${name.replace(/["\\]/gu, "\\$&")}"` : name;
}

/** "a, b and 12 more", never longer than the limit and never silently cut. */
export function boundedReviewList(items: readonly string[], limit: number): string {
  const all = items.join(", ");
  if (all.length <= limit) return all;
  const room = limit - ` and ${items.length} more`.length;
  const shown: string[] = [];
  let length = 0;
  for (const item of items) {
    length += item.length + (shown.length > 0 ? 2 : 0);
    if (length > room) break;
    shown.push(item);
  }
  const more = `${items.length - shown.length} more`;
  return shown.length > 0 ? `${shown.join(", ")} and ${more}` : more;
}

/** "1 guest", "3 guests". */
export function reviewCount(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

export type ReviewEvent = {
  title: unknown;
  when: string;
  recurring: boolean;
  /** Absent when the account organizes the event itself. */
  organizer?: ReviewPerson;
  /** Everyone invited except the account itself; absent when the action doesn't reach them. */
  guests?: readonly ReviewPerson[];
  /** The provider left guests out of what it returned. */
  guestsIncomplete?: boolean;
};

type ReviewPerson = { name?: unknown; address?: unknown };

/** Who organizes an event, when that is someone else than the account. */
export function reviewOrganizerFact(organizer: ReviewPerson): ToolReviewFact[] {
  const value = reviewAddress(organizer.name, organizer.address);
  return value ? [{ label: "Organizer", value }] : [];
}

/** Everyone else invited, with how many aren't listed. "now": an update may set new guests. */
export function reviewGuestsFact(
  guests: readonly ReviewPerson[],
  incomplete: boolean,
  changes: boolean,
): ToolReviewFact {
  const label = changes ? "Guests now" : "Guests";
  const names = guests.map((guest) => reviewAddress(guest.name, guest.address)).filter(Boolean);
  const count = reviewCount(names.length, "guest", "guests");
  if (names.length === 0) {
    const none = incomplete ? "Guest list not available" : "No guests";
    return { label, value: none, shared: none };
  }
  return incomplete
    ? {
        label,
        value: `${boundedReviewList(names, 900)} (the list is incomplete)`,
        shared: `At least ${count}`,
      }
    : { label, value: boundedReviewList(names, 1000), shared: count };
}

/** The facts of a calendar event a call names only by id, the same for every calendar. */
export function reviewEventFacts(event: ReviewEvent, changes: boolean): ToolReviewFact[] {
  const title = reviewLine(event.title) || "(No title)";
  const when = reviewLine(event.when);
  const facts: ToolReviewFact[] = [
    { label: "Event", value: event.recurring ? `${title} (all occurrences)` : title },
  ];
  // "now": an update's own arguments below may set new times and guests.
  if (when) facts.push({ label: changes ? "When now" : "When", value: when });
  if (event.organizer) facts.push(...reviewOrganizerFact(event.organizer));
  if (event.guests)
    facts.push(reviewGuestsFact(event.guests, event.guestsIncomplete === true, changes));
  return facts;
}
