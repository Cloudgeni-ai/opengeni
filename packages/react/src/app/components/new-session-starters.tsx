import { Link } from "../lib/navigation";
import type { ReactNode } from "react";
import {
  Blocks,
  CalendarDays,
  Clock3,
  CookingPot,
  GraduationCap,
  Lightbulb,
  Mail,
  PanelsTopLeft,
  Plane,
  PlayCircleIcon,
  Scale,
  Search,
} from "lucide-react";
import { linearLogo, slackLogo } from "./new-session-starter-logos";
import { Button } from "../../ui/button";
import { useSimplifiedInterface } from "../lib/simplified-interface";

// Plain editable prompts, not service identifiers or a connector resolver.
export const NEW_SESSION_STARTERS = [
  {
    id: "slack",
    title: "Work with Opengeni from Slack",
    description: "Install the bot. Start tasks and follow up on the go.",
    prompt:
      "Help me install the Opengeni Slack bot so I can ask questions, start work, and follow up from Slack, including on my phone.",
  },
  {
    id: "github",
    title: "Connect GitHub and start a fix",
    description: "Explore a repository and find an improvement to make.",
    prompt:
      "Help me connect a GitHub repository. Explain the codebase, suggest a useful improvement, and help me implement it once we agree on the change.",
  },
  {
    id: "linear",
    title: "Connect Linear and analyze issues",
    description: "Find blockers and decide what to tackle next.",
    prompt:
      "Help me connect Linear and analyze a project's open issues. Highlight blockers and possible duplicates, then recommend what to tackle next. Don't change any issues yet.",
  },
  {
    id: "schedule",
    title: "Schedule a morning brief",
    description: "Stay up to date without asking every day.",
    prompt:
      "Help me schedule a weekday morning brief. Ask what I want to track, which sources to use, my time zone, and where to deliver it. Show me a sample and let me confirm before enabling the schedule.",
  },
  {
    id: "research",
    title: "Research a decision",
    description: "Compare options and get a sourced recommendation.",
    prompt:
      "Help me research a decision. Ask what I am deciding and what matters most, compare the options, and recommend a next step with sources.",
  },
  {
    id: "create",
    title: "Turn an idea into a first version",
    description: "Make a presentation, prototype, or shareable page.",
    prompt:
      "Help me turn an idea into something real. Ask about the idea and its audience, suggest whether to make a presentation, prototype, or shareable page, then help me build a first version.",
  },
] as const;

/**
 * For people who said they want help with everyday things: what they'd ask a
 * helpful friend, in their words. No services to connect, nothing technical.
 */
export const EVERYDAY_SESSION_STARTERS = [
  {
    id: "trip",
    title: "Plan a trip",
    description: "A simple day-by-day plan for where you're going.",
    prompt:
      "Help me plan a trip. Ask where and when I'm going, who's coming and what we enjoy, then suggest a simple day-by-day plan.",
    Icon: Plane,
  },
  {
    id: "message",
    title: "Write a message",
    description: "An email, a letter or a text that says what you mean.",
    prompt:
      "Help me write a message. Ask who it's for and what I want to say, then write a short, friendly draft I can change.",
    Icon: Mail,
  },
  {
    id: "explain",
    title: "Explain something",
    description: "A letter, a bill or a topic, in plain words.",
    prompt:
      "Explain something to me in plain words. First ask what it is, so I can paste or type it in. Then tell me simply what it means and whether I need to do anything.",
    /** Offered only where this deployment accepts file uploads. */
    promptWithPhoto:
      "Explain something to me in plain words. First ask what it is: I can paste the text or attach a photo. Then tell me simply what it means and whether I need to do anything.",
    Icon: Lightbulb,
  },
  {
    id: "decide",
    title: "Help me decide",
    description: "Compare a few options and pick one.",
    prompt:
      "Help me decide between a few options. Ask what I'm choosing between and what matters most to me, then compare them simply and recommend one.",
    Icon: Scale,
  },
  {
    id: "meals",
    title: "Plan the week's meals",
    description: "Simple recipes and a shopping list.",
    prompt:
      "Help me plan meals for the week. Ask how many people, what we like and anything we avoid, then suggest simple meals and a shopping list.",
    Icon: CookingPot,
  },
  {
    id: "learn",
    title: "Learn to do something",
    description: "Step by step, at your own pace.",
    prompt:
      "Teach me how to do something, step by step. Ask what I want to learn and what I already know, then go one step at a time and check that I'm following.",
    Icon: GraduationCap,
  },
] as const;

