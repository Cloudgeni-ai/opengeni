import type { ToolGatewaySiteConsentReview } from "@opengeni/sdk";
import type {
  SiteToolConnectPrompt,
  SiteToolConsentDecision,
  SiteToolConsentPrompt,
  SiteToolFailurePrompt,
} from "@opengeni/sdk/site";
import { useEffect, useRef, useState } from "react";
import { toolReviewAction } from "@opengeni/contracts";
import {
  PERSONAL_GITHUB_CAPABILITY_ID,
  personalGitHubSetupPath,
} from "@opengeni/contracts/personal-github";
import { McpConnectionCard } from "../../components/session-mcp-capability-card";
import { useOpenGeniText } from "../../messages/runtime";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { CheckboxField } from "../../ui/field";
import { SelectMenu } from "../../ui/select-menu";
import { useAppContext } from "../app-context";
import { CONFIRM_ARM_MS } from "./confirm-arm";
import { usePage } from "./navigation";

// The confirmation and connect card for Site tool calls. Loaded only when a
// Site asks, so the console's eager pages never carry it.

type Identity = { serverId: string; toolName: string };
const identityKey = (identity: Identity) => JSON.stringify([identity.serverId, identity.toolName]);

/**
 * What the confirmation says: the action, and to whom. With a provider review
 * (Gmail reads the message as it would be sent: raw, draft or reply), the rows
 * come only from it; otherwise from the arguments the tool receives.
 */
export function siteToolConsentSummary(
  prompt: Pick<SiteToolConsentPrompt, "tool" | "arguments">,
  review: ToolGatewaySiteConsentReview | null = null,
): {
  title: string;
  /** One plain consequence line, when the action has one (as in agent reviews). */
  consequence: string | null;
  confirmLabel: string;
  rows: { label: string; value: string }[];
} {
  const name = prompt.tool.entry.identity.toolName;
  // The agent action review's own wording, never a provider-supplied title.
  const action = toolReviewAction(
    name,
    prompt.arguments,
    review ? { kind: review.kind } : undefined,
  );
  const rows: { label: string; value: string }[] = [];
  const email = review?.email;
  if (email) {
    rows.push({ label: "To", value: email.to.trim() || "No recipients" });
    if (email.cc.trim()) rows.push({ label: "Cc", value: email.cc.trim() });
    if (email.bcc.trim()) rows.push({ label: "Bcc", value: email.bcc.trim() });
    if (email.replyTo?.trim()) rows.push({ label: "Reply to", value: email.replyTo.trim() });
    rows.push({ label: "Subject", value: email.subject.trim() || "(No subject)" });
    if (email.attachments > 0)
      rows.push({
        label: "Attachments",
        value: email.attachments.toLocaleString("en-US"),
      });
  } else {
    for (const [key, label] of [
      ["to", "To"],
      ["cc", "Cc"],
      ["bcc", "Bcc"],
      ["recipients", "To"],
      ["replyTo", "Reply to"],
    ] as const) {
      const value = listText(prompt.arguments[key]);
      if (value) rows.push({ label, value });
    }
    const subject = prompt.arguments.subject;
    if (typeof subject === "string" && subject.trim())
      rows.push({ label: "Subject", value: subject.trim() });
  }
  return {
    title: action.title,
    consequence: action.consequence ?? null,
    confirmLabel: /(^|_)send(_|$)/u.test(name) ? "Send" : "Confirm",
    rows,
  };
}

function listText(value: unknown): string | null {
  const items = (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  );
  return items.length > 0 ? items.map((item) => item.trim()).join(", ") : null;
}

/**
 * The Opengeni frame's confirmation for one Site tool call. Host UI only: the
 * Site never renders, answers or skips it.
 */
