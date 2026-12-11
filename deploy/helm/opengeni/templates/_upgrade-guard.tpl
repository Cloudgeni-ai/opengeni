{{/*
Upgrade guard: a `helm upgrade` must not delete this release's in-cluster
durable dependencies (Postgres, Temporal, NATS, Garage, MinIO) by accident.
They are off in values.yaml and turned on by a profile file such as
values.single-node.example.yaml, so an upgrade that leaves that file out
renders without them and Helm deletes the running workloads.

The guard compares what is running with what this render produces: a live
Deployment or StatefulSet that Helm manages for this release, labelled as one
of those components, which this render disables or renames, fails the render
before any hook or resource change. Components listed in
upgradeGuard.allowRemoval may be removed on purpose. Application processes
(API, workers, web, relay) are not guarded: they hold no durable state, and
maintenance drains disable them on purpose.

Reading live state (rather than a recorded marker or a sticky profile) also
covers releases installed before the guard existed. Fresh installs and offline
renders (`helm template`, client dry runs, Argo CD) see no live workloads, so
they render exactly as before.
*/}}

{{/*
This release namespace's live Deployments and StatefulSets as JSON:
{"Deployment": <list>, "StatefulSet": <list>}, with empty objects where lookup
returns nothing. This is the guard's only lookup, so chart tests can
substitute it.
*/}}
{{- define "opengeni.upgradeGuard.liveWorkloads" -}}
{{- dict "Deployment" (lookup "apps/v1" "Deployment" .Release.Namespace "") "StatefulSet" (lookup "apps/v1" "StatefulSet" .Release.Namespace "") | toJson -}}
{{- end -}}

{{- define "opengeni.upgradeGuard" -}}
{{- $guard := .Values.upgradeGuard | default dict -}}
{{- if ne $guard.enabled false -}}
{{- $fullname := include "opengeni.fullname" . -}}
{{- $components := dict
  "postgres" (dict "kind" "StatefulSet" "enabled" .Values.postgres.enabled)
  "temporal" (dict "kind" "Deployment" "enabled" .Values.temporal.enabled)
  "nats" (dict "kind" "Deployment" "enabled" .Values.nats.enabled)
  "garage" (dict "kind" "StatefulSet" "enabled" .Values.garage.enabled)
  "minio" (dict "kind" "StatefulSet" "enabled" .Values.minio.enabled) -}}
{{- $allowed := $guard.allowRemoval | default list -}}
{{- $live := include "opengeni.upgradeGuard.liveWorkloads" . | fromJson -}}
{{- $problems := list -}}
{{- $removed := list -}}
{{- range $kind := list "Deployment" "StatefulSet" -}}
{{- range ((get $live $kind | default dict).items | default list) -}}
{{- $meta := .metadata | default dict -}}
{{- $annotations := $meta.annotations | default dict -}}
{{- $component := get ($meta.labels | default dict) "app.kubernetes.io/component" -}}
{{- $spec := get $components $component | default dict -}}
{{- if and
  (eq (get $annotations "meta.helm.sh/release-name") $.Release.Name)
  (eq (get $annotations "meta.helm.sh/release-namespace") $.Release.Namespace)
  (eq $kind ($spec.kind | default ""))
  (not (has $component $allowed)) -}}
{{- if not $spec.enabled -}}
{{- $problems = append $problems (printf "%s %s (%s.enabled is false in this render)" $kind $meta.name $component) -}}
{{- $removed = append $removed $component -}}
{{- else if ne $meta.name (printf "%s-%s" $fullname $component) -}}
{{- $problems = append $problems (printf "%s %s (this render names it %s-%s)" $kind $meta.name $fullname $component) -}}
{{- $removed = append $removed $component -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $problems -}}
{{- fail (printf "upgrade guard: this upgrade would delete running core workloads of release %s: %s. This usually means the profile values file used at install (for example -f values.single-node.example.yaml) was left out; pass the same values files as before, or use --reuse-values. To remove them on purpose, set upgradeGuard.allowRemoval={%s}. Their PersistentVolumeClaims are kept either way." .Release.Name (join "; " $problems) (join "," ($removed | uniq | sortAlpha))) -}}
{{- end -}}
{{- end -}}
{{- end -}}
