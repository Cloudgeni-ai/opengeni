import { toolReviewFields, type InboxItem, type ToolActionReview } from "@opengeni/sdk";
import type { ApprovalReviewOutcome } from "@opengeni/react/approval-review-model";
import { CheckIcon, XIcon } from "lucide-react";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { InboxApprovalRowView } from "@/components/inbox-approval-row";
import { InboxRow, KindIcon } from "@/components/inbox-row";

import { KitSection, StateCell, StatesGrid } from "../kit";

/* ----------------------------------------------------------------------------
   Approvals waiting in the inbox. The real inbox row, with the title and body
   the inbox projection now writes: what the action does, and where it runs.
   "Before" shows what the same approvals said when the row used the raw tool
   name (and an app action's question sat in a code chip).
   -------------------------------------------------------------------------- */

const updated = new Date(Date.now() - 2 * 3_600_000).toISOString();

function approval(id: string, title: string, body: string): InboxItem {
  return {
    id,
    workspaceId: "ws-kit",
    sessionId: "session-kit",
    sessionTitle: "Personal agent",
    kind: "approval",
    sourceKey: id,
    title,
    subtitle: "",
    body,
    facts: [],
    link: null,
    eventSequence: null,
    choices: [],
    urgency: "normal",
    status: "open",
    unread: false,
    snoozedUntil: null,
    createdAt: updated,
    updatedAt: updated,
    resolvedAt: null,
  };
}

/** A Gmail approval's saved review with these fields. */
function email(
  fields: [key: string, label: string, preview: string][],
  overrides: Partial<ToolActionReview> = {},
): ApprovalReviewOutcome {
  return {
    kind: "review",
    review: {
      version: 1,
      id: "kit",
      actionDigest: "kit",
      revision: "1",
      status: "pending",
      title: "Send email",
      toolName: "send_message",
      effects: [],
      fields: fields.map(([key, label, preview]) => ({
        path: `/$email/${key}`,
        key,
        label,
        preview,
        truncated: false,
      })),
      moreFields: 0,
      reason: "",
      createdAt: updated,
      updatedAt: updated,
      approveLabel: "Send email",
      availableActions: ["approve", "reject"],
      detailsAvailable: true,
      ...overrides,
    } satisfies ToolActionReview,
  };
}

const colleagues = Array.from({ length: 12 }, (_, index) => `person${index + 1}@example.com`);

/** A tool call's saved review, built from its arguments the way the server does. */
function call(
  toolName: string,
  args: unknown,
  context: Partial<Parameters<typeof toolReviewFields>[1]>,
): ApprovalReviewOutcome {
  return email([], {
    toolName,
    ...toolReviewFields(args, { kind: "api", title: toolName, ...context }, toolName),
  });
}

const outlookEvent = [
  { label: "Event", value: "Budget review" },
  { label: "When now", value: "Tue 2027-01-05 10:00 to 11:00 (UTC)" },
  { label: "Guests now", value: "kari@example.com, ola@example.com" },
];

/** The inbox's own approval row, for what reading its review came to. */
function ApprovalRow(props: {
  item: InboxItem;
  outcome: ApprovalReviewOutcome | undefined;
  changed?: boolean;
}) {
  return (
    <ul className="w-full">
      <InboxApprovalRowView
        item={props.item}
        outcome={props.outcome}
        changed={props.changed}
        icon={<KindIcon item={props.item} />}
        unread={false}
        title={props.item.title}
        meta={[props.item.body, props.item.sessionTitle ?? "Untitled session"].filter(Boolean)}
        when={props.item.updatedAt}
        menu={<DropdownMenuItem>Open session</DropdownMenuItem>}
        pending={undefined}
        onDecide={() => undefined}
        onOpen={() => undefined}
      />
    </ul>
  );
}

