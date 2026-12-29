import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { ToolReviewEditable } from "./tool-review-edits";
import { z } from "zod";

/** Gmail's batch modify limit: one review never selects more messages than this. */
export const TOOL_REVIEW_SELECTION_LABELS_MAX = 1000;
/**
 * An exact moment the review's own words name. `text` is how it stands there
 * ("Mon 28 Dec 2026, 10:00–11:00 (Europe/Oslo)"), for a surface that can't
 * know the reader's time zone; a card writes it in the device's own instead.
 * An all-day event has none: its date is the same everywhere.
 */
export const ToolReviewTime = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      text: z.string().min(1).max(256),
      start: z.string().max(40),
      end: z.string().max(40).optional(),
      /** The IANA zone the event itself is kept in, when it has one. */
      zone: z.string().max(64).optional(),
    })
    .strict(),
);
export type ToolReviewTime = z.infer<typeof ToolReviewTime>;
/** One selected item described by trusted provider metadata, never by agent arguments. */
const ToolReviewSelectionLabel = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().max(256),
      title: z.string().max(256),
      subtitle: z.string().max(256).optional(),
      /** When it arrived. Only the details page reads it; a sample's subtitle says it. */
      at: z.string().max(40).optional(),
      provenance: z.literal("provider_metadata"),
    })
    .strict(),
);
/**
 * One record a review names as what the action acts on. The server's
 * reviews name them from trusted provider metadata (`provider_metadata`); a
 * host that builds its own review (`loadReview`) names them from its own
 * records (`host`). Never from the call's arguments.
 */
const ToolReviewSample = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().max(256),
      title: z.string().max(256),
      subtitle: z.string().max(256).optional(),
      provenance: z.enum(["provider_metadata", "host"]),
      /** What couldn't be read, so `title` says that instead of naming it. */
      unread: z.enum(["message", "conversation"]).optional(),
    })
    .strict(),
);

/**
 * Access the connected account still lacks for the action, read from the
 * account's own grant when the review was prepared. Approving first asks the
 * provider for exactly these scopes on that account; the approval still
 * covers only this one call.
 */
export const ToolReviewAccessNeeded = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerDomain: z.string().min(1).max(256),
      connectionId: z.string().min(1).max(256),
      scopes: z.array(z.string().min(1).max(2048)).min(1).max(32),
    })
    .strict(),
);
export type ToolReviewAccessNeeded = z.infer<typeof ToolReviewAccessNeeded>;