export function SiteToolConsentDialog({
  prompt,
  onDecision,
}: {
  prompt: SiteToolConsentPrompt;
  onDecision: (decision: SiteToolConsentDecision) => void;
}) {
  const [selected, setSelected] = useState(() =>
    prompt.selected ? identityKey(prompt.selected) : "",
  );
  // The provider's review per account: picking another account reads it again.
  const [reviews, setReviews] = useState<
    Record<string, ToolGatewaySiteConsentReview | null | "loading" | "failed">
  >(() => ({ [prompt.selected ? identityKey(prompt.selected) : ""]: prompt.review }));
  const review = reviews[selected];
  const summary = siteToolConsentSummary(
    prompt,
    review === "loading" || review === "failed" || review === undefined ? null : review,
  );
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  // A Site may start a call while the person is typing or clicking elsewhere:
  // the confirmation is not answerable until it has been on screen briefly.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(timer);
  }, []);
  const choose = (next: string) => {
    setSelected(next);
    if (reviews[next] !== undefined && reviews[next] !== "failed") return;
    const account = prompt.accounts.find((item) => identityKey(item.identity) === next);
    if (!account) return;
    setReviews((current) => ({ ...current, [next]: "loading" }));
    prompt.reviewFor(account.identity).then(
      (value) => setReviews((current) => ({ ...current, [next]: value })),
      () => setReviews((current) => ({ ...current, [next]: "failed" })),
    );
  };
  // ConfirmDialog closes itself after confirming; answer only once.
  const answered = useRef(false);
  const answer = (decision: SiteToolConsentDecision) => {
    if (answered.current) return;
    answered.current = true;
    onDecision(decision);
  };
  const account = prompt.accounts.find((item) => identityKey(item.identity) === selected);
  // Whose account the action runs as: the chosen account (and whether the
  // workspace shares it), or the viewer when no account is involved.
  const shared = account?.shared === true ? " · Shared with workspace" : "";
  const runsAs =
    prompt.accounts.length > 1 ? (
      <span className="flex min-w-0 items-center gap-2">
        <SelectMenu
          variant="native"
          size="sm"
          aria-label="Runs as"
          value={selected}
          onValueChange={choose}
          options={prompt.accounts.map((item) => ({
            value: identityKey(item.identity),
            label: item.account,
          }))}
        />
        {shared ? <span className="shrink-0 text-og-fg-muted">Shared with workspace</span> : null}
      </span>
    ) : account ? (
      <>
        {account.account}
        {shared ? <span className="text-og-fg-muted">{shared}</span> : null}
      </>
    ) : (
      "You"
    );
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) answer(null);
      }}
      title={summary.title}
      description={summary.consequence ?? account?.connector}
      confirmLabel={summary.confirmLabel}
      confirmDisabled={!armed || review === "loading" || review === "failed"}
      cancelAutoFocus
      destructive={false}
      onConfirm={() =>
        answer({
          ...(account ? { identity: account.identity } : {}),
          ...(alwaysAllow ? { alwaysAllow: true } : {}),
        })
      }
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2 text-sm">
        <dt className="text-og-fg-muted">Runs as</dt>
        <dd className="min-w-0 truncate">{runsAs}</dd>
        {summary.rows.map((row) => (
          <div key={row.label} className="contents">
            <dt className="text-og-fg-muted">{row.label}</dt>
            <dd className="min-w-0 break-words">{row.value}</dd>
          </div>
        ))}
      </dl>
      {review === "failed" ? (
        <p className="text-sm text-og-danger">Couldn't read this from the selected account.</p>
      ) : null}
      <CheckboxField
        label={account ? "Always allow on this app from this account" : "Always allow on this app"}
        checked={alwaysAllow}
        onCheckedChange={setAlwaysAllow}
      />
    </ConfirmDialog>
  );
}

export type ConnectRequest = SiteToolConnectPrompt & { workspaceId: string };

/** The existing connect card, for a viewer with no account the Site's tool can use. */
export function SiteToolConnect({
  request,
  onDone,
}: {
  request: ConnectRequest;
  onDone: (connected: boolean) => void;
}) {
  const { client } = useAppContext();
  const connected = useRef(false);
  const { capabilityId } = request.connect;
  useEffect(() => {
    if (!capabilityId) onDone(false);
  }, [capabilityId, onDone]);
  if (!capabilityId) return null;
  if (capabilityId === PERSONAL_GITHUB_CAPABILITY_ID)
    return <SiteToolPersonalGitHub workspaceId={request.workspaceId} onDone={onDone} />;
  return (
    <McpConnectionCard
      client={client}
      workspaceId={request.workspaceId}
      capabilityId={capabilityId}
      name={request.connect.name}
      returnUrl={window.location.href}
      personalOnly
      dialogOnly
      onConfigured={() => {
        connected.current = true;
        onDone(true);
      }}
      onClose={() => onDone(connected.current)}
    />
  );
}

