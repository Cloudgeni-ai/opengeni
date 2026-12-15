{{/*
Retired sandbox backend guard: OpenSandbox was removed. A release whose
application pods would still run with it fails the render, so `helm install`,
`helm upgrade` and `helm template` stop before any hook or resource change and
the running release keeps working until the backend is switched.

The guard resolves the value each workload actually gets, with Kubernetes
precedence: an `extraEnv` entry (a literal, or a ConfigMap or Secret key it
references) wins over `envFrom`, and the runtime Secret wins over the chart
ConfigMap (`config`). Only workloads the release enables count, including
the migration and catalog import hooks, which run before the pods change. The chart's
own ConfigMap and chart-made Secret are read from the values being applied;
an existing or External Secret, and other objects that `extraEnv` references,
are read with `lookup`, which finds nothing in offline renders such as
`helm template`.
A key missing from an object that exists falls through, as an optional
reference does. When a higher-precedence object can't be read (an offline
render, or it doesn't exist yet), the value that workload gets is unknown here,
so the render doesn't judge it: the in-cluster check (the migration Job, or the
standalone check Job) reads the live object before anything changes.
*/}}
{{- define "opengeni.retiredSandboxBackendSource" -}}
{{- $key := "OPENGENI_SANDBOX_BACKEND" -}}
{{- $base := dict -}}
{{- with index (.Values.config | default dict) $key -}}
{{- $base = dict "where" (printf "config.%s" $key) "value" (toString .) -}}
{{- end -}}
{{- $secret := .Values.secret | default dict -}}
{{- if $secret.create -}}
{{- $data := $secret.stringData | default dict -}}
{{- if hasKey $data $key -}}
{{- $base = dict "where" (printf "secret.stringData.%s" $key) "value" (toString (index $data $key)) -}}
{{- end -}}
{{- else if $secret.existingSecret -}}
{{- $live := include "opengeni.liveObjectKey" (dict "root" . "kind" "Secret" "name" $secret.existingSecret "key" $key) | fromJson -}}
{{- if $live.found -}}
{{- $base = dict "where" (printf "Secret %s key %s" $secret.existingSecret $key) "value" $live.value -}}
{{- else if not $live.exists -}}
{{- $base = dict -}}
{{- end -}}
{{- end -}}
{{- /* The catalog import hook reads settings from the ConfigMap and Secret only. */ -}}
{{- $sources := list -}}
{{- if and (.Values.catalogImport | default dict).enabled (.Values.api | default dict).enabled -}}
{{- $sources = append $sources $base -}}
{{- end -}}
{{- /* The pre-upgrade migration hook reads the same settings, then its own
migration Secret when that is a separate (external) Secret, which wins. */ -}}
{{- if and (.Values.migrations | default dict).enabled (.Values.api | default dict).enabled -}}
{{- $migration := merge (dict "workload" "migrations") $base -}}
{{- $migrationSecret := include "opengeni.migrationSecretName" . -}}
{{- if ne $migrationSecret (include "opengeni.secretName" .) -}}
{{- $live := include "opengeni.liveObjectKey" (dict "root" . "kind" "Secret" "name" $migrationSecret "key" $key) | fromJson -}}
{{- if $live.found -}}
{{- $migration = dict "workload" "migrations" "where" (printf "Secret %s key %s" $migrationSecret $key) "value" $live.value -}}
{{- else if not $live.exists -}}
{{- $migration = dict "workload" "migrations" -}}
{{- end -}}
{{- end -}}
{{- $sources = append $sources $migration -}}
{{- end -}}
{{- range $workload := list "api" "worker" -}}
{{- if (index $.Values $workload | default dict).enabled -}}
{{- $effective := merge (dict "workload" $workload) $base -}}
{{- $entries := (index $.Values $workload | default dict).extraEnv | default list -}}
{{- if kindIs "slice" $entries -}}
{{- range $entry := $entries -}}
{{- if and (kindIs "map" $entry) (eq (toString ($entry.name | default "")) $key) -}}
{{- if hasKey $entry "value" -}}
{{- $effective = dict "workload" $workload "where" (printf "%s.extraEnv %s" $workload $key) "value" (toString $entry.value) -}}
{{- else if kindIs "map" $entry.valueFrom -}}
{{- range $kind, $field := dict "ConfigMap" "configMapKeyRef" "Secret" "secretKeyRef" -}}
{{- $ref := index $entry.valueFrom $field -}}
{{- if and (kindIs "map" $ref) $ref.name $ref.key -}}
{{- $live := include "opengeni.retiredSandboxBackendRef" (dict "root" $ "kind" $kind "name" (toString $ref.name) "key" (toString $ref.key)) | fromJson -}}
{{- if $live.found -}}
{{- $effective = dict "workload" $workload "where" (printf "%s.extraEnv %s (%s %s key %s)" $workload $key $kind $ref.name $ref.key) "value" $live.value -}}
{{- else if not $live.exists -}}
{{- $effective = dict "workload" $workload -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $sources = append $sources $effective -}}
{{- end -}}
{{- end -}}
{{- range $sources -}}
{{- if and .value (eq (include "opengeni.retiredSandboxBackendNormalize" .value) "opensandbox") -}}
{{- .where -}}
{{- break -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
A key that an `extraEnv` entry references, as JSON {found, value}. The chart's
own ConfigMap and chart-made Secret are read from the values this render
applies, because `lookup` would return their pre-upgrade copies; any other
object is read live.
*/}}
{{- define "opengeni.retiredSandboxBackendRef" -}}
{{- $root := .root -}}
{{- $secret := $root.Values.secret | default dict -}}
{{- if and (eq .kind "ConfigMap") (eq .name (printf "%s-config" (include "opengeni.fullname" $root))) -}}
{{- $data := $root.Values.config | default dict -}}
{{- if hasKey $data .key -}}
{{- dict "found" true "exists" true "value" (toString (index $data .key)) | toJson -}}
{{- else -}}
{{- dict "found" false "exists" true | toJson -}}
{{- end -}}
{{- else if and (eq .kind "Secret") $secret.create (eq .name (include "opengeni.secretName" $root)) -}}
{{- $data := $secret.stringData | default dict -}}
{{- if hasKey $data .key -}}
{{- dict "found" true "exists" true "value" (toString (index $data .key)) | toJson -}}
{{- else -}}
{{- dict "found" false "exists" true | toJson -}}
{{- end -}}
{{- else -}}
{{- include "opengeni.liveObjectKey" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.retiredSandboxBackendGuard" -}}
{{- range $workload := list "api" "worker" -}}
{{- $values := index $.Values $workload | default dict -}}
{{- if and $values.enabled (kindIs "slice" $values.extraEnv) -}}
{{- range $entry := $values.extraEnv -}}
{{- if and (kindIs "map" $entry) (eq (toString ($entry.name | default "")) "OPENGENI_SANDBOX_BACKEND") -}}
{{- if and (hasKey $entry "value") (contains "$(" (toString $entry.value)) -}}
{{- fail (printf "%s.extraEnv OPENGENI_SANDBOX_BACKEND uses Kubernetes variable expansion, which the upgrade check for the removed OpenSandbox backend cannot resolve, so this release was not changed. Set it to a literal value, or read it with valueFrom from a ConfigMap or Secret key, then upgrade again." $workload) -}}
{{- end -}}
{{- /* Only a ConfigMap or Secret key can be read by the upgrade check; a
downward-API field (fieldRef, resourceFieldRef) resolves only in the pod. */ -}}
{{- if and (kindIs "map" $entry.valueFrom) (not (or (kindIs "map" $entry.valueFrom.configMapKeyRef) (kindIs "map" $entry.valueFrom.secretKeyRef))) -}}
{{- fail (printf "%s.extraEnv OPENGENI_SANDBOX_BACKEND reads a source the upgrade check for the removed OpenSandbox backend cannot resolve, so this release was not changed. Set it to a literal value, or read it with valueFrom from a ConfigMap or Secret key, then upgrade again." $workload) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- with include "opengeni.retiredSandboxBackendSource" . -}}
{{- fail (printf "%s=opensandbox: OpenSandbox was removed in this version of Opengeni, so this release was not changed and keeps running as it is. Set OPENGENI_SANDBOX_BACKEND to compute (Opengeni compute; its hosts need /dev/kvm) or to selfhosted (Connected Machines), then upgrade again. See the release notes for the switch and for removing the leftover OpenSandbox components." .) -}}
{{- end -}}
{{- end -}}

{{/*
Environment for the in-cluster upgrade check: the sandbox backend each enabled
workload will get, through the same references its pods use. The check refuses
the upgrade while any of them still selects OpenSandbox, before anything
changes. This is the live check for renders that cannot read the cluster (helm
template, GitOps): there `lookup` sees nothing, but the hook runs in the
cluster. It runs in the pre-upgrade migration Job when that renders, and
otherwise in its own hook Job (retired-sandbox-backend-check-job.yaml).

The chart's own ConfigMap and runtime Secret still hold the previous values
while pre-upgrade hooks run. With "inline" false (the migration Job), references
to them read this upgrade's hook snapshots. With "inline" true (the standalone
Job, which has no snapshots), a ConfigMap value is written from this render,
and a chart-made Secret value is judged here and only the result is written
(see opengeni.retiredSandboxBackendSecretResult), so no Secret value reaches
the Job spec. Every other reference is optional: a missing key leaves the
variable unset, as it does in the pods. Pass (dict "root" $ "inline" <bool>).
*/}}
{{/*
A backend value normalized as the application normalizes it at startup
(ECMAScript `trim().toLowerCase()`): Go's `trim` keeps a leading U+FEFF that
ECMAScript strips, and strips U+0085, which ECMAScript keeps, so this trims
exactly ECMAScript's whitespace and line terminators.
*/}}
{{- define "opengeni.retiredSandboxBackendNormalize" -}}
{{- $space := `[\t\n\v\f\r \x{00A0}\x{FEFF}\x{2028}\x{2029}\p{Zs}]` -}}
{{- regexReplaceAll (printf "^%s+|%s+$" $space $space) (toString .) "" | lower -}}
{{- end -}}

{{- define "opengeni.retiredSandboxBackendSecretResult" -}}
{{- if eq (include "opengeni.retiredSandboxBackendNormalize" .) "opensandbox" -}}
opensandbox
{{- else -}}
chart-secret-value-not-opensandbox
{{- end -}}
{{- end -}}
{{- define "opengeni.retiredSandboxBackendCheckEnv" -}}
{{- $root := .root -}}
{{- $inline := .inline -}}
{{- $key := "OPENGENI_SANDBOX_BACKEND" -}}
{{- $scope := dict "root" $root "component" "migrate" -}}
{{- $jobConfig := include "opengeni.jobConfigName" $scope -}}
{{- $jobSecret := include "opengeni.jobRuntimeSecretName" $scope -}}
{{- $chartConfig := printf "%s-config" (include "opengeni.fullname" $root) -}}
{{- $chartSecret := "" -}}
{{- $configData := dict -}}
{{- $secretData := dict -}}
{{- if $inline -}}
{{- $configData = (include (print $root.Template.BasePath "/configmap.yaml") $root | fromYaml).data | default dict -}}
{{- end -}}
{{- if ($root.Values.secret | default dict).create -}}
{{- $chartSecret = include "opengeni.secretName" $root -}}
{{- if $inline -}}
{{- $secretData = (include (print $root.Template.BasePath "/secret.yaml") $root | fromYaml).stringData | default dict -}}
{{- end -}}
{{- end -}}
{{- $env := list -}}
{{- $workloads := list -}}
{{- range $workload := list "api" "worker" -}}
{{- $values := index $root.Values $workload | default dict -}}
{{- if $values.enabled -}}
{{- $workloads = append $workloads $workload -}}
{{- $name := printf "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_%s" (upper $workload) -}}
{{- $entries := $values.extraEnv | default list -}}
{{- if kindIs "slice" $entries -}}
{{- range $entry := $entries -}}
{{- if and (kindIs "map" $entry) (eq (toString ($entry.name | default "")) $key) -}}
{{- if hasKey $entry "value" -}}
{{- $env = append $env (dict "name" $name "value" (toString $entry.value)) -}}
{{- else if kindIs "map" $entry.valueFrom -}}
{{- with $entry.valueFrom.configMapKeyRef -}}
{{- $ref := toString .name -}}
{{- if and $inline (eq $ref $chartConfig) -}}
{{- if hasKey $configData (toString .key) -}}
{{- $env = append $env (dict "name" $name "value" (toString (index $configData (toString .key)))) -}}
{{- end -}}
{{- else -}}
{{- $env = append $env (dict "name" $name "valueFrom" (dict "configMapKeyRef" (dict "name" (ternary $jobConfig $ref (eq $ref $chartConfig)) "key" (toString .key) "optional" true))) -}}
{{- end -}}
{{- end -}}
{{- with $entry.valueFrom.secretKeyRef -}}
{{- $ref := toString .name -}}
{{- if and $inline (ne $chartSecret "") (eq $ref $chartSecret) -}}
{{- if hasKey $secretData (toString .key) -}}
{{- $env = append $env (dict "name" $name "value" (include "opengeni.retiredSandboxBackendSecretResult" (index $secretData (toString .key)))) -}}
{{- end -}}
{{- else -}}
{{- $env = append $env (dict "name" $name "valueFrom" (dict "secretKeyRef" (dict "name" (ternary $jobSecret $ref (and (ne $chartSecret "") (eq $ref $chartSecret))) "key" (toString .key) "optional" true))) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- /* The catalog import hook reads the ConfigMap and runtime Secret only,
with no workload override. */ -}}
{{- if and ($root.Values.catalogImport | default dict).enabled ($root.Values.api | default dict).enabled -}}
{{- $workloads = append $workloads "catalog-import" -}}
{{- end -}}
{{- /* The standalone Job also checks a migration Job that runs after the
rollout: it reads the same settings, then its own migration Secret when that is
a separate (external) Secret, which wins. A migration Job that runs before the
rollout checks its own environment instead. */ -}}
{{- if and $inline ($root.Values.migrations | default dict).enabled ($root.Values.api | default dict).enabled -}}
{{- $workloads = append $workloads "migrations" -}}
{{- $migrationSecret := include "opengeni.migrationSecretName" $root -}}
{{- if ne $migrationSecret (include "opengeni.secretName" $root) -}}
{{- $env = append $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_MIGRATIONS" "valueFrom" (dict "secretKeyRef" (dict "name" $migrationSecret "key" $key "optional" true))) -}}
{{- end -}}
{{- end -}}
{{- if $workloads -}}
{{- if $inline -}}
{{- if $chartSecret -}}
{{- if hasKey $secretData $key -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET" "value" (include "opengeni.retiredSandboxBackendSecretResult" (index $secretData $key))) -}}
{{- end -}}
{{- else if ($root.Values.secret | default dict).existingSecret -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET" "valueFrom" (dict "secretKeyRef" (dict "name" (toString $root.Values.secret.existingSecret) "key" $key "optional" true))) -}}
{{- end -}}
{{- if hasKey $configData $key -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG" "value" (toString (index $configData $key))) -}}
{{- end -}}
{{- else -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET" "valueFrom" (dict "secretKeyRef" (dict "name" $jobSecret "key" $key "optional" true))) -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG" "valueFrom" (dict "configMapKeyRef" (dict "name" $jobConfig "key" $key "optional" true))) -}}
{{- end -}}
{{- $env = prepend $env (dict "name" "OPENGENI_UPGRADE_CHECK_WORKLOADS" "value" (join "," $workloads)) -}}
{{- toYaml $env -}}
{{- end -}}
{{- end -}}
