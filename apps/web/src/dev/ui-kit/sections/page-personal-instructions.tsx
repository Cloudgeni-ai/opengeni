import { useState, type ReactNode } from "react";
import { BrainCircuitIcon } from "lucide-react";

import { PageHeader } from "@opengeni/react/ui/page-header";
import { LineTabs, LineTabsList, LineTabsTrigger } from "@opengeni/react/ui/line-tabs";
import { PersonalInstructionReceiptCard } from "@opengeni/react/app/components/session/personal-instruction-receipt";
import {
  InstructionsScopeSwitch,
  PersonalInstructionsPanel,
  type InstructionsScope,
} from "@/components/knowledge/personal-instructions-panel";

import { KitBlock, KitCanvas, KitSection, StateCell, StatesGrid } from "../kit";
import { ChatFrame, kitEvent, lead, showPart } from "./chat-shared";

/* ----------------------------------------------------------------------------
   Knowledge > Instructions > Personal, and the chat receipt with Undo. The
   production panel, scope switch and receipt card with fixture text; saving,
   history and undo are not wired in this preview.
   -------------------------------------------------------------------------- */

const NOW = new Date("2026-12-02T12:00:00Z");
const TEXT = `- Keep replies short: lead with the answer, then a few bullets.
- Prefer tabs or segmented controls over dropdowns for a few options.
- Don't give time estimates.`;

function KnowledgeFrame({
  scope: initial,
  children,
}: {
  scope: InstructionsScope;
  children: (scope: InstructionsScope) => ReactNode;
}) {
  const [scope, setScope] = useState<InstructionsScope>(initial);
  return (
    <LineTabs value="instructions" className="min-w-0">
      <PageHeader
        icon={<BrainCircuitIcon />}
        title="Knowledge"
        description="What your agents know and how they learn"
        tabs={
          <LineTabsList aria-label="Knowledge">
            <LineTabsTrigger value="library">Library</LineTabsTrigger>
            <LineTabsTrigger value="instructions">Instructions</LineTabsTrigger>
          </LineTabsList>
        }
      />
      <div className="flex min-w-0 flex-col gap-4 pt-6">
        <InstructionsScopeSwitch value={scope} onValueChange={setScope} />
        {children(scope)}
      </div>
    </LineTabs>
  );
}

const noop = () => undefined;

function Panel({
  content,
  changedAt,
  suggestion = false,
}: {
  content: string;
  changedAt: string | null;
  suggestion?: boolean;
}) {
  return (
    <PersonalInstructionsPanel
      suggestions={
        suggestion ? [{ id: "s1", added: "Write dates as 2. desember 2026." }] : undefined
      }
      onDecide={noop}
      loading={false}
      error={null}
      content={content}
      changedAt={changedAt}
      now={NOW}
      timeZone="Europe/Oslo"
      onEdit={noop}
      onOpenHistory={noop}
      onRetry={noop}
    />
  );
}

export default function PagePersonalInstructionsSection() {
  return (
    <KitSection sectionKey="page-personal-instructions">
      {showPart("tab") ? (
        <KitBlock title="Instructions > Personal">
          <KitCanvas className="min-h-[520px]">
            <KnowledgeFrame scope="personal">
              {(scope) =>
                scope === "personal" ? (
                  <Panel content={TEXT} changedAt="2026-12-02T09:40:00Z" />
                ) : (
                  <p className="text-sm text-fg-muted">The workspace instructions, as today.</p>
                )
              }
            </KnowledgeFrame>
          </KitCanvas>
        </KitBlock>
      ) : null}
      {showPart("suggestion") ? (
        <StatesGrid columns={1}>
          <StateCell label="Review first: a suggestion waits" width="auto">
            <div className="w-full max-w-[880px]">
              <Panel content={TEXT} changedAt="2026-12-02T09:40:00Z" suggestion />
            </div>
          </StateCell>
        </StatesGrid>
      ) : null}
      {showPart("empty") ? (
        <StatesGrid columns={1}>
          <StateCell label="Empty" width="auto">
            <div className="w-full max-w-[880px]">
              <Panel content="" changedAt={null} />
            </div>
          </StateCell>
        </StatesGrid>
      ) : null}
      {showPart("chat") ? (
        <KitBlock title="In chat: applied (Undo) and Review first (Apply)">
          <ChatFrame
            status="idle"
            height={420}
            events={[
              ...lead(
                "Write me shorter from now on.",
                "Got it. I'll lead with the answer and keep it to a few bullets.",
              ),
              kitEvent("user.message", { text: "And skip time estimates." }),
            ]}
          >
            <PersonalInstructionReceiptCard
              state="applied"
              added="Keep replies short: lead with the answer, then a few bullets."
              canAct
              onUndo={noop}
              onOpenInstructions={noop}
            />
            <PersonalInstructionReceiptCard
              state="pending"
              added="Don't give time estimates."
              canAct
              onApply={noop}
              onDismiss={noop}
            />
          </ChatFrame>
        </KitBlock>
      ) : null}
    </KitSection>
  );
}
