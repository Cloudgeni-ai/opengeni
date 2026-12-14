{{/*
Orchestrator engine settings (docs/postgres-orchestrator.md).

orchestrator.backend and orchestrator.drain become OPENGENI_ORCHESTRATOR and
OPENGENI_ORCHESTRATOR_DRAIN in the shared ConfigMap, and so in every role and
in the hook Jobs' settings snapshots. Each is rendered only when it differs from
the application default (temporal, auto), so a default release renders exactly
as before. A config entry of the same name is still honoured; it must agree
with a non-default orchestrator value.

Temporal resources follow temporal.enabled as before. A Postgres-only release
keeps it false and sets no OPENGENI_TEMPORAL_HOST; keeping Temporal during a
cutover is valid (the Postgres engine drains it).
*/}}
{{- define "opengeni.orchestratorSetting" -}}
{{- $value := toString (.value | default .default) -}}
{{- if not (has $value .allowed) -}}
{{- fail (printf "%s must be one of %s, got %q" .path (join ", " .allowed) $value) -}}
{{- end -}}
{{- $config := .root.Values.config | default dict -}}
{{- if hasKey $config .env -}}
{{- $configured := toString (index $config .env) -}}
{{- if and (ne $value .default) (ne $configured $value) -}}
{{- fail (printf "%s=%q conflicts with config.%s=%q; set only one of them" .path $value .env $configured) -}}
{{- end -}}
{{- else if ne $value .default -}}
{{- printf "%s: %s" .env ($value | quote) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.orchestratorConfig" -}}
{{- $orchestrator := .Values.orchestrator | default dict -}}
{{- $drain := $orchestrator.drain -}}
{{- if kindIs "bool" $drain -}}{{- $drain = toString $drain -}}{{- end -}}
{{- $lines := list
  (include "opengeni.orchestratorSetting" (dict "root" . "path" "orchestrator.backend" "env" "OPENGENI_ORCHESTRATOR" "value" $orchestrator.backend "default" "temporal" "allowed" (list "temporal" "postgres")))
  (include "opengeni.orchestratorSetting" (dict "root" . "path" "orchestrator.drain" "env" "OPENGENI_ORCHESTRATOR_DRAIN" "value" $drain "default" "auto" "allowed" (list "auto" "true" "false"))) -}}
{{- without $lines "" | join "\n" -}}
{{- end -}}
