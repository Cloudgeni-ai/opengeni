import { Buffer } from "node:buffer";
import {
  type ToolReviewEditedFields,
  toolReviewPartsText,
  type ToolReviewTextPart,
} from "@opengeni/contracts";
import type { ToolGatewayApprovedArguments } from "@opengeni/tool-gateway";
import PostalMime, { type Attachment } from "postal-mime";
import { GmailRestInputError } from "./errors";
import { encodeHeader, escapeQuoted } from "./headers";
import { formatMailbox } from "./mailboxes";
import { mimeBody, mixedEntity } from "./mime";

type EmailFields = {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
};

/** What a person changed in an email before approving it. */
export type ApprovedEmail = {
  /** What goes out. */
  values: EmailFields;
  /** The same as the person saw it: a reference by its words, never its value. */
  shown: EmailFields;
};

/**
 * Carries the person's version from the approval to this adapter, in process.
 * A symbol, so no caller can write it: a tool call's arguments are JSON.
 */
const APPROVED_EMAIL = Symbol("opengeni.approvedEmail");
/**
 * Says in the arguments themselves that a person's version belongs with them.
 * Arguments that say so without carrying it are refused: a copy that lost the
 * symbol must never send the text the person replaced.
 */
const APPROVED_EMAIL_MARK = "$approvedEmail";

const RECIPIENT_FIELDS = ["to", "cc", "bcc"] as const;
const TEXT_FIELDS = ["subject", "body"] as const;

/**
 * The arguments that send the person's version. References the agent wrote and
 * the person kept are looked up; everything the person typed is added after
 * that, so it goes out character for character.
 */
export function approvedEmailArguments(
  toolName: string,
  callArguments: Record<string, unknown>,
  edits: ToolReviewEditedFields,
): ToolGatewayApprovedArguments {
  const kept = { ...callArguments };
  if (toolName !== "send_draft") {
    // The gateway puts together only this version, so what the person took
    // out is never looked up.
    for (const field of [...RECIPIENT_FIELDS, ...TEXT_FIELDS])
      if (edits[field] !== undefined) delete kept[field];
    if (edits.body !== undefined) delete kept.htmlBody;
  }
  const references = (parts: readonly ToolReviewTextPart[] | undefined) =>
    (parts ?? []).flatMap((part) => ("reference" in part ? [part.reference] : []));
  return {
    resolve: {
      call: kept,
      subject: references(edits.subject),
      body: references(edits.body),
    },
    assemble: (resolved) => {
      const values: EmailFields = {};
      const shown: EmailFields = {};
      for (const field of RECIPIENT_FIELDS) {
        const recipients = edits[field];
        if (recipients) values[field] = shown[field] = [...recipients];
      }
      for (const field of TEXT_FIELDS) {
        const parts = edits[field];
        if (!parts) continue;
        const found = resolved[field] as unknown[];
        let next = 0;
        values[field] = parts
          .map((part) => ("text" in part ? part.text : String(found[next++])))
          .join("");
        shown[field] = toolReviewPartsText(parts);
      }
      return {
        ...(resolved.call as Record<string, unknown>),
        [APPROVED_EMAIL_MARK]: true,
        [APPROVED_EMAIL]: { values, shown } satisfies ApprovedEmail,
      } as Record<string, unknown>;
    },
  };
}

/** The person's version in a call's arguments, and the arguments without it. */
export function takeApprovedEmail(
  args: Record<string, unknown>,
): { args: Record<string, unknown>; email: ApprovedEmail } | undefined {
  const email = (args as { [APPROVED_EMAIL]?: ApprovedEmail })[APPROVED_EMAIL];
  if (!email) {
    if (Object.hasOwn(args, APPROVED_EMAIL_MARK))
      throw new GmailRestInputError("The approved version of this email is missing");
    return undefined;
  }
  const rest = { ...args };
  delete rest[APPROVED_EMAIL_MARK];
  delete (rest as { [APPROVED_EMAIL]?: ApprovedEmail })[APPROVED_EMAIL];
  return { args: rest, email };
}

/** What the agent reads in the result: that its text was changed, and to what. */
export function approvedEmailNote({ shown }: ApprovedEmail): Record<string, unknown> {
  return {
    changedByPerson: {
      note: "The person edited this email before approving it. Their version of these fields replaced yours; use it if you write this email again.",
      ...shown,
    },
  };
}

/**
 * A draft's own bytes with only the parts the person changed: a header is
 * replaced where it stands, and new text replaces the old message while the
 * attachments and every other header stay.
 */
