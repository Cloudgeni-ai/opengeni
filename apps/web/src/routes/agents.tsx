// Agents: the list, one agent, and the new and edit forms. The pages live in
// the shared app package; this route owns the scroll frame and the Slack part
// of an agent's page, which needs the Slack integration's own pieces.
import { useAppContext } from "@opengeni/react/app/app-context";
import { AgentPage, AgentSettingsPage } from "@opengeni/react/app/components/agents/agent-page";
import { AgentsPage } from "@opengeni/react/app/components/agents/agents-page";
import { EditAgentPage, NewAgentPage } from "@opengeni/react/app/components/agents/agent-form-page";
import { ReadyMadeAgentPreview } from "@opengeni/react/app/components/agents/ready-made-agent-preview";
import { useAgent } from "@opengeni/react/app/lib/agents";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import { useNavigate } from "@opengeni/react/app/lib/navigation";
import { apiErrorDetails, userErrorText } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { DetailPage } from "@opengeni/react/ui/detail-page";
import { DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { ErrorMessage } from "@opengeni/react/ui/error-message";

import { AgentSlackIntroPage } from "@/components/agents/agent-slack-intro-page";
import { AgentSlackSection } from "@/components/agents/agent-slack-section";
import { ManagedInConsoleAgents } from "@/components/agents/managed-in-console-agents";
import { useEffect, useMemo, useState } from "react";
import {
  AgentSetupPage,
  agentSetupHref,
  isFeaturedReadyMade,
  type AgentSetupStart,
} from "@opengeni/react/app/components/agents/agent-setup-page";
import { enableHref } from "@/components/enable/enable-subject";
import { useSetupConnect } from "@/components/enable/use-setup-connect";
import {
  resolveFirstRunnableModel,
  type AgentBrainPromptModelPreference,
} from "@/lib/agent-brain-prompt-model";
import { agentSetupModelPreferences, agentSetupReturnHref } from "@/lib/agent-setup-model";
import {
  describedSetupReturnPath,
  newAgentSetupResumeKey,
  readAgentSetupResume,
  saveAgentSetupResume,
} from "@/lib/agent-setup-resume";
import { useAgentBrainPromptCatalog } from "@/routes/agent-brain-prompt";

/** Detail pages draw their own 960px frame, back link and padding. */
const PAGE_FRAME = "max-w-none px-0 py-0 pb-0 sm:px-0 lg:px-0";

export function AgentsRoute({ workspaceId }: { workspaceId: string }) {
  return (
    <ContentPage width="standard" className="pt-6">
      <AgentsPage
        workspaceId={workspaceId}
        after={<ManagedInConsoleAgents workspaceId={workspaceId} />}
      />
    </ContentPage>
  );
}

/**
 * New agent and guided setup (docs/agents.md). The setup chat runs on the
 * model a new chat would use and starts the way Create with chat always did:
 * context.startSession, then the new chat. That model is, in order, the one an
 * onboarding checkout paid for (`launchModel`), the person's own choice in
 * their new-chat draft (onboarding's model step saves it there), the server's
 * default for new chats here, then the app's; each only while the workspace
 * can run it (agent-setup-model.ts).
 */
export function AgentSetupRoute({
  workspaceId,
  templateKey,
  describe: describeParam,
  resumeKey,
  launchModel,
  launchEffort,
}: {
  workspaceId: string;
  templateKey?: string | undefined;
  describe?: string | undefined;
  /** A described setup coming back from Connect (agent-setup-resume.ts). */
  resumeKey?: string | undefined;
  /** The credits model (and effort) an onboarding checkout returned with. */
  launchModel?: string | undefined;
  launchEffort?: string | undefined;
}) {
  const context = useAppContext();
  const navigate = useNavigate();
  const catalog = useAgentBrainPromptCatalog(workspaceId);
  const describe = useMemo(
    () =>
      describeParam ??
      (resumeKey && !templateKey ? readAgentSetupResume(workspaceId, resumeKey) : undefined),
    [describeParam, resumeKey, templateKey, workspaceId],
  );
  // A description too long for Connect's return link waits in this tab under this key.
  const connectResumeKey = useMemo(() => resumeKey ?? newAgentSetupResumeKey(), [resumeKey]);
  const describedReturn = useMemo(
    () =>
      templateKey
        ? null
        : describedSetupReturnPath(
            agentSetupHref(workspaceId, { describe: describe ?? "" }),
            workspaceId,
            connectResumeKey,
          ),
    [templateKey, describe, workspaceId, connectResumeKey],
  );
  const [chosenModel, setChosenModel] = useState<{
    workspaceId: string;
    preference: AgentBrainPromptModelPreference | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const settle = (preference: AgentBrainPromptModelPreference | null) => {
      if (!cancelled) setChosenModel({ workspaceId, preference });
    };
    context.client.getNewSessionDraft(workspaceId).then(
      (draft) =>
        settle(
          draft.modelProvided === true
            ? {
                model: draft.model,
                reasoningEffort: draft.reasoningEffort,
                latencyMode: draft.latencyMode,
              }
            : null,
        ),
      // Without the draft the setup chat keeps the workspace's model.
      () => settle(null),
    );
    return () => {
      cancelled = true;
    };
  }, [context.client, workspaceId]);
  const chosenModelLoading = chosenModel?.workspaceId !== workspaceId;
  // Connect on the setup card: the usual sign-in, then back to this setup.
  const connect = useSetupConnect(
    workspaceId,
    describedReturn
      ? describedReturn.path
      : agentSetupReturnHref(agentSetupHref(workspaceId, { template: templateKey ?? "" }), {
          model: launchModel,
          effort: launchEffort,
        }),
    "Agent setup",
    () => window.location.reload(),
  );
  const model = useMemo(() => {
    if (catalog.loading || catalog.error || chosenModelLoading) return null;
    return resolveFirstRunnableModel(
      catalog.models,
      agentSetupModelPreferences({
        launch: { model: launchModel, effort: launchEffort },
        chosen: chosenModel?.preference,
        defaultSelection: catalog.defaultSelection,
      }),
      {
        model: context.model,
        reasoningEffort: context.reasoningEffort,
        latencyMode: context.latencyMode,
      },
    );
  }, [
    catalog.loading,
    catalog.error,
    catalog.models,
    catalog.defaultSelection,
    chosenModelLoading,
    chosenModel,
    launchModel,
    launchEffort,
    context.model,
    context.reasoningEffort,
    context.latencyMode,
  ]);
  const unavailable =
    catalog.loading || chosenModelLoading
      ? "Loading the workspace's models…"
      : catalog.error
        ? "Couldn't load the workspace's models. Reload to try again."
        : model === null
          ? "No model is available in this workspace. Check Models in workspace settings."
          : null;
  const startChat = async (start: AgentSetupStart) => {
    if (!model) return false;
    const created = await context.startSession(
      workspaceId,
      {
        text: start.text,
        model: model.model,
        reasoningEffort: model.reasoningEffort,
        latencyMode: model.latencyMode,
      },
      { instructions: start.instructions, profile: start.profile, metadata: start.metadata },
    );
    if (!created) return false;
    await navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: { workspaceId, sessionId: created.id },
    });
    return true;
  };
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <AgentSetupPage
        key={templateKey ?? describe ?? "new"}
        workspaceId={workspaceId}
        templateKey={templateKey}
        describe={describe}
        startChat={startChat}
        startUnavailable={unavailable}
        onConnect={(tool) => {
          if (describedReturn?.resume && describe)
            saveAgentSetupResume(workspaceId, connectResumeKey, describe);
          void connect({
            provider: tool.key,
            name: tool.name,
            mcpUrl: null,
            required: false,
            why: tool.why ?? "",
            connected: tool.connected,
            canConnect: tool.canConnect === true,
            catalogItemId: tool.capabilityId ?? null,
            connectVia: tool.connectVia ?? null,
          });
        }}
      />
    </ContentPage>
  );
}

