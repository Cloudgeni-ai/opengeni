import { ApprovalSurface, type PendingApproval } from "@opengeni/react";
import { useRef, useState } from "react";
import { SecretsUiProvider } from "@opengeni/react/session-ui";
import {
  OpenGeniApiError,
  toolReviewAction,
  toolReviewDetails,
  toolReviewFields,
  type ToolActionReview,
} from "@opengeni/sdk";
import type { ToolReviewContext, ToolReviewEditable } from "@opengeni/contracts";

import { webSecretsUi } from "@opengeni/react/app/lib/secrets-ui";
import DescendantRequests, {
  type DescendantRequestsClient,
} from "@opengeni/react/app/components/session/descendant-requests";
import { KitBlock, KitSection, StateCell, StatesGrid } from "../kit";
import { ChatFrame, kitEvent, lead, showPart } from "./chat-shared";

/* ----------------------------------------------------------------------------
   Tool and action approvals, rendered by the real ApprovalSurface with
   reviews built by the same presentation functions the server uses.
   -------------------------------------------------------------------------- */

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Scene = {
  approval: PendingApproval;
  review: ToolActionReview | null;
  context?: ToolReviewContext;
};

function scene(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  options: {
    context?: ToolReviewContext;
    display?: PendingApproval["display"];
    reason?: string;
    legacy?: boolean;
    /** What the person may change before approving. */
    editable?: ToolReviewEditable;
  } = {},
): Scene {
  const approval: PendingApproval = {
    id: `kit-${id}`,
    name: toolName,
    arguments: JSON.stringify(args),
    ...(options.display ? { display: options.display } : {}),
  };
  if (options.legacy) return { approval, review: null };
  const action = toolReviewAction(toolName, args, options.context);
  const { fields, moreFields } = toolReviewFields(args, options.context, toolName);
  const review = {
    version: 1,
    id: approval.id,
    actionDigest: `kit-${id}`,
    revision: "kit-1",
    status: "pending",
    ...action,
    ...(options.context?.accountLabel ? { accountLabel: options.context.accountLabel } : {}),
    samples: options.context?.samples ?? [],
    fields,
    moreFields,
    reason: options.reason ?? "",
    createdAt: "2026-09-26T11:48:00Z",
    updatedAt: "2026-09-26T11:48:00Z",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...(options.editable ? { editable: options.editable } : {}),
  } as ToolActionReview;
  return { approval, review, ...(options.context ? { context: options.context } : {}) };
}

const EMAIL_BODY = [
  "Hi Sam,",
  "",
  "Thanks for the call today. As promised, here is the summary of what we agreed:",
  "",
  "- We move the launch to 12 November.",
  "- Your team sends the final copy by Friday.",
  "- I book the photographer for the week after.",
  "",
  "Talk soon,",
  "Alex",
].join("\n");

const SEND_EMAIL = scene(
  "email",
  "send_message",
  { raw: "…", expectedContentSha256: "0".repeat(64) },
  {
    display: { toolName: "send_message", connector: "Gmail", providerDomain: "gmail.com" },
    context: {
      kind: "gmail",
      // Long enough to wrap under the status at phone width.
      accountLabel: "Gmail · alex.morgan@example.com",
      email: {
        from: "alex@example.com",
        to: "sam@example.org",
        cc: "",
        bcc: "",
        subject: "Summary of today's call",
        textBody: EMAIL_BODY,
        htmlBody: "",
        contentSha256: "0".repeat(64),
        attachments: [{ name: "launch-plan.pdf", mediaType: "application/pdf", bytes: 248_000 }],
      },
    },
  },
);

