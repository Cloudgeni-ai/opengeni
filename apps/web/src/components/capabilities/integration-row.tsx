import type { ReactNode } from "react";
import { CapabilityCatalogRow } from "@opengeni/react/connect";

import { CapabilityLogo } from "@opengeni/react/app/components/capabilities/capability-logo";
import {
  catalogStatusForChip,
  type IntegrationMark,
  type IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";

/** The same provider logo used by the catalog and details. */
export function IntegrationMarkView({
  mark,
  name,
  size = "md",
}: {
  mark: IntegrationMark;
  name: string;
  size?: "sm" | "md";
}) {
  return (
    <CapabilityLogo
      src={"logoSrc" in mark ? mark.logoSrc : null}
      name={name}
      size={size}
      fallback={mark.monogram}
    />
  );
}

/** One full-row action for every integration and bundle. The plus is decorative. */
export function IntegrationRow({
  model,
  onOpen,
  busy = false,
  icon,
}: {
  model: Pick<
    IntegrationViewModel,
    "id" | "name" | "description" | "mark" | "chip" | "accessibleDetail"
  >;
  onOpen: () => void;
  busy?: boolean;
  icon?: ReactNode;
}) {
  return (
    <CapabilityCatalogRow
      data-integration-row={model.id}
      name={model.name}
      description={model.description}
      icon={icon ?? <IntegrationMarkView mark={model.mark} name={model.name} />}
      status={busy ? "loading" : catalogStatusForChip(model.chip)}
      statusLabel={busy ? "Working" : model.chip.label}
      aria-label={[model.name, model.accessibleDetail?.trim(), model.chip.label]
        .filter(Boolean)
        .join(". ")}
      onOpen={onOpen}
    />
  );
}
