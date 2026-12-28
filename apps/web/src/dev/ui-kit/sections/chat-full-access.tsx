import { ApprovalSurface } from "@opengeni/react";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import {
  GrantSessionAdminAccessDialog,
  SessionAccessEndedNotice,
  SessionAdminAccessIndicator,
  type SessionAdminAccessControl,
} from "@opengeni/react/app/components/session/session-admin-access";
import { Button } from "@opengeni/react/ui/button";
import { workspaceAccessApproval } from "@opengeni/react/session-admin-access-model";
import type { SessionAdminAccess } from "@opengeni/sdk";
import { useState } from "react";

import { SessionAccessDefaultSection } from "../../../components/settings/session-access-default-row";
import { KitBlock, KitSection, StateCell, StatesGrid } from "../kit";
import { asked, HERE, scene, type Scene } from "./chat-app-actions";
import { ChatFrame, lead, showPart } from "./chat-shared";

/* ----------------------------------------------------------------------------
   Full access for a chat's agent: in this workspace, or everywhere the person
   can. The real card, dialog, shield, notice and Preferences row; only what the
   server would answer is made up here.
   -------------------------------------------------------------------------- */

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const ANNA = { subjectId: "user:anna", name: "Anna Berg" };
const OFF: SessionAdminAccess = {
  active: false,
  grantedBy: null,
  grantedAt: null,
  expiresAt: null,
  allowed: true,
  canGrant: true,
  canRevoke: false,
  workspaceAccess: { active: false, grantedBy: null, grantedAt: null, expiresAt: null },
  ended: null,
};
const HERE_ON: SessionAdminAccess = {
  ...OFF,
  canRevoke: true,
  workspaceAccess: {
    active: true,
    grantedBy: ANNA,
    grantedAt: "2026-12-26T09:00:00Z",
    expiresAt: null,
  },
};
const EVERYWHERE_ON: SessionAdminAccess = {
  ...OFF,
  active: true,
  grantedBy: ANNA,
  grantedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
  canRevoke: true,
};
const ended = (reach: "workspace" | "everywhere"): SessionAdminAccess => ({
  ...OFF,
  ended: { reach, endedAt: new Date(Date.now() - 12 * 60_000).toISOString() },
});

const NEW_CHAT = scene(
  "kit-new-chat",
  {
    id: "createSession",
    pathParameters: { workspaceId: HERE.workspaceId },
    body: {
      initialMessage:
        "Go through the open pull requests and list the ones that wait for a review, oldest first.",
    },
  },
  {},
);
const INVITE = scene(
  "kit-add-member",
  {
    id: "addWorkspaceMember",
    pathParameters: { workspaceId: HERE.workspaceId },
    body: { subjectId: "user_2tQ8wR1nKc", role: "member" },
  },
  {},
);
/** As the worker marks a waiting change that full access here would let run. */
const covered = (entry: Scene): Scene => ({
  ...entry,
  approval: { ...entry.approval, raw: { coveredByWorkspaceAccess: true } },
});

function Card({ entry }: { entry: Scene }) {
  return (
    <ApprovalSurface
      approvals={[entry.approval]}
      loadReview={async () => entry.review}
      onApprove={async () => wait(900)}
      onReject={async () => wait(900)}
      standingApproval={workspaceAccessApproval(
        OFF,
        async () => wait(800),
        "the shield beside the title",
      )}
    />
  );
}

const control = (state: SessionAdminAccess): SessionAdminAccessControl => ({
  state,
  busy: false,
  grant: async () => wait(700),
  approve: async () => wait(700),
  revoke: () => undefined,
  dismissEnded: () => undefined,
});

function GiveAccess({ state, label }: { state: SessionAdminAccess; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        {label}
      </Button>
      <GrantSessionAdminAccessDialog control={control(state)} open={open} onOpenChange={setOpen} />
    </>
  );
}

function preferencesContext(): AppContextValue {
  let workspaceAccess = false;
  return {
    client: {
      getSessionAccessDefault: async () => ({ allowed: true, workspaceAccess }),
      updateSessionAccessDefault: async (_: string, input: { workspaceAccess: boolean }) => {
        await wait(400);
        workspaceAccess = input.workspaceAccess;
        return { allowed: true, workspaceAccess };
      },
    },
  } as unknown as AppContextValue;
}

function Preferences() {
  const [context] = useState(preferencesContext);
  return (
    <AppContext.Provider value={context}>
      <SessionAccessDefaultSection workspaceId={HERE.workspaceId} />
    </AppContext.Provider>
  );
}

export default function ChatFullAccessSection() {
  return (
    <KitSection sectionKey="chat-full-access">
      {showPart("card") ? (
        <KitBlock
          title="On the approval card"
          description="A change that full access here covers can be allowed once, or allowed with the access given from now on."
        >
          <ChatFrame
            events={[
              ...lead(
                "Find out which pull requests wait for a review, in a chat of its own.",
                "I'll start a new chat for that, so this one stays on the release.",
              ),
              asked([NEW_CHAT]),
            ]}
            height={720}
          >
            <Card entry={covered(NEW_CHAT)} />
          </ChatFrame>
        </KitBlock>
      ) : null}
      {showPart("card-access") ? (
        <StatesGrid title="A change it doesn't cover" columns={1}>
          <StateCell label="Giving someone access always asks" align="stretch">
            <Card entry={INVITE} />
          </StateCell>
        </StatesGrid>
      ) : null}
      {showPart("ended") ? (
        <StatesGrid title="When a time limit has run out" columns={1}>
          {(["everywhere", "workspace"] as const).map((reach) => (
            <StateCell
              key={reach}
              label={reach === "workspace" ? "In this workspace" : "Everywhere"}
              align="stretch"
            >
              <div className="rounded-[12px] border border-border bg-bg pb-2.5">
                <SessionAccessEndedNotice control={control(ended(reach))} />
              </div>
            </StateCell>
          ))}
        </StatesGrid>
      ) : null}
      {showPart("shield") ? (
        <StatesGrid title="Beside the chat's title" columns={2}>
          <StateCell label="In this workspace">
            <SessionAdminAccessIndicator
              control={control(HERE_ON)}
              onChangeTimeLimit={() => undefined}
            />
          </StateCell>
          <StateCell label="Everywhere">
            <SessionAdminAccessIndicator
              control={control(EVERYWHERE_ON)}
              onChangeTimeLimit={() => undefined}
            />
          </StateCell>
        </StatesGrid>
      ) : null}
      {showPart("dialog") ? (
        <StatesGrid title="Giving it" columns={2}>
          <StateCell label="Off">
            <GiveAccess state={OFF} label="Full access…" />
          </StateCell>
          <StateCell label="On">
            <GiveAccess state={HERE_ON} label="Change full access…" />
          </StateCell>
          <StateCell label="Just ended">
            <GiveAccess state={ended("everywhere")} label="Give it again…" />
          </StateCell>
        </StatesGrid>
      ) : null}
      {showPart("default") ? (
        <KitBlock title="For new chats" description="In the person's own Preferences.">
          <Preferences />
        </KitBlock>
      ) : null}
    </KitSection>
  );
}
