{{/*
The connection pooler (pgbouncer.enabled): one set of PostgreSQL connections
shared by the api, worker-control and worker-turns pods. Those pods keep the
direct OPENGENI_DATABASE_URL and get the pooler's address beside it while
pgbouncer.connect is on. Jobs and the dedicated services stay on direct
connections.
*/}}
{{- define "opengeni.pgbouncer.env" -}}
{{- if and .Values.pgbouncer.enabled .Values.pgbouncer.connect }}
- name: OPENGENI_DATABASE_POOLER_URL
  value: {{ printf "postgres://%s-pgbouncer:%d%s" (include "opengeni.fullname" .) (int .Values.pgbouncer.port) (ternary "?sslmode=require" "" (ne .Values.pgbouncer.clientTlsSecret "")) | quote }}
{{- end }}
{{- end -}}

{{/*
This namespace's live pods, terminating ones included, once a pooler of this
release exists. "[]" without one and in offline renders. Chart tests substitute
the two lookups.
*/}}
{{- define "opengeni.pgbouncer.livePods" -}}
{{- if lookup "apps/v1" "Deployment" .Release.Namespace (printf "%s-pgbouncer" (include "opengeni.fullname" .)) -}}
{{- (lookup "v1" "Pod" .Release.Namespace "").items | default list | toJson -}}
{{- else -}}
[]
{{- end -}}
{{- end -}}

{{/*
Refuses to remove the pooler while pods connect through it. Helm would delete it
at once, but a replaced turn worker keeps running its turns, sometimes for
hours, and without its database they fail.
*/}}
{{- define "opengeni.pgbouncer.removalGuard" -}}
{{- $guard := .Values.upgradeGuard | default dict -}}
{{- if and (ne $guard.enabled false) (not (has "pgbouncer" ($guard.allowRemoval | default list))) -}}
{{- $connected := list -}}
{{- range $pod := include "opengeni.pgbouncer.livePods" . | fromJsonArray -}}
{{- $release := get (($pod.metadata).labels | default dict) "app.kubernetes.io/instance" -}}
{{- if and (eq (toString $release) $.Release.Name) (not (has ($pod.status).phase (list "Succeeded" "Failed"))) -}}
{{- range $container := ($pod.spec).containers | default list -}}
{{- range $env := $container.env | default list -}}
{{- if eq $env.name "OPENGENI_DATABASE_POOLER_URL" -}}
{{- $connected = append $connected $pod.metadata.name -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $connected -}}
{{- fail (printf "pods still reach PostgreSQL through the pooler, and removing it would fail the turns they run: %s. Upgrade with pgbouncer.enabled=true and pgbouncer.connect=false first, wait until these pods are gone, then set pgbouncer.enabled=false. To remove it anyway, set upgradeGuard.allowRemoval={pgbouncer}." (join ", " ($connected | uniq))) -}}
{{- end -}}
{{- end -}}
{{- end -}}