/** An email the person can change on its card before it goes out. */
function editableEmail(
  id: string,
  email: {
    to: string[];
    cc?: string[];
    subject: string;
    body: ToolReviewEditable["body"];
    formatted?: boolean;
    attachments?: { name: string; mediaType: string; bytes: number }[];
  },
): Scene {
  const text = email.body.map((part) => ("text" in part ? part.text : part.reference)).join("");
  return scene(
    id,
    "send_message",
    { raw: "…", expectedContentSha256: "0".repeat(64) },
    {
      display: { toolName: "send_message", connector: "Gmail", providerDomain: "gmail.com" },
      context: {
        kind: "gmail",
        accountLabel: "Gmail · alex.morgan@example.com",
        email: {
          from: "alex@example.com",
          to: email.to.join(", "),
          cc: (email.cc ?? []).join(", "),
          bcc: "",
          subject: email.subject,
          textBody: text,
          htmlBody: "",
          contentSha256: "0".repeat(64),
          attachments: email.attachments ?? [],
        },
      },
      editable: {
        kind: "email",
        to: email.to,
        cc: email.cc ?? [],
        bcc: [],
        subject: [{ text: email.subject }],
        body: email.body,
        ...(email.formatted ? { bodyLosesFormatting: true } : {}),
      },
    },
  );
}

const EDIT_EMAIL = editableEmail("edit-email", {
  to: ["sam@example.org"],
  subject: "Summary of today's call",
  body: [{ text: EMAIL_BODY }],
  attachments: [{ name: "launch-plan.pdf", mediaType: "application/pdf", bytes: 248_000 }],
});

const LONG_EMAIL_BODY = [
  "Hi all,",
  "",
  ...Array.from({ length: 14 }, (_, index) =>
    [
      `${index + 1}. Week ${index + 32}: the draft for this part is ready for you to read, and the`,
      "photographer needs an answer by Thursday about which of the two rooms we use.",
    ].join(" "),
  ).flatMap((line) => [line, ""]),
  "Talk soon,",
  "Alex",
].join("\n");

const EDIT_LONG_EMAIL = editableEmail("edit-long", {
  to: ["sam@example.org", "Kim Berg <kim.berg@example.com>"],
  cc: ["robin@example.net", "launch-team@example.com"],
  subject: "Plan for the launch, week by week",
  body: [{ text: LONG_EMAIL_BODY }],
  formatted: true,
});

const EDIT_REFERENCE_EMAIL = editableEmail("edit-reference", {
  to: ["kim@example.com"],
  subject: "Code for the front door",
  body: [
    { text: "Hi Kim,\n\nThe code for the front door is " },
    { reference: `{{${"secret"}:Office/door code}}` },
    { text: ". It changes on Monday.\n\nAlex" },
  ],
});

// The agent replaced its email while the person was changing the first one.
const EDIT_FIRST_VERSION = editableEmail("edit-version-1", {
  to: ["robin@example.net"],
  subject: "Friday's delivery",
  body: [{ text: "Hi Robin,\n\nCan you take the delivery at 10 on Friday?\n\nAlex" }],
});
/** The first version once more, in the example where another one is approved first. */
const EDIT_EMAIL_ELSEWHERE = editableEmail("edit-mine", {
  to: ["robin@example.net"],
  subject: "Friday's delivery",
  body: [{ text: "Hi Robin,\n\nCan you take the delivery at 10 on Friday?\n\nAlex" }],
});
const EDIT_SECOND_VERSION = editableEmail("edit-version-2", {
  to: ["robin@example.net"],
  subject: "Friday's delivery",
  body: [{ text: "Hi Robin,\n\nCan you take the delivery at 11 on Friday instead?\n\nAlex" }],
});

const TRASH = scene(
  "trash",
  "batch_modify_messages",
  {
    messageIds: Array.from({ length: 37 }, (_, index) => `m-${index}`),
    addLabelIds: ["TRASH"],
    removeLabelIds: ["INBOX"],
  },
  {
    display: { toolName: "batch_modify_messages", connector: "Gmail", providerDomain: "gmail.com" },
    context: {
      kind: "gmail",
      samples: [
        {
          id: "m-0",
          title: "Your weekly digest",
          subtitle: "news@example.com",
          provenance: "provider_metadata",
        },
        {
          id: "m-1",
          title: "50% off this weekend only",
          subtitle: "deals@shop.example",
          provenance: "provider_metadata",
        },
        {
          id: "m-2",
          title: "Reminder: webinar tomorrow",
          subtitle: "events@example.net",
          provenance: "provider_metadata",
        },
      ],
    },
  },
);

