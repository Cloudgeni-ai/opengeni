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
  PaletteIcon,
  PlugIcon,
  ShieldCheckIcon,
  Table2Icon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { AppearanceMenu } from "@/components/appearance-menu";
import { SignedOutModeContext } from "@/components/signed-out-mode";
import { Wordmark, WordmarkMark } from "@opengeni/react/app/components/brand-mark";
import type { ManagedAuthMode } from "@opengeni/react/app/lib/managed-auth-transition";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { cn } from "@opengeni/react/app/lib/utils";
import { Button } from "@opengeni/react/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";

type Pitch = {
  headline: string;
  emphasis: string;
  lead?: string;
  highlights: { icon: LucideIcon; text: string }[];
  /** The product name beside the wordmark, when it isn't the app. */
  product?: string;
  tagline: string;
};

/** Which audience the panel beside the sign-in form speaks to. */
export type SignedOutPitch = "general" | "excel" | "console";

const pitches: Record<SignedOutPitch, Pitch> = {
  // Everyone signing up on the web (Start free on opengeni.ai lands on the
  // Sign up tab) sees this: the landing page's promise, and the three jobs
  // the engineering onboarding leads with.
  general: {
    headline: "Always-on agents for your engineering team.",
    emphasis: "You decide what they can do.",
    highlights: [
      { icon: BellRingIcon, text: "Investigates alerts and finds the cause" },
      { icon: GaugeIcon, text: "Finds wasted spend and slow builds" },
      { icon: GitPullRequestIcon, text: "Reviews pull requests" },
    ],
    tagline: "Your conversations. Your projects. One workspace.",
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
    tagline: "Your conversations. Your projects. One workspace.",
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

// Someone signing back in on the web: no pitch, just a way back in.
const generalSignInPitch: Pitch = {
  headline: "Pick up",
  emphasis: "where you left off.",
  highlights: [],
  tagline: "Your conversations. Your projects. One workspace.",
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
  tagline: "Your conversations. Your projects. One workspace.",
};

/** Operator-configured legal documents; absent unless the deployment publishes them. */
export type SignedOutLegalLinks = {
  privacyPolicyUrl?: string | undefined;
  termsOfServiceUrl?: string | undefined;
};

/** Presentation only: the existing managed or broker panel owns authentication. */
export function SignedOutPage({
  children,
  initialMode = "signin",
  legalLinks,
  pitch = "general",
  supportEmail,
}: {
  children: ReactNode;
  /** The form's tab on arrival (Sign up from `?mode=signup`); the form reports changes. */
  initialMode?: ManagedAuthMode | undefined;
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
  const [mode, setMode] = useState<ManagedAuthMode>(initialMode);
  const { headline, emphasis, lead, highlights, product, tagline } =
    simplified && pitch === "general"
      ? simplifiedPitch
      : pitch === "general" && mode === "signin"
        ? generalSignInPitch
        : pitches[pitch];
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
  return (
    <SignedOutModeContext.Provider value={setMode}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="og-page-glow flex min-h-full flex-col text-fg">
          <header
            data-signed-out-column
            data-window-drag
            className="mx-auto flex w-full max-w-[1040px] items-center justify-between gap-4 px-4 py-6 min-[721px]:px-10"
          >
            <div className="flex items-center gap-2.5 text-fg">
              <WordmarkMark className="w-[31px]" tileClassName="size-8" />
              <Wordmark className="text-[23px]" />
              {product ? (
                <span className="text-[23px] leading-none font-medium text-fg-muted">
                  {product}
                </span>
              ) : null}
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm">
                  <PaletteIcon className="size-4" aria-hidden="true" />
                  Appearance
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <AppearanceMenu />
              </DropdownMenuContent>
            </DropdownMenu>
          </header>
          <div
            data-signed-out-column
            className="mx-auto flex w-full max-w-[1040px] flex-1 flex-col justify-center px-4 py-8 min-[721px]:px-10 min-[721px]:py-14"
          >
            <div className="grid items-center gap-10 min-[721px]:grid-cols-[minmax(0,1fr)_minmax(0,390px)] min-[721px]:gap-16">
              <section aria-labelledby="signed-out-heading" className="min-w-0">
                <h1
                  id="signed-out-heading"
                  className={cn(
                    // The size goes first: a later size would drop the line height.
                    compactOnPhone
                      ? "text-[32px] tracking-[-1px]"
                      : "text-[40px] tracking-[-1.5px]",
                    "font-display leading-[1.08] font-medium text-balance min-[721px]:text-[48px] min-[721px]:tracking-[-2px]",
                  )}
                >
                  {headline}{" "}
                  <em className="font-serif text-[1.18em] leading-none font-normal">{emphasis}</em>
                </h1>
                {lead ? (
                  <p className="mt-5 max-w-[400px] text-[15px] leading-[1.6] text-fg-muted">
                    {lead}
                  </p>
                ) : null}
                {highlights.length > 0 ? (
                  <ul
                    className={cn("mt-8 space-y-4", compactOnPhone && "hidden min-[721px]:block")}
                  >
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
          <footer className="border-t border-border">
            <div
              data-signed-out-column
              className="mx-auto flex w-full max-w-[1040px] flex-wrap items-center justify-between gap-3 px-4 py-5 text-xs text-fg-subtle min-[721px]:px-10"
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Wordmark className="text-[15px] text-fg-muted" />
                {legal.length > 0 ? (
                  <nav aria-label="Legal and support" className="flex items-center gap-4">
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
              </div>
              <span>{tagline}</span>
            </div>
          </footer>
        </div>
      </div>
    </SignedOutModeContext.Provider>
  );
}