/**
 * The simplified interface's six: work from Slack, the inbox and the calendar
 * first, then the general asks that need nothing connected. No code hosting or
 * issue trackers. `{product}` is the name people know the product by.
 */
export const SIMPLIFIED_INTERFACE_STARTERS = [
  {
    id: "slack",
    title: "Work with {product} from Slack",
    description: "Install the bot. Start tasks and follow up on the go.",
    prompt:
      "Help me install the Slack bot so I can ask questions, start work, and follow up from Slack, including on my phone.",
  },
  {
    id: "enquiries",
    title: "Answer new enquiries",
    description: "Connect your inbox and get a drafted reply to each one.",
    prompt:
      "Help me connect my email. Then find the new enquiries that still need an answer and draft a reply to each one. Show me the drafts and don't send anything until I say so.",
  },
  {
    id: "meetings",
    title: "Prep my meetings",
    description: "A short brief before each one on your calendar.",
    prompt:
      "Help me connect my calendar. Then look at my meetings for the next few days and write a short brief for each: who it is with, what we last discussed, and what I should prepare.",
  },
  NEW_SESSION_STARTERS[3],
  NEW_SESSION_STARTERS[4],
  NEW_SESSION_STARTERS[5],
] as const;

/** For people who said they build a product: their agent first, then a demo. */
export const ADD_AGENT_STARTER = {
  id: "add-agent",
  title: "Add an agent to my product",
  description: "Tell the agent about your product.",
} as const;

/** The recorded playground demo, opened in the workspace. */
export const PLAYGROUND_STARTER = {
  id: "playground",
  title: "See a demo of an agent in a product",
  description: "A recorded agent inside a sample app.",
} as const;

/** The agent asks about the product first. */
export const ADD_AGENT_DEFAULT_PROMPT =
  "I want to add an AI agent to my product with Opengeni. Ask me what the product is and where it lives (a website, an app, a GitHub repository), propose where an agent fits best, then help me build it.";

/** The general starters a builder still needs, after their own two. */
const PRODUCT_GENERAL_IDS = ["github", "create", "research", "schedule"] as const;

export type StarterSet = "everyday" | "general" | "product";

/**
 * A suggestion a host shows under the new-chat composer in place of
 * Opengeni's own, such as tasks that fit the app the chat sits in.
 */
export type SessionStarter = Readonly<{
  id: string;
  title: string;
  description?: string | undefined;
  /** The text put in the composer, which the person can edit before sending. */
  prompt: string;
  /** A small decorative icon (about 20 px) before the title. */
  icon?: ReactNode;
}>;

const STARTER_CLASS =
  "h-full min-h-16 justify-start gap-3 whitespace-normal px-3 py-3 text-left hover:bg-og-surface-1 hover:og-hover-layer";

/**
 * Six starters under the new-chat composer. The set follows the signup
 * answer: people who want help with everyday things get six everyday asks;
 * people adding agents to a product get their own agent and the playground
 * demo first; everyone else gets the general six. A host's own starters
 * replace all of them.
 */