const PULL_REQUEST = scene(
  "pr",
  "mcp_github__create_pull_request",
  {
    owner: "acme",
    repo: "storefront",
    title: "Fix rounding in cart totals",
    head: "fix/cart-rounding",
    base: "main",
    body: "Totals were rounded per line instead of once per cart, so carts with many cheap items could be off by a cent.\n\nAdds a regression test.",
    draft: true,
  },
  {
    display: { toolName: "create_pull_request", connector: "GitHub", providerDomain: "github.com" },
  },
);

const DELETE_BRANCH = scene(
  "branch",
  "mcp_github__delete_branch",
  { owner: "acme", repo: "storefront", branch: "release/2.3" },
  { display: { toolName: "delete_branch", connector: "GitHub", providerDomain: "github.com" } },
);

const UPDATE_RECORD = scene(
  "update",
  "mcp_records__update_record",
  {
    table: "accounts",
    id: "7f3c1a",
    record: { creditlimit: 25000, telephone1: "+47 22 33 44 55" },
  },
  {
    display: {
      toolName: "update_record",
      connector: "Records",
      providerDomain: "records.example.com",
    },
  },
);

const APP_ACTION = scene(
  "app",
  "admin_action_call",
  {
    actionId: "organization.members.invite",
    method: "POST",
    path: "/v1/organizations/org/invitations",
    body: { email: "kim@example.com", role: "member" },
  },
  { context: { kind: "generic", title: "Invite kim@example.com to your organization?" } },
);

const LEGACY = scene(
  "legacy",
  "create_calendar_event",
  {
    summary: "Design review",
    start: "2026-09-29T10:00:00+02:00",
    end: "2026-09-29T11:00:00+02:00",
    attendees: ["sam@example.org", "kim@example.com"],
  },
  { legacy: true },
);

// Four parallel calls of one step, as in a cleanup the person approves one by one.
const DELETE_CONNECTIONS = ["Linear", "Notion", "Slack", "Jira"].map((name) =>
  scene(
    `delete-${name.toLowerCase()}`,
    "admin_action_call",
    {
      actionId: "workspace.connections.delete",
      method: "DELETE",
      path: `/v1/workspaces/ws/connections/${name.toLowerCase()}`,
    },
    { context: { kind: "generic", title: `Delete the ${name} connection?` } },
  ),
);

// Three pushes a worker made in a row, each asking first.
const PUSHES = [5163, 2048, 9310].map((bytes, index) =>
  scene(
    `push-${index}`,
    "ref_create",
    { repository: "Cloudgeni-ai/opengeni", bytes },
    {
      context: { kind: "generic", title: "Push to Cloudgeni-ai/opengeni" },
      reason: "This action asks first by default.",
    },
  ),
);

// Waiting on a connection only its owner may approve: this person can decline it.
const OWNER_ONLY = (() => {
  const base = scene(
    "owner-only",
    "mcp_github__create_pull_request",
    { owner: "acme", repo: "site", title: "Update pricing page", head: "pricing", base: "main" },
    { reason: "Only the owner of this GitHub account can approve this action." },
  );
  return { ...base, review: { ...base.review!, availableActions: ["reject"] } } as Scene;
})();

const SCENES = [
  SEND_EMAIL,
  EDIT_EMAIL,
  EDIT_LONG_EMAIL,
  EDIT_REFERENCE_EMAIL,
  EDIT_FIRST_VERSION,
  EDIT_SECOND_VERSION,
  TRASH,
  PULL_REQUEST,
  DELETE_BRANCH,
  UPDATE_RECORD,
  APP_ACTION,
  LEGACY,
  ...DELETE_CONNECTIONS,
  ...PUSHES,
  OWNER_ONLY,
];