export function AgentRoute({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const navigate = useNavigate();
  const agentPath = `/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`;
  const connect = useSetupConnect(workspaceId, agentPath, "Agent", () => window.location.reload());
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <AgentPage
        key={agentId}
        workspaceId={workspaceId}
        agentId={agentId}
        onFinishSetup={(agent, readiness) => {
          if (!agent.templateKey) return;
          // A featured agent is already set up through its guided setup chat:
          // Finish setup connects what it still needs and comes back here. It
          // never opens a new setup or adds a trigger to this agent.
          if (isFeaturedReadyMade(agent.templateKey)) {
            const missing = readiness?.connections.find(
              (connection) => connection.required && !connection.connected,
            );
            if (missing) {
              void connect(missing);
              return;
            }
            void navigate({
              to: "/workspaces/$workspaceId/agents/$agentId/settings",
              params: { workspaceId, agentId: agent.id },
            });
            return;
          }
          // Other ready-made agents finish their setup on Enable.
          void navigate({
            href: enableHref(workspaceId, { kind: "agent", templateKey: agent.templateKey }),
          });
        }}
      />
    </ContentPage>
  );
}

/** An agent's Settings: its setup, with where it is available in Slack. */
export function AgentSettingsRoute({
  workspaceId,
  agentId,
}: {
  workspaceId: string;
  agentId: string;
}) {
  const { workspaces, managedSelfContext } = useAppContext();
  const navigate = useNavigate();
  const workspace = workspaces.find((row) => row.id === workspaceId) ?? null;
  // A personal workspace's agents stay in the app.
  const slackPossible = workspace === null || !isPersonalWorkspace(workspace, managedSelfContext);
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <AgentSettingsPage
        key={agentId}
        workspaceId={workspaceId}
        agentId={agentId}
        renderSlack={
          slackPossible
            ? ({ agent }) => (
                <AgentSlackSection
                  agent={agent}
                  onIntroduce={(connectionId) =>
                    void navigate({
                      to: "/workspaces/$workspaceId/agents/$agentId/introduce/$connectionId",
                      params: { workspaceId, agentId: agent.id, connectionId },
                    })
                  }
                />
              )
            : undefined
        }
      />
    </ContentPage>
  );
}

