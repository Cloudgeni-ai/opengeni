/**
 * What a person reads for an event type: "Meeting transcript ready" for
 * `recording.transcript.ready`. Names are per source family, since two
 * sources can send the same type string with different meanings (a custom
 * webhook's `push` is not GitHub's). Any other type reads as its words,
 * "deployment_status.created" as "Deployment status created". The raw type
 * stays for details views, conditions and the agent.
 */

import type { WebhookEventAdapter } from "./event-triggers";

export type EventTypeFamily =
  | "workspace"
  | "github"
  | "slack"
  | "slack_personal"
  | "gmail"
  | "linear"
  | "sentry"
  | "tailscale"
  | "azure-monitor";

export const EVENT_TYPE_NAMES: Readonly<Record<EventTypeFamily, Readonly<Record<string, string>>>> =
  {
    workspace: {
      "turn.completed": "Chat finished",
      "turn.failed": "Chat failed",
      "turn.cancelled": "Chat stopped",
      "session.requiresAction": "Chat needs an approval",
      "session.humanInput.requested": "Chat asked a question",
      "session.notification.posted": "Notification sent",
      "usage.threshold_reached": "Usage threshold reached",
      "usage.exhausted": "Usage limit used up",
      "usage.period_reset": "New usage period",
      "recording.started": "Meeting recording started",
      "recording.finished": "Meeting recording finished",
      "recording.transcript.ready": "Meeting transcript ready",
      "recording.transcript.failed": "Meeting transcript failed",
      "recording.transcript.current_changed": "Meeting transcript replaced",
      "recording.speakers.updated": "Meeting speakers changed",
      "recording.notes.updated": "Meeting notes saved",
      "recording.images.updated": "Meeting images changed",
      "recording.deleted": "Meeting recording deleted",
      "app.record.added": "App record added",
      "app.record.changed": "App record changed",
      "app.record.removed": "App record removed",
      "app.sql.changed": "App database changed",
    },
    github: {
      "pull_request.opened": "Pull request opened",
      "pull_request.closed": "Pull request merged or closed",
      "pull_request.reopened": "Pull request reopened",
      "pull_request.synchronize": "Commits pushed to a pull request",
      "pull_request.ready_for_review": "Pull request ready for review",
      "pull_request.review_requested": "Review requested",
      "pull_request.labeled": "Pull request labeled",
      "pull_request_review.submitted": "Pull request reviewed",
      "pull_request_review_comment.created": "Comment on pull request code",
      "issues.opened": "Issue opened",
      "issues.closed": "Issue closed",
      "issues.reopened": "Issue reopened",
      "issues.assigned": "Issue assigned",
      "issues.labeled": "Issue labeled",
      "issue_comment.created": "Comment on an issue or pull request",
      push: "Commits pushed",
      "check_run.completed": "Check finished",
      "check_suite.completed": "All checks finished",
      "workflow_run.completed": "Workflow run finished",
      "release.published": "Release published",
    },
    slack: {
      "message.posted": "Message posted",
      "message.edited": "Message edited",
      "message.deleted": "Message deleted",
      "reaction.added": "Reaction added",
      "member.joined_channel": "Someone joined a channel",
      "member.left_channel": "Someone left a channel",
    },
    slack_personal: {
      "message.received": "Direct message received",
      "message.sent": "Direct message sent",
    },
    gmail: {
      "message.received": "Email received",
    },
    linear: {
      "Issue.create": "Issue created",
      "Issue.update": "Issue changed",
      "Issue.remove": "Issue deleted or archived",
      "Comment.create": "Comment added",
      "Comment.update": "Comment edited",
      "Project.create": "Project created",
      "Project.update": "Project changed",
      "ProjectUpdate.create": "Project update posted",
      "Cycle.create": "Cycle created",
      "Cycle.update": "Cycle changed",
      "IssueLabel.create": "Label created",
      "Reaction.create": "Reaction added",
    },
    sentry: {
      "issue.created": "New issue",
      "issue.resolved": "Issue resolved",
      "issue.unresolved": "Issue came back",
      "issue.assigned": "Issue assigned",
      "issue.archived": "Issue archived",
      "error.created": "Error recorded",
      "event_alert.triggered": "Issue alert fired",
      "metric_alert.critical": "Metric alert critical",
      "metric_alert.warning": "Metric alert warning",
      "metric_alert.resolved": "Metric alert resolved",
      "comment.created": "Comment added",
    },
    tailscale: {
      nodeCreated: "Device added",
      nodeNeedsApproval: "Device needs approval",
      nodeApproved: "Device approved",
      nodeDeleted: "Device removed",
      nodeKeyExpiringInOneDay: "Device key expiring soon",
      nodeKeyExpired: "Device key expired",
      nodeNeedsSignature: "Device needs a signature",
      nodeSigned: "Device signed",
      policyUpdate: "Policy file changed",
      userCreated: "User added",
      userNeedsApproval: "User needs approval",
      userApproved: "User approved",
      userRoleUpdated: "User role changed",
      subnetIPForwardingNotEnabled: "Subnet router forwarding off",
      exitNodeIPForwardingNotEnabled: "Exit node forwarding off",
      webhookUpdated: "Webhook changed",
      webhookDeleted: "Webhook deleted",
      test: "Test event",
    },
    "azure-monitor": {
      Fired: "Alert fired",
      Resolved: "Alert resolved",
    },
  };

