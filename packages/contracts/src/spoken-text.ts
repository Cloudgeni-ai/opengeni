/**
 * Markdown links and bare addresses as a voice can say them.
 *
 * A realtime voice reads the text it is given aloud, so an address in an
 * answer is spelled out character by character. The label is what the writer
 * meant the reader to see, and a short word after it, such as `(link)`, says
 * that the chat has something to open there: a voice that got the label alone
 * told people that it had no link. An address without a label becomes the word
 * alone. The voice's instructions say what the words mean and not to say them.
 * Only the copy a voice gets changes: what the chat stores keeps its links.
 *
 * The result depends on the text alone, so a replayed entry reads the same.
 */

const LINK = "(link)";
const FILE = "(file)";
const IMAGE = "(image)";
const CHAT = "(chat)";

// The bounds keep an unclosed bracket in a long text from costing a scan of
// the rest of it for every bracket.
const LABEL = String.raw`((?:[^\[\]]|\[[^\[\]]{0,200}\]){0,400})`;
const BRACKETED_ADDRESS = String.raw`(?:<[^<>\n]{0,4000}>|&lt;(?:(?!&[lg]t;)[^\n]){0,4000}&gt;)`;
const PLAIN_ADDRESS = String.raw`(?:[^\s()<>]|\([^\s()<>]{0,2000}\)){1,8000}`;
const TITLE = String.raw`(?:\s+(?:"[^"\n]{0,400}"|'[^'\n]{0,400}'))?`;
const MARKDOWN_LINK = String.raw`\[${LABEL}\]\(\s{0,4}(${BRACKETED_ADDRESS}|${PLAIN_ADDRESS})${TITLE}\s{0,4}\)`;

const MARKDOWN_IMAGE_PATTERN = new RegExp(`!${MARKDOWN_LINK}`, "g");
const MARKDOWN_LINK_PATTERN = new RegExp(MARKDOWN_LINK, "g");

// An address ends at white space, a quote, a backslash (text quoted as JSON)
// or an escaped angle bracket or quote (text inside XML).
const ADDRESS_END = String.raw`(?:(?!&(?:lt|gt|quot|#39);)[^\s<>"'\x60\\|])+`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Not inside a word, except after a line break or angle bracket written as a
// JSON escape, whose last letter is not one.
const ADDRESS_START = String.raw`(?:(?<![\w.+-])|(?<=\\[nrt])|(?<=\\u003[ce]))`;
const BARE_ADDRESS_PATTERN = new RegExp(
  String.raw`(<|&lt;)?${ADDRESS_START}(?:(?:https?|wss?|ftp|file|sandbox|data):|www\.(?=[\w-]+\.)|(?:artifact|session):(?=[0-9a-f]{8}-)|[a-z][a-z0-9+.-]{1,30}:(?=[\w./-]{1,200}/${UUID}))${ADDRESS_END}(>|&gt;)?`,
  "gi",
);
const MAIL_ADDRESS_PATTERN =
  /(?:<|&lt;)?\bmailto:([^\s<>"'&?]{1,320}@[^\s<>"'&?]{1,320})(?:\?[^\s<>"']*)?(?:>|&gt;)?/gi;

/** Whether a parenthesis after a bracket holds an address, not a call or a remark. */
function isAddress(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:|[./#]/i.test(target);
}

/** A label that is itself an address without a scheme, such as `example.com/a/b`. */
function isAddressLabel(label: string): boolean {
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*$/i.test(label);
}

/** A label that is an address with its scheme, such as `https://example.com/a`. */
function isWholeAddress(label: string): boolean {
  return /^(?:https?|wss?|ftp|file|sandbox|data|artifact|session|mailto):\S+$/i.test(label);
}

function addressWord(address: string): string {
  if (/^data:image\//i.test(address)) return IMAGE;
  if (/^(?:artifact|file|sandbox|data):/i.test(address)) return FILE;
  if (/^session:/i.test(address)) return CHAT;
  return LINK;
}

/** The site's own front page is a name people say: `https://example.com/` keeps it before the word. */
function siteName(address: string): string | null {
  const host = /^(?:https?:\/\/)?(?:www\.)?((?:[a-z][a-z-]*\.){1,2}[a-z]{2,})\/?$/i.exec(
    address,
  )?.[1];
  return host && host.length <= 40 ? host : null;
}

function markdownAddress(target: string): string | null {
  const address = target.replace(/^(?:<|&lt;)|(?:>|&gt;)$/g, "");
  return isAddress(address) ? address : null;
}

function linkText(match: string, label: string, target: string): string {
  const address = markdownAddress(target);
  if (address === null) return match;
  const word = addressWord(address);
  // An image inside a link: the link is what opens, so its word is the one.
  const text = label.trim().replace(/\s*\((?:image|file)\)$/, "");
  if (text === "" || isAddressLabel(text)) return word;
  // An address with its scheme gets its word below, and a mail link opens
  // nothing in the chat.
  if (isWholeAddress(text) || /\bhttps?:\/\/\S+$/i.test(text) || /^mailto:/i.test(address)) {
    return text;
  }
  return `${text} ${word}`;
}

function imageText(match: string, label: string, target: string): string {
  const address = markdownAddress(target);
  if (address === null) return match;
  // Files of any kind are shown this way too, such as a PDF or a recording.
  const word = addressWord(address) === FILE ? FILE : IMAGE;
  const text = label.trim();
  return text === "" || isAddressLabel(text) || isWholeAddress(text) ? word : `${text} ${word}`;
}

function bareAddress(match: string, open: string | undefined, close: string | undefined): string {
  const start = open?.length ?? 0;
  const end = match.length - (close?.length ?? 0);
  let address = match.slice(start, end);
  let rest = "";
  if (!close) {
    // Punctuation after an address belongs to the sentence, and so does a
    // closing parenthesis the address never opened.
    let unopened = address.split(")").length - address.split("(").length;
    let length = address.length;
    for (; length > 0; length -= 1) {
      const last = address[length - 1]!;
      if (last === ")" && unopened > 0) unopened -= 1;
      else if (!/[.,;:!?*_~\]}…»”’]/.test(last)) break;
    }
    rest = address.slice(length);
    address = address.slice(0, length);
  }
  // A word before a colon, such as `data: 5`, is not an address.
  if (/^[a-z]*:?$/i.test(address)) return match;
  if (
    /^(?:file|data|https?|wss?|ftp):(?!\/\/)/i.test(address) &&
    !/^data:[\w.+-]+\//i.test(address)
  ) {
    return match;
  }
  const site = siteName(address);
  const word = site ? `${site} ${LINK}` : addressWord(address);
  return `${open && !close ? open : ""}${word}${close && !open ? close : ""}${rest}`;
}

/** Text for a realtime voice, with no address left to read aloud. */
export function spokenLinkText(text: string): string {
  if (!/[:.]|\]\(/.test(text)) return text;
  return text
    .replace(MARKDOWN_IMAGE_PATTERN, imageText)
    .replace(MARKDOWN_LINK_PATTERN, linkText)
    .replace(MAIL_ADDRESS_PATTERN, "$1")
    .replace(BARE_ADDRESS_PATTERN, bareAddress);
}
