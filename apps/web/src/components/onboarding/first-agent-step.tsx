/**
 * The first, optional step of "For engineering" onboarding, before the model
 * step: "What should your first agent do?" Three jobs, each the ready-made
 * agent that does it, with an example of what it produces (labelled
 * Example). A card picks that agent; once a model is set up, its guided setup
 * opens in the new workspace (the same setup the Agents page opens). Skip goes
 * on to the model step and then New session. Nothing is added here.
 */
import type { SessionAvatar as SessionAvatarValue } from "@opengeni/contracts";

import { AGENT_CARD_CLASS } from "@opengeni/react/app/components/agents/agent-cards";
import { SessionAvatar } from "@opengeni/react/app/components/session/session-avatar";
import { cn } from "@opengeni/react/app/lib/utils";
import { Button } from "@opengeni/react/ui/button";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { StatusDot } from "@opengeni/react/ui/status-dot";

/** One line of an example outcome, with its status dot. */
type ExampleLine = { tone: "danger" | "attention" | "success" | "neutral"; text: string };

export type FirstAgentChoice = {
  /** The ready-made agent (packages/core/src/agent-templates) its card opens. */
  templateKey: "pr-reviewer" | "optimizer" | "incident-responder";
  /** The job the card leads with. */
  title: string;
  /** As the template names and draws it. */
  name: string;
  avatar: Extract<SessionAvatarValue, { kind: "icon" }>;
  example: {
    subject: string;
    verdict: string;
    verdictTone: "attention" | "success" | "progress";
    lines: readonly ExampleLine[];
  };
};

/** Alerts, then spend and builds, then pull requests: the jobs sign-up leads with. */
export const FIRST_AGENT_CHOICES: readonly FirstAgentChoice[] = [
  {
    templateKey: "incident-responder",
    title: "Investigate alerts",
    name: "Incident responder",
    avatar: { kind: "icon", icon: "megaphone", hue: 25 },
    example: {
      subject: "Checkout errors at 8%",
      verdict: "Fix opened",
      verdictTone: "progress",
      lines: [
        { tone: "danger", text: "Errors began at 14:02, two minutes after a deploy." },
        { tone: "attention", text: "That deploy cut the payments timeout to 3 seconds." },
        { tone: "success", text: "Opened a pull request restoring the 10-second timeout." },
      ],
    },
  },
  {
    templateKey: "optimizer",
    title: "Find wasted spend and slow builds",
    name: "Optimizer",
    avatar: { kind: "icon", icon: "rocket", hue: 265 },
    example: {
      subject: "Weekly improvements",
      verdict: "2 pull requests",
      verdictTone: "progress",
      lines: [
        { tone: "success", text: "Cache dependencies in CI: tests take 4 minutes, not 9." },
        { tone: "success", text: "Scale the idle staging database down at night." },
        { tone: "neutral", text: "Proposed: split the largest web bundle." },
      ],
    },
  },
  {
    templateKey: "pr-reviewer",
    title: "Review pull requests",
    name: "PR reviewer",
    avatar: { kind: "icon", icon: "code", hue: 265 },
    example: {
      subject: "Retry webhook delivery with backoff",
      verdict: "Changes requested",
      verdictTone: "attention",
      lines: [
        { tone: "danger", text: "Retries never stop when the endpoint returns 410." },
        { tone: "attention", text: "Backoff has no jitter, so retries arrive together." },
        { tone: "success", text: "Tests cover the timeout path." },
      ],
    },
  },
];

export function FirstAgentStep({
  workspaceId,
  onChoose,
  onSkip,
  onBack,
}: {
  /** The workspace the setup opens in (the new Personal workspace). */
  workspaceId: string;
  onChoose: (templateKey: FirstAgentChoice["templateKey"]) => void;
  onSkip: () => void;
  /** Back to "How do you want to use Opengeni?", when it can still change. */
  onBack?: (() => void) | undefined;
}) {
  return (
    <section
      className="og-page-glow flex flex-1 items-center justify-center px-4 py-8"
      aria-labelledby="first-agent-title"
      data-onboarding-first-agent=""
    >
      <div className="flex w-full max-w-5xl flex-col items-center">
        <h1
          id="first-agent-title"
          className="m-0 text-center text-xl font-semibold tracking-tight text-balance text-fg"
        >
          What should your first agent do?
        </h1>
        <ul className="m-0 mt-6 grid w-full list-none auto-rows-fr grid-cols-1 gap-3 p-0 md:grid-cols-3">
          {FIRST_AGENT_CHOICES.map((choice) => (
            <li key={choice.templateKey} className="flex min-w-0">
              <button
                type="button"
                aria-label={`${choice.title}, ${choice.name}`}
                data-first-agent={choice.templateKey}
                onClick={() => onChoose(choice.templateKey)}
                className={cn(AGENT_CARD_CLASS, "active:bg-hover")}
              >
                <span className="flex w-full min-w-0 items-center gap-3">
                  <SessionAvatar
                    avatar={choice.avatar}
                    name={choice.name}
                    workspaceId={workspaceId}
                    seed={choice.templateKey}
                    size="md"
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium text-fg">{choice.title}</span>
                    <span className="text-xs leading-[18px] text-fg-muted">{choice.name}</span>
                  </span>
                </span>
                <ExampleResult choice={choice} />
              </button>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex items-center gap-2">
          {onBack ? (
            <Button type="button" variant="ghost" className="text-fg-muted" onClick={onBack}>
              Back
            </Button>
          ) : null}
          <Button type="button" variant="ghost" className="text-fg-muted" onClick={onSkip}>
            Skip
          </Button>
        </div>
      </div>
    </section>
  );
}

/** What the agent produces, labelled "Example", in the card's lower half. */
function ExampleResult({ choice }: { choice: FirstAgentChoice }) {
  const { example } = choice;
  return (
    <span
      className="mt-auto flex w-full min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface-2 p-3"
      data-first-agent-example=""
    >
      <span className="flex min-w-0 items-center gap-2">
        <MetaChip variant="outline">Example</MetaChip>
        <span className="min-w-0 text-xs [overflow-wrap:anywhere] font-medium text-fg">
          {example.subject}
        </span>
      </span>
      <StatusBadge tone={example.verdictTone} variant="outline" className="self-start">
        {example.verdict}
      </StatusBadge>
      <span className="flex flex-col gap-1.5">
        {example.lines.map((line) => (
          <span key={line.text} className="flex items-baseline gap-2 text-xs leading-[18px]">
            <StatusDot tone={line.tone} size="sm" className="shrink-0 translate-y-[-1px]" />
            <span className="text-fg">{line.text}</span>
          </span>
        ))}
      </span>
    </span>
  );
}