export function NewSessionStarters({
  onSelect,
  disabled = false,
  set = "general",
  hostStarters,
  workspaceId,
  fileUploads = false,
}: {
  onSelect: (prompt: string) => void;
  disabled?: boolean | undefined;
  set?: StarterSet | undefined;
  /** The host's suggestions, shown instead of the set's. */
  hostStarters?: readonly SessionStarter[] | undefined;
  /** The deployment accepts attachments, so an everyday ask may offer a photo. */
  fileUploads?: boolean | undefined;
  /** Where the playground demo opens (product set). */
  workspaceId?: string | undefined;
}) {
  const { simplified, productName } = useSimplifiedInterface();
  if (hostStarters) {
    if (hostStarters.length === 0) return null;
    return (
      <StarterSection>
        {hostStarters.map((starter) => (
          <Button
            key={starter.id}
            type="button"
            variant="outline"
            disabled={disabled}
            className={STARTER_CLASS}
            data-starter={starter.id}
            onClick={() => onSelect(starter.prompt)}
          >
            {starter.icon ? (
              <span aria-hidden="true" className="flex size-5 shrink-0 text-og-fg-subtle">
                {starter.icon}
              </span>
            ) : null}
            <StarterText title={starter.title} description={starter.description} />
          </Button>
        ))}
      </StarterSection>
    );
  }
  if (set === "everyday") {
    return (
      <StarterSection>
        {EVERYDAY_SESSION_STARTERS.map((starter) => (
          <Button
            key={starter.id}
            type="button"
            variant="outline"
            disabled={disabled}
            className={STARTER_CLASS}
            data-starter={starter.id}
            onClick={() =>
              onSelect(
                fileUploads && "promptWithPhoto" in starter
                  ? starter.promptWithPhoto
                  : starter.prompt,
              )
            }
          >
            <starter.Icon aria-hidden="true" className="size-5 shrink-0 text-og-fg-subtle" />
            <StarterText title={starter.title} description={starter.description} />
          </Button>
        ))}
      </StarterSection>
    );
  }
  if (simplified) {
    return (
      <StarterSection>
        {SIMPLIFIED_INTERFACE_STARTERS.map((starter) => {
          const Icon =
            starter.id === "enquiries"
              ? Mail
              : starter.id === "meetings"
                ? CalendarDays
                : starter.id === "schedule"
                  ? Clock3
                  : starter.id === "research"
                    ? Search
                    : PanelsTopLeft;
          return (
            <Button
              key={starter.id}
              type="button"
              variant="outline"
              disabled={disabled}
              className={STARTER_CLASS}
              data-starter={starter.id}
              onClick={() => onSelect(starter.prompt)}
            >
              {starter.id === "slack" ? (
                <img
                  src={slackLogo}
                  alt=""
                  aria-hidden="true"
                  className="size-8 shrink-0 rounded-og-sm object-contain"
                />
              ) : (
                <Icon aria-hidden="true" className="size-5 shrink-0 text-og-fg-subtle" />
              )}
              <StarterText
                title={starter.title.replace("{product}", productName)}
                description={starter.description}
              />
            </Button>
          );
        })}
      </StarterSection>
    );
  }
  const general =
    set === "product"
      ? PRODUCT_GENERAL_IDS.map((id) => NEW_SESSION_STARTERS.find((starter) => starter.id === id)!)
      : NEW_SESSION_STARTERS;
  return (
    <StarterSection>
      {set === "product" ? (
        <>
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            className={STARTER_CLASS}
            data-starter={ADD_AGENT_STARTER.id}
            onClick={() => onSelect(ADD_AGENT_DEFAULT_PROMPT)}
          >
            <Blocks aria-hidden="true" className="size-5 text-og-fg-subtle" />
            <StarterText
              title={ADD_AGENT_STARTER.title}
              description={ADD_AGENT_STARTER.description}
            />
          </Button>
          {workspaceId ? (
            <Button asChild variant="outline" className={STARTER_CLASS}>
              <Link
                to="/workspaces/$workspaceId/playground"
                params={{ workspaceId }}
                data-starter={PLAYGROUND_STARTER.id}
              >
                <PlayCircleIcon aria-hidden="true" className="size-5 text-og-fg-subtle" />
                <StarterText
                  title={PLAYGROUND_STARTER.title}
                  description={PLAYGROUND_STARTER.description}
                />
              </Link>
            </Button>
          ) : null}
        </>
      ) : null}
      {general.map((starter) => {
        const Icon =
          starter.id === "schedule" ? Clock3 : starter.id === "research" ? Search : PanelsTopLeft;
        const logo =
          starter.id === "slack" ? slackLogo : starter.id === "linear" ? linearLogo : null;
        return (
          <Button
            key={starter.id}
            type="button"
            variant="outline"
            disabled={disabled}
            className={STARTER_CLASS}
            onClick={() => onSelect(starter.prompt)}
          >
            {logo ? (
              <img
                src={logo}
                alt=""
                aria-hidden="true"
                className="size-8 shrink-0 rounded-og-sm object-contain"
              />
            ) : starter.id === "github" ? (
              <GitHubMark />
            ) : (
              <Icon aria-hidden="true" className="size-5 text-og-fg-subtle" />
            )}
            <StarterText title={starter.title} description={starter.description} />
          </Button>
        );
      })}
    </StarterSection>
  );
}

function StarterSection({ children }: { children: ReactNode }) {
  return (
    <section className="mt-8" aria-label="Starter suggestions">
      <h2 className="mb-2 px-0.5 text-og-2xs font-semibold uppercase tracking-wider text-og-fg">
        Suggestions
      </h2>
      <div className="grid auto-rows-fr grid-cols-1 gap-2 sm:grid-cols-2">{children}</div>
    </section>
  );
}

function StarterText({ title, description }: { title: string; description?: string | undefined }) {
  return (
    <span className="min-w-0">
      <span className="block text-sm">{title}</span>
      {description ? (
        <span className="mt-1 block text-xs font-normal text-og-fg-muted">{description}</span>
      ) : null}
    </span>
  );
}

// GitHub's vendor mark, inlined as a small SVG so it works offline and inherits
// the foreground color in both themes. No remote favicon or base64 module.
function GitHubMark() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="size-8 shrink-0">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}
