// An approval in the inbox. It says who the action reaches before it offers
// Approve: an email's recipients and subject, a meeting's guests, a channel.
// The facts come from the action's saved review, which the chat's card shows
// too, so both say the same, and only to people who can read that chat.
import type { InboxEntry, OpenGeniClient } from "@opengeni/sdk";
import { t } from "@opengeni/react/app/lib/console-text";
import { inboxItemSessionId } from "@opengeni/react/app/lib/inbox";
import {
  approvalReviewOutcome,
  approvalRowState,
  isTargetFact,
  reviewRetryDelay,
  shortRecipients,
  type ApprovalReachFact,
  type ApprovalReviewOutcome,
} from "@opengeni/react/approval-review-model";
import { DecisionRowButton } from "@opengeni/react/ui/decision-row-button";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { ArrowRightIcon, CheckIcon, Loader2Icon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";

import { InboxRow } from "./inbox-row";

type ApprovalClient = Pick<OpenGeniClient, "getToolActionReview">;

/**
 * The approval's review, read once its row is on screen (or about to be) and
 * kept while the row stays, so refreshing the inbox doesn't read it again.
 */
function useApprovalReview(client: ApprovalClient, item: InboxEntry) {
  const ref = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);
  const [outcome, setOutcome] = useState<ApprovalReviewOutcome>();
  useEffect(() => {
    const node = ref.current;
    if (near || !node) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);
  const { workspaceId, sourceKey } = item;
  const sessionId = inboxItemSessionId(item);
  useEffect(() => {
    if (!near) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (attempt: number) => {
      const next = await client.getToolActionReview(workspaceId, sessionId, sourceKey).then(
        (review) => approvalReviewOutcome(sourceKey, { review }),
        (error: unknown) =>
          approvalReviewOutcome(sourceKey, {
            status: (error as { status?: number } | null)?.status,
          }),
      );
      if (stopped) return;
      setOutcome(next);
      const delay = reviewRetryDelay(next, attempt);
      if (delay !== undefined) timer = setTimeout(() => void read(attempt + 1), delay);
    };
    void read(0);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [client, near, workspaceId, sessionId, sourceKey]);
  return { ref, outcome };
}

function Recipients({ label, values }: { label: string; values: string[] }) {
  const [open, setOpen] = useState(false);
  const { shown: first, more } = shortRecipients(values);
  const andMore = t("approvalRow.andMore", { more });
  const showLess = t("approvalRow.showLess");
  return (
    <>
      {(open ? values : first).join(", ")}
      {more > 0 ? (
        <>
          {" "}
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${label}: ${open ? showLess.toLowerCase() : andMore}`}
            onClick={() => setOpen(!open)}
            className="pointer-events-auto relative z-10 whitespace-nowrap rounded-[4px] font-medium text-fg-muted underline decoration-border-strong underline-offset-4 transition-colors duration-[120ms] hover:text-fg hover:decoration-current focus-visible:outline-2 focus-visible:outline-brand/55 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
          >
            {open ? showLess : andMore}
          </button>
        </>
      ) : null}
    </>
  );
}

function ReachFacts({ facts }: { facts: ApprovalReachFact[] }) {
  return (
    <dl className="my-0.5 grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-[0.8125rem] leading-5">
      {facts.map((fact) => (
        <div key={fact.path} className="contents">
          <dt className="text-fg-subtle">{fact.label}</dt>
          <dd className="m-0 min-w-0 text-fg [overflow-wrap:anywhere]">
            {fact.people ? (
              <Recipients label={fact.label} values={fact.values} />
            ) : (
              // Never clipped when it may list people.
              <span className={isTargetFact(fact) ? undefined : "line-clamp-3"}>
                {fact.values.join(", ")}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type InboxRowProps = ComponentProps<typeof InboxRow>;
type ApprovalRowProps = Omit<InboxRowProps, "actions" | "details" | "rowRef"> & {
  item: InboxEntry;
  /** The decision being sent, or anything else this row is busy with. */
  pending: string | undefined;
  onDecide: (decision: "approve" | "reject") => void;
};

/** The row for what its review's read came to; `undefined` while it is read. */
export function InboxApprovalRowView({
  item,
  outcome,
  pending,
  onDecide,
  rowRef,
  ...row
}: ApprovalRowProps & {
  outcome: ApprovalReviewOutcome | undefined;
  rowRef?: InboxRowProps["rowRef"];
}) {
  const { facts, consequence, note, approve, deny } = approvalRowState(outcome, t);
  const canOpen = item.sessionAvailable !== false;
  const decides = (decision: "approve" | "reject") => ({
    id: item.id,
    decision,
    action: outcome?.kind === "review" ? outcome.review.actionDigest : null,
  });
  const loading = approve === "loading";
  let next: ReactNode = null;
  if (loading || approve === "offered") {
    next = (
      <DecisionRowButton
        disabled={loading || Boolean(pending)}
        aria-busy={loading || undefined}
        decides={decides("approve")}
        onDecide={() => onDecide("approve")}
      >
        {loading ? (
          <Loader2Icon className="animate-spin motion-reduce:animate-none" />
        ) : (
          <CheckIcon />
        )}
        {pending === "approve" ? "Approving…" : "Approve"}
      </DecisionRowButton>
    );
  } else if (approve === "open-session" && canOpen) {
    next = (
      <RowButton disabled={Boolean(pending)} onClick={row.onOpen}>
        Open session
        <ArrowRightIcon />
      </RowButton>
    );
  }
  return (
    <InboxRow
      {...row}
      {...(rowRef ? { rowRef } : {})}
      details={
        facts.length > 0 || consequence || note ? (
          <>
            {facts.length > 0 ? <ReachFacts facts={facts} /> : null}
            {consequence ? (
              <p className="text-[0.8125rem] leading-5 text-fg [overflow-wrap:anywhere]">
                {consequence}
              </p>
            ) : null}
            {note ? <p className="text-[0.8125rem] leading-5 text-fg-muted">{note}</p> : null}
          </>
        ) : undefined
      }
      actions={
        deny || next ? (
          <>
            {deny ? (
              <DecisionRowButton
                disabled={Boolean(pending)}
                // Denying needs no details: the same decision before and after they load.
                decides={{ id: item.id, decision: "reject" }}
                onDecide={() => onDecide("reject")}
              >
                <XIcon />
                {pending === "reject" ? "Denying…" : "Deny"}
              </DecisionRowButton>
            ) : null}
            {next}
          </>
        ) : undefined
      }
    />
  );
}

/** An approval waiting on the person. A server's question keeps its own row. */
export function InboxApprovalRow({
  client,
  ...row
}: ApprovalRowProps & { client: ApprovalClient }) {
  const { ref, outcome } = useApprovalReview(client, row.item);
  return <InboxApprovalRowView {...row} outcome={outcome} rowRef={ref} />;
}