/** A host's own review of a call whose arguments are only identifiers. */
function hostScene(
  id: string,
  args: Record<string, unknown>,
  review: Omit<
    ToolActionReview,
    "version" | "id" | "actionDigest" | "revision" | "status" | "createdAt" | "updatedAt"
  >,
): Scene {
  const approval: PendingApproval = {
    id: `kit-host-${id}`,
    name: `mcp_tracker__${id.replace(/-/g, "_")}`,
    arguments: JSON.stringify(args),
    display: { toolName: id.replace(/-/g, "_"), connector: "Tracker" },
  };
  return {
    approval,
    review: {
      version: 1,
      id: approval.id,
      actionDigest: `kit-host-${id}`,
      revision: "host",
      status: "pending",
      createdAt: "2026-12-06T09:00:00Z",
      updatedAt: "2026-12-06T09:00:00Z",
      ...review,
    } as ToolActionReview,
  };
}

const ARCHIVE_CARDS = hostScene(
  "archive-cards",
  { cardIds: ["crd_7Q2x9", "crd_8R3y0", "crd_9S4z1", "crd_0T5a2", "crd_1U6b3"] },
  {
    title: "Archive 5 cards on the Launch board",
    samples: [
      { id: "crd_7Q2x9", title: "Fix the login page", subtitle: "Done", provenance: "host" },
      { id: "crd_8R3y0", title: "Update the pricing table", subtitle: "Done", provenance: "host" },
      { id: "crd_9S4z1", title: "Plan the launch party", subtitle: "Done", provenance: "host" },
    ],
    selectionCount: 5,
    consequence: "Archived cards leave the board for everyone and can't be restored from here.",
    consequenceKind: "irreversible",
    effects: [],
    fields: [
      { path: "/board", label: "Board", preview: "Launch", truncated: false },
      { path: "/column", label: "Column", preview: "Done", truncated: false },
    ],
    moreFields: 0,
    reason: "",
    approveLabel: "Archive",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
  },
);

const RELEASE_NOTE_BODY = [
  "Hi everyone,",
  "This week's release brings faster search across every board, a cleaner card view on phones,",
  "and exports that keep your column order. Boards with many archived cards now open in under a second,",
  "and the activity log shows who moved a card and when. Thanks to everyone who sent feedback:",
  "most of these changes started as your suggestions. Reply to this email if anything looks off,",
  "and we'll get back to you within a day.",
  "Coming next: shared templates for recurring boards, due-date reminders by email, and a calendar view",
  "that shows every card with a date. We're also rebuilding notifications so you choose which boards",
  "can reach you, and when. If you'd like to try any of these early, reply and we'll add you to the preview.",
  "Finally, a reminder that the old export format retires at the end of the month; the new one opens",
  "in every spreadsheet app and keeps your labels. Thanks again for building with us.",
].join(" ");

const SEND_RELEASE_NOTE = hostScene(
  "send-release-note",
  { audienceId: "aud_4f2", templateId: "tpl_91c" },
  {
    title: "Email the release note to 240 customers",
    consequence: "The email goes out to people outside your team as soon as you approve.",
    consequenceKind: "external",
    effects: [],
    fields: [
      { path: "/subject", label: "Subject", preview: "What's new this week", truncated: false },
      { path: "/body", label: "Message", preview: RELEASE_NOTE_BODY, truncated: false },
    ],
    moreFields: 0,
    reason: "",
    approveLabel: "Send",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
  },
);

const MOVE_CARD = hostScene(
  "move-card",
  { cardId: "crd_2V7c4", columnId: "col_done" },
  {
    title: "Move “Write the launch post” to Done",
    consequence: "Its assignee is told the card is finished.",
    effects: [],
    fields: [{ path: "/column", label: "To", preview: "Done", truncated: false }],
    moreFields: 0,
    reason: "",
    approveLabel: "Move",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
  },
);

const HOST_SCENES = [ARCHIVE_CARDS, SEND_RELEASE_NOTE, MOVE_CARD];

const loadReview = async (approval: PendingApproval): Promise<ToolActionReview> => {
  const found = [...SCENES, ...HOST_SCENES].find((entry) => entry.approval.id === approval.id);
  if (!found?.review) throw new OpenGeniApiError(404, "Review not found");
  return found.review;
};

/** A review that never arrives: the card shows only what the call says. */
const neverLoads = () => new Promise<ToolActionReview>(() => {});

