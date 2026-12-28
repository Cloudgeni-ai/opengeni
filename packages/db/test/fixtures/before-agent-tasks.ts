import type { Sql } from "postgres";

/**
 * Today's claim asks whether the chat has tasks, whose tables 2285 adds. On a schema
 * from before that, these empty ones answer it. Drop them before 2285 runs.
 */
export async function standInAgentTasks(admin: Sql): Promise<void> {
  await admin`create table agent_tasks (workspace_id uuid, owner_session_id uuid)`;
  await admin`create table agent_task_groups (workspace_id uuid, asker_session_id uuid)`;
  await admin`create table agent_task_told (workspace_id uuid, session_id uuid)`;
}

export async function dropAgentTaskStandIns(admin: Sql): Promise<void> {
  await admin`drop table agent_tasks, agent_task_groups, agent_task_told`;
}
