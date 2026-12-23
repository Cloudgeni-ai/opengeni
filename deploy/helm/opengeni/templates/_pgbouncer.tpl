{{/*
The connection pooler (pgbouncer.enabled): one set of PostgreSQL connections
shared by the api, worker-control and worker-turns pods. Those pods keep the
direct OPENGENI_DATABASE_URL and get the pooler's address beside it, so turning
the component off is the whole way back. Jobs and the dedicated services stay
on direct connections.
*/}}
{{- define "opengeni.pgbouncer.env" -}}
{{- if .Values.pgbouncer.enabled }}
- name: OPENGENI_DATABASE_POOLER_URL
  value: {{ printf "postgres://%s-pgbouncer:%d%s" (include "opengeni.fullname" .) (int .Values.pgbouncer.port) (ternary "?sslmode=require" "" (ne .Values.pgbouncer.clientTlsSecret "")) | quote }}
{{- end }}
{{- end -}}