const loadDetails = async (review: ToolActionReview, path: string, offset: number) => {
  const found = SCENES.find((entry) => entry.approval.id === review.id)!;
  return {
    version: 1 as const,
    id: review.id,
    actionDigest: review.actionDigest,
    ...toolReviewDetails(found.approval.arguments, found.context, path, offset),
  };
};

function Surface({
  scenes,
  error,
  responding,
  loading,
  allowApproveAll,
}: {
  scenes: Scene[];
  error?: string;
  responding?: boolean;
  loading?: boolean;
  allowApproveAll?: boolean;
}) {
  return (
    <ApprovalSurface
      approvals={scenes.map((entry) => entry.approval)}
      loadReview={loading ? neverLoads : loadReview}
      loadDetails={loadDetails}
      onViewDetails={() => undefined}
      responding={responding}
      error={error ?? null}
      allowApproveAll={allowApproveAll}
      onApprove={async () => wait(900)}
      onApproveEdited={async () => wait(900)}
      onReject={async () => wait(900)}
    />
  );
}

/**
 * Decided actions leave, as the server's events remove them; `failing` ones
 * refuse their decision and stay waiting. Reset puts every action back.
 */
const NONE_FAILING: readonly string[] = [];

function DecidingSurface({
  scenes,
  failing = NONE_FAILING,
}: {
  scenes: Scene[];
  failing?: readonly string[];
}) {
  const [decided, setDecided] = useState<ReadonlySet<string>>(() => new Set());
  const decide = async (approval: PendingApproval) => {
    await wait(700);
    if (failing.includes(approval.id))
      throw new OpenGeniApiError(403, "Only the owner of this GitHub account can approve this.");
    setDecided((current) => new Set(current).add(approval.id));
  };
  const waiting = scenes.filter((entry) => !decided.has(entry.approval.id));
  return waiting.length ? (
    <ApprovalSurface
      approvals={waiting.map((entry) => entry.approval)}
      loadReview={loadReview}
      loadDetails={loadDetails}
      onViewDetails={() => undefined}
      onApprove={decide}
      onApproveEdited={decide}
      onReject={decide}
    />
  ) : (
    <button type="button" className="text-sm underline" onClick={() => setDecided(new Set())}>
      Reset
    </button>
  );
}

/** The same email, written again by the agent: changes to the first are offered on the second. */
function ReplacedEmail() {
  const [replaced, setReplaced] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        className="self-start text-sm underline"
        onClick={() => setReplaced((current) => !current)}
      >
        {replaced ? "Back to the first version" : "Let the agent write it again"}
      </button>
      <Surface scenes={[replaced ? EDIT_SECOND_VERSION : EDIT_FIRST_VERSION]} />
    </div>
  );
}

/** Another version is approved while this one is being changed; sending this one says so. */
const EDIT_DECIDED_ELSEWHERE = editableEmail("edit-elsewhere", {
  to: ["robin@example.net"],
  subject: "Friday's delivery",
  body: [{ text: "Hi Robin,\n\nCan you take the delivery at 9:30 on Friday?\n\nAlex" }],
});
function DecidedElsewhere() {
  const [waiting, setWaiting] = useState(true);
  const refused = useRef(false);
  return (
    <ApprovalSurface
      approvals={waiting ? [EDIT_EMAIL_ELSEWHERE.approval] : []}
      loadReview={async () => {
        const { editable: _, ...decided } = EDIT_DECIDED_ELSEWHERE.review!;
        return refused.current
          ? {
              ...decided,
              id: EDIT_EMAIL_ELSEWHERE.approval.id,
              status: "completed",
              availableActions: [],
              edited: true,
            }
          : EDIT_EMAIL_ELSEWHERE.review;
      }}
      onApprove={async () => setWaiting(false)}
      onApproveEdited={async () => {
        refused.current = true;
        setTimeout(() => setWaiting(false), 300);
        throw new OpenGeniApiError(409, "This action was already decided");
      }}
      onReject={async () => setWaiting(false)}
    />
  );
}

