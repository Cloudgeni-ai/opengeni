import {
  BellRingIcon,
  CloudIcon,
  CreditCardIcon,
  EraserIcon,
  GaugeIcon,
  GitPullRequestIcon,
  KeyRoundIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  PlugIcon,
  ShieldCheckIcon,
  Table2Icon,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

import { Wordmark, WordmarkMark } from "@opengeni/react/app/components/brand-mark";
import { useSystemAppearance } from "@opengeni/react/app/lib/appearance";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { cn } from "@opengeni/react/app/lib/utils";

type Pitch = {
  headline: string;
  emphasis: string;
  lead?: string;
  highlights: { icon: LucideIcon; text: string }[];
  /** The product name beside the wordmark, when it isn't the app. */
  product?: string;
  /** A line in the footer, for Console only. */
  tagline?: string;
};

/** Which audience the panel beside the sign-in form speaks to. */
export type SignedOutPitch = "general" | "excel" | "console";

const pitches: Record<SignedOutPitch, Pitch> = {
  // Everyone signing in or up on the web sees this, on either tab: the
  // landing page's promise and the three jobs the engineering onboarding
  // leads with. Only the form beside it changes.
  general: {
    headline: "Always-on agents for your engineering team.",
    emphasis: "You decide what they can do.",
    highlights: [
      { icon: BellRingIcon, text: "Investigates alerts and finds the cause" },
      { icon: GaugeIcon, text: "Finds wasted spend and slow builds" },
      { icon: GitPullRequestIcon, text: "Reviews pull requests" },
    ],
  },
  // The sign-in window the Excel add-in opens: the person is working in a
  // workbook, so the panel says what the add-in does there, in plain words.
  excel: {
    headline: "Your Opengeni agents,",
    emphasis: "right inside Excel.",
    lead: "Sign in to connect the add-in. Then ask in plain words and watch the agent work in your open workbook.",
    highlights: [
      { icon: Table2Icon, text: "Builds tables, formulas and summaries in your sheets" },
      { icon: EraserIcon, text: "Cleans up messy data and formats sheets" },
      { icon: MessageSquareTextIcon, text: "Explains what is in a workbook" },
    ],
  },
  // Opengeni Console's own host: owners and admins of a product that embeds
  // Opengeni, there to review their users' sessions, cost and keys.
  console: {
    headline: "Your product's agents,",
    emphasis: "in one place.",
    lead: "Review the sessions your users have with your agents, see what they cost, and manage API keys and members.",
    highlights: [
      { icon: MessagesSquareIcon, text: "Your users' questions and answers" },
      { icon: CreditCardIcon, text: "Billed cost by session and workspace" },
      { icon: KeyRoundIcon, text: "API keys, members and billing" },
    ],
    product: "Console",
    tagline: "For teams that build with Opengeni.",
  },
};

// What someone arriving from gogeni.ai reads in place of the general pitch:
// the promise that site makes, with nothing about building on the platform.
const simplifiedPitch: Pitch = {
  headline: "Your AI teammate",
  emphasis: "that gets work done.",
  lead: "Geni has a computer of its own. It works in your tools, in Slack and Teams, and asks before anything goes out.",
  highlights: [
    { icon: PlugIcon, text: "Works in the tools your team already uses" },
    {
      icon: CloudIcon,
      text: "Keeps working on long tasks, even when you close your laptop",
    },
    { icon: ShieldCheckIcon, text: "Asks you before anything leaves the company" },
  ],
};

/** Operator-configured legal documents; absent unless the deployment publishes them. */
export type SignedOutLegalLinks = {
  privacyPolicyUrl?: string | undefined;
  termsOfServiceUrl?: string | undefined;
};

/** Presentation only: the existing managed or broker panel owns authentication. */
export function SignedOutPage({
  children,
  legalLinks,
  pitch = "general",
  supportEmail,
}: {
  children: ReactNode;
  legalLinks?: SignedOutLegalLinks | undefined;
  /**
   * Defaults to the general pitch; "excel" when the Excel add-in opened
   * sign-in; "console" on Opengeni Console's own host.
   */
  pitch?: SignedOutPitch | undefined;
  /** Operator support address, offered as a mailto link when configured. */
  supportEmail?: string | undefined;
}) {
  const { simplified } = useSimplifiedInterface();
  // Signed out there is no one's appearance to show yet: the page looks like
  // the system, and a saved choice comes back after signing in.
  useSystemAppearance();
  const { headline, emphasis, lead, highlights, product, tagline } =
    simplified && pitch === "general" ? simplifiedPitch : pitches[pitch];
  // On a phone the web's own pitch is only its headline, a size smaller, so
  // the form and its sign-in choices start on the first screen.
  const compactOnPhone = pitch === "general" && !simplified;
  const legal = [
    { href: legalLinks?.privacyPolicyUrl, label: "Privacy", external: true },
    { href: legalLinks?.termsOfServiceUrl, label: "Terms", external: true },
    { href: supportEmail ? `mailto:${supportEmail}` : undefined, label: "Contact support" },
  ].filter((link): link is { href: string; label: string; external?: boolean } =>
    Boolean(link.href),
  );
  const hasFooter = legal.length > 0 || Boolean(tagline);
  return (
    // A classic scrollbar appearing for a taller form neither narrows the page
    // (re-wrapping the headline) nor, once the column is centred, moves it
    // sideways. The scroller carries the page's canvas, so its gutters match.
    <div className="og-page-glow min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] min-[1041px]:[scrollbar-gutter:stable_both-edges]">
      <div
        className="flex min-h-full flex-col text-fg"
        // On a wider screen the pitch is centred in the first screen below the
        // header, the two 2rem content insets, any footer (its fixed height)
        // and the desktop app's window bar, whatever the form's height.
        style={
          {
            "--so-footer": hasFooter ? "calc(3.5rem + 1px)" : "0px",
            "--so-cap": "calc(100dvh - 9rem - var(--so-footer) - var(--og-window-bar-height, 0px))",
          } as CSSProperties
        }
      >
        <header
          data-signed-out-column
          data-window-drag
          className="mx-auto flex w-full max-w-[1040px] items-center justify-between gap-4 px-4 py-6 min-[721px]:h-20 min-[721px]:px-10"
        >
          <div className="flex items-center gap-2.5 text-fg">
            <WordmarkMark className="w-[31px]" tileClassName="size-8" />
            <Wordmark className="text-[23px]" />
            {product ? (
              <span className="text-[23px] leading-none font-medium text-fg-muted">{product}</span>
            ) : null}
          </div>
        </header>
        <div
          data-signed-out-column
          className="mx-auto flex w-full max-w-[1040px] flex-1 flex-col px-4 py-8 min-[721px]:px-10"
        >
          <div className="grid items-center gap-10 min-[721px]:flex-auto min-[721px]:grid-cols-[minmax(0,1fr)_minmax(0,390px)] min-[721px]:gap-16">
            {/* Keep the pitch in the first screen when a taller form needs to scroll. */}
            <section
              aria-labelledby="signed-out-heading"
              className="min-w-0 min-[721px]:flex min-[721px]:h-full min-[721px]:max-h-(--so-cap) min-[721px]:min-h-min min-[721px]:flex-col min-[721px]:justify-center min-[721px]:self-start"
            >
              <h1
                id="signed-out-heading"
                className={cn(
                  // The size goes first: a later size would drop the line height.
                  compactOnPhone ? "text-[32px] tracking-[-1px]" : "text-[40px] tracking-[-1.5px]",
                  "font-display leading-[1.08] font-medium text-balance min-[721px]:text-[48px] min-[721px]:tracking-[-2px]",
                )}
              >
                {headline} {emphasis}
              </h1>
              {lead ? (
                <p className="mt-5 max-w-[400px] text-[15px] leading-[1.6] text-fg-muted">{lead}</p>
              ) : null}
              {highlights.length > 0 ? (
                <ul className={cn("mt-8 space-y-4", compactOnPhone && "hidden min-[721px]:block")}>
                  {highlights.map(({ icon: Icon, text }) => (
                    <li key={text} className="flex items-start gap-3 text-sm text-fg">
                      <span className="mt-px flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-fg-muted">
                        <Icon className="size-3.5" aria-hidden="true" />
                      </span>
                      <span className="pt-0.5">{text}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
            <div className="w-full min-w-0 justify-self-center rounded-xl border border-border bg-surface p-[30px] min-[721px]:max-w-[390px] min-[721px]:justify-self-end forced-colors:border-[CanvasText] [&_button[type=submit]]:min-h-[42px]">
              {children}
            </div>
          </div>
        </div>
        {/* A footer only when it has something to offer: the operator's legal
            and support links, or Console's own line. The header already
            carries the wordmark. */}
        {hasFooter ? (
          <footer className="border-t border-border min-[721px]:h-(--so-footer)">
            <div
              data-signed-out-column
              className="mx-auto flex w-full max-w-[1040px] flex-wrap items-center justify-between gap-3 px-4 py-5 text-xs text-fg-subtle min-[721px]:px-10"
            >
              {legal.length > 0 ? (
                <nav
                  aria-label="Legal and support"
                  className="flex flex-wrap items-center gap-x-4 gap-y-2"
                >
                  {legal.map((link) => (
                    <a
                      key={link.label}
                      href={link.href}
                      {...(link.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                      className="underline-offset-4 hover:text-fg hover:underline"
                    >
                      {link.label}
                    </a>
                  ))}
                </nav>
              ) : null}
              {tagline ? <span>{tagline}</span> : null}
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
