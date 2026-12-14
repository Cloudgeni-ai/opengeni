/**
 * @opengeni/orchestrator/operator: what only an operator does, on the
 * maintenance connection (scripts/operator/orchestrator-workspace-engine.ts,
 * docs/postgres-orchestrator.md §3.1). The API and workers never import it,
 * and the runtime role can neither insert into orchestrator_workspace_engines
 * nor delete the cutover marker.
 */
export {
  clearOrchestratorCutoverMarker,
  ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS,
  orchestratorPostgresPrimaryLastSeen,
  orchestratorPostgresPrimarySeen,
  type OrchestratorCutoverMarkerClear,
} from "./sql/sessions";
export {
  OrchestratorWorkspaceMoveSwitchPending,
  requestOrchestratorWorkspaceEngine,
} from "./sql/workspaces";
