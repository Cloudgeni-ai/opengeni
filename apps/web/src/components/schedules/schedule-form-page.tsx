/**
 * New automation, Edit automation and Duplicate: one full page with a back
 * link and a sticky footer. What (a composer-style field with chips) -> When
 * (the cadence sentence and its next runs, and the events that start a run)
 * -> an optional Name -> one closed Settings section.
 */
import { useAppContext } from "@opengeni/react/app/app-context";
import { automationTemplateOfSaved, automationTemplatesFor } from "@opengeni/react/automations";
import {
  apiErrorAdvice,
  apiErrorDetails,
  apiErrorFacts,
  isPermissionDenied,
  userErrorText,
} from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { FormPage } from "@opengeni/react/ui/form-dialog";
import { Notice } from "@opengeni/react/ui/notice";
import { useEffect, useState } from "react";
import { AgentScheduleForm } from "./schedule-form-page/agent-schedule-form";
import { agentTriggerTemplate, scheduleFormReturnAgent } from "./schedule-form-page/agent-trigger";
import type {
  AgentBinding,
  SavedTemplate,
  ScheduleFormMode,
  Source,
} from "./schedule-form-page/types";
import { templateById } from "./schedule-model";
import { useScheduleNavigation } from "./schedule-parts";
import { SAVED_TEMPLATE_ID } from "./use-automation-templates";
import { useEventTriggersEnabled } from "./use-event-sources";

export * from "./schedule-form-page/agent-trigger";
export type { ScheduleFormMode, AgentTriggerStart } from "./schedule-form-page/types";

