import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * The chat's details in one quiet panel: where it runs and what it reads
 * (environment), and how full its context is. Replaces the scattered header
 * chips and the Settings/Debug tabs as the first place to look; those stay one
 * step deeper ("Inspect context", a row's own page).
 */
export type ChatDetailsRow = {
  id: string;
  icon: ReactNode;
  label: ReactNode;
  /** Right-aligned value: "2 active", "Automatic", "1 to reconnect". */
  detail?: ReactNode | undefined;
  /** Needs the person: the detail reads in the waiting tone. */
  attention?: boolean | undefined;
  /** Opens the row's own page or control; absent rows are read-only. */
  onOpen?: (() => void) | undefined;
};

export type ChatContextPart = { id: string; label: string; tokens: number };

export type ChatContextUse = {
  usedTokens: number;
  windowTokens: number;
  /** What fills it, largest first. */
  parts: ChatContextPart[];
  /** "Compacts automatically at 85%". */
  compactNote?: string | undefined;
  onInspect?: (() => void) | undefined;
};

export function ChatDetailsPanel({
  environment,
  context,
  usage,
  className,
}: {
  environment: ChatDetailsRow[];
  context?: ChatContextUse | null | undefined;
  /** The chat's usage limit, when it has one. */
  usage?: ChatDetailsRow | null | undefined;
  className?: string | undefined;
}) {
  return (
    <div data-chat-details="" className={cn("h-full overflow-y-auto px-3 py-4", className)}>
      <DetailsSection title="Environment">
        <ul className="flex flex-col">
          {environment.map((row) => (
            <li key={row.id}>
              <DetailsRow row={row} />
            </li>
          ))}
          {usage ? (
            <li>
              <DetailsRow row={usage} />
            </li>
          ) : null}
        </ul>
      </DetailsSection>
      {context ? (
        <>
          <div className="mx-2 my-3 h-px bg-border" />
          <DetailsSection title="Context">
            <ContextUse context={context} />
          </DetailsSection>
        </>
      ) : null}
    </div>
  );
}

function DetailsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="px-2 pb-1.5 text-xs font-medium text-fg-muted">{title}</h3>
      {children}
    </section>
  );
}

function DetailsRow({ row }: { row: ChatDetailsRow }) {
  const body = (
    <>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-fg-muted [&>svg]:size-4">
        {row.icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-left text-fg">{row.label}</span>
      {row.detail ? (
        <span
          className={cn(
            "shrink-0 text-xs",
            row.attention ? "font-medium text-status-waiting" : "text-fg-muted",
          )}
        >
          {row.detail}
        </span>
      ) : null}
      {row.onOpen ? <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-fg-subtle" /> : null}
    </>
  );
  const className =
    "flex min-h-9 w-full items-center gap-3 rounded-[10px] px-2 text-sm pointer-coarse:min-h-11";
  return row.onOpen ? (
    <button
      type="button"
      onClick={row.onOpen}
      className={cn(
        className,
        "hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40",
      )}
    >
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  );
}

// One calm scale: the largest part darkest, never a status colour.
const PART_TONES = ["bg-fg/80", "bg-fg/55", "bg-fg/38", "bg-fg/24", "bg-fg/14"];

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 1 : 0)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
  return String(tokens);
}

function ContextUse({ context }: { context: ChatContextUse }) {
  const share = (tokens: number) => (context.windowTokens > 0 ? (tokens / context.windowTokens) * 100 : 0);
  const used = Math.round(share(context.usedTokens));
  return (
    <div className="flex flex-col gap-3 px-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium text-fg">{used}% used</span>
        <span className="text-xs tabular-nums text-fg-muted">
          {formatTokens(context.usedTokens)} / {formatTokens(context.windowTokens)}
        </span>
      </div>
      <div
        role="meter"
        aria-label="Context used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-surface-2"
      >
        {context.parts.map((part, index) => (
          <span
            key={part.id}
            className={cn("h-full", PART_TONES[Math.min(index, PART_TONES.length - 1)])}
            style={{ width: `${share(part.tokens)}%` }}
          />
        ))}
      </div>
      <ul className="flex flex-col gap-1.5">
        {context.parts.map((part, index) => (
          <li key={part.id} className="flex items-center gap-2.5 text-xs">
            <span
              aria-hidden
              className={cn("size-2 shrink-0 rounded-[3px]", PART_TONES[Math.min(index, PART_TONES.length - 1)])}
            />
            <span className="min-w-0 flex-1 truncate text-fg-muted">{part.label}</span>
            <span className="w-12 shrink-0 text-right tabular-nums text-fg-muted">{formatTokens(part.tokens)}</span>
            <span className="w-10 shrink-0 text-right tabular-nums text-fg-subtle">
              {share(part.tokens) < 0.1 ? "<0.1" : share(part.tokens).toFixed(1)}%
            </span>
          </li>
        ))}
      </ul>
      {context.compactNote || context.onInspect ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-fg-subtle">{context.compactNote}</span>
          {context.onInspect ? (
            <button
              type="button"
              onClick={context.onInspect}
              className="shrink-0 rounded-[6px] font-medium text-fg-muted underline-offset-4 hover:text-fg hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Inspect context
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