function Row({ item, before }: { item: InboxItem; before?: boolean }) {
  return (
    <ul className="w-full">
      <InboxRow
        icon={<KindIcon item={item} />}
        unread={false}
        title={item.title}
        body={
          before && item.body ? (
            <code className="my-0.5 inline-block max-w-full truncate rounded-[6px] bg-surface-2 px-1.5 py-0.5 align-top font-mono text-xs text-fg">
              {item.body}
            </code>
          ) : undefined
        }
        meta={[
          before ? (item.body ? null : "Approval") : item.body || "Approval",
          item.sessionTitle ?? "Untitled session",
        ].filter((part): part is string => Boolean(part))}
        when={item.updatedAt}
        actions={
          <>
            <RowButton>
              <XIcon />
              Deny
            </RowButton>
            <RowButton>
              <CheckIcon />
              Approve
            </RowButton>
          </>
        }
        menu={<DropdownMenuItem>Open session</DropdownMenuItem>}
        onOpen={() => undefined}
      />
    </ul>
  );
}

export default function InboxApprovalsSection() {
  return (
    <KitSection sectionKey="inbox-approvals">
      <StatesGrid title="Who an email reaches" columns={1}>
        <StateCell label="Every recipient field" align="stretch">
          <ApprovalRow
            item={approval("e1", "Send email", "Gmail")}
            outcome={email([
              ["to", "To", "Kari Nordmann <kari@example.com>"],
              ["cc", "Cc", "board@example.com"],
              ["bcc", "Bcc", "archive@example.com"],
              ["subject", "Subject", "Lunch on Friday"],
              ["textBody", "Message", "Hi Kari,\n\nSee you at noon."],
            ])}
          />
        </StateCell>
        <StateCell label="Changed by the person, not sent yet" align="stretch">
          <ApprovalRow
            changed
            item={approval("e1c", "Send email", "Gmail")}
            outcome={email([
              ["to", "To", "Kari Nordmann <kari@example.com>"],
              ["subject", "Subject", "Lunch on Friday"],
            ])}
          />
        </StateCell>
        <StateCell label="Long list" align="stretch">
          <ApprovalRow
            item={approval("e2", "Send email", "Gmail")}
            outcome={email([
              ["to", "To", colleagues.join(", ")],
              ["subject", "Subject", "Q4 numbers"],
            ])}
          />
        </StateCell>
        <StateCell label="What the card warns of or explains" align="stretch">
          <ApprovalRow
            item={approval("e6", "Invite someone to your organization?", "")}
            outcome={email([], {
              toolName: "admin_action_call",
              consequence: "Sent by the agent: email kari@example.com, role admin.",
            })}
          />
        </StateCell>
        <StateCell label="Loading" align="stretch">
          <ApprovalRow item={approval("e3", "Send draft", "Gmail")} outcome={undefined} />
        </StateCell>
        <StateCell label="Details can't be read" align="stretch">
          <ApprovalRow item={approval("e4", "Send draft", "Gmail")} outcome={{ kind: "failed" }} />
        </StateCell>
        <StateCell label="No access" align="stretch">
          <ApprovalRow item={approval("e5", "Send draft", "Gmail")} outcome={{ kind: "denied" }} />
        </StateCell>
        <StateCell label="Long addresses" align="stretch">
          <ApprovalRow
            item={approval("e7", "Send email", "Gmail")}
            outcome={email([
              [
                "to",
                "To",
                "kari.nordmann@northwind-consulting.example.com, Ola Berg <ola.berg@example.com>",
              ],
              [
                "cc",
                "Cc",
                "accounts.payable.nordics@international-shipping.example.com, eva@example.com",
              ],
              ["subject", "Subject", "Invoice 2041"],
            ])}
          />
        </StateCell>
      </StatesGrid>
      <StatesGrid title="What a meeting or message says" columns={1}>
        <StateCell label="Google event, new time and title" align="stretch">
          <ApprovalRow
            item={approval("m1", "Update event", "Google Calendar")}
            outcome={call(
              "update_event",
              { eventId: "e1", title: "Budget review, part 2", start: "2027-01-06T10:00" },
              {
                event: {
                  title: "Budget review",
                  when: "Tue 5 Jan 2027, 10:00–11:00",
                  movesTo: "Wed 6 Jan 2027, 10:00–11:00",
                  emails: "all",
                },
                affected: {
                  facts: [{ label: "Guests now", value: "kari@example.com, ola@example.com" }],
                },
              },
            )}
          />
        </StateCell>
        <StateCell label="Google event without guests" align="stretch">
          <ApprovalRow
            item={approval("m2", "Update event", "Google Calendar")}
            outcome={call(
              "update_event",
              { eventId: "e1", start: "2027-01-06T10:00" },
              {
                event: {
                  title: "Focus time",
                  when: "Tue 5 Jan 2027, 10:00–11:00",
                  movesTo: "Wed 6 Jan 2027, 10:00–11:00",
                },
              },
            )}
          />
        </StateCell>
        <StateCell label="Outlook event, new time and title" align="stretch">
          <ApprovalRow
            item={approval("m3", "Update event", "Outlook Calendar")}
            outcome={call(
              "me_updateevents",
              {
                path: { "event-id": "e1" },
                body: {
                  subject: "Budget review, part 2",
                  start: { dateTime: "2027-01-06T10:00:00", timeZone: "Europe/Oslo" },
                  end: { dateTime: "2027-01-06T11:00:00", timeZone: "Europe/Oslo" },
                },
              },
              { affected: { facts: outlookEvent } },
            )}
          />
        </StateCell>
        <StateCell label="Teams message with a mention" align="stretch">
          <ApprovalRow
            item={approval("m4", "Send message", "Microsoft Teams")}
            outcome={call(
              "chats_createmessages",
              {
                path: { "chat-id": "19:launch@thread.v2" },
                body: {
                  body: { content: "Hi Kari" },
                  mentions: [{ id: 0, mentionText: "Kari" }],
                },
              },
              {},
            )}
          />
        </StateCell>
        <StateCell label="Reply that may go to an email thread" align="stretch">
          <ApprovalRow
            item={approval("m5", "Reply to message", "Front")}
            outcome={call(
              "reply_to_message",
              { conversation_id: "CAF1@mail.example.com", text: "Thursday works for us." },
              {},
            )}
          />
        </StateCell>
        <StateCell label="Reply that names only its app" align="stretch">
          <ApprovalRow
            item={approval("m6", "Reply", "Outlook Mail")}
            outcome={call("outlook_reply", { text: "Thursday works for us." }, {})}
          />
        </StateCell>
      </StatesGrid>
      <StatesGrid title="After" columns={1}>
        <StateCell label="Gmail, several messages" align="stretch">
          <Row item={approval("a1", "Move 3 messages to Trash", "Gmail")} />
        </StateCell>
        <StateCell label="Outlook draft" align="stretch">
          <Row item={approval("a2", "Save a draft email", "Outlook Mail")} />
        </StateCell>
        <StateCell label="Several accounts of one connected tool" align="stretch">
          <Row item={approval("a3", "Create issue", "Linear · Product team")} />
        </StateCell>
        <StateCell label="App action" align="stretch">
          <Row item={approval("a4", "Invite kari@example.com to your organization?", "")} />
        </StateCell>
      </StatesGrid>
      <StatesGrid title="Before" columns={1}>
        <StateCell label="Gmail, several messages" align="stretch">
          <Row before item={approval("b1", "batch_modify_messages", "")} />
        </StateCell>
        <StateCell label="App action" align="stretch">
          <Row
            before
            item={approval(
              "b4",
              "admin_action_call",
              "Invite kari@example.com to your organization?",
            )}
          />
        </StateCell>
      </StatesGrid>
    </KitSection>
  );
}