export type RecoverRequest = SiteToolFailurePrompt & { workspaceId: string };

/**
 * A Site tool call that didn't complete, in plain words with one action:
 * Reconnect that same account, Try again, or Close. The original error is
 * behind Details only.
 */
export function SiteToolRecover({
  request,
  onDone,
}: {
  request: RecoverRequest;
  onDone: (again: boolean) => void;
}) {
  const { failure } = request;
  const t = useOpenGeniText();
  const answered = useRef(false);
  const answer = (again: boolean) => {
    if (answered.current) return;
    answered.current = true;
    onDone(again);
  };
  if (failure.reconnect?.capabilityId === PERSONAL_GITHUB_CAPABILITY_ID)
    return <SiteToolPersonalGitHub workspaceId={request.workspaceId} onDone={answer} />;
  if (failure.reconnect)
    return (
      <SiteToolReconnect
        workspaceId={request.workspaceId}
        reconnect={failure.reconnect}
        onDone={answer}
      />
    );
  const retry = failure.retryable;
  const hint =
    (failure.code === "site_tool_permission_denied" || failure.code === "site_tool_blocked") &&
    failure.system
      ? t("siteToolRecover.askWhoeverManages", { system: failure.system })
      : failure.code === "site_tool_not_available_for_viewer"
        ? t("siteToolRecover.askSiteOwner")
        : null;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : answer(false))}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-base">{failure.message}</DialogTitle>
          {hint ? <DialogDescription>{hint}</DialogDescription> : null}
        </DialogHeader>
        {failure.detail ? (
          <details className="text-sm text-og-fg-muted">
            <summary className="cursor-pointer select-none">{t("siteToolRecover.details")}</summary>
            <p className="mt-2 break-words">{failure.detail}</p>
          </details>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant={retry ? "default" : "ghost"}
            className="min-h-11"
            autoFocus
            onClick={() => answer(retry)}
          >
            {retry ? t("siteToolRecover.tryAgain") : t("siteToolRecover.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The existing connect card, signing in to the same connection again: the
 * viewer's own, or the workspace's shared one.
 */
function SiteToolReconnect({
  workspaceId,
  reconnect,
  onDone,
}: {
  workspaceId: string;
  reconnect: NonNullable<RecoverRequest["failure"]["reconnect"]>;
  onDone: (connected: boolean) => void;
}) {
  const { client } = useAppContext();
  const connected = useRef(false);
  return (
    <McpConnectionCard
      client={client}
      workspaceId={workspaceId}
      capabilityId={reconnect.capabilityId}
      name={reconnect.name}
      returnUrl={window.location.href}
      reconnectConnectionId={reconnect.connectionId}
      personalOnly={!reconnect.shared}
      dialogOnly
      onConfigured={() => {
        connected.current = true;
        onDone(true);
      }}
      onClose={() => onDone(connected.current)}
    />
  );
}

/**
 * Your GitHub is set up on its own settings page: connect or reconnect, and
 * All my repositories, which the app's GitHub tools run on.
 */
function SiteToolPersonalGitHub({
  workspaceId,
  onDone,
}: {
  workspaceId: string;
  onDone: (done: boolean) => void;
}) {
  const t = useOpenGeniText();
  const page = usePage();
  const [opened, setOpened] = useState(false);
  const answered = useRef(false);
  const answer = (done: boolean) => {
    if (answered.current) return;
    answered.current = true;
    onDone(done);
  };
  const open = () => {
    page.open(`${page.origin()}${personalGitHubSetupPath(workspaceId)}`);
    setOpened(true);
  };
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : answer(false))}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-base">{t("siteToolPersonalGitHub.title")}</DialogTitle>
          <DialogDescription>{t("siteToolPersonalGitHub.description")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" className="min-h-11" onClick={() => answer(false)}>
            {t("siteToolRecover.close")}
          </Button>
          {opened ? (
            <Button type="button" className="min-h-11" autoFocus onClick={() => answer(true)}>
              {t("siteToolRecover.tryAgain")}
            </Button>
          ) : (
            <Button type="button" className="min-h-11" autoFocus onClick={open}>
              {t("siteToolPersonalGitHub.open")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
