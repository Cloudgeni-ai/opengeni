/**
 * @opengeni/orchestrator/operator: what only an operator does, on the
 * maintenance connection (scripts/operator/orchestrator-workspace-engine.ts,
 * docs/postgres-orchestrator.md §3.1). The API and workers never import it,
 * and the runtime role cannot insert into orchestrator_workspace_engines.
 */
export { requestOrchestratorWorkspaceEngine } from "./sql/workspaces";
