/**
 * New session's own suggestions: the featured ready-made agents this
 * workspace doesn't have yet, in the Agents page's card, each opening its
 * guided setup. Each hides once an agent is added from it, so three become
 * two, one, then none. Nothing shows until both reads are in, so no card
 * appears and then goes.
 */
import { useNavigate } from "../../lib/navigation";
import { cn } from "../../lib/utils";
import { ReadyMadeCard } from "./agent-cards";
import {
  agentSetupHref,
  featuredReadyMade,
  useReadyMadeOffers,
  viewerTimeZone,
} from "./agent-setup-offers";
import { agentSuggestedWhen } from "./agent-setup-model";

export function NewSessionAgentSuggestions({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  // The same shared read New session used to decide to show this.
  const offers = useReadyMadeOffers(workspaceId);
  const shown = featuredReadyMade(offers.offered);
  if (!shown || shown.length === 0) return null;
  const timeZone = viewerTimeZone();
  return (
    <section
      className="@container mt-8 w-full text-left"
      aria-label="Suggestions"
      data-new-session-agent-suggestions={shown.length}
    >
      <h2 className="mb-2 px-0.5 text-center text-og-2xs font-semibold tracking-wider text-og-fg uppercase">
        Suggestions
      </h2>
      <ul
        className={cn(
          "m-0 grid list-none auto-rows-fr grid-cols-1 gap-3 p-0",
          // Side by side once each card has room for its name; one card keeps
          // the width it has beside another, centered.
          shown.length === 1
            ? "@[34rem]:grid-cols-[minmax(0,23.625rem)] @[34rem]:justify-center"
            : shown.length === 2
              ? "@[34rem]:grid-cols-2"
              : "@[44rem]:grid-cols-3",
        )}
      >
        {shown.map((template) => {
          const href = agentSetupHref(workspaceId, { template: template.key });
          return (
            <ReadyMadeCard
              key={template.key}
              workspaceId={workspaceId}
              template={template}
              href={href}
              marked
              suggested={agentSuggestedWhen(template, timeZone)}
              onOpen={() => void navigate({ href })}
            />
          );
        })}
      </ul>
    </section>
  );
}