/** Trusted adapter hints, never read from agent arguments or tool output. */
export const ToolReviewContext = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["generic", "gmail", "api"]).default("generic"),
      /** The address of the server the tool runs on, from its configuration, never from the call. */
      server: z.string().max(2048).optional(),
      title: z.string().max(256).optional(),
      accountLabel: z.string().max(256).optional(),
      fieldLabels: z.record(primitives.string, z.string().max(256)).optional(),
      protectedFields: z.array(primitives.string).optional(),
      /**
       * Paths of arguments the card leaves out because its title already names
       * what they identify ("/sessionId"). Details still lists them.
       */
      detailsOnly: z.array(z.string().max(1024)).max(32).optional(),
      email: z
        .object({
          from: z.string().max(4096),
          to: z.string().max(32768),
          cc: z.string().max(32768),
          bcc: z.string().max(32768),
          /** Where replies go instead of `from`; absent when the message names nobody. */
          replyTo: z.string().max(32768).optional(),
          subject: z.string().max(32768),
          textBody: z.string().max(262144),
          htmlBody: z.string().max(262144),
          contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
          attachments: z
            .array(
              z
                .object({
                  name: z.string().max(1024),
                  mediaType: z.string().max(256),
                  bytes: primitives.nonnegativeInteger,
                })
                .strict(),
            )
            .max(100),
          /** The message a reply answers, from the mailbox itself, never from the call. */
          inReplyTo: z
            .object({ from: z.string().max(4096), subject: z.string().max(32768) })
            .strict()
            .optional(),
        })
        .strict()
        .optional(),
      /**
       * The calendar event the call adds, changes or deletes, in words a person
       * reads. A new event is what the call creates; for a change or deletion
       * it is the event as the calendar holds it now, never the call's text.
       */
      event: z
        .object({
          title: z.string().max(1024),
          /** "Mon 28 Dec 2026, 10:00–11:00". */
          when: z.string().max(256),
          /** The time after a change that sets it, worded the same way. */
          movesTo: z.string().max(256).optional(),
          where: z.string().max(1024).optional(),
          guests: z.array(z.string().max(1024)).max(200).optional(),
          description: z.string().max(65536).optional(),
          /** The call acts on one occurrence of a repeating event, or on all of them. */
          repeats: z.enum(["one", "every"]).optional(),
          /** Which guests the calendar emails about it; absent when it has no guests. */
          emails: z.enum(["none", "all", "externalOnly"]).optional(),
        })
        .strict()
        .optional(),
      /** The mailbox's own names for the label ids the call uses. */
      labelNames: z.record(primitives.string, z.string().max(256)).optional(),
      samples: z.array(ToolReviewSelectionLabel).max(3).optional(),
      /** The samples that couldn't be read: their titles say so. */
      unreadSamples: z.array(z.string().max(256)).max(3).optional(),
      /** The exact moments the texts above and below name. */
      times: z.array(ToolReviewTime).max(16).optional(),
      /**
       * What an app action changes, as facts the server read from its own
       * records when the approval was prepared ("Connection: Gmail",
       * "Account: anna@example.com"); never text from the call's arguments.
       * Other first-party calls the worker reviews state their target the
       * same way ("Repository", "Branch"), under fixed labels. When present,
       * the card lists these facts and the raw arguments stay in Details.
       */
      targetFacts: z
        .array(
          z
            .object({
              label: z.string().max(64),
              value: z.string().max(256),
            })
            .strict(),
        )
        .max(12)
        .optional(),
      /**
       * Who and what a call reaches when its arguments carry only identifiers
       * (a calendar event's guests, a Teams chat's members), read from the
       * provider with the account the action runs on. Shown above the call's
       * own arguments, which stay on the card.
       */
      affected: z
        .object({
          facts: z
            .array(
              z
                .object({
                  label: z.string().max(64),
                  value: z.string().max(1000),
                  /**
                   * The value for everyone except the person whose own account
                   * it was read with ("3 guests"); absent, they don't see it.
                   */
                  shared: z.string().max(256).optional(),
                })
                .strict(),
            )
            .max(12),
          /** Labels of what could not be read, so the card says so. */
          unread: z.array(z.string().max(64)).max(12).optional(),
          /**
           * What was shown, as a digest. The runtime reads it again right
           * before the approved call runs and refuses when it changed.
           */
          sha256: primitives.string.regex(/^[0-9a-f]{64}$/).optional(),
        })
        .strict()
        .optional(),
      /**
       * Provider metadata for the whole selection, read when the review was
       * prepared. Only the details page reads it; entries may be missing.
       */
      selectionLabels: z
        .array(ToolReviewSelectionLabel)
        .max(TOOL_REVIEW_SELECTION_LABELS_MAX)
        .optional(),
      accessNeeded: ToolReviewAccessNeeded.optional(),
      /**
       * An update's current values, read by the server from its own records
       * when the approval was prepared: only the fields the call sets, never
       * a secret. With the call's values they show what changes
       * (`ToolActionReview.changes`). `revision` is the record's version then.
       */
      before: z
        .object({
          values: z.record(primitives.string, z.unknown()),
          revision: z.string().max(64).optional(),
          /** Who it was read as: they see it again without another read. */
          subjectId: z.string().max(256).optional(),
          /**
           * `paired_read`: read with a paired read as `subjectId`, possibly of
           * their own data (a draft), so only they see it again; nobody else
           * by their own access to the record.
           */
          source: z.literal("paired_read").optional(),
        })
        .strict()
        .optional(),
      /**
       * What the fields read as after the update, where that isn't the value
       * the call sends (a patch merged into the current value, changes
       * applied to a list), computed with `before` from the same read.
       * `replaces` names the sent fields such a result stands for.
       */
      after: z
        .object({
          values: z.record(primitives.string, z.unknown()),
          replaces: z.array(z.string().max(128)).max(32).optional(),
          merges: z.array(z.string().max(128)).max(32).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
);
export type ToolReviewContext = z.infer<typeof ToolReviewContext>;

/**
 * The review context as one viewer may read it. Names of affected people and
 * records come from the account's own data, so a viewer who may not see that
 * account's values gets only the shared wording.
 */
export function toolReviewContextForViewer(
  context: ToolReviewContext | undefined,
  seesAccountValues: boolean,
): ToolReviewContext | undefined {
  if (!context?.affected || seesAccountValues) return context;
  const facts = context.affected.facts.flatMap(({ label, shared }) =>
    shared === undefined ? [] : [{ label, value: shared }],
  );
  const { detailsOnly, ...shown } = context;
  return {
    ...shown,
    // An identifier stays on the card of whoever isn't told what it names.
    ...(detailsOnly && facts.length === context.affected.facts.length ? { detailsOnly } : {}),
    affected: { ...context.affected, facts },
  };
}

// Names are exact saved identities, never display labels. A name protected by
// any reachable schema stays protected at every depth (conservative for sibling
// properties with the same name). Never truncate this set and expose its tail.
function schemaProtectedFields(root: Record<string, unknown>): string[] {
  const protectedFields = new Set<string>();
  const seen = new WeakMap<object, Set<string | undefined>>();
  let visited = 0;
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const refuse = () => {
    throw new Error("Tool review schema cannot be safely displayed");
  };
  const visit = (node: unknown, owner?: string, depth = 0): void => {
    if (!object(node)) return;
    const owners = seen.get(node) ?? new Set<string | undefined>();
    if (owners.has(owner)) return;
    owners.add(owner);
    seen.set(node, owners);
    if (++visited > 20000 || depth > 100) refuse();
    if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined) refuse();
    // A nested resource identifier changes the resolution base of local refs.
    if (node !== root && node.$id !== undefined) refuse();
    if (node.writeOnly === true) {
      if (owner === undefined) refuse();
      protectedFields.add(owner!);
    }
    if (node.contentSchema !== undefined) {
      // Encoded content is one opaque argument value. Nested privacy annotations
      // cannot be applied to its string without decoding and changing the bytes.
      if (owner === undefined) refuse();
      protectedFields.add(owner!);
    }
    if (typeof node.$ref === "string") {
      if (node.$ref !== "#" && !node.$ref.startsWith("#/")) refuse();
      let target: unknown = root;
      if (node.$ref !== "#")
        for (const part of node.$ref.slice(2).split("/")) {
          const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
          if (!object(target) || !Object.hasOwn(target, key)) refuse();
          target = (target as Record<string, unknown>)[key];
        }
      if (!object(target) && typeof target !== "boolean") refuse();
      visit(target, owner, depth + 1);
    }
    if (object(node.properties))
      for (const [key, schema] of Object.entries(node.properties)) visit(schema, key, depth + 1);
    for (const key of [
      "items",
      "additionalItems",
      "additionalProperties",
      "unevaluatedItems",
      "unevaluatedProperties",
      "contains",
      "if",
      "then",
      "else",
      "not",
    ]) {
      const value = node[key];
      if (Array.isArray(value)) for (const child of value) visit(child, owner, depth + 1);
      else visit(value, owner, depth + 1);
    }
    for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
      if (Array.isArray(node[key])) for (const child of node[key]) visit(child, owner, depth + 1);
    }
    // A pattern cannot be represented by this exact-name privacy contract.
    // Protect its containing object if any branch declares a private value.
    for (const key of ["patternProperties", "dependentSchemas", "dependencies"]) {
      if (object(node[key]))
        for (const child of Object.values(node[key])) visit(child, owner, depth + 1);
    }
  };
  try {
    visit(root);
    return [...protectedFields];
  } catch {
    // Review formatting must not change Allow/Block execution. Unsupported
    // schema privacy is conservative: display no values, never guess a key.
    return ["*"];
  }
}

