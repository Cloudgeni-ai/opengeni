import {
  AGENT_INSTRUCTIONS_MAX_CHARACTERS,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  type ScheduledTask,
  type ScheduledTaskAgentConfig,
  SessionAgentAccess,
  SessionMemoryScope,
  SessionSkills,
  scheduledTaskRunUnattendedSetting,
} from "@opengeni/contracts";
import type { CreateSessionMcpServerInput } from "@opengeni/db";

/**
 * The unattended setting for a chat this task starts: nobody answers during a
 * scheduled or event-triggered run unless the task says otherwise.
 * Creating the chat with an unattended setting also freezes that it started
 * unattended, so its instructions and tools say so from the first turn and
 * never change; the setting alone can later change, and only call-time
 * behaviour follows it.
 */
export function unattendedSettingFor(config: ScheduledTask["agentConfig"]) {
  const unattendedSetting = scheduledTaskRunUnattendedSetting(config);
  return unattendedSetting ? { unattendedSetting } : {};
}

/**
 * Session-create fields carried by a frozen creator session policy. Only the
 * facts the creating session projection exposed at task creation are set;
 * a null (or no longer valid) key leaves the generated session on its own
 * default. The field names are the session access-scope contract
 * (`agentAccess`, `scopeSubjectId`, `memoryScope`) consumed by session create.
 */
export function scheduledCreatorSessionPolicyInput(
  policy: {
    agentAccess: string | null;
    scopeSubjectId: string | null;
    memoryScope: string | null;
  } | null,
): {
  agentAccess?: SessionAgentAccess;
  scopeSubjectId?: string;
  memoryScope?: SessionMemoryScope;
} {
  if (!policy) return {};
  const agentAccess = SessionAgentAccess.safeParse(policy.agentAccess);
  const memoryScope = SessionMemoryScope.safeParse(policy.memoryScope);
  return {
    ...(agentAccess.success ? { agentAccess: agentAccess.data } : {}),
    // This is a trusted DB admission input, not the public create payload.
    // Preserve the immutable creator policy through scheduled materialization.
    ...(policy.scopeSubjectId && /^(?:user:|external_user:).+/u.test(policy.scopeSubjectId)
      ? { scopeSubjectId: policy.scopeSubjectId }
      : {}),
    ...(memoryScope.success ? { memoryScope: memoryScope.data } : {}),
  };
}

/**
 * Session-create settings of a chat the task starts: its creator session
 * policy, narrowed by the chat settings the task names. Agent reach and
 * Memory keep the narrower of the two, so a task never widens what its
 * creating chat had. Attached servers carry no static headers.
 */
export function scheduledGeneratedChatSettings(
  agentConfig: ScheduledTaskAgentConfig,
  creatorPolicy: ReturnType<typeof scheduledCreatorSessionPolicyInput>,
): ReturnType<typeof scheduledCreatorSessionPolicyInput> & {
  mcpServers?: CreateSessionMcpServerInput[];
  skills?: ReturnType<typeof SessionSkills.parse>;
} {
  const narrower = <Value extends string>(
    order: readonly Value[],
    left: Value | undefined,
    right: Value | undefined,
  ): Value | undefined =>
    left === undefined
      ? right
      : right === undefined
        ? left
        : order.indexOf(left) <= order.indexOf(right)
          ? left
          : right;
  const agentAccess = narrower(
    ["session", "user", "workspace"] as const,
    creatorPolicy.agentAccess,
    agentConfig.agentAccess,
  );
  const memoryScope = narrower(
    ["off", "workspace", "user"] as const,
    creatorPolicy.memoryScope,
    agentConfig.memoryScope,
  );
  return {
    ...creatorPolicy,
    ...(agentAccess !== undefined ? { agentAccess } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(agentConfig.mcpServers?.length
      ? {
          mcpServers: agentConfig.mcpServers.map((server) => ({
            id: server.id,
            name: server.name ?? null,
            url: server.url,
            allowedTools: server.allowedTools ?? null,
            timeoutMs: server.timeoutMs ?? null,
            cacheToolsList: server.cacheToolsList ?? false,
            requireApproval: server.requireApproval ?? null,
            connectionRef: server.connectionRef ?? null,
            headersEncrypted: {},
          })),
        }
      : {}),
    ...(agentConfig.skills?.length ? { skills: SessionSkills.parse(agentConfig.skills) } : {}),
  };
}

/**
 * A run with an agent gets that agent's Memory guidance after the task's own
 * instructions, as an app chat with the agent does. Unchanged without
 * guidance or without room within both the session's and the accepted
 * snapshot's limits (the knowledge tools still enforce the rules).
 */
export function scheduledAgentRunInstructions(
  instructions: string | undefined,
  guidance: string | null,
): string | undefined {
  if (!guidance) return instructions;
  const own = instructions?.trim() ?? "";
  const combined = own ? `${own}\n\n${guidance}` : guidance;
  const limit = Math.min(SESSION_INSTRUCTIONS_MAX_CHARACTERS, AGENT_INSTRUCTIONS_MAX_CHARACTERS);
  return combined.length <= limit ? combined : instructions;
}