/**
 * A sub-session resuming from the first of its parallel approvals, decided on
 * its card in the parent chat: the card keeps the rest decidable meanwhile.
 */
const RESUMING_CHILD = {
  id: "session-kit-cleanup",
  workspaceId: "ws-kit",
  status: "running",
  title: "Clean up old connections",
  titleSource: "user",
  lastSequence: 12,
  createdAt: "2026-09-26T11:40:00Z",
  updatedAt: "2026-09-26T11:48:00Z",
  requiresActionSince: null,
} as never;

// A finished sub-session whose connection card is still open: nothing to
// answer here, so the line offers Dismiss.
const CARD_WAIT_CHILD = {
  id: "session-kit-agents",
  workspaceId: "ws-kit",
  status: "idle",
  title: "Agents: create by chat, common triggers, cost per agent",
  titleSource: "agent",
  lastSequence: 5410,
  createdAt: "2026-11-24T15:16:03Z",
  updatedAt: "2026-11-24T21:53:20Z",
  requiresActionSince: null,
  awaitingConnectionSince: "2026-11-24T21:49:15Z",
} as never;

const cardWaitChildClient = {
  getSession: async () => CARD_WAIT_CHILD,
  streamEvents: async function* () {},
  listHumanInputRequests: async () => [],
  submitHumanInputResponse: async () => {
    throw new OpenGeniApiError(409, "No question is waiting");
  },
  listEventPage: async () => ({ events: [], hasMore: false }),
  sendMessage: async () => {
    throw new OpenGeniApiError(409, "Nothing to send");
  },
  sendApprovalDecision: async () => {
    throw new OpenGeniApiError(409, "Nothing to decide");
  },
  getToolActionReview: async () => {
    throw new OpenGeniApiError(404, "No review");
  },
  getToolReviewDetails: async () => {
    throw new OpenGeniApiError(404, "No review");
  },
} as never;

const resumingChildClient = {
  getSession: async () => RESUMING_CHILD,
  streamEvents: async function* () {},
  listHumanInputRequests: async () => [],
  submitHumanInputResponse: async () => {
    throw new OpenGeniApiError(409, "No question is waiting");
  },
  listEventPage: async () => ({
    events: [
      kitEvent("session.requiresAction", {
        approvals: DELETE_CONNECTIONS.map((entry) => entry.approval),
      }),
      kitEvent("user.approvalDecision", {
        approvalId: DELETE_CONNECTIONS[0]!.approval.id,
        decision: "approve",
      }),
    ],
  }),
  getToolActionReview: async (_workspaceId: string, _sessionId: string, approvalId: string) =>
    await loadReview({ id: approvalId } as PendingApproval),
  getToolReviewDetails: async () => {
    throw new OpenGeniApiError(404, "Details not found");
  },
  sendApprovalDecision: async () => {
    await wait(900);
    return {};
  },
  sendMessage: async () => ({}),
} as unknown as DescendantRequestsClient;