/** The address in `ToolReviewContext.server`; undefined when a server's URL can't be read. */
export function toolServerAddress(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "").origin;
  } catch {
    return undefined;
  }
}

export function toolReviewContextFromSchema(
  inputSchema: unknown,
  hints: Omit<ToolReviewContext, "fieldLabels" | "protectedFields">,
): ToolReviewContext {
  const schema =
    inputSchema && typeof inputSchema === "object" ? (inputSchema as Record<string, unknown>) : {};
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? Object.entries(schema.properties)
      : [];
  const clean = (text: string) =>
    text
      .replaceAll("\u0000", "")
      .replace(/\p{Surrogate}/gu, "�")
      .slice(0, 256);
  return {
    kind: hints.kind,
    ...(hints.server ? { server: hints.server } : {}),
    ...(hints.title ? { title: clean(hints.title) } : {}),
    ...(hints.accountLabel ? { accountLabel: clean(hints.accountLabel) } : {}),
    fieldLabels: Object.fromEntries(
      properties
        .slice(0, 128)
        .flatMap(([key, value]) =>
          value && typeof value === "object" && typeof value.title === "string"
            ? [[key, clean(value.title)]]
            : [],
        ),
    ),
    protectedFields: schemaProtectedFields(schema),
  };
}

export const ToolReviewStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "pending",
    "approved",
    "executing",
    "completed",
    "partial",
    "unknown",
    "rejected",
    "cancelled",
    "expired",
    "revoked",
    "blocked",
    "stale",
    "failed",
    "unavailable",
  ]),
);
export type ToolReviewStatus = z.infer<typeof ToolReviewStatus>;
export const ToolReviewField = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      path: primitives.string,
      label: primitives.string,
      /**
       * The argument name the label stands for ("subject", "isReminderOn"),
       * when the field is one, so a host can name it in its own language.
       * Absent for facts the server states under its own label.
       */
      key: z.string().max(256).optional(),
      preview: primitives.string,
      /** The value when it is a plain yes or no, so a host says it in its own language. */
      booleanValue: z.boolean().optional(),
      count: z.number().int().nonnegative().optional(),
      truncated: primitives.boolean,
      protected: primitives.optionalBoolean,
    })
    .strict(),
);
/**
 * Why the action waits or is blocked, as a code a host can word itself; the
 * English sentence stays in `reason`.
 */