export async function editedDraftMime(raw: Buffer, edits: EmailFields): Promise<Buffer> {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
  if (end < 0) throw new GmailRestInputError("Invalid RFC 5322 message headers");
  const separator = end === crlf ? 4 : 2;
  // One entry per header, its folded lines included.
  let headers = raw
    .subarray(0, end)
    .toString("latin1")
    .split(/\r?\n(?![ \t])/u);
  const without = (name: string) =>
    headers.filter((header) => !header.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  const replace = (name: string, written: string | undefined) => {
    // The other headers are the draft's own bytes, one character each; an
    // address or a name outside ASCII goes in as its UTF-8 bytes.
    const value =
      written === undefined ? undefined : Buffer.from(written, "utf8").toString("latin1");
    // eslint-disable-next-line no-control-regex
    if (value !== undefined && /[\u0000-\u001f\u007f]/u.test(value.replaceAll("\r\n ", "")))
      throw new GmailRestInputError(`${name} contains an invalid header character`);
    const at = headers.findIndex((header) =>
      header.toLowerCase().startsWith(`${name.toLowerCase()}:`),
    );
    headers = without(name);
    if (value !== undefined) headers.splice(at < 0 ? headers.length : at, 0, `${name}: ${value}`);
  };
  for (const [field, name] of [
    ["to", "To"],
    ["cc", "Cc"],
    ["bcc", "Bcc"],
  ] as const) {
    const recipients = edits[field];
    if (recipients)
      replace(name, recipients.length ? recipients.map(formatMailbox).join(", ") : undefined);
  }
  if (edits.subject !== undefined) replace("Subject", encodeHeader(edits.subject));
  if (edits.body === undefined) {
    return Buffer.concat([
      Buffer.from(`${headers.join("\r\n")}\r\n\r\n`, "latin1"),
      raw.subarray(end + separator),
    ]);
  }
  const parser = new PostalMime({ maxHeadersSize: 128 * 1024, maxNestingDepth: 128 });
  const parsed = await parser.parse(raw);
  const typeParameters = attachmentTypeParameters(parser);
  for (const name of ["Content-Type", "Content-Transfer-Encoding", "Content-Disposition"])
    headers = without(name);
  if (!headers.some((header) => /^mime-version:/iu.test(header))) headers.push("MIME-Version: 1.0");
  const text = mimeBody(edits.body, undefined);
  const entity = parsed.attachments.length
    ? mixedEntity(
        text,
        parsed.attachments.map((attachment) => ({
          content:
            typeof attachment.content === "string"
              ? Buffer.from(attachment.content)
              : Buffer.from(new Uint8Array(attachment.content)),
          filename: attachment.filename ?? "",
          mimeType: attachment.mimeType,
          typeParameters: typeParameters(attachment),
          // Nothing in plain text shows an inline picture, so it is attached.
          inline: false,
          contentId: undefined,
        })),
      )
    : text;
  return Buffer.concat([Buffer.from(`${headers.join("\r\n")}\r\n`, "latin1"), Buffer.from(entity)]);
}

type MimeNode = {
  content?: unknown;
  childNodes?: MimeNode[];
  contentType?: { parsed?: { params?: Record<string, string> } };
};

/**
 * What a saved attachment's type said besides the type, such as its charset.
 * The parser gives each attachment the content of the part it came from, and
 * leaves the part's own header out.
 */
function attachmentTypeParameters(parser: PostalMime): (attachment: Attachment) => string {
  const byContent = new Map<unknown, Record<string, string>>();
  const visit = (node: MimeNode | undefined) => {
    if (node?.content) byContent.set(node.content, node.contentType?.parsed?.params ?? {});
    for (const child of node?.childNodes ?? []) visit(child);
  };
  visit((parser as unknown as { root?: MimeNode }).root);
  return (attachment) => {
    const params: Record<string, string> =
      byContent.get(attachment.content) ??
      // An invitation is the one attachment the parser turns into UTF-8.
      (attachment.method !== undefined ||
      /^(?:text\/calendar|application\/ics)$/iu.test(attachment.mimeType)
        ? { charset: "UTF-8", ...(attachment.method ? { method: attachment.method } : {}) }
        : {});
    return Object.entries(params)
      .filter(
        ([name, value]) =>
          // Its name stands in Content-Disposition.
          name !== "name" &&
          /^[a-z0-9!#$&^_.+-]+$/iu.test(name) &&
          /^[\x20-\x7e]{1,900}$/u.test(value),
      )
      .map(([name, value]) => `;\r\n ${name}="${escapeQuoted(value)}"`)
      .join("");
  };
}