export function ScheduleFormPage({
  workspaceId,
  mode,
}: {
  workspaceId: string;
  mode: ScheduleFormMode;
}) {
  const { client } = useAppContext();
  const sourceId = mode.kind === "edit" ? mode.scheduleId : mode.from;
  const [source, setSource] = useState<Source>(() =>
    sourceId ? { status: "loading" } : { status: "none" },
  );
  const [attempt, setAttempt] = useState(0);
  const go = useScheduleNavigation(workspaceId);
  const eventTriggers = useEventTriggersEnabled();
  const savedTemplateId =
    mode.kind === "create" && mode.template && SAVED_TEMPLATE_ID.test(mode.template)
      ? mode.template
      : undefined;
  const [saved, setSaved] = useState<SavedTemplate>(() =>
    savedTemplateId ? { status: "loading" } : { status: "none" },
  );
  const agentId = mode.kind === "create" ? mode.agentId : undefined;
  const agentTrigger = mode.kind === "create" ? mode.agentTrigger : undefined;
  const agentCommonTrigger = mode.kind === "create" ? mode.agentCommonTrigger : undefined;
  const [agentBinding, setAgentBinding] = useState<AgentBinding>(() =>
    agentId ? { status: "loading" } : { status: "none" },
  );

  useEffect(() => {
    if (!agentId) {
      setAgentBinding({ status: "none" });
      return;
    }
    let live = true;
    setAgentBinding({ status: "loading" });
    void (async () => {
      const agent = await client.getAgent(workspaceId, agentId);
      const templates =
        agentTrigger !== undefined && agent.templateKey
          ? await client.listAgentTemplates(workspaceId)
          : [];
      return {
        agent,
        template: agentTriggerTemplate(agent, templates, agentTrigger, agentCommonTrigger),
      };
    })().then(
      (ready) => {
        if (live) setAgentBinding({ status: "ready", ...ready });
      },
      (error: unknown) => {
        if (live) {
          setAgentBinding({
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [agentId, agentTrigger, agentCommonTrigger, attempt, client, workspaceId]);

  useEffect(() => {
    if (!savedTemplateId) {
      setSaved({ status: "none" });
      return;
    }
    let live = true;
    setSaved({ status: "loading" });
    client.listAutomationTemplates(workspaceId).then(
      (list) => {
        if (!live) return;
        const found = list.find((entry) => entry.id === savedTemplateId);
        // One that is gone opens a blank form, like an unknown built-in id.
        setSaved({ status: "ready", template: found && automationTemplateOfSaved(found) });
      },
      (error: unknown) => {
        if (live) {
          setSaved({
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [attempt, client, savedTemplateId, workspaceId]);

  useEffect(() => {
    if (!sourceId) {
      setSource({ status: "none" });
      return;
    }
    let live = true;
    setSource({ status: "loading" });
    void client
      .getScheduledTask(workspaceId, sourceId)
      .then((task) => {
        if (live) setSource({ status: "ready", task });
      })
      .catch((error: unknown) => {
        if (live) {
          setSource({
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });
    return () => {
      live = false;
    };
  }, [attempt, client, sourceId, workspaceId]);

  const returnAgentId = scheduleFormReturnAgent(mode);
  const back =
    mode.kind === "edit"
      ? { label: "Automation", onClick: () => go.detail(mode.scheduleId) }
      : returnAgentId
        ? {
            label: agentBinding.status === "ready" ? agentBinding.agent.name : "Agent",
            onClick: () => go.agent(returnAgentId),
          }
        : { label: "Automations", onClick: go.list };

  if (agentBinding.status === "loading" || agentBinding.status === "error") {
    return (
      <FormPage
        title="New automation"
        submitLabel="Create automation"
        back={back}
        onCancel={back.onClick}
        loading={agentBinding.status === "loading"}
        loadingFields={4}
        submitDisabled
      >
        {agentBinding.status === "error" ? (
          <ErrorMessage
            title="Couldn't load the agent"
            {...apiErrorDetails(agentBinding.error)}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAttempt((n) => n + 1)}
              >
                Try again
              </Button>
            }
          >
            {userErrorText(agentBinding.error)}
          </ErrorMessage>
        ) : null}
      </FormPage>
    );
  }

  if (saved.status === "loading" || saved.status === "error") {
    return (
      <FormPage
        title="New automation"
        submitLabel="Create automation"
        back={back}
        onCancel={back.onClick}
        loading={saved.status === "loading"}
        loadingFields={4}
        submitDisabled
      >
        {saved.status === "error" ? (
          <ErrorMessage
            title="Couldn't load the template"
            {...apiErrorDetails(saved.error)}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Try again
              </Button>
            }
          >
            {apiErrorAdvice(saved.error)}
          </ErrorMessage>
        ) : null}
      </FormPage>
    );
  }
  if (source.status === "loading" || source.status === "error") {
    return (
      <FormPage
        title={mode.kind === "edit" ? "Edit automation" : "New automation"}
        submitLabel={mode.kind === "edit" ? "Save changes" : "Create automation"}
        back={back}
        onCancel={back.onClick}
        loading={source.status === "loading"}
        loadingFields={4}
        submitDisabled
      >
        {source.status === "error" ? (
          isPermissionDenied(source.error) ? (
            <Notice title="You can't open this automation.">
              Ask a workspace admin for access.
            </Notice>
          ) : (
            <ErrorMessage
              title="Couldn't load the automation"
              {...apiErrorDetails(source.error)}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  Try again
                </Button>
              }
            >
              {apiErrorFacts(source.error).status === 404
                ? "It may have been deleted. Go back to Automations to see the rest."
                : apiErrorAdvice(source.error)}
            </ErrorMessage>
          )
        ) : null}
      </FormPage>
    );
  }

  const task = source.status === "ready" ? source.task : null;
  const chosen =
    mode.kind !== "create"
      ? undefined
      : agentBinding.status === "ready" && agentBinding.template
        ? agentBinding.template
        : saved.status === "ready"
          ? saved.template
          : templateById(mode.template, eventTriggers);
  // A template on events opens blank where events don't run.
  const template = chosen
    ? automationTemplatesFor([chosen], { eventTriggers, workspaceEvents: true })[0]
    : undefined;
  return (
    <AgentScheduleForm
      key={`${mode.kind}-${task?.id ?? "new"}-${mode.kind === "create" ? (mode.template ?? mode.sourceSessionId ?? mode.eventSourceId ?? "") : ""}`}
      workspaceId={workspaceId}
      mode={mode}
      task={task}
      template={template}
      agent={agentBinding.status === "ready" ? agentBinding.agent : undefined}
      onCreated={returnAgentId ? () => go.agent(returnAgentId, { replace: true }) : undefined}
      back={
        mode.kind === "edit" && task
          ? { label: task.name, onClick: back.onClick }
          : mode.kind === "create" && task
            ? { label: task.name, onClick: () => go.detail(task.id) }
            : back
      }
    />
  );
}