export const ToolReviewReasonCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "asks_by_setting",
    "asks_by_default",
    "blocked_by_setting",
    "blocked_by_conflict",
    "blocked_by_default",
  ]),
);
export type ToolReviewReasonCode = z.infer<typeof ToolReviewReasonCode>;
/**
 * The agent whose Can use rule made a call ask or blocked it, with that rule
 * (docs/agents.md). Absent when the connection's own settings decided. The
 * `reasonCode` stays `asks_by_default` or `blocked_by_default` for hosts that
 * don't read it.
 */
export const ToolReviewAgentRule = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      agentId: z.string().max(256),
      agentName: z.string().max(256),
      connector: z.string().max(512),
      tool: z.string().max(256),
      permission: z.enum(["ask", "block"]),
    })
    .strict(),
);
export type ToolReviewAgentRule = z.infer<typeof ToolReviewAgentRule>;
/**
 * One field an update changes, as display text, so every surface shows the
 * same old → new and line diff. `format`: `text` for long or multi-line text
 * and `list` for one item per line (both read as a line diff), `value` for a
 * short value (read as old → new). `before`/`after` are null when it has none.
 */
export const ToolReviewChange = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      key: z.string().max(256),
      label: z.string().max(256),
      format: z.enum(["text", "list", "value"]),
      before: z.string().max(262_144).nullable(),
      after: z.string().max(262_144).nullable(),
    })
    .strict(),
);
export type ToolReviewChange = z.infer<typeof ToolReviewChange>;
export const ToolActionReview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      id: primitives.string,
      actionDigest: primitives.string,
      revision: primitives.string,
      status: ToolReviewStatus,
      title: primitives.string,
      /**
       * The tool's own name without its server prefix ("create_event"), so a
       * host can name the action and its fields in its own language.
       */
      toolName: z.string().max(256).optional(),
      accountLabel: z.string().optional(),
      consequence: z.string().optional(),
      /**
       * What kind of consequence `consequence` states, so a card can mark it:
       * `irreversible` (it can't be undone) or `external` (it reaches people
       * or systems outside, such as sending a message). Absent: a plain note.
       */
      consequenceKind: z.enum(["irreversible", "external"]).optional(),
      effects: z.array(primitives.string),
      selectionCount: z.number().int().nonnegative().optional(),
      selectionKind: z.enum(["messages", "threads"]).optional(),
      /**
       * Up to three of the records the action acts on, by name; with
       * `selectionCount`, the card adds "and N more".
       */
      samples: z.array(ToolReviewSample).max(3).optional(),
      fields: z.array(ToolReviewField),
      /**
       * The exact moments that rows, samples and changes name, each with its
       * text there, so a card can write them in the reader's own time zone.
       */
      times: z.array(ToolReviewTime).max(16).optional(),
      moreFields: primitives.nonnegativeInteger,
      reason: primitives.string,
      reasonCode: ToolReviewReasonCode.optional(),
      agentRule: ToolReviewAgentRule.optional(),
      createdAt: primitives.string,
      updatedAt: primitives.string,
      approveLabel: primitives.string,
      /**
       * Set when `approveLabel` is the plain default ("Approve action", or
       * "Allow" for an app action), so a host shows its own word for it.
       * Absent when the label names the action ("Move to Trash").
       */
      approveLabelCode: z.enum(["approve_action", "allow"]).optional(),
      availableActions: z.array(z.enum(["approve", "reject"])),
      /**
       * Who alone can approve this waiting action, when not everyone who can
       * control the chat may: it runs on someone's own (Only me) account.
       * `account_owner` means another person, so this viewer can only decline;
       * `you` means the viewer, shown in chats shared with the workspace.
       */
      approvedBy: z.enum(["you", "account_owner"]).optional(),
      /** The account owner's name, with `approvedBy: "account_owner"`, when known. */
      accountOwnerLabel: z.string().optional(),
      /**
       * Access the action's account lacked when it was held for review, which
       * approving asks the provider for first (see `ToolReviewAccessNeeded`).
       * It stays after the decision, so a review rendered again looks the same.
       */
      accessNeeded: ToolReviewAccessNeeded.optional(),
      /**
       * What an update changes: each field it sets that differs from the
       * value the server read when it was requested, old and new as display
       * text (see `toolReviewChanges`). Absent when nothing was read.
       */
      changes: z.array(ToolReviewChange).max(32).optional(),
      /**
       * With `changes`: the other fields the update sets, by label, whose
       * current value wasn't read, so they show only as sent.
       */
      otherFields: z.array(z.string().max(64)).max(16).optional(),
      /**
       * The record changed after the version the call expects, so allowing it
       * fails its version check and the changes may not match what it replaces.
       */
      changedSinceRequested: primitives.optionalBoolean,
      /** For an app action: whether it creates, updates or removes something. */
      changeKind: z.enum(["create", "update", "delete"]).optional(),
      detailsAvailable: primitives.boolean,
      /**
       * What this viewer may change before approving, with its whole current
       * value (`ToolReviewEdits`). Only where the workspace has decision cards
       * on; absent, the action is approved as it is.
       */
      editable: ToolReviewEditable.optional(),
      /** A person changed it before approving: the review shows their version. */
      edited: primitives.optionalBoolean,
      /**
       * Changes whom something reaches, or names people its rows leave out:
       * only the full card offers Approve, never the inbox or a notification.
       * On an app action, whose question is whole in the inbox, it holds back
       * only a notification, also in an app that doesn't read `knownHarmless`.
       */
      approveOnCard: primitives.optionalBoolean,
      /**
       * While it waits: the server knows this tool, by its server and name, or
       * this app action, by its whole request, as one that reaches nobody,
       * spends nothing and removes nothing. Only then may a notification offer
       * Approve, if `approvableUnseen` finds nobody in the call either.
       */
      knownHarmless: primitives.optionalBoolean,
    })
    .strict(),
);
export type ToolActionReview = z.infer<typeof ToolActionReview>;
export const ToolReviewDetailsPage = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      id: primitives.string,
      actionDigest: primitives.string,
      path: primitives.string,
      items: z.array(
        z
          .object({
            label: primitives.string,
            value: primitives.string,
            /** A secondary line, such as a selected message's sender and identifier. */
            detail: z.string().optional(),
            path: z.string().optional(),
            truncated: primitives.optionalBoolean,
          })
          .strict(),
      ),
      /** The exact moments the items' `detail` lines name, as in `ToolActionReview.times`. */
      times: z.array(ToolReviewTime).max(50).optional(),
      total: primitives.nonnegativeInteger,
      nextOffset: z.number().int().nonnegative().nullable(),
    })
    .strict(),
);
export type ToolReviewDetailsPage = z.infer<typeof ToolReviewDetailsPage>;

export {
  TOOL_REVIEW_CHANGED,
  TOOL_REVIEW_HIDDEN,
  toolReviewAddressChange,
  toolReviewBeforeValues,
  toolReviewChangeFacts,
  toolReviewChangeSummary,
  toolReviewChangedSinceRequested,
  toolReviewChanges,
  toolReviewOtherFields,
  type ToolReviewAfter,
  type ToolReviewBefore,
} from "./tool-review-changes";
export {
  decodeReviewArguments,
  safeReviewValue,
  toolReviewAction,
  toolReviewArgumentTimes,
  toolReviewDetails,
  toolReviewFieldLabel,
  toolReviewFields,
  toolReviewIdempotencyKeys,
} from "./tool-review-presentation";
export * from "./tool-review-text";
export * from "./tool-review-times";
export * from "./tool-review-edits";
export {
  editableEmailToolSends,
  editableReviewEmail,
  editedReviewEmail,
} from "./tool-review-email-edits";