/**
 * Which webhook something names, for telling whether a source is the one a
 * template wants: `standard`, or `custom` with its preset (null for a format
 * written out by hand). The older `linear` and `sentry` are custom with that
 * preset.
 */
export function webhookPresetOf(input: {
  adapter?: WebhookEventAdapter | null | undefined;
  preset?: string | null | undefined;
}): { adapter: "standard" | "custom"; preset: string | null } {
  if (input.adapter === "linear" || input.adapter === "sentry") {
    return { adapter: "custom", preset: input.adapter };
  }
  return input.adapter === "custom"
    ? { adapter: "custom", preset: input.preset ?? null }
    : { adapter: "standard", preset: null };
}

/** What a wildcard's prefix is about where its words would mislead: `recording.*` is every meeting event. */
const EVENT_PREFIX_NAMES: Readonly<
  Partial<Record<EventTypeFamily, Readonly<Record<string, string>>>>
> = {
  workspace: {
    recording: "Meeting",
    "recording.transcript": "Meeting transcript",
    turn: "Chat",
    session: "Chat",
    "app.record": "App record",
  },
  github: {
    issues: "Issue",
    check_run: "Check",
    check_suite: "Check suite",
  },
};

/** What a source names its types after; a source shape as clients and templates hold it. */
export interface EventTypeNameSource {
  kind: string;
  adapter?: string | null | undefined;
  format?: { preset?: string | null | undefined } | null | undefined;
  /** A template's wanted webhook preset. */
  preset?: string | null | undefined;
}

/** The family whose names a source's types use, or null (MCP, standard and hand-written webhooks). */
export function eventTypeFamily(
  source: EventTypeNameSource | null | undefined,
): EventTypeFamily | null {
  if (!source) return null;
  switch (source.kind) {
    case "workspace":
    case "slack":
    case "slack_personal":
    case "gmail":
      return source.kind;
    case "github":
    case "github_personal":
      return "github";
    case "webhook": {
      // A template names its wanted preset (with or without an adapter); a saved source reads its adapter and format.
      const preset =
        source.adapter === null || source.adapter === undefined
          ? (source.preset ?? null)
          : webhookPresetOf({
              adapter: source.adapter as WebhookEventAdapter,
              preset: source.format?.preset ?? source.preset,
            }).preset;
      return preset === "linear" ||
        preset === "sentry" ||
        preset === "tailscale" ||
        preset === "azure-monitor"
        ? preset
        : null;
    }
    default:
      return null;
  }
}

/** "deployment_status.created" → "Deployment status created", "nodeKeyExpired" → "Node key expired". */
export function humanizeEventType(type: string): string {
  const words = type
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[._\-/:\s]+/)
    .filter(Boolean)
    .map((word) => (/^[A-Z0-9]+$/.test(word) && word.length > 1 ? word : word.toLowerCase()));
  if (words.length === 0) return type;
  const sentence = words.join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/**
 * An event type's plain name: its source family's name for it, else its words.
 * Wildcards ("*", "pull_request.*") are the caller's to word.
 */
export function eventTypeName(type: string, source?: EventTypeNameSource | null): string {
  const family = eventTypeFamily(source);
  const names = family ? EVENT_TYPE_NAMES[family] : undefined;
  if (names && Object.hasOwn(names, type)) return names[type]!;
  return humanizeEventType(type);
}

/** A wildcard prefix's plain name: "recording" is "Meeting" for This workspace, else its words. */
export function eventTypePrefixName(prefix: string, source?: EventTypeNameSource | null): string {
  const family = eventTypeFamily(source);
  const names = family ? EVENT_PREFIX_NAMES[family] : undefined;
  if (names && Object.hasOwn(names, prefix)) return names[prefix]!;
  return humanizeEventType(prefix);
}
