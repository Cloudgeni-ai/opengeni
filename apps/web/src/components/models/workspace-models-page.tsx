import { useOrganizationModelAccounts } from "./workspace-models-page/organization-accounts";
import {
  WorkspaceModelsPageBody,
  type WorkspaceModelsPageProps,
} from "./workspace-models-page/page-body";

export { compactionSummary } from "./model-compaction-page";
// Kept for places that open a form page on the Models page outside this file.
export { ModelsFormPage } from "@opengeni/react/app/components/models/models-ui";
export { type ConnectChoiceState, ConnectPickerPage } from "./workspace-models-page/connect-picker";
export { payerPhrase } from "./workspace-models-page/labels";
export {
  useOrganizationModelAccounts,
  type OrganizationModelAccounts,
} from "./workspace-models-page/organization-accounts";
export { WorkspaceModelsPageBody } from "./workspace-models-page/page-body";

/** The Models page with its own organization accounts (the section keeps them across pages). */
export function WorkspaceModelsPage(props: Omit<WorkspaceModelsPageProps, "organizationAccounts">) {
  const organizationAccounts = useOrganizationModelAccounts({
    organizationId: props.organizationId,
    enabled: props.canManageOrganizationModels && Boolean(props.organizationId),
  });
  return <WorkspaceModelsPageBody {...props} organizationAccounts={organizationAccounts} />;
}