export default function ChatApprovalsSection() {
  return (
    <SecretsUiProvider value={webSecretsUi}>
      <KitSection sectionKey="chat-approvals">
        {showPart("chat") ? (
          <KitBlock
            title="In the chat"
            description="The approval sits at the end of the conversation while the turn waits."
          >
            <ChatFrame
              events={[
                ...lead(
                  "Write Sam a short summary of today's call and send it.",
                  "Here's the email. It needs your OK before it goes out.",
                ),
                kitEvent("session.requiresAction", { approvals: [SEND_EMAIL.approval] }),
              ]}
              height={720}
            >
              <Surface scenes={[SEND_EMAIL]} />
            </ChatFrame>
          </KitBlock>
        ) : null}

        {showPart("approve-all") ? (
          <KitBlock
            title="Several waiting at once"
            description="Approve all sends one decision per action through the ordinary approval path. It counts only actions this person may approve; one that is refused stays waiting and is named."
          >
            <ChatFrame
              events={[
                ...lead(
                  "Push the three fixes to their branches.",
                  "Each push asks first. They're waiting for you.",
                ),
                kitEvent("session.requiresAction", {
                  approvals: PUSHES.map((entry) => entry.approval),
                }),
              ]}
              height={640}
            >
              <DecidingSurface scenes={PUSHES} />
            </ChatFrame>
          </KitBlock>
        ) : null}

        {showPart("approve-all-states") ? (
          <StatesGrid title="Several waiting at once" columns={2}>
            <StateCell label="Three waiting" align="stretch">
              <DecidingSurface scenes={PUSHES} />
            </StateCell>
            <StateCell label="One only its owner can approve" align="stretch">
              <DecidingSurface scenes={[...PUSHES.slice(0, 2), OWNER_ONLY]} />
            </StateCell>
            <StateCell label="One is refused" align="stretch">
              <DecidingSurface scenes={PUSHES} failing={[PUSHES[1]!.approval.id]} />
            </StateCell>
          </StatesGrid>
        ) : null}

        {showPart("resuming") ? (
          <KitBlock
            title="While a decision resumes the turn"
            description="The first of four parallel actions was approved and the turn resumes. The other three stay up and can be decided right away; the decided one is not asked again."
          >
            <ChatFrame
              status="running"
              events={[
                ...lead(
                  "Delete the four connections we no longer use.",
                  "Each deletion needs your OK.",
                ),
                kitEvent("session.requiresAction", {
                  approvals: DELETE_CONNECTIONS.map((entry) => entry.approval),
                }),
                kitEvent("user.approvalDecision", {
                  approvalId: DELETE_CONNECTIONS[0]!.approval.id,
                  decision: "approve",
                }),
                kitEvent("session.status.changed", { status: "running" }),
              ]}
              height={640}
            >
              <Surface scenes={DELETE_CONNECTIONS.slice(1)} />
            </ChatFrame>
          </KitBlock>
        ) : null}

        {showPart("resuming-sub-session") ? (
          <KitBlock
            title="A sub-session's approvals while it resumes"
            description="Decided on the sub-session's card in the parent chat: the card stays while the sub-session resumes, with only the undecided actions."
          >
            <DescendantRequests
              client={resumingChildClient}
              workspaceId="ws-kit"
              parentSessionId="session-kit"
              waiting={[RESUMING_CHILD]}
            />
          </KitBlock>
        ) : null}

        {showPart("card-wait-sub-session") ? (
          <KitBlock
            title="A sub-session waiting only on a connection card"
            description="Nothing to answer in the parent: the line links to the sub-session and can be dismissed until it waits again."
          >
            <DescendantRequests
              client={cardWaitChildClient}
              workspaceId="ws-kit"
              parentSessionId="session-kit"
              waiting={[CARD_WAIT_CHILD]}
            />
          </KitBlock>
        ) : null}

        {showPart("standard") ? (
          <StatesGrid title="The standard card" columns={2}>
            <StateCell label="Named records, an irreversible action" align="stretch">
              <Surface scenes={[ARCHIVE_CARDS]} />
            </StateCell>
            <StateCell label="Reaches outside, with a long message" align="stretch">
              <Surface scenes={[SEND_RELEASE_NOTE]} />
            </StateCell>
            <StateCell label="Three waiting, one can't be undone: no Approve all" align="stretch">
              <Surface scenes={HOST_SCENES} />
            </StateCell>
            <StateCell label="While its review loads" align="stretch">
              <Surface scenes={[MOVE_CARD]} loading />
            </StateCell>
          </StatesGrid>
        ) : null}
        {showPart("kinds") ? (
          <StatesGrid title="Kinds" columns={2}>
            <StateCell label="Send an email" align="stretch">
              <Surface scenes={[SEND_EMAIL]} />
            </StateCell>
            <StateCell label="Move 37 emails to Trash" align="stretch">
              <Surface scenes={[TRASH]} />
            </StateCell>
          </StatesGrid>
        ) : null}
        {showPart("access") ? (
          <KitBlock
            title="An account that may not send yet"
            description="What the button does stands right above it, also when the email is long: the provider asks, and then the email goes."
          >
            <ChatFrame
              events={[
                ...lead(
                  "Send the launch plan to Sam and Kim.",
                  "Here's the email. It needs your OK before it goes out.",
                ),
                kitEvent("session.requiresAction", { approvals: [EDIT_LONG_EMAIL.approval] }),
              ]}
              height={720}
            >
              <ApprovalSurface
                approvals={[EDIT_LONG_EMAIL.approval]}
                loadReview={async (approval) => ({
                  ...(await loadReview(approval)),
                  toolName: "send_message",
                  accessNeeded: {
                    connectionId: "gmail",
                    providerDomain: "gmailmcp.googleapis.com",
                    scopes: ["https://www.googleapis.com/auth/gmail.compose"],
                  },
                })}
                loadDetails={loadDetails}
                onViewDetails={() => undefined}
                onAllowAccess={async () => wait(900).then(() => true)}
                accessAllowedIn="here"
                onApprove={async () => wait(900)}
                onApproveEdited={async () => wait(900)}
                onReject={async () => wait(900)}
              />
            </ChatFrame>
          </KitBlock>
        ) : null}
        {showPart("edit-email-chat") ? (
          <KitBlock
            title="Changing a long email in the chat"
            description="Edit goes to the beginning of the email, and the line being typed stays in view."
          >
            <ChatFrame
              events={[
                ...lead(
                  "Send the launch plan to Sam and Kim.",
                  "Here's the email. It needs your OK before it goes out.",
                ),
                kitEvent("session.requiresAction", { approvals: [EDIT_LONG_EMAIL.approval] }),
              ]}
              height={720}
            >
              <DecidingSurface scenes={[EDIT_LONG_EMAIL]} />
            </ChatFrame>
          </KitBlock>
        ) : null}
        {showPart("edit-email") ? (
          <StatesGrid title="Change an email before it goes out" columns={2}>
            <StateCell label="Press Edit; exactly your version is sent" align="stretch">
              <DecidingSurface scenes={[EDIT_EMAIL]} />
            </StateCell>
            <StateCell label="Changed here, but another version was approved first" align="stretch">
              <DecidedElsewhere />
            </StateCell>
            <StateCell label="Long, with formatting that a change removes" align="stretch">
              <DecidingSurface scenes={[EDIT_LONG_EMAIL]} />
            </StateCell>
            <StateCell label="With a reference to a saved secret" align="stretch">
              <DecidingSurface scenes={[EDIT_REFERENCE_EMAIL]} />
            </StateCell>
            <StateCell label="Changed while the agent writes a new version" align="stretch">
              <ReplacedEmail />
            </StateCell>
          </StatesGrid>
        ) : null}
        {showPart("kinds2") ? (
          <StatesGrid title="Kinds" columns={2}>
            <StateCell label="Connector tool (open a pull request)" align="stretch">
              <Surface scenes={[PULL_REQUEST]} />
            </StateCell>
            <StateCell label="Destructive connector tool" align="stretch">
              <Surface scenes={[DELETE_BRANCH]} />
            </StateCell>
            <StateCell label="Update a record (small object shown inline)" align="stretch">
              <Surface scenes={[UPDATE_RECORD]} />
            </StateCell>
            <StateCell label="Opengeni app action" align="stretch">
              <Surface scenes={[APP_ACTION]} />
            </StateCell>
            <StateCell label="Without a saved review" align="stretch">
              <Surface scenes={[LEGACY]} />
            </StateCell>
          </StatesGrid>
        ) : null}

        {showPart("states") ? (
          <StatesGrid title="States" columns={2}>
            <StateCell label="Three waiting" align="stretch">
              <Surface scenes={[PULL_REQUEST, DELETE_BRANCH, SEND_EMAIL]} />
            </StateCell>
            <StateCell label="Deciding" align="stretch">
              <Surface scenes={[PULL_REQUEST]} responding />
            </StateCell>
            <StateCell label="Decision failed" align="stretch">
              <Surface scenes={[PULL_REQUEST]} error="The approval couldn't be saved. Try again." />
            </StateCell>
          </StatesGrid>
        ) : null}
      </KitSection>
    </SecretsUiProvider>
  );
}