/** A ready-made agent before it is added: its preview, with one Add agent. */
export function ReadyMadeAgentRoute({
  workspaceId,
  templateKey,
}: {
  workspaceId: string;
  templateKey: string;
}) {
  const navigate = useNavigate();
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <ReadyMadeAgentPreview
        key={templateKey}
        workspaceId={workspaceId}
        templateKey={templateKey}
        onBack={() =>
          void navigate({ to: "/workspaces/$workspaceId/agents", params: { workspaceId } })
        }
        // A featured agent is added through its guided setup chat.
        onAdd={
          isFeaturedReadyMade(templateKey)
            ? () => void navigate({ href: agentSetupHref(workspaceId, { template: templateKey }) })
            : undefined
        }
        // Added with its triggers off; Enable finds it by its template and finishes setup.
        onAdded={() =>
          void navigate({ href: enableHref(workspaceId, { kind: "agent", templateKey }) })
        }
      />
    </ContentPage>
  );
}

/** Introduce an agent in Slack channels: its own URL, so Back returns to the agent. */
export function AgentSlackIntroRoute({
  workspaceId,
  agentId,
  connectionId,
}: {
  workspaceId: string;
  agentId: string;
  connectionId: string;
}) {
  const navigate = useNavigate();
  const state = useAgent(workspaceId, agentId);
  const close = () =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId/settings",
      params: { workspaceId, agentId },
    });
  const agent = state.agent;
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      {agent ? (
        <AgentSlackIntroPage
          key={`${agent.id}:${connectionId}`}
          agent={agent}
          connectionId={connectionId}
          onClose={close}
        />
      ) : (
        <DetailPage back={{ label: "Agent", onClick: close }}>
          {agent === undefined ? (
            <DetailSkeleton sections={2} />
          ) : (
            <ErrorMessage
              title="This agent isn't available"
              {...(state.error ? apiErrorDetails(state.error) : {})}
              action={
                state.error ? (
                  <Button type="button" variant="outline" size="sm" onClick={state.reload}>
                    Try again
                  </Button>
                ) : undefined
              }
            >
              {state.error ? userErrorText(state.error) : "It was deleted, or you can't use it."}
            </ErrorMessage>
          )}
        </DetailPage>
      )}
    </ContentPage>
  );
}

export function NewAgentRoute({
  workspaceId,
  sourceSessionId,
}: {
  workspaceId: string;
  sourceSessionId?: string | undefined;
}) {
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <NewAgentPage
        key={sourceSessionId ?? "new"}
        workspaceId={workspaceId}
        sourceSessionId={sourceSessionId}
      />
    </ContentPage>
  );
}

export function EditAgentRoute({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  return (
    <ContentPage width="standard" className={PAGE_FRAME}>
      <EditAgentPage key={agentId} workspaceId={workspaceId} agentId={agentId} />
    </ContentPage>
  );
}
